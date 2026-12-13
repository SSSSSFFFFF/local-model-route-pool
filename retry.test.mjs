import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp,validateConfig} from './server.mjs';
import {backoffMs,retryAfterMs} from './retry.mjs';

const ok=res=>res.writeHead(200,{'content-type':'application/json'}).end('{"output":[]}');
const fail=(res,status,headers={})=>res.writeHead(status,headers).end('{}');
const delta='data: {"type":"response.output_text.delta","delta":"hello"}\n\n';
const done='data: {"type":"response.completed"}\n\n';
async function fixture(t,handler,{timing={},group={},site={},count=1,protocol='responses'}={}) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'route-retry-'));
  const calls=[];
  const upstream=http.createServer((req,res)=>{
    req.resume();calls.push({url:req.url,time:Date.now()});handler(res,calls.length,req);
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const sites=Array.from({length:count},(_,index)=>({id:`s${index}`,name:`s${index}`,models:['m'],protocol,
    baseURL:`http://127.0.0.1:${upstream.address().port}/s${index}`,...site}));
  const config={sites,groups:[{id:'g',alias:'pool',name:'pool',candidates:sites.map(s=>({siteId:s.id,model:'m'})),...group}]};
  const app=await createApp({dataDir,config,adaptiveRandom:()=>0,authResolver:async()=>({headers:{}}),retryTiming:{steps:[25,40,60],...timing}});
  await app.listen(0);
  t.after(async()=>{
    for(const server of [app.server,upstream])await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await rm(dataDir,{recursive:true,force:true});
  });
  const base=`http://127.0.0.1:${app.server.address().port}`;
  const send=(stream=false,signal)=>fetch(base+'/v1/'+(protocol==='responses'?'responses':'chat/completions'),{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'pool',input:'test',stream}),signal});
  return {app,calls,config,send,dataDir,base};
}

test('retry: preserve matching Responses session headers only',async t=>{
  const headers=[];
  const {base}=await fixture(t,(res,n,req)=>{headers.push(req.headers);ok(res);});
  for(const key of ['session-test','other']){
    const result=await fetch(base+'/v1/responses',{method:'POST',
      headers:{'content-type':'application/json','session-id':key,'x-client-request-id':key},
      body:JSON.stringify({model:'pool',input:'test',prompt_cache_key:'session-test'})});
    assert.equal(result.status,200);await result.json();
  }
  for(const name of ['session-id','x-client-request-id']){
    assert.equal(headers[0][name],'session-test');assert.equal(headers[1][name],undefined);
  }
});

test('retry: explicit client refusal stops early without exposing response text',async t=>{
  const {send,calls,app}=await fixture(t,res=>res.writeHead(403).end(JSON.stringify({error:{code:'client_not_allowed',message:'private detail'}})),{timing:{windowMs:500}});
  const response=await send();assert.equal(response.status,403);await response.text();
  assert.equal(calls.length,1);const [log]=app.state().runtime.logs;
  assert.match(log.attempts[0].reason,/client_not_allowed/);assert.doesNotMatch(JSON.stringify(log),/private detail/);
});

test('retry: default policy, per-group limits and persistence',async t=>{
  const {app,config,base,dataDir}=await fixture(t,ok);
  assert.deepEqual(backoffMs,[3000,5000,10000,20000,30000]);
  assert.equal(app.state().config.groups[0].retryMinutes,10);
  for(const minutes of [-1,61,1.5]){
    config.groups[0].retryMinutes=minutes;
    assert.throws(()=>validateConfig(config),{status:400});
  }
  config.groups[0].retryMinutes=60;
  const saved=await fetch(base+'/api/config',{method:'PUT',headers:{'content-type':'application/json','x-route-pool-ui':'1',authorization:`Bearer ${app.adminToken}`},body:JSON.stringify(config)});
  assert.equal(saved.status,200);assert.equal((await saved.json()).config.groups[0].retryMinutes,60);
  assert.equal(JSON.parse(await readFile(path.join(dataDir,'config.json'),'utf8')).groups[0].retryMinutes,60);
});

