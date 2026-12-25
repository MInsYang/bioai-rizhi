const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const model = require('../dist/finance.js');
const { createLocale } = require('../dist/locale.js');

const row = {
  id:'one', title:'孵化企业甲方生物完成超8000万元A2轮融资', company_name:'公告发布方',
  excerpt:'今日，孵化企业甲方生物宣布完成 A2 轮超 8000 万元人民币融资交割，A 轮累计融资超 1.2 亿元。本轮融资由投资机构甲、和玉资本等境内外机构领投。合作伙伴丙参与研发。',
  source_name:'官方来源', published_at:'2026-01-01',canonical_url:'https://example.org/one',
};
const press = {id:'two',company_name_en:'Lab Co',title:'Lab Co announces Series B investment round',published_at:'2026-02-01',excerpt:'Lab Co announces it has raised $2.1 Billion in Series B funding. The financing round is led by Partner A, with participation from others.'};
test('the recipient is not the publishing incubator, the round is not its cumulative total',()=>{
  const d=model.disclosure(row);
  assert.equal(d.amount,'超8000万元人民币');
  assert.equal(d.stage,'A2轮');assert.equal(d.recipient,'甲方生物');
  assert.deepEqual(d.investors,['投资机构甲','和玉资本']);
  assert.ok(row.excerpt.includes(d.proof));
});
test('no co-mentions, plans, negated leads, academic rows or incomplete directories can create a link',()=>{
  for (const changes of [
    {title:'甲方生物计划完成融资'}, {academic:{}}, {content_level:'index_metadata'},
    {excerpt:row.excerpt.replace('本轮融资由','本轮融资并非由')},
    {excerpt:row.excerpt.replace('本轮融资由','乙方生物宣布完成另一笔融资。本轮融资由')},
    {excerpt:row.excerpt.replace('投资机构甲','某公司没有投资')},
    {excerpt:'投资机构甲参与会议。甲方生物与乙方公司研发合作。'},
    {excerpt:'甲方生物宣布完成B轮融资。融资由合作伙伴支持。'},
  ]) assert.ok(!model.disclosure({...row,...changes})?.investors.length);
  assert.equal(model.disclosure({...press,company_name_en:'Different Source'}), null);
  assert.equal(model.disclosure({...press,excerpt:press.excerpt.replace('led by','not led by')}).investors.length,0);
});
test('a funding announcement without investors is retained and no diagram is fabricated',()=>{
  const [entry]=model.group([{...row,excerpt:'甲方生物宣布完成 A2 轮超 8000 万元人民币融资交割。资金用于研发。'}]);
  assert.deepEqual(entry.data.investors,[]);
  assert.equal(entry.sources.length,1);
  assert.equal(model.group([]).length,0);
});
test('same-day exact rounds merge, retain all references and prefer the explicit investor evidence',()=>{
  const second={...press,id:'three',funding_event_ids:['approved'],excerpt:press.excerpt.split(' The')[0]};
  const other={...press,id:'four',excerpt:press.excerpt.replace('Series B','Series C')};
  const [merged,distinct]=model.group([second,press,other]);
  assert.deepEqual(merged.sources.map(r=>r.id),['three','two']);
  assert.deepEqual([...merged.events],['approved']);assert.equal(merged.source.id,'two');
  assert.deepEqual(merged.data.investors,['Partner A']);assert.equal(merged.data.amount,'$2.1 Billion');
  assert.equal(distinct.data.stage,'Series C');
  assert.equal(model.group([press,{...second,published_at:'2026-01-01'}]).length,2);
});
test('verified funding is directional, per event and recipient, with no repeated total for a syndicate',()=>{
  const edge={event_id:'evt',subject_id:'a',object_id:'c',amount:'$7M',predicate:'invests_in'};
  const result=model.investments({nodes:['a','b','c'].map(id=>({id})),edges:[edge,edge,{...edge,subject_id:'b'},
    {...edge,subject_id:'missing'}, {...edge,subject_id:'c'}, {...edge,predicate:'collaborates_with',object_id:'b'}]},c=>c.id);
  assert.equal(result.length,1);assert.equal(result[0].recipient,'c');assert.deepEqual(result[0].investors,['a','b']);
  assert.equal(result[0].edge.amount,'$7M');
});
const source=fs.readFileSync('dist/app.js','utf8');
function view(api,lang='zh-CN'){
  const l=createLocale({location:new URL('https://example.org/?lang='+lang),localStorage:{getItem:()=>null}});
  const nodes=new Map(), $=k=>{
    if (!nodes.has(k)) nodes.set(k,{innerHTML:'',removeAttribute(){},querySelectorAll(){return []}});
    return nodes.get(k);
  };
  const context={api,$,content:{innerHTML:''},window:{BioAIFinance:model},l,tr:l.t,date:l.date,
    epoch:1,page:0,heading:()=>'',anchor:()=>'',pager:()=>'',wireFilters(){},filters:()=>'',
    timelineFilters:{days:'30',q:''},eventParams:state=>new URLSearchParams({days:state.days}),URLSearchParams};
  vm.runInNewContext(source.slice(source.indexOf('  const esc = '),source.indexOf('  const names = '))+
    source.slice(source.indexOf('  const hotFilters ='),source.indexOf('  async function hot(n)')),context);
  return {context,$,run:()=>context.financing(1)};
}
test('empty graph keeps both the raw evidence and the reviewed event with no investor',async()=>{
  const paths=[],v=view(async path=>{
    paths.push(path);
    if(path.startsWith('/api/graph'))return {nodes:[],edges:[]};
    if(path.startsWith('/api/events'))return {items:[{id:'e1',title:'Funding reviewed',evidence_count:1}]};
    return {total:1,items:[{...row,title:row.title+' <script>hi</script>'}]};
  });
  await v.run();
  assert.equal(paths.length,3);
  assert(paths.some(p=>p.includes('industry_event=funding')&&p.includes('offset=0')));
  assert(paths.some(p=>p.includes('predicate=invests_in')&&!p.includes('event_type=')));
  assert(paths.every(p=>p.includes('days=0')));
  assert.match(v.$('#fund-focus').innerHTML,/待核验/);assert.match(v.$('#fund-focus').innerHTML,/data-record="one"/);
  assert.doesNotMatch(v.$('#fund-focus').innerHTML,/<script>|data-event=/);
  assert.match(v.$('#fund-approved').innerHTML,/Funding reviewed/);
  assert.doesNotMatch(v.$('#fund-approved').innerHTML,/fund-flow/);
});
test('funding results remain usable if another endpoint fails and a stale route cannot write results',async()=>{
  const v=view(async path=>{if(!path.startsWith('/api/records'))throw Error('busy');return {items:[row],total:1}},'en');
  await v.run();assert.match(v.$('#fund-focus').innerHTML,/Unverified/);
  assert.match(v.$('#fund-approved').innerHTML,/data-refresh-edition/);
  const stale=view(async()=>({items:[row],nodes:[],edges:[],total:1}));
  const pending=stale.run();stale.context.epoch=2;await pending;
  assert.equal(stale.$('#fund-focus').innerHTML,'');assert.equal(stale.$('#fund-approved').innerHTML,'');
});
test('the front page and Hot atlas both expose the funding route, with dependencies loaded in order',()=>{
  const html=fs.readFileSync('dist/index.html','utf8');
  assert.match(source,/href="#hot\/finance"/);
  assert.match(source,/\["#hot\/finance", tr\("投融资"\)\]/);
  assert(html.includes('/finance.js?v=')&&html.indexOf('/finance.js?v=')<html.indexOf('/app.js?v='));
  assert.match(source,/current === 'hot' && slug === 'finance'/);
});


