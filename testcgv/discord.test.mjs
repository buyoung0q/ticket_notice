import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDiscordWebhook, formatShowtimeNotification, sendDiscordWebhook} from '../ticketcgv/discord.mjs';

const webhook = 'https://discord.com/api/webhooks/123456789/FAKE_TEST_TOKEN';
const event = {id: 'public-event-id', kind: 'showtime-opened', detectedAt: '2026-11-28T05:00:00Z', showtime: {movieTitle: '듄-파트 3', theaterName: '용산아이파크몰', auditoriumName: 'IMAX관', format: 'IMAX LASER 2D', date: '2026-12-16', startTime: '13:10', availableSeats: 5, bookingUrl: 'https://cgv.co.kr/cnm/movieBook'}};

test('webhook validation rejects arbitrary destinations and credential URL tricks', () => {
  assert.equal(validateDiscordWebhook(webhook).hostname, 'discord.com');
  for (const url of ['http://discord.com/api/webhooks/1/token', 'https://discord.com.evil.test/api/webhooks/1/token', 'https://user:pass@discord.com/api/webhooks/1/token', webhook + '?redirect=evil', webhook + '#fragment', 'https://discord.com/api/users/@me', 'https://127.0.0.1/api/webhooks/1/token']) {
    assert.throws(() => validateDiscordWebhook(url), {code: 'DISCORD_WEBHOOK_INVALID'});
  }
});

test('formatting bounds user-derived strings, suppresses mentions and distinguishes stock from desired seats', () => {
  const payload = formatShowtimeNotification({...event, showtime: {...event.showtime, movieTitle: '@everyone <@123> **'.repeat(1000), bookingUrl: 'https://evil.test'}});
  assert.ok(payload.content.length <= 2000);
  assert.equal(payload.content.includes('@everyone'), false);
  assert.match(payload.content, /좌석 위치 미확인/);
  assert.match(payload.content, /https:\/\/cgv.co.kr\/cnm\/movieBook/);
  assert.deepEqual(payload.allowed_mentions, {parse: []});
  const privateQuery = formatShowtimeNotification({...event, showtime: {...event.showtime, bookingUrl: 'https://cgv.co.kr/cnm/movieBook?token=private-session'}});
  assert.equal(privateQuery.content.includes('private-session'), false);
});

test('POST asks for confirmed delivery and cannot enable caller supplied mentions', async () => {
  let request;
  const result = await sendDiscordWebhook(webhook, {content: 'hello @everyone', allowed_mentions: {parse: ['everyone']}}, {fetchImpl: async (url, options) => { request = {url, options}; return Response.json({id: 'message'}); }});
  assert.equal(result.delivered, true);
  assert.equal(new URL(request.url).searchParams.get('wait'), 'true');
  assert.equal(request.options.redirect, 'manual');
  assert.deepEqual(JSON.parse(request.options.body).allowed_mentions, {parse: []});
});

test('429 honors the longer body/header wait before bounded retry', async () => {
  let calls = 0;
  const waits = [];
  await sendDiscordWebhook(webhook, 'hello', {sleep: async ms => waits.push(ms), fetchImpl: async () => ++calls === 1 ? Response.json({retry_after: 0.25}, {status: 429, headers: {'retry-after': '0.5'}}) : Response.json({id: 'message'})});
  assert.deepEqual(waits, [500]);
  assert.equal(calls, 2);
});

test('long, missing or exhausted Retry-After preserves failure without fast retry', async () => {
  for (const body of [{retry_after: 120}, {}]) {
    let calls = 0;
    await assert.rejects(sendDiscordWebhook(webhook, 'hello', {fetchImpl: async () => { calls++; return Response.json(body, {status: 429}); }, sleep: async () => assert.fail('unexpected sleep')}), {code: 'DISCORD_RATE_LIMITED'});
    assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(sendDiscordWebhook(webhook, 'hello', {maxRetries: 1, sleep: async () => {}, fetchImpl: async () => { calls++; return Response.json({retry_after: 0}, {status: 429}); }}), {code: 'DISCORD_RATE_LIMITED'});
  assert.equal(calls, 2);
});

test('timeouts and server failures are not immediately replayed or leaked', async () => {
  for (const mode of ['throw', '500', '302']) {
    let calls = 0;
    await assert.rejects(sendDiscordWebhook(webhook, 'hello', {fetchImpl: async () => { calls++; if (mode === 'throw') throw Error(webhook); return new Response(webhook, {status: Number(mode)}); }}), error => {
      assert.equal(error.message.includes('FAKE_TEST_TOKEN'), false);
      assert.equal(error.code, mode === '302' ? 'DISCORD_HTTP_302' : 'DISCORD_WRITE_OUTCOME_UNKNOWN');
      return true;
    });
    assert.equal(calls, 1);
  }
});