test('retry: socket failure, 502, 503 and 504 recover on one SSE request after heartbeats',async t=>{
  const {app,send,calls}=await fixture(t,(res,n)=>{
    if(n===1)return res.destroy();
    if(n<5)return fail(res,500+n);
    res.writeHead(200,{'content-type':'text/event-stream'}).end(delta+done);
  },{timing:{heartbeatMs:10}});
  const response=await send(true);const body=await response.text();
  assert.match(body,/^: keep-alive/);assert.equal(body.replaceAll(': keep-alive\n\n',''),delta+done);
  assert.equal(calls.length,5);assert.equal(app.state().runtime.activeRelays,0);
  assert.equal(app.state().runtime.logs[0].attempts.length,5);
});

test('retry: 429 honors seconds and HTTP dates, JSON survives interim 102',async t=>{
  const start=Date.UTC(2025,1,1);assert.equal(retryAfterMs(new Date(start+3000).toUTCString(),start),3000);
  assert.equal(retryAfterMs('invalid'),0);assert.equal(retryAfterMs('0'),0);
  const {send,calls}=await fixture(t,(res,n)=>n===1?fail(res,429,{'retry-after':'1'}):ok(res),{timing:{heartbeatMs:100}});
  assert.deepEqual(await (await send()).json(),{output:[]});
  assert.equal(calls.length,2);assert.ok(calls[1].time-calls[0].time>=995);
});

test('retry: 429 can use another site immediately without retrying a blocked site',async t=>{
  const {send,calls}=await fixture(t,(res,n)=>n===1?fail(res,429,{'retry-after':'600'}):ok(res),{count:2,timing:{windowMs:500}});
  assert.equal((await send()).status,200);assert.deepEqual(calls.map(c=>c.url),['/s0/responses','/s1/responses']);
});

for(const [status,group,site,expected,count] of [[401,{},{},503,2],[403,{retryMinutes:0},{},503,2],[403,{},{retryStatuses:[]},403,1],[400,{},{},400,1],[503,{retryMinutes:0},{},503,2]]) {
  test(`retry: bounded HTTP ${status} with ${count} attempts`,async t=>{
    const {send,calls}=await fixture(t,res=>fail(res,status),{group,site});
    const response=await send();assert.equal(response.status,expected);await response.json();assert.equal(calls.length,count);
  });
}

test('retry: configured 403 recovers after timeout and socket failure on the same stream',async t=>{
  const {app,send,calls}=await fixture(t,(res,n)=>{
    if(n===1)return; // the first-output timer cancels this request
    if(n===2)return res.destroy();
    if(n<=4)return fail(res,403);
    res.writeHead(200,{'content-type':'text/event-stream'}).end(delta+done);
  },{site:{firstOutputTimeoutMs:1000},timing:{heartbeatMs:100,windowMs:4000}});
  const body=await (await send(true)).text();
  assert.match(body,/^: keep-alive/);assert.equal(body.replaceAll(': keep-alive\n\n',''),delta+done);
  assert.deepEqual(app.state().runtime.logs[0].attempts.map(a=>a.status),[504,0,403,403,200]);
  assert.ok(calls[4].time-calls[3].time>=55);
});

test('retry: persistent 403 stops at the original deadline',async t=>{
  const {send,calls,app}=await fixture(t,res=>fail(res,403),{timing:{windowMs:350,steps:[50,75,500]}});
  const started=Date.now();const result=await send();const {error}=await result.json();
  assert.equal(result.status,503);assert.equal(error.last_upstream_status,403);
  assert.match(error.message,/时间已用完/);assert.ok(Date.now()-started>=345);
  assert.equal(calls.length,3);assert.equal(app.state().runtime.activeRelays,0);
});

