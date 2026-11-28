import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatchScan} from '../ticketcgv/watch.mjs';
import {createMonitorState,updateMonitorState} from '../ticketcgv/monitor.mjs';

const show={id:'1',movieId:'ui:movie',movieTitle:'영화',theaterId:'ui:yongsan',theaterName:'용산아이파크몰',auditoriumId:'ui:imax',auditoriumName:'IMAX관',format:'IMAX LASER 2D',date:'2026-12-16',startTime:'13:10',availableSeats:5,bookingUrl:'https://cgv.co.kr/cnm/movieBook/cinema'};
const snapshot={complete:true,showtimes:[show],checkedAt:'2026-11-28T05:00:00Z'};
function options(overrides={}) {
  const calls=[];
  return {calls,saveScan:async()=>calls.push('scan'),persistState:async state=>calls.push(['persist',state.outbox.length]),saveHealth:async health=>calls.push(['health',health]),notify:async()=>calls.push('notify'),onProgress:()=>{},...overrides};
}

test('watch reports pending delivery instead of healthy when Discord rejects a queued event',async()=>{
  const pending=updateMonitorState(createMonitorState(),[show],{notifyExisting:true}).state;
  const config=options({notify:async()=>{throw Object.assign(Error('private'),{code:'DISCORD_HTTP_401'});}});
  const result=await runWatchScan({scan:async()=>snapshot},pending,config);
  assert.equal(result.deliveryFailed,true);
  assert.equal(result.state.outbox.length,1);
  const health=config.calls.find(call=>call[0]==='health')[1];
  assert.equal(health.stage,'DELIVERY_PENDING');
  assert.equal(health.code,'DISCORD_HTTP_401');
  assert.equal(health.pending,1);
});

test('watch persists populated outbox before sending and confirms health only after acknowledgement',async()=>{
  const state=updateMonitorState(createMonitorState(),[],{checkedAt:snapshot.checkedAt}).state;
  const config=options();
  const result=await runWatchScan({scan:async()=>snapshot},state,config);
  assert.deepEqual(config.calls.slice(0,4),['scan',['persist',1],'notify',['persist',0]]);
  assert.equal(result.deliveryFailed,false);
  assert.equal(result.state.outbox.length,0);
  assert.equal(config.calls.at(-1)[1].stage,'OK');
});

test('incomplete scan does not persist a false successful baseline or deliver events',async()=>{
  const config=options();
  await assert.rejects(runWatchScan({scan:async()=>({...snapshot,complete:false})},createMonitorState(),config),{code:'CGV_SCAN_INCOMPLETE'});
  assert.deepEqual(config.calls,[]);
});

test('shutdown during scan stops before persistence, notifications or subsequent preparation',async()=>{
  let stopping=false;
  const config=options({isStopping:()=>stopping});
  const state=createMonitorState();
  const result=await runWatchScan({scan:async()=>{stopping=true;return snapshot;}},state,config);
  assert.equal(result.stopped,true);
  assert.deepEqual(result.state,state);
  assert.deepEqual(config.calls,[]);
});
