import test from 'node:test';
import assert from 'node:assert/strict';
import {message,route,compatible,catalogValid,canRestoreAfterUpdate} from '../src/shell/protocol.ts';
import {orderWorkspaces,filterWorkspaces} from '../src/basework/workspaceCatalog.ts';
const channel='a'.repeat(32);
const app={id:'faq',title:'Справочник',origin:'https://faq.basework-p3.localhost:18920',embedPath:'/embed/',contract:1,version:'1.0.0',themeVersion:'1.0.0',generation:1,capabilities:['embed.v1','draft.v1'],routes:['/overview','/draft','/record/:id']};
const payloads={ready:{attempt:'a'.repeat(43),challenge:'b'.repeat(64),contract:1},loaded:{version:'1.0.0'},navigate:{path:'/draft'},activity:{path:'/overview'},height:{height:700},error:{error:'access_denied'},flushed:{request:'b'.repeat(32),ok:true},dirty:{dirty:true}};
for(const [type,payload] of Object.entries(payloads)){
  const valid={v:1,type,channel,...payload};
  test('Принимается точное сообщение '+type,()=>assert.deepEqual(message(valid,channel),valid));
  for(const [name,bad] of [['чужой канал',{...valid,channel:'x'.repeat(32)}],['неизвестный major',{...valid,v:2}],['boolean вместо major',{...valid,v:true}],['лишние данные формы',{...valid,values:'секрет'}]]) test(type+': отклонён '+name,()=>assert.equal(message(bad,channel),null));
}
for(const bad of [null,[],{v:1,type:'unknown',channel},{v:1,type:'dirty',channel,dirty:1},{v:1,type:'height',channel,height:6001},{v:1,type:'height',channel,height:199},{v:1,type:'flushed',channel,request:'x',ok:true},{v:1,type:'navigate',channel,path:'//evil.test'},{v:1,type:'navigate',channel,path:'https://evil.test'},{v:1,type:'activity',channel,path:'//evil.test'},{v:1,type:'activity',channel,path:123},{v:1,type:'loaded',channel,version:'<html>'}]) test('Неверная схема '+JSON.stringify(bad),()=>assert.equal(message(bad,channel),null));
for(const good of ['/apps/faq/overview','/apps/faq/draft','/apps/faq/record/demo']) test('Объявленный маршрут '+good,()=>assert.ok(route(good,[app])));
for(const bad of ['/apps/rooms/draft','/apps/faq','//apps/faq/draft','/apps/faq//draft','/apps/faq/%64raft','/apps/faq/../draft','/apps/faq/draft?q=x','/apps/faq/record/demo/extra','https://faq.test/apps/faq/draft','/apps/faq/record/:id']) test('Закрытый маршрут '+bad,()=>assert.equal(route(bad,[app]),null));
test('Совместимость объявлена явно',()=>{assert.ok(compatible(app));assert.equal(compatible({...app,contract:2}),false);assert.equal(compatible({...app,capabilities:['embed.v1']}),false);assert.equal(compatible({...app,themeVersion:'2.0.0'}),false);});
test('Старую форму можно сохранить через новый допуск только совместимого выпуска того же приложения',()=>{
  assert.equal(canRestoreAfterUpdate(app,{...app,generation:2,version:'1.1.0'},'/draft'),true);
  for(const change of [{id:'rooms'},{origin:'https://other.invalid'},{embedPath:'/other/'},{contract:2},{themeVersion:'2.0.0'},{capabilities:['embed.v1']},{routes:['/overview']}]) {
    assert.equal(canRestoreAfterUpdate(app,{...app,generation:2,...change},'/draft'),false);
  }
});
test('Неизвестный ответ каталога не становится пустым успехом',()=>{const c={user:{id:'00000000-0000-0000-0000-000000000001',name:'Сотрудник'},csrfToken:'x'.repeat(64),canAdminister:false,applications:[app]};assert.ok(catalogValid(c));for(const bad of [{},null,{...c,user:null},{...c,applications:[app,app]},{...c,applications:[{...app,origin:'https://good.test/path'}]},{...c,applications:[{...app,routes:['/record/.*']}]}])assert.equal(catalogValid(bad),false);});
test('Упорядочивание и поиск приложений учитывают порядок оболочки и ключевые слова',()=>{
  const apps=[{id:'loads',title:'Загрузки'},{id:'custom',title:'Особое'},{id:'internal-ads',title:'Сравнение карточек WB'},{id:'fbs-analytics',title:'Аналитика продаж и FBS'},{id:'external-ads-crm',title:'Учёт внешней рекламы'},{id:'external-ads',title:'Внешняя реклама'},{id:'office',title:'Офис'},{id:'faq',title:'Справочник'}];
  assert.deepEqual(orderWorkspaces(apps).map(x=>x.id),['fbs-analytics','external-ads','external-ads-crm','internal-ads','office','faq','loads','custom']);
  assert.deepEqual(filterWorkspaces(apps,'блогер').map(x=>x.id),['external-ads-crm','external-ads']);
  assert.deepEqual(filterWorkspaces(apps,'отправки').map(x=>x.id),['external-ads-crm']);
  assert.deepEqual(filterWorkspaces(apps,'конкуренты').map(x=>x.id),['internal-ads']);
  assert.deepEqual(filterWorkspaces(apps,'матрица').map(x=>x.id),['fbs-analytics']);
  assert.deepEqual(filterWorkspaces(apps,'звонки').map(x=>x.id),['office']);
  assert.deepEqual(filterWorkspaces(apps,'wildberries').map(x=>x.id),['loads']);
  assert.deepEqual(filterWorkspaces(apps,'справочник команды').map(x=>x.id),['faq']);
});
