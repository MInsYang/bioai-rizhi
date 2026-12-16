const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const {createLocale} = require('../dist/locale.js');
const source = fs.readFileSync('dist/registry-panel.js', 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const company = (n = 1, extra = {}) => ({slug:'company-' + n, name_zh:'原始公司' + n, name_en:'Original Company ' + n, region:'中国/美国', track:'AI与模型数据', focus:['单细胞扰动数据'], topic_ids:['virtual-cell'], status:'active', events_30d:0, official_website:'https://example.org/company-' + n, ...extra});
function fixture(handler, language = 'en', slug = null) {
  const nodes = new Map(), storage = new Map(), requests = [], rootHandlers = new Map();
  for (const id of ['#intro','#registry-result','#q','#track','#region','#company-topic','#history','.directory-filters']) {
    const handlers = new Map();
    nodes.set(id, {innerHTML:'', value:'', checked:false, handlers, attributes:{}, addEventListener:(name, fn)=>handlers.set(name,fn), setAttribute(name,value){this.attributes[name]=value;}, focus(){}, scrollIntoView(){}});
  }
  const root = {isConnected:true, innerHTML:'', querySelector:q=>nodes.get(q), addEventListener:(name, fn)=>rootHandlers.set(name,fn)};
  const env = {location:new URL('https://bioai.example/?lang=' + language),localStorage:{getItem:()=>null}};
  const context = {window:{BioAILocale:createLocale(env)}, document:{title:''}, URLSearchParams, setTimeout, clearTimeout,
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)},
    fetch:async url=>{requests.push(url); return {ok:true,json:async()=>handler(url,requests.length)};}};
  vm.runInNewContext(source, context);
  const click = (attrs, extra = {}) => {
    const button = {dataset:attrs, disabled:false, textContent:'', setAttribute(){}, hasAttribute:key=>Object.hasOwn(attrs,key.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())), ...extra};
    rootHandlers.get('click')({target:{closest:selector=>selector === 'button' || (selector === '[data-follow]' && attrs.follow) ? button : null}});
    return button;
  };
  context.window.RegistryPanel.mount(root, slug);
  return {root,nodes,storage,requests,click,context,html:()=>nodes.get('#registry-result').innerHTML, submit:()=>nodes.get('.directory-filters').handlers.get('submit')({preventDefault(){}})};
}

test('server pagination reaches all companies and reports exact range, with filters retained', async () => {
  const f = fixture(url => {
    const p = new URL(url,'https://bioai.example').searchParams, offset=Number(p.get('offset'));
    return {total:50,items:Array.from({length:Math.min(24,50-offset)},(_,i)=>company(offset+i+1))};
  });
  await tick();
  assert.equal(new URL(f.requests[0], 'https://test').searchParams.get('limit'),'24');
  assert.match(f.html(), /Showing 1–24 of 50/);
  assert.match(f.html(), /Page 1 of 3/);
  assert.match(f.html(), /href="https:\/\/example.org\/company-1"/);
  assert.doesNotMatch(f.html(), /monogram|logo/);
  f.nodes.get('#region').value='global';
  f.nodes.get('#q').value='Original';
  f.submit(); await tick();
  f.click({page:'24'}); await tick();
  let p = new URL(f.requests.at(-1),'https://test').searchParams;
  assert.equal(p.get('offset'),'24'); assert.equal(p.get('region_group'),'global'); assert.equal(p.get('q'),'Original');
  assert.match(f.html(), /Showing 25–48 of 50/);
  f.click({page:'48'}); await tick();
  assert.match(f.html(), /Showing 49–50 of 50/);
  assert.match(f.html(), /data-page="72" disabled/);
  f.click({clear:''}); await tick();
  p = new URL(f.requests.at(-1),'https://test').searchParams;
  assert.equal(p.get('offset'),'0'); assert.equal(p.get('q'),''); assert.equal(p.get('region_group'),'');
});

test('stale searches cannot overwrite new results and source content stays escaped', async () => {
  const pending=[];
  const f=fixture(()=>new Promise(resolve=>pending.push(resolve)));
  await tick();
  f.nodes.get('#q').value='new'; f.submit(); await tick();
  pending[1]({total:1,items:[company(2,{name_en:'Latest <script>',official_website:'javascript:alert(1)',latest_event:'Original <b>record</b>'})]}); await tick();
  assert.match(f.html(),/Latest &lt;script&gt;/);
  assert.match(f.html(),/Original &lt;b&gt;record&lt;\/b&gt;/);
  assert.doesNotMatch(f.html(),/href="javascript:/);
  pending[0]({total:1,items:[company(1)]}); await tick();
  assert.match(f.html(),/Latest &lt;script&gt;/);
  assert.doesNotMatch(f.html(),/Original Company 1/);
});

test('empty states provide a working clear action in all three languages', async () => {
  for(const [language,label] of [['zh-CN','暂时没有匹配的公司'],['zh-Hant','暫時沒有符合條件的公司'],['en','No matching companies']]) {
    const f=fixture(()=>({total:0,items:[]}),language); await tick();
    assert.ok(f.html().includes(label)); assert.match(f.html(),/data-clear/);
    assert.doesNotMatch(f.html(),/directory-pagination/);
    assert.doesNotMatch(f.html(),/Showing 1–0/);
  }
});

test('follow persists locally and never writes to the directory API', async () => {
  const f=fixture(()=>({total:1,items:[company()]})); await tick();
  f.click({follow:'company-1'});
  assert.deepEqual(JSON.parse(f.storage.get('bioai-followed')),['company-1']);
  f.click({follow:'company-1'});
  assert.deepEqual(JSON.parse(f.storage.get('bioai-followed')),[]);
  assert.equal(f.requests.length,1);
});

test('all company profiles expose source records; record failures leave company sources usable', async () => {
  const f=fixture(url=>{
    if(url.includes('/api/records?'))throw Error('records unavailable');
    return {...company(),notes:'Original company description',alias_records:[{alias:'Former Company',verification_status:'seed_unverified',alias_type:'historical_brand'}],sources:[{name:'Official source',url:'https://example.org/news',verified:true,enabled:true,cloud_runtime_enabled:true,consecutive_failures:0}],events:[],relations:[]};
  },'en','company-1');
  await tick();
  assert.match(f.html(),/Original company description/);
  assert.match(f.html(),/Former Company/);
  assert.match(f.html(),/Source records could not be loaded/);
  assert.match(f.html(),/href="https:\/\/example.org\/news"/);
  assert.match(f.html(),/href="#hot"/);
  const p=new URL(f.requests.find(url=>url.includes('/api/records?')),'https://test').searchParams;
  assert.equal(p.get('company'),'company-1'); assert.equal(p.get('days'),'0'); assert.equal(p.get('limit'),'40');
});
