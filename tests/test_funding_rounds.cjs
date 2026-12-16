const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const model = require('../dist/finance.js');
const manifest = require('../docs/bootstrap/bioai_funding_relations_v1.json');
const source = fs.readFileSync('dist/app.js','utf8');
const name = node => node?.name_zh || node?.name || node?.slug || '';
// Real reviewed facts, synthetic IDs. No work directory, network or database needed.
const graph = {nodes: manifest.entities.map(e=>({...e,id:e.slug})), edges: manifest.rounds.flatMap(r=>r.investors.map((p,i)=>({
  id:r.key+'-'+i,event_id:r.key,subject_id:p.entity_slug,object_id:r.recipient_slug,predicate:'invests_in',
  title:r.title,stage:r.stage,amount:r.amount,display_date:r.published_at,evidence_count:r.source_keys.length,
})))};
const events = manifest.rounds.map(r=>({id:r.key,title:r.title,event_type:'funding',display_date:r.published_at,
  evidence_count:r.source_keys.length,details:{...r},companies:graph.nodes.filter(n=>n.slug===r.recipient_slug)}));
function view(api) {
  const elements=new Map();
  function element(key) {
    if(elements.has(key))return elements.get(key);
    const el={innerHTML:'',className:'',value:'',dataset:{},focused:false,
      removeAttribute(){},setAttribute(){},focus(){this.focused=true},
      querySelector(selector){
        if(selector==='#atlas-event')return this.innerHTML.includes('id="atlas-event"')?element(selector):null;
        const match=selector.match(/^\[data-atlas-(kind|view)="([^"]*)"\]$/);
        return match?this.querySelectorAll(`[data-atlas-${match[1]}]`).find(b=>b.dataset[match[1]==='kind'?'atlasKind':'atlasView']===match[2])||null:null;
      },
      querySelectorAll(selector){
        const key=selector==='[data-atlas-kind]'?'atlasKind':selector==='[data-atlas-view]'?'atlasView':null;
        if(!key)return [];
        const attr=key==='atlasKind'?'kind':'view',matches=[...this.innerHTML.matchAll(new RegExp('data-atlas-'+attr+'="([^"]*)"','g'))];
        return matches.map((m,i)=>{const button=element(selector+i);button.dataset[key]=m[1];return button;});
      }};
    elements.set(key,el);return el;
  }
  const tr=(key,vars={})=>key.replace(/\{(\w+)\}/g,(_,k)=>vars[k]??'');
  const context={api,$:element,content:element('content'),window:{BioAIFinance:model},
    l:{companyName:name,label:x=>x},tr,date:x=>String(x||'').slice(0,10),epoch:1,page:0,heading:()=>'',
    anchor:()=>'',pager:()=>'',wireFilters(){},filters:()=>'',empty:()=>'<p>empty</p>',
    predicates:{collaborates_with:'合作'},timelineFilters:{q:'',days:'30'},
    eventParams:state=>new URLSearchParams({days:state.days,q:state.q}),URLSearchParams};
  vm.runInNewContext(source.slice(source.indexOf('  const esc = '),source.indexOf('  const names = '))+
    source.slice(source.indexOf('  const hotFilters ='),source.indexOf('  async function academic(n)')),context);
  return {context,$:element,hot:()=>context.hot(1),finance:()=>context.financing(1)};
}
const cardCount=html=>(html.match(/data-funding-round=/g)||[]).length;
const section=(html,key)=>html.split(`data-funding-round="${key}"`)[1]?.split('</article>')[0]||'';
test('99 verified edges produce 14 investor groups and 15 funding disclosures without adding round amounts',()=>{
  assert.equal(graph.edges.length,99);
  const groups=model.investments(graph,name,events), all=model.rounds(graph,events,name);
  assert.equal(groups.length,14);assert.equal(all.length,15);
  assert.equal(groups.reduce((count,g)=>count+g.investors.length,0),99);
  assert.equal(groups.find(g=>g.edge.event_id==='lila-2025-10-a').investors.length,20);
  assert.equal(all.find(g=>g.edge.event_id==='moleculemind-2026-06-a-series').amount,'');
  assert.equal(all.find(g=>g.edge.event_id==='vitaura-2026-12-combined').amount,'近2亿元（报道合并口径）');
  assert.equal(all.find(g=>g.edge.event_id==='insilico-2025-03-e').investors.length,0);
});
test('shared approved event IDs merge unparseable same-round references and distinct rounds stay separate',()=>{
  const records=[{id:'a',title:'First source',excerpt:'unparseable',funding_event_ids:['same']},
    {id:'b',title:'Another source',excerpt:'also short',funding_event_ids:['same']},
    {id:'c',title:'Different round',excerpt:'short',funding_event_ids:['next']}];
  const grouped=model.group(records);
  assert.equal(grouped.length,2);assert.deepEqual(grouped[0].sources.map(r=>r.id),['a','b']);
  assert.deepEqual([...grouped[0].events],['same']);
});
test('equal display names keep distinct identities, while invalid and repeated edges never multiply counts',()=>{
  const fixture={nodes:[{id:'a',name:'Equal'},{id:'b',name:'Equal'},{id:'r',name:'Recipient'}],edges:[
    {event_id:'e',predicate:'invests_in',subject_id:'a',object_id:'r'},
    {event_id:'e',predicate:'invests_in',subject_id:'b',object_id:'r'},
    {event_id:'e',predicate:'invests_in',subject_id:'a',object_id:'r'},
    {event_id:'e',predicate:'invests_in',subject_id:'missing',object_id:'r'},
    {event_id:'e',predicate:'invests_in',subject_id:'r',object_id:'r'}]};
  assert.equal(model.investments(fixture,name)[0].investorNodes.length,2);
  assert.equal(model.graphSlice(fixture).edges.length,2);
});
test('default HOT shows complete grouped lists, one amount per group and no dense network',async()=>{
  const v=view(async()=>graph);await v.hot();const html=v.$('#results').innerHTML;
  assert.equal(cardCount(html),14);assert.doesNotMatch(html,/<svg/);
  assert.match(html,/关系 99 条/);
  const lila=section(html,'lila-2025-10-a');
  assert.equal((lila.match(/<li>/g)||[]).length,20);
  assert.equal((lila.match(/\$350 million/g)||[]).length,1);
  assert.match(lila,/<details><summary>展开其余投资方（16）/);
  const combined=section(html,'vitaura-2026-12-combined');
  assert.match(combined,/合并披露，未拆分各轮金额与投资方/);
  assert.equal((combined.match(/近2亿元（报道合并口径）/g)||[]).length,1);
});
test('graph mode draws a small selected event, refuses a large event, and retains every group',async()=>{
  let calls=0;const v=view(async()=>{calls++;return graph;});await v.hot();
  v.$('#results').querySelector('[data-atlas-view="graph"]').onclick();
  assert.match(v.$('#results').innerHTML,/<svg/);assert.equal(cardCount(v.$('#results').innerHTML),14);
  assert.equal(v.$('#results').querySelector('[data-atlas-view="graph"]').focused,true);
  const select=v.$('#atlas-event');select.value='lila-2025-10-a';select.onchange();
  const html=v.$('#results').innerHTML;
  assert.doesNotMatch(html,/<svg/);assert.match(html,/本组参与方较多/);assert.equal(cardCount(html),14);
  assert.equal(calls,1);assert.equal(select.focused,true);
});
test('relationship filters retain cooperation, company links and event evidence without another API request',async()=>{
  const mixed={...graph,edges:[...graph.edges,{event_id:'cooperation',subject_id:graph.nodes[0].id,
    object_id:graph.nodes[1].id,predicate:'collaborates_with',title:'Cooperation',evidence_count:1}]};
  let calls=0;const v=view(async()=>{calls++;return mixed;});await v.hot();
  v.$('#results').querySelector('[data-atlas-kind="other"]').onclick();
  let html=v.$('#results').innerHTML;
  assert.match(html,/关系 1 条/);assert.match(html,/data-event="cooperation"/);assert.match(html,/#company\//);
  assert.equal(cardCount(html),0);
  v.$('#results').querySelector('[data-atlas-kind="invests_in"]').onclick();
  html=v.$('#results').innerHTML;assert.equal(cardCount(html),14);assert.doesNotMatch(html,/data-event="cooperation"/);
  assert.equal(calls,1);
});
test('one event with multiple funding recipients keeps all directed pairs',async()=>{
  const fixture={nodes:[{id:'a',name:'Investor'},{id:'r1',name:'RecipientOne'},{id:'r2',name:'RecipientTwo'}],edges:[
    {event_id:'multi',subject_id:'a',object_id:'r1',predicate:'invests_in',title:'Joint round'},
    {event_id:'multi',subject_id:'a',object_id:'r2',predicate:'invests_in',title:'Joint round'}]};
  const v=view(async()=>fixture);await v.hot();const html=v.$('#results').innerHTML;
  assert.match(html,/RecipientOne/);assert.match(html,/RecipientTwo/);assert.match(html,/关系 2 条/);
});
test('financing preserves anonymous events, cumulative boundaries and both references for the same round',async()=>{
  const rows=[{id:'a',title:'First report',excerpt:'short',funding_event_ids:['isomorphic-2026-05-b'],published_at:'2026-05-01'},
    {id:'b',title:'Second report',excerpt:'other',funding_event_ids:['isomorphic-2026-05-b'],published_at:'2026-05-01'}];
  const v=view(async path=>path.startsWith('/api/graph')?graph:path.startsWith('/api/events')?{items:events,total:15}:{items:rows,total:2});
  await v.finance();const html=v.$('#fund-approved').innerHTML;
  assert.equal(cardCount(html),15);
  assert.match(section(html,'moleculemind-2026-06-a-series'),/累计融资额不计作单轮金额/);
  assert.match(section(html,'insilico-2025-03-e'),/投资方未具名/);
  assert.match(v.$('#fund-stream').innerHTML,/同轮 2 篇/);
  assert.match(v.$('#fund-focus').innerHTML,/原文披露 · 已关联核验事件/);
  assert.match(v.$('#fund-focus').innerHTML,/data-record="a"/);assert.match(v.$('#fund-focus').innerHTML,/data-record="b"/);
});
test('graph failure is not presented as an anonymous investor and record failure does not hide funding',async()=>{
  const v=view(async path=>{if(path.startsWith('/api/events'))return {items:events,total:15};throw Error('offline');});
  await v.finance();const html=v.$('#fund-approved').innerHTML;
  assert.equal(cardCount(html),15);assert.match(html,/投资关系暂未载入/);assert.doesNotMatch(html,/投资方未具名/);
  assert.match(v.$('#fund-stream').innerHTML,/data-refresh-edition/);
});
test('source strings are escaped and a stale HOT response cannot replace the active route',async()=>{
  const unsafe={nodes:[{id:'a',name:'<img src=x>'},{id:'b',name:'Recipient'}],edges:[{event_id:'" onfocus="evil',subject_id:'a',object_id:'b',predicate:'invests_in',title:'<script>evil</script>'}]};
  const v=view(async()=>unsafe);await v.hot();assert.doesNotMatch(v.$('#results').innerHTML,/<script>|<img| onfocus="evil/);
  assert.match(v.$('#results').innerHTML,/&lt;img/);
  const stale=view(async()=>graph);const pending=stale.hot();stale.context.epoch=2;await pending;
  assert.equal(stale.$('#results').innerHTML,'');
});

test('investor search labels a matching subset and links back to all recipient rounds',async()=>{
  const subset={nodes:graph.nodes,edges:[graph.edges[0]]};
  const v=view(async path=>path.startsWith('/api/graph')?subset:path.startsWith('/api/events')?{items:[events[0]],total:1}:{items:[],total:0});
  vm.runInNewContext('financeFilters.q="Selected investor"',v.context);
  await v.finance();const html=v.$('#fund-approved').innerHTML;
  assert.match(html,/匹配投资方 1/);assert.doesNotMatch(html,/具名投资方 1/);
  assert.match(html,/#hot\/finance\?q=/);assert.match(html,/查看该公司的全部融资/);
});
