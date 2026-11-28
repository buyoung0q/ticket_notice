import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {readJson,writeJson} from './storage.mjs';
import {createMonitorState,upgradeState,observeDate,acknowledgeNotifications} from './monitor.mjs';
import {DateScheduler} from './scheduler.mjs';
import {koreaToday} from './dom.mjs';

export const safeCode=e=>/^[A-Z][A-Z0-9_]{0,79}$/.test(e?.code??'')?e.code:'CGV_BROWSER_OR_LOCAL_ERROR';
const stopped=e=>e?.name==='AbortError';
export const sleep=(ms,signal)=>delay(ms,undefined,{signal}).catch(e=>{if(!stopped(e))throw e;});

// Producers and delivery acknowledgements always mutate the latest state.
// This prevents an in-flight send from overwriting a newly observed transition.
export class StateStore {
  constructor(state,persist){this.state=upgradeState(state);this.persist=persist;this.tail=Promise.resolve();}
  async read(){await this.tail;return structuredClone(this.state);}
  transact(fn){
    const result=this.tail.then(async()=>{
      const next=await fn(structuredClone(this.state));
      await this.persist(next);this.state=next;return structuredClone(next);
    });
    this.tail=result.catch(()=>{});return result;
  }
}

export async function processDate(store,date,rows,{notifyExisting=false,now=()=>new Date().toISOString(),onQueued=()=>{}}={}){
  let events=[];
  const state=await store.transact(previous=>{
    const result=observeDate(previous,date,rows,{notifyExisting,checkedAt:now()});events=result.events;return result.state;
  });
  onQueued();
  return {state,events};
}

export class DeliveryWorker {
  constructor(store,send,{onHealth=async()=>{},retryMs=30000,now=Date.now}={}){
    this.store=store;this.send=send;this.onHealth=onHealth;this.retryMs=retryMs;this.now=now;this.retryAt=0;this.wake=null;
  }
  kick(){this.wake?.();}
  async flush(signal){
    if(this.now()<this.retryAt)return false;
    const pending=(await this.store.read()).outbox;
    if(!pending.length)return true;
    for(const event of pending){
      if(signal?.aborted)return false;
      try{await this.send(event);}
      catch(error){
        this.retryAt=this.now()+Math.max(this.retryMs,Number(error.retryAfterMs)||0);
        await this.onHealth({delivery:'PENDING',deliveryCode:safeCode(error),nextDeliveryAt:new Date(this.retryAt).toISOString()});return false;
      }
      await this.store.transact(state=>acknowledgeNotifications(state,[event.id]));
    }
    await this.onHealth({delivery:'OK',deliveryCode:null,pending:(await this.store.read()).outbox.length});return true;
  }
  async run(signal){
    while(!signal.aborted){
      await this.flush(signal);
      if(signal.aborted)break;
      // New events wake the idle worker immediately. Rate-limit/backoff remains
      // enforced by retryAt, even if a new event arrives during that wait.
      const ms=this.retryAt>this.now()?Math.min(this.retryAt-this.now(),30000):1000;
      await new Promise(resolve=>{
        const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);this.wake=null;resolve();};
        const timer=setTimeout(done,ms);this.wake=done;
        signal.addEventListener('abort',done,{once:true});if(signal.aborted)done();
      });
    }
  }
}

export function recoveryPolicy(error,failures,{retryBaseSeconds=10,retryMaxSeconds=300,maxConsecutiveFailures=6}={}){
  const code=safeCode(error);
  const transient=['CGV_BROWSER_OR_LOCAL_ERROR','CGV_SCHEDULE_RESPONSE_UNCONFIRMED','CGV_SCHEDULE_UNSTABLE','CGV_DATE_UNAVAILABLE','CGV_RATE_LIMITED'].includes(code);
  if(!transient||failures>=maxConsecutiveFailures)return {blocked:true,code,delayMs:0};
  const backoff=Math.min(retryMaxSeconds*1000,retryBaseSeconds*1000*2**(failures-1));
  return {blocked:false,code,delayMs:Math.max(backoff,Number(error.retryAfterMs)||0)};
}

export function validateServiceConfig(m){
  new DateScheduler(m);
  for(const [key,min,max,defaultValue] of [['retryBaseSeconds',1,300,10],['retryMaxSeconds',10,3600,300],['maxConsecutiveFailures',1,30,6],['notificationRetrySeconds',5,3600,30]]){
    const n=m[key]??defaultValue;if(!Number.isInteger(n)||n<min||n>max)throw Object.assign(Error('CGV_RECOVERY_CONFIG_INVALID'),{code:'CGV_RECOVERY_CONFIG_INVALID'});
  }
  if((m.retryBaseSeconds??10)>(m.retryMaxSeconds??300))throw Object.assign(Error('CGV_RECOVERY_CONFIG_INVALID'),{code:'CGV_RECOVERY_CONFIG_INVALID'});
}

