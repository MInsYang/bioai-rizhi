const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const code = fs.readFileSync('dist/app.js','utf8');
const {createLocale} = require('../dist/locale.js');
function front(api, language='zh-CN') {
  const columns = new Map();
  const content = {innerHTML:'',querySelector(key){
    if (!key.startsWith('[data-edition=')) return null;
    const name=key.split('"')[1];
    if (!columns.has(name)) columns.set(name,{innerHTML:''});
    return columns.get(name);
  }};
  const l=createLocale({location:new URL('https://bioai.example/?lang='+language),localStorage:{getItem:()=>null}});
  const ctx=vm.createContext({l,api,content,epoch:1,focusTopics:[],types:{},tr:l.t,esc:value=>String(value??'').replaceAll('<','&lt;').replaceAll('>','&gt;'),date:l.date,anchor:()=>''});
  vm.runInContext(code.slice(code.indexOf('  const isDirectory ='),code.indexOf('  function paperLabels(')),ctx);
  return {ctx,content,columns,render:()=>ctx.frontpage(1)};
}
test('desk, guide and industry reports are usable while journal request is outstanding',async()=>{
  let done;
  const fixture = front(path=>{
    if(path.includes('academic=true'))return new Promise(resolve=>done=resolve);
    if(path.includes('academic=false'))return {items:[{id:'a',title:'A <script> report',source_name:'Author',fetched_at:'2026-12-01'}]};
    if(path.includes('overview'))return {companies:132};
    return {items:[]};
  });
  const rendering=fixture.render();
  assert.match(fixture.content.innerHTML,/id="edition-search"/);
  assert.match(fixture.content.innerHTML,/href="\/guides\/virtual-cell-models"/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(fixture.columns.get('industry').innerHTML,/A &lt;script&gt; report/);
  assert.match(fixture.columns.get('companies').innerHTML,/132/);
  assert.ok(!fixture.columns.has('papers'));
  fixture.ctx.epoch=2;
  done({items:[]});await rendering;
  assert.ok(!fixture.columns.has('papers'),'late responses cannot overwrite another route');
});
test('one failing source has a retry action; rate limits and other desks are respected',async()=>{
  const attempts={};
  const f=front(async path=>{
    attempts[path]=(attempts[path]||0)+1;
    if(path.includes('events'))throw Object.assign(new Error('throttled'),{status:429});
    if(path.includes('academic=false'))throw Error('transient');
    return {items:[]};
  },'en');
  await f.render();
  assert.match(f.columns.get('ev').innerHTML,/data-refresh-edition/);
  assert.match(f.columns.get('industry').innerHTML,/temporarily unavailable/);
  assert.doesNotMatch(f.columns.get('papers').innerHTML,/temporarily unavailable/);
  for(const [key,n] of Object.entries(attempts)) assert.equal(n,key.includes('academic=false')?2:1);
});
test('search and topic navigation use the source API across all dates; pagination stays scoped',()=>{
  const handlers=[],newsState={},location={hash:''};
  vm.runInNewContext(code.slice(code.indexOf('  content.addEventListener("submit"'),code.indexOf('    const ev = e.target.closest("[data-event]")')).split('  content.addEventListener("click", (e) => {\n    const ev')[0].replace(/  content\.addEventListener\("click", \(e\) => \{\n$/,''),{content:{addEventListener:(_,cb)=>handlers.push(cb)},location,newsState,current:'frontpage'});
  handlers[0]({preventDefault(){},target:{id:'edition-search',elements:{q:{value:' 晶泰 '}}}});
  assert.equal(newsState.q,'晶泰');assert.equal(location.hash,'#news');assert.equal(newsState.days,'0');
  handlers[1]({target:{closest:key=>key==='a'?{getAttribute:()=>'#topic/virtual-cell'}:null}});
  assert.equal(newsState.q,'');assert.equal(newsState.kind,'');
  assert.match(code,/!p\.closest\("#registry-root"\)/);
});

test('the cover only displays notes for visible records and keeps title-only entries separate',async()=>{
  let count=0;
  const f=front(()=>{count++;return {items:[]};});
  const seed={overview:{companies:4},industry:{items:[]},ev:{items:[]},
    links:{items:[{id:'index',title:'From the index',content_level:'index_metadata',company_name:'Publisher'},
                  {id:'article',title:'Not an index'}]},
    papers:{items:[{id:'17c9831a-03d3-4ad7-b9ac-9e4d031fa843',title:'Using multi-agent reinforcement learning to infer virtual cell models representing cell dynamics and interactions with CellTRIP',academic:{journal:'Nature Computational Science'},published_at:'2026-12-21'}]}};
  f.ctx.document={getElementById:key=>key==='edition-data'?{content:{textContent:JSON.stringify(seed)}}:null};
  await f.render();
  assert.equal(count,0);
  assert.match(f.content.innerHTML,/href="#hot\/finance"/);
  assert.match(f.content.innerHTML,/blue-ribbon\.webp/);
  assert.doesNotMatch(f.content.innerHTML,/cell-study|autoplay/);
  assert.match(f.columns.get('feature').innerHTML,/CellTRIP/);
  assert.match(f.columns.get('links').innerHTML,/From the index/);
  assert.doesNotMatch(f.columns.get('links').innerHTML,/Not an index/);
  assert.doesNotMatch(f.columns.get('papers').innerHTML,/From the index/);
  f.columns.clear();
  seed.papers.items=[];
  await f.render();
  assert.ok(!f.columns.has('feature'));
  assert.doesNotMatch(f.content.innerHTML,/CellTRIP/);
  assert.match(f.content.innerHTML,/guides\/virtual-cell-models/);
  const rows=[{id:'old',published_at:'2026-11-15',industry_classification:{event_types:['funding']}},{id:'new',published_at:'2026-12-03'}];
  assert.equal(f.ctx.selectIndustryHeadlines(rows,true)[0].id,'new');
});
