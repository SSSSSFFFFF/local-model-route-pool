import http from 'node:http';
import {createRetry,retryAfterMs} from './retry.mjs';
import {readFile, writeFile, mkdir, rename} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {importDshSites, resolveSiteAuth, resolveCredential} from './dsh-import.mjs';
import {createContinuation, isTurnLimit} from './continuation.mjs';
import {createMetrics} from './metrics.mjs';
import {createAdaptiveRouter} from './adaptive.mjs';
import {turnIdentity} from './turn-routing.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const defaultDataDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'ModelRoutePool');
const secretHeader = /authorization|api[-_]?key|token|secret|cookie/i;
const protocols = new Set(['responses', 'chat']);
const safeOverrides = new Set(['store','max_output_tokens','max_tokens','max_completion_tokens','temperature','top_p','service_tier','reasoning','reasoning_effort','parallel_tool_calls','verbosity']);
const HttpError = class extends Error {constructor(status, message) {super(message); this.status = status;}};
const maxModelRequestBytes = 64 * 1024 * 1024;
const int = (v, fallback, min, max) => {const n = Number(v ?? fallback); if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `数值应在 ${min} 到 ${max} 之间`); return n;};
const text = (v, max = 200) => {if (typeof v !== 'string' || v.length > max) throw new HttpError(400,'文本格式不正确'); return v.trim();};
const equal = (a,b) => {const x=Buffer.from(a || ''); const y=Buffer.from(b || ''); return x.length===y.length && timingSafeEqual(x,y);};

export function validateConfig(input) {
  if (!input || !Array.isArray(input.sites) || !Array.isArray(input.groups) || input.sites.length>200 || input.groups.length>100) throw new HttpError(400,'配置结构不正确');
  const ids = new Set();
  const sites = input.sites.map(s => {
    const id=text(s.id); if(!id || ids.has(id)) throw new HttpError(400,'站点 ID 不能为空或重复'); ids.add(id);
    let url; try {url=new URL(s.baseURL);} catch {throw new HttpError(400,'站点地址不正确');}
    if(!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new HttpError(400,'地址须为无账号和参数的 HTTP(S) 地址');
    if(!protocols.has(s.protocol)) throw new HttpError(400,'不支持的协议');
    const headers={};
    for(const [k,v] of Object.entries(s.headers || {})) {
      if(secretHeader.test(k) || /host|content-length|connection|transfer-encoding/i.test(k) || !/^[\w-]+$/.test(k)) throw new HttpError(400,'敏感请求头请使用 DSH 凭据引用，不能保存在站点配置');
      if(typeof v!=='string' || /[\r\n]/.test(v) || v.length>1000) throw new HttpError(400,'请求头格式不正确'); headers[k]=v;
    }
    const bodyOverrides={}; for(const [k,v] of Object.entries(s.bodyOverrides || {})) {if(!safeOverrides.has(k)) throw new HttpError(400,`不允许覆盖字段 ${k}`); bodyOverrides[k]=v;}
    if(!Array.isArray(s.models) || s.models.length>500) throw new HttpError(400,'模型列表不正确');
    const models=[...new Set(s.models.map(m=>text(m)))].filter(Boolean);
    const statuses=(s.retryStatuses || [401,403,408,429,500,502,503,504]).map(n=>int(n,500,400,599));
    return {id,name:text(s.name)||id,baseURL:url.href.replace(/\/$/,''),protocol:s.protocol,enabled:s.enabled!==false,models,
      credentialRef:text(s.credentialRef || ''),sourceProviderId:text(s.sourceProviderId || ''),headers,bodyOverrides,
      timeoutMs:int(s.timeoutMs,60000,1000,300000),firstOutputTimeoutMs:int(s.firstOutputTimeoutMs,90000,1000,300000),autoContinue:s.autoContinue===true,maxConcurrency:int(s.maxConcurrency,10,1,64),rpm:int(s.rpm,0,0,100000),retryStatuses:statuses};
  });
  const aliases=new Set(); const gids=new Set();
  const groups=input.groups.map(g=>{
    const id=text(g.id); const alias=text(g.alias);
    if(!id || gids.has(id) || !alias || aliases.has(alias)) throw new HttpError(400,'分组 ID 和模型别名不能为空或重复'); gids.add(id); aliases.add(alias);
    if(!Array.isArray(g.candidates) || g.candidates.length>32) throw new HttpError(400,'每组最多 32 条线路');
    const candidates=g.candidates.map(c=>({siteId:text(c.siteId),model:text(c.model)}));
    let protocol; let firstModel;
    for(const c of candidates) {
      const s=sites.find(s=>s.id===c.siteId); if(!s || !s.models.includes(c.model)) throw new HttpError(400,'分组引用的站点或模型不存在');
      if(protocol && protocol!==s.protocol) throw new HttpError(400,'一个分组内的线路必须使用相同协议'); protocol=s.protocol;
      if(!g.allowModelFallback && firstModel && firstModel!==c.model) throw new HttpError(400,'不同模型需要先开启跨模型备用'); firstModel ||= c.model;
    }
    return {id,name:text(g.name)||alias,alias,retryMinutes:int(g.retryMinutes,10,0,60),enabled:g.enabled!==false,allowModelFallback:!!g.allowModelFallback,protocol:protocol || g.protocol || 'responses',candidates};
  });
  return {sites,groups};
}

async function jsonBody(req, limit=16*1024*1024) {
  const chunks=[]; let size=0;
  for await(const chunk of req) {size+=chunk.length; if(size>limit) throw new HttpError(413,`请求过大（上限 ${Math.round(limit/1024/1024)} MiB）`); chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new HttpError(400,'请求不是有效 JSON');}
}
function send(res,status,data) {if(res.headersSent || res.destroyed) return; res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}); res.end(JSON.stringify(data));}
function joinEndpoint(base,protocol) {return `${base.replace(/\/$/,'')}/${protocol==='responses'?'responses':'chat/completions'}`;}

