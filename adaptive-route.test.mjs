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
const timeContext=(turn,step)=>({role:'user',content:[{type:'input_text',text:`<system-reminder>\nTime sampled while preparing turn ${turn}, step ${step}: 2026-12-11T22:26:00+08:00[Asia/Shanghai]\n</system-reminder>`}]});

test('DSH同轮step变化仍保持，不同会话或轮次独立选路；禁用原站可换备用',async()=>fixture(async({mock,make})=>{
 const calls=[];let random=0;
 const a=await mock((req,res)=>{calls.push('a');req.resume();req.on('end',()=>reply(res,200));});
 const b=await mock((req,res)=>{calls.push('b');req.resume();req.on('end',()=>reply(res,200));});
 const config=makeConfig(a,b),app=await make(config,()=>random);
 const invoke=async(session,turn,step)=>{const r=await call(app,{prompt_cache_key:session,input:[{role:'user',content:`request ${turn}`},timeContext(turn,step)]});assert.equal(r.status,200);await r.json();};
 await invoke('s1',26,1);random=.999;await invoke('s1',26,3);await invoke('s2',26,3);await invoke('s1',27,1);
 assert.deepEqual(calls,['a','a','b','b']);
 config.sites[0].enabled=false;await app.save(config);await invoke('s1',26,4);assert.equal(calls.at(-1),'b');
}));

test('绑定站非重试HTTP拒绝仍停止，同轮后续请求可重新选路',async()=>fixture(async({mock,make})=>{
 let reject=false,random=0;const calls=[];
 const a=await mock((req,res)=>{calls.push('a');req.resume();req.on('end',()=>reply(res,reject?400:200));});
 const b=await mock((req,res)=>{calls.push('b');req.resume();req.on('end',()=>reply(res,200));});
 const app=await make(makeConfig(a,b),()=>random),body={prompt_cache_key:'s',input:[{role:'user',content:'q'}]};
 let r=await call(app,body);await r.json();reject=true;random=.999;r=await call(app,body);assert.equal(r.status,400);await r.json();assert.deepEqual(calls,['a','a']);
 r=await call(app,body);assert.equal(r.status,200);await r.json();assert.equal(calls.at(-1),'b');
}));

test('首请求未完成时同轮并发请求复用预留线路',async()=>fixture(async({mock,make})=>{
 let enter;const entered=new Promise(resolve=>{enter=resolve;});let release;const gate=new Promise(resolve=>{release=resolve;});const calls=[];let random=0;
 const a=await mock(async(req,res)=>{calls.push('a');req.resume();req.on('end',async()=>{enter();if(calls.length===2)release();await gate;reply(res,200);});});
 const b=await mock((req,res)=>{calls.push('b');release();req.resume();req.on('end',()=>reply(res,200));});
 const app=await make(makeConfig(a,b),()=>random),body={prompt_cache_key:'s',input:[{role:'user',content:'q'}]};
 const first=call(app,body);await entered;random=.999;const second=call(app,body);
 try{const results=await Promise.all([first,second]);for(const r of results){assert.equal(r.status,200);await r.json();}assert.deepEqual(calls,['a','a']);}finally{release();}
}));

async function call(app,body={}){return fetch(`http://127.0.0.1:${app.server.address().port}/v1/responses`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'pool',input:'hello',...body})});}

test('单请求串行：主站失败后备用成功；后续请求降低失败站的选择概率',async()=>fixture(async({mock,make})=>{
 let aCalls=0,bCalls=0,active=0,maxActive=0;
 const a=await mock(async(req,res)=>{aCalls++;active++;maxActive=Math.max(maxActive,active);req.resume();req.on('end',()=>{setTimeout(()=>{reply(res,502);active--;},10);});});
 const b=await mock(async(req,res)=>{bCalls++;active++;maxActive=Math.max(maxActive,active);req.resume();req.on('end',()=>{setTimeout(()=>{reply(res,200);active--;},10);});});
 const app=await make(makeConfig(a,b),()=>0.35);
 const one=await call(app);assert.equal(one.status,200);await one.json();assert.equal(aCalls,2);assert.equal(bCalls,1);assert.equal(maxActive,1);
 const two=await call(app);assert.equal(two.status,200);await two.json();assert.equal(aCalls,2,'recently failed site should be heavily demoted');assert.equal(bCalls,2);assert.equal(maxActive,1,'only one upstream may be active per user request');
}));

