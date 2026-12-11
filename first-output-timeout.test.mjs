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

test('流式首输出超时在未向客户端提交前切换备用线路',async()=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'first-output-timeout-'));const servers=[];let app;let backupCalls=0;
 try{
  const slow=http.createServer((req,res)=>{req.resume();setTimeout(()=>{if(!res.destroyed){res.writeHead(200,{'content-type':'text/event-stream'});res.end(`data: {"type":"response.output_text.delta","delta":"late"}\n\ndata: {"type":"response.completed"}\n\n`);}},1500);});servers.push(slow);await listen(slow);
  const backup=http.createServer((req,res)=>{backupCalls++;req.resume();req.on('end',()=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(`data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed"}\n\n`);});});servers.push(backup);await listen(backup);
  const config={sites:[{id:'slow',name:'slow',baseURL:endpoint(slow),protocol:'responses',models:['upstream-model'],timeoutMs:3000,maxConcurrency:2,rpm:0,cooldownMs:100,retryStatuses:[502,503]}, {id:'backup',name:'backup',baseURL:endpoint(backup),protocol:'responses',models:['upstream-model'],timeoutMs:3000,maxConcurrency:2,rpm:0,cooldownMs:100,retryStatuses:[502,503]}],groups:[{id:'g',name:'g',alias:'pool',protocol:'responses',enabled:true,allowModelFallback:false,candidates:[{siteId:'slow',model:'upstream-model'},{siteId:'backup',model:'upstream-model'}]}]};
  app=await createApp({dataDir,config,adaptiveRandom:()=>0,firstOutputTimeoutMs:1000,authResolver:async()=>({headers:{}})});servers.push(app.server);await app.listen(0);
  const result=await fetch(`http://127.0.0.1:${app.server.address().port}/v1/responses`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'pool',input:'hello',stream:true})});assert.equal(result.status,200);assert.match(await result.text(),/"delta":"ok"/);for(let i=0;i<50&&!app.state().runtime.logs.length;i++)await new Promise(r=>setTimeout(r,5));const log=app.state().runtime.logs[0];assert.equal(backupCalls,1);assert.equal(log.ok,true);assert.match(log.attempts[0].reason,/首输出等待超过/);assert.equal(log.attempts[1].status,200);
 }finally{if(app?.server.listening)await new Promise(resolve=>app.server.close(()=>resolve()));await Promise.all(servers.filter(s=>s!==app?.server).reverse().map(close));await rm(dataDir,{recursive:true,force:true});}
});
