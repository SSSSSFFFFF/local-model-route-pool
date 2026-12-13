import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createApp} from './server.mjs';

const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
const endpoint=server=>`http://127.0.0.1:${server.address().port}/v1`;
const close=server=>new Promise(resolve=>{if(!server.listening)return resolve();server.close(()=>resolve());server.closeAllConnections?.();});
const sse=value=>`data: ${JSON.stringify({type:'response.output_text.delta',delta:value})}\n\ndata: {"type":"response.completed"}\n\n`;
async function withApp(run){
 const dataDir=await mkdtemp(path.join(tmpdir(),'first-output-timeout-')),servers=[];let app;
 const mock=async handler=>{const server=http.createServer(handler);servers.push(server);await listen(server);return endpoint(server);};
 try{await run({dataDir,servers,mock,make:async(config,extra={})=>{app=await createApp({dataDir,config,adaptiveRandom:()=>0,authResolver:async()=>({headers:{}}),...extra});servers.push(app.server);await app.listen(0);return app;}});}
 finally{if(app?.server.listening)await new Promise(resolve=>app.server.close(()=>resolve()));await Promise.all(servers.filter(s=>s!==app?.server).reverse().map(close));await rm(dataDir,{recursive:true,force:true});}
}
const request=(app,model='pool')=>fetch(`http://127.0.0.1:${app.server.address().port}/v1/responses`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model,input:'hello',stream:true})});

test('接续: 取消等待释放队列位置，其他会话不受阻塞',async()=>{
  const {createContinuation}=await import('./continuation.mjs');
  const manager=createContinuation();
  const site={id:'one',autoContinue:true,protocol:'responses'};
  const body={prompt_cache_key:'same',input:[]};
  const owner=manager.open(site,body,{});
  const controller=new AbortController();
  const wait=()=>manager.waitIfBusy(site,body,{},controller.signal,Date.now()+1000);
  const waiting=Array.from({length:8},wait);
  assert.equal(await wait(),false);
  assert.equal(manager.waitIfBusy(site,{prompt_cache_key:'other'},{},controller.signal,Date.now()+1000),null);
  controller.abort();
  assert.deepEqual(await Promise.all(waiting),Array(8).fill(false));
  const last=manager.waitIfBusy(site,body,{},new AbortController().signal,Date.now()+1000);
  owner.close();
  assert.equal(await last,true);
});

