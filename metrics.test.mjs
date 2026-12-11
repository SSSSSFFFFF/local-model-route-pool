import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createMetrics} from './metrics.mjs';
import {createApp} from './server.mjs';

const event=value=>`data: ${JSON.stringify(value)}\r\n\r\n`;
const encode=value=>new TextEncoder().encode(value);
async function fixture(run) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'pool-metrics-'));const stores=[];
  const make=async options=>{const store=await createMetrics({dataDir,...options});stores.push(store);return store;};
  try{await run({dataDir,make});}finally{for(const store of stores)await store.flushMetrics();await rm(dataDir,{recursive:true,force:true});}
}
function source(parts,clock) {
  let index=0;
  return new ReadableStream({pull(controller){if(index===parts.length){clock.time+=100;controller.close();return;}const [time,text]=parts[index++];clock.time=time;controller.enqueue(encode(text));}},{highWaterMark:0});
}

test('Responses SSE: split UTF-8 and usage, first actual reasoning delta, exact byte forwarding and TPS',()=>fixture(async({make})=>{
  const clock={time:Date.UTC(2026,11,9)};const base=clock.time;const metrics=await make({now:()=>clock.time});
  const sample=metrics.begin({siteId:'a',model:'m',protocol:'responses',stream:true});
  const content=event({type:'response.reasoning_text.delta',delta:'你好'});
  const usage=event({type:'response.completed',response:{usage:{input_tokens:40,output_tokens:20,input_tokens_details:{cached_tokens:12}}}});
  const bytes=encode(content);const cuts=[bytes.slice(0,bytes.length-9),bytes.slice(bytes.length-9)];
  let index=0;const parts=[encode(event({type:'response.created'})),...cuts,encode(usage.slice(0,39)),encode(usage.slice(39))];
  const body=new ReadableStream({pull(controller){clock.time=base+[10,100,200,300,1100,1200][index];if(index===parts.length)controller.close();else controller.enqueue(parts[index++]);}},{highWaterMark:0});
  const response=sample.wrap(new Response(body));
  assert.equal(metrics.snapshot().summary.active,1);assert.equal(index,0,'observer must not read in background');
  const actual=await response.text();assert.equal(actual,event({type:'response.created'})+content+usage);
  const row=metrics.snapshot().summary;
  assert.equal(row.calls,1);assert.equal(row.successes,1);assert.equal(row.errors,0);assert.equal(row.active,0);
  assert.equal(row.inputTokens,40);assert.equal(row.outputTokens,20);assert.equal(row.cachedTokens,12);assert.equal(row.usageSamples,1);
  assert.equal(row.avgFirstOutputMs,200);assert.equal(row.avgLatencyMs,1200);assert.equal(row.tps,20);assert.equal(row.tpsSamples,1);
}));

test('Chat SSE: role/tool name do not start output; argument delta does; repeated usage is not added twice',()=>fixture(async({make})=>{
  const clock={time:Date.UTC(2026,11,9)},base=clock.time;const metrics=await make({now:()=>clock.time});
  const usage={prompt_tokens:25,completion_tokens:6,prompt_tokens_details:{cached_tokens:5}};
  const text=[event({choices:[{delta:{role:'assistant',tool_calls:[{function:{name:'read'}}]}}]}),event({choices:[{delta:{tool_calls:[{function:{arguments:'{}'}}]}}]}),event({choices:[],usage})+event({choices:[],usage})+'data: [DONE]\n\n'];
  await metrics.begin({siteId:'a',model:'m',protocol:'chat',stream:true}).wrap(new Response(source(text.map((s,i)=>[base+[10,100,600][i],s]),clock))).text();
  const row=metrics.snapshot().summary;assert.equal(row.avgFirstOutputMs,100);assert.equal(row.tps,10);assert.equal(row.outputTokens,6);assert.equal(row.cachedTokens,5);assert.equal(row.usageSamples,1);
}));

test('missing usage and nonstream responses never estimate generation TPS',()=>fixture(async({make})=>{
  const clock={time:Date.UTC(2026,11,9)},base=clock.time;const metrics=await make({now:()=>clock.time});
  await metrics.begin({siteId:'a',model:'m',stream:true}).wrap(new Response(source([[base+10,event({type:'response.output_text.delta',delta:'words'})],[base+100,event({type:'response.completed'})]],clock))).text();
  await metrics.begin({siteId:'a',model:'m',kind:'test'}).wrap(new Response(JSON.stringify({output:[],usage:{input_tokens:3,output_tokens:4}}))).json();
  const row=metrics.snapshot().summary;assert.equal(row.calls,2);assert.equal(row.successes,2);assert.equal(row.outputTokens,4);assert.equal(row.usageSamples,1);assert.equal(row.tps,null);assert.equal(row.tpsSamples,0);
}));

