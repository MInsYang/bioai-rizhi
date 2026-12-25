const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const source = fs.readFileSync('dist/admin-panel.js', 'utf8');
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  return {day:'2026-12-25',checked_at:'2026-12-25T01:35:00Z',mode:'cron',status:'warning',
    queue:{limit:10000,account_yesterday:null,account_today:0,queue_yesterday:8000,queue_today:null,backlog:0,oldest_seconds:0,estimated_yesterday:9000},
    dispatch:{status:'failed',quota_hit:true,sent:0,jobs:85,completed:85,pending:0,dead:0,failed_24h:1,ready:0,expired:0,last_finish:'2026-12-25T00:14:00Z'},
    digest:{generated_at:'2026-12-25T00:00:04Z',selected:0,public:0,raw:5,unique:5,index_only:5,with_text:0,eligible:0},
    content:{industry:{added:0,last_fetched:'2026-12-23T15:58:00Z',latest_publication:null},academic:{added:2,last_fetched:'2026-12-24T11:20:00Z',latest_publication:'2026-12-21T12:40:00Z'}},
    sources:{total:223,alerts:0,items:[{name:'Public <img src=x onerror=alert(1)>',failures:0,matched:8,stale:false,enabled:true}]},issues:['<script>bad()</script>']};
}
function environment() {
  const pending=[],nodes=new Map();
  const node=id=>{
    if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:false,value:'',attributes:{},dataset:{},setAttribute(k,v){this.attributes[k]=v;},close(){},showModal(){}});
    return nodes.get(id);
  };
  const root={innerHTML:'',isConnected:true,querySelector:node,querySelectorAll:()=>[],addEventListener(){}};
  const context={window:{},Date,Intl,URLSearchParams,fetch:(url,options)=>new Promise(resolve=>pending.push({url,options,respond:(data,ok=true)=>resolve({ok,json:async()=>data})}))};
  vm.runInNewContext(source,context);
  return {panel:context.window.AdminPanel,root,pending,node};
}
test('Cloud review preserves zero, missing official metrics and separate estimates',()=>{
  const {panel}=environment();
  const html=panel.reviewsMarkup({items:[fixture()],expected_day:'2026-12-25'});
  assert(html.includes('账号官方操作数</th><td>未获取</td><td>0</td>'));
  assert(html.includes('本站数据库估算</th><td>9,000</td><td>未获取</td>'));
  assert(html.includes('UTC 日统计') && html.includes('北京时间'));
  assert(html.includes('09:35') && html.includes('08:14'));
  assert(html.includes('生成时选入</dt><dd>0</dd>'));
  assert(html.includes('本次响应中符合规则的条目数'));
  assert(html.includes('行业原文 · 窗口新增</dt><dd>0</dd>') && html.includes('重点期刊论文 · 窗口新增</dt><dd>2</dd>'));
  assert(html.includes('23:58') && html.includes('19:20') && html.includes('20:40'));
  assert(!panel.reviewsMarkup({items:[{...fixture(),content:undefined}]}).includes('最近公开入库'));
  assert(!/<(?:svg|canvas|img|script)\b/.test(html));
  assert(html.includes('&lt;script&gt;bad()&lt;/script&gt;'));
  assert(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});
test('Cloud review history, empty state and invalid days cannot add markup',()=>{
  const {panel}=environment(),f=fixture();
  const html=panel.reviewsMarkup({items:[f,{...f,day:'2026-12-24',status:'ok'}],expected_day:f.day},'2026-12-24');
  assert(html.includes('value="2026-12-24" selected'));
  assert(html.includes('当前查看 2026-12-24'));
  const empty=panel.reviewsMarkup({items:[{day:'<img src=x>'}],expected_day:f.day});
  assert(empty.includes('云端复查报告尚未生成'));
  assert(!empty.includes('review-day'));
});
test('Cloud review uses authenticated GET and stale responses cannot replace another tab or logged out state',async()=>{
  const e=environment();e.panel.mount(e.root);
  e.node('#token').value='test-credential';e.node('#login').onclick();
  e.pending[0].respond({});await turn();
  e.node('#review-monitor').onclick();
  assert.equal(e.pending[1].url,'/api/admin/reviews');
  assert.equal(e.pending[1].options.method,'GET');
  assert.equal(e.pending[1].options.headers.Authorization,'Bearer test-credential');
  e.node('#refresh').onclick();
  e.pending[2].respond([]);await turn();
  const previous=e.node('#admin-content').innerHTML;
  e.pending[1].respond({items:[fixture()]});await turn();
  assert.equal(e.node('#admin-content').innerHTML,previous);
  e.node('#review-monitor').onclick();e.node('#logout').onclick();
  e.pending[3].respond({items:[fixture()]});await turn();
  assert.equal(e.node('#admin-content').innerHTML,'');
  assert.equal(e.node('#message').textContent,'已退出');
});
test('Cloud review renders dates locally and retries read failures without running a new check',async()=>{
  const e=environment();e.panel.mount(e.root);
  e.node('#token').value='test-credential';e.node('#login').onclick();
  e.pending[0].respond({});await turn();
  e.node('#review-monitor').onclick();
  const f=fixture();e.pending[1].respond({items:[f,{...f,day:'2026-12-24'}]});await turn();
  assert.equal(e.node('#review-monitor').attributes['aria-pressed'],'true');
  e.node('#review-day').value='2026-12-24';e.node('#review-day').onchange();
  assert(e.node('#admin-content').innerHTML.includes('value="2026-12-24" selected'));
  assert.equal(e.pending.length,2);
  e.node('#review-refresh').onclick();
  e.pending[2].respond({detail:'Service unavailable'},false);await turn();
  assert(e.node('#admin-content').innerHTML.includes('review-retry'));
  e.node('#review-retry').onclick();
  assert.equal(e.pending[3].url,'/api/admin/reviews');
  e.pending[3].respond({items:[f]});await turn();
  assert(e.node('#admin-content').innerHTML.includes('review-dashboard'));
});