// Classify only documented codes. Never expose arbitrary upstream messages.
const knownCodes=new Set(['client_not_allowed','context_length_exceeded','invalid_request_error','session_turn_limit_exceeded','invalid_prompt','invalid_image','invalid_value','unsupported_parameter','invalid_tool_call','upstream_error','permission_denied','model_not_found','rate_limit_exceeded']);
function safeErrorCode(data){
  return [data?.error?.code,data?.code,data?.error?.type,data?.type].find(c=>knownCodes.has(c)) || '';
}
async function rejectionCode(response){
  if(![400,403].includes(response.status) || !response.body || response.bodyUsed)return '';
  const reader=response.body.getReader();const parts=[];let size=0;
  try {
    while(true){
      const {done,value}=await reader.read();if(done)break;
      size+=value.length;if(size>16384)return '';parts.push(value);
    }
    const data=JSON.parse(Buffer.concat(parts).toString('utf8'));
    return safeErrorCode(data);
  }catch{return '';}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}

function observeSse(protocol,onUsage) {
  const decoder=new TextDecoder(); let pending=''; let meaningful=false; let completed=false; let firstOutputAt=null;
  const toolCalls=new Map();
  function validateTool(item) {
    let args;
    try {args=JSON.parse(item.arguments);} catch {throw new HttpError(502,'上游工具调用参数不完整');}
    if(!args || typeof args!=='object' || Array.isArray(args) || !item.name || !item.call_id || (item.status && item.status!=='completed')) throw new HttpError(502,'上游工具调用未完成');
  }
  function observeTool(value,type) {
    const item=value.item;
    const key=value.item_id ?? item?.id ?? `index:${value.output_index}`;
    if(type==='response.output_item.added' && item?.type==='function_call') toolCalls.set(key,{done:false});
    if(type==='response.function_call_arguments.delta' && !toolCalls.has(key)) toolCalls.set(key,{done:false});
    if(type==='response.output_item.done' && item?.type==='function_call') {
      validateTool(item);
      toolCalls.set(key,{done:true});
    }
    if(['response.completed','response.incomplete'].includes(type)) {
      for(const output of value.response?.output || []) if(output.type==='function_call') validateTool(output);
      if([...toolCalls.values()].some(call=>!call.done)) throw new HttpError(502,'上游工具调用未完成就结束');
    }
  }
  return {
    get ready(){return meaningful || completed;},
    get firstOutputAt(){return firstOutputAt;},
    push(chunk){
      pending+=decoder.decode(chunk,{stream:true});
      if(pending.length>1024*1024) throw new HttpError(502,'上游 SSE 事件过大');
      let match;
      while((match=/\r?\n\r?\n/.exec(pending))) {
        const event=pending.slice(0,match.index); pending=pending.slice(match.index+match[0].length);
        const data=event.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
        const eventName=event.split(/\r?\n/).find(l=>l.startsWith('event:'))?.slice(6).trim();
        if(!data) continue;
        if(data==='[DONE]'){if(protocol==='chat')completed=true;continue;}
        let value; try{value=JSON.parse(data);}catch{throw new HttpError(502,'上游 SSE 数据无效');}
        const type=value.type || eventName;
        if(value.error || value.response?.error || ['error','response.failed'].includes(type) || value.response?.status==='failed') {
          const code=safeErrorCode(value.response)||safeErrorCode(value);
          throw Object.assign(new HttpError(502,'上游流返回错误'+(code?' · '+code:'')),{streamCode:code});
        }
        if(type==='response.completed')onUsage?.(value.response?.usage);
        if(protocol==='responses') {
          observeTool(value,type);
          if(['response.completed','response.incomplete'].includes(type)) completed=true;
          else if(type && !['response.created','response.in_progress','ping'].includes(type)) meaningful=true;
          if(['response.output_text.delta','response.reasoning_text.delta','response.reasoning_summary_text.delta','response.function_call_arguments.delta'].includes(type) && typeof value.delta==='string' && value.delta.length)firstOutputAt ??=Date.now();
        } else if(value.choices?.some(c=>c.delta?.content || c.delta?.tool_calls || c.delta?.reasoning_content || c.finish_reason)) {
          meaningful=true;
          if(value.choices.some(c=>{const d=c.delta;return d && ([d.content,d.reasoning_content,d.reasoning].some(x=>typeof x==='string'&&x.length) || d.tool_calls?.some(t=>typeof t.function?.arguments==='string'&&t.function.arguments.length));}))firstOutputAt ??=Date.now();
        }
      }
    },
    finish(){if(!completed)throw new HttpError(502,'上游流未完成就结束');},
  };
}

