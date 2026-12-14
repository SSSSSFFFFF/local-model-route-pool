import test from 'node:test';
import assert from 'node:assert/strict';
import {createContinuation} from './continuation.mjs';

test('接续: 90次计数、会话隔离、历史变更及句柄请求保护',async()=>{
 const manager=createContinuation(),site={id:'xing',protocol:'responses',autoContinue:true};
 const input=Array.from({length:20},(_,i)=>({role:i%2?'assistant':'user',content:('history '+i).repeat(100)}));
 const body={input,prompt_cache_key:'one'};
 for(let i=0;i<90;i++){const call=manager.open(site,body,{});assert.equal(call.due,false);call.attempted();call.close();}
 const other=manager.open(site,{...body,prompt_cache_key:'two'},{});assert.equal(other.due,false);other.close();
 const current=manager.open(site,body,{});assert.equal(current.due,true);
 assert.throws(()=>manager.open(site,body,{}),/同一会话/);
 const prepared=await current.compact(async()=>({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'saved checkpoint'}]}]}));
 assert.ok(prepared.body.input.length<input.length);current.close();
 const changed=manager.open(site,{...body,input:[{role:'user',content:'different branch'}]},{});
 assert.equal(changed.apply().body.input[0].content,'different branch');changed.close();
 const handle=manager.open(site,{...body,prompt_cache_key:'handle',previous_response_id:'resp_old'},{});
 await assert.rejects(handle.compact(()=>assert.fail('must not summarize')),/完整历史/);handle.close();
});

test('接续: 完整历史80轮时提前摘要，短历史及句柄历史保持原样',async()=>{
 const manager=createContinuation(),site={id:'xing',protocol:'responses',autoContinue:true};
 const makeInput=turns=>Array.from({length:turns*2},(_,i)=>({role:i%2?'assistant':'user',content:`turn ${i}`}));
 const short=manager.open(site,{input:makeInput(79)},{});assert.equal(short.due,false);short.close();
 const input=makeInput(80),long=manager.open(site,{input},{});assert.equal(long.due,true);
 const compacted=await long.compact(async()=>({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'saved checkpoint'}]}]}));
 assert.ok(compacted.body.input.length<input.length);long.close();
 const opaque=manager.open(site,{input:makeInput(100),previous_response_id:'resp_old'},{});assert.equal(opaque.due,false);opaque.close();
});

const site={id:'primary',protocol:'responses',autoContinue:true};
const summary=async()=>({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'saved checkpoint'}]}]});
function toolHistory(steps){
 const input=[{role:'user',content:'start'}];
 for(let i=0;i<steps;i++){
  const batch=Array.from({length:i%3+1},(_,n)=>({type:'function_call',name:'read',arguments:'{}',call_id:`c${i}_${n}`}));
  if(i%2)input.push({role:'assistant',content:'working'});
  input.push({type:'reasoning'},...batch,...batch.map(({call_id})=>({type:'function_call_output',call_id,output:'done'})));
 }
 return input;
}

test('接续: 换站后累计90步才触发，文字、推理和同批并行工具只计一步',async()=>{
 const manager=createContinuation();
 const open=(steps,target=site)=>manager.open(target,{input:toolHistory(steps),prompt_cache_key:'switch'},{});
 for(let i=0;i<90;i++){
  const call=open(i,i<52?{...site,id:'backup'}:site);
  assert.equal(call.due,false,`before request ${i+1}`);call.attempted();call.close();
 }
 const call=open(90);assert.equal(call.due,true);
 const saved=await call.compact(summary);call.attempted();call.close();
 const next=open(91);assert.equal(next.due,false);
 assert.equal(next.apply().body.prompt_cache_key,saved.body.prompt_cache_key);next.close();
 const later=open(180);assert.equal(later.due,true);later.close();
});

test('接续: 新进程按完整历史判断，排除句柄请求和未启用站点',()=>{
 const manager=createContinuation();
 const input=Array.from({length:90},()=>({role:'assistant',content:'progress'}));
 for(const extra of [{previous_response_id:'old'},{conversation:'old'},{input:[...input,{type:'item_reference'}]}]){
  const call=manager.open(site,{input,...extra},{});assert.equal(call.due,false);call.close();
 }
 assert.equal(manager.open({...site,autoContinue:false},{input},{}),null);
 const call=manager.open(site,{input},{});assert.equal(call.due,true);call.close();
});

test('接续: 首次收到不足90步的长历史时压缩，匹配会话头并复用摘要',async()=>{
 const manager=createContinuation();
 const input=toolHistory(40);
 input[2].arguments=' sample'.repeat(101000);
 const body={input,prompt_cache_key:'old'};
 const headers={'session-id':'old','x-client-request-id':'old','x-session-id':'other'};
 const call=manager.open(site,body,headers);
 assert.match(call.reason,/10 万 tokens/);
 const prepared=await call.compact(summary);call.close();
 const key=prepared.body.prompt_cache_key;
 assert.deepEqual(prepared.headers,{'session-id':key,'x-client-request-id':key});
 assert.ok(prepared.body.input.length<20);
 const follow=manager.open(site,{...body,input:[...input,{role:'user',content:'continue'}]},headers);
 assert.equal(follow.due,false);assert.equal(follow.apply().body.prompt_cache_key,key);follow.close();
});

test('接续: 图片编码和加密推理不按文本计数，工具定义与系统提示计入估算',()=>{
 const manager=createContinuation(),input=toolHistory(5);
 input.push({role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,'+'ABCD'.repeat(200000)}]},
   {type:'reasoning',encrypted_content:' ignored'.repeat(100000)});
 const small=manager.open(site,{input},{});assert.equal(small.due,false);small.close();
 const large=manager.open(site,{input,tools:[{description:' tool'.repeat(55000)}],instructions:' system'.repeat(50000)},{});
 assert.equal(large.due,true);large.close();
 const noCut=manager.open(site,{input:[{role:'user',content:' huge'.repeat(110000)}]},{});
 assert.equal(noCut.due,false);noCut.close();
});

test('接续: 上游报告达到10万输入只作用于同一历史分支',()=>{
 const manager=createContinuation(),input=toolHistory(10);
 const open=items=>manager.open(site,{input:items,prompt_cache_key:'report'},{});
 const call=open(input);call.recordUsage({input_tokens:100000});call.close();
 const other=open([{role:'user',content:'other'},...input]);assert.equal(other.due,false);other.close();
 const follow=open([...input,{role:'user',content:'next'}]);assert.match(follow.reason,/上次输入/);follow.close();
});

test('接续: 原样保留历史后下一步不重复触发同一段摘要',async()=>{
 const manager=createContinuation();
 const open=n=>manager.open(site,{input:toolHistory(n),prompt_cache_key:'resume'},{});
 const call=open(90);assert.equal(call.due,true);
 await assert.rejects(call.compact(async()=>{throw new Error('timeout');}),/timeout/);
 call.resumeUncompressed();call.close();
 const next=open(91);assert.equal(next.due,false);next.close();
 const later=open(180);assert.equal(later.due,true);later.close();
});
