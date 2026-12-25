import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const html=readFileSync(new URL('./static/index.html',import.meta.url),'utf8');
const source=name=>html.match(new RegExp('(?:async )?function '+name+'\\([^]*?\\n\\}'))?.[0]??'';

test('Счётчик досыла отражает подтверждённый остаток после полного и частичного успеха',async()=>{
  const handler=html.match(/\$\('#resendBtn'\)\.onclick = async \(\) => \{[^]*?\n\};/)[0];
  for(const left of [0,2]) {
    const badge={hidden:false,textContent:'3 ждут'};
    const s=ui({myAcc:'1',api:async(path,options)=>{
      assert.equal(path,'/assembly/resend');assert.deepEqual(JSON.parse(options.body),{supply:'WB-TEST'});
      return {sent:3-left,left};
    }});
    s.$('#resendBtn').querySelector=()=>badge;
    runInNewContext(handler,s);await s.$('#resendBtn').onclick();
    assert.equal(badge.hidden,left===0);assert.equal(badge.textContent,`${left} ждут`);
    assert.equal(s.$('#resendBtn').disabled,false);
  }
});
test('Поздний досыл не изменяет счётчик другого кабинета или поставки',async()=>{
  const handler=html.match(/\$\('#resendBtn'\)\.onclick = async \(\) => \{[^]*?\n\};/)[0];
  for(const changed of ['myAcc','chosen']) {
    let finish;
    const badge={hidden:false,textContent:'7 ждут'};
    const s=ui({myAcc:'1',api:()=>new Promise(resolve=>{finish=resolve;})});
    s.$('#resendBtn').querySelector=()=>badge;runInNewContext(handler,s);
    const pending=s.$('#resendBtn').onclick();s[changed]='другой';finish({sent:3,left:0});await pending;
    assert.deepEqual(badge,{hidden:false,textContent:'7 ждут'});
  }
});

test('Подтверждение доставки считает только несобранные активные заказы',async()=>{
  const handler=html.match(/\$\('#deliverBtn'\)\.onclick = async \(\) => \{[^]*?\n\};/)[0];
  for(const cancelled of [true,false]) {
    let question;
    const s=ui({orders:[{id:101},{id:102,cancel:cancelled}],done:new Map([['wb:101',{}]]),
      supplies:[{id:'WB-TEST',name:'Учебная поставка'}],confirm:text=>{question=text;return false;}});
    s.$('#shipTo').value='sc';runInNewContext(handler,s);await s.$('#deliverBtn').onclick();
    assert.equal(question.includes('Не собрано'),!cancelled);
    if(!cancelled)assert.match(question,/Не собрано 1 из 2/);
  }
});
function ui(extra={}) {
  const elements=new Map(),events=[];
  const $=id=>{
    if(!elements.has(id))elements.set(id,{hidden:true,open:false,checked:false,textContent:'',close(){this.open=false;},showModal(){this.open=true;},async play(){}});
    return elements.get(id);
  };
  const order={id:101,article:'Учебный товар',skus:['1234567890123']};
  const state={$,events,elements,chosen:'WB-TEST',tab:'pick',stickerSequence:0,lastImages:[],orders:[order],order,
    done:new Map(),bySku:new Map(),myPlatform:'wb',groupOf:()=>({key:'shelf',title:'Учебный товар'}),
    pad14:s=>s.padStart(14,'0'),markKey:o=>'wb:'+o.id,
    document:{body:{classList:{add(){},remove(){}}}},
    toast:(message,kind)=>events.push({kind:'toast',message,error:kind==='err'}),
    closeCamera:()=>events.push({kind:'close'}),showPrint:o=>events.push({kind:'print',id:o.id}),
    showImages:(images,auto)=>{state.lastImages=images;events.push({kind:'images',count:images.length,auto});},
    setDone:async()=>true,...extra};
  return state;
}

test('Отказ сохранения сборки не сменяется успехом и печатью',async()=>{
  const s=ui({setDone:async()=>false});runInNewContext(source('accept'),s);
  await s.accept(s.order);assert.deepEqual(s.events,[]);
});

test('Завершившаяся запись старого экрана не печатает на новом экране',async()=>{
  let release;const s=ui({setDone:()=>new Promise(r=>{release=r;})});runInNewContext(source('accept'),s);
  const pending=s.accept(s.order);s.chosen='WB-NEXT';s.stickerSequence++;release(true);await pending;
  assert.deepEqual(s.events,[]);
});

test('Ошибка этикетки оставляет повтор для того же задания без повторной отметки сборки',async()=>{
  let calls=0;const saved=[];
  const s=ui({api:async(path,options)=>{
    if(path.startsWith('/wb/'))return ++calls===1?{stickers:[]}:{stickers:[{orderId:101,file:'synthetic',partA:'1',partB:'0101'}]};
    saved.push(JSON.parse(options.body));return {};
  }});
  runInNewContext(source('hidePrint')+'\n'+source('sticker'),s);
  assert.equal((await s.sticker(101)).length,0);
  assert.equal(s.$('#printBar').hidden,false);
  assert.equal(typeof s.$('#printOne').onclick,'function');
  await s.$('#printOne').onclick();
  assert.equal(calls,2);assert.deepEqual(saved.map(x=>x.orderId),[101]);
  assert.equal(s.events.filter(x=>x.kind==='images').length,1);
});

