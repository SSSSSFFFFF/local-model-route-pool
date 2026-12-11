import {createHash} from 'node:crypto';

const keyOf=(siteId,model)=>`${siteId}\0${model}`;
const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));

/** Recent, runtime-only quality weights. No prompt or raw session identifier is retained. */
export function createAdaptiveRouter({windowSize=50,now=Date.now,random=Math.random,maxSessions=256,sessionTtlMs=4*60*60*1000,halfLifeMs=60*60*1000,persistenceFile=null}={}) {
  const outcomes=new Map(),sessions=new Map();let saving=Promise.resolve(),persistenceError=null,persistenceBlocked=false;
  const ready=(async()=>{
    if(!persistenceFile)return;
    try{
      const fs=await import('node:fs/promises'),saved=JSON.parse(await fs.readFile(persistenceFile,'utf8'));
      if(saved.version!==1||!Array.isArray(saved.rows)||saved.rows.length>1000)throw new Error('invalid adaptive file');
      const parsed=[];
      for(const row of saved.rows){
        if(typeof row.siteId!=='string'||!row.siteId||typeof row.model!=='string'||!row.model||!Array.isArray(row.outcomes)||row.outcomes.length>windowSize)throw new Error('invalid adaptive row');
        const clean=row.outcomes.map(x=>{if(typeof x.success!=='boolean'||!(x.latencyMs===null||Number.isFinite(x.latencyMs)&&x.latencyMs>=0)||!(x.firstOutputMs===null||Number.isFinite(x.firstOutputMs)&&x.firstOutputMs>=0)||x.time!==undefined&&!Number.isFinite(x.time))throw new Error('invalid adaptive sample');return {success:x.success,time:Number.isFinite(x.time)?x.time:now(),latencyMs:x.latencyMs,firstOutputMs:x.firstOutputMs};});
        parsed.push([keyOf(row.siteId,row.model),clean]);
      }
      for(const [key,rows] of parsed)outcomes.set(key,rows);
    }catch(error){if(error.code!=='ENOENT'){persistenceError='自适应评分文件无法读取；已停止保存以保留原文件';persistenceBlocked=true;}}
  })();
  function persist(){
    if(!persistenceFile||persistenceBlocked)return saving;
    saving=saving.catch(()=>{}).then(async()=>{
      try{const fs=await import('node:fs/promises'),path=await import('node:path');await fs.mkdir(path.dirname(persistenceFile),{recursive:true});const tmp=persistenceFile+'.tmp';const rows=[...outcomes.entries()].map(([key,values])=>{const [siteId,model]=key.split('\0');return {siteId,model,outcomes:values.slice(-windowSize).map(({success,time,latencyMs,firstOutputMs})=>({success,time,latencyMs,firstOutputMs}))};});await fs.writeFile(tmp,JSON.stringify({version:1,rows}),'utf8');await fs.rename(tmp,persistenceFile);persistenceError=null;}catch{persistenceError='自适应评分文件无法保存';}
    });return saving;
  }
  const hash=value=>createHash('sha256').update(String(value)).digest('hex');
  function pruneSessions(){const t=now();for(const [k,v] of sessions)if(t-v.used>sessionTtlMs)sessions.delete(k);while(sessions.size>maxSessions)sessions.delete(sessions.keys().next().value);}
  function observations(siteId,model){return outcomes.get(keyOf(siteId,model))||[];}
  function score(siteId,model){
    const rows=observations(siteId,model);let success=0,failure=0,speedSum=0,speedWeight=0;
    for(const row of rows){
      const weight=Math.pow(0.5,Math.max(0,now()-row.time)/halfLifeMs);
      if(row.success){
        success+=weight;
        const total=row.latencyMs,first=row.firstOutputMs;
        // Both first output and total time matter; smooth ratios avoid saturating all fast sites.
        const firstFactor=first===null?null:clamp(Math.sqrt(30000/Math.max(1000,first)),0.4,2);
        const totalFactor=total===null?null:clamp(Math.sqrt(60000/Math.max(1000,total)),0.4,2);
        const speed=firstFactor===null?totalFactor:totalFactor===null?firstFactor:0.7*firstFactor+0.3*totalFactor;
        if(speed!==null){speedSum+=weight*speed;speedWeight+=weight;}
      }else failure+=weight;
    }
    const reliability=(2+success)/(4+success+failure);
    const speed=(2+speedSum)/(2+speedWeight);
    return clamp(reliability*reliability*speed,0.01,2);
  }
  function weightedOrder(candidates){
    const pool=candidates.map(candidate=>({candidate,weight:score(candidate.siteId,candidate.model)}));
    const chosen=[];
    while(pool.length){const total=pool.reduce((sum,row)=>sum+row.weight,0);let pick=clamp(random(),0,1-Number.EPSILON)*total,index=0;for(;index<pool.length-1;index++){pick-=pool[index].weight;if(pick<0)break;}chosen.push(pool.splice(index,1)[0].candidate);}
    return chosen;
  }
  return {
    get persistenceError(){return persistenceError;},
    get windowSize(){return windowSize;},
    get halfLifeMs(){return halfLifeMs;},
    async ready(){await ready;return {persistenceError};},
    flush(){return persist();},
    order(candidates) {
      return weightedOrder(candidates);
    },
    record(siteId,model,{success,latencyMs,firstOutputMs=null,penalize=true}={}){
      if(!penalize)return;
      const key=keyOf(siteId,model),rows=outcomes.get(key)||[];
      rows.push({success:!!success,time:now(),latencyMs:Number.isFinite(latencyMs)?Math.max(0,latencyMs):null,firstOutputMs:Number.isFinite(firstOutputMs)?Math.max(0,firstOutputMs):null});
      if(rows.length>windowSize)rows.splice(0,rows.length-windowSize);outcomes.set(key,rows);void persist();
    },
    pin(sessionKey,siteId,model){if(!sessionKey)return;pruneSessions();sessions.delete(sessionKey);sessions.set(sessionKey,{siteId,model,used:now()});pruneSessions();},
    pinned(sessionKey){pruneSessions();const pin=sessions.get(sessionKey);return pin?{siteId:pin.siteId,model:pin.model}:null;},
    forget(sessionKey,siteId,model){if(!sessionKey)return;const old=sessions.get(sessionKey);if(old?.siteId===siteId&&old?.model===model)sessions.delete(sessionKey);},
    score,
    snapshot(candidates=[]){
      const rowsByKey=new Map();
      const source=candidates.length?candidates:[...outcomes.keys()].map(key=>{const [siteId,model]=key.split('\0');return {siteId,model};});
      source.forEach((candidate,index)=>{const key=keyOf(candidate.siteId,candidate.model);if(!rowsByKey.has(key)){const rows=observations(candidate.siteId,candidate.model);const successes=rows.filter(x=>x.success).length;const first=rows.filter(x=>x.success&&x.firstOutputMs!==null).map(x=>x.firstOutputMs);const total=rows.filter(x=>x.success&&x.latencyMs!==null).map(x=>x.latencyMs);rowsByKey.set(key,{siteId:candidate.siteId,model:candidate.model,samples:rows.length,successes,failures:rows.length-successes,score:score(candidate.siteId,candidate.model),avgFirstOutputMs:first.length?first.reduce((a,b)=>a+b,0)/first.length:null,avgLatencyMs:total.length?total.reduce((a,b)=>a+b,0)/total.length:null,order:index});}});
      const values=[...rowsByKey.values()];const total=values.reduce((sum,row)=>sum+row.score,0);values.forEach(row=>{row.effectiveWeight=row.score;row.selectionProbability=total?row.score/total:0;});
      return values.sort((a,b)=>a.order-b.order).map(({order,...row})=>row);
    },
    sessionKey(value){return value==null||value===''?null:hash(value);},
  };
}
