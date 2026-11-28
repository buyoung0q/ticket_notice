import {readFile, mkdir, open, rename, unlink} from 'node:fs/promises';
import {dirname, basename, join} from 'node:path';
import {randomUUID} from 'node:crypto';

export class StorageError extends Error {
  constructor(code) { super(code); this.name = 'StorageError'; this.code = code; }
}

/** Missing state may start fresh; unreadable or corrupt state must not. */
export async function readJson(path, fallback) {
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new StorageError('CGV_STORAGE_READ_FAILED');
  }
  try { return JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch { throw new StorageError('CGV_JSON_CORRUPT'); }
}

async function syncDirectory(path) {
  // Windows does not expose directory fsync through Node. The written file is
  // still fsynced before rename. POSIX also syncs the renamed directory entry.
  if (process.platform === 'win32') return;
  const fd = await open(path, 'r');
  try { await fd.sync(); } finally { await fd.close(); }
}

/**
 * Atomic sibling-temp replacement. Use withLock for read/modify/write cycles.
 * Existing corrupt JSON is never overwritten automatically. Paths and data are
 * never included in errors, because journal data may contain session material.
 * Mode 0600 protects files on POSIX; Windows ACLs are managed by the OS.
 */
export async function writeJson(path, data) {
  let serialized;
  try {
    serialized = JSON.stringify(data, null, 2);
    if (serialized === undefined) throw new Error();
  } catch { throw new StorageError('CGV_JSON_SERIALIZE_FAILED'); }
  // Do this before creating a replacement or changing the existing file.
  await readJson(path, undefined);
  const parent = dirname(path);
  const temp = join(parent, `.${basename(path)}.${randomUUID()}.tmp`);
  let handle;
  let created = false;
  try {
    await mkdir(parent, {recursive: true, mode: 0o700});
    handle = await open(temp, 'wx', 0o600);
    created = true;
    await handle.writeFile(serialized + '\n', 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, path);
    created = false;
    await syncDirectory(parent);
  } catch {
    throw new StorageError('CGV_STORAGE_WRITE_FAILED');
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (created) await unlink(temp).catch(() => {});
  }
}

/**
 * Cross-process exclusive lock. Existing locks always require manual review;
 * no PID-age guessing or automatic deletion of a possibly active process lock.
 * Ownership is checked before cleanup so a replaced lock is never removed.
 */
export async function withLock(path, fn) {
  const token = randomUUID();
  let handle;
  try {
    await mkdir(dirname(path), {recursive: true, mode: 0o700});
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    throw new StorageError(error.code === 'EEXIST' ? 'CGV_LOCK_EXISTS' : 'CGV_LOCK_CREATE_FAILED');
  }
  let operationFailed = false;
  let initialized = false;
  try {
    try {
      await handle.writeFile(JSON.stringify({pid: process.pid, createdAt: new Date().toISOString(), token}) + '\n', 'utf8');
      await handle.sync();
      initialized = true;
    } catch { throw new StorageError('CGV_LOCK_CREATE_FAILED'); }
    return await fn();
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    await handle.close().catch(() => {});
    try {
      if (initialized) {
        const current = await readJson(path);
        if (current?.token !== token) throw new StorageError('CGV_LOCK_OWNERSHIP_CHANGED');
        await unlink(path);
      }
      // If metadata creation failed, retain the incomplete lock for manual
      // review instead of deleting a file whose ownership cannot be verified.
    } catch (error) {
      if (!operationFailed) throw new StorageError(error.code === 'CGV_LOCK_OWNERSHIP_CHANGED' ? error.code : 'CGV_LOCK_RELEASE_FAILED');
    }
  }
}
