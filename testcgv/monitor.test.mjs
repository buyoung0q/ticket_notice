import test from 'node:test';
import assert from 'node:assert/strict';
import {createMonitorState, updateMonitorState, showtimeKey, acknowledgeNotifications, dispatchNotifications} from '../ticketcgv/monitor.mjs';

const now = '2026-11-28T05:00:00.000Z';
const show = (patch = {}) => ({id: 'show-1', movieId: 'movie-1', movieTitle: '듄-파트 3', theaterId: 'verified-yongsan', theaterName: '용산아이파크몰', auditoriumId: 'imax-1', auditoriumName: 'IMAX관', format: 'IMAX LASER 2D', date: '2026-12-16', startTime: '13:10', availableSeats: 5, bookingUrl: 'https://cgv.co.kr/cnm/movieBook', ...patch});
const scan = (state, shows, options = {}) => updateMonitorState(state, shows, {checkedAt: now, ...options});

test('first complete scan is silent; another movie and evening show are still opening events', () => {
  const initial = createMonitorState();
  const baseline = scan(initial, [show()]);
  assert.equal(initial.initialized, false);
  assert.equal(baseline.baselineCreated, true);
  assert.equal(baseline.state.outbox.length, 0);
  const second = scan(baseline.state, [show(), show({id: 'show-2', movieId: 'different-film', movieTitle: '다른 영화', startTime: '22:25'})]);
  assert.equal(second.newShowtimes.length, 1);
  assert.equal(second.state.outbox[0].showtime.movieTitle, '다른 영화');
  assert.equal(second.state.outbox[0].showtime.startTime, '22:25');
});

test('scope excludes other cinemas and non-IMAX without inventing a cinema ID', () => {
  const result = scan(createMonitorState(), [show(), show({id: 'other', theaterName: '왕십리'}), show({id: '2d', format: '2D'})], {notifyExisting: true});
  assert.equal(result.newShowtimes.length, 1);
  const byId = scan(createMonitorState({theaterId: 'verified-yongsan', format: 'IMAX'}), [show({theaterName: 'renamed'})], {notifyExisting: true});
  assert.equal(byId.newShowtimes.length, 1);
});

test('duplicate scan and stock changes do not resend an opening event', () => {
  const first = scan(createMonitorState(), [show(), show()], {notifyExisting: true});
  assert.equal(first.state.outbox.length, 1);
  const ack = acknowledgeNotifications(first.state, [first.state.outbox[0].id]);
  const next = scan(ack, [show({availableSeats: 20})]);
  assert.equal(next.state.outbox.length, 0);
  assert.equal(next.newShowtimes.length, 0);
  assert.equal(next.state.seen[showtimeKey(show())].availableSeats, 20);
});

test('incomplete scan cannot create baseline or erase seen/outbox', () => {
  const initial = createMonitorState();
  const partial = scan(initial, [show()], {complete: false, notifyExisting: true});
  assert.deepEqual(partial.state, initial);
  assert.equal(partial.skipped, true);
  const full = scan(initial, [show()], {notifyExisting: true}).state;
  assert.deepEqual(scan(full, null, {complete: false}).state, full);
});

test('empty scan, reappearance and JSON restart preserve identity and pending delivery', () => {
  let state = scan(createMonitorState(), [show()], {notifyExisting: true}).state;
  state = JSON.parse(JSON.stringify(state));
  state = scan(state, []).state;
  const next = scan(state, [show()]);
  assert.equal(next.newShowtimes.length, 0);
  assert.equal(next.state.outbox.length, 1);
  assert.equal(Object.keys(next.state.seen).length, 1);
});

test('reused show identifiers on different dates remain distinct', () => {
  const first = scan(createMonitorState(), [show()]).state;
  const next = scan(first, [show({date: '2026-12-17'})]);
  assert.equal(next.newShowtimes.length, 1);
  assert.notEqual(showtimeKey(show()), showtimeKey(show({date: '2026-12-17'})));
});

test('invalid complete response rejects without mutating previous state; raw private fields are omitted', () => {
  const previous = createMonitorState();
  assert.throws(() => scan(previous, [show({date: '2026-02-31'})]), {code: 'CGV_SHOWTIME_DATE_INVALID'});
  assert.equal(previous.initialized, false);
  const state = scan(previous, [show({cookie: 'secret', memberId: 123})], {notifyExisting: true}).state;
  assert.equal(JSON.stringify(state).includes('secret'), false);
  assert.equal(JSON.stringify(state).includes('memberId'), false);
  assert.throws(() => scan({...previous, outbox: [null]}, []), {code: 'CGV_MONITOR_OUTBOX_INVALID'});
});

test('confirmed delivery is persisted individually; failure retains failed and later events', async () => {
  const state = scan(createMonitorState(), [show(), show({id: '2'}), show({id: '3'})], {notifyExisting: true}).state;
  let calls = 0;
  const persisted = [];
  const result = await dispatchNotifications(state, async () => { if (++calls === 2) throw new Error('https://discord.com/api/webhooks/private'); }, {persist: async data => persisted.push(data)});
  assert.equal(result.delivered.length, 1);
  assert.equal(result.state.outbox.length, 2);
  assert.deepEqual(result.failed, [{id: state.outbox[1].id, code: 'DISCORD_DELIVERY_FAILED'}]);
  assert.equal(persisted.length, 1);
  assert.equal(state.outbox.length, 3);
});

test('disk failure after delivery stops and exposes unacknowledged state for recovery', async () => {
  const state = scan(createMonitorState(), [show()], {notifyExisting: true}).state;
  let sends = 0;
  await assert.rejects(dispatchNotifications(state, async () => { sends++; }, {persist: async () => { throw Error('disk'); }}), error => {
    assert.equal(error.code, 'CGV_MONITOR_PERSIST_FAILED_AFTER_SEND');
    assert.equal(error.state.outbox.length, 1);
    return true;
  });
  assert.equal(sends, 1);
});
