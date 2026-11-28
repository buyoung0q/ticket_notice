import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMonitorState,observeDate,upgradeState,showtimeKey} from '../ticketcgv/monitor.mjs';
import {StateStore,DeliveryWorker,processDate,recoveryPolicy,runNoticeService} from '../ticketcgv/service.mjs';
import {DateScheduler} from '../ticketcgv/scheduler.mjs';

const date='2026-12-16',date2='2026-12-17';
const show=(patch={})=>({id:'one',movieId:'film',movieTitle:'영화',theaterId:'ui:용산아이파크몰',theaterName:'용산아이파크몰',auditoriumId:'ui:IMAX관',auditoriumName:'IMAX관',format:'IMAX LASER 2D',date,startTime:'13:10',availableSeats:10,bookingState:'open',bookingUrl:'https://cgv.co.kr/cnm/movieBook',...patch});
const memoryStore=(state=createMonitorState())=>new StateStore(state,async()=>{});
const cfg={theaterName:'용산아이파크몰',pollSeconds:180,priorityPollSeconds:15,scanDays:32,notifyExisting:false,retryBaseSeconds:1,retryMaxSeconds:10,maxConsecutiveFailures:3};
async function temp(t){const dir=await mkdtemp(join(tmpdir(),'notice-service-'));t.after(()=>rm(dir,{recursive:true,force:true}));return join(dir,'blocked.json');}

test('initial preparing discovery alerts; open -> preparing -> open repeats get unique durable IDs',()=>{
  let s=createMonitorState();
  s=observeDate(s,date,[show()]).state;
  assert.equal(s.outbox.length,0);
  const states=['preparing','preparing','open','sold_out','open','preparing','open'];
  for(const bookingState of states)s=observeDate(s,date,[show({bookingState})]).state;
  assert.deepEqual(s.outbox.map(e=>e.kind),['showtime-preparing','showtime-opened','showtime-preparing','showtime-opened']);
  assert.equal(new Set(s.outbox.map(e=>e.id)).size,4);
  const initial=observeDate(createMonitorState(),date,[show({bookingState:'preparing'})]);
  assert.equal(initial.events[0].kind,'showtime-preparing');
});

test('partial date observations never erase another date or silence a later observed change',()=>{
  let s=observeDate(createMonitorState(),date,[show()]).state;
  s=observeDate(s,date2,[show({id:'two',date:date2,bookingState:'preparing'})]).state;
  assert.equal(s.seen[showtimeKey(show())].bookingState,'open');
  const empty=observeDate(s,date2,[]).state;
  assert.equal(empty.preparingDates[date2],undefined);
  assert.equal(Object.keys(empty.seen).length,2);
  assert.throws(()=>observeDate(s,date2,[show()]),{code:'CGV_DATE_SELECTION_MISMATCH'});
  const restarted=JSON.parse(JSON.stringify(s));
  assert.equal(observeDate(restarted,date,[show({id:'new'})]).events.length,1);
});

test('v1 migration preserves pending delivery and treats previously seen shows as open',()=>{
  const row=show();delete row.bookingState;
  const legacy={version:1,initialized:true,scope:{theaterName:'용산아이파크몰',format:'IMAX'},checkedAt:null,seen:{[showtimeKey(row)]:row},outbox:[{id:'old-event',kind:'showtime-opened',showtime:row,detectedAt:'2026-11-28T00:00:00Z'}]};
  const next=upgradeState(legacy);
  assert.equal(next.version,2);assert.equal(legacy.version,1);
  assert.equal(next.outbox[0].id,'old-event');
  assert.equal(observeDate(next,date,[show()]).events.length,0);
  assert.equal(observeDate(next,date,[show({bookingState:'preparing'})]).events[0].kind,'showtime-preparing');
});