test('Успешные этикетки первой пачки сохраняются при отказе следующей',async()=>{
  let calls=0;const saved=[];
  const s=ui({api:async(path,options)=>{
    const body=JSON.parse(options.body);
    if(path.startsWith('/wb/')){if(++calls===2)throw Error('Учебный 503');return {stickers:body.orders.map(orderId=>({orderId,file:'synthetic',partA:'1',partB:String(orderId)}))};}
    saved.push(body.orderId);return {};
  }});
  runInNewContext(source('hidePrint')+'\n'+source('sticker'),s);
  const ids=Array.from({length:101},(_,i)=>i+1),got=await s.sticker(ids,false);
  assert.deepEqual([...got],ids.slice(0,100));assert.deepEqual(saved,ids.slice(0,100));
  await s.$('#printOne').onclick();assert.deepEqual(saved,ids);
});

function camera() {
  let tick,release,detected=0,stopped=0;
  const s=ui({stream:null,detectTimer:null,camGroup:null,lastCode:'',lastCodeAt:0,camSession:0,
    window:{BarcodeDetector:true},navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){stopped++;}}],getVideoTracks:()=>[{}]})}},
    BarcodeDetector:class {async detect(){detected++;return new Promise(r=>{release=r;});}},
    setInterval:fn=>{tick=fn;return 1;},clearInterval(){},camHead(){},
    onScan:async code=>s.events.push({kind:'scan',code})});
  runInNewContext(source('closeCamera')+'\n'+source('openCamera'),s);
  return {s,tick:()=>tick(),release:hit=>release(hit?[{rawValue:hit}]:[]),detected:()=>detected,stopped:()=>stopped};
}

test('Результат камеры после закрытия не применяется к новому заказу',async()=>{
  const c=camera();await c.s.openCamera();const pending=c.tick();c.s.closeCamera();c.release('1234567890123');await pending;
  assert.equal(c.s.events.filter(x=>x.kind==='scan').length,0);assert.equal(c.stopped(),1);
});

test('Таймер камеры не запускает параллельные распознавания одного кадра',async()=>{
  const c=camera();await c.s.openCamera();const first=c.tick();const second=c.tick();
  const count=c.detected();c.release('1234567890123');
  assert.equal(count,1);await first;await second;
  assert.equal(c.s.events.filter(x=>x.kind==='scan').length,1);
});

test('Позднее разрешение камеры после закрытия останавливает полученный поток',async()=>{
  const c=camera();let release;c.s.navigator.mediaDevices.getUserMedia=()=>new Promise(r=>{release=r;});
  const opening=c.s.openCamera();c.s.closeCamera();let stopped=0;
  release({getTracks:()=>[{stop(){stopped++;}}],getVideoTracks:()=>[{}]});await opening;
  assert.equal(c.s.$('#camDlg').open,false);assert.equal(stopped,1);
});

test('Отказ старой записи не откатывает отметку новой поставки',async()=>{
  let reject;const s=ui({who:'Сборщик',pending:new Set(),doneSequence:0,repaint(){},api:()=>new Promise((_,r)=>{reject=r;})});
  runInNewContext(source('setDone'),s);
  const saving=s.setDone(s.order,true);s.chosen='WB-NEXT';s.done=new Map([['wb:101',{who:'Другой сборщик',at:99}]]);s.pending=new Set(['wb:101']);
  reject(Error('Учебный 503'));assert.equal(await saving,false);
  assert.equal(s.done.get('wb:101')?.at,99);assert.equal(s.pending.has('wb:101'),true);
});

test('Камера не открывается после перехода во время получения полки',async()=>{
  const c=camera();let release,owned=false;c.s.mine=()=>owned;c.s.takeGroup=()=>new Promise(r=>{release=()=>{owned=true;r();};});
  const opening=c.s.openCamera({orders:[c.s.order]});c.s.tab='send';release();await opening;
  assert.equal(c.s.$('#camDlg').open,false);
});

test('Два разных быстрых скана сохраняются последовательно, первый не теряется',async()=>{
  const s=ui({clean:x=>x,hidePrint(){s.stickerSequence++;},armedAll:()=>false,isChz:()=>false,freeOrder:a=>a[0],
    claim:async()=>{await new Promise(r=>setTimeout(r,10));return true;},accept:async o=>s.events.push({kind:'accepted',id:o.id}),assemblyScanQueue:Promise.resolve()});
  const second={id:102,article:'Второй товар',skus:['2222222222222']};s.orders.push(second);
  s.bySku.set(s.pad14(s.order.skus[0]),[s.order]);s.bySku.set(s.pad14(second.skus[0]),[second]);
  runInNewContext(source('scanCode')+'\n'+source('onScan'),s);
  await Promise.all([s.onScan(s.order.skus[0]),s.onScan(second.skus[0])]);
  assert.deepEqual(s.events.filter(x=>x.kind==='accepted').map(x=>x.id),[101,102]);
});