for(const scenario of ['slow','timeout','large-timeout','unavailable','forbidden','after-summary-403']) {
 test(`接续: ${scenario} 时的首输出计时、历史与同会话等待`,async()=>withApp(async({mock,make})=>{
  const seen=[];
  const started=Promise.withResolvers();
  let summaries=0;
  const summarize=async signal=>{
    summaries++;
    started.resolve();
    if(scenario.endsWith('timeout')) await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    if(scenario==='slow') await new Promise(resolve=>setTimeout(resolve,1150));
    if(scenario==='forbidden') return {error:'response',status:403};
    if(scenario==='unavailable') return {error:'response',status:503};
    signal.throwIfAborted();
    return {text:'saved details'};
  };
  const baseURL=await mock(async(req,res)=>{
    let json=''; for await(const chunk of req)json+=chunk;
    const body=JSON.parse(json);
    if(!body.stream){
      // The standalone distribution uses a JSON upstream for summaries.
      const result=await summarize(AbortSignal.timeout(1500)).catch(()=>null);
      if(!result || res.destroyed)return;
      res.writeHead(result.status??200,{'content-type':'application/json'});
      return res.end(JSON.stringify({status:'completed',output:[{type:'message',content:[{type:'output_text',text:result.text}]}]}));
    }
    seen.push(body);
    if(scenario==='after-summary-403' && seen.length<=2) {
      res.writeHead(403,{'content-type':'application/json'});return res.end('{}');
    }
    if(body.prompt_cache_key==='same') {
      res.writeHead(400,{'content-type':'application/json'});
      return res.end(JSON.stringify({error:{code:'session_turn_limit_exceeded'}}));
    }
    res.writeHead(200,{'content-type':'text/event-stream'});res.end(sse('continued'));
  });
  const site={id:'one',name:'one',baseURL,protocol:'responses',models:['m'],timeoutMs:3000,firstOutputTimeoutMs:1000,maxConcurrency:1,autoContinue:true};
  const app=await make({sites:[site],groups:[{id:'g',name:'g',alias:'pool',candidates:[{siteId:'one',model:'m'}]}]},
    {dshRequest:(_,ctx)=>summarize(ctx.signal),retryTiming:{steps:[30],windowMs:scenario==='forbidden'?450:6000}});
  const input=Array.from({length:['unavailable','after-summary-403'].includes(scenario)?80:12},(_,i)=>({role:'user',content:'history '+i}));
  if(scenario==='large-timeout')input.splice(1,0,{role:'assistant',content:'progress '.repeat(20000)});
  input.push({type:'function_call',call_id:'c',name:'read',arguments:'{}'},{type:'function_call_output',call_id:'c',output:'result'});
  const send=history=>fetch(endpoint(app.server)+'/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({input:history,model:'pool',stream:true,prompt_cache_key:'same'})});
  const first=send(input);
  await started.promise;
  const next=scenario==='slow'?send([...input,{role:'user',content:'next'}]):null;
  const response=await first;
  if(scenario==='forbidden') {
    assert.equal(response.status,503);await response.text();
    assert.ok(summaries>2);assert.ok(seen.every(item=>item.prompt_cache_key==='same'));return;
  }
  assert.equal(response.status,200);assert.match(await response.text(),/continued/);
  const follow=await (next??send([...input,{role:'user',content:'next'}]));
  assert.equal(follow.status,200);assert.match(await follow.text(),/continued/);
  assert.equal(summaries,1);
  if(scenario==='after-summary-403') {
    assert.equal(seen.length,4);
    assert.deepEqual(seen[0],seen[2]);assert.deepEqual(seen[1],seen[2]);
    assert.match(seen[2].input[0].content[0].text,/saved details/);
    assert.deepEqual(app.state().runtime.logs[1].attempts.map(a=>a.status),[200,403,403,200]);
  } else assert.equal(seen.length,scenario==='unavailable'?2:3);
  const resumed=seen.at(-2);
  assert.notEqual(resumed.prompt_cache_key,'same');
  assert.equal(seen.at(-1).prompt_cache_key,resumed.prompt_cache_key);
  assert.equal(seen.at(-1).input.at(-1).content,'next');
  assert.equal(resumed.input.at(-1).call_id,resumed.input.at(-2).call_id);
  if(scenario==='large-timeout'){
    assert.match(resumed.input[0].content[0].text,/Local excerpts.*?/);
    assert.match(resumed.input[0].content[0].text,/history 0/);
    assert.ok(JSON.stringify(resumed.input).length<10000);
    assert.deepEqual(seen.at(-1).input.slice(0,-1),resumed.input);
    assert.deepEqual(app.state().runtime.logs[1].attempts.map(a=>a.status),[400,504,200]);
  } else if(scenario==='slow' || scenario==='after-summary-403') assert.match(resumed.input[0].content[0].text,/saved details/);
  else {
    assert.deepEqual(resumed.input.slice(0,-2),input.slice(0,-2));
    assert.ok(app.state().runtime.logs.some(row=>row.attempts.some(a=>a.status===(scenario==='timeout'?504:503)&&a.reason.includes('保留历史'))));
  }
 }));
}

test('流式首输出超时在未向客户端提交前切换备用线路',async()=>withApp(async({mock,make})=>{
 let backupCalls=0;
 const slow=await mock((req,res)=>{req.resume();setTimeout(()=>{if(!res.destroyed){res.writeHead(200,{'content-type':'text/event-stream'});res.end(sse('late'));}},1500);});
 const backup=await mock((req,res)=>{backupCalls++;req.resume();req.on('end',()=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(sse('ok'));});});
 const config={sites:[{id:'slow',name:'slow',baseURL:slow,protocol:'responses',models:['m'],timeoutMs:3000,firstOutputTimeoutMs:1000,maxConcurrency:2,rpm:0,cooldownMs:100,retryStatuses:[502,503]},{id:'backup',name:'backup',baseURL:backup,protocol:'responses',models:['m'],timeoutMs:3000,firstOutputTimeoutMs:2000,maxConcurrency:2,rpm:0,cooldownMs:100,retryStatuses:[502,503]}],groups:[{id:'g',name:'g',alias:'pool',protocol:'responses',enabled:true,allowModelFallback:false,candidates:[{siteId:'slow',model:'m'},{siteId:'backup',model:'m'}]}]};
 const app=await make(config);const response=await request(app);assert.equal(response.status,200);assert.match(await response.text(),/"delta":"ok"/);assert.equal(backupCalls,1);
 const log=app.state().runtime.logs[0];assert.equal(log.ok,true);assert.equal(log.attempts[0].siteId,'slow');assert.match(log.attempts[0].reason,/首输出等待超过 1 秒/);assert.equal(log.attempts[1].siteId,'slow');assert.match(log.attempts[1].reason,/首输出等待超过 1 秒/);assert.equal(log.attempts[2].siteId,'backup');
}));

test('不同候选各自使用配置的首输出等待阈值',async()=>withApp(async({mock,make})=>{
 const calls=[];
 const fastTimeout=await mock((req,res)=>{req.resume();setTimeout(()=>{if(!res.destroyed){res.writeHead(200,{'content-type':'text/event-stream'});res.end(sse('late-first'));}},1800);});
 const patient=await mock((req,res)=>{calls.push('patient');req.resume();req.on('end',()=>{setTimeout(()=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(sse('patient-ok'));},1100);});});
 const config={sites:[{id:'short',name:'short',baseURL:fastTimeout,protocol:'responses',models:['m'],timeoutMs:5000,firstOutputTimeoutMs:1000,maxConcurrency:2,rpm:0,cooldownMs:100,retryStatuses:[502,503]},{id:'patient',name:'patient',baseURL:patient,protocol:'responses',models:['m'],timeoutMs:5000,firstOutputTimeoutMs:2000,maxConcurrency:2,rpm:0,cooldownMs:100,retryStatuses:[502,503]}],groups:[{id:'g',name:'g',alias:'pool',protocol:'responses',enabled:true,allowModelFallback:false,candidates:[{siteId:'short',model:'m'},{siteId:'patient',model:'m'}]}]};
 const app=await make(config);const response=await request(app);assert.equal(response.status,200);assert.match(await response.text(),/patient-ok/);assert.deepEqual(calls,['patient']);
 const log=app.state().runtime.logs[0];assert.equal(log.attempts[0].siteId,'short');assert.match(log.attempts[0].reason,/首输出等待超过 1 秒/);assert.equal(log.attempts[1].siteId,'short');assert.match(log.attempts[1].reason,/首输出等待超过 1 秒/);assert.equal(log.attempts[2].siteId,'patient');assert.equal(log.attempts[2].status,200);
}));
