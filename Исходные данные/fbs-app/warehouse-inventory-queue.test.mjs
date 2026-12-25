import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {randomUUID} from 'node:crypto';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const html=readFileSync(new URL('./static/index.html',import.meta.url),'utf8');
const source=name=>html.match(new RegExp('(?:async )?function '+name+'\\([^]*?\\n\\}'))?.[0]??'';
const copy=value=>JSON.parse(JSON.stringify(value));
function fixture({saved=new Map(),marked=false}={}) {
  const state={id:'check-1',login:'picker',product:{marked},places:[{key:'place-1',slot:'A111',counted:0,stock:20}],scans:[]};
  const calls=[],messages=[],seen=new Map();let serial=0,hold,mode='ok';
  const s={icState:copy(state),icKey:'place-1',icBusy:false,icPending:null,login:'picker',
    clean:v=>String(v).trim(),slKey:v=>v.toLowerCase(),translit:v=>v.toLowerCase(),isChz:v=>v.startsWith('01'),
    $:()=>({value:''}),closeCamera(){},icSearch(){},icRender(){},icHistory:async()=>{},
    icMessage:(message,error)=>messages.push({message,error}),
    crypto:{randomUUID:()=>`request-${++serial}`},
    localStorage:{getItem:key=>saved.get(key)??null,setItem:(key,value)=>saved.set(key,value),removeItem:key=>saved.delete(key)},
    api:async()=>copy(state),icPost:async(path,request)=>{
      calls.push(copy(request));
      if(hold)await hold;
      if(mode==='before'){mode='ok';throw Error('Учебный обрыв до записи');}
      if(request.code==='wrong')throw Object.assign(Error('Другой товар'),{status:400,body:{error:'Другой товар'}});
      if(!seen.has(request.requestId)){
        if(marked&&state.scans.some(x=>x.code===request.code))throw Object.assign(Error('Код уже посчитан'),{status:409,body:{error:'Код уже посчитан'}});
        seen.set(request.requestId,copy(request));state.scans.push({...copy(request),id:request.requestId});state.places[0].counted++;
      }
      if(mode==='after'){mode='ok';throw Error('Учебный обрыв после записи');}
      return copy(state);
    }};
  s.icPlace=()=>s.icState?.places.find(p=>p.key===s.icKey);s.icOwned=()=>s.icState?.login===s.login;
  runInNewContext(['icStorePending','icLoad','icSaveScan','icScanned'].map(source).join('\n'),s);
  return {s,state,calls,messages,saved,mode:value=>{mode=value;},hold:()=>{let release;hold=new Promise(r=>{release=()=>{hold=null;r();};});return release;}};
}

test('Проверка товара сохраняет все 17 быстрых сканов одинакового штрихкода',async()=>{
  const f=fixture(),release=f.hold();
  const scans=Array.from({length:17},()=>f.s.icScanned('1234567890123'));
  release();await Promise.all(scans);
  assert.equal(f.state.places[0].counted,17);assert.equal(f.calls.length,17);
  assert.equal(new Set(f.calls.map(x=>x.requestId)).size,17);assert.equal(f.saved.size,0);
  assert.ok(f.calls.every(x=>x.id==='check-1'&&x.place==='place-1'&&!('queue' in x)));
});

test('Неверный товар в очереди не теряет следующий правильный скан',async()=>{
  const f=fixture(),release=f.hold();
  const scans=['1234567890123','wrong','1234567890123'].map(x=>f.s.icScanned(x));
  release();await Promise.all(scans);
  assert.equal(f.state.places[0].counted,2);assert.equal(f.calls.length,3);
  assert.ok(f.messages.some(x=>x.error&&x.message.includes('Другой товар')));
});

test('Повтор кода ЧЗ не засчитывается второй вещью и не блокирует следующий код',async()=>{
  const f=fixture({marked:true}),release=f.hold();
  const scans=['010462045861087121SYNTHETIC001','010462045861087121SYNTHETIC001','010462045861087121SYNTHETIC002'].map(x=>f.s.icScanned(x));
  release();await Promise.all(scans);
  assert.equal(f.state.places[0].counted,2);assert.equal(f.calls.length,3);
});

for(const mode of ['before','after'])test(`Очередь переживает ${mode==='after'?'потерю ответа после записи':'обрыв до записи'} и перезагрузку`,async()=>{
  const f=fixture(),release=f.hold();f.mode(mode);
  const scans=Array.from({length:4},()=>f.s.icScanned('1234567890123'));
  release();await Promise.all(scans);
  assert.equal(f.state.places[0].counted,mode==='after'?1:0);assert.equal(f.saved.size,1);
  const first=f.calls[0].requestId;
  f.s.icState=null;f.s.icPending=null;await f.s.icLoad();await f.s.icSaveScan();
  assert.equal(f.state.places[0].counted,4);assert.equal(f.calls[1].requestId,first);
  assert.equal(f.saved.size,0);assert.equal(f.s.icBusy,false);
});

test('Запоздалый ответ проверки не заменяет другой открытый товар',async()=>{
  const f=fixture(),release=f.hold(),pending=f.s.icScanned('1234567890123');
  f.s.icState={id:'check-2',places:[]};f.s.icKey='';release();await pending;
  assert.equal(f.s.icState.id,'check-2');assert.equal(f.state.places[0].counted,1);
});