test('同轮工具步骤保持线路，失败后备用保持；新一轮重新按权重选路',async()=>fixture(async({mock,make})=>{
 let aCalls=0,bCalls=0,failA=false,random=0;
 const a=await mock((req,res)=>{aCalls++;req.resume();req.on('end',()=>reply(res,failA?502:200));});
 const b=await mock((req,res)=>{bCalls++;req.resume();req.on('end',()=>reply(res,200));});
 const app=await make(makeConfig(a,b),()=>random);
 const history=[{role:'user',content:'find cabinets'}];
 const body={prompt_cache_key:'same-session',input:history};let r=await call(app,body);assert.equal(r.status,200);await r.json();assert.equal(aCalls,1);
 random=.999;
 for(let i=0;i<3;i++){r=await call(app,{...body,input:[...history,{type:'function_call_output',call_id:'c',output:'guide'}]});assert.equal(r.status,200);await r.json();}assert.equal(aCalls,4);assert.equal(bCalls,0,'healthy turn ignores a different weighted winner');
 failA=true;r=await call(app,body);assert.equal(r.status,200);await r.json();assert.equal(bCalls,1,'route error moves to backup');
 failA=false;random=0;r=await call(app,body);await r.json();assert.equal(aCalls,6);assert.equal(bCalls,2,'backup stays selected after primary recovery');
 r=await call(app,{...body,input:[...history,{role:'assistant',content:'done'},{role:'user',content:'another request'}]});assert.equal(r.status,200);await r.json();assert.equal(aCalls,7,'new turn selects by weights again');
}));

test('不透明响应句柄只尝试绑定站点，未知会话只尝试配置首站',async()=>fixture(async({mock,make})=>{
 let aCalls=0,bCalls=0;
 const a=await mock(async(req,res)=>{aCalls++;let body='';for await(const c of req)body+=c;const parsed=JSON.parse(body);reply(res,parsed.previous_response_id?502:200,parsed.previous_response_id?{error:{message:'handle belongs elsewhere'}}:{output:[],id:'resp_a'});});
 const b=await mock(async(req,res)=>{bCalls++;reply(res,200,{output:[],id:'resp_b'});});
 const config=makeConfig(a,b);config.groups[0].retryMinutes=0;
 const app=await make(config,()=>0);
 const normal=await call(app,{input:[{role:'user',content:'hello'}],prompt_cache_key:'session-a'});assert.equal(normal.status,200);await normal.json();assert.equal(aCalls,1);
 const pinned=await call(app,{input:[{type:'item_reference',id:'item_1'}],previous_response_id:'resp_a',prompt_cache_key:'session-a'});assert.equal(pinned.status,502);await pinned.json();assert.equal(aCalls,3);assert.equal(bCalls,0);
 const unknown=await call(app,{input:[{type:'item_reference',id:'item_2'}],previous_response_id:'resp_unknown'});assert.equal(unknown.status,502);await unknown.json();assert.equal(aCalls,5);assert.equal(bCalls,0);
}));


test('首次HTTP失败原站重试成功，同轮保持且不调用备用',async()=>fixture(async({mock,make})=>{
 const calls=[];let random=0;
 const a=await mock((req,res)=>{calls.push('a');req.resume();req.on('end',()=>reply(res,calls.length===1?502:200));});
 const b=await mock((req,res)=>{calls.push('b');req.resume();req.on('end',()=>reply(res,200));});
 const config=makeConfig(a,b);config.sites[0].cooldownMs=60000;
 const app=await make(config,()=>random),body={prompt_cache_key:'s',input:[{role:'user',content:'q'}]};
 let r=await call(app,body);assert.equal(r.status,200);await r.json();random=.999;
 r=await call(app,body);assert.equal(r.status,200);await r.json();assert.deepEqual(calls,['a','a','a']);
 assert.equal(app.state().runtime.sites.a.coolUntil,undefined);
 assert.equal(app.state().routing.retry.attemptsPerRoute,2);
}));

test('连接失败先原站重试，连续两次失败后换备用',async()=>fixture(async({mock,make})=>{
 const calls=[];
 const a=await mock((req,res)=>{calls.push('a');req.socket.destroy();});
 const b=await mock((req,res)=>{calls.push('b');req.resume();req.on('end',()=>reply(res,200));});
 const app=await make(makeConfig(a,b),()=>0);const r=await call(app);assert.equal(r.status,200);await r.json();assert.deepEqual(calls,['a','a','b']);
}));
