import test from 'node:test';
import assert from 'node:assert/strict';
import {createAdaptiveRouter} from './adaptive.mjs';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

test('cold prior is consistent; fast successes raise weight, failures lower it',()=>{
 const r=createAdaptiveRouter(),prior=r.score('a','m');
 r.record('a','m',{success:true,latencyMs:10000,firstOutputMs:1000});assert.ok(r.score('a','m')>prior);
 r.record('b','m',{success:false,latencyMs:90000});assert.ok(r.score('b','m')<prior);
 const before=r.score('b','m');r.record('b','m',{success:true,latencyMs:10000,firstOutputMs:1000});assert.ok(r.score('b','m')>before);
});
test('speed distinguishes fast first output and long generation',()=>{
 const r=createAdaptiveRouter();
 for(let i=0;i<8;i++){r.record('fast','m',{success:true,firstOutputMs:1000,latencyMs:10000});r.record('slowFirst','m',{success:true,firstOutputMs:40000,latencyMs:50000});r.record('slowEnd','m',{success:true,firstOutputMs:1000,latencyMs:200000});}
 assert.ok(r.score('fast','m')>r.score('slowFirst','m'));assert.ok(r.score('fast','m')>r.score('slowEnd','m'));
});
test('50-sample window uses one-hour half-life, with samples evicted only by new calls',()=>{
 let clock=0;const r=createAdaptiveRouter({now:()=>clock,windowSize:50});
 for(let i=0;i<8;i++)r.record('a','m',{success:false,latencyMs:90000});const bad=r.score('a','m');
 clock+=60*60*1000;assert.ok(r.score('a','m')>bad,'one-hour idle decays failures toward the neutral prior');
 for(let i=0;i<50;i++)r.record('b','m',{success:true,latencyMs:10000,firstOutputMs:1000});r.record('b','m',{success:false});
 assert.equal(r.snapshot([{siteId:'b',model:'m'}])[0].samples,50,'window is capped at 50 outcomes');
});
test('non-penalized outcomes do not change score',()=>{const r=createAdaptiveRouter();r.record('a','m',{success:false,penalize:false});assert.equal(r.score('a','m'),.25);});
test('weighted sampling demotes failures without excluding recovery and affinity remains a tiny bias',()=>{
 let value=.5;const r=createAdaptiveRouter({random:()=>value}),c=[{siteId:'a',model:'m'},{siteId:'b',model:'m'}];
 for(let i=0;i<8;i++)r.record('a','m',{success:false});assert.equal(r.order(c)[0].siteId,'b');
 const k=r.sessionKey('private');r.pin(k,'a','m');assert.deepEqual(r.pinned(k),c[0]);
 value=0;assert.equal(r.order(c)[0].siteId,'a');r.forget(k,'a','m');assert.equal(r.pinned(k),null);
});
test('snapshot probabilities cover all models in one flat pool',()=>{
 const r=createAdaptiveRouter({random:()=>0}),c=[{siteId:'a',model:'primary'},{siteId:'b',model:'primary'},{siteId:'c',model:'secondary'}];
 const rows=r.snapshot(c);assert.ok(rows.every(x=>Number.isFinite(x.effectiveWeight)&&Number.isFinite(x.selectionProbability)));assert.ok(Math.abs(rows.reduce((n,x)=>n+x.selectionProbability,0)-1)<1e-12);assert.equal(rows[0].effectiveWeight,rows[0].score);
});
test('all healthy model candidates are in one weighted pool rather than tiers',()=>{
 const r=createAdaptiveRouter({random:()=>.75}),c=[{siteId:'a',model:'6.1'},{siteId:'b',model:'6.1'},{siteId:'c',model:'6.2'},{siteId:'d',model:'astra'}];assert.equal(r.order(c)[0].siteId,'d');
});
test('persisted 50 numeric outcomes survive router restart with one-hour decay',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'adaptive-persist-')),file=path.join(dir,'adaptive.json');let clock=1000;
 try{const first=createAdaptiveRouter({windowSize:50,now:()=>clock,persistenceFile:file});await first.ready();for(let i=0;i<8;i++)first.record('a','m',{success:i>=2,latencyMs:i>=2?20000:90000,firstOutputMs:i>=2?5000:null});await first.flush();const before=first.score('a','m');
 const saved=JSON.parse(await readFile(file,'utf8'));assert.equal(saved.rows[0].outcomes.length,8);assert.ok(Number.isFinite(saved.rows[0].outcomes[0].time));assert.equal(JSON.stringify(saved).includes('session'),false);
   const restored=createAdaptiveRouter({windowSize:50,now:()=>clock,persistenceFile:file});await restored.ready();assert.equal(restored.score('a','m'),before,'restart preserves scores immediately');clock+=60*60*1000;assert.notEqual(restored.score('a','m'),before,'persisted timestamps retain one-hour decay');restored.record('a','m',{success:true,latencyMs:10000,firstOutputMs:1000});await restored.flush();
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('corrupt adaptive file is preserved and surfaced instead of overwritten',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'adaptive-corrupt-')),file=path.join(dir,'adaptive.json'),original='not-json';
 try{await writeFile(file,original);const router=createAdaptiveRouter({persistenceFile:file});await router.ready();assert.ok(router.persistenceError);router.record('a','m',{success:true,latencyMs:1000});await router.flush();assert.equal(await readFile(file,'utf8'),original);}finally{await rm(dir,{recursive:true,force:true});}
});
test('snapshot exposes only route aggregates and bounded hashed affinity',()=>{
 const r=createAdaptiveRouter({maxSessions:1});r.record('a','m',{success:true,firstOutputMs:250,latencyMs:1000});
 const k=r.sessionKey('private');r.pin(k,'a','m');r.pin(r.sessionKey('second'),'b','m');assert.equal(r.pinned(k),null);
 const row=r.snapshot()[0];assert.equal(row.siteId,'a');assert.equal(row.model,'m');assert.equal(row.avgFirstOutputMs,250);assert.equal(row.avgLatencyMs,1000);assert.ok(!JSON.stringify(row).includes('private'));
});