test('Скан ячейки во время очереди не перенаправляет вещи',async()=>{
  const f=fixture(),release=f.hold();f.s.icState.places.push({key:'place-2',slot:'B222',counted:0,stock:2});
  const first=f.s.icScanned('1234567890123');await f.s.icScanned('B222');await f.s.icScanned('1234567890123');
  release();await first;
  assert.equal(f.s.icKey,'place-1');assert.equal(f.state.places[0].counted,2);
  assert.ok(f.calls.every(x=>x.place==='place-1'));
});

test('Отказ локального сохранения очереди не выдаёт принятый скан за сохранённый',async()=>{
  const f=fixture(),release=f.hold(),first=f.s.icScanned('1234567890123');
  const save=f.s.localStorage.setItem;f.s.localStorage.setItem=()=>{throw Error('Нет места');};
  await f.s.icScanned('1234567890123');f.s.localStorage.setItem=save;release();await first;
  assert.equal(f.state.places[0].counted,1);assert.ok(f.messages.some(x=>x.error&&x.message.includes('Не удалось сохранить')));
});

test('Сохранённый одиночный скан прежнего формата повторяется тем же запросом',async()=>{
  const f=fixture();f.saved.set('fbs.check.pending.picker',JSON.stringify({id:'check-1',place:'place-1',action:'scan',code:'1234567890123',requestId:'old-request'}));
  await f.s.icLoad();await f.s.icSaveScan();
  assert.equal(f.state.places[0].counted,1);assert.equal(f.calls[0].requestId,'old-request');assert.equal(f.saved.size,0);
});

for(const fault of [{status:500},{status:502,after:true},{status:503,empty:true},{status:401},{status:403},{status:429},
  {status:200},{status:200,after:true},{status:200,state:true}])
test(`HTTP ${fault.status} ${fault.after?'после':'до'} записи сохраняет очередь для повтора после перезагрузки`,async()=>{
  const f=fixture(),apply=f.s.icPost,requests=[];let failed=false;
  f.s.toast=()=>{};f.s.clearTimeout=()=>{};f.s.setTimeout=()=>1;
  f.s.fetch=async(path,options)=>{
    if(!options)return new Response(JSON.stringify(f.state));
    const request=JSON.parse(options.body);requests.push(copy(request));
    if(!failed){
      failed=true;if(fault.after)await apply('edit',request);
      return new Response(fault.empty?'':JSON.stringify(fault.state?f.state:{error:'Учебный временный отказ'}),{status:fault.status});
    }
    return new Response(JSON.stringify(await apply('edit',request)));
  };
  runInNewContext(source('api'),f.s);
  f.s.icPost=(path,body)=>f.s.api('/slot/check/'+path,{method:'POST',body:JSON.stringify(body)});
  await Promise.all([f.s.icScanned('1234567890123'),f.s.icScanned('1234567890123')]);
  assert.equal(f.state.places[0].counted,fault.after?1:0);
  assert.equal(f.saved.size,1,'Временная ошибка не удаляет неподтверждённые сканы');
  const requestId=requests[0].requestId;
  f.s.icState=null;f.s.icPending=null;await f.s.icLoad();await f.s.icSaveScan();
  assert.equal(f.state.places[0].counted,2);assert.equal(requests[1].requestId,requestId);
  assert.equal(f.saved.size,0);assert.equal(f.s.icBusy,false);
});

test('Очередь интерфейса и настоящий handler: 502 после записи, перезапуск SQLite и четыре вещи без дубля',async t=>{
  const backend=await warehouseCycleFixture();t.after(()=>backend.close());
  const cookie=await backend.login();
  const opened=await backend.request('/slot/check/open',{goodId:'bag'},cookie);
  assert.equal(opened.status,200);
  const f=fixture(),requests=[];let interrupted=false;
  f.s.icState=opened.body;f.s.icKey=opened.body.places[0].key;f.s.crypto={randomUUID};
  f.s.fetch=async(path,options)=>{
    const body=options?.body?JSON.parse(options.body):undefined;
    const r=await backend.request(path,body,cookie);
    if(body?.action==='scan') {
      requests.push(copy(body));
      if(!interrupted){interrupted=true;assert.equal(r.status,200);return new Response('{"error":"Учебный обрыв прокси"}',{status:502});}
    }
    return new Response(JSON.stringify(r.body),{status:r.status});
  };
  runInNewContext(source('api'),f.s);
  f.s.icPost=(path,body)=>f.s.api('/slot/check/'+path,{method:'POST',body:JSON.stringify(body)});
  await Promise.all(Array.from({length:4},()=>f.s.icScanned('1234567890123')));
  assert.equal(backend.db.prepare('SELECT count(*) n FROM inv_scan WHERE checkId=?').get(opened.body.id).n,1);
  assert.equal(f.saved.size,1);
  await backend.server.closeDb();f.s.icState=null;f.s.icPending=null;
  await f.s.icLoad();await f.s.icSaveScan();
  const saved=await backend.request('/slot/check?id='+opened.body.id,undefined,cookie);
  assert.equal(saved.status,200);assert.equal(saved.body.scans.length,4);
  assert.equal(saved.body.places[0].counted,4);assert.equal(f.s.icState.places[0].counted,4);
  assert.equal(requests.length,5);assert.equal(requests[0].requestId,requests[1].requestId);
  assert.equal(new Set(requests.map(r=>r.requestId)).size,4);assert.equal(f.saved.size,0);
  assert.equal(backend.documents.size,0);assert.equal(backend.state.unexpected.length,0);
});
