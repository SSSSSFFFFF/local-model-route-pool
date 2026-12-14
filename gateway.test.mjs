import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createApp, validateConfig} from './server.mjs';

const site = (id, baseURL, extra = {}) => ({id, name:id, baseURL, protocol:'responses', models:['upstream-model'], ...extra});
const group = (candidates, extra = {}) => ({id:'group', name:'测试组', alias:'pool', candidates:candidates.map(siteId => ({siteId, model:'upstream-model'})), ...extra});
const success = {id:'resp_local', object:'response', output:[{type:'message', content:[{type:'output_text', text:'OK'}]}]};
const reply = (res, status, value) => {res.writeHead(status, {'content-type':'application/json'}); res.end(JSON.stringify(value));};
async function readJson(req) {let body=''; for await (const chunk of req) body+=chunk; return JSON.parse(body);}
async function close(server) {if(!server.listening) return; await new Promise((resolve,reject) => {server.close(error => error ? reject(error) : resolve()); server.closeAllConnections();});}
async function fixture(run) {
  const servers=[];
  const dataDir=await mkdtemp(path.join(tmpdir(), 'route-pool-test-'));
  const mock=async handler => {
    const server=http.createServer((req,res) => Promise.resolve(handler(req,res)).catch(error => {res.destroy(error);}));
    servers.push(server);
    await new Promise((resolve,reject) => {server.once('error',reject); server.listen(0,'127.0.0.1',resolve);});
    return `http://127.0.0.1:${server.address().port}/v1`;
  };
  const gateway=async config => {
    const app=await createApp({dataDir, config, adminToken:'local-test-admin', adaptiveRandom:()=>0, authResolver:async () => ({headers:{Authorization:'Bearer fake-local-key'}})});
    servers.push(app.server);
    await app.listen(0);
    const base=`http://127.0.0.1:${app.server.address().port}`;
    return {...app, base, adminHeaders:{Authorization:'Bearer local-test-admin', 'x-route-pool-ui':'1'}, request:(body) => fetch(`${base}/v1/responses`, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({model:'pool', input:'Hello', ...body})})};
  };
  try {await run({mock,gateway});}
  finally {await Promise.all(servers.reverse().map(close)); await rm(dataDir,{recursive:true,force:true});}
}