test('scheduler polls preparing dates faster while limiting priority bursts',()=>{
  const s=new DateScheduler(cfg);s.setCalendar([{date},{date:date2}],{[date]:true},0);
  assert.equal(s.next(0).date,date);s.completed(date,true,0);
  assert.equal(s.next(0).date,date2);s.completed(date2,false,0);
  assert.equal(s.next(14999),null);assert.equal(s.next(15000).date,date);
  s.completed(date,true,15000);assert.equal(s.next(30000).date,date);
  const fair=new DateScheduler(cfg);
  fair.setCalendar([{date},{date:date2},{date:'2026-12-18'},{date:'2026-12-19'}],{[date]:true,[date2]:true,'2026-12-18':true},0);
  for(let i=0;i<2;i++){const j=fair.next(0);assert.equal(j.priority,true);fair.completed(j.date,true,0);}
  assert.equal(fair.next(0).date,'2026-12-19');
  s.setCalendar([{date:date2},{date:'2026-12-20'},{date:'2026-12-21',disabled:true}],{},30001);
  assert.equal(s.jobs.has(date),false);assert.equal(s.next(30001).date,'2026-12-20');
});

test('delivery acknowledgement cannot overwrite a transition queued during a send',async()=>{
  const store=memoryStore();await processDate(store,date,[show({bookingState:'preparing'})]);
  let sends=0;
  const worker=new DeliveryWorker(store,async()=>{sends++;await processDate(store,date,[show()]);});
  await worker.flush();
  assert.equal(sends,1);
  const state=await store.read();assert.equal(state.outbox.length,1);assert.equal(state.outbox[0].kind,'showtime-opened');
});

test('Discord backoff respects Retry-After without blocking new observations',async()=>{
  const store=memoryStore();await processDate(store,date,[show({bookingState:'preparing'})]);
  let clock=0,calls=0;
  const worker=new DeliveryWorker(store,async()=>{calls++;if(calls===1)throw Object.assign(Error(),{code:'DISCORD_RATE_LIMITED',retryAfterMs:90000});},{now:()=>clock,retryMs:30000});
  await worker.flush();await processDate(store,date,[show()]);
  clock=89999;await worker.flush();assert.equal(calls,1);assert.equal((await store.read()).outbox.length,2);
  clock=90000;await worker.flush();assert.equal(calls,3);assert.equal((await store.read()).outbox.length,0);
});

test('once sends the first dates event before reading the second date',async t=>{
  const blockedPath=await temp(t),store=memoryStore();const order=[];
  await runNoticeService({config:cfg,store,blockedPath,once:true,health:async()=>{},
    openAdapter:async()=>({close:async()=>{},adapter:{openSchedule:async()=>[{date},{date:date2}],readDate:async d=>{order.push('read:'+d);return [show({date:d,bookingState:'preparing'})];}}}),
    send:async e=>order.push('send:'+e.showtime.date),
  });
  assert.deepEqual(order,['read:'+date,'send:'+date,'read:'+date2,'send:'+date2]);
  assert.equal((await store.read()).initialized,true);
});

test('later date failure preserves the already persisted and delivered observation',async t=>{
  const blockedPath=await temp(t),store=memoryStore(),sent=[];
  await assert.rejects(runNoticeService({config:cfg,store,blockedPath,once:true,health:async()=>{},
    openAdapter:async()=>({close:async()=>{},adapter:{openSchedule:async()=>[{date},{date:date2}],readDate:async d=>{if(d===date2)throw Object.assign(Error(),{code:'CGV_SCHEDULE_RESPONSE_SCHEMA'});return [show({bookingState:'preparing'})];}}}),send:async e=>sent.push(e.kind),
  }),{code:'CGV_SCHEDULE_RESPONSE_SCHEMA'});
  assert.equal(sent[0],'showtime-preparing');
  const state=await store.read();assert.ok(state.observedDates[date]);assert.equal(state.observedDates[date2],undefined);assert.equal(state.initialized,false);
});

