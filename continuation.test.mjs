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
