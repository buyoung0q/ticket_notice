import {setTimeout as delay} from 'node:timers/promises';

export class DiscordError extends Error {
  constructor(code) { super(code); this.name = 'DiscordError'; this.code = code; }
}
const requireThat = (condition, code) => { if (!condition) throw new DiscordError(code); };

/** Webhook is a credential: callers supply it through private config/environment. */
export function validateDiscordWebhook(value) {
  let url;
  try { url = new URL(value); } catch { throw new DiscordError('DISCORD_WEBHOOK_INVALID'); }
  requireThat(url.protocol === 'https:' && url.hostname === 'discord.com' && !url.port && !url.username && !url.password && !url.hash && !url.search && /^\/api\/(?:v10\/)?webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(url.pathname), 'DISCORD_WEBHOOK_INVALID');
  return url;
}

function safeText(value, limit = 250) {
  return String(value ?? '').replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').replace(/@/g, '@\u200b').replace(/([\\`*_~|<>\[\]])/g, '\\$1').slice(0, limit);
}

function publicBookingUrl(value) {
  try {
    const url = new URL(value);
    const publicKeys = new Set(['movNo', 'siteNo', 'scnYmd', 'scnSseq', 'scnsNo']);
    if (url.protocol === 'https:' && ['cgv.co.kr', 'www.cgv.co.kr'].includes(url.hostname) && !url.port && !url.username && !url.password && !url.hash && url.pathname.startsWith('/cnm/') && url.href.length <= 500 && [...url.searchParams.keys()].every(key => publicKeys.has(key))) return url.href;
  } catch {}
  return 'https://cgv.co.kr/cnm/movieBook';
}

/** One opening event per message, below Discord's 2000-character limit. */
export function formatShowtimeNotification(event) {
  if(['service-error','service-recovered'].includes(event.kind)){
    return {content:`${event.kind==='service-error'?'⚠️ 용산 IMAX 감시 상태':'✅ 용산 IMAX 감시 복구'}: ${safeText(event.code)}\n${safeText(event.detail??'')}\n확인: ${safeText(event.detectedAt)}`,allowed_mentions:{parse:[]}};
  }
  const s = event.showtime;
  requireThat(s && ['showtime-opened','showtime-preparing'].includes(event.kind), 'DISCORD_EVENT_INVALID');
  const preparing=event.kind==='showtime-preparing';
  const stock = s.availableSeats === null ? '잔여석 미확인' : `잔여 ${safeText(s.availableSeats)}석 (좌석 위치 미확인)`;
  const content = [
    preparing?'⏳ **용산 CGV IMAX 예매 준비중 감지**':'🎬 **용산 CGV IMAX 예매 오픈 감지**',
    `영화: ${safeText(s.movieTitle)}`,
    `극장: ${safeText(s.theaterName)} · ${safeText(s.auditoriumName)} · ${safeText(s.format)}`,
    `상영: ${safeText(s.date)} ${safeText(s.startTime)} (한국시간)`,
    preparing?'현재 예매 준비중입니다. 오픈 예정 시각을 의미하지 않습니다.':stock,
    `예매: <${publicBookingUrl(s.bookingUrl)}>`,
    `확인: ${safeText(event.detectedAt, 50)} · 알림 ${safeText(event.id, 100)}`,
    '좌석 확보나 예매 완료를 의미하지 않습니다.'
  ].join('\n');
  return {content: content.slice(0, 2000), allowed_mentions: {parse: []}};
}

/**
 * Only known rejected requests (429) are retried. A timeout/5xx is ambiguous:
 * preserve the outbox for the caller instead of immediately duplicating a POST.
 * Discord retry_after and Retry-After are seconds, including fractional values.
 * https://docs.discord.com/developers/topics/rate-limits
 */
export async function sendDiscordWebhook(webhook, content, {
  fetchImpl = fetch, sleep = delay, timeoutMs = 15000, maxRetries = 2, maxRetryDelayMs = 60000
} = {}) {
  const url = validateDiscordWebhook(webhook);
  requireThat(Number.isInteger(maxRetries) && maxRetries >= 0 && maxRetries <= 5 && Number.isFinite(timeoutMs) && timeoutMs > 0 && Number.isFinite(maxRetryDelayMs) && maxRetryDelayMs >= 0, 'DISCORD_OPTIONS_INVALID');
  const body = typeof content === 'string' ? content : content?.content;
  requireThat(typeof body === 'string' && body.length > 0 && body.length <= 2000, 'DISCORD_CONTENT_INVALID');
  // wait=true asks Discord to confirm message creation instead of a fire-and-forget response.
  url.searchParams.set('wait', 'true');
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetchImpl(url.href, {method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: {'content-type': 'application/json'}, body: JSON.stringify({content: body, allowed_mentions: {parse: []}})});
    } catch { throw new DiscordError('DISCORD_WRITE_OUTCOME_UNKNOWN'); }
    if (response.ok) return {delivered: true};
    if (response.status !== 429) throw new DiscordError(response.status >= 500 ? 'DISCORD_WRITE_OUTCOME_UNKNOWN' : `DISCORD_HTTP_${response.status}`);
    let payload;
    try { payload = await response.json(); } catch { payload = null; }
    const seconds = [payload?.retry_after, response.headers.get('retry-after')]
      .filter(v => v !== null && v !== undefined && v !== '')
      .map(Number).filter(v => Number.isFinite(v) && v >= 0);
    const retryMs = seconds.length ? Math.ceil(Math.max(...seconds) * 1000) : null;
    if (attempt >= maxRetries || retryMs === null || retryMs > maxRetryDelayMs) throw Object.assign(new DiscordError('DISCORD_RATE_LIMITED'),{retryAfterMs:retryMs??0});
    await sleep(Math.max(retryMs, 50));
  }
}