export async function createApp({dataDir=defaultDataDir,authResolver=resolveSiteAuth,importer=importDshSites,config:initialConfig,retryTiming,adminToken=randomBytes(32).toString('hex'),adaptiveRandom=Math.random}={}) {
  let config; const configFile=path.join(dataDir,'config.json');
  if(initialConfig) config=validateConfig(initialConfig);
  else {
    try{config=validateConfig(JSON.parse(await readFile(configFile,'utf8')));}catch(e){if(e.code!=='ENOENT') throw new Error('配置无法读取，请检查本地 config.json；未覆盖原文件'); config={sites:[],groups:[]};}
  }
  let activeRelays=0;
  const states=new Map(); const pendingRelays=new Map(); const logs=[]; let saving=Promise.resolve();
  const continuation=createContinuation();
  const adaptive=createAdaptiveRouter({random:adaptiveRandom,windowSize:50,persistenceFile:path.join(dataDir,'adaptive.json')});
  await adaptive.ready();
  const metrics=await createMetrics({dataDir});
  const runtimeFor=id=>{if(!states.has(id)) states.set(id,{active:0,requests:[],lastTest:null,successes:0,failures:0}); return states.get(id);};
  const record=row=>{logs.unshift({time:new Date().toISOString(),...row}); if(logs.length>1000) logs.pop();};
  const state=()=>({config,runtime:{activeRelays,sites:Object.fromEntries([...states].map(([id,s])=>[id,{active:s.active,lastTest:s.lastTest,successes:s.successes,failures:s.failures}])),pending:Array.from(pendingRelays.values()).reverse(),logs},routing:{turnAffinity:{enabled:true,version:1},retry:{attemptsPerRoute:2,defaultMinutes:10,heartbeatMs:15000},adaptive:adaptive.snapshot(config.groups.flatMap(g=>g.candidates)),persistenceError:adaptive.persistenceError},connection:{baseURL:`http://127.0.0.1:${server.address()?.port || 43127}/v1`,credentialConfigured:false}});
  async function save(next) {
    const checked=validateConfig(next);
    const task=saving.catch(()=>{}).then(async()=>{await mkdir(dataDir,{recursive:true}); const tmp=configFile+'.tmp'; await writeFile(tmp,JSON.stringify(checked,null,2),'utf8'); await rename(tmp,configFile); config=checked;}); saving=task; await task;
  }
  function acquire(site) {
    const s=runtimeFor(site.id); const now=Date.now(); s.requests=s.requests.filter(t=>now-t<60000);
    if(!site.enabled) return {error:'站点已停用'};
    if(s.active>=site.maxConcurrency) return {error:'已达到并发上限'};
    if(site.rpm && s.requests.length>=site.rpm) return {error:'已达到每分钟请求上限'};
    s.active++; s.requests.push(now); let released=false;
    return {release:()=>{if(!released) {released=true; s.active--;}}};
  }
  async function upstream(site,model,body,signal,transportHeaders={},context={}) {
    const resolved=await authResolver(site);
    const headers=new Headers(resolved?.headers || {});
    if(site.credentialRef && !headers.has('Authorization')) {
      const key=await resolveCredential(site.credentialRef); if(!key) throw new HttpError(401,'凭据引用不可用'); headers.set('Authorization',`Bearer ${key}`);
    }
    for(const [k,v] of Object.entries(site.headers || {})) headers.set(k,v);
    for(const [k,v] of Object.entries(transportHeaders)) headers.set(k,v);
    headers.set('Content-Type','application/json'); headers.delete('Host'); headers.delete('Content-Length');
    // Never pass client cookies, authorization, or origin to an upstream.
    const payload=JSON.stringify({...body,...site.bodyOverrides,...(context.continued?{store:false}:{}),model});
    const sample=metrics.begin({siteId:site.id,model,protocol:site.protocol,stream:body.stream===true,...context});
    try {return sample.wrap(await fetch(joinEndpoint(site.baseURL,site.protocol),{method:'POST',headers,body:payload,signal,redirect:'error'}));}
    catch(error){sample.error();if(!signal.aborted || !context.clientSignal?.aborted)error.upstreamFailure=true;throw error;}
  }
  const penalizedStatus=status=>status===401 || status===403 || status===408 || status===429 || status>=500 && status<=599;
  function failed(site) {runtimeFor(site.id).failures++;}
  async function testSite(site,model,clientSignal) {
    if(!site.models.includes(model)) throw new HttpError(400,'该站点未配置此模型');
    const slot=acquire(site); if(slot.error) return {ok:false,status:429,latencyMs:0,error:slot.error};
    const start=Date.now(); let status=0; let response;
    try {
      const signal=AbortSignal.any([AbortSignal.timeout(site.timeoutMs),...(clientSignal?[clientSignal]:[])]);
      const body=site.protocol==='responses'?{input:'Reply OK.',max_output_tokens:16,store:false,stream:false}:{messages:[{role:'user',content:'Reply OK.'}],max_tokens:16,stream:false};
      response=await upstream(site,model,body,signal,{}, {kind:'test',clientSignal}); status=response.status;
      if(!response.ok) {await response.body?.cancel(); throw new HttpError(status,`上游返回 HTTP ${status}`);}
      const result=await boundedJson(response);
      if(result.error || result.status==='failed' || (site.protocol==='chat'?!Array.isArray(result.choices):!Array.isArray(result.output))) throw new HttpError(502,'上游返回失败或非预期数据');
      const summary={ok:true,status,latencyMs:Date.now()-start}; runtimeFor(site.id).lastTest=summary; return summary;
    } catch(e) {
      metrics.error(response);
      const summary={ok:false,status:e.status || status || 0,latencyMs:Date.now()-start,error:e instanceof HttpError?e.message:'连接失败或请求超时'}; runtimeFor(site.id).lastTest=summary; return summary;
    } finally {slot.release();}
  }
  async function boundedJson(response) {
    const chunks=[]; let size=0;
    for await(const chunk of response.body) {size+=chunk.length; if(size>32*1024*1024) throw new HttpError(502,'上游响应过大'); chunks.push(chunk);}
    try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new HttpError(502,'上游没有返回有效 JSON');}
  }
  async function relay(req,res,protocol) {
    if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415,'仅支持 JSON 请求');
    const body=await jsonBody(req,maxModelRequestBytes); const group=config.groups.find(g=>g.alias===body.model && g.enabled);
    if(!group) throw new HttpError(404,'模型分组不存在或已停用');
    if(group.protocol!==protocol) throw new HttpError(400,`此组使用 ${group.protocol==='responses'?'Responses':'Chat Completions'} 接口`);
    if(body.stream!==undefined && typeof body.stream!=='boolean') throw new HttpError(400,'stream 应为布尔值');
    const clientController=new AbortController(); res.on('close',()=>{if(!res.writableFinished) clientController.abort();});
    const requestId=randomBytes(6).toString('hex'); const attempts=[]; const started=Date.now(); let lastStatus=503,terminalStatus=null,terminalCode='';
    // A retry without a stable session key still needs the same reduced history.
    const checkpoints=new Map();
    const affinity=body.prompt_cache_key || req.headers['session-id'] || req.headers['session_id'] || req.headers['x-session-id'] || req.headers['x-session-affinity'];
    const sessionKey=adaptive.sessionKey(affinity?`${group.id}\0${protocol}\0${affinity}`:null);
    const opaque=!!(body.previous_response_id || body.conversation || Array.isArray(body.input)&&body.input.some(item=>item?.type==='item_reference'));
    const turn=affinity&&!opaque?turnIdentity(body,req.headers,protocol):null;
    const turnKey=turn===null?null:adaptive.sessionKey(`${group.id}\0${protocol}\0${affinity}\0turn\0${turn}`);
    const turnPin=adaptive.pinned(turnKey);
    const pinned=opaque?adaptive.pinned(sessionKey):null;
    const pinnedCandidate=pinned?group.candidates.find(c=>c.siteId===pinned.siteId&&c.model===pinned.model):null;
    const weighted=opaque?[]:adaptive.order(group.candidates);
    const turnCandidate=turnPin?weighted.find(c=>c.siteId===turnPin.siteId&&c.model===turnPin.model):null;
    const routeCandidates=opaque?(pinnedCandidate?[pinnedCandidate]:pinned?[]:group.candidates.slice(0,1)):turnCandidate?[turnCandidate,...weighted.filter(c=>c!==turnCandidate)]:weighted;
    const retry=createRetry({minutes:group.retryMinutes,client:clientController.signal,res,stream:body.stream,protocol,requestId,started},retryTiming);
    // Keep retry history visible even if the caller disconnects during backoff.
    const log={id:requestId,alias:group.alias,startedAt:new Date(started).toISOString(),pending:true,attempts};
    pendingRelays.set(requestId,log);
    const finishLog=fields=>{
      pendingRelays.delete(requestId);
      record({id:requestId,alias:group.alias,latencyMs:Date.now()-started,attempts,...fields});
    };
    activeRelays++;
    try {
      routes: for(const {candidate,wait} of retry.routes(routeCandidates)) {
        if(wait)await wait;
        if(retry.signal.aborted || retry.expired || !config.groups.includes(group))break;
        const site=config.sites.find(s=>s.id===candidate.siteId); if(!site) continue;
        const deadline=Date.now()+site.timeoutMs;
        let waiting;
        while((waiting=continuation.waitIfBusy(site,body,req.headers,retry.signal,deadline))) {
          const ready=await waiting;
          if(clientController.signal.aborted)return;
          if(retry.signal.aborted || retry.expired)break routes;
          if(!ready || !config.sites.includes(site)) {
            if(!ready)retry.failed({busy:true});
            attempts.push({siteId:site.id,model:candidate.model,status:0,skipped:true,reason:'会话等待已满、超时或站点配置变更'});
            continue routes;
          }
        }
        const slot=acquire(site);
        if(slot.error) {
          attempts.push({siteId:site.id,model:candidate.model,status:0,reason:slot.error,skipped:true});
          if(site.enabled)retry.failed({busy:true});
          continue;
        }
        // Reserve before the first await so concurrent calls in this turn see the same route.
        adaptive.pin(turnKey,site.id,candidate.model);
        const stepStart=Date.now(); let upstreamStatus=0; let committed=false; let upstreamStreamError=false; let firstOutputTimedOut=false;let siteTimedOut=false;
        const controller=new AbortController(); const timer=setTimeout(()=>{siteTimedOut=true;controller.abort();},site.timeoutMs);
        const firstOutputLimit=Math.min(site.firstOutputTimeoutMs,site.timeoutMs);
        const signal=AbortSignal.any([controller.signal,retry.signal]);
        let firstOutputTimer=null;
        const startFirstOutput=()=>{
          signal.throwIfAborted();
          if(body.stream) firstOutputTimer=setTimeout(()=>{firstOutputTimedOut=true;controller.abort();},firstOutputLimit);
        };
        let continuationRequest; let response; let firstOutputMs=null;let receivedUpstream=false;
        try {
          continuationRequest=continuation.open(site,body,req.headers);
          const extraRequest=()=>{
            const state=runtimeFor(site.id);const now=Date.now();state.requests=state.requests.filter(time=>now-time<60000);
            if(site.rpm && state.requests.length>=site.rpm) throw new HttpError(429,'自动接续达到每分钟请求上限');
            state.requests.push(now);
          };
          const recover=async reason=>{
            clearTimeout(firstOutputTimer);
            signal.throwIfAborted();
            const summaryStart=Date.now();
            const budget=Math.min(90000,Math.max(1,Math.floor((site.timeoutMs-(summaryStart-stepStart))/2)));
            const timeout=AbortSignal.timeout(budget);
            const summarySignal=AbortSignal.any([signal,timeout]);
            const summarize=async summaryBody=>{
              extraRequest();
              const summaryHeaders=Object.fromEntries(['session_id','x-session-id','x-session-affinity','x-client-request-id'].map(name=>[name,summaryBody.prompt_cache_key]));
              const response=await upstream({...site,bodyOverrides:{}},candidate.model,summaryBody,summarySignal,summaryHeaders,{kind:'summary',clientSignal:clientController.signal});
              if(!response.ok) {const status=response.status;
                const streamCode=await rejectionCode(response);
                if(!response.bodyUsed)await response.body?.cancel();
                throw Object.assign(new HttpError(502,'自动接续的摘要请求失败（HTTP '+status+(streamCode?' · '+streamCode:'')+'）'),
                  {streamCode,upstreamFailure:penalizedStatus(status),upstreamHttpStatus:status,retryAfterMs:retryAfterMs(response.headers.get('retry-after'))});}
              return boundedJson(response);
            };
            try {
              const prepared=await continuationRequest.compact(summarize);
              attempts.push({siteId:site.id,model:candidate.model,status:200,latencyMs:Date.now()-summaryStart,reason:`自动摘要接续：${reason}`});
              return prepared;
            } catch(error) {
              signal.throwIfAborted();
              const status=timeout.aborted?504:error.upstreamHttpStatus??error.status;
              const transient=error.upstreamHttpStatus!==undefined
                ? error.upstreamHttpStatus===408 || error.upstreamHttpStatus>=500
                : timeout.aborted || error.upstreamFailure;
              if(!transient || opaque || routeCandidates.length!==1) {
                if(timeout.aborted) throw Object.assign(new HttpError(504,'自动摘要超时'),{upstreamFailure:true});
                throw error;
              }
              const prepared=continuationRequest.resumeAfterFailure();
              attempts.push({siteId:site.id,model:candidate.model,status,latencyMs:Date.now()-summaryStart,reason:(timeout.aborted?'自动摘要超时':'自动摘要失败')+(prepared.localExcerpt?'，使用本地摘录接续':'，保留历史接续')});
              return prepared;
            }
          };
          const compact=async reason=>{
            const result=await recover(reason);
            checkpoints.set(site,result);
            return result;
          };
          const previous=checkpoints.get(site);
          const reason=!previous && continuationRequest?.reason;
          let prepared=previous ?? (reason?await compact(reason):(continuationRequest?.apply() || {body,headers:{}}));
          const canCompact=()=>!checkpoints.has(site) && continuationRequest?.canCompact;
          // Preserve only session fields already present in the outgoing request body.
          const cacheKey=prepared.body.prompt_cache_key;
          if(protocol==='responses' && typeof cacheKey==='string' && /^[A-Za-z0-9._:-]{1,128}$/.test(cacheKey)) {
            for(const name of ['session-id','x-client-request-id']) {
              if(req.headers[name]===cacheKey)prepared.headers[name]??=cacheKey;
            }
          }
          startFirstOutput();
          continuationRequest?.attempted();
          const forward=async()=>{
            const outgoing=prepared.headers;
            response=await upstream(site,candidate.model,prepared.body,signal,outgoing,{kind:'relay',continued:prepared.body!==body,clientSignal:clientController.signal});
            upstreamStatus=response.status;receivedUpstream=true;
          };
          await forward();
          let code=await rejectionCode(response);
          if(response.status===400 && canCompact() && (isTurnLimit({code}) || code==='context_length_exceeded')) {
            const reason=isTurnLimit({code})?'上游会话已触顶':'上游上下文已超限';
            attempts.push({siteId:site.id,model:candidate.model,status:400,reason:reason+'，尝试摘要接续'});
            prepared=await compact(reason);
            startFirstOutput();
            extraRequest();continuationRequest.attempted();
            await forward();
            code=await rejectionCode(response);
          }
          if(!response.ok) {
            await response.body?.cancel();
            lastStatus=response.status;
            const penalize=penalizedStatus(response.status);if(penalize)failed(site);adaptive.record(site.id,candidate.model,{success:false,latencyMs:Date.now()-stepStart,penalize});if(penalize)adaptive.forget(sessionKey,site.id,candidate.model);
            adaptive.forget(turnKey,site.id,candidate.model);
            attempts.push({siteId:site.id,model:candidate.model,status:response.status,latencyMs:Date.now()-stepStart,reason:`HTTP ${response.status}`+(code?' · '+code:'')});
            // Retry rules belong to each site. A non-retryable request failure ends the attempt chain.
            if(!site.retryStatuses.includes(response.status) || code==='client_not_allowed' || code==='permission_denied' ||
               (continuationRequest && (isTurnLimit({code}) || code==='context_length_exceeded'))){
              terminalStatus=response.status;terminalCode=code;break routes;
            }
            retry.failed({status:response.status,after:retryAfterMs(response.headers.get('retry-after'))});
            continue;
          }
          // A limit can also arrive in an SSE error before any output is sent.
          while(body.stream) {
            if(!response.headers.get('content-type')?.includes('text/event-stream')) {await response.body?.cancel(); throw new HttpError(502,'上游未返回 SSE 流');}
            const reader=response.body.getReader();
            const observer=observeSse(protocol,usage=>continuationRequest?.recordUsage(usage)); let prefix=Buffer.alloc(0);
            try {
              while(!observer.ready) {
                const item=await reader.read();
                if(item.done) {observer.finish();break;}
                prefix=Buffer.concat([prefix,Buffer.from(item.value)]);
                if(prefix.length>1024*1024) throw new HttpError(502,'上游准备事件过多');
                observer.push(item.value);
              }
              signal.throwIfAborted();
              clearTimeout(firstOutputTimer);firstOutputTimer=null;
              firstOutputMs=observer.firstOutputAt===null?null:Math.max(0,observer.firstOutputAt-stepStart);
            } catch(e) {
              await reader.cancel().catch(()=>{});reader.releaseLock();
              if(observer.ready || !canCompact() || !['context_length_exceeded','session_turn_limit_exceeded'].includes(e.streamCode))throw e;
              metrics.error(response);
              attempts.push({siteId:site.id,model:candidate.model,status:502,reason:e.message});
              prepared=await compact(e.streamCode==='context_length_exceeded'?'上游上下文已超限':'上游会话已触顶');
              startFirstOutput();
              extraRequest();continuationRequest.attempted();
              await forward();
              if(!response.ok){
                const rejection=await rejectionCode(response);
                if(!response.bodyUsed)await response.body?.cancel();
                throw Object.assign(new HttpError(response.status,'HTTP '+response.status+(rejection?' · '+rejection:'')),{upstreamHttpStatus:response.status,streamCode:rejection});
              }
              continue;
            }
            retry.stop();
            retry.headers();
            committed=true;
            const stream=Readable.from((async function*(){try{yield prefix; while(true){const item=await reader.read();if(item.done){observer.finish();break;} observer.push(item.value);firstOutputMs=observer.firstOutputAt===null?null:Math.max(0,observer.firstOutputAt-stepStart);yield item.value;}}catch(e){if(!clientController.signal.aborted)upstreamStreamError=true;throw e;}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}})());
            await pipeline(stream,res,{signal});
            break;
          }
          if(!body.stream) {
            const result=await boundedJson(response);
            if(result.error || result.status==='failed' || (protocol==='chat'?!Array.isArray(result.choices):!Array.isArray(result.output))) throw new HttpError(502,'上游返回失败或非预期数据');
            signal.throwIfAborted();
            continuationRequest?.recordUsage(result.usage);
            committed=true; send(res,200,result);
          }
          runtimeFor(site.id).successes++; runtimeFor(site.id).coolUntil=0;
          adaptive.record(site.id,candidate.model,{success:true,latencyMs:Date.now()-stepStart,firstOutputMs});adaptive.pin(sessionKey,site.id,candidate.model);adaptive.pin(turnKey,site.id,candidate.model);
          attempts.push({siteId:site.id,model:candidate.model,status:200,latencyMs:Date.now()-stepStart,reason:'成功'});
          finishLog({ok:true,siteId:site.id,model:candidate.model}); return;
        } catch(e) {
          if(firstOutputTimedOut) e=new HttpError(504,`首输出等待超过 ${Math.round(firstOutputLimit/1000)} 秒`);
          metrics.error(response);
          if(clientController.signal.aborted && !upstreamStreamError && !siteTimedOut) {
            attempts.push({siteId:site.id,model:candidate.model,status:0,cancelled:true,latencyMs:Date.now()-stepStart,reason:'客户端已断开，停止转发'});
            return;
          }
          if(retry.signal.aborted && !committed) {
            attempts.push({siteId:site.id,model:candidate.model,status:504,latencyMs:Date.now()-stepStart,reason:'自动重试时间已用完'});
            lastStatus=504;break routes;
          }
          lastStatus=e.upstreamHttpStatus ?? (e.status || 502);
          const penalize=siteTimedOut || firstOutputTimedOut || (e.upstreamHttpStatus!==undefined?penalizedStatus(e.upstreamHttpStatus):!!e.upstreamFailure || receivedUpstream && upstreamStatus<400 && !e.continuation);if(penalize)failed(site);adaptive.record(site.id,candidate.model,{success:false,latencyMs:Date.now()-stepStart,penalize});if(penalize)adaptive.forget(sessionKey,site.id,candidate.model);
          adaptive.forget(turnKey,site.id,candidate.model);
          attempts.push({siteId:site.id,model:candidate.model,status:e.status || 0,latencyMs:Date.now()-stepStart,reason:committed?(e instanceof HttpError?`${e.message}，未重发`:'输出中断，未重发'):(e instanceof HttpError || e.continuation?e.message:'连接失败或请求超时')});
          if(committed) {finishLog({ok:false}); if(!res.destroyed)res.destroy(); return;}
          if(['permission_denied','client_not_allowed'].includes(e.streamCode)){
            terminalStatus=403;terminalCode=e.streamCode;break routes;
          }
          if(continuationRequest && ['context_length_exceeded','session_turn_limit_exceeded'].includes(e.streamCode)){
            terminalStatus=400;terminalCode=e.streamCode;break routes;
          }
          if(e.upstreamHttpStatus && !site.retryStatuses.includes(e.upstreamHttpStatus)) {
            terminalStatus=e.upstreamHttpStatus;break routes;
          }
          if(penalize) {
            // Malformed responses get the bounded second attempt, never a prolonged loop.
            const transient=firstOutputTimedOut || siteTimedOut || e.upstreamFailure || (receivedUpstream && !(e instanceof HttpError));
            retry.failed({status:e.upstreamHttpStatus ?? (transient?502:0),after:e.retryAfterMs});
          }
        } finally {clearTimeout(firstOutputTimer);continuationRequest?.close();clearTimeout(timer);slot.release();}
      }
      if(clientController.signal.aborted)return;
      finishLog({ok:false});
      if(terminalStatus!==null){
        const detail=terminalCode==='client_not_allowed'?'上游拒绝此客户端，请核对站点允许的接入方式':'已按本站策略停止重试';
        const message='上游线路拒绝请求（HTTP '+terminalStatus+(terminalCode?' · '+terminalCode:'')+'），'+detail;
        retry.finish(terminalStatus,{message,type:'upstream_rejected',request_id:requestId});
      }
      else if(opaque && routeCandidates.length===1 && attempts.some(a=>a.siteId===routeCandidates[0].siteId && a.status>=400 && a.status<=599))retry.finish(lastStatus,{message:`固定会话线路拒绝请求（HTTP ${lastStatus}），未跨站重试`,type:'pinned_upstream_rejected',request_id:requestId});
      else retry.finish(503,{message:retry.expired?'自动重试时间已用完':'当前分组没有可用线路，请查看管理页尝试记录',type:'route_pool_unavailable',request_id:requestId,last_upstream_status:lastStatus>=400&&lastStatus<=599?lastStatus:null});
    } finally {
      retry.stop();activeRelays--;
      if(pendingRelays.has(requestId))finishLog({ok:false,cancelled:clientController.signal.aborted});
    }
  }
  const server=http.createServer(async(req,res)=>{
    try {
      const url=new URL(req.url,'http://127.0.0.1');
      const port=server.address()?.port;
      const allowedHosts=new Set([`127.0.0.1:${port}`,`localhost:${port}`]);
      if(!allowedHosts.has(req.headers.host)) throw new HttpError(403,'无效主机');
      if(req.headers.origin && ![`http://127.0.0.1:${port}`,`http://localhost:${port}`].includes(req.headers.origin)) throw new HttpError(403,'拒绝跨站请求');
      if(req.headers['sec-fetch-site']==='cross-site') throw new HttpError(403,'拒绝跨站请求');
      res.setHeader('Referrer-Policy','no-referrer');
      if(url.pathname.startsWith('/api/')) {
        const sessionCookie=(req.headers.cookie || '').split(';').map(s=>s.trim()).find(s=>s.startsWith('route_pool_session='))?.slice('route_pool_session='.length);
        const authorized=equal(req.headers.authorization,`Bearer ${adminToken}`) || equal(sessionCookie,adminToken);
        if(req.headers['x-route-pool-ui']!=='1' || !authorized) throw new HttpError(401,'请重新打开管理页或刷新页面');
        if(req.method==='GET' && url.pathname==='/api/metrics') {const days=Number(url.searchParams.get('days') ?? 1);if(![1,7,30].includes(days))throw new HttpError(400,'days 应为 1、7 或 30');return send(res,200,metrics.snapshot(days));}
        if(req.method==='GET' && url.pathname==='/api/state') return send(res,200,state());
        if(req.method==='PUT' && url.pathname==='/api/config') {await save(await jsonBody(req,1024*1024)); return send(res,200,state());}
        if(req.method==='POST' && url.pathname==='/api/import-dsh') {
          await jsonBody(req,1024); const imported=await importer();
          const sites=[...config.sites]; let groups=[...config.groups];
          for(const raw of imported) {const index=sites.findIndex(s=>s.id===raw.id); if(index<0)sites.push(raw); else {const old=sites[index]; sites[index]={...raw,...old,models:raw.models,sourceProviderId:raw.sourceProviderId,credentialRef:raw.credentialRef};}}
          if(!groups.length) {
            const buckets=new Map(); for(const s of sites) for(const m of s.models) {if(/image|embedding|rerank|tts|whisper/i.test(m))continue; const key=`${s.protocol}:${m}`; if(!buckets.has(key))buckets.set(key,{id:`group-${buckets.size+1}`,name:m,alias:m,protocol:s.protocol,enabled:true,allowModelFallback:false,candidates:[]}); buckets.get(key).candidates.push({siteId:s.id,model:m});}
            const used=new Set(); groups=[...buckets.values()].map(g=>{if(used.has(g.alias))g.alias=`${g.alias}-${g.protocol}`;used.add(g.alias);return g;});
          }
          await save({sites,groups}); return send(res,200,state());
        }
        if(req.method==='POST' && url.pathname==='/api/test') {
          const body=await jsonBody(req,4096); const site=config.sites.find(s=>s.id===body.siteId); if(!site)throw new HttpError(404,'站点不存在');
          const controller=new AbortController(); res.on('close',()=>{if(!res.writableFinished)controller.abort();});
          const result=await testSite(site,body.model,controller.signal); return send(res,200,result);
        }
        throw new HttpError(404,'接口不存在');
      }
      if(url.pathname==='/v1/models' && req.method==='GET') return send(res,200,{object:'list',data:config.groups.filter(g=>g.enabled).map(g=>({id:g.alias,object:'model',owned_by:'local-route-pool'}))});
      if(req.method==='POST' && url.pathname==='/v1/responses') return await relay(req,res,'responses');
      if(req.method==='POST' && url.pathname==='/v1/chat/completions') return await relay(req,res,'chat');
      if(req.method==='GET' && (url.pathname==='/v1' || url.pathname==='/v1/')) {
        res.writeHead(302,{Location:'/', 'Cache-Control':'no-store'}); return res.end();
      }
      const assets={'/':'index.html','/app.js':'app.js','/style.css':'style.css'};
      if(req.method==='GET' && assets[url.pathname]) {
        const data=await readFile(path.join(root,'public',assets[url.pathname]));
        if(url.pathname==='/') res.setHeader('Set-Cookie',`route_pool_session=${adminToken}; HttpOnly; SameSite=Strict; Path=/api`);
        res.writeHead(200,{'Content-Type':url.pathname.endsWith('.js')?'text/javascript; charset=utf-8':url.pathname.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"}); return res.end(data);
      }
      throw new HttpError(404,'页面不存在');
    } catch(e) {send(res,e.status || 500,{error:e instanceof HttpError?e.message:'操作失败，请检查配置或服务状态'});}
  });
  // Complete metadata writes before notifying close callers (including test fixtures).
  const closeServer=server.close.bind(server);
  server.close=callback=>closeServer(error=>{void Promise.all([metrics.flushMetrics(),adaptive.flush()]).then(()=>callback?.(error));});
  server.requestTimeout=360000; server.headersTimeout=30000;
  return {server,adminToken,state,save,testSite,flushMetrics:metrics.flushMetrics,async listen(port=43127){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});return server.address();}};
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const app=await createApp(); const port=Number(process.env.MODEL_POOL_PORT || 43127); await app.listen(port);
    console.log(`模型线路池已启动：http://127.0.0.1:${port}（管理链接将自动打开）`);
    console.log(`配置目录：${defaultDataDir}；网关仅监听本机。`);
    if(!process.argv.includes('--no-open')) {
      const url=`http://127.0.0.1:${port}/`;
      if(process.platform==='win32') spawn('explorer.exe',[url],{detached:true,stdio:'ignore'}).unref();
      else console.log('当前系统不支持自动打开管理链接。');
    }
    const shutdown=()=>app.server.close(async()=>{await app.flushMetrics();process.exit(0);}); process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
  }catch {console.error('服务启动失败：请检查端口占用或配置文件。');process.exitCode=1;}
}
