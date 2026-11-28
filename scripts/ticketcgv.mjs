#!/usr/bin/env node
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {readJson,writeJson,withLock} from '../ticketcgv/storage.mjs';
import {createMonitorState} from '../ticketcgv/monitor.mjs';
import {sendDiscordWebhook,formatShowtimeNotification,validateDiscordWebhook} from '../ticketcgv/discord.mjs';
import {openBrowser,CgvBrowser} from '../ticketcgv/browser.mjs';
import {runWatchScan} from '../ticketcgv/watch.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const safeCode=e=>/^[A-Z][A-Z0-9_]{0,79}$/.test(e?.code??'')?e.code:'CGV_BROWSER_OR_LOCAL_ERROR';
const log=x=>console.log(JSON.stringify({at:new Date().toISOString(),...x}));
export function parseArgs(args){
  const [command='help',...rest]=args;
  if(!['help','--help','-h','inspect','watch','notify-test','status'].includes(command))fail('CGV_COMMAND_INVALID');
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
    console.log('CGV IMAX opening notices (read-only)\nCommands: inspect [--visible], watch [--visible] [--once], notify-test, status\nOptions: --config <json>\nLocal: npm run cgv -- watch --visible\nDiscord webhook notifications; no login, seat selection, or payment commands.');return;
  }
  const runtime=resolve(ROOT,process.env.CGV_RUNTIME_DIR??'runtime/cgv');
  const config=await readJson(resolve(ROOT,flags['--config']??'examples/cgv-yongsan-imax.json'));
  const m=config?.monitor;
  if(!m||m.theaterName!=='용산아이파크몰'||m.format!=='IMAX'||config.booking)fail('CGV_MONITOR_CONFIG_INVALID');
  if(!Number.isInteger(m.pollSeconds)||m.pollSeconds<60||m.pollSeconds>3600)fail('CGV_POLL_INTERVAL_INVALID');
  await mkdir(runtime,{recursive:true});
  const statePath=join(runtime,'monitor.json'),healthPath=join(runtime,'health.json');
  if(command==='status'){log({monitor:await readJson(statePath,null),health:await readJson(healthPath,null)});return;}
  const webhook=process.env.DISCORD_WEBHOOK_URL;
  if(['watch','notify-test'].includes(command))validateDiscordWebhook(webhook);
  if(command==='notify-test'){
    await sendDiscordWebhook(webhook,'✅ 용산 CGV IMAX 오픈 알림 연결 테스트입니다. 모든 영화의 새 IMAX 회차를 알립니다.');log({stage:'DISCORD_TEST_SENT'});return;
  }
  await withLock(join(runtime,'browser.lock'),async()=>{
    const {context,page}=await openBrowser({profile:join(runtime,'browser-profile'),headless:!flags['--visible'],channel:process.env.CGV_BROWSER_CHANNEL??'chrome'});
    let stop=false;const abort=new AbortController();
    const shutdown=()=>{stop=true;abort.abort();};
    process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown);
    try{
      const adapter=new CgvBrowser(page,m);
      if(command==='inspect'){
        const snapshot=await adapter.scan();await writeJson(join(runtime,'latest-scan.json'),snapshot);
        log({stage:'SCAN_COMPLETE',shows:snapshot.showtimes.length,checkedAt:snapshot.checkedAt});return;
      }
      let state=await readJson(statePath,createMonitorState());
      while(!stop){
        try{
          const result=await runWatchScan(adapter,state,{
            saveScan:x=>writeJson(join(runtime,'latest-scan.json'),x),persistState:x=>writeJson(statePath,x),saveHealth:x=>writeJson(healthPath,x),
            notify:event=>sendDiscordWebhook(webhook,formatShowtimeNotification(event)),notifyExisting:m.notifyExisting===true,isStopping:()=>stop,onProgress:log,
          });
          state=result.state;if(result.stopped)break;
          if(result.deliveryFailed&&flags['--once'])process.exitCode=1;
        }catch(error){
          const code=safeCode(error);await writeJson(healthPath,{stage:'ERROR',checkedAt:new Date().toISOString(),code});
          try{await sendDiscordWebhook(webhook,`⚠️ 용산 IMAX 감시 중단: ${code}. 새 회차가 없다는 뜻이 아닙니다. 실행 환경을 확인하세요.`);}catch{log({stage:'ERROR_NOTIFICATION_FAILED'});}
          throw error;
        }
        if(flags['--once'])break;
        await delay(m.pollSeconds*1000,undefined,{signal:abort.signal}).catch(e=>{if(e.name!=='AbortError')throw e;});
      }
    }finally{
      process.removeListener('SIGINT',shutdown);process.removeListener('SIGTERM',shutdown);await context.close();
    }
  });
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{log({stage:'STOPPED',code:safeCode(e)});process.exitCode=1;});
