import test from 'node:test';
import assert from 'node:assert/strict';
import {calendarDates,koreaToday,normalizeSchedule} from '../ticketcgv/dom.mjs';
import {createMonitorState,updateMonitorState} from '../ticketcgv/monitor.mjs';
test('calendar resolves year rollover and ignores the incorrect display month heading',()=>{
  assert.equal(koreaToday(new Date('2026-12-31T16:00:00Z')),'2027-01-01');
  const dates=calendarDates([{text:'오늘 31',disabled:false},{text:'금 1.1',disabled:true},{text:'토 02',disabled:false}],'2026-12-31');
  assert.deepEqual(dates.map(d=>d.date),['2026-12-31','2027-01-01','2027-01-02']);
  assert.equal(dates[1].disabled,true);
});
test('calendar rejects missing days or mismatched weekdays instead of using wrong dates',()=>{
  assert.throws(()=>calendarDates([{text:'오늘 28'},{text:'월 30'}],'2026-11-28'),{code:'CALENDAR_DATE_MISMATCH'});
  assert.throws(()=>calendarDates([{text:'오늘 28'},{text:'월 29'}],'2026-11-28'),{code:'CALENDAR_DATE_MISMATCH'});
});
test('visible UI records integrate with monitor with explicitly synthetic identities',()=>{
  const row={movieTitle:'영화 A',auditoriumName:'IMAX관',format:'IMAX LASER 2D',startTime:'19:20',availableSeats:40,bookable:true};
  const shows=normalizeSchedule([row,{...row,movieTitle:'영화 B',startTime:'25:30'},{...row,format:'2D'}],{date:'2026-12-16'});
  assert.equal(shows.length,2);assert.equal(shows[0].identitySource,'visible-ui');
  assert.ok(shows[0].movieId.startsWith('ui:'));
  const result=updateMonitorState(createMonitorState(),shows,{notifyExisting:true});
  assert.equal(result.newShowtimes.length,2);
});
test('duplicate showtime and missing schema stop instead of creating false alerts',()=>{
  const row={movieTitle:'A',auditoriumName:'IMAX관',format:'IMAX',startTime:'10:00',availableSeats:0,bookable:false,status:'매진'};
  assert.throws(()=>normalizeSchedule([row,row],{date:'2026-12-16'}),{code:'AMBIGUOUS_SHOWTIME'});
  assert.throws(()=>normalizeSchedule([{...row,startTime:undefined}],{date:'2026-12-16'}),{code:'SCHEDULE_SCHEMA'});
});
test('preparing and sold-out rows retain distinct explicit states',()=>{
  const row={movieTitle:'A',auditoriumName:'IMAX관',format:'IMAX',startTime:'10:00',availableSeats:null,bookable:false,status:'예매준비중'};
  assert.equal(normalizeSchedule([row],{date:'2026-12-16'})[0].bookingState,'preparing');
  assert.equal(normalizeSchedule([{...row,status:'매진'}],{date:'2026-12-16'})[0].bookingState,'sold_out');
  assert.throws(()=>normalizeSchedule([{...row,status:'unknown'}],{date:'2026-12-16'}),{code:'CGV_SCHEDULE_STATUS_UNKNOWN'});
});
