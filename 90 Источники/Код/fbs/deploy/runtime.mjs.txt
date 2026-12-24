// Загрузчик платформы. Исходники приложения поступают только из согласованного Git-образа.
import {constants,openSync,closeSync,fstatSync,readFileSync,writeFileSync,lstatSync} from 'node:fs';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const PATHS=Object.freeze({activation:'/run/secrets/fbs-activation.json',
  base:'/run/secrets/fbs-base.json',integrations:'/run/secrets/fbs-integrations.json',
  old:'/run/secrets/fbs-known-old-ozon.json',private:'/run/fbs-private',
  baseline:'/run/fbs-private/known-old-ozon.json',data:'/data',state:'/admission-state'});
export const ACTIONS=Object.freeze(['wb.supply.create','wb.supply.add','wb.supply.boxes',
  'wb.supply.deliver','wb.order.marking','oz.exemplar.create','oz.exemplar.set','oz.ship',
  'ms.demand.create','ms.demand.append','ms.demand.adjust','ms.loss.create','ms.loss.append',
  'ms.retireorder.create','ms.retireorder.append','ms.reserve.release']);
const deny=()=>{throw new Error('FBS_LAUNCH_CLOSED');};
const timestamp=x=>typeof x==='string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(x)?Date.parse(x):NaN;

export function validateActivation(a,now=Date.now()) {
  const cutoff=timestamp(a?.notBefore);
  if(a?.version!==2 || a.project!=='fbs-app' || a.enabled!==true
    || ![undefined,'created-after-activation','pending-any-age'].includes(a.orderAdmission)
    || a.oldExecutorsExcluded!==true
    || typeof a.workersEnabled!=='boolean' || !/^[A-Za-z0-9_-]{8,80}$/.test(a.activationId)
    || !Number.isFinite(cutoff) || cutoff>now || a.ozonNewnessBasis!=='in_process_at'
    || a.knownOldOzonFile!==PATHS.baseline || !Array.isArray(a.actions) || !a.actions.length
    || new Set(a.actions).size!==a.actions.length || a.actions.some(x=>!ACTIONS.includes(x))
    || !Array.isArray(a.accounts)
    || JSON.stringify(a.accounts.map(x=>`${x?.platform}:${x?.id}`).sort())!==JSON.stringify(['oz:oz','wb:1','wb:2'])) deny();
  return a;
}

export function validateBaseline(b,a,now=Date.now()) {
  if(a.orderAdmission==='pending-any-age') return null;
  const observed=timestamp(b?.observedAt);
  if(b?.version!==1 || b.completeAtActivation!==true || b.notBefore!==a.notBefore
    || !Number.isFinite(observed) || observed<timestamp(a.notBefore)-60_000 || observed>now
    || !['orderIds','orderNumbers','postings'].every(k=>Array.isArray(b[k])
      && b[k].every(v=>typeof v==='string' && v.length>0) && new Set(b[k]).size===b[k].length)) deny();
  return b;
}

function protectedJson(path,{activation=false}={}) {
  if(lstatSync(path).isSymbolicLink()) deny();
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const st=fstatSync(fd);
    if(!st.isFile() || st.uid!==0 || st.size>4*1024*1024
      || (activation ? st.gid!==1000 || (st.mode&0o777)!==0o440 : (st.mode&0o077)!==0)) deny();
    return JSON.parse(readFileSync(fd,'utf8'));
  } finally {closeSync(fd);}
}

