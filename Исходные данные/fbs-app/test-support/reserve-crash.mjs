// Isolated child process: no .env, production credentials, network or real databases.
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
const [dir,mode]=process.argv.slice(2);
for(const k of Object.keys(process.env)) if(/^(FBS_|WB_|OZON_|MS_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(k)) delete process.env[k];
const a=JSON.parse(readFileSync(join(dir,'activation.json'),'utf8'));
Object.assign(process.env,{DATA_DIR:join(dir,'data'),WB_TOKEN_1:'synthetic',MS_TOKEN:'synthetic',MS_WRITE:'1',
  FBS_WORKERS_ENABLED:'1',FBS_ACTIVATION_FILE:join(dir,'activation.json'),FBS_ADMISSION_STATE_DIR:join(dir,'state'),FBS_NEW_ORDER_NOT_BEFORE:a.notBefore});
const base='https://api.moysklad.ru/api/remap/1.2/entity/';
const stateFile=join(dir,'provider.json');
const doc=()=>({...JSON.parse(readFileSync(stateFile,'utf8')),id:'crash-customer',name:'990001',meta:{href:base+'customerorder/crash-customer'},
  organization:{meta:{href:base+'organization/10000000-0000-4000-8000-000000000001'}},
  agent:{meta:{href:base+'counterparty/10000000-0000-4000-8000-000000000005'}}});
globalThis.fetch=async(url,options={})=>{
  const u=new URL(url),p=u.pathname.replace('/api/remap/1.2',''),method=options.method??'GET',body=options.body?JSON.parse(options.body):null;
  const reply=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
  if(u.hostname==='marketplace-api.wildberries.ru') {
    if(p==='/api/v3/orders/new'&&method==='GET') return reply({orders:[{id:990001,createdAt:a.notBefore,skus:['1234567890123']}]});
    if(p==='/api/v3/orders/status'&&method==='POST')return reply({orders:[{id:990001,supplierStatus:'new',wbStatus:'waiting'}]});
  }
  if(u.hostname==='api.moysklad.ru') {
    if(p==='/entity/customerorder'&&method==='GET')return reply({rows:[doc()],meta:{size:1}});
    if(p==='/entity/customerorder/crash-customer'&&method==='GET')return reply(doc());
    if(p==='/entity/customerorder'&&method==='POST') {
      if(mode!=='crash'||body.length!==1||body[0].meta.href!==base+'customerorder/crash-customer'||body[0].applicable!==false)throw Error('unexpected external write');
      const state=JSON.parse(readFileSync(stateFile,'utf8'));writeFileSync(stateFile,JSON.stringify({...state,applicable:false,writes:state.writes+1}),{flush:true});
      process.exit(23); // Provider committed; the HTTP response never reaches the journal.
    }
  }
  throw Error(`Unexpected network blocked: ${method} ${u.hostname}${p}`);
};
const server=await import('../server.mjs');
const {withNewOrders}=await import('../new-order-runtime.mjs');
// Open the real application DB without enabling background timers.
await server.retryNewReserves();
const db=new DatabaseSync(join(dir,'data','fbs.db'));
if(mode==='crash')db.prepare('INSERT INTO reserve_pending_v2(epoch,account,src,name,supply,createdAt,retryAt) VALUES(?,?,?,?,?,?,?)')
  .run(a.activationId,'1','wb','990001','synthetic-supply',a.notBefore,0);
db.close();
if(mode==='crash')await server.runAs('1',()=>withNewOrders({account:'1',platform:'wb',ids:['990001']},()=>server.unpostOrders([{id:990001,createdAt:a.notBefore}])));
else {
  // A completely new process opens both WAL databases and runs the real queue.
  await server.retryNewReserves();
  const d=new DatabaseSync(join(dir,'data','fbs.db'),{readOnly:true});
  const l=new DatabaseSync(join(dir,'state','new-orders.sqlite'),{readOnly:true});
  writeFileSync(join(dir,'recovered.json'),JSON.stringify({queue:d.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n,
    status:l.prepare('SELECT status FROM operation WHERE action=?').get('ms.reserve.release').status,
    reconciliations:l.prepare('SELECT count(*) n FROM reserve_reconciliation').get().n,
    provider:JSON.parse(readFileSync(stateFile,'utf8'))}));d.close();l.close();await server.closeDb();
}