const {clips} = require('../docs/bootstrap/bioai_vitaura_clips_v1.json');
const [combined, june] = clips;
test('a joint two-round article names shareholders without fabricating a per-round allocation',async()=>{
  const d = model.disclosure(combined);
  assert.equal(d.recipient,'百曜科技');
  assert.equal(d.combined,true);
  assert.equal(d.stage,'连续两轮融资');
  assert.deepEqual(d.investors,['华控基金','康君资本','零一创投','凯泰资本','齐济投资']);
  assert.equal(d.amount,'近2亿元');
  assert.ok(combined.excerpt.includes(d.proof));
  for (const key of ['尚未宣布完成','否认宣布完成']) {
    assert.equal(model.disclosure({...combined,excerpt:combined.excerpt.replace('宣布完成',key)}),null);
  }
  assert.equal(model.disclosure({...combined,title:combined.title.replace('2亿','3亿')}),null);
  const v=view(async path=>path.startsWith('/api/records') ?
    {total:1,items:[{...combined,id:'article',company_name:'百曜科技',company_slug:'vitaura',source_name:combined.publisher,canonical_url:combined.url}]} :
    {edges:[],nodes:[],items:[]});
  await v.run();
  const html=v.$('#fund-focus').innerHTML;
  assert.match(html,/报道摘录 · 待核验/);
  assert.match(html,/报道列出的股东/);
  assert.match(html,/两轮合并披露/);
  assert.match(html,/fund-flow combined/);
  assert.match(html,/#company\/vitaura/);
  assert.doesNotMatch(html,/本轮总额|已核验投资/);
});
test('different investor roles stay on the named round and absent investors are not invented',()=>{
  const d=model.disclosure(june);
  assert.deepEqual(d.investors,['国新创投基金','道彤资本','云启资本','峰瑞资本','BV百度风投']);
  assert.ok(june.excerpt.includes(d.proof));
  assert.ok(!model.disclosure({...june,excerpt:june.excerpt.replace('领投','未领投')})?.investors.length);
  const release=require('../docs/bootstrap/bioai_industry_vitaura_v1.json').event_candidates[0];
  const official=model.disclosure({title:release.title_original,excerpt:release.evidence.retained_content_text});
  assert.equal(official.amount,'数千万元');
  assert.equal(official.stage,'战略');
  assert.deepEqual(official.investors,[]);
});
test('funding search links restore a bounded query and allow edits',()=>{
  const ctx={URLSearchParams,location:{hash:'#hot/finance?q='+encodeURIComponent('百曜科技')},financeFilters:{days:'30',focus:'stale',start:'2026-01-01'},history:{replaceState(a,b,v){ctx.location.hash=v;}}};
  vm.runInNewContext(source.slice(source.indexOf('  function updateFundingLink'),source.indexOf('  function wireFilters'))+
    source.slice(source.indexOf('  function restoreFundingSearch'),source.indexOf('  window.addEventListener("hashchange"')),ctx);
  assert.equal(ctx.financeFilters.q,'百曜科技');assert.equal(ctx.financeFilters.start,'');assert.equal(ctx.financeFilters.days,'0');
  ctx.financeFilters.q='A & B';ctx.updateFundingLink(ctx.financeFilters);assert.equal(ctx.location.hash,'#hot/finance?q=A%20%26%20B');
  ctx.financeFilters.q='';ctx.updateFundingLink(ctx.financeFilters);assert.equal(ctx.location.hash,'#hot/finance');
  ctx.location.hash='#hot/finance?q='+'a'.repeat(200);ctx.restoreFundingSearch();assert.equal(ctx.financeFilters.q.length,160);
});

test('official title leads load only on demand and never show amount or investor graphics',async()=>{
  const requests=[];
  const v=view(async path=>{
    requests.push(path);
    if(path.includes('industry_event=funding_index'))return {total:1,items:[{id:'lead',title:'Alpha raises $1M',source_name:'Official index',canonical_url:'https://example.org/one',content_level:'index_metadata'}]};
    return {edges:[],nodes:[],items:[],total:0};
  });
  await v.run();
  const pane=v.$('#fund-index');pane.open=true;
  await pane.ontoggle();await pane.ontoggle();
  assert.equal(requests.filter(p=>p.includes('industry_event=funding_index')).length,1);
  assert.ok(requests.at(-1).includes('collection_mode=index_metadata'));
  const html=v.$('#fund-index-results').innerHTML;
  assert.match(html,/Official index/);assert.match(html,/未注明发布日期/);
  assert.doesNotMatch(html,/fund-flow|data-event|data-funding-round/);
});
