import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
try{
  const s=JSON.parse(await readFile(join(process.env.CGV_RUNTIME_DIR??'runtime/cgv','health.json'),'utf8'));
  const age=Date.now()-Date.parse(s.checkedAt);
  process.exit(s.stage==='OK'&&s.delivery!=='PENDING'&&Number.isFinite(age)&&age>=0&&age<900000?0:1);
}catch{process.exit(1);}