test('stream EOF without completion, socket failure, HTTP failure, semantic validation hook are errors',()=>fixture(async({make})=>{
  const metrics=await make();
  await metrics.begin({siteId:'a',model:'m',stream:true}).wrap(new Response(event({type:'response.output_text.delta',delta:'hello'}))).text();
  let read=0;const broken=new ReadableStream({pull(controller){if(read++)controller.error(new Error('socket closed'));else controller.enqueue(encode('data: '));}},{highWaterMark:0});
  await assert.rejects(metrics.begin({siteId:'a',model:'m',stream:true}).wrap(new Response(broken)).text(),/socket closed/);
  await metrics.begin({siteId:'a',model:'m'}).wrap(new Response('busy',{status:503})).body.cancel();
  const response=metrics.begin({siteId:'a',model:'m',stream:true}).wrap(new Response(event({type:'response.completed'})));await response.text();metrics.error(response);
  const row=metrics.snapshot().summary;assert.equal(row.calls,4);assert.equal(row.errors,4);assert.equal(row.successes,0);assert.equal(row.errorRate,1);
}));

test('client cancellation has its own count, excludes errors and error-rate denominator',()=>fixture(async({make})=>{
  const metrics=await make();const controller=new AbortController();let cancelled=false;
  const body=new ReadableStream({cancel(){cancelled=true;}},{highWaterMark:0});
  const response=metrics.begin({siteId:'a',model:'m',stream:true,clientSignal:controller.signal}).wrap(new Response(body));
  controller.abort();await response.body.cancel();metrics.error(response);assert.equal(cancelled,true);
  const row=metrics.snapshot().summary;assert.equal(row.calls,1);assert.equal(row.cancelled,1);assert.equal(row.errors,0);assert.equal(row.errorRate,0);assert.equal(row.active,0);
}));

test('flush persists aggregates, reloads start time, prunes 30 days and contains no prompt/output',()=>fixture(async({dataDir,make})=>{
  const clock={time:Date.UTC(2026,10,1)},metrics=await make({now:()=>clock.time});
  await metrics.begin({siteId:'old',model:'m'}).wrap(new Response('{"output":[]}')).text();
  clock.time=Date.UTC(2026,11,9);
  await metrics.begin({siteId:'a',model:'m',kind:'summary'}).wrap(new Response(JSON.stringify({output:[{text:'PRIVATE OUTPUT'}],usage:{input_tokens:8,output_tokens:2}}))).text();
  await Promise.all([metrics.flushMetrics(),metrics.flushMetrics()]);
  const raw=await readFile(path.join(dataDir,'metrics.json'),'utf8');assert.doesNotMatch(raw,/PRIVATE OUTPUT/);assert.doesNotMatch(raw,/"old"/);
  const reload=await make({now:()=>clock.time});const snapshot=reload.snapshot(30);
  assert.equal(snapshot.startedAt,metrics.snapshot().startedAt);assert.equal(snapshot.summary.calls,1);assert.equal(snapshot.rows[0].kind,'summary');assert.equal(snapshot.daily[0].day,'2026-12-09');assert.equal(snapshot.timeZone,'UTC');
  clock.time+=86400000;assert.equal(reload.snapshot(1).summary.calls,0);assert.equal(reload.snapshot(7).summary.calls,1);
}));

test('persistence failure is surfaced and does not reject consumption or flush',()=>fixture(async({dataDir})=>{
  const file=path.join(dataDir,'not-directory');await writeFile(file,'x');const metrics=await createMetrics({dataDir:file});
  const response=metrics.begin({siteId:'a',model:'m'}).wrap(new Response('{"output":[]}'));assert.deepEqual(await response.json(),{output:[]});await metrics.flushMetrics();assert.equal(metrics.snapshot().summary.successes,1);assert.match(metrics.snapshot().persistenceError,/无法保存|无法读取/);
}));

