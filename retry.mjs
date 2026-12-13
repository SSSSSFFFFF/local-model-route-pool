import {setTimeout as delay} from 'node:timers/promises';

export const backoffMs=[3000,5000,10000,20000,30000];
export function retryAfterMs(value,now=Date.now()) {
  if(!value)return 0;
  const raw=value.trim();
  if(/^\d+$/.test(raw))return Number(raw)*1000;
  const date=/[a-z]/i.test(raw)?Date.parse(raw):NaN;
  return Number.isFinite(date)?Math.max(0,date-now):0;
}

// The retry window covers waiting for a usable response, never the rest of a live stream.
export function createRetry({minutes,client,res,stream,protocol,requestId,started},
  {steps=backoffMs,heartbeatMs=15000,windowMs=minutes*60000}={}) {
  const enabled=windowMs>0;
  const deadline=enabled?started+windowMs:Infinity;
  const expiry=new AbortController();
  const signal=AbortSignal.any([client,expiry.signal]);
  const timeout=enabled?setTimeout(()=>expiry.abort(),Math.max(0,deadline-Date.now())):null;
  const headers=()=>{
    if(!res.headersSent)res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no','X-Route-Pool-Request':requestId});
  };
  const pulse=enabled?setInterval(()=>{
    if(signal.aborted || res.destroyed || res.writableEnded || res.writableNeedDrain)return;
    if(stream){headers();res.write(': keep-alive\n\n');}
    else if(!res.headersSent)res.writeProcessing();
  },heartbeatMs):null;
  function stop(){clearTimeout(timeout);clearInterval(pulse);}
  const blockedUntil=new Map();
  let outcome=null;
  function failed({status,after=0,busy=false}={}) {
    outcome={transient:busy || status===408 || status===429 || [500,502,503,504].includes(status),after,busy};
  }
  async function waitUntil(due) {
    try {
      while(!signal.aborted && Date.now()<due)await delay(due-Date.now(),undefined,{signal});
    } catch(error) {if(!signal.aborted)throw error;}
  }
  function* routes(candidates) {
    // One initial pass with the configured original-route retry, then only transient failures.
    const pending=candidates.map(candidate=>({candidate,attempt:0,due:0}));
    while(pending.length && !signal.aborted && Date.now()<deadline) {
      const nextTime=item=>Math.max(item.due,blockedUntil.get(item.candidate.siteId)||0);
      pending.sort((a,b)=>nextTime(a)-nextTime(b));
      const item=pending.shift();
      const due=nextTime(item);
      if(!enabled && due>Date.now())continue;
      outcome=null;
      // Keep the initial reservation synchronous. Only delayed retries need an await.
      yield {candidate:item.candidate,wait:due>Date.now()?waitUntil(Math.min(due,deadline)):null};
      if(!outcome)continue;
      const {transient,after,busy}=outcome;
      const now=Date.now();
      if(after>0)blockedUntil.set(item.candidate.siteId,now+after);
      if(!enabled || !transient) {
        if(!busy && item.attempt===0 && !after)pending.unshift({...item,attempt:1});
        continue;
      }
      const wait=Math.max(after,steps[Math.min(item.attempt,steps.length-1)]);
      item.due=now+wait;
      item.attempt++;
      // Give a healthy alternative a chance immediately on rate limits or local saturation.
      if(item.attempt===1 && !busy && !after && pending.some(other=>!other.attempt)) {
        for(const other of pending)if(!other.attempt)other.due=item.due;
        pending.unshift(item);
      } else pending.push(item);
    }
  }
  function finish(status,error) {
    stop();
    if(res.destroyed || res.writableEnded)return;
    if(res.headersSent) {
      const payload=protocol==='responses'?{...error,type:'error',code:error.type}:{error};
      res.end(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
    } else {
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      res.end(JSON.stringify({error}));
    }
  }
  return {signal,routes,failed,finish,stop,headers,get expired(){return expiry.signal.aborted || Date.now()>=deadline;}};
}