for(const protocol of ['responses','chat'])test(`retry: ${protocol} error after heartbeat respects deadline and Retry-After`,async t=>{
  const {send,calls,app}=await fixture(t,res=>fail(res,429,{'retry-after':'99999999999'}),{protocol,timing:{windowMs:150,heartbeatMs:10}});
  const start=Date.now();const body=await (await send(true)).text();
  assert.match(body,/^: keep-alive/);assert.ok(Date.now()-start>=145);assert.equal(calls.length,1);
  const payload=JSON.parse(body.split('data: ')[1]);
  if(protocol==='responses'){assert.equal(payload.type,'error');assert.equal(payload.code,'route_pool_unavailable');}
  else assert.equal(payload.error.type,'route_pool_unavailable');
  assert.equal((payload.error??payload).last_upstream_status,429);assert.equal(app.state().runtime.activeRelays,0);
});

test('retry: expiration aborts a stalled upstream and releases concurrency',async t=>{
  const closed=Promise.withResolvers();
  const {send,app,calls}=await fixture(t,res=>res.on('close',closed.resolve),{timing:{windowMs:180}});
  const response=await send();assert.equal(response.status,503);assert.match((await response.json()).error.message,/时间已用完/);
  await closed.promise;assert.equal(calls.length,1);assert.equal(app.state().runtime.sites.s0.active,0);
});

test('retry: local saturation releases slots and recovers without a client resend',async t=>{
  const started=Promise.withResolvers();
  const {send,calls,app}=await fixture(t,(res,n)=>n===1?started.resolve(res):ok(res),{site:{maxConcurrency:1}});
  const first=send();const hold=await started.promise;const second=send();
  await delay(60);assert.equal(app.state().runtime.activeRelays,2);assert.equal(calls.length,1);
  ok(hold);assert.equal((await first).status,200);assert.equal((await second).status,200);
  assert.equal(calls.length,2);assert.ok(app.state().runtime.logs[0].attempts[0].skipped);
});

for(const waiting of [true,false])test(`retry: client abort during ${waiting?'backoff':'fetch'} cancels further work`,async t=>{
  const started=Promise.withResolvers(),closed=Promise.withResolvers();
  const {send,calls,app}=await fixture(t,res=>{
    res.on('close',closed.resolve);if(waiting)fail(res,503);started.resolve();
  },{timing:{steps:[200],heartbeatMs:15}});
  const controller=new AbortController();const request=send(true,controller.signal);await started.promise;
  const response=await request;assert.equal(app.state().runtime.activeRelays,1);
  const [pending]=app.state().runtime.pending;
  assert.equal(pending.pending,true);
  if(waiting){
    assert.equal(app.state().runtime.sites.s0.active,0);
    assert.equal(pending.attempts[0].status,503);
  }
  controller.abort();await response.text().catch(()=>{});await closed.promise;await delay(230);
  assert.equal(calls.length,1);assert.equal(app.state().runtime.activeRelays,0);assert.equal(app.state().runtime.sites.s0.active,0);
  const {logs,pending:remaining}=app.state().runtime;
  assert.equal(remaining.length,0);assert.equal(logs.length,1);
  assert.equal(logs[0].id,pending.id);assert.equal(logs[0].cancelled,true);
  assert.equal(logs[0].attempts.length,1);
  if(waiting)assert.equal(logs[0].attempts[0].status,503);
  else {
    assert.equal(logs[0].attempts[0].cancelled,true);
    assert.equal(app.state().runtime.sites.s0.failures,0);
  }
});

test('retry: live stream outlasts retry deadline, with no heartbeats after output',async t=>{
  const {send,calls}=await fixture(t,res=>{
    res.writeHead(200,{'content-type':'text/event-stream'});res.write(delta);setTimeout(()=>res.end(done),250);
  },{timing:{windowMs:130,heartbeatMs:20}});
  const body=await (await send(true)).text();assert.ok(body.endsWith(delta+done));assert.equal(calls.length,1);
});
