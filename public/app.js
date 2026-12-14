'use strict';
// Capture the launch token before issuing requests and remove it from the address bar.
const fragment = new URLSearchParams(location.hash.slice(1));
try { if (fragment.has('token')) sessionStorage.setItem('routePoolToken', fragment.get('token')); } catch {}
if (fragment.has('token')) history.replaceState(null, '', location.pathname + location.search);
let token = ''; try { token = sessionStorage.getItem('routePoolToken') || ''; } catch {}
let state = null, page = 'overview', editing = null, saving = false;
let metrics = null, metricsDays = 7, metricsLoading = false, metricsError = '';
const testResults = new Map(), pendingTests = new Set();
const $ = id => document.getElementById(id);
const titles = {overview:'概览', sites:'站点', groups:'路由分组', metrics:'使用统计', logs:'请求记录'};
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = String(text); return n; };
const add = (parent, ...children) => { children.filter(Boolean).forEach(n => parent.append(n)); return parent; };
const button = (text, action, cls='secondary small') => { const n = el('button','button '+cls,text); n.type='button'; n.addEventListener('click',action); return n; };
const clone = value => JSON.parse(JSON.stringify(value));
const uid = prefix => prefix + '-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)+Math.random().toString(36).slice(2));
function notice(message, error=false) { $('notice').hidden=false; $('notice').className=error?'error':''; $('notice').textContent=message; }
async function api(path, body, method) {
  const response = await fetch(path,{method:method || (body===undefined?'GET':'POST'), headers:{'X-Route-Pool-UI':'1',...(token?{'Authorization':'Bearer '+token}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})}, body:body===undefined?undefined:JSON.stringify(body), cache:'no-store', credentials:'same-origin'});
  let result; try { result=await response.json(); } catch { throw new Error('服务返回了无法读取的响应（HTTP '+response.status+'）。'); }
  if (!response.ok) throw new Error(result.error?.message || result.error || result.message || '请求失败（HTTP '+response.status+'）');
  return result;
}
function acceptState(result) {
  if (!result?.config || !Array.isArray(result.config.sites) || !Array.isArray(result.config.groups)) throw new Error('服务返回的配置格式不正确。');
  state=result; render();
}
async function refreshMetrics() {
  if(metricsLoading)return;metricsLoading=true;metricsError='';if(page==='metrics')render();
  try {const [next,current]=await Promise.all([api('/api/metrics?days='+metricsDays),api('/api/state')]);metrics=next;acceptState(current);}catch(e){metricsError=e.message;}finally{metricsLoading=false;if(page==='metrics')render();}
}
async function refresh() { const b=$('refresh'); b.disabled=true; try {acceptState(await api('/api/state'));if(page==='metrics')await refreshMetrics();} catch(e){notice(e.message,true);if(!state) empty($('content'),'暂时无法连接',e.message);}finally{b.disabled=false;} }
async function persist(config) { if(saving) throw new Error('正在保存，请稍候。'); saving=true; try {acceptState(await api('/api/config',config,'PUT'));notice('配置已保存，后续请求将使用新配置。');} finally {saving=false;} }
function empty(parent,title,description) { parent.replaceChildren(add(el('div','empty'),el('strong','',title),el('div','',description))); }
function siteById(id){return state.config.sites.find(s=>s.id===id);}
function runtimeFor(id){return state.runtime?.sites?.[id] || {};}
function badge(text,on=true){return el('span','badge'+(on?'':' off'),text);}
function pageHeading(title,description){return add(el('div','section-heading'),add(el('div'),el('h2','',title),el('p','',description)));}
function stat(label,value,sub){return add(el('div','stat'),el('div','stat-label',label),el('div','stat-value',value),el('div','stat-sub',sub));}
function render(){
  $('page-title').textContent=titles[page];
  document.querySelectorAll('[data-page]').forEach(b=>b.classList.toggle('active',b.dataset.page===page));
  $('add').hidden=page!=='sites'&&page!=='groups'; $('add').textContent=page==='groups'?'＋ 新增分组':'＋ 新增站点';
  const content=$('content'); content.replaceChildren(); if(!state)return;
  if(page==='overview')renderOverview(content);
  if(page==='sites')renderSites(content);
  if(page==='groups')renderGroups(content);
  if(page==='metrics')renderMetrics(content);
  if(page==='logs')renderLogs(content);
}
function renderOverview(root){
  const sites=state.config.sites, groups=state.config.groups, logs=state.runtime?.logs || [];
  add(root,add(el('div','stats'),stat('已接入站点',sites.length,sites.filter(s=>s.enabled).length+' 个已启用'),stat('路由分组',groups.length,groups.filter(g=>g.enabled).length+' 个正在使用'),stat('可选模型',new Set(sites.flatMap(s=>s.models||[])).size,'按站点配置汇总'),stat('近期请求',logs.length,'当前服务保存的请求记录')));
  const connection=add(el('div','connection'),add(el('div'),el('h2','','连接你的客户端'),el('p','','将下面的服务地址填入客户端，模型名称使用路由分组的别名。每个分组显示其请求协议。'),el('code','endpoint',state.connection?.baseURL || '服务地址暂未提供'),el('p','hint','Responses：POST /v1/responses · Chat：POST /v1/chat/completions。DSH 中按分组协议选择供应商类型。'),el('p','',state.connection?.credentialConfigured?'访问令牌已配置；请使用启动时提供的令牌。':'本机网关无需 API 密钥。')));
  add(connection,button('复制服务地址',async()=>{try{if(!state.connection?.baseURL)throw new Error('服务尚未提供地址。');await navigator.clipboard.writeText(state.connection.baseURL);notice('服务地址已复制。');}catch(e){notice('无法复制：'+e.message,true);}}));add(root,connection);
  add(root,pageHeading('路由分组','从候选池按近期成功率与速度加权抽样；失败后串行尝试其他候选。'));
  if(!groups.length){const box=el('div');empty(box,'先建一个路由分组','导入或新增站点后，选择候选模型并排列顺序。');add(root,box,button('创建第一个分组',()=>openGroup()));}
  else {const grid=el('div','card-grid');groups.slice(0,6).forEach(g=>add(grid,groupCard(g)));add(root,grid);}
}
function renderSites(root){
  add(root,pageHeading('站点与模型','导入已有配置或添加站点，按需发起测试。密钥只以本地引用显示。'));
  if(!state.config.sites.length){empty(root,'还没有接入站点','点击「导入 DSH 站点」读取已有线路，或新增一个站点。');return;}
  const search=el('input','search');search.type='search';search.placeholder='搜索站点或模型';search.setAttribute('aria-label','搜索站点或模型');add(root,search);
  const grid=el('div','card-grid');grid.style.marginTop='18px';add(root,grid);
  const draw=()=>{grid.replaceChildren();const query=search.value.trim().toLowerCase();const list=state.config.sites.filter(s=>[s.name,s.baseURL,...(s.models||[])].join(' ').toLowerCase().includes(query));list.forEach(s=>add(grid,siteCard(s)));if(!list.length)empty(grid,'没有匹配站点','试试其他名称或模型。');};search.addEventListener('input',draw);draw();
}
function siteCard(site){
  const card=el('article','card'),rt=runtimeFor(site.id);
  add(card,add(el('div','card-head'),el('h3','',site.name),badge(site.enabled?'已启用':'已停用',site.enabled)),el('div','url',site.baseURL));
  const chips=el('div','chips');add(chips,el('span','chip',site.protocol==='responses'?'Responses':'Chat Completions'));(site.models||[]).forEach(m=>add(chips,el('span','chip',m)));add(card,chips);
  add(card,el('div','card-meta',`总超时 ${(site.timeoutMs||0)/1000}s · 首输出 ${(site.firstOutputTimeoutMs??90000)/1000}s · 并发 ${site.maxConcurrency ?? '—'} · RPM ${site.rpm ?? '—'}\n密钥引用：${site.credentialRef || '未设置'}`));
  if(site.autoContinue)add(card,badge('自动摘要接续'));
  add(card,add(el('div','actions'),button('编辑',()=>openSite(site)),button(site.enabled?'停用':'启用',async e=>{e.currentTarget.disabled=true;try{const c=clone(state.config);c.sites.find(s=>s.id===site.id).enabled=!site.enabled;await persist(c);}catch(err){notice(err.message,true);e.target.disabled=false;}})));
  const select=el('select');select.setAttribute('aria-label','测试模型');(site.models||[]).forEach(m=>{const op=el('option','',m);op.value=m;add(select,op);});
  const testButton=button(pendingTests.has(site.id)?'测试中…':'测试',async()=>{const model=select.value;if(!model)return;pendingTests.add(site.id);render();try{const result=await api('/api/test',{siteId:site.id,model});testResults.set(site.id,{...result,model});}catch(e){testResults.set(site.id,{ok:false,error:e.message,model});}finally{pendingTests.delete(site.id);render();}});testButton.disabled=pendingTests.has(site.id)||!site.models?.length;
  add(card,add(el('div','test-row'),select,testButton));const result=testResults.get(site.id) || rt.lastTest;if(result)add(card,el('div','test-result '+(result.ok?'success-text':'error-text'),`${result.model || '最近测试'} · ${result.ok?'测试通过':'测试失败'}${result.status?' · HTTP '+result.status:''}${result.latencyMs!=null?' · '+result.latencyMs+' ms':''}${result.error?' · '+(typeof result.error==='object'?JSON.stringify(result.error):result.error):''}`));return card;
}
function renderGroups(root){
  add(root,pageHeading('路由分组','用一个别名连接多条线路；各候选按近期健康分共同竞争。'));
  if(!state.config.groups.length){empty(root,'给线路排个顺序','新增分组，填写客户端使用的模型别名，再添加候选线路。');return;}
  const grid=el('div','card-grid');state.config.groups.forEach(g=>add(grid,groupCard(g)));add(root,grid);
}
function groupCard(group){
  const card=el('article','card');add(card,add(el('div','card-head'),el('h3','',group.name),badge(group.enabled?'已启用':'已停用',group.enabled)),el('code','url',group.alias),el('div','chips',group.protocol==='responses'?'Responses':group.protocol==='chat'?'Chat Completions':'协议随候选线路确定'));
  const list=el('ol','route-list');(group.candidates||[]).forEach((c,i)=>add(list,add(el('li'),el('b','',i+1),add(el('span'),el('span','',siteById(c.siteId)?.name||'未找到站点'),el('small','',c.model)))));add(card,list,el('div','muted',group.allowModelFallback?'允许按配置跨模型备用':'仅使用同一模型的备用线路'),add(el('div','actions'),button('编辑分组',()=>openGroup(group))));return card;
}
function readableDate(value){if(!value)return '—';const d=new Date(value);return Number.isNaN(d.getTime())?String(value):d.toLocaleString('zh-CN',{hour12:false});}
function renderLogs(root){
  add(root,pageHeading('近期请求','查看实际使用的站点，以及切换前发生了什么。'));
  const logs=[...(state.runtime?.pending||[]),...(state.runtime?.logs||[])];if(!logs.length){const box=el('div');empty(box,'暂时没有请求记录','通过线路池发起请求后，在这里查看实际线路和失败原因。');add(root,box);return;}
  const table=el('table'),head=el('tr');['时间','路由 / 模型','结果','实际站点','尝试详情'].forEach(t=>add(head,el('th','',t)));add(table,add(el('thead'),head));const tbody=el('tbody');
  logs.forEach(log=>{const attempts=log.attempts||[];const last=attempts[attempts.length-1]||{};const ok=log.ok ?? log.success ?? (Number(log.status)>=200&&Number(log.status)<300);const actual=log.siteId||log.selectedSiteId||log.actualSiteId||last.siteId;const row=el('tr');add(row,el('td','',readableDate(log.time||log.timestamp||log.createdAt||log.startedAt)),el('td','',log.alias||log.groupAlias||log.model||log.groupId||'—'),add(el('td'),el('span','badge'+(ok||log.pending||log.cancelled?'':' error'),log.pending?'进行中':log.cancelled?'客户端取消':ok?'成功':(log.status?'HTTP '+log.status:'失败'))),el('td','',log.siteName||siteById(actual)?.name||actual||'—'));
  const details=el('details');add(details,el('summary','',attempts.length?attempts.length+' 次尝试':'查看记录'));if(attempts.length){attempts.forEach((a,i)=>add(details,el('pre','',`${i+1}. ${a.siteName||siteById(a.siteId)?.name||a.siteId||'未知站点'} / ${a.model||'—'}\n${a.cancelled?'已取消':a.skipped?'已跳过':a.ok||a.status>=200&&a.status<300?'成功':'失败'}${a.status?' · HTTP '+a.status:''}${a.latencyMs!=null?' · '+a.latencyMs+' ms':''}${a.reason?'\n'+a.reason:''}${a.error?'\n'+(typeof a.error==='string'?a.error:JSON.stringify(a.error)):''}`)));}else add(details,el('pre','',JSON.stringify(log,null,2)));add(row,add(el('td'),details));add(tbody,row);});add(table,tbody);add(root,add(el('div','table-wrap'),table));
}
const metricNumber=(v,digits=0)=>Number.isFinite(v)?v.toLocaleString('zh-CN',{maximumFractionDigits:digits}):'—';
const metricPercent=v=>Number.isFinite(v)?(v*100).toFixed(1)+'%':'—';
const metricSeconds=v=>Number.isFinite(v)?(v/1000).toFixed(2)+' s':'—';
function renderMetrics(root){
  add(root,pageHeading('API 使用统计','比较实际调用过的站点和模型。数据保存在本机，每 15 秒更新；仅统计经过本线路池的请求。'));
  const controls=el('div','metrics-controls');[1,7,30].forEach(days=>{const b=button(days===1?'今天':`近 ${days} 天`,()=>{metricsDays=days;metrics=null;refreshMetrics();},days===metricsDays?'primary small':'secondary small');b.disabled=metricsLoading;add(controls,b);});
  add(controls,el('span','muted',metricsLoading?'正在更新…':metrics?'采集起点：'+readableDate(metrics.startedAt)+' · 日期按 '+(metrics.timeZone||'UTC'):'从启用统计后开始采集'));add(root,controls);
  if(metricsError)add(root,el('p','error-text',metricsError));
  if(!metrics){add(root,el('div','empty',metricsLoading?'正在读取统计…':'统计暂不可用，点击刷新重试。'));return;}
  if(metrics.persistenceError)add(root,el('p','error-text','本机统计保存异常：'+metrics.persistenceError));
  const s=metrics.summary||{},active=s.active??Math.max(0,(s.calls||0)-(s.successes||0)-(s.errors||0)-(s.cancelled||0));
  add(root,add(el('div','stats'),stat('实际 API 调用',metricNumber(s.calls),`成功 ${s.successes||0} · 失败 ${s.errors||0} · 取消 ${s.cancelled||0} · 进行中 ${active}`),stat('错误率',metricPercent(s.errorRate),'失败 ÷ 已结束且未取消的调用'),stat('平均输出 TPS',metricNumber(s.tps,1),`${s.tpsSamples||0} 个有效流式样本 · token/s`),stat('平均首输出等待',metricSeconds(s.avgFirstOutputMs),'首次文本、推理或工具参数输出')));
  add(root,add(el('div','stats'),stat('输入 token',metricNumber(s.inputTokens),`其中缓存命中 ${metricNumber(s.cachedTokens)}`),stat('输出 token',metricNumber(s.outputTokens),'按上游 usage 汇总，可能含推理 token'),stat('平均总耗时',metricSeconds(s.avgLatencyMs),'单次上游调用开始到结束'),stat('返回用量的调用',metricNumber(s.usageSamples),'上游未返回 usage 时不估算 token')));
  add(root,el('p','hint','TPS = 上游输出 token ÷ 首次内容输出到结束的秒数，仅统计成功且有 usage 的流式调用。非流式不计生成 TPS。备用切换中的失败、自动摘要和手动测试分别计入；限流跳过不算 API 调用。'));
  const adaptivePersistenceError=state?.routing?.persistenceError;if(adaptivePersistenceError)add(root,el('p','error-text','自适应评分保存异常：'+adaptivePersistenceError));
  const adaptiveRows=state?.routing?.adaptive||[];
  if(adaptiveRows.length){add(root,pageHeading('自适应线路评分','有效权重与分数相同；整组候选共同竞争，基础选择概率合计100%。每条线路用最近50个结果评分，1小时半衰期；评分数值本地持久化，重启后继续。停用、并发/RPM限制及句柄绑定可能使具体请求跳过候选。'));const adaptiveTable=el('table'),adaptiveHead=el('tr');['站点 / 模型','分数','有效权重','当前选择概率','样本','成功 / 失败','平均首输出','平均总耗时'].forEach(label=>add(adaptiveHead,el('th','',label)));add(adaptiveTable,add(el('thead'),adaptiveHead));const adaptiveBody=el('tbody');[...adaptiveRows].sort((a,b)=>b.score-a.score).forEach(row=>{const tr=el('tr');add(tr,add(el('td'),el('strong','',siteById(row.siteId)?.name||row.siteId),el('div','muted',row.model)),el('td','',metricNumber(row.score,3)),el('td','',metricNumber(row.effectiveWeight,3)),el('td','',metricPercent(row.selectionProbability)),el('td','',metricNumber(row.samples)),el('td','',`${row.successes||0} / ${row.failures||0}`),el('td','',metricSeconds(row.avgFirstOutputMs)),el('td','',metricSeconds(row.avgLatencyMs)));add(adaptiveBody,tr);});add(adaptiveTable,adaptiveBody);add(root,add(el('div','table-wrap'),adaptiveTable));}
  const daily=metrics.daily||[];
  if(daily.length){add(root,pageHeading('每日调用趋势','按统计服务标注的日期口径汇总，红色表示失败调用。'));const chart=el('div','metrics-chart');const peak=Math.max(1,...daily.map(d=>d.calls||0));daily.forEach(d=>{const col=el('div','metrics-day');col.title=`${d.day}：${d.calls||0} 次调用，${d.errors||0} 次失败`;const bar=el('div','metrics-bar');bar.style.height=Math.max(3,100*(d.calls||0)/peak)+'px';const error=el('div','metrics-bar-error');error.style.height=100*(d.errors||0)/Math.max(1,d.calls||0)+'%';add(bar,error);add(col,el('span','',metricNumber(d.calls)),bar,el('small','',String(d.day||'').slice(5)));add(chart,col);});add(root,chart);}
  add(root,pageHeading('站点 / 模型明细','按实际调用次数排序，样本少时速度和错误率仅供参考。'));
  const rows=metrics.rows||[];if(!rows.length){const box=el('div');empty(box,'还没有统计数据','正常使用本地模型池后，这里会自动出现站点和模型数据。');add(root,box);return;}
  const table=el('table'),head=el('tr');['站点 / 模型','用途','调用 / 失败 / 取消','错误率','输出 TPS','首输出等待','总耗时','输入 / 输出 token','TPS 样本'].forEach(label=>add(head,el('th','',label)));add(table,add(el('thead'),head));const body=el('tbody');
  [...rows].sort((a,b)=>b.calls-a.calls).forEach(row=>{const tr=el('tr');add(tr,add(el('td'),el('strong','',siteById(row.siteId)?.name||row.siteId),el('div','muted',row.model)),el('td','',({relay:'正常调用',summary:'自动摘要',test:'手动测试'})[row.kind]||row.kind),el('td','',`${row.calls||0} / ${row.errors||0} / ${row.cancelled||0}`),el('td',row.errors?'error-text':'',metricPercent(row.errorRate)),el('td','',metricNumber(row.tps,1)),el('td','',metricSeconds(row.avgFirstOutputMs)),el('td','',metricSeconds(row.avgLatencyMs)),el('td','',`${metricNumber(row.inputTokens)} / ${metricNumber(row.outputTokens)}`),el('td','',metricNumber(row.tpsSamples)));add(body,tr);});add(table,body);add(root,add(el('div','table-wrap'),table));
}
function field(label,name,value,type='text',help=''){
  const wrap=el('label','field'),input=el(type==='textarea'?'textarea':'input');input.name=name;input.value=value??'';if(type!=='textarea')input.type=type;add(wrap,el('span','',label),input);if(help)add(wrap,el('small','',help));return wrap;
}
function selectField(label,name,value,options){const wrap=el('label','field'),select=el('select');select.name=name;options.forEach(([v,t])=>{const op=el('option','',t);op.value=v;op.selected=v===value;add(select,op);});return add(wrap,el('span','',label),select);}
function check(label,name,value){const wrap=el('label','check'),input=el('input');input.type='checkbox';input.name=name;input.checked=!!value;return add(wrap,input,el('span','',label));}
function showEditor(title){$('editor-title').textContent=title;$('editor-error').textContent='';$('save').disabled=false;$('editor').showModal();}
function openSite(site){
  editing={type:'site',id:site?.id};const s=site||{name:'',baseURL:'',enabled:true,protocol:'responses',models:[],timeoutMs:60000,firstOutputTimeoutMs:90000,maxConcurrency:2,rpm:0,retryStatuses:[401,403,408,429,500,502,503,504],headers:{},bodyOverrides:{}};
  const fields=$('editor-fields');fields.replaceChildren();
  add(fields,add(el('div','fields-grid'),field('站点名称','name',s.name),selectField('请求协议','protocol',s.protocol,[['responses','OpenAI Responses'],['chat','Chat Completions']])),field('API 地址','baseURL',s.baseURL,'url','填写完整的 API 基础地址，例如 https://example.com/v1。'),field('模型列表','models',(s.models||[]).join('\n'),'textarea','每行一个模型 ID。'),field('密钥引用','credentialRef',s.credentialRef,'text','只填写本地凭据引用；不要粘贴真实 API Key。'),add(el('div','fields-grid'),field('请求超时（毫秒）','timeoutMs',s.timeoutMs,'number'),field('首输出等待上限（毫秒）','firstOutputTimeoutMs',s.firstOutputTimeoutMs??90000,'number'),field('最大并发','maxConcurrency',s.maxConcurrency,'number'),field('每分钟请求上限（0 为不限）','rpm',s.rpm,'number')),field('重试的 HTTP 状态码','retryStatuses',(s.retryStatuses||[]).join(', '),'text','使用逗号分隔，例如 429, 500, 502, 503。'),field('自定义请求头（JSON）','headers',JSON.stringify(s.headers||{},null,2),'textarea','仅用于非凭据请求头，例如 {"X-Client": "route-pool"}。'),field('请求参数覆盖（JSON）','bodyOverrides',JSON.stringify(s.bodyOverrides||{},null,2),'textarea','例如 {"store": false}。'),check('自动摘要接续（Responses 满足任一条件即尝试摘要：预计输入 10 万 tokens、跨站历史 90 步、本站 90 次请求或 80 条用户消息）','autoContinue',s.autoContinue),el('small','hint','会额外调用本站模型生成摘要并轮换上游会话；原聊天记录保留。摘要仅在内存暂存，服务重启后清除。失败时按候选顺序换站。'),check('启用此站点','enabled',s.enabled));if(s.sourceProviderId){const ref=fields.querySelector('[name="credentialRef"]');ref.readOnly=true;ref.nextElementSibling.textContent='凭据随 DSH 来源读取。';}showEditor(site?'编辑站点':'新增站点');
}
function openGroup(group){
  editing={type:'group',id:group?.id,candidates:clone(group?.candidates||[])};const fields=$('editor-fields');fields.replaceChildren();
  add(fields,add(el('div','fields-grid'),field('分组名称','name',group?.name||''),field('模型别名','alias',group?.alias||'','text','客户端填写的模型名称。')),check('启用此分组','enabled',group?group.enabled:true),check('允许候选线路使用不同模型','allowModelFallback',group?.allowModelFallback),el('div','hint','候选线路从上到下依次尝试。同一模型的不同站点可直接互为备用。'));
  const retryField=field('自动重试时限（分钟）','retryMinutes',group?.retryMinutes??10,'number','0–60 分钟。0 仅保留原有两次尝试。临时故障会自动等待并重试，可能额外计费。开始输出后不再重发。');
  Object.assign(retryField.querySelector('input'),{min:'0',max:'60',step:'1',required:true});
  add(fields,retryField);
  const container=el('div');container.id='candidate-list';add(fields,add(el('div'),el('div','inline-label','候选线路 · 按优先级排列'),container,button('＋ 添加候选线路',()=>{editing.candidates.push({siteId:state.config.sites[0]?.id||'',model:state.config.sites[0]?.models?.[0]||''});drawCandidates();})));drawCandidates();showEditor(group?'编辑路由分组':'新增路由分组');
}
function drawCandidates(){
  const container=$('candidate-list');container.replaceChildren();if(!editing.candidates.length)add(container,el('p','hint','尚未添加候选线路。'));
  editing.candidates.forEach((candidate,index)=>{
    const row=el('div','candidate'),select=el('select');select.setAttribute('aria-label','候选站点 '+(index+1));const blank=el('option','','选择站点');blank.value='';add(select,blank);state.config.sites.forEach(s=>{const op=el('option','',s.name+(s.enabled?'':'（已停用）'));op.value=s.id;add(select,op);});select.value=candidate.siteId;
    const input=el('input');input.value=candidate.model;input.placeholder='模型 ID';input.setAttribute('aria-label','候选模型 '+(index+1));const list=el('datalist');list.id='models-'+index;(siteById(candidate.siteId)?.models||[]).forEach(m=>{const op=el('option');op.value=m;add(list,op);});input.setAttribute('list',list.id);input.addEventListener('input',()=>candidate.model=input.value);
    select.addEventListener('change',()=>{candidate.siteId=select.value;candidate.model=siteById(select.value)?.models?.[0]||'';drawCandidates();});
    const move=delta=>{const target=index+delta;if(target<0||target>=editing.candidates.length)return;[editing.candidates[index],editing.candidates[target]]=[editing.candidates[target],editing.candidates[index]];drawCandidates();};const up=button('↑',()=>move(-1)),down=button('↓',()=>move(1)),remove=button('×',()=>{editing.candidates.splice(index,1);drawCandidates();});up.disabled=index===0;down.disabled=index===editing.candidates.length-1;up.setAttribute('aria-label','向上移动');down.setAttribute('aria-label','向下移动');remove.setAttribute('aria-label','移除候选');add(row,el('span','candidate-index',index+1),select,input,add(el('div','actions'),up,down,remove),list);add(container,row);
  });
}
function parseObject(text,label){let value;try{value=JSON.parse(text||'{}');}catch{throw new Error(label+'需要填写有效 JSON。');}if(!value||typeof value!=='object'||Array.isArray(value))throw new Error(label+'必须是 JSON 对象。');return value;}
function integer(form,name,label,min){const raw=form.get(name);const n=Number(raw);if(raw===''||!Number.isInteger(n)||n<min)throw new Error(label+'必须是大于等于 '+min+' 的整数。');return n;}
$('editor-form').addEventListener('submit',async event=>{
  event.preventDefault();if(saving)return;const form=new FormData(event.currentTarget),config=clone(state.config);$('editor-error').textContent='';
  try{
    const name=String(form.get('name')||'').trim();if(!name)throw new Error('请填写名称。');
    if(editing.type==='site'){
      const baseURL=String(form.get('baseURL')||'').trim();let parsed;try{parsed=new URL(baseURL);}catch{throw new Error('请填写有效的 API 地址。');}if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password)throw new Error('API 地址需要使用 HTTP 或 HTTPS，且不能包含用户名和密码。');
      const models=[...new Set(String(form.get('models')||'').split(/[\n,，]/).map(x=>x.trim()).filter(Boolean))];if(!models.length)throw new Error('请至少填写一个模型。');
      const headers=parseObject(form.get('headers'),'请求头');if(Object.keys(headers).some(k=>/authorization|api[-_]?key|token|cookie|secret/i.test(k)))throw new Error('凭据请通过密钥引用设置，不要写在自定义请求头中。');if(Object.values(headers).some(v=>typeof v!=='string'))throw new Error('请求头的值需要是字符串。');
      const statuses=String(form.get('retryStatuses')||'').split(/[,，\s]+/).filter(Boolean).map(Number);if(statuses.some(n=>!Number.isInteger(n)||n<100||n>599))throw new Error('HTTP 状态码应为 100 到 599 的整数。');
      const old=config.sites.find(s=>s.id===editing.id)||{};const site={...old,id:editing.id||uid('site'),name,baseURL,protocol:form.get('protocol'),autoContinue:form.has('autoContinue'),enabled:form.has('enabled'),credentialRef:String(form.get('credentialRef')||'').trim(),models,headers,timeoutMs:integer(form,'timeoutMs','请求超时',1),firstOutputTimeoutMs:integer(form,'firstOutputTimeoutMs','首输出等待',1000),maxConcurrency:integer(form,'maxConcurrency','最大并发',1),rpm:integer(form,'rpm','RPM',0),retryStatuses:[...new Set(statuses)],bodyOverrides:parseObject(form.get('bodyOverrides'),'请求参数覆盖')};if(editing.id)config.sites[config.sites.findIndex(s=>s.id===editing.id)]=site;else config.sites.push(site);
    }else{
      const alias=String(form.get('alias')||'').trim();if(!alias)throw new Error('请填写客户端使用的模型别名。');if(config.groups.some(g=>g.id!==editing.id&&g.alias===alias))throw new Error('该模型别名已被其他分组使用。');const candidates=editing.candidates.map(c=>({siteId:c.siteId,model:c.model.trim()}));if(!candidates.length||candidates.some(c=>!siteById(c.siteId)||!c.model))throw new Error('请至少配置一条完整的候选站点和模型。');const allowModelFallback=form.has('allowModelFallback');if(!allowModelFallback&&new Set(candidates.map(c=>c.model)).size>1)throw new Error('候选模型不同，请开启「允许候选线路使用不同模型」，或改为相同模型。');const old=config.groups.find(g=>g.id===editing.id)||{};const group={...old,id:editing.id||uid('group'),name,alias,retryMinutes:integer(form,'retryMinutes','自动重试时限',0),enabled:form.has('enabled'),allowModelFallback,candidates};if(editing.id)config.groups[config.groups.findIndex(g=>g.id===editing.id)]=group;else config.groups.push(group);
    }
    $('save').disabled=true;$('save').textContent='保存中…';await persist(config);$('editor').close();
  }catch(e){$('editor-error').textContent=e.message;}finally{$('save').disabled=false;$('save').textContent='保存配置';}
});
$('close-dialog').addEventListener('click',()=>{if(!saving)$('editor').close();});$('cancel-dialog').addEventListener('click',()=>{if(!saving)$('editor').close();});$('editor').addEventListener('cancel',e=>{if(saving)e.preventDefault();});
$('refresh').addEventListener('click',refresh);
$('import').addEventListener('click',async event=>{const b=event.currentTarget;b.disabled=true;b.textContent='导入中…';try{acceptState(await api('/api/import-dsh',{}));notice('DSH 站点已导入，密钥保留为本地引用。');}catch(e){notice(e.message,true);}finally{b.disabled=false;b.textContent='导入 DSH 站点';}});
$('add').addEventListener('click',()=>page==='groups'?openGroup():openSite());
document.querySelectorAll('[data-page]').forEach(b=>b.addEventListener('click',()=>{page=b.dataset.page;render();if(page==='metrics')refreshMetrics();}));
setInterval(()=>{if(page==='metrics'&&!document.hidden&&!metricsLoading)refreshMetrics();},15000);
refresh();