test('SSE: created之后报错或正常断流但未完成时自动换站', async () => fixture(async({mock,gateway})=>{
  for(const ending of ['data: {"type":"response.failed","response":{"error":{"code":"upstream_unavailable"}}}\n\n','']) {
    let backupCalls=0;
    const first=await mock((req,res)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"type":"response.created"}\n\n');setTimeout(()=>res.end(ending),5);});
    const second=await mock((req,res)=>{backupCalls++;res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: {"type":"response.completed"}\n\n');});
    const app=await gateway({sites:[site('a',first),site('b',second)],groups:[group(['a','b'])]});
    const response=await app.request({stream:true});
    assert.equal(response.status,200);assert.match(await response.text(),/response.completed/);
    assert.equal(backupCalls,1);
    for(let i=0;i<50&&!app.state().runtime.logs.length;i++)await new Promise(r=>setTimeout(r,2));
    assert.deepEqual(app.state().runtime.logs[0].attempts.map(a=>a.status),[502,502,200]);
  }
}));

for(const scenario of ['repeat-http','repeat-stream','retry-without-key','summary-denied','relay-denied']){
 test(`接续: ${scenario} 不重复生成检查点或泄露上游正文`,async()=>fixture(async({mock,gateway})=>{
  let summaries=0;const seen=[];
  const denied={error:{code:'client_not_allowed',message:'private detail'}};
  const limit={error:{code:'context_length_exceeded'}};
  const upstream=await mock(async(req,res)=>{
   const body=await readJson(req);
   if(body.instructions?.startsWith('Summarize')){
    summaries++;
    return scenario==='summary-denied'?reply(res,403,denied):reply(res,200,{...success,status:'completed'});
   }
   seen.push(body);
   if(scenario==='relay-denied')return reply(res,403,denied);
   if(scenario==='repeat-http')return reply(res,400,limit);
   if(scenario==='retry-without-key' && seen.length===2)return reply(res,503,{});
   res.writeHead(200,{'content-type':'text/event-stream'});
   const event=seen.length===1 || scenario==='repeat-stream'?{type:'response.failed',response:limit}:{type:'response.completed'};
   res.end('data: '+JSON.stringify(event)+'\n\n');
  });
  const app=await gateway({sites:[site('one',upstream,{autoContinue:true,retryStatuses:[400,403,503]})],groups:[group(['one'],{retryMinutes:0})]},async()=>{
   summaries++;return scenario==='summary-denied'?{error:'client_not_allowed',status:403}:{text:'OK'};
  });
  const input=Array.from({length:24},(_,i)=>({role:'user',content:`history ${i}`}));
  const response=await app.request({stream:true,input});const text=await response.text();
  assert.equal(summaries,scenario==='relay-denied'?0:1);
  if(scenario.endsWith('denied')){
   assert.equal(response.status,403);assert.match(text,/client_not_allowed/);assert.doesNotMatch(text,/private detail/);
   assert.equal(seen.length,1);
  }else if(scenario==='retry-without-key'){
   assert.equal(response.status,200);assert.equal(seen.length,3);assert.deepEqual(seen[2],seen[1]);assert.equal(seen[2].input.length,9);
  }else{
   assert.equal(response.status,400);assert.equal(seen.length,2);assert.match(text,/context_length_exceeded/);
  }
 }));
}

for(const scenario of ['usage','limit-stream','limit-http','denied','long-input']){
 test(`接续: ${scenario} 只在需要时摘要，拒绝码脱敏`,async()=>fixture(async({mock,gateway})=>{
  const seen=[];let summaries=0;
  const upstream=await mock(async(req,res)=>{
   const body=await readJson(req);
   if(body.instructions?.startsWith('Summarize')){summaries++;return reply(res,200,{...success,status:'completed'});}
   seen.push({body,headers:req.headers});
   if(scenario==='limit-http' && seen.length===1)return reply(res,400,{error:{code:'context_length_exceeded'}});
   res.writeHead(200,{'content-type':'text/event-stream'});
   const error={code:scenario==='denied'?'client_not_allowed':'context_length_exceeded',message:'private upstream message'};
   const event=seen.length===1 && ['limit-stream','denied'].includes(scenario)
    ?{type:'response.failed',response:{error}}
    :{type:'response.completed',response:{usage:{input_tokens:scenario==='usage'&&seen.length===1?100000:300}}};
   res.end('data: '+JSON.stringify(event)+'\n\n');
  });
  const app=await gateway({sites:[site('one',upstream,{autoContinue:true})],groups:[group(['one'],{retryMinutes:0})]},async()=>{summaries++;return {text:'OK'};});
  const input=Array.from({length:24},(_,i)=>({role:i%2?'assistant':'user',content:`history ${i}`}));
  if(scenario==='long-input')input[1].content=' sample'.repeat(101000);
  const send=()=>app.request({stream:true,input,prompt_cache_key:'old'});
  const first=await send();await first.text();
  if(scenario==='denied'){
   assert.equal(first.status,403);assert.equal(seen.length,1);assert.equal(summaries,0);
   const log=JSON.stringify(app.state().runtime.logs);assert.match(log,/client_not_allowed/);assert.doesNotMatch(log,/private upstream message/);return;
  }
  assert.equal(first.status,200);
  input.push({role:'user',content:'continue'});
  const follow=await send();assert.equal(follow.status,200);await follow.text();
  assert.equal(summaries,1);assert.equal(seen.length,scenario.startsWith('limit')?3:2);
  assert.notEqual(seen.at(-1).body.prompt_cache_key,'old');assert.equal(seen.at(-1).body.input.at(-1).content,'continue');
  assert.ok(seen.at(-1).body.input.length<=10);
  if(scenario==='long-input')assert.match(app.state().runtime.logs.at(-1).attempts[0].reason,/10 万 tokens/);
 }));
}

test('接续: 触顶后摘要重试且后续历史使用检查点，失败则换站', async () => fixture(async ({mock,gateway}) => {
  for(const failSummary of [false,true]) {
    const seen=[];let backupCalls=0;
    const input=Array.from({length:24},(_,i)=>({type:'message',id:'msg_'+i,role:i%2?'assistant':'user',content:[{type:i%2?'output_text':'input_text',text:('history-'+i+' ').repeat(30)}]}));
    input.push({type:'function_call',id:'fc_old',call_id:'call_old',name:'read',arguments:'{}'}, {type:'function_call_output',call_id:'call_old',output:'retained result'});
    const original=JSON.stringify(input);
    const first=await mock(async(req,res)=>{
      const body=await readJson(req);seen.push({body,headers:req.headers});
      if(body.instructions?.startsWith('Summarize')) return reply(res,failSummary?503:200,failSummary?{error:{message:'busy'}}:{status:'completed',output:[{type:'message',content:[{type:'output_text',text:'Checkpoint: continue the work.'}]}]});
      if(body.prompt_cache_key==='client-session')return reply(res,400,{code:'session_turn_limit_exceeded',type:'invalid_request_error'});
      if(body.stream){res.writeHead(200,{'content-type':'text/event-stream'});return res.end('data: {"type":"response.completed"}\n\n');}
      reply(res,200,success);
    });
    const second=await mock((req,res)=>{backupCalls++;reply(res,200,success);});
    const app=await gateway({sites:[site('a',first,{autoContinue:true,retryStatuses:[400,503]}),site('b',second)],groups:[group(['a','b'])]});
    const response=await app.request({stream:!failSummary,input,prompt_cache_key:'client-session',tools:[{type:'function',name:'read',parameters:{type:'object'}}]});
    assert.equal(response.status,200);if(failSummary)await response.json();else assert.match(await response.text(),/response.completed/);assert.equal(JSON.stringify(input),original);
    assert.equal(backupCalls,failSummary?1:0);
    assert.equal(seen[1].body.stream,false);assert.equal(seen[1].body.tools,undefined);
    assert.notEqual(seen[1].body.prompt_cache_key,'client-session');
    if(failSummary) {assert.equal(seen.length,4);assert.equal(app.state().runtime.logs[0].attempts.at(-1).siteId,'b');continue;}
    const recovered=seen[2];
    assert.equal(recovered.headers.session_id,undefined);
    assert.equal(recovered.headers['x-session-affinity'],undefined);
    assert.notEqual(recovered.body.prompt_cache_key,seen[1].body.prompt_cache_key);
    assert.match(recovered.body.input[0].content[0].text,/Checkpoint/);
    const call=recovered.body.input.find(item=>item.type==='function_call');
    assert.equal(call.id,undefined);assert.notEqual(call.call_id,'call_old');
    assert.equal(recovered.body.input.at(-1).call_id,call.call_id);assert.equal(recovered.body.tools[0].name,'read');
    const next=await app.request({input:[...input,{role:'user',content:'continue'}],prompt_cache_key:'client-session'});assert.equal(next.status,200);await next.json();
    assert.equal(seen.length,4);assert.equal(seen[3].body.prompt_cache_key,recovered.body.prompt_cache_key);
    assert.equal(seen[3].body.input.at(-1).content,'continue');
  }
}));

test('401/403 authorization failures are retried but malformed-request 400 is not by default', async () => fixture(async ({mock,gateway})=>{
 for(const status of [401,403]){
  let firstCalls=0,backupCalls=0;
  const first=await mock((req,res)=>{firstCalls++;reply(res,status,{error:{message:'access denied'}});});
  const backup=await mock((req,res)=>{backupCalls++;reply(res,200,success);});
  const app=await gateway({sites:[site('first',first),site('backup',backup)],groups:[group(['first','backup'])]});
  const response=await app.request();assert.equal(response.status,200);await response.json();assert.equal(firstCalls,2);assert.equal(backupCalls,1);assert.equal(app.state().runtime.sites.first.failures,2);
 }
 let invalidFirstCalls=0,invalidBackupCalls=0;
 const invalid=await mock((req,res)=>{invalidFirstCalls++;reply(res,400,{error:{message:'bad request'}});});
 const unused=await mock((req,res)=>{invalidBackupCalls++;reply(res,200,success);});
 const app=await gateway({sites:[site('invalid',invalid),site('unused',unused)],groups:[group(['invalid','unused'])]});
 const response=await app.request();assert.equal(response.status,400);await response.json();assert.equal(invalidFirstCalls,1);assert.equal(invalidBackupCalls,0);assert.equal(app.state().runtime.sites.invalid.failures,0);
}));
test('显式配置400时可切换同组其他模型', async () => fixture(async ({mock,gateway}) => {
  const seen=[];
  const sites=[];
  for(const id of ['a','b','c','d']) {
    const url=await mock(async(req,res)=>{const body=await readJson(req);seen.push(`${id}:${body.model}`);reply(res,body.model==='secondary'?200:400,body.model==='secondary'?success:{error:{message:'rejected'}});});
    sites.push(site(id,url,{models:['upstream-model','secondary'],retryStatuses:[400],cooldownMs:60000}));
  }
  const g=group(['a','b','c','d'],{allowModelFallback:true});
  g.candidates.push({siteId:'c',model:'secondary'});
  const app=await gateway({sites,groups:[g]});
  const response=await app.request();
  assert.equal(response.status,200); await response.json();
  assert.deepEqual(seen,['a:upstream-model','a:upstream-model','b:upstream-model','b:upstream-model','c:upstream-model','c:upstream-model','d:upstream-model','d:upstream-model','c:secondary']);
}));

test('Route exhaustion is 503; a non-retryable upstream 400 remains explicit', async () => fixture(async ({mock,gateway})=>{
 let calls=0;
 const upstream=await mock((req,res)=>{calls++;reply(res,400,{error:{message:'provider rejected request'}});});
 const app=await gateway({sites:[site('a',upstream,{retryStatuses:[400],cooldownMs:0})],groups:[group(['a'])]});
 let response=await app.request();assert.equal(response.status,503);let result=await response.json();assert.equal(result.error.type,'route_pool_unavailable');assert.equal(result.error.last_upstream_status,400);assert.equal(calls,2);
 const config=app.state().config;config.sites[0].retryStatuses=[];await app.save(config);
 response=await app.request();assert.equal(response.status,400);result=await response.json();assert.equal(result.error.type,'upstream_rejected');assert.equal(calls,3);
 config.sites[0].enabled=false;await app.save(config);
 response=await app.request();assert.equal(response.status,503);result=await response.json();assert.equal(result.error.type,'route_pool_unavailable');assert.equal(calls,3);
}));


test('Responses: 503 按候选顺序切换，映射模型并保留工具及参数', async () => fixture(async ({mock,gateway}) => {
  const attempts=[]; let received;
  const first=await mock(async (req,res) => {attempts.push('first'); assert.equal(req.url,'/v1/responses'); await readJson(req); reply(res,503,{error:{message:'busy'}});});
  const second=await mock(async (req,res) => {attempts.push('second'); received={body:await readJson(req), headers:req.headers}; reply(res,200,success);});
  const app=await gateway({sites:[site('first',first),site('second',second)],groups:[group(['first','second'])]});
  const input={model:'pool',input:[{role:'user',content:'Hello'}],tools:[{type:'function',name:'local_test',description:'A test',parameters:{type:'object',properties:{value:{type:'string'}}}}],tool_choice:'auto',parallel_tool_calls:false,reasoning:{effort:'high'},max_output_tokens:99,metadata:{local:'kept'}};
  const response=await app.request(input);
  assert.equal(response.status,200); assert.deepEqual(await response.json(),success);
  assert.deepEqual(attempts,['first','first','second']);
  assert.deepEqual(received.body,{...input,model:'upstream-model'});
  assert.equal(received.headers.authorization,'Bearer fake-local-key');
  assert.equal(received.headers.origin,undefined);
  assert.deepEqual(app.state().runtime.logs[0].attempts.map(a=>a.status),[503,503,200]);
}));

test('SSE: 完整流逐字节透传，不访问备用站', async () => fixture(async ({mock,gateway}) => {
  const events='event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你好"}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n';
  let backupCalls=0;
  const first=await mock((req,res) => {res.writeHead(200,{'content-type':'text/event-stream'}); res.end(events);});
  const second=await mock((req,res) => {backupCalls++; reply(res,200,success);});
  const app=await gateway({sites:[site('first',first),site('second',second)],groups:[group(['first','second'])]});
  const response=await app.request({stream:true});
  assert.equal(response.status,200); assert.match(response.headers.get('content-type'),/text\/event-stream/);
  assert.equal(await response.text(),events); assert.equal(backupCalls,0);
}));

test('SSE: 已输出后断流不重发，后续请求可立即回到恢复的原站', async () => fixture(async ({mock,gateway}) => {
  let backupCalls=0,recovered=false;
  const first=await mock((req,res) => {
    if(recovered)return reply(res,200,success);
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('event: response.output_text.delta\ndata: {"delta":"started"}\n\n');
    const timer=setTimeout(()=>res.destroy(),40);
    res.on('close',()=>clearTimeout(timer));
  });
  const second=await mock((req,res) => {backupCalls++; reply(res,200,success);});
  const app=await gateway({sites:[site('first',first),site('second',second)],groups:[group(['first','second'])]});
  const response=await app.request({stream:true});
  const reader=response.body.getReader();
  const firstChunk=await reader.read(); assert.match(Buffer.from(firstChunk.value).toString(),/started/);
  await assert.rejects(async () => {while(!(await reader.read()).done) { /* drain until the interrupted stream rejects */ }});
  assert.equal(backupCalls,0);
  for(let i=0;i<50 && !app.state().runtime.logs.length;i++) await new Promise(resolve=>setTimeout(resolve,2));
  assert.equal(app.state().runtime.logs[0].ok,false);
   assert.equal(app.state().runtime.logs[0].attempts.length,1);
  assert.equal(app.state().runtime.sites.first.failures,1);
  recovered=true;const retried=await app.request();
  assert.equal(retried.status,200); await retried.json();
  assert.equal(backupCalls,0);
  assert.deepEqual(app.state().runtime.logs[0].attempts.map(a=>[a.siteId,a.status]),[['first',200]]);
}));

test('SSE: 工具调用未完成或参数损坏时记失败，下一请求可立即重试原站', async () => fixture(async ({mock,gateway}) => {
  for(const ending of ['missing','invalid','unfinished-status','final-invalid']) {
    let backupCalls=0,recovered=false;
    const item={id:'fc_test',type:'function_call',call_id:'call_test',name:'write',arguments:'',status:'in_progress'};
    const event=value=>`data: ${JSON.stringify(value)}\n\n`;
    const first=await mock((req,res)=>{
      if(recovered)return reply(res,200,success);
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write(event({type:'response.output_item.added',output_index:0,item}));
      setTimeout(()=>{
        if(ending==='invalid') res.write(event({type:'response.output_item.done',output_index:0,item:{...item,status:'completed',arguments:'{"file_path":'}}));
        if(ending==='unfinished-status') res.write(event({type:'response.output_item.done',output_index:0,item:{...item,arguments:'{}'}}));
        if(ending==='final-invalid') res.write(event({type:'response.output_item.done',output_index:0,item:{...item,status:'completed',arguments:'{}'}}));
        res.end(event({type:'response.completed',response:{output:ending==='final-invalid'?[{...item,arguments:'broken'}]:[]}}));
      },20);
    });
    const second=await mock((req,res)=>{backupCalls++;reply(res,200,success);});
    const app=await gateway({sites:[site('a',first,{cooldownMs:60000}),site('b',second)],groups:[group(['a','b'])]});
    const response=await app.request({stream:true});
    const reader=response.body.getReader();
    assert.match(Buffer.from((await reader.read()).value).toString(),/function_call/);
    await assert.rejects(async()=>{while(!(await reader.read()).done){}});
    for(let i=0;i<50&&!app.state().runtime.logs.length;i++)await new Promise(r=>setTimeout(r,2));
    const state=app.state().runtime;
    assert.equal(backupCalls,0);assert.equal(state.logs[0].ok,false);
    assert.match(state.logs[0].attempts[0].reason,/工具调用.*未重发/);
    assert.equal(state.sites.a.failures,1);assert.equal(state.sites.a.coolUntil,undefined);
    recovered=true;const retried=await app.request();assert.equal(retried.status,200);await retried.json();
    assert.equal(backupCalls,0);assert.deepEqual(app.state().runtime.logs[0].attempts.map(a=>[a.siteId,a.status]),[['a',200]]);
  }
}));

test('SSE: 尚未输出时发现损坏工具调用可直接换站', async () => fixture(async ({mock,gateway}) => {
  let backupCalls=0;
  const first=await mock((req,res)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(`data: ${JSON.stringify({type:'response.completed',response:{output:[{type:'function_call',id:'fc_bad',call_id:'call_bad',name:'write',arguments:'{"file_path":'}]}})}\n\n`);});
  const second=await mock((req,res)=>{backupCalls++;res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: {"type":"response.completed"}\n\n');});
  const app=await gateway({sites:[site('a',first),site('b',second)],groups:[group(['a','b'])]});
  const response=await app.request({stream:true});
  assert.equal(response.status,200);assert.equal(await response.text(),'data: {"type":"response.completed"}\n\n');assert.equal(backupCalls,1);
}));

test('SSE: 完整工具调用及分段参数原样透传', async () => fixture(async ({mock,gateway}) => {
  const item={id:'fc_test',type:'function_call',call_id:'call_test',name:'write',arguments:'',status:'in_progress'};
  const done={...item,status:'completed',arguments:JSON.stringify({file_path:'example.txt',content:'你好'})};
  const events=[
    {type:'response.output_item.added',output_index:0,item},
    {type:'response.function_call_arguments.delta',item_id:item.id,output_index:0,delta:done.arguments.slice(0,12)},
    {type:'response.function_call_arguments.delta',item_id:item.id,output_index:0,delta:done.arguments.slice(12)},
    {type:'response.function_call_arguments.done',item_id:item.id,output_index:0,arguments:done.arguments},
    {type:'response.output_item.done',output_index:0,item:done},
    {type:'response.completed',response:{output:[done]}},
  ].map(value=>`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`).join('');
  let backupCalls=0;
  const first=await mock((req,res)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.write(events.slice(0,91));setTimeout(()=>res.end(events.slice(91)),5);});
  const second=await mock((req,res)=>{backupCalls++;reply(res,200,success);});
  const app=await gateway({sites:[site('a',first),site('b',second)],groups:[group(['a','b'])]});
  assert.equal(await (await app.request({stream:true})).text(),events);assert.equal(backupCalls,0);
}));

test('请求体: 接受超过旧16MiB限制的长上下文请求', async () => fixture(async ({mock,gateway}) => {
  let receivedBytes=0;
  const upstream=await mock(async(req,res)=>{for await(const chunk of req) receivedBytes+=chunk.length;reply(res,200,success);});
  const app=await gateway({sites:[site('a',upstream)],groups:[group(['a'])]});
  const response=await app.request({input:'x'.repeat(17*1024*1024)});
  assert.equal(response.status,200);await response.json();assert.ok(receivedBytes>16*1024*1024);
}));

test('失败不冻结: 即使旧配置有冷却，后续请求仍立即尝试原站', async () => fixture(async ({mock,gateway}) => {
  let firstCalls=0; let secondCalls=0;
  const first=await mock((req,res) => {firstCalls++; reply(res,503,{error:{message:'busy'}});});
  const second=await mock((req,res) => {secondCalls++; reply(res,200,success);});
  const app=await gateway({sites:[site('first',first,{cooldownMs:60000}),site('second',second)],groups:[group(['first','second'])]});
  for(let i=0;i<2;i++) {const response=await app.request(); assert.equal(response.status,200); await response.json();}
  assert.equal(firstCalls,4); assert.equal(secondCalls,2);
  assert.deepEqual(app.state().runtime.logs[0].attempts.map(a=>[a.siteId,a.status]),[['first',503],['first',503],['second',200]]);
  assert.equal(app.state().config.sites[0].cooldownMs,undefined);
  assert.equal(app.state().runtime.sites.first.coolUntil,undefined);
}));

test('RPM: 达到站点上限后直接使用备用站', async () => fixture(async ({mock,gateway}) => {
  let firstCalls=0; let secondCalls=0;
  const first=await mock((req,res) => {firstCalls++; reply(res,200,success);});
  const second=await mock((req,res) => {secondCalls++; reply(res,200,success);});
  const app=await gateway({sites:[site('first',first,{rpm:1}),site('second',second)],groups:[group(['first','second'])]});
  for(let i=0;i<2;i++) {const response=await app.request(); assert.equal(response.status,200); await response.json();}
  assert.equal(firstCalls,1); assert.equal(secondCalls,1);
  assert.match(app.state().runtime.logs[0].attempts[0].reason,/每分钟/);
}));

test('配置: 不同协议不可混组，跨模型备用必须明确允许', () => {
  const sites=[site('a','http://127.0.0.1:1/v1'),site('b','http://127.0.0.1:2/v1',{protocol:'chat'})];
  assert.throws(()=>validateConfig({sites,groups:[group(['a','b'],{allowModelFallback:true})]}),/相同协议/);
  sites[1]={...sites[1],protocol:'responses',models:['another-model']};
  const mixed=group(['a']); mixed.candidates.push({siteId:'b',model:'another-model'});
  assert.throws(()=>validateConfig({sites,groups:[mixed]}),/开启跨模型备用/);
  assert.equal(validateConfig({sites,groups:[{...mixed,allowModelFallback:true}]}).groups[0].candidates.length,2);
});

test('管理 API: 无令牌、错误令牌、缺少界面标记及跨站请求被拒绝', async () => fixture(async ({gateway}) => {
  const app=await gateway({sites:[],groups:[]});
  for(const headers of [{},{'x-route-pool-ui':'1'},{...app.adminHeaders,Authorization:'Bearer wrong'},{Authorization:app.adminHeaders.Authorization}]) {
    const response=await fetch(`${app.base}/api/state`,{headers}); assert.equal(response.status,401); await response.json();
  }
  for(const extra of [{origin:'https://external.invalid'},{'sec-fetch-site':'cross-site'}]) {
    const response=await fetch(`${app.base}/api/state`,{headers:{...app.adminHeaders,...extra}}); assert.equal(response.status,403); await response.json();
  }
  const allowed=await fetch(`${app.base}/api/state`,{headers:app.adminHeaders}); assert.equal(allowed.status,200); assert.deepEqual((await allowed.json()).config,{sites:[],groups:[]});
}));

test('网页入口: API基础路径跳回主页，主页自动建立HttpOnly管理会话', async () => fixture(async ({gateway}) => {
  const app=await gateway({sites:[],groups:[]});
  const redirect=await fetch(`${app.base}/v1`,{redirect:'manual'});
  assert.equal(redirect.status,302); assert.equal(redirect.headers.get('location'),'/'); await redirect.text();
  const home=await fetch(`${app.base}/`); assert.equal(home.status,200);
  const cookie=home.headers.get('set-cookie'); assert.match(cookie,/HttpOnly/); assert.match(cookie,/SameSite=Strict/); await home.text();
  const headers={'x-route-pool-ui':'1',cookie:cookie.split(';')[0]};
  const state=await fetch(`${app.base}/api/state`,{headers}); assert.equal(state.status,200); await state.json();
  const blocked=await fetch(`${app.base}/api/state`,{headers:{...headers,origin:'https://external.invalid'}}); assert.equal(blocked.status,403); await blocked.json();
}));

test('单站测试: 发送真实推理格式，不以模型列表当作可用证明', async () => fixture(async ({mock,gateway}) => {
  const calls=[]; let returnModels=false;
  const upstream=await mock(async (req,res) => {
    calls.push({method:req.method,url:req.url,body:await readJson(req)});
    reply(res,200,returnModels?{object:'list',data:[{id:'upstream-model'}]}:success);
  });
  const app=await gateway({sites:[site('a',upstream)],groups:[group(['a'])]});
  const runTest=async () => {
    const response=await fetch(`${app.base}/api/test`,{method:'POST',headers:{...app.adminHeaders,'content-type':'application/json'},body:JSON.stringify({siteId:'a',model:'upstream-model'})});
    assert.equal(response.status,200); return response.json();
  };
  assert.equal((await runTest()).ok,true);
  returnModels=true;
  const invalid=await runTest(); assert.equal(invalid.ok,false); assert.equal(invalid.status,502);
  assert.equal(calls.length,2);
  for(const call of calls) {assert.equal(call.method,'POST'); assert.equal(call.url,'/v1/responses'); assert.equal(call.body.model,'upstream-model'); assert.equal(call.body.input,'Reply OK.'); assert.equal(call.body.stream,false);}
}));
