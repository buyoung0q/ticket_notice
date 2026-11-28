import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile, writeFile, readdir, stat, unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readJson, writeJson, withLock} from '../ticketcgv/storage.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-cgv-storage-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

test('read fallback only for missing files; accepts Windows UTF-8 BOM JSON', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'state.json');
  assert.deepEqual(await readJson(path, {initialized: false}), {initialized: false});
  assert.equal(await readJson(path), undefined);
  await writeFile(path, '\uFEFF{"initialized":true}');
  assert.deepEqual(await readJson(path), {initialized: true});
  await assert.rejects(readJson(dir, {}), {code: 'CGV_STORAGE_READ_FAILED'});
});

test('atomic replacement saves complete data and cleans sibling temporary files', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'runtime', 'state.json');
  await writeJson(path, {outbox: [{id: 'event-1'}]});
  await writeJson(path, {outbox: [], counter: 2});
  assert.deepEqual(await readJson(path), {outbox: [], counter: 2});
  assert.deepEqual(await readdir(join(dir, 'runtime')), ['state.json']);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('corrupt existing JSON is preserved by both read and write', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'private.json');
  const broken = '{"secret":"private-value",';
  await writeFile(path, broken);
  for (const operation of [() => readJson(path, {}), () => writeJson(path, {outbox: []})]) {
    await assert.rejects(operation(), error => {
      assert.equal(error.code, 'CGV_JSON_CORRUPT');
      assert.equal(error.message.includes('private-value'), false);
      return true;
    });
  }
  assert.equal(await readFile(path, 'utf8'), broken);
  assert.deepEqual(await readdir(dir), ['private.json']);
});

test('serialization failure leaves original state and directory unchanged', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'state.json');
  await writeJson(path, {saved: true});
  const cyclic = {}; cyclic.self = cyclic;
  for (const bad of [undefined, cyclic, {big: 1n}]) await assert.rejects(writeJson(path, bad), {code: 'CGV_JSON_SERIALIZE_FAILED'});
  assert.deepEqual(await readJson(path), {saved: true});
  assert.deepEqual(await readdir(dir), ['state.json']);
});

test('lock metadata records PID; competing execution is rejected; lock removed after success', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'run.lock');
  const result = await withLock(path, async () => {
    const metadata = await readJson(path);
    assert.equal(metadata.pid, process.pid);
    assert.ok(Number.isFinite(Date.parse(metadata.createdAt)));
    assert.match(metadata.token, /^[0-9a-f-]+$/);
    await assert.rejects(withLock(path, () => assert.fail('competing body ran')), {code: 'CGV_LOCK_EXISTS'});
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(await readJson(path), undefined);
});

test('callback errors propagate and still release own lock', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'run.lock');
  const original = new Error('operation failed');
  await assert.rejects(withLock(path, async () => { throw original; }), error => error === original);
  assert.equal(await readJson(path), undefined);
});

test('existing stale or malformed lock is never automatically broken', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'run.lock');
  for (const content of ['{"pid":0,"createdAt":"2000-01-01"}', 'broken lock']) {
    await writeFile(path, content);
    await assert.rejects(withLock(path, () => assert.fail('body ran')), {code: 'CGV_LOCK_EXISTS'});
    assert.equal(await readFile(path, 'utf8'), content);
  }
});

test('lock cleanup does not delete a replacement owned by another process', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'run.lock');
  await assert.rejects(withLock(path, async () => {
    await unlink(path);
    await writeFile(path, '{"pid":123,"token":"replacement"}');
  }), {code: 'CGV_LOCK_OWNERSHIP_CHANGED'});
  assert.equal((await readJson(path)).token, 'replacement');
});