export async function runNoticeService({config,store,openAdapter,send,health,blockedPath,signal,once=false,onProgress=()=>{},saveDate=async()=>{},wait=sleep,now=Date.now}){
  validateServiceConfig(config);
  const controller=new AbortController();const stop=()=>controller.abort();
  signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
  const active=controller.signal;
  const delivery=new DeliveryWorker(store,send,{onHealth:health,retryMs:(config.notificationRetrySeconds??30)*1000,now});
  let session=null,failures=0,incident=null;
  const close=async()=>{const previous=session;session=null;if(previous)await previous.close().catch(()=>{});};
  const event=async(kind,code,detail)=>{
    await store.transact(state=>{state.outbox.push({id:randomUUID(),kind,code,detail,detectedAt:new Date(now()).toISOString()});return state;});delivery.kick();
  };
  const scanLoop=async()=>{
    let scheduler=new DateScheduler(config),calendarAt=null,calendarDay=null,wasBlocked=false;
    const initial=await readJson(blockedPath,null);
    if(initial)incident=initial.code;
    while(!active.aborted){
      if(await readJson(blockedPath,null)){
        if(!wasBlocked)await health({stage:'BLOCKED',code:incident??'CGV_REVIEW_REQUIRED'});
        wasBlocked=true;
        if(once)throw Object.assign(Error('CGV_REVIEW_REQUIRED'),{code:'CGV_REVIEW_REQUIRED'});
        await wait(1000,active);continue;
      }
      if(wasBlocked){failures=0;wasBlocked=false;}
      try{
        if(!session){session=await openAdapter();calendarAt=null;calendarDay=null;}
        if(active.aborted)return;
        const today=koreaToday(new Date(now()));
        if(calendarAt===null||now()-calendarAt>=config.pollSeconds*1000||today!==calendarDay){
          const days=(await session.adapter.openSchedule()).slice(0,config.scanDays??32);
          scheduler.setCalendar(days,(await store.read()).preparingDates,now());
          calendarAt=now();calendarDay=today;
          await health({lastCalendarAt:new Date(now()).toISOString()});
        }
        const job=scheduler.next(now());
        if(!job){
          if(scheduler.baselineComplete){
            if(!(await store.read()).initialized)await store.transact(s=>({...s,initialized:true}));
            if(once){await delivery.flush(active);return;}
          }
          await wait(scheduler.waitMs(now()),active);continue;
        }
        const rows=await session.adapter.readDate(job.date);
        if(active.aborted)return;
        const result=await processDate(store,job.date,rows,{notifyExisting:config.notifyExisting===true,now:()=>new Date(now()).toISOString(),onQueued:()=>delivery.kick()});
        scheduler.completed(job.date,!!result.state.preparingDates[job.date],now());
        if(scheduler.baselineComplete&&!result.state.initialized)await store.transact(s=>({...s,initialized:true}));
        await saveDate({date:job.date,showtimes:rows,complete:true,checkedAt:new Date(now()).toISOString()});
        await health({stage:'OK',code:null,checkedAt:new Date(now()).toISOString(),lastDate:job.date,consecutiveFailures:0,preparingDates:Object.keys(result.state.preparingDates)});
        onProgress({stage:'DATE_SCANNED',date:job.date,shows:rows.length,events:result.events.length,priority:!!result.state.preparingDates[job.date]});
        failures=0;
        if(incident){await event('service-recovered','CGV_RECOVERED','정상 상영표 조회를 다시 확인했습니다.');incident=null;}
        // A one-shot run delivers this date before attempting the next date.
        if(once){await delivery.flush(active);if(scheduler.baselineComplete)return;}
      }catch(error){
        if(active.aborted)return;
        await close();
        const policy=recoveryPolicy(error,++failures,config);
        await health({stage:policy.blocked?'BLOCKED':'RETRYING',code:policy.code,consecutiveFailures:failures,nextRetryAt:policy.blocked?null:new Date(now()+policy.delayMs).toISOString()});
        if(policy.blocked)await writeJson(blockedPath,{code:policy.code,blockedAt:new Date(now()).toISOString(),action:'Resolve the cause, then run: npm run cgv -- resume'});
        if(incident!==policy.code||policy.blocked){
          await event('service-error',policy.code,policy.blocked?'자동 조회를 멈췄습니다. 원인 확인 후 resume 명령으로 재개하세요.':`${Math.ceil(policy.delayMs/1000)}초 이상 대기 후 정상 브라우저로 재시도합니다.`);incident=policy.code;
        }
        onProgress({stage:policy.blocked?'BLOCKED':'RETRYING',code:policy.code,delayMs:policy.delayMs});
        if(once){await delivery.flush(active);throw error;}
        if(!policy.blocked)await wait(policy.delayMs,active);
      }
    }
  };
  let worker,scanner;
  try{
    await health({stage:'STARTING'});
    scanner=scanLoop();
    if(once)await scanner;
    else{worker=delivery.run(active);await Promise.race([scanner,worker]);}
  }finally{
    stop();delivery.kick();await close();await Promise.allSettled([worker,scanner]);await close();signal?.removeEventListener('abort',stop);
  }
}

export async function createStore(path){return new StateStore(await readJson(path,createMonitorState()),next=>writeJson(path,next));}
export function healthWriter(path){
  let state={},tail=Promise.resolve();
  return patch=>{const next=tail.then(async()=>{state={...state,...patch};await writeJson(path,state);});tail=next.catch(()=>{});return next;};
}