test('transient browser failure rebuilds the browser after backoff and records recovery',async t=>{
  const blockedPath=await temp(t),store=memoryStore(),controller=new AbortController();
  let opens=0,clock=100000;const waits=[];
  await runNoticeService({config:cfg,store,blockedPath,signal:controller.signal,health:async()=>{},send:async()=>{},now:()=>clock,
    wait:async ms=>{waits.push(ms);clock+=ms;},
    openAdapter:async()=>{if(++opens===1)throw Error('browser transport');return {close:async()=>{},adapter:{openSchedule:async()=>[{date}],readDate:async()=>[show()]}};},
    onProgress:p=>{if(p.stage==='DATE_SCANNED')controller.abort();},
  });
  assert.equal(opens,2);assert.equal(waits[0],1000);assert.ok((await store.read()).observedDates[date]);
});

test('access restriction is persisted and is not retried, including after process restart',async t=>{
  const blockedPath=await temp(t),store=memoryStore(),controller=new AbortController();let opens=0;
  await runNoticeService({config:cfg,store,blockedPath,signal:controller.signal,health:async()=>{},send:async()=>{},
    openAdapter:async()=>{opens++;throw Object.assign(Error(),{code:'CGV_ACCESS_RESTRICTED'});},wait:async()=>controller.abort(),
  });
  assert.equal(opens,1);assert.equal(JSON.parse(await readFile(blockedPath)).code,'CGV_ACCESS_RESTRICTED');
  const next=new AbortController();
  await runNoticeService({config:cfg,store,blockedPath,signal:next.signal,health:async()=>{},send:async()=>{},
    openAdapter:async()=>assert.fail('must stay blocked after restart'),wait:async()=>next.abort(),
  });
});

test('retry policy backs off, honors server wait, and blocks after the bounded budget',()=>{
  assert.equal(recoveryPolicy(Error(),1,cfg).delayMs,1000);
  assert.equal(recoveryPolicy(Error(),2,cfg).delayMs,2000);
  assert.equal(recoveryPolicy(Error(),3,cfg).blocked,true);
  assert.equal(recoveryPolicy({code:'CGV_RATE_LIMITED',retryAfterMs:600000},1,cfg).delayMs,600000);
  assert.equal(recoveryPolicy({code:'CGV_JSON_CORRUPT'},1,cfg).blocked,true);
});

test('manual removal of review block permits a fresh normal read',async t=>{
  const blockedPath=await temp(t),store=memoryStore(),controller=new AbortController();let opens=0;
  await runNoticeService({config:cfg,store,blockedPath,signal:controller.signal,health:async()=>{},send:async()=>{},
    openAdapter:async()=>{if(++opens===1)throw Object.assign(Error(),{code:'CGV_ACCESS_RESTRICTED'});return {close:async()=>{},adapter:{openSchedule:async()=>[{date}],readDate:async()=>[show()]}};},
    wait:async()=>{await unlink(blockedPath);},onProgress:p=>{if(p.stage==='DATE_SCANNED')controller.abort();},
  });
  assert.equal(opens,2);assert.ok((await store.read()).observedDates[date]);
});

test('Discord send delays do not stop the scanner from reading the next date',async t=>{
  const blockedPath=await temp(t),store=memoryStore(),controller=new AbortController();
  let finishSend,sendStarted;
  const started=new Promise(resolve=>{sendStarted=resolve;});
  let readSecond=false;
  await runNoticeService({config:cfg,store,blockedPath,signal:controller.signal,health:async()=>{},
    openAdapter:async()=>({close:async()=>{},adapter:{openSchedule:async()=>[{date},{date:date2}],readDate:async d=>{
      if(d===date2){await started;readSecond=true;finishSend();controller.abort();}
      return [show({date:d,bookingState:'preparing'})];
    }}}),send:async()=>{sendStarted();await new Promise(resolve=>{finishSend=resolve;});},
  });
  assert.equal(readSecond,true);
});
