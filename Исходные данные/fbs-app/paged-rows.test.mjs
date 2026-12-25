import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPagedRows } from './paged-rows.mjs';

test('Позиции МойСклада: полнота, ограниченный отказ и точный порядок страниц', async t => {
  const source = Array.from({length:1001}, (_, id) => ({id:String(id),quantity:1}));
  await t.test('все 1001 позиции возвращаются, последняя не теряется', async () => {
    const offsets = [];
    const rows = await readPagedRows(async path => {
      const offset = Number(new URL(path,'https://test.invalid').searchParams.get('offset')); offsets.push(offset);
      return {rows:source.slice(offset,offset+1000),meta:{size:1001}};
    }, '/entity/demand/one/positions?expand=assortment');
    assert.deepEqual(rows,source); assert.deepEqual(offsets,[0,1000]);
  });
  await t.test('повтор полной страницы останавливается после двух чтений', async () => {
    let calls=0;
    await assert.rejects(readPagedRows(async () => {calls++; return {rows:source.slice(0,1000)};},'/positions'), /повтор страницы/);
    assert.equal(calls,2);
  });
  await t.test('известный конец ровно на тысяче не требует лишнего запроса', async () => {
    let calls=0;
    const rows=await readPagedRows(async () => {calls++;return {rows:source.slice(0,1000),meta:{size:1000}};},'/positions');
    assert.equal(rows.length,1000);assert.equal(calls,1);
  });
  await t.test('повреждённый, обрезанный и меняющийся список не подтверждаются', async () => {
    for (const page of [{}, {rows:null}, {rows:[],meta:{size:1}}, {rows:[source[0]],meta:{size:0}}, {rows:[],meta:{size:'0'}}]) {
      await assert.rejects(readPagedRows(async()=>page,'/positions'),/МойСклад:/);
    }
    let calls=0;
    await assert.rejects(readPagedRows(async()=> ++calls===1 ? {rows:source.slice(0,1000),meta:{size:1001}} : {rows:[source[1000]],meta:{size:1002}},'/positions'),/изменился/);
  });
  await t.test('ошибка транспорта остаётся ошибкой; явная пустота разрешена', async () => {
    const failure=new Error('synthetic body timeout');
    await assert.rejects(readPagedRows(async()=>{throw failure;},'/positions'),e=>e===failure);
    assert.deepEqual(await readPagedRows(async()=>({rows:[],meta:{size:0}}),'/positions'),[]);
  });
});
