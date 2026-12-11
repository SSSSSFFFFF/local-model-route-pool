// Derive a turn identity without retaining prompts or forwarding private routing headers.
// A stable caller session is required; identical prompts in unrelated sessions never share a pin.
export function turnIdentity(body,headers,protocol) {
  const explicit=headers['x-route-pool-turn-id'];
  if(typeof explicit==='string' && explicit.length>0 && explicit.length<=200)return `explicit:${explicit}`;
  const history=protocol==='chat'?body.messages:body.input;
  if(!Array.isArray(history))return null;
  let lastUser=null,userCount=0;
  for(const item of history) {
    if(item?.role!=='user')continue;
    const content=item.content;
    const blocks=typeof content==='string'?[{type:'text',text:content}]:content;
    if(!Array.isArray(blocks))continue;
    const text=blocks.map(block=>typeof block?.text==='string'?block.text:'').join('\n').trim();
    const onlyText=blocks.every(block=>['text','input_text'].includes(block?.type)&&typeof block.text==='string');
    const reminder=onlyText && /^<system-reminder>[\s\S]*<\/system-reminder>$/.test(text);
    if(reminder)continue;
    userCount++;lastUser=content;
  }
  // Full-history clients without an explicit turn ID: appended tool/assistant messages keep
  // this fingerprint stable; another user message, even with identical text, changes it.
  return lastUser===null?null:JSON.stringify({userCount,lastUser});
}
