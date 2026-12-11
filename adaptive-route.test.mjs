import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createApp} from './server.mjs';
const listen=s=>new Promise((resolve,reject)=>{s.once('error',reject);s.listen(0,'127.0.0.1',resolve);});
const endpoint=s=>`http://127.0.0.1:${s.address().port}/v1`;
const reply=(res,status)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(status===200?{id:'ok',output:[{type:'message',content:[{type:'output_text',text:'ok'}]}]}:{error:{message:'temporary upstream failure'}}));};
async function fixture(run){const dataDir=await mkdtemp(path.join(tmpdir(),'adaptive-route-'));const servers=[];let app;const mock=async handler=>{const server=http.createServer((req,res)=>handler(req,res));servers.push(server);await listen(server);return endpoint(server);};try{await run({mock,make:async(config,adaptiveRandom)=>{app=await createApp({dataDir,config,adminToken:'adaptive-test',adaptiveRandom,authResolver:async()=>({headers:{}})});servers.push(app.server);await app.listen(0);return app;}});}finally{if(app?.server.listening)await new Promise(resolve=>app.server.close(()=>resolve()));await Promise.all(servers.filter(s=>s!==app?.server).reverse().map(s=>new Promise(resolve=>{if(!s.listening)return resolve();s.close(()=>resolve());s.closeAllConnections?.();})));await rm(dataDir,{recursive:true,force:true});}}
const makeConfig=(a,b)=>({sites:[{id:'a',name:'a',baseURL:a,protocol:'responses',models:['m'],timeoutMs:3000,maxConcurrency:4,rpm:0,cooldownMs:0,retryStatuses:[502,503,504]},{id:'b',name:'b',baseURL:b,protocol:'responses',models:['m'],timeoutMs:3000,maxConcurrency:4,rpm:0,cooldownMs:0,retryStatuses:[502,503,504]}],groups:[{id:'g',name:'g',alias:'pool',protocol:'responses',enabled:true,allowModelFallback:false,candidates:[{siteId:'a',model:'m'},{siteId:'b',model:'m'}]}]});
async function call(app,body={}){return fetch(`http://127.0.0.1:${app.server.address().port}/v1/responses`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'pool',input:'hello',...body})});}

test('单请求串行：主站失败后备用成功；后续请求降低失败站的选择概率',async()=>fixture(async({mock,make})=>{
 let aCalls=0,bCalls=0,active=0,maxActive=0;
 const a=await mock(async(req,res)=>{aCalls++;active++;maxActive=Math.max(maxActive,active);req.resume();req.on('end',()=>{setTimeout(()=>{reply(res,502);active--;},10);});});
 const b=await mock(async(req,res)=>{bCalls++;active++;maxActive=Math.max(maxActive,active);req.resume();req.on('end',()=>{setTimeout(()=>{reply(res,200);active--;},10);});});
 const app=await make(makeConfig(a,b),()=>0.35);
 const one=await call(app);assert.equal(one.status,200);await one.json();assert.equal(aCalls,1);assert.equal(bCalls,1);assert.equal(maxActive,1);
 const two=await call(app);assert.equal(two.status,200);await two.json();assert.equal(aCalls,1,'recently failed site should be heavily demoted');assert.equal(bCalls,2);assert.equal(maxActive,1,'only one upstream may be active per user request');
}));

test('会话黏性：健康线路保持连续，失败后立即解除黏性',async()=>fixture(async({mock,make})=>{
 let aCalls=0,bCalls=0,failA=false;
 const a=await mock((req,res)=>{aCalls++;req.resume();req.on('end',()=>reply(res,failA?502:200));});
 const b=await mock((req,res)=>{bCalls++;req.resume();req.on('end',()=>reply(res,200));});
 const app=await make(makeConfig(a,b),()=>0);
 const body={prompt_cache_key:'same-session'};let r=await call(app,body);assert.equal(r.status,200);await r.json();assert.equal(aCalls,1);
 for(let i=0;i<3;i++){r=await call(app,body);assert.equal(r.status,200);await r.json();}assert.equal(aCalls,4);assert.equal(bCalls,0,'healthy conversation route stays sticky');
 failA=true;r=await call(app,body);assert.equal(r.status,200);await r.json();assert.equal(bCalls,1,'after a route error the conversation may move to backup');
}));

test('不透明响应句柄只尝试绑定站点，未知会话只尝试配置首站',async()=>fixture(async({mock,make})=>{
 let aCalls=0,bCalls=0;
 const a=await mock(async(req,res)=>{aCalls++;let body='';for await(const c of req)body+=c;const parsed=JSON.parse(body);reply(res,parsed.previous_response_id?502:200,parsed.previous_response_id?{error:{message:'handle belongs elsewhere'}}:{output:[],id:'resp_a'});});
 const b=await mock(async(req,res)=>{bCalls++;reply(res,200,{output:[],id:'resp_b'});});
 const app=await make(makeConfig(a,b),()=>0);
 const normal=await call(app,{input:[{role:'user',content:'hello'}],prompt_cache_key:'session-a'});assert.equal(normal.status,200);await normal.json();assert.equal(aCalls,1);
 const pinned=await call(app,{input:[{type:'item_reference',id:'item_1'}],previous_response_id:'resp_a',prompt_cache_key:'session-a'});assert.equal(pinned.status,502);await pinned.json();assert.equal(aCalls,2);assert.equal(bCalls,0);
 const unknown=await call(app,{input:[{type:'item_reference',id:'item_2'}],previous_response_id:'resp_unknown'});assert.equal(unknown.status,502);await unknown.json();assert.equal(aCalls,3);assert.equal(bCalls,0);
}));
