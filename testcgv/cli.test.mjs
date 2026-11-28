import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseArgs} from '../scripts/ticketcgv.mjs';
import {CgvBrowser} from '../ticketcgv/browser.mjs';
const script=fileURLToPath(new URL('../scripts/ticketcgv.mjs',import.meta.url));
test('notifier CLI loads independently',()=>{
  const result=spawnSync(process.execPath,[script,'--help'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/read-only/);
});
test('notifier rejects every booking command and execution flag',()=>{
  for(const args of [['login'],['prepare','--execute'],['plan'],['wait','--execute'],['watch','--auto-prepare'],['watch','--execute']])assert.throws(()=>parseArgs(args));
  assert.equal(parseArgs(['watch','--visible','--once']).flags['--once'],true);
});
test('notification browser exposes no seat or order methods',()=>{
  for(const name of ['openShow','inspectSeats','selectSeats','seatModal','verifyShow'])assert.equal(CgvBrowser.prototype[name],undefined);
  assert.equal(typeof CgvBrowser.prototype.scan,'function');
});
