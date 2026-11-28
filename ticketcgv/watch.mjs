import {updateMonitorState,dispatchNotifications} from './monitor.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const log=value=>console.log(JSON.stringify(value));
export async function runWatchScan(adapter,state,{saveScan,persistState,saveHealth,notify,onProgress=log,isStopping=()=>false,notifyExisting=false}) {
  const snapshot=await adapter.scan();
  if(isStopping())return {state,stopped:true};
  if(snapshot?.complete!==true||!Array.isArray(snapshot.showtimes))fail('CGV_SCAN_INCOMPLETE');
  await saveScan(snapshot);
  const updated=updateMonitorState(state,snapshot.showtimes,{complete:true,checkedAt:snapshot.checkedAt,notifyExisting});
  await persistState(updated.state);
  const sent=await dispatchNotifications(updated.state,notify,{persist:persistState});
  const deliveryFailed=sent.failed.length>0;
  onProgress({stage:'WATCH_SCAN',shows:snapshot.showtimes.length,newShows:updated.newShowtimes.length,baselineCreated:updated.baselineCreated,pending:sent.state.outbox.length});
  if(deliveryFailed)onProgress({stage:'DISCORD_DELIVERY_PENDING',code:sent.failed[0].code,pending:sent.state.outbox.length});
  await saveHealth({stage:deliveryFailed?'DELIVERY_PENDING':'OK',checkedAt:snapshot.checkedAt,pending:sent.state.outbox.length,...(deliveryFailed?{code:sent.failed[0].code}:{})});
  return {snapshot,state:sent.state,deliveryFailed,stopped:false};
}
