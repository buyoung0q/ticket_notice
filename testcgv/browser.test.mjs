import test from 'node:test';
import assert from 'node:assert/strict';
import {CgvBrowser,scheduleResponseDate} from '../ticketcgv/browser.mjs';

function selectedDateAdapter(){
  const listeners={};
  const button={isDisabled:async()=>false,getAttribute:async()=> '선택됨'};
  const page={on:(event,fn)=>listeners[event]=fn,locator:()=>({nth:()=>button})};
  const adapter=new CgvBrowser(page);adapter.requestDelayMs=0;
  adapter.checkAccess=async()=>{};
  adapter.settleSchedule=async()=>[];
  return {adapter,listeners};
}
const day={index:0,date:'2026-11-28'};
test('initial selected date cannot establish empty baseline without a confirmed response',async()=>{
  const {adapter}=selectedDateAdapter();
  await assert.rejects(adapter.chooseDate(day),{code:'CGV_SCHEDULE_RESPONSE_UNCONFIRMED'});
});
test('initial selected date rejects failed HTTP and failed business responses',async()=>{
  for(const response of [{ok:()=>false},{ok:()=>true,json:async()=>({statusCode:'ERROR'})}]){
    const {adapter,listeners}=selectedDateAdapter();
    listeners.response({...response,url:()=> 'https://cgv.co.kr/api/v1/booking/searchMovScnInfo?scnYmd=20261128'});
    await assert.rejects(adapter.chooseDate(day),{code:response.ok()?'CGV_SCHEDULE_RESPONSE_SCHEMA':'CGV_SCHEDULE_RESPONSE_UNCONFIRMED'});
  }
});
test('same-date successful normal UI read can establish an empty day',async()=>{
  const {adapter,listeners}=selectedDateAdapter();
  listeners.response({url:()=> 'https://cgv.co.kr/api/v1/booking/searchMovScnInfo?scnYmd=20261128',ok:()=>true,json:async()=>({statusCode:0,data:[]})});
  assert.deepEqual(await adapter.chooseDate(day),[]);
});
test('another dates response cannot confirm the selected date',async()=>{
  const {adapter,listeners}=selectedDateAdapter();
  listeners.response({url:()=> 'https://cgv.co.kr/api/v1/booking/searchMovScnInfo?scnYmd=20261129',ok:()=>true,json:async()=>({statusCode:0,data:[]})});
  await assert.rejects(adapter.chooseDate(day),{code:'CGV_SCHEDULE_RESPONSE_UNCONFIRMED'});
});

test('current CGV API host confirms the initially selected date',async()=>{
  const {adapter,listeners}=selectedDateAdapter();
  listeners.response({url:()=> 'https://api.cgv.co.kr/cnm/atkt/searchMovScnInfo?coCd=A420&scnYmd=20261128',ok:()=>true,json:async()=>({statusCode:0,data:[]})});
  assert.deepEqual(await adapter.chooseDate(day),[]);
});

test('date changes wait for the current API route and matching date',async()=>{
  let selected=false;
  const button={isDisabled:async()=>false,getAttribute:async()=>selected?'선택됨':'',click:async()=>{selected=true;}};
  const page={on:()=>{},locator:()=>({nth:()=>button}),waitForResponse:async predicate=>{
    const response={url:()=> 'https://api.cgv.co.kr/cnm/atkt/searchMovScnInfo?scnYmd=20261128',ok:()=>true,json:async()=>({statusCode:0,data:[]})};
    assert.equal(predicate({url:()=> 'https://api.cgv.co.kr/cnm/atkt/searchMovScnInfo?scnYmd=20261129'}),false);
    assert.equal(predicate(response),true);
    return response;
  }};
  const adapter=new CgvBrowser(page);adapter.requestDelayMs=0;adapter.settleSchedule=async()=>[];
  assert.deepEqual(await adapter.chooseDate(day),[]);
});

test('unrelated, insecure or malformed responses cannot establish scan health',()=>{
  for(const url of [
    'https://api.cgv.co.kr.evil.example/cnm/atkt/searchMovScnInfo?scnYmd=20261128',
    'http://api.cgv.co.kr/cnm/atkt/searchMovScnInfo?scnYmd=20261128',
    'https://api.cgv.co.kr/other/searchMovScnInfo?scnYmd=20261128',
    'https://api.cgv.co.kr/cnm/atkt/searchMovScnInfo?scnYmd=2026-11-28',
    'https://api.cgv.co.kr/cnm/atkt/searchMovScnInfo',
    'not a URL',
  ])assert.equal(scheduleResponseDate(url),null);
});

test('priority reread of the selected date reloads instead of trusting cached response',async()=>{
  const page={on:()=>{},locator:()=>({nth:()=>({getAttribute:async()=> '선택됨'})})};
  const adapter=new CgvBrowser(page);adapter.days=[{date:day.date,index:0,disabled:false}];
  let reloaded=false;
  adapter.openSchedule=async()=>{reloaded=true;return adapter.days;};
  adapter.chooseDate=async d=>{assert.equal(reloaded,true);assert.equal(d.date,day.date);return [];};
  assert.deepEqual(await adapter.readDate(day.date),[]);
});

test('HTTP access restriction and rate limit have distinct recovery signals',async()=>{
  for(const status of [403,429]){
    const {adapter,listeners}=selectedDateAdapter();
    listeners.response({url:()=> 'https://api.cgv.co.kr/cnm/atkt/searchMovScnInfo?scnYmd=20261128',ok:()=>false,status:()=>status,headers:()=>({'retry-after':'120'})});
    await assert.rejects(adapter.chooseDate(day),error=>{
      assert.equal(error.code,status===403?'CGV_ACCESS_RESTRICTED':'CGV_RATE_LIMITED');
      if(status===429)assert.equal(error.retryAfterMs,120000);return true;
    });
  }
});
