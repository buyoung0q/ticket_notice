import {createHash} from 'node:crypto';

export const DEFAULT_SCOPE = Object.freeze({theaterName: '용산아이파크몰', format: 'IMAX'});

export class MonitorError extends Error {
  constructor(code) { super(code); this.name = 'MonitorError'; this.code = code; }
}
const requireThat = (condition, code) => { if (!condition) throw new MonitorError(code); };
const text = value => typeof value === 'string' && value.length > 0;
const theaterName = value => String(value ?? '').replace(/^CGV\s*/i, '').trim();

function validateScope(scope) {
  requireThat(scope && (text(scope.theaterId) || text(scope.theaterName)) && scope.format === 'IMAX', 'CGV_MONITOR_SCOPE_INVALID');
  return {theaterName: scope.theaterName ?? '', format: 'IMAX', ...(scope.theaterId ? {theaterId: scope.theaterId} : {})};
}

/** JSON-serializable state. Persist atomically before sending its outbox. */
export function createMonitorState(scope = DEFAULT_SCOPE) {
  return {version: 1, scope: validateScope(scope), initialized: false, checkedAt: null, seen: {}, outbox: []};
}

export function validateMonitorState(state) {
  requireThat(state?.version === 1 && typeof state.initialized === 'boolean' && state.seen && typeof state.seen === 'object' && !Array.isArray(state.seen) && Array.isArray(state.outbox), 'CGV_MONITOR_STATE_INVALID');
  validateScope(state.scope);
  requireThat(state.outbox.every(e => e && text(e.id) && e.kind === 'showtime-opened' && e.showtime && text(e.detectedAt)), 'CGV_MONITOR_OUTBOX_INVALID');
  return state;
}

/** Scoped to the chosen cinema and IMAX; deliberately no film/date/time preference. */
export function matchesMonitorScope(showtime, scope = DEFAULT_SCOPE) {
  validateScope(scope);
  const cinemaMatches = scope.theaterId
    ? String(showtime.theaterId) === scope.theaterId
    : theaterName(showtime.theaterName) === theaterName(scope.theaterName);
  return cinemaMatches && /\bIMAX\b/i.test(String(showtime.format ?? ''));
}

/** Stable identity ignores stock changes. IDs alone may repeat across cinemas/dates. */
export function showtimeKey(showtime) {
  return createHash('sha256').update(JSON.stringify([
    String(showtime.theaterId), String(showtime.auditoriumId), showtime.date,
    showtime.startTime, String(showtime.movieId), String(showtime.id)
  ])).digest('hex');
}

function publicShowtime(s) {
  requireThat(s && ['id', 'movieId', 'theaterId', 'auditoriumId'].every(k => (text(s[k]) || Number.isSafeInteger(s[k]))), 'CGV_SHOWTIME_ID_INVALID');
  requireThat(['movieTitle', 'theaterName', 'auditoriumName', 'format'].every(k => text(s[k])), 'CGV_SHOWTIME_SCHEMA_INVALID');
  requireThat(/^\d{4}-\d{2}-\d{2}$/.test(s.date) && Number.isFinite(Date.parse(s.date)) && new Date(s.date).toISOString().slice(0, 10) === s.date, 'CGV_SHOWTIME_DATE_INVALID');
  requireThat(/^(?:[0-3]\d|4[0-7]):[0-5]\d$/.test(s.startTime), 'CGV_SHOWTIME_TIME_INVALID');
  requireThat(s.availableSeats === null || (Number.isSafeInteger(s.availableSeats) && s.availableSeats >= 0), 'CGV_SHOWTIME_STOCK_INVALID');
  // Never persist raw HTTP responses, headers, cookies, or account fields.
  return Object.fromEntries(['id', 'movieId', 'movieTitle', 'theaterId', 'theaterName', 'auditoriumId', 'auditoriumName', 'format', 'date', 'startTime', 'availableSeats', 'bookingUrl'].map(k => [k, s[k] ?? null]));
}

/**
 * First complete scan establishes a silent baseline unless notifyExisting=true.
 * Incomplete/failed scans cannot establish a baseline, remove history, or alert.
 * Disappearing/reappearing schedules retain their identity indefinitely; no
 * delete-and-reinsert alerts. Stock changes do not generate opening alerts.
 */
export function updateMonitorState(previous, showtimes, {complete = true, notifyExisting = false, checkedAt = new Date().toISOString()} = {}) {
  validateMonitorState(previous);
  requireThat(typeof complete === 'boolean', 'CGV_MONITOR_COMPLETENESS_REQUIRED');
  if (!complete) return {state: structuredClone(previous), newShowtimes: [], baselineCreated: false, skipped: true};
  requireThat(Array.isArray(showtimes) && text(checkedAt) && Number.isFinite(Date.parse(checkedAt)), 'CGV_MONITOR_SCAN_INVALID');
  const scoped = new Map();
  for (const raw of showtimes) {
    const show = publicShowtime(raw);
    if (matchesMonitorScope(show, previous.scope)) scoped.set(showtimeKey(show), show);
  }
  const state = structuredClone(previous);
  const baselineCreated = !state.initialized;
  const newShowtimes = [];
  for (const [key, showtime] of [...scoped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!Object.hasOwn(state.seen, key) && (state.initialized || notifyExisting)) {
      newShowtimes.push(showtime);
      state.outbox.push({id: key, kind: 'showtime-opened', showtime, detectedAt: checkedAt});
    }
    state.seen[key] = showtime;
  }
  state.initialized = true;
  state.checkedAt = checkedAt;
  return {state, newShowtimes, baselineCreated, skipped: false};
}

/** Acknowledge only confirmed sends, preserving all historical identities. */
export function acknowledgeNotifications(previous, eventIds) {
  validateMonitorState(previous);
  const ids = new Set(eventIds);
  const state = structuredClone(previous);
  state.outbox = state.outbox.filter(event => !ids.has(event.id));
  return state;
}

/**
 * Send pending events in order. Caller must save the populated outbox first.
 * A failed send retains that event and stops this batch (including on 429).
 * persist runs after each confirmed send. Delivery is at-least-once: a crash
 * between Discord accepting a message and persisting its acknowledgement can
 * duplicate that message on restart. The public event ID permits recognition.
 */
export async function dispatchNotifications(previous, send, {persist = async () => {}} = {}) {
  validateMonitorState(previous);
  let state = structuredClone(previous);
  const delivered = [];
  const failed = [];
  for (const event of previous.outbox) {
    try { await send(event); }
    catch (error) {
      const code = /^DISCORD_[A-Z0-9_]+$/.test(error?.code ?? '') ? error.code : 'DISCORD_DELIVERY_FAILED';
      failed.push({id: event.id, code});
      break;
    }
    const next = acknowledgeNotifications(state, [event.id]);
    try { await persist(next); }
    catch {
      const error = new MonitorError('CGV_MONITOR_PERSIST_FAILED_AFTER_SEND');
      error.state = state;
      throw error;
    }
    state = next;
    delivered.push(event.id);
  }
  return {state, delivered, failed};
}
