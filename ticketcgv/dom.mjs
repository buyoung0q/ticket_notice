// Read-only DOM readers. Class prefixes were observed on CGV on 2026-11-28.
// Hashed suffixes intentionally are not part of the contract.
export const selectors = {
  days: 'button[class*="dayScroll_scrollItem"]',
  movies: 'div[class*="accordion_container"]',
  screens: 'div[class*="screenInfo_contentWrap"]',
  times: 'button[class*="screenInfo_timeLink"]',
};

export function koreaToday(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600000).toISOString().slice(0, 10);
}

export function calendarDates(buttons, today = koreaToday()) {
  if (!Array.isArray(buttons) || !buttons.length) throw Object.assign(new Error('CALENDAR_SCHEMA'), {code:'CALENDAR_SCHEMA'});
  const start = new Date(`${today}T00:00:00Z`);
  return buttons.map((button, index) => {
    const day = new Date(start.getTime() + index * 86400000);
    const text = button.text.replace(/\s+/g, ' ').trim();
    const match = text.match(/^(오늘|[일월화수목금토])\s*(?:(\d{1,2})\.)?(\d{1,2})$/);
    const weekday = '일월화수목금토'[day.getUTCDay()];
    if (!match || Number(match[3]) !== day.getUTCDate() || (match[2] && Number(match[2]) !== day.getUTCMonth()+1) || (match[1] === '오늘' ? index !== 0 : match[1] !== weekday)) {
      throw Object.assign(new Error('CALENDAR_DATE_MISMATCH'), {code:'CALENDAR_DATE_MISMATCH'});
    }
    return {...button, index, text, date:day.toISOString().slice(0,10)};
  });
}

// Runs inside a browser through page.evaluate; no API calls or hidden app state.
export function readScheduleDom() {
  const records = [];
  for (const movie of document.querySelectorAll('div[class*="accordion_container"]')) {
    const title = movie.querySelector('h2')?.innerText?.trim();
    if (!title) continue;
    for (const screen of movie.querySelectorAll('div[class*="screenInfo_contentWrap"]')) {
      const heading = screen.querySelector('h3');
      if (!heading) continue;
      const format = heading.querySelector('span')?.innerText?.trim() ?? '';
      const auditoriumName = [...heading.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent).join('').trim();
      for (const button of screen.querySelectorAll('button[class*="screenInfo_timeLink"]')) {
        const time = button.querySelector('[class*="screenInfo_start"]')?.textContent?.trim();
        const status = button.querySelector('[class*="screenInfo_status"]')?.textContent?.replace(/\s/g,'') ?? '';
        const seats = status.match(/^(\d+)\/(\d+)석/);
        records.push({movieTitle:title,auditoriumName,format,startTime:time,
          availableSeats:seats ? Number(seats[1]) : status.includes('매진') ? 0 : null,
          bookable:!button.disabled && button.getAttribute('aria-disabled')!=='true',status});
      }
    }
  }
  return records;
}

export function normalizeSchedule(records, {date, theaterName = '용산아이파크몰'}) {
  const shows = new Map();
  for (const row of records) {
    if (!row.movieTitle || !row.auditoriumName || !/^\d{2}:[0-5]\d$/.test(row.startTime ?? '')) throw Object.assign(new Error('SCHEDULE_SCHEMA'),{code:'SCHEDULE_SCHEMA'});
    if (!/IMAX/i.test(row.format)) continue;
    const status=String(row.status??'').replace(/\s/g,'');
    const bookingState=status.includes('예매준비중')?'preparing':row.bookable?'open':status.includes('매진')?'sold_out':status.includes('예매종료')?'closed':null;
    if(!bookingState)throw Object.assign(new Error('CGV_SCHEDULE_STATUS_UNKNOWN'),{code:'CGV_SCHEDULE_STATUS_UNKNOWN'});
    const id = JSON.stringify([theaterName,row.auditoriumName,row.movieTitle,row.format,date,row.startTime]);
    if (shows.has(id)) throw Object.assign(new Error('AMBIGUOUS_SHOWTIME'),{code:'AMBIGUOUS_SHOWTIME'});
    shows.set(id,{...row,bookingState,id,date,theaterName,theaterId:`ui:${theaterName}`,movieId:`ui:${row.movieTitle}`,auditoriumId:`ui:${row.auditoriumName}`,identitySource:'visible-ui',bookingUrl:'https://cgv.co.kr/cnm/movieBook/cinema',
      availableSeats:bookingState==='sold_out'?0:bookingState==='open'?row.availableSeats:null});
  }
  return [...shows.values()];
}
