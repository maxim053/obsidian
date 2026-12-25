import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {batchFixture} from './test-support/ozon-batch-fixture.mjs';
import {withNewOrders,bindNewResource} from './new-order-runtime.mjs';

test('Стикеры WB: UI печатает только запрошенное и подтверждённое реальным handler',async t=>{
  const f=await batchFixture();t.after(()=>f.close());
  process.env.WB_TOKEN_1='synthetic';f.manifest.accounts.push({id:'1',platform:'wb'});writeFileSync(f.activation,JSON.stringify(f.manifest));
  const createdAt=new Date().toISOString(),orders=[9001,9002].map(id=>({id,createdAt,skus:['1234567890123'],supplyId:'WB-LABEL'}));
  let stickers=[],assigned=false;const upstream=globalThis.fetch;
  globalThis.fetch=async(url,opts={})=>{
    const p=new URL(url).pathname;const reply=v=>new Response(JSON.stringify(v),{headers:{'content-type':'application/json'}});
    if(p==='/api/v3/orders/new')return reply({orders});
    if(p==='/api/v3/orders')return reply({orders,next:0});
    if(p==='/api/v3/orders/status')return reply({orders:orders.map(o=>({id:o.id,supplierStatus:assigned?'confirm':'new',wbStatus:'waiting'}))});
    if(p==='/api/marketplace/v3/supplies/WB-LABEL/order-ids')return reply({orderIds:[9001,9002]});
    if(p==='/api/v3/orders/stickers')return reply(stickers===null?{}:{stickers});
    return upstream(url,opts);
  };
  await f.server.runAs('1',()=>withNewOrders({account:'1',platform:'wb',ids:['9001','9002']},async()=>bindNewResource('wb.supply','WB-LABEL',['9001','9002'])));
  assigned=true;
  const source=readFileSync(new URL('./static/index.html',import.meta.url),'utf8').match(/async function sticker\(ids, auto\) \{[\s\S]*?\n\}/)[0];
  const html=readFileSync(new URL('./static/index.html',import.meta.url),'utf8');
  const hide='const ozWaiting=new Map(),ozLabelRequests=new Map();\n'
    +html.match(/function cancelOzLabels\(\) \{[\s\S]*?\n\}/)[0]+'\n'
    +html.match(/function hidePrint\(\) \{[\s\S]*?\n\}/)[0];
  const run=async ids=>{
    const images=[],messages=[],dlg={open:true,close(){this.open=false;}};
    const state={chosen:'WB-LABEL',tab:'pick',orders,lastImages:[{data:'previous-label'}],stickerSequence:0,document:{body:{classList:{remove(){},add(){}}}},$:()=>dlg,
      api:async(path,options)=>{const r=await f.request(path,options?.body?JSON.parse(options.body):undefined,f.cookie.replace('fbs_acc=oz','fbs_acc=1'));if(r.status>=400)throw Error(r.body?.error);return r.body;},
      showImages:list=>images.push(...list),toast:message=>messages.push(message)};
    const got=await runInNewContext(hide+`\n(${source})(${JSON.stringify(ids)})`,state);
    return {got:[...got],images,messages,lastImages:state.lastImages,dlg};
  };
  const label=id=>({orderId:id,file:'synthetic-png',partA:'123',partB:'0047',barcode:'00001'});
  for(const bad of [null,[label(9999)],[label(9001),label(9001)]]) {
    stickers=bad;const r=await run([9001]);assert.deepEqual(r.got,[]);assert.equal(r.images.length,0);assert.equal(r.lastImages.length,0);assert.equal(r.dlg.open,false);assert.ok(r.messages.length);
    assert.equal(f.db.prepare("SELECT count(*) n FROM mark WHERE src='wb'").get().n,0,'ошибочный пакет не регистрирует даже первый стикер');
  }
  stickers=[label(9001)];const partial=await run([9001,9002]);assert.deepEqual(partial.got,[9001]);assert.equal(partial.images.length,1);assert.match(partial.messages.join(' '),/1 из 2/);
  const saved=f.db.prepare('SELECT stickerB FROM mark WHERE src=? AND orderId=?').get('wb','9001');assert.equal(saved.stickerB,'0047');
  const complete=await run([9001]);assert.deepEqual(complete.got,[9001]);assert.equal(complete.messages.length,0);

  await t.test('запоздалый ответ или отказ не меняет результат нового скана/запроса',async()=>{
    for(const newer of ['empty','success','invalid-scan','navigation','during-registration','old-error']){
      const shown=[],messages=[],dlg={open:false,close(){this.open=false;}};
      const originalRequest=async(path,options)=>{
        const r=await f.request(path,options?.body?JSON.parse(options.body):undefined,f.cookie.replace('fbs_acc=oz','fbs_acc=1'));
        if(r.status>=400)throw Error(r.body?.error);return r.body;
      };
      let release,captured;
      const held=new Promise(resolve=>{release=resolve;}),ready=new Promise(resolve=>{captured=resolve;});
      let first=true;
      const state={chosen:'WB-LABEL',tab:'pick',orders,lastImages:[],stickerSequence:0,document:{body:{classList:{remove(){},add(){}}}},$:()=>dlg,
        clean:raw=>raw,armedAll:()=>null,bySku:new Map(),pad14:s=>s.padStart(14,'0'),short:s=>s,isChz:()=>false,
        api:async(path,options)=>{
          const r=await originalRequest(path,options);
          if(first && (newer==='during-registration'?path==='/assembly/sticker':path.startsWith('/wb/'))){first=false;captured();await held;if(newer==='old-error')throw Error('Старый отказ');}
          return r;
        },
        showImages:(images,auto)=>{state.lastImages=images;shown.push({data:images[0].data,auto});dlg.open=true;},
        toast:(text,kind)=>messages.push({text,kind})};
      const onScan=html.match(/async function onScan\(raw\) \{[\s\S]*?\n\}/)[0];
      const scanCode=html.match(/async function scanCode\(raw\) \{[\s\S]*?\n\}/)[0];
      state.assemblyScanQueue=Promise.resolve();
      runInNewContext(hide+'\n'+source+'\n'+scanCode+'\n'+onScan,state);
      stickers=[label(9001)];const old=state.sticker(9001,true);await ready;
      if(newer==='invalid-scan')await state.onScan('9999999999999');
      else if(newer==='navigation'){state.hidePrint();state.tab='menu';}
      else {stickers=newer==='empty'?[]:[{...label(9002),file:'current-label'}];await state.sticker(9002,true);}
      const before=JSON.stringify({shown,messages,lastImages:state.lastImages});
      release();assert.equal((await old).length,0);
      assert.equal(JSON.stringify({shown,messages,lastImages:state.lastImages}),before,'старый запрос не показывает/не печатает этикетку и не затирает новую диагностику');
      if(['success','during-registration','old-error'].includes(newer))assert.deepEqual(shown,[{data:'current-label',auto:true}]);
      else {assert.equal(shown.length,0);assert.equal(state.lastImages.length,0);}
    }
  });
});
