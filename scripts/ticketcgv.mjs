#!/usr/bin/env node
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir,unlink} from 'node:fs/promises';
import {readJson,writeJson,withLock} from '../ticketcgv/storage.mjs';
import {sendDiscordWebhook,formatShowtimeNotification,validateDiscordWebhook} from '../ticketcgv/discord.mjs';
import {openBrowser,CgvBrowser} from '../ticketcgv/browser.mjs';
import {createStore,healthWriter,runNoticeService,validateServiceConfig} from '../ticketcgv/service.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const safeCode=e=>/^[A-Z][A-Z0-9_]{0,79}$/.test(e?.code??'')?e.code:'CGV_BROWSER_OR_LOCAL_ERROR';
const log=x=>console.log(JSON.stringify({at:new Date().toISOString(),...x}));
export function parseArgs(args){
  const [command='help',...rest]=args;
  if(!['help','--help','-h','inspect','watch','notify-test','status','resume'].includes(command))fail('CGV_COMMAND_INVALID');
  const flags={};
  for(let i=0;i<rest.length;i++){
    const key=rest[i];
    if(!['--config','--visible','--once'].includes(key)||flags[key]!==undefined)fail('CGV_FLAG_INVALID');
    flags[key]=key==='--config'?rest[++i]:true;
    if(!flags[key]||String(flags[key]).startsWith('--'))fail('CGV_FLAG_VALUE_REQUIRED');
  }
  return {command,flags};
}
async function main(){
  const {command,flags}=parseArgs(process.argv.slice(2));
  if(['help','--help','-h'].includes(command)){
    console.log('CGV IMAX opening notices (read-only)\nCommands: inspect [--visible], watch [--visible] [--once], notify-test, status, resume\nOptions: --config <json>\nLocal: npm run cgv -- watch --visible\nDiscord webhook notifications; no login, seat selection, or payment commands.');return;
  }
  const runtime=resolve(ROOT,process.env.CGV_RUNTIME_DIR??'runtime/cgv');
  const config=await readJson(resolve(ROOT,flags['--config']??'examples/cgv-yongsan-imax.json'));
  const m=config?.monitor;
  if(!m||m.theaterName!=='용산아이파크몰'||m.format!=='IMAX'||config.booking)fail('CGV_MONITOR_CONFIG_INVALID');
  validateServiceConfig(m);
  await mkdir(runtime,{recursive:true});
  const statePath=join(runtime,'monitor.json'),healthPath=join(runtime,'health.json'),blockedPath=join(runtime,'blocked.json');
  if(command==='status'){log({monitor:await readJson(statePath,null),health:await readJson(healthPath,null),blocked:await readJson(blockedPath,null)});return;}
  if(command==='resume'){await unlink(blockedPath).catch(e=>{if(e.code!=='ENOENT')throw e;});log({stage:'REVIEW_BLOCK_CLEARED'});return;}
  const webhook=process.env.DISCORD_WEBHOOK_URL;
  if(['watch','notify-test'].includes(command))validateDiscordWebhook(webhook);
  if(command==='notify-test'){
    await sendDiscordWebhook(webhook,'✅ 용산 CGV IMAX 오픈 알림 연결 테스트입니다. 모든 영화의 새 IMAX 회차를 알립니다.');log({stage:'DISCORD_TEST_SENT'});return;
  }
  const work=async()=>{
    const controller=new AbortController();const shutdown=()=>controller.abort();
    process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown);
    const openAdapter=async()=>{
      const {context,page}=await openBrowser({profile:join(runtime,'browser-profile'),headless:!flags['--visible'],channel:process.env.CGV_BROWSER_CHANNEL??'chrome'});
      return {adapter:new CgvBrowser(page,m),close:()=>context.close()};
    };
    try{
      if(command==='inspect'){
        const session=await openAdapter();
        try{const snapshot=await session.adapter.scan();await writeJson(join(runtime,'latest-scan.json'),snapshot);log({stage:'SCAN_COMPLETE',shows:snapshot.showtimes.length,preparing:snapshot.showtimes.filter(s=>s.bookingState==='preparing').length,checkedAt:snapshot.checkedAt});}
        finally{await session.close();}return;
      }
      const store=await createStore(statePath);
      await runNoticeService({config:m,store,openAdapter,blockedPath,signal:controller.signal,once:flags['--once']===true,
        send:event=>sendDiscordWebhook(webhook,formatShowtimeNotification(event),{maxRetries:0,timeoutMs:10000}),
        health:healthWriter(healthPath),onProgress:log,
        saveDate:snapshot=>writeJson(join(runtime,'dates',snapshot.date+'.json'),snapshot),
      });
      if(flags['--once']&&(await store.read()).outbox.length)process.exitCode=1;
    }finally{process.removeListener('SIGINT',shutdown);process.removeListener('SIGTERM',shutdown);}
  };
  // The container entrypoint supplies a kernel flock across the named volume.
  // Outside that entrypoint the existing local lock remains mandatory.
  if(process.env.CGV_EXTERNAL_LOCK==='1')await work();
  else await withLock(join(runtime,'browser.lock'),work);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{log({stage:'STOPPED',code:safeCode(e)});process.exitCode=1;});
