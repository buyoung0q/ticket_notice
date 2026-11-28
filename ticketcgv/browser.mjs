import {setTimeout as delay} from 'node:timers/promises';
import {selectors, calendarDates, koreaToday, readScheduleDom, normalizeSchedule} from './dom.mjs';

const BOOK = 'https://cgv.co.kr/cnm/movieBook/cinema';
const fail = code => {throw Object.assign(new Error(code),{code});};
// Exact routes observed in CGV's public booking page (current and legacy).
export function scheduleResponseDate(url) {
  try {
    const u=new URL(url);
    if(u.protocol!=='https:'||u.port||u.username||u.password)return null;
    const current=u.hostname==='api.cgv.co.kr'&&u.pathname==='/cnm/atkt/searchMovScnInfo';
    const legacy=u.hostname==='cgv.co.kr'&&u.pathname==='/api/v1/booking/searchMovScnInfo';
    const date=u.searchParams.get('scnYmd');
    return (current||legacy)&&/^\d{8}$/.test(date??'')?date:null;
  }catch{return null;}
}
export async function openBrowser({profile,headless=true,channel='chrome'}={}) {
  let chromium;
  try { ({chromium}=await import('playwright')); } catch { fail('CGV_DEPENDENCY_MISSING'); }
  const context=await chromium.launchPersistentContext(profile,{
    ...(channel==='chromium'?{}:{channel}),headless,locale:'ko-KR',timezoneId:'Asia/Seoul',
    viewport:{width:430,height:932},acceptDownloads:false,
  });
  const page=context.pages()[0]??await context.newPage();
  page.setDefaultTimeout(15000);
  return {context,page};
}

