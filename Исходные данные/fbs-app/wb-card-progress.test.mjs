import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {runInNewContext} from 'node:vm';

const html=readFileSync(new URL('./static/index.html',import.meta.url),'utf8');
const progress=html.match(/function supplyProgress\(\) \{[\s\S]*?\n\}/)[0];
const markKey=o=>`${o.src??'wb'}:${o.id}`;
const calculate=(orders,marks,removedLost=[],myPlatform='wb')=>{
  const done=new Map(Object.entries(marks));
  const isLost=o=>!!done.get(markKey(o))?.lost;
  const countDone=()=>orders.filter(o=>!o.cancel && done.has(markKey(o)) && !isLost(o)).length;
  return JSON.parse(JSON.stringify(runInNewContext(`(${progress})()`,{orders,done,removedLost,myPlatform,isLost,countDone})));
};

test('Модуль страницы проходит проверку синтаксиса',()=>{
  const child=spawnSync(process.execPath,['--check','--input-type=module'],{input:html.match(/<script type="module">([\s\S]*?)<\/script>/)[1],encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
});

test('Карточка сохраняет 25/27 и две ненайденные до и после отмены и исключения WB',()=>{
  const orders=Array.from({length:27},(_,i)=>({id:String(i+1)}));
  const marks=Object.fromEntries(orders.map(o=>[`wb:${o.id}`,Number(o.id)>25?{lost:1}:{who:'Сборщик'}]));
  const expected={took:25,lost:2,cancelled:0,all:27,left:0,share:{ok:25,lost:2,cx:0,rest:0}};
  assert.deepEqual(calculate(orders,marks),expected);
  assert.deepEqual(calculate(orders.map(o=>Number(o.id)>25?{...o,cancel:'отменено'}:o),marks),expected);
  assert.deepEqual(calculate(orders.slice(0,25),marks,['26','27']),expected);
  assert.deepEqual(calculate(orders.slice(0,26).map(o=>o.id==='26'?{...o,cancel:'отменено'}:o),marks,['27']),expected);
});

test('Доли не пересекаются, остаток не отрицательный, дубль и снятая отметка не увеличивают счёт',()=>{
  const marks={'wb:1':{who:'Сборщик'},'wb:2':{lost:1},'wb:3':{lost:1},'oz:4':{lost:1}};
  assert.deepEqual(calculate([{id:'1'},{id:'2',cancel:'отменено'},{id:'5',cancel:'отменено'},{id:'6'}],marks,['2','3','3','4']),
    {took:1,lost:2,cancelled:1,all:4,left:1,share:{ok:1,lost:2,cx:1,rest:1}});
  delete marks['wb:3'];
  assert.equal(calculate([{id:'1'}],marks,['3']).all,1);
  assert.deepEqual(calculate([],{}),{took:0,lost:0,cancelled:0,all:0,left:0,share:{ok:0,lost:0,cx:0,rest:0}});
});

test('Счётчик Ozon сохраняет исключение отменённых из знаменателя',()=>{
  assert.deepEqual(calculate([{id:'1',src:'oz'},{id:'2',src:'oz',cancel:'отменено'}],{'oz:1':{},'oz:2':{lost:1}},['3'],'oz'),
    {took:1,lost:0,cancelled:1,all:1,left:0,share:{ok:1,lost:0,cx:1,rest:0}});
});

test('Сервер доказывает отсутствующие ненайденные по поставке, источнику, кабинету и эпохе; дельта опроса полная для счётчиков',()=>{
  const env={...process.env,FBS_TEST_CANCELLED_CASE:'card-progress'};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test','wb-loss-cancelled-fixture.mjs'],{cwd:import.meta.dirname,env,encoding:'utf8',timeout:60000});
  assert.equal(child.status,0,child.stdout+'\n'+child.stderr+(child.error??''));
  assert.match(child.stdout,/tests 1/);
});