async function close(server){await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}
async function integration(run) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'pool-metrics-api-'));const servers=[];let app;
  try {
    const mock=async handler=>{const server=http.createServer(handler);servers.push(server);await new Promise(r=>server.listen(0,'127.0.0.1',r));return `http://127.0.0.1:${server.address().port}/v1`;};
    const gateway=async config=>{app=await createApp({dataDir,config,adminToken:'test',adaptiveRandom:()=>0,authResolver:async()=>({headers:{}})});servers.push(app.server);await app.listen(0);const base=`http://127.0.0.1:${app.server.address().port}`;return {...app,base,request:body=>fetch(base+'/v1/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'pool',input:'Hello',...body})}),metrics:async days=>(await fetch(base+'/api/metrics?days='+days,{headers:{authorization:'Bearer test','x-route-pool-ui':'1'}})).json()};};
    await run({mock,gateway});
  }finally{for(const server of servers.reverse())await close(server);await app?.flushMetrics();await rm(dataDir,{recursive:true,force:true});}
}
const site=(id,baseURL,extra={})=>({id,name:id,baseURL,protocol:'responses',models:['m'],...extra});
const group=candidates=>({id:'g',name:'g',alias:'pool',candidates:candidates.map(siteId=>({siteId,model:'m'}))});
const json=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};

test('API counts real relay/test fetches, skips cooling candidates, enforces auth and days',()=>integration(async({mock,gateway})=>{
  let calls=0;const first=await mock((req,res)=>{calls++;json(res,503,{error:{message:'busy'}});});
  const second=await mock((req,res)=>{calls++;json(res,200,{output:[],usage:{input_tokens:9,output_tokens:3,input_tokens_details:{cached_tokens:2}}});});
  const app=await gateway({sites:[site('a',first,{cooldownMs:60000}),site('b',second)],groups:[group(['a','b'])]});
  await (await app.request()).json();await (await app.request()).json();await app.testSite(app.state().config.sites[1],'m');await app.flushMetrics();
  const metrics=await app.metrics(1);assert.equal(calls,4);assert.equal(metrics.summary.calls,4);assert.equal(metrics.summary.errors,1);assert.equal(metrics.summary.successes,3);assert.equal(metrics.summary.errorRate,0.25);assert.equal(metrics.summary.outputTokens,9);assert.equal(metrics.rows.find(r=>r.kind==='test').calls,1);
  assert.equal((await fetch(app.base+'/api/metrics')).status,401);
  assert.equal((await fetch(app.base+'/api/metrics?days=2',{headers:{authorization:'Bearer test','x-route-pool-ui':'1'}})).status,400);
}));

test('API counts summary and retry as separate upstream calls',()=>integration(async({mock,gateway})=>{
  const input=Array.from({length:24},(_,i)=>({role:i%2?'assistant':'user',content:[{type:i%2?'output_text':'input_text',text:('history-'+i+' ').repeat(30)}]}));
  const upstream=await mock(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);
    if(body.instructions?.startsWith('Summarize'))return json(res,200,{status:'completed',output:[{type:'message',content:[{type:'output_text',text:'Checkpoint.'}]}],usage:{input_tokens:100,output_tokens:8}});
    if(body.prompt_cache_key==='session')return json(res,400,{code:'session_turn_limit_exceeded',type:'invalid_request_error'});
    json(res,200,{output:[],usage:{input_tokens:10,output_tokens:2}});
  });
  const app=await gateway({sites:[site('a',upstream,{autoContinue:true,retryStatuses:[400]})],groups:[group(['a'])]});
  const response=await app.request({input,prompt_cache_key:'session'});assert.equal(response.status,200);await response.json();
  const result=await app.metrics(1);assert.equal(result.summary.calls,3);assert.equal(result.summary.errors,1);assert.equal(result.rows.find(r=>r.kind==='summary').calls,1);assert.equal(result.rows.find(r=>r.kind==='relay').calls,2);assert.equal(result.summary.outputTokens,10);
}));

test('zero generation duration has null TPS even with real usage',()=>fixture(async({make})=>{
  const metrics=await make({now:()=>Date.UTC(2026,11,9)});
  await metrics.begin({siteId:'a',model:'m',stream:true}).wrap(new Response(event({type:'response.output_text.delta',delta:'x'})+event({type:'response.completed',response:{usage:{output_tokens:7}}}))).text();
  const row=metrics.snapshot().summary;assert.equal(row.outputTokens,7);assert.equal(row.tps,null);assert.equal(row.tpsSamples,0);assert.equal(row.avgFirstOutputMs,0);
}));

test('gateway tool validation failure is an error, never a successful metrics sample',()=>integration(async({mock,gateway})=>{
  const upstream=await mock((req,res)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(event({type:'response.completed',response:{output:[{type:'function_call',id:'f',call_id:'c',name:'read',arguments:'invalid'}],usage:{input_tokens:2,output_tokens:1}}}));});
  const app=await gateway({sites:[site('a',upstream)],groups:[group(['a'])]});
  const response=await app.request({stream:true});assert.equal(response.status,502);await response.text();
  const result=await app.metrics(1);assert.equal(result.summary.calls,1);assert.equal(result.summary.errors,1);assert.equal(result.summary.successes,0);
}));

test('invalid summary JSON is an error and prevents a phantom relay retry',()=>integration(async({mock,gateway})=>{
  const input=Array.from({length:24},(_,i)=>({role:i%2?'assistant':'user',content:[{type:i%2?'output_text':'input_text',text:('history-'+i+' ').repeat(30)}]}));
  const upstream=await mock(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);
    if(body.instructions?.startsWith('Summarize')){res.writeHead(200,{'content-type':'application/json'});return res.end('{invalid');}
    json(res,400,{code:'session_turn_limit_exceeded',type:'invalid_request_error'});
  });
  const app=await gateway({sites:[site('a',upstream,{autoContinue:true,retryStatuses:[400]})],groups:[group(['a'])]});
  const response=await app.request({input,prompt_cache_key:'session'});assert.equal(response.status,502);await response.text();
  const result=await app.metrics(1);assert.equal(result.summary.calls,2);assert.equal(result.summary.errors,2);assert.equal(result.summary.successes,0);assert.equal(result.rows.find(row=>row.kind==='summary').errors,1);
}));