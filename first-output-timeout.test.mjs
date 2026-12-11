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
