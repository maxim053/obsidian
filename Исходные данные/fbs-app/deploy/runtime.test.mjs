import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PATHS,ACTIONS,validateActivation,validateBaseline,buildEnvironment} from './runtime.mjs';

const activation=()=>({version:2,project:'fbs-app',enabled:true,oldExecutorsExcluded:true,
  workersEnabled:true,activationId:'isolated-deploy',notBefore:new Date(Date.now()-60_000).toISOString(),
  ozonNewnessBasis:'in_process_at',knownOldOzonFile:PATHS.baseline,actions:[...ACTIONS],
  accounts:[{platform:'wb',id:'1'},{platform:'wb',id:'2'},{platform:'oz',id:'oz'}]});

test('Запуск: выключенный, неполный и подменённый допуск отклоняются',()=>{
  for(const patch of [{enabled:false},{oldExecutorsExcluded:false},{workersEnabled:undefined},
    {actions:['unknown']},{accounts:[{platform:'wb',id:'1'}]},{knownOldOzonFile:'/tmp/foreign'},
    {notBefore:new Date(Date.now()+60_000).toISOString()}]) {
    assert.throws(()=>validateActivation({...activation(),...patch}),/FBS_LAUNCH_CLOSED/);
  }
  assert.equal(validateActivation(activation()).activationId,'isolated-deploy');
});

test('Запуск: прежние заказы защищены снимком, pending-any-age включается явно',()=>{
  const a=activation();
  assert.throws(()=>validateBaseline(null,a),/FBS_LAUNCH_CLOSED/);
  const b={version:1,completeAtActivation:true,notBefore:a.notBefore,observedAt:new Date().toISOString(),
    orderIds:[],orderNumbers:[],postings:[]};
  assert.equal(validateBaseline(b,a),b);
  assert.throws(()=>validateBaseline({...b,postings:['x','x']},a),/FBS_LAUNCH_CLOSED/);
  assert.equal(validateBaseline(null,{...a,orderAdmission:'pending-any-age'}),null);
});

test('Запуск: окружение строится только из разрешённых полей и защищённого допуска',()=>{
  const a=activation(),base={SESSION_SECRET:'synthetic',TRUST_PROXY:'1',HOST:'foreign',MS_WRITE:'0'};
  const integrations=Object.fromEntries(['WB_TOKEN_1','WB_TOKEN_2','OZON_CLIENT_ID','OZON_API_KEY','MS_TOKEN'].map(k=>[k,'synthetic']));
  const env=buildEnvironment(base,integrations,a);
  assert.equal(env.HOST,'0.0.0.0');assert.equal(env.DATA_DIR,'/data');assert.equal(env.MS_WRITE,'1');
  assert.equal(env.MS_TOKEN_2,undefined);
  assert.equal(buildEnvironment(base,{...integrations,MS_TOKEN_2:'rz-tok'},a).MS_TOKEN_2,'rz-tok');
  assert.throws(()=>buildEnvironment(base,{...integrations,MS_TOKEN_2:''},a),/FBS_LAUNCH_CLOSED/);
  assert.equal(env.RECEIVING_SHEET_WEBHOOK_URL,undefined);
  const withSheet=buildEnvironment(base,{...integrations,RECEIVING_SHEET_WEBHOOK_URL:'https://script.google.com/macros/s/x/exec',RECEIVING_SHEET_WEBHOOK_TOKEN:'sec'},a);
  assert.equal(withSheet.RECEIVING_SHEET_WEBHOOK_URL,'https://script.google.com/macros/s/x/exec');
  assert.equal(withSheet.RECEIVING_SHEET_WEBHOOK_TOKEN,'sec');
  assert.throws(()=>buildEnvironment(base,{...integrations,RECEIVING_SHEET_WEBHOOK_TOKEN:''},a),/FBS_LAUNCH_CLOSED/);
  assert.equal(env.RETURNS_DRIVE_WEBHOOK_URL,undefined);
  const withRet=buildEnvironment(base,{...integrations,RETURNS_DRIVE_WEBHOOK_URL:'https://script.google.com/macros/s/r/exec',RETURNS_DRIVE_WEBHOOK_TOKEN:'rsec',RETURNS_KEEP_LOCAL_DAYS:'14'},a);
  assert.equal(withRet.RETURNS_DRIVE_WEBHOOK_URL,'https://script.google.com/macros/s/r/exec');
  assert.equal(withRet.RETURNS_DRIVE_WEBHOOK_TOKEN,'rsec');
  assert.equal(withRet.RETURNS_KEEP_LOCAL_DAYS,'14');
  assert.throws(()=>buildEnvironment(base,{...integrations,RETURNS_DRIVE_WEBHOOK_TOKEN:''},a),/FBS_LAUNCH_CLOSED/);
  assert.equal(env.FBS_WORKERS_ENABLED,'1');
  assert.equal(buildEnvironment(base,integrations,{...a,workersEnabled:false}).FBS_WORKERS_ENABLED,'0');
  assert.throws(()=>buildEnvironment(base,{...integrations,MS_TOKEN:''},a),/FBS_LAUNCH_CLOSED/);
  assert.throws(()=>buildEnvironment({...base,SESSION_SECRET:undefined},integrations,a),/FBS_LAUNCH_CLOSED/);
});

test('Выкладка: образ задаётся явно, данные и секреты остаются вне образа и Git',()=>{
  const c=JSON.parse(readFileSync(new URL('./production.compose.json',import.meta.url),'utf8'));
  const service=c.services.fbs;
  assert.match(service.image,/^\$\{FBS_IMAGE:\?/);assert.equal(service.container_name,'closed-fbs');
  assert.equal(service.read_only,true);assert.equal(service.environment.FBS_WORKERS_ENABLED,'0');
  assert.deepEqual(service.cap_drop,['ALL']);assert.equal(service.ports,undefined);
  assert.ok(service.volumes.includes('fbs-data:/data'));
  assert.ok(service.volumes.includes('/srv/projects/fbs-app/data/admission-state:/admission-state'));
  assert.ok(service.volumes.filter(v=>v.includes('/run/secrets/')).every(v=>v.endsWith(':ro')));
  assert.ok(!service.volumes.some(v=>v.includes('/srv/platform/runtime/')));
  assert.equal(c.networks['fbs-egress'].external,true);
  assert.match(service.healthcheck.test.at(-1),/\/health\/ready/);
  const recipe=readFileSync(new URL('./production.Dockerfile',import.meta.url),'utf8');
  assert.match(recipe,/receiving\.mjs/);
  assert.match(recipe,/returns\.mjs/);
  const ignore=readFileSync(new URL('../.dockerignore',import.meta.url),'utf8');
  assert.match(ignore,/^!receiving\.mjs$/m);
  assert.match(ignore,/^!returns\.mjs$/m);
  assert.match(recipe,/ms-request-queue\.mjs/);assert.match(recipe,/ozon-label-worker\.mjs/);
  assert.match(recipe,/COPY .*deploy\/runtime\.mjs \/closed\/fbs-runtime\.mjs/);
  assert.match(recipe,/chmod -R a\+rX \/app\/static/);
  assert.doesNotMatch(recipe,/COPY \. |COPY .*fbs-secrets|curl|npm install/);
});