export class CgvBrowser {
  constructor(page,{theaterName='용산아이파크몰',scanDays=32,requestDelayMs=1500}={}) {
    this.page=page;this.theaterName=theaterName;
    if(!Number.isInteger(scanDays)||scanDays<1||scanDays>62||!Number.isInteger(requestDelayMs)||requestDelayMs<1000)fail('CGV_SCAN_CONFIG');
    this.scanDays=scanDays;this.requestDelayMs=requestDelayMs;this.currentShow=null;
    this.scheduleResponses=[];
    page.on('response',response=>{
      try {
        const date=scheduleResponseDate(response.url());
        if(date) {
          this.scheduleResponses.push({date,response});
          if(this.scheduleResponses.length>100)this.scheduleResponses.shift();
        }
      }catch{}
    });
  }
  async checkAccess() {
    const p=this.page;
    if(new URL(p.url()).hostname!=='cgv.co.kr')fail('CGV_UNEXPECTED_ORIGIN');
    const text=await p.locator('body').innerText();
    if(/이용이 제한|접근이 제한|비정상적으로|보안 확인|Verify you are human|Just a moment/i.test(text))fail('CGV_ACCESS_RESTRICTED');
    if(p.url().includes('/mem/login')||/자동입력 방지문자/.test(text))fail('CGV_LOGIN_REQUIRED');
    if(/회원 로그인이 필요한/.test(text))fail('CGV_LOGIN_REQUIRED');
  }
  async settleSchedule() {
    await this.checkAccess();
    await this.page.getByRole('heading',{name:'잠시만 기다려 주세요.',exact:true}).waitFor({state:'hidden',timeout:20000});
    for(const toggle of await this.page.locator(`${selectors.movies} button[aria-expanded="false"]`).all()) {
      if(await toggle.isVisible())await toggle.click();
    }
    let previous=null;
    for(let attempt=0;attempt<8;attempt++) {
      const records=await this.page.evaluate(readScheduleDom);
      const serialized=JSON.stringify(records);
      if(previous===serialized) return records;
      previous=serialized;await delay(500);
    }
    fail('CGV_SCHEDULE_UNSTABLE');
  }
  async openSchedule() {
    this.currentShow=null;
    this.scheduleResponses=[];
    await this.page.goto(BOOK,{waitUntil:'domcontentloaded'});
    await this.checkAccess();
    await this.page.getByRole('button',{name:this.theaterName,exact:true}).waitFor({state:'visible',timeout:25000});
    const theater=this.page.getByRole('button',{name:this.theaterName,exact:true});
    if(await theater.getAttribute('title')!=='선택됨')await theater.click();
    await this.page.locator(selectors.days).first().waitFor({state:'visible'});
    await delay(this.requestDelayMs);
    await this.settleSchedule();
    const buttons=await this.page.locator(selectors.days).evaluateAll(nodes=>nodes.map(el=>({text:el.innerText,disabled:el.disabled})));
    this.days=calendarDates(buttons);
    if(!this.days.length)fail('CGV_CALENDAR_EMPTY');
    return this.days;
  }
  async chooseDate(day) {
    const button=this.page.locator(selectors.days).nth(day.index);
    if(await button.isDisabled())fail('CGV_DATE_UNAVAILABLE');
    let received;
    if((await button.getAttribute('title'))!=='선택됨') {
      // Listen to the normal UI's read request; never replay private endpoints.
      const response=this.page.waitForResponse(r=>{
        return scheduleResponseDate(r.url())===day.date.replaceAll('-','');
      },{timeout:20000}).catch(()=>null);
      await button.click();
      received=await response;
    } else {
      // The initial already-selected date also requires a successful read.
      // An empty/loading/error DOM is never sufficient for a healthy baseline.
      received=this.scheduleResponses.filter(r=>r.date===day.date.replaceAll('-','')).at(-1)?.response;
    }
    if(!received||!received.ok()){
      await this.checkAccess();
      if([401,403].includes(received?.status?.()))fail('CGV_ACCESS_RESTRICTED');
      if(received?.status?.()===429){
        const raw=received.headers()['retry-after'];
        const seconds=Number(raw);
        const retryAfterMs=raw?(Number.isFinite(seconds)?seconds*1000:Date.parse(raw)-Date.now()):0;
        throw Object.assign(new Error('CGV_RATE_LIMITED'),{code:'CGV_RATE_LIMITED',retryAfterMs:Math.max(0,retryAfterMs||0)});
      }
      fail('CGV_SCHEDULE_RESPONSE_UNCONFIRMED');
    }
    const body=await received.json().catch(()=>null);
    if(!body||String(body.statusCode)!=='0'||!Array.isArray(body.data))fail('CGV_SCHEDULE_RESPONSE_SCHEMA');
    if((await button.getAttribute('title'))!=='선택됨')fail('CGV_DATE_SELECTION_MISMATCH');
    await delay(this.requestDelayMs);
    return normalizeSchedule(await this.settleSchedule(),{date:day.date,theaterName:this.theaterName});
  }
  async readDate(date){
    if(!this.days)await this.openSchedule();
    let day=this.days.slice(0,this.scanDays).find(d=>d.date===date&&!d.disabled);
    if(!day)fail('CGV_DATE_UNAVAILABLE');
    // A selected date can contain an old response. Reload through the normal
    // page to obtain a new server read; never reuse it as a fresh observation.
    if(await this.page.locator(selectors.days).nth(day.index).getAttribute('title')==='선택됨'){
      await this.openSchedule();
      day=this.days.slice(0,this.scanDays).find(d=>d.date===date&&!d.disabled);
      if(!day)fail('CGV_DATE_UNAVAILABLE');
    }
    return this.chooseDate(day);
  }
  async scan() {
    const days=await this.openSchedule();const showtimes=[];
    for(const day of days.slice(0,this.scanDays)) {
      if(day.disabled)continue;
      showtimes.push(...await this.chooseDate(day));
    }
    return {showtimes,complete:true,checkedAt:new Date().toISOString(),calendarStart:koreaToday(),calendarDays:Math.min(days.length,this.scanDays)};
  }
}
