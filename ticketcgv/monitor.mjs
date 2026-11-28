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
  return {version: 2, scope: validateScope(scope), initialized: false, checkedAt: null, observedDates:{}, preparingDates:{}, seen: {}, outbox: []};
}

export function validateMonitorState(state) {
  requireThat([1,2].includes(state?.version) && typeof state.initialized === 'boolean' && state.seen && typeof state.seen === 'object' && !Array.isArray(state.seen) && Array.isArray(state.outbox), 'CGV_MONITOR_STATE_INVALID');
  validateScope(state.scope);
  requireThat(state.outbox.every(e => e && text(e.id) && text(e.detectedAt) && (
    ['showtime-opened','showtime-preparing'].includes(e.kind)&&e.showtime ||
    ['service-error','service-recovered'].includes(e.kind)&&text(e.code)
  )), 'CGV_MONITOR_OUTBOX_INVALID');
  if(state.version===2)requireThat(state.observedDates&&state.preparingDates&&typeof state.observedDates==='object'&&typeof state.preparingDates==='object'&&!Array.isArray(state.observedDates)&&!Array.isArray(state.preparingDates),'CGV_MONITOR_STATE_INVALID');
  return state;
}

export function upgradeState(previous){
  validateMonitorState(previous);
  const state=structuredClone(previous);
  if(state.version===1){
    state.version=2;state.observedDates={};state.preparingDates={};
    for(const show of Object.values(state.seen)){
      show.bookingState=show.availableSeats===0?'sold_out':'open';show.revision=1;
    }
  }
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
  const bookingState=s.bookingState??(s.availableSeats===0?'sold_out':'open');
  requireThat(['preparing','open','sold_out','closed'].includes(bookingState),'CGV_SHOWTIME_STATE_INVALID');
  return {...Object.fromEntries(['id', 'movieId', 'movieTitle', 'theaterId', 'theaterName', 'auditoriumId', 'auditoriumName', 'format', 'date', 'startTime', 'availableSeats', 'bookingUrl'].map(k => [k, s[k] ?? null])),bookingState};
}

/** Commit a complete single-date observation; other dates stay untouched. */
export function observeDate(previous,date,showtimes,{notifyExisting=false,checkedAt=new Date().toISOString()}={}){
  const state=upgradeState(previous);
  requireThat(/^\d{4}-\d{2}-\d{2}$/.test(date)&&Array.isArray(showtimes)&&Number.isFinite(Date.parse(checkedAt)),'CGV_MONITOR_SCAN_INVALID');
  const baseline=!state.initialized&&!Object.hasOwn(state.observedDates,date);
  const scoped=new Map();
  for(const row of showtimes){
    const show=publicShowtime(row);
    requireThat(show.date===date,'CGV_DATE_SELECTION_MISMATCH');
    if(matchesMonitorScope(show,state.scope))scoped.set(showtimeKey(show),show);
  }
  const events=[];
  for(const [key,show] of scoped){
    const old=state.seen[key];
    const changed=old?.bookingState!==show.bookingState;
    const revision=(old?.revision??0)+(changed?1:0);
    let kind=null;
    if(changed&&show.bookingState==='preparing')kind='showtime-preparing';
    if(['open','sold_out'].includes(show.bookingState)){
      if(!old&&(!baseline||notifyExisting)||old&&['preparing','closed'].includes(old.bookingState))kind='showtime-opened';
    }
    if(kind){
      const event={id:`${key}:${revision}:${kind}`,kind,showtime:show,detectedAt:checkedAt};
      events.push(event);state.outbox.push(event);
    }
    state.seen[key]={...show,revision};
  }
  state.observedDates[date]=checkedAt;
  if([...scoped.values()].some(s=>s.bookingState==='preparing'))state.preparingDates[date]=true;
  else delete state.preparingDates[date];
  state.checkedAt=checkedAt;
  return {state,events,baselineCreated:baseline};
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
  const dates = new Map();
  for (const raw of showtimes) {
    const show = publicShowtime(raw);
    if(!dates.has(show.date))dates.set(show.date,[]);
    dates.get(show.date).push(show);
  }
  let state = upgradeState(previous);
  const baselineCreated = !state.initialized;
  const newShowtimes = [];
  for(const [date,rows] of dates){
    const result=observeDate(state,date,rows,{notifyExisting,checkedAt});state=result.state;
    newShowtimes.push(...result.events.filter(e=>e.kind==='showtime-opened').map(e=>e.showtime));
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
