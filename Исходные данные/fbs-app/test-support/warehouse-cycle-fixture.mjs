// Полный локальный цикл: настоящие обработчики, отдельные БД, только синтетические сервисы.
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {batchFixture} from './ozon-batch-fixture.mjs';

export async function warehouseCycleFixture({directory,restored}={}) {
  const nativeFetch=globalThis.fetch;
  const f=await batchFixture({directory,restored});
  Object.assign(process.env,{WB_TOKEN_1:'synthetic-wb-1',WB_TOKEN_2:'synthetic-wb-2',WB_WRITE:'1'});
  f.manifest.accounts.push({id:'1',platform:'wb'},{id:'2',platform:'wb'});
  f.manifest.warehouseEnabled=true;
  writeFileSync(f.activation,JSON.stringify(f.manifest));
  const base='https://api.moysklad.ru/api/remap/1.2/entity/';
  const stores=['10000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000004'];
  const organizations=['10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000003'];
  const agents=['10000000-0000-4000-8000-000000000005','10000000-0000-4000-8000-000000000006'];
  const meta=(type,id)=>({meta:{href:base+type+'/'+id,type}});
  const goods=[
    {id:'shirt',name:'Рубашка учебная',meta:{type:'variant',href:base+'variant/shirt'},
      barcodes:[{ean13:'2048073564799'},{gtin:'04620458610871'}],trackingType:'LP_CLOTHES',
      buyPrice:{value:50000},salePrices:[{priceType:{name:'Цена продажи'},value:12000}]},
    {id:'bag',name:'Рюкзак учебный',meta:{type:'variant',href:base+'variant/bag'},
      barcodes:[{ean13:'1234567890123'}],trackingType:'NOT_TRACKED',buyPrice:{value:20000},salePrices:[]},
  ];
  const now=Date.now();
  const state=restored?.cycle ?? {events:[],unexpected:[],faults:[],supplies:[],customers:[],
    orders:[1,2].flatMap(account=>Array.from({length:6},(_,i)=>({id:910001+i+(account-1)*100,account:String(account),
      article:i<2?'РЮКЗАК':'РУБАШКА',skus:[i<2?'1234567890123':'2048073564799'],
      createdAt:new Date(now-30000+i).toISOString(),supplyId:'',supplierStatus:'new',wbStatus:'waiting'}))),
    initialStock:stores.flatMap((store,i)=>goods.map(g=>({store,assortmentId:g.id,slotId:`slot-${i}-a`,stock:20}))),
    marking:{},serial:0};
  const reply=(body,status=200)=>new Response(body===null?null:JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  const addCustomer=(number,oz=false,account='1')=>state.customers.push({id:'customer-'+number,name:String(number),applicable:true,
    ...meta('customerorder','customer-'+number),organization:meta('organization',organizations[oz||account==='2'?1:0]),agent:meta('counterparty',agents[oz?1:0])});
  if(!restored) {
    for(const o of state.orders) addCustomer(o.id,false,o.account);
    for(const [number,products] of [
      ['CYCLE-001',[{sku:10,quantity:1},{sku:20,quantity:1}]],
      ['CYCLE-002',[{sku:10,quantity:2}]],['CYCLE-003',[{sku:20,quantity:1}]],
    ]) {
      f.postings.set(number,{posting_number:number,order_id:'root-'+number,order_number:'number-'+number,parent_posting_number:'',
        in_process_at:new Date(now-86400000).toISOString(),shipment_date:new Date(now+3600000).toISOString(),
        status:'awaiting_packaging',products:products.map(p=>({...p,offer_id:'АРТ-'+p.sku,name:p.sku===10?'Рубашка учебная':'Рюкзак учебный',price:'120'})),
        cancellation:{cancel_reason:0},scanit:'ii00000010047'});
      addCustomer(number,true);
    }
    for(const [login,role] of [['picker','picker'],['picker2','picker'],['lead','lead']]) {
      const r=await f.request('/users',{create:true,login,name:login==='lead'?'Старший учебный':login==='picker'?'Сборщик первый':'Сборщик второй',password:'synthetic-password',role});
      if(r.status!==200) throw Error('Не создана учебная роль: '+JSON.stringify(r));
    }
  }
  const slots=store=>['a','b','c'].map((suffix,i)=>({id:`slot-${stores.indexOf(store)}-${suffix}`,name:['A-111','B-222','C-333'][i]}));
  const stock=store=>{
    const rows=structuredClone(state.initialStock.filter(x=>x.store===store));
    const apply=(id,slotId,delta)=>{
      let row=rows.find(x=>x.assortmentId===id&&x.slotId===slotId);
      if(!row) rows.push(row={store,assortmentId:id,slotId,stock:0});row.stock+=delta;
    };
    for(const d of f.documents.values()) if(d.applicable) for(const p of d.positions??[]) {
      const id=p.assortment.meta.href.split('/').at(-1),qty=Number(p.quantity);
      if(d.kind==='move') {
        if(d.sourceStore?.meta.href.endsWith('/'+store)) apply(id,p.sourceSlot?.meta.href.split('/').at(-1),-qty);
        if(d.targetStore?.meta.href.endsWith('/'+store)) apply(id,p.targetSlot?.meta.href.split('/').at(-1),qty);
      } else if(d.store?.meta.href.endsWith('/'+store)&&['demand','loss','enter'].includes(d.kind))
        apply(id,p.slot?.meta.href.split('/').at(-1),(d.kind==='enter'?1:-1)*qty);
    }
    return rows.filter(x=>x.stock!==0);
  };
  const expand=p=>({...p,assortment:{...p.assortment,...goods.find(g=>p.assortment.meta.href.endsWith('/'+g.id))},
    ...Object.fromEntries(['slot','sourceSlot','targetSlot'].filter(k=>p[k]).map(k=>[k,{...p[k],name:stores.flatMap(slots).find(s=>p[k].meta.href.endsWith('/'+s.id))?.name}]))});
  async function provider(u,method,body,options) {
    const path=u.pathname.replace('/api/remap/1.2','');
    if(u.hostname==='marketplace-api.wildberries.ru') {
      const account=String(new Headers(options.headers).get('Authorization')).endsWith('-2')?'2':'1';
      const orders=state.orders.filter(o=>o.account===account),supplies=state.supplies.filter(s=>s.account===account);
      if(path==='/api/v3/orders/new') return reply({orders:orders.filter(o=>!o.supplyId&&o.wbStatus==='waiting')});
      if(path==='/api/v3/orders') return reply({orders,next:0});
      if(path==='/api/v3/orders/status') return reply({orders:body.orders.map(id=>orders.find(o=>o.id===Number(id))).filter(Boolean).map(o=>({id:o.id,supplierStatus:o.supplierStatus,wbStatus:o.wbStatus}))});
      if(path==='/api/v3/supplies'&&method==='GET') return reply({supplies,next:0});
      if(path==='/api/v3/supplies'&&method==='POST') {
        const s={id:'WB-CYCLE-'+(++state.serial),name:body.name,account,createdAt:new Date().toISOString(),done:false};state.supplies.push(s);return reply({id:s.id},201);
      }
      const m=/^\/api\/(?:marketplace\/)?v3\/supplies\/([^/]+)\/(order-ids|orders|deliver|trbx|barcode|trbx\/stickers)$/.exec(path);
      if(m) {
        const s=supplies.find(x=>x.id===m[1]);if(!s)return reply({error:'Нет учебной поставки'},404);
        if(m[2]==='order-ids') return reply({orderIds:orders.filter(o=>o.supplyId===s.id&&!o.removed).map(o=>o.id)});
        if(m[2]==='orders'&&method==='PATCH') {for(const id of body.orders){const o=orders.find(o=>o.id===id);o.supplyId=s.id;o.supplierStatus='confirm';}return reply(null,204);}
        if(m[2]==='deliver') {s.done=true;s.closedAt=new Date().toISOString();for(const o of orders.filter(o=>o.supplyId===s.id))o.supplierStatus='complete';return reply(null,204);}
        if(m[2]==='trbx') {if(method==='POST')s.boxes=Array.from({length:body.amount},(_,i)=>({id:'box-'+i}));return reply({trbxes:s.boxes??[]});}
        if(m[2]==='barcode') return reply({barcode:'SYNTHETIC',file:pixel});
        if(m[2]==='trbx/stickers') return reply({stickers:(body.trbxIds??[]).map(id=>({trbxId:id,file:pixel}))});
      }
      if(path==='/api/v3/orders/stickers') return reply({stickers:body.orders.filter(id=>orders.find(o=>o.id===id&&o.supplyId&&!o.removed)).map(id=>({orderId:id,partA:'100',partB:String(id).slice(-4),barcode:'synthetic-'+id,file:pixel}))});
      const mark=/^\/api\/v3\/orders\/(\d+)\/meta\/sgtin$/.exec(path);
      if(mark&&method==='PUT') {state.marking[mark[1]]=body.sgtins;return reply(null,204);}
      if(path==='/api/marketplace/v3/orders/meta') return reply({orders:body.orders.map(id=>({id,meta:{sgtin:{value:state.marking[id]??[]}}}))});
    }
    if(u.hostname==='documents-s3.ozon.ru') return new Response(readFileSync(new URL('./ozon-labels/single-0047.pdf',import.meta.url)),{headers:{'content-type':'application/pdf'}});
    if(u.hostname==='api-seller.ozon.ru') {
      const p=f.postings.get(body?.posting_number);
      if(path==='/v3/posting/fbs/get') return reply({result:p??{}});
      if(path==='/v4/posting/fbs/unfulfilled/list') return reply({postings:[...f.postings.values()].filter(p=>p.status==='awaiting_packaging'),has_next:false,cursor:''});
      if(path==='/v3/posting/fbs/list') return reply({result:{postings:[...f.postings.values()],has_next:false}});
      if(path==='/v3/product/info/list') return reply({items:[{sku:10,barcodes:['2048073564799']},{sku:20,barcodes:['1234567890123']}]});
      if(path==='/v6/fbs/posting/product/exemplar/create-or-get') return reply({products:p.products.map(x=>({product_id:x.sku,is_mandatory_mark_needed:x.sku===10,
        exemplars:Array.from({length:x.quantity},(_,i)=>({exemplar_id:x.sku*100+i+1}))}))});
      if(path==='/v6/fbs/posting/product/exemplar/set') {p.exemplars=body.products;return reply({});}
      if(path==='/v5/fbs/posting/product/exemplar/status') return reply({status:'ship_available',products:p.exemplars??[]});
      if(path==='/v4/posting/fbs/ship') {p.status='awaiting_deliver';return reply({result:[p.posting_number]});}
      if(path==='/v3/posting/fbs/package-label/create') return reply({result:{tasks:[{task_id:9001,task_type:'big_label'}]}});
      if(path==='/v2/posting/fbs/package-label/get') return reply({result:{status:'completed',file_url:'https://documents-s3.ozon.ru/cycle-0047.pdf',unprinted_postings:[]}});
    }
    if(u.hostname==='api.moysklad.ru') {
      if(path==='/entity/assortment') {
        const filter=u.searchParams.get('filter')??'',codes=filter.split(';').filter(x=>x.startsWith('barcode=')).map(x=>x.slice(8));
        const name=/name~([^;]+)/.exec(filter)?.[1];
        return reply({rows:goods.filter(g=>(!codes.length||g.barcodes.some(b=>codes.includes(String(Object.values(b)[0]))))
          && (!name||g.name.toLowerCase().includes(name.toLowerCase())))});
      }
      const store=/^\/entity\/store\/([^/]+)\/slots$/.exec(path)?.[1];
      if(store)return reply({rows:slots(store)});
      if(path==='/report/stock/byslot/current') return reply(stock(u.searchParams.get('filter').slice('storeId='.length)));
      if(path.startsWith('/entity/customentity/')) return reply({rows:[meta('customentity','synthetic-employee')]});
      if(path==='/context/employee') return reply({id:'synthetic-employee'});
      if(path==='/entity/customerorder') {
        if(method==='POST') return reply(body.map(x=>{const c=state.customers.find(c=>x.meta.href.endsWith('/'+c.id));Object.assign(c,x);return c;}));
        const filter=u.searchParams.get('filter');
        const rows=state.customers.filter(c=>!filter||filter.includes('name='+c.name));return reply({rows,meta:{size:rows.length}});
      }
      if(path.startsWith('/entity/customerorder/'))return reply(state.customers.find(c=>path.endsWith('/'+c.id))??{});
      const m=/^\/entity\/(demand|retireorder|loss|enter|move)(?:\/([^/]+)(?:\/(positions)(?:\/([^/]+))?)?)?$/.exec(path);
      if(m) {
        const [,kind,id,positions,positionId]=m;
        if(!id&&method==='GET') {
          const filter=u.searchParams.get('filter')??'';
          const rows=[...f.documents.values()].filter(d=>d.kind===kind&&(!filter||filter.split(';').every(condition=>{
            const [k,...v]=condition.split('=');return !['externalCode','name','id'].includes(k)||String(d[k])===v.join('=');
          })));return reply({rows,meta:{size:rows.length}});
        }
        if(!id&&method==='POST') {
          const d={...structuredClone(body),id:'cycle-doc-'+(++state.serial),kind};
          d.positions=(d.positions??[]).map((p,i)=>({...p,id:'position-'+i}));f.documents.set(d.id,d);return reply(d);
        }
        const d=f.documents.get(id);if(!d)return reply({error:'Нет учебного документа'},404);
        if(positions) {
          if(method==='POST') {const added=body.map((p,i)=>({...p,id:'position-'+(d.positions.length+i)}));d.positions.push(...added);return reply(added);}
          if(method==='DELETE') {d.positions=d.positions.filter(p=>p.id!==positionId);return reply(null,204);}
          if(method==='PUT') {const p=d.positions.find(p=>p.id===positionId);Object.assign(p,body);return reply(p);}
          const offset=Number(u.searchParams.get('offset')??0);return reply({rows:d.positions.slice(offset,offset+1000).map(expand)});
        }
        return reply(d);
      }
    }
    const message=`Непредусмотренный учебный запрос: ${method} ${u.hostname}${path}`;
    state.unexpected.push(message);throw Error(message);
  }
  const pixel='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==';
  globalThis.fetch=async(url,options={})=>{
    const u=new URL(url);if(['127.0.0.1','localhost','[::1]'].includes(u.hostname))return nativeFetch(url,options);
    const method=options.method??'GET',body=options.body?JSON.parse(options.body):null;
    const event={method,path:u.pathname,host:u.hostname,body,at:Date.now()};state.events.push(event);
    const fault=state.faults.find(x=>x.path===u.pathname&&(!x.method||x.method===method)&&x.remaining!==0);
    if(fault?.remaining>0)fault.remaining--;
    if(fault?.delay)await new Promise(r=>setTimeout(r,fault.delay));
    try {
      if(fault?.mode==='before')throw Error('Учебный обрыв до обработки');
      if(fault?.mode==='status'){event.status=fault.status;return reply({error:'Учебный отказ'},fault.status);}
      if(fault?.mode==='empty'){event.status=200;return reply(fault.body??{});}
      if(fault?.mode==='invalid'){event.status=200;return new Response('{');}
      const response=await provider(u,method,body,options);event.status=response.status;
      if(fault?.mode==='after')throw Error('Учебный обрыв после обработки');
      return response;
    } catch(e){event.error=e.message;throw e;}
  };
  const save=()=>({...f.save(),cycle:state});
  return {...f,state,goods,stores,nativeFetch,stock,save,persist:()=>writeFileSync(join(f.dir,'provider.json'),JSON.stringify(save())),
    async login(login='picker',account='1'){
      const r=await f.request('/login',{login,password:'synthetic-password'});
      if(r.status!==204)throw Error('Ошибка учебного входа: '+r.status);return r.headers['set-cookie'].split(';')[0]+'; fbs_acc='+account;
    }};
}
