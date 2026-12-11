import {readFile, writeFile, mkdir, rename} from 'node:fs/promises';
import path from 'node:path';

const DAY=86400000;
const counters=['calls','successes','errors','cancelled','inputTokens','outputTokens','cachedTokens','usageSamples','tpsSamples','tpsSum','firstOutputSamples','firstOutputSum','latencySamples','latencySum'];
const empty=()=>Object.fromEntries(counters.map(k=>[k,0]));
const dayOf=time=>new Date(time).toISOString().slice(0,10);
const number=value=>typeof value==='number' && Number.isFinite(value) && value>=0?value:null;
function view(value) {
  const {tpsSum,firstOutputSamples,firstOutputSum,latencySamples,latencySum,...result}=value;
  return {...result,tps:value.tpsSamples?tpsSum/value.tpsSamples:null,avgFirstOutputMs:firstOutputSamples?firstOutputSum/firstOutputSamples:null,avgLatencyMs:latencySamples?latencySum/latencySamples:null,active:Math.max(0,value.calls-value.successes-value.errors-value.cancelled),errorRate:value.successes+value.errors?value.errors/(value.successes+value.errors):0};
}

// Only numeric metadata is retained. Streams are sampled as their consumer reads them.
export async function createMetrics({dataDir,now=Date.now}={}) {
  const file=path.join(dataDir,'metrics.json');
  let startedAt=new Date(now()).toISOString(),persistenceError=null,saving=Promise.resolve(),persistenceBlocked=false;
  const buckets=new Map(); const responses=new WeakMap();
  const prune=()=>{const cutoff=dayOf(now()-29*DAY);for(const [key,row] of buckets)if(row.day<cutoff)buckets.delete(key);};
  try {
    const saved=JSON.parse(await readFile(file,'utf8'));
    if(saved.version!==1 || !Array.isArray(saved.rows) || !Number.isFinite(Date.parse(saved.startedAt))) throw new Error('Invalid metrics file');
    startedAt=saved.startedAt;
    for(const row of saved.rows) {
      if(!/^\d{4}-\d{2}-\d{2}$/.test(row.day) || !['siteId','model','kind'].every(k=>typeof row[k]==='string') || !counters.every(k=>number(row[k])!==null)) throw new Error('Invalid metrics row');
      row.cancelled+=Math.max(0,row.calls-row.successes-row.errors-row.cancelled);
      buckets.set(JSON.stringify([row.day,row.siteId,row.model,row.kind]),row);
    }
    prune();
  } catch(error) {buckets.clear();if(error.code!=='ENOENT'){persistenceError='统计文件无法读取；已停止保存以保留原文件';persistenceBlocked=true;}}
  function persist() {
    if(persistenceBlocked)return saving;
    // Build the snapshot inside the serialized operation so an older save can never overwrite a newer one.
    saving=saving.catch(()=>{}).then(async()=>{
      try {prune();await mkdir(dataDir,{recursive:true});const tmp=file+'.tmp';await writeFile(tmp,JSON.stringify({version:1,startedAt,rows:[...buckets.values()]}),'utf8');await rename(tmp,file);persistenceError=null;}
      catch {persistenceError='统计文件无法保存';}
    });
    return saving;
  }
  function begin({siteId,model,kind='relay',stream=false,protocol='responses',clientSignal}) {
    const start=now(),day=dayOf(start),key=JSON.stringify([day,siteId,model,kind]);
    if(!buckets.has(key))buckets.set(key,{day,siteId,model,kind,...empty()});
    const row=buckets.get(key);row.calls++;persist();
    let first=null,ended=null,outcome=null,usage=null,tpsValue=null,decoder=new TextDecoder(),pending='',parseFailed=false,completed=false,semanticError=false,httpError=false;
    function applyOutcome(next) {if(outcome===next)return;if(outcome)row[outcome]--;outcome=next;row[next]++;}
    function finish(next) {
      if(ended!==null) {if(next==='errors' && outcome==='successes'){applyOutcome(next);if(tpsValue!==null){row.tpsSamples--;row.tpsSum-=tpsValue;tpsValue=null;}persist();}return;}
      ended=now();clientSignal?.removeEventListener('abort',onAbort);
      applyOutcome(next);row.latencySamples++;row.latencySum+=Math.max(0,ended-start);
      if(first!==null){row.firstOutputSamples++;row.firstOutputSum+=Math.max(0,first-start);}
      if(usage) {
        row.usageSamples++;row.inputTokens+=usage.input ?? 0;row.outputTokens+=usage.output ?? 0;row.cachedTokens+=usage.cached ?? 0;
        if(next==='successes' && stream && first!==null && ended>first && usage.output!==null){tpsValue=usage.output/((ended-first)/1000);row.tpsSamples++;row.tpsSum+=tpsValue;}
      }
      persist();
    }
    const onAbort=()=>finish(httpError?'errors':'cancelled');
    clientSignal?.addEventListener('abort',onAbort,{once:true});
    function observe(value,eventName) {
      const type=value.type || eventName;
      if(value.error || value.response?.error || type==='error' || type==='response.failed' || value.status==='failed' || value.response?.status==='failed') semanticError=true;
      const raw=value.usage ?? value.response?.usage;
      if(raw && typeof raw==='object') {
        const input=number(raw.input_tokens ?? raw.prompt_tokens),output=number(raw.output_tokens ?? raw.completion_tokens),cached=number(raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cached_tokens);
        if(input!==null || output!==null || cached!==null)usage={input,output,cached};
      }
      if(!stream)return;
      const responseDelta=['response.output_text.delta','response.reasoning_text.delta','response.reasoning_summary_text.delta','response.function_call_arguments.delta'].includes(type) && typeof value.delta==='string' && value.delta.length>0;
      const chatDelta=value.choices?.some(c=>{const d=c.delta;return d && ((typeof d.content==='string' && d.content.length>0) || (typeof d.reasoning_content==='string' && d.reasoning_content.length>0) || (typeof d.reasoning==='string' && d.reasoning.length>0) || d.tool_calls?.some(t=>typeof t.function?.arguments==='string' && t.function.arguments.length>0));});
      if(first===null && (responseDelta || chatDelta))first=now();
      if(['response.completed','response.incomplete'].includes(type))completed=true;
    }
    function event(block) {
      const lines=block.split(/\r?\n/);const data=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
      if(!data)return;if(data==='[DONE]'){if(protocol==='chat')completed=true;return;}
      try {observe(JSON.parse(data),lines.find(l=>l.startsWith('event:'))?.slice(6).trim());}catch {parseFailed=true;}
    }
    function push(chunk) {
      if(parseFailed)return;
      pending+=decoder.decode(chunk,{stream:true});
      if(pending.length>(stream?1024*1024:32*1024*1024)){parseFailed=true;pending='';return;}
      if(stream){let match;while((match=/\r?\n\r?\n/.exec(pending))){event(pending.slice(0,match.index));pending=pending.slice(match.index+match[0].length);}}
    }
    function eof() {
      try {
        pending+=decoder.decode();
        if(stream){if(pending.trim())event(pending);if(!completed)semanticError=true;}
        else {const value=JSON.parse(pending);observe(value);if(protocol==='chat'?!Array.isArray(value.choices):!Array.isArray(value.output))semanticError=true;}
      } catch {parseFailed=true;}
      pending='';finish(httpError || semanticError || parseFailed?'errors':'successes');
    }
    return {
      error(){finish(clientSignal?.aborted && !httpError?'cancelled':'errors');},
      wrap(response) {
        httpError=!response.ok;
        if(!response.body){finish(httpError?'errors':'successes');return response;}
        const reader=response.body.getReader();
        const body=new ReadableStream({
          async pull(controller) {
            try {const item=await reader.read();if(item.done){eof();reader.releaseLock();controller.close();}else{try{push(item.value);}catch{}controller.enqueue(item.value);}}
            catch(error){finish(clientSignal?.aborted?'cancelled':'errors');try{reader.releaseLock();}catch{}controller.error(error);}
          },
          async cancel(reason){finish(httpError || semanticError || parseFailed?'errors':clientSignal?.aborted?'cancelled':'errors');try{return await reader.cancel(reason);}finally{reader.releaseLock();}},
        },{highWaterMark:0});
        const wrapped=new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});responses.set(wrapped,{error:()=>finish(clientSignal?.aborted && !httpError?'cancelled':'errors')});return wrapped;
      },
    };
  }
  return {
    begin,
    error(response){try{responses.get(response)?.error();}catch{}},
    flushMetrics: persist,
    snapshot(days=1) {
      prune();const cutoff=dayOf(now()-(days-1)*DAY),summary=empty(),rows=new Map(),daily=new Map();
      for(const row of buckets.values()) {
        if(row.day<cutoff)continue;
        const key=JSON.stringify([row.siteId,row.model,row.kind]);
        if(!rows.has(key))rows.set(key,{siteId:row.siteId,model:row.model,kind:row.kind,...empty()});
        if(!daily.has(row.day))daily.set(row.day,{day:row.day,...empty()});
        for(const k of counters){summary[k]+=row[k];rows.get(key)[k]+=row[k];daily.get(row.day)[k]+=row[k];}
      }
      return {startedAt,persistenceError,timeZone:'UTC',summary:view(summary),rows:[...rows.values()].map(view).sort((a,b)=>b.calls-a.calls || a.siteId.localeCompare(b.siteId) || a.model.localeCompare(b.model) || a.kind.localeCompare(b.kind)),daily:[...daily.values()].map(view).sort((a,b)=>a.day.localeCompare(b.day))};
    },
  };
}
