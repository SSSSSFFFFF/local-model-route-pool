import test from 'node:test';
import assert from 'node:assert/strict';
import {turnIdentity} from './turn-routing.mjs';
const user=content=>({role:'user',content});
const reminder=(turn,step)=>user([{type:'input_text',text:`<system-reminder>\nTime sampled while preparing turn ${turn}, step ${step}: 2026-12-11T22:26:00+08:00[Asia/Shanghai]\n</system-reminder>`}]);

test('DSH turn stays stable across step reminders, tool results, and new browser guide',()=>{
 const a={input:[user('find cabinets'),reminder(26,1)]};
 const b={input:[...a.input,{type:'function_call',call_id:'c',name:'skill',arguments:'{}'},{type:'function_call_output',call_id:'c',output:'guide'},reminder(26,3)]};
 assert.equal(turnIdentity(a,{},'responses'),turnIdentity(b,{},'responses'));
 const lateReminder={...b,input:[...b.input,reminder(27,1)]};
 assert.equal(turnIdentity(lateReminder,{},'responses'),turnIdentity(a,{},'responses'),'late time updates never create a new turn');
 assert.notEqual(turnIdentity({...b,input:[...b.input,user('new requirement')]},{},'responses'),turnIdentity(a,{},'responses'),'new user message starts a new turn even before a fresh time reminder arrives');
});
test('full history fallback supports Responses and Chat; repeated user message begins a new turn',()=>{
 for(const protocol of ['responses','chat']){
  const field=protocol==='chat'?'messages':'input';const history=[user('same')];
  const first=turnIdentity({[field]:history},{},protocol);
  assert.equal(turnIdentity({[field]:[...history,{role:'assistant',content:'tool call'},{role:'tool',content:'result'}]},{},protocol),first);
  assert.notEqual(turnIdentity({[field]:[...history,user('same')]},{},protocol),first);
 }
});
test('explicit routing turn header supports incremental clients; unidentifiable turns stay unpinned',()=>{
 assert.equal(turnIdentity({input:'hello'},{'x-route-pool-turn-id':'t1'},'responses'),'explicit:t1');
 assert.equal(turnIdentity({input:'hello'},{},'responses'),null);
 assert.equal(turnIdentity({input:[reminder(1,1)]},{},'responses'),null);
 assert.equal(turnIdentity({messages:[{role:'system',content:'hi'}]},{},'chat'),null);
});
