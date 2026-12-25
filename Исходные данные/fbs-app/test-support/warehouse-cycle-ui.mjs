// Запускать только через изолирующий preload, без .env и рабочих данных.
import {createServer} from 'node:http';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {warehouseCycleFixture} from './warehouse-cycle-fixture.mjs';
const directory=process.env.AUDIT_UI_DIR;
if(!directory||!process.env.AUDIT_ISOLATION_ROOT)throw Error('Нужен отдельный каталог стенда и запрет внешней сети');
const file=join(directory,'provider.json');
const f=await warehouseCycleFixture({directory,restored:existsSync(file)?JSON.parse(readFileSync(file)):null});
// Разрешены только реакции на учебные запросы; периодические процессы не запускаются.
process.env.FBS_WORKERS_ENABLED='1';
f.persist();
const server=createServer(async(req,res)=>{
  try {
    if(req.url==='/__audit/state') {
      res.setHeader('content-type','application/json');return res.end(JSON.stringify({...f.save(),
        tables:Object.fromEntries(['mark','done','oz_ship','oz_batch','oz_batch_member','reserve_pending_v2'].map(name=>[name,f.db.prepare('SELECT * FROM '+name).all()]))}));
    }
    if(req.url==='/__audit/fault'&&req.method==='POST') {
      let raw='';for await(const c of req)raw+=c;f.state.faults.push(JSON.parse(raw));f.persist();return res.end('{}');
    }
    if(req.url==='/__audit/cancel'&&req.method==='POST') {
      let raw='';for await(const c of req)raw+=c;const {id,removed,posting}=JSON.parse(raw);
      if(posting){
        const p=f.postings.get(posting);if(!p)throw Error('Нет учебного отправления');
        p.status='cancelled';f.persist();return res.end('{}');
      }
      const o=f.state.orders.find(x=>x.id===id);if(!o)throw Error('Нет учебного заказа');
      o.wbStatus='canceled_by_client';o.removed=removed;f.persist();return res.end('{}');
    }
    if(req.url==='/__audit/stop'&&req.method==='POST'){res.end('{}');return setTimeout(stop,100);}
    const fault=f.state.faults.find(x=>x.local&&x.path===req.url&&x.remaining!==0);
    if(fault?.remaining>0)fault.remaining--;
    if(fault?.mode==='status'){
      f.persist();res.writeHead(fault.status,{'content-type':'application/json'});
      return res.end(JSON.stringify({error:'Учебный отказ локального ответа'}));
    }
    if(fault?.mode==='after'){
      // Обработчик сохранит скан, но браузер получит ошибку вместо подтверждения.
      const writeHead=res.writeHead.bind(res),end=res.end.bind(res);
      res.writeHead=(_status,headers)=>writeHead(fault.status??502,headers);
      res.end=()=>end(JSON.stringify({error:'Учебная потеря подтверждения после записи'}));
    }
    await f.server.handler(req,res);f.persist();
  }catch(e){res.statusCode=500;res.end(JSON.stringify({error:e.message}));}
});
async function stop(){f.persist();server.closeAllConnections();await new Promise(r=>server.close(r));await f.close({remove:false});process.exit(0);}
server.listen(Number(process.env.AUDIT_UI_PORT??18770),'127.0.0.1',()=>console.log('Учебный склад: http://127.0.0.1:'+(process.env.AUDIT_UI_PORT??18770)));
process.on('SIGTERM',stop);