export function buildEnvironment(base,integrations,a) {
  const env={};
  for(const key of ['SESSION_SECRET','TRUST_PROXY','APP_PIN_LEAD']) {
    if(base[key]!==undefined) {
      if(typeof base[key]!=='string' || !base[key]) deny();
      env[key]=base[key];
    }
  }
  if(!env.SESSION_SECRET || !env.TRUST_PROXY) deny();
  for(const key of ['WB_TOKEN_1','WB_TOKEN_2','OZON_CLIENT_ID','OZON_API_KEY','MS_TOKEN']) {
    if(typeof integrations[key]!=='string' || !integrations[key]) deny();
    env[key]=integrations[key];
  }
  for(const key of ['MS_TOKEN_1','MS_TOKEN_2','RECEIVING_SHEET_CSV_URL','RECEIVING_SHEET_WEBHOOK_URL','RECEIVING_SHEET_WEBHOOK_TOKEN','RETURNS_DRIVE_WEBHOOK_URL','RETURNS_DRIVE_WEBHOOK_TOKEN','RETURNS_KEEP_LOCAL_DAYS']) {
    if(integrations[key]!==undefined) {
      if(typeof integrations[key]!=='string' || !integrations[key]) deny();
      env[key]=integrations[key];
    }
  }
  return {...env,DATA_DIR:PATHS.data,TZ:'Europe/Moscow',HOST:'0.0.0.0',PORT:'8443',
    FBS_ACTIVATION_FILE:PATHS.activation,FBS_ADMISSION_STATE_DIR:PATHS.state,
    FBS_NEW_ORDER_NOT_BEFORE:a.notBefore,FBS_WORKERS_ENABLED:a.workersEnabled?'1':'0',
    WB_SANDBOX:'0',WB_WRITE:'1',OZON_WRITE:'1',MS_WRITE:'1'};
}

function applicationDirectory(path) {
  const st=lstatSync(path);
  if(!st.isDirectory() || st.isSymbolicLink() || st.uid!==1000 || (st.mode&0o077)!==0) deny();
}

export async function main() {
  // До этой проверки нельзя импортировать приложение, открывать БД, читать ключи и обращаться к сети.
  if(process.platform!=='linux' || process.getuid()!==0) deny();
  const activation=validateActivation(protectedJson(PATHS.activation,{activation:true}));
  const baseline=activation.orderAdmission==='pending-any-age'?null:validateBaseline(protectedJson(PATHS.old),activation);
  const env=buildEnvironment(protectedJson(PATHS.base),protectedJson(PATHS.integrations),activation);
  for(const key of Object.keys(process.env)) if(/^(FBS_|WB_|OZON_|MS_|RECEIVING_|RETURNS_|APP_PIN|SESSION_SECRET|TRUST_PROXY|DATA_DIR)/.test(key)) delete process.env[key];
  Object.assign(process.env,env);
  process.setgroups([]);process.setgid(1000);process.setuid(1000);process.umask(0o077);
  if(process.getuid()!==1000 || process.getgid()!==1000) deny();
  for(const path of [PATHS.private,PATHS.data,PATHS.state]) applicationDirectory(path);
  // При каждом запуске здесь новый tmpfs; прежний снимок не перезаписываем.
  if(baseline) writeFileSync(PATHS.baseline,JSON.stringify(baseline),{flag:'wx',mode:0o400});
  // Защищённый mount доступен на чтение после понижения привилегий.
  validateActivation(protectedJson(PATHS.activation,{activation:true}));
  const runtime=await import('/app/server.mjs');
  const server=createServer((req,res)=>{
    runtime.handler(req,res).catch(()=>{
      if(!res.headersSent) res.writeHead(500,{'content-type':'application/json'});
      if(!res.writableEnded) res.end('{"error":"Ошибка приложения; обратитесь к администратору"}');
    });
  });
  let stopping=false;
  for(const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>{
    if(stopping) return;stopping=true;
    runtime.stopBackgroundProcessing();
    server.close(()=>runtime.closeDb().finally(()=>process.exit(0)));
    server.closeIdleConnections();
  });
  server.listen(8443,'0.0.0.0',()=>{
    runtime.startBackgroundProcessing();
    console.log('FBS запущен с явно согласованным допуском');
  });
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  main().catch(()=>{console.error('FBS_LAUNCH_CLOSED: не выполнены требования защищённого допуска или запуска');process.exit(78);});
}
