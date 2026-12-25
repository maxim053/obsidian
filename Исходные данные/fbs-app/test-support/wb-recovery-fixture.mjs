import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {NEW_ORDER_ACTIONS} from '../new-order-runtime.mjs';
let sequence=0;

export async function wbRecoveryFixture(t,{count=3,directory,restored,warehouse=false}={}) {
  const dir=directory ?? mkdtempSync(join(tmpdir(),'fbs-wb-recovery-')), state=join(dir,'state');
  mkdirSync(state,{recursive:true,mode:0o700});
  const now=restored?.now ?? Date.now()+(++sequence)*60000, cutoff=new Date(now-60000).toISOString(), activation=join(dir,'activation.json');
  t.mock.timers.enable({apis:['Date'],now});
  const manifest={version:2,enabled:true,activationId:'synthetic-wb-recovery',notBefore:cutoff,
    accounts:[{id:'1',platform:'wb'}],actions:[...NEW_ORDER_ACTIONS],...(warehouse?{warehouseEnabled:true}:{})};
  writeFileSync(activation,JSON.stringify(manifest),{mode:0o600});
  const before={...process.env},nativeFetch=globalThis.fetch;
  for(const key of Object.keys(process.env)) if(/^(FBS_|WB_|MS_|OZON_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(key)) delete process.env[key];
  Object.assign(process.env,{FBS_ACTIVATION_FILE:activation,FBS_ADMISSION_STATE_DIR:state,FBS_NEW_ORDER_NOT_BEFORE:cutoff,
    WB_TOKEN_1:'synthetic',WB_WRITE:'1',MS_TOKEN:'synthetic',MS_WRITE:'1',FBS_WORKERS_ENABLED:'0',
    DATA_DIR:join(dir,'data'),APP_PIN_LEAD:'synthetic-password',SESSION_SECRET:'synthetic-session'});
  const orders=Array.from({length:count},(_,i)=>({id:990001+i,createdAt:new Date(now-30000).toISOString(),skus:['1234567890123']}));
  const accepted=new Set(restored?.accepted),cancelled=new Set(),writes=restored?.writes ?? [];
  const control={rejectLast:false,loseLast:false,unknownMembership:false,removed:false,foreign:false,duplicate:false,missingStatus:false};
  let supply=restored?.supply ?? null,demand=restored?.demand ?? null,retirement=null,reserved=restored?.reserved ?? true;
  const base='https://api.moysklad.ru/api/remap/1.2/entity/';
  const meta=(type,id)=>({meta:{href:base+type+'/'+id,type}});
  const members=()=>[...accepted].filter(id=>(!control.removed || !cancelled.has(id)) && (!control.missingMember || id!==990003));
  globalThis.fetch=async(url,options={})=>{
    const u=new URL(url),p=u.pathname.replace('/api/remap/1.2',''),method=options.method??'GET';
    const body=options.body?JSON.parse(options.body):null;
    const reply=(value,status=200)=>new Response(value===null?null:JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
    if(u.hostname==='marketplace-api.wildberries.ru') {
      if(p==='/api/v3/orders/new') return reply({orders:orders.filter(o=>!accepted.has(o.id))});
      if(p==='/api/v3/orders') return reply({orders:orders.map(o=>({...o,supplyId:accepted.has(o.id)?cancelled.has(o.id)&&control.removed?'':supply.id:''})),next:0});
      if(p==='/api/v3/orders/status') {
        await control.beforeStatus?.();
        return reply({orders:body.orders.filter(id=>!control.missingStatus || id!==990001).map(id=>({id,
          supplierStatus:accepted.has(id)?'confirm':'new',wbStatus:cancelled.has(id)?(control.returned?'declined_by_client':'canceled_by_client'):'waiting'}))});
      }
      if(p.endsWith('/meta/sgtin') && method==='PUT') {writes.push({p,method,body});return reply(null,204);}
      if(p==='/api/marketplace/v3/orders/meta') return reply({orders:body.orders.map(id=>({id,meta:{sgtin:{value:writes.findLast(w=>w.p===`/api/v3/orders/${id}/meta/sgtin`)?.body.sgtins}}}))});
      if(p.endsWith('/barcode')) return reply({barcode:'synthetic'});
      if(p.endsWith('/trbx')) return reply({trbxes:[{id:'box'}]});
      if(p.endsWith('/trbx/stickers')) return reply({stickers:[{file:'synthetic'}]});
      if(p==='/api/v3/supplies' && method==='GET') return reply({supplies:supply?[supply]:[],next:0});
      if(p==='/api/v3/supplies' && method==='POST') {
        writes.push({p,method,body});supply={id:'WB-RECOVERY',name:body.name,createdAt:new Date(now).toISOString(),done:false};return reply({id:supply.id},201);
      }
      if(p==='/api/marketplace/v3/supplies/WB-RECOVERY/order-ids') {
        if(control.unknownMembership) throw new Error('Учебный обрыв чтения состава');
        const ids=members();if(control.foreign) ids.push(777777);if(control.duplicate) ids.push(ids[0]);return reply({orderIds:ids});
      }
      if(p==='/api/marketplace/v3/supplies/WB-RECOVERY/orders') {
        writes.push({p,method,body});
        await control.beforeAssign?.();
        if(control.partialOnce && body.orders.length===100) {
          const outcome=control.partialOnce;control.partialOnce=null;
          for(const id of body.orders.slice(0,99))accepted.add(id);
          if(outcome==='lost') {control.unknownMembership=true;throw new Error('Учебный обрыв ответа частично принятой пачки');}
          return reply({error:'Учебное частичное принятие пачки',data:[body.orders[99]]},409);
        }
        if(control.rejectLast && accepted.size>=100) return reply({error:'Учебный отказ последней пачки'},400);
        for(const id of body.orders) accepted.add(id);
        await control.afterAssign?.();
        if(control.loseLast && accepted.size===count) {control.unknownMembership=true;throw new Error('Учебная потеря ответа PATCH');}
        return reply(null,204);
      }
      if(p.endsWith('/deliver')) {writes.push({p,method,body});supply.done=true;return reply(null,204);}
    }
    if(u.hostname==='api.moysklad.ru') {
      if(p==='/entity/assortment') return reply({rows:control.failDemand?[]:[{id:'good',meta:{type:'variant'},barcodes:[{ean13:'1234567890123'}],product:{trackingType:'NOT_TRACKED'}}]});
      if(p==='/report/stock/byslot/current') return reply([]);
      if(p==='/entity/demand' && method==='GET') return reply({rows:demand?[demand]:[]});
      if(p==='/entity/demand' && method==='POST') {if(control.failDemandPost) return reply({errors:[{error:'Учебный отказ отгрузки'}]},400);writes.push({p,method,body});demand={id:'demand',...body};return reply(demand);}
      if(p==='/entity/demand/demand') return reply(demand);
      if(p==='/entity/demand/demand/positions') return reply({rows:demand.positions.map(row=>u.searchParams.has('expand')
        ?{...row,assortment:{...row.assortment,barcodes:[{ean13:'1234567890123'}]}}:row)});
      if(p==='/entity/retireorder' && method==='GET') return reply({rows:retirement?[retirement]:[]});
      if(p==='/entity/retireorder' && method==='POST') {writes.push({p,method,body});retirement={id:'retirement',...body};return reply(retirement);}
      if(p==='/entity/retireorder/retirement') return reply(retirement);
      if(p==='/entity/retireorder/retirement/positions') return reply({rows:retirement.positions});
      if(p==='/entity/customerorder/customer') return reply({id:'customer',name:'990001',applicable:reserved,
        organization:meta('organization','10000000-0000-4000-8000-000000000001'),agent:meta('counterparty','10000000-0000-4000-8000-000000000005')});
      if(p==='/entity/customerorder' && method==='GET') return reply({meta:{size:1},rows:[{id:'customer',name:'990001',applicable:reserved,
        meta:meta('customerorder','customer').meta,organization:meta('organization','10000000-0000-4000-8000-000000000001'),agent:meta('counterparty','10000000-0000-4000-8000-000000000005')}]});
      if(p==='/entity/customerorder' && method==='POST') {writes.push({p,method,body});reserved=false;return reply(body.map(x=>({...x,id:'customer'})));}
    }
    throw new Error(`Непредусмотренный учебный запрос ${method} ${u.hostname}${p}`);
  };
  const runtime=await import('../server.mjs');let cookie;
  async function request(path,body,method=body?'POST':'GET') {
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
    Object.assign(req,{url:path,method,headers:{cookie,host:'localhost'},socket:{remoteAddress:'127.0.0.1'}});
    const result={};await runtime.handler(req,{writeHead(status,headers={}){result.status=status;result.headers=headers;},end(value){result.body=value?JSON.parse(value):null;}});return result;
  }
  const login=await request('/login',{login:'admin',password:'synthetic-password'});
  cookie=login.headers['set-cookie'].split(';')[0];
  t.after(async()=>{await runtime.closeDb();globalThis.fetch=nativeFetch;for(const key of Object.keys(process.env))if(!(key in before))delete process.env[key];Object.assign(process.env,before);if(!directory)rmSync(dir,{recursive:true,force:true});});
  const db=()=>new DatabaseSync(join(dir,'data','fbs.db'));
  const ledger=()=>new DatabaseSync(join(state,'new-orders.sqlite'));
  return {dir,orders,accepted,cancelled,writes,control,runtime,request,db,ledger,snapshot:()=>({now,accepted:[...accepted],writes,supply,demand,reserved}),get supply(){return supply;},get demand(){return demand;},get retirement(){return retirement;},get reserved(){return reserved;}};
}
