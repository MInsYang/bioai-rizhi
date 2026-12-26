import test from 'node:test';
import assert from 'node:assert/strict';
import {rescueRead} from './rescue-api.js';
import {ApiError} from './api.js';

const uid=n=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
function fixture() {
  const company=[
    {id:uid(101),slug:'atlas',name_zh:'图谱',name_en:'Atlas',status:'active',include_in_company_wall:true,track:'AI与模型数据',region:'中国北京',focus:['cell models'],topic_ids:['virtual-cell'],aliases:['ＡＴＬＡＳ'],alias_records:[{alias:'Atlas',alias_type:'name_en',verification_status:'verified'},{alias:'Shared',alias_type:'alias',verification_status:'pending'}],events_30d:1,sources:[],events:[],relations:[],identity_links:[],_private:'hidden',seed_payload:{secret:'hidden'}},
    {id:uid(102),slug:'bay',name_zh:'海湾',name_en:'Bay',status:'active',include_in_company_wall:true,track:'生物医药',region:'中国香港',focus:[],topic_ids:['organoid'],alias_records:[{alias:'Shared',alias_type:'alias',verification_status:'verified'}],events_30d:0},
    {id:uid(103),slug:'cross',name_en:'Cross',status:'active',include_in_company_wall:true,region:'中国/美国',topic_ids:[],focus:[],aliases:[],events_30d:0},
    {id:uid(104),slug:'old',name_en:'Old',status:'part_of_parent',include_in_company_wall:true,region:'美国',focus:[],aliases:[],topic_ids:[],events_30d:0},
    {id:uid(105),slug:'support',name_en:'Support',status:'active',include_in_company_wall:false,region:'英国',focus:[],topic_ids:[],events_30d:0},
  ];
  const focused={in_scope:true,ai_related:true,topic_ids:['virtual-cell']};
  const record=[
    {id:uid(1),title:'A cell model',excerpt:'short public excerpt',content_text:'full body with deepkeyword',published_at:'2026-12-21T01:00:00Z',fetched_at:'2026-12-22T01:00:00Z',academic:{journal:'Nature Methods',status:'indexed'},classification:focused,company_slug:null,registry_key:'pubmed-eutils',source_type:'academic_api',_listed:true,_focused:true,_academic:true,raw_payload:{private:'no'},_private:'no'},
    {id:uid(2),title:'Atlas announces funding round',excerpt:'public industry',content_text:'industry body',published_at:'2026-12-22T01:00:00Z',fetched_at:'2026-12-22T02:00:00Z',academic:null,classification:focused,company_slug:'atlas',company_name:'图谱',registry_key:'atlas-news',source_type:'rss',_listed:true,_focused:true,_academic:false,funding_event_ids:[uid(201)]},
    {id:uid(3),title:'Atlas secures $10 million',excerpt:'must remain blank',content_text:'must remain blank',published_at:'2026-12-23T01:00:00Z',fetched_at:'2026-12-23T02:00:00Z',content_level:'index_metadata',fulltext_status:'not_fetched',provenance:{format:'official_index',index_url:'https://example.org/news',publication_date_raw:'2026-12-23',_private:'no',config:'no'},academic:null,classification:{in_scope:false,topic_ids:[]},company_slug:'atlas',registry_key:'atlas-index',source_type:'newsroom',_listed:false,_academic:false},
    {id:uid(4),title:'Historical unrelated paper',excerpt:'archive',content_text:'archive body',published_at:'2026-12-20T01:00:00Z',fetched_at:'2026-12-20T02:00:00Z',academic:{journal:'Outside Journal',status:'indexed'},classification:{in_scope:false,ai_related:false,topic_ids:[]},registry_key:'europe-pmc',source_type:'academic_api',_listed:false,_academic:true},
    {id:uid(5),title:'Future issue date',excerpt:'bounded collection time',content_text:'future',published_at:'2099-01-01T00:00:00Z',fetched_at:'2026-12-19T01:00:00Z',academic:null,classification:focused,registry_key:'atlas-news',company_slug:'atlas',_listed:true,_academic:false},
    {id:uid(6),title:'Date unknown',excerpt:'unknown',content_text:'unknown',published_at:null,fetched_at:'2026-12-18T01:00:00Z',academic:null,classification:focused,_listed:true,_academic:false},
  ];
  const event=[
    {id:uid(201),title:'Financing announcement',summary:'Cell modelling company',event_type:'funding',track:'生物医药',review_status:'approved',published_at:'2026-12-22T01:00:00Z',occurred_at:null,display_date:'2026-12-22T01:00:00Z',editor_pick:true,evidence_count:1,companies:[{id:uid(101),slug:'atlas',name:'图谱'},{id:uid(102),slug:'bay',name:'海湾'}],evidence:[{raw_item_id:uid(2),canonical_url:'https://example.org/news',evidence_text:'public evidence',_private:'no'}],relations:[],_private:'no'},
    {id:uid(202),title:'Other collaboration',summary:'Public collaboration',event_type:'partnership',track:'AI与模型数据',review_status:'approved',published_at:'2026-12-20T01:00:00Z',display_date:'2026-12-20T01:00:00Z',editor_pick:false,evidence_count:1,companies:[{id:uid(102),slug:'bay',name:'海湾'}],evidence:[{raw_item_id:uid(4)}],relations:[]},
  ];
  const graph={nodes:company.slice(0,3).map(c=>({id:c.id,slug:c.slug,name_zh:c.name_zh,name_en:c.name_en,region:c.region})),edges:[{id:uid(301),subject_id:uid(102),object_id:uid(101),event_id:uid(201),predicate:'invests_in',display_date:event[0].display_date},{id:uid(302),subject_id:uid(101),object_id:uid(102),event_id:uid(202),predicate:'collaborates_with',display_date:event[1].display_date}]};
  const source=[{id:uid(401),name:'Atlas index',registry_key:'atlas-index',verified:true,collection_mode:'index_metadata',company_slug:'atlas',source_type:'newsroom',last_success_at:'2026-12-25T01:00:00Z',config:{secret:'no'}},{id:uid(402),name:'Unverified social',source_type:'social',verified:false},{id:uid(403),name:'Public RSS',source_type:'rss',verified:true,last_success_at:null}];
  const data={company,record,event,source},calls={get:0,match:0};
  return {data,calls,store:{list:kind=>kind==='record'?record.map(({content_text,...r})=>r):data[kind]||[],get:(kind,id)=>{calls.get++;return kind==='graph'&&id==='all'?graph:kind==='overview'&&id==='all'?{companies:3,events:2,records:4,_private:'no',tracks:[]}:data[kind]?.find(r=>(kind==='company'?r.slug:r.id)===id)||null;},matchText:q=>{calls.match++;return new Set(record.filter(r=>(r.title+' '+r.content_text).toLowerCase().includes(q.toLowerCase())).map(r=>r.id));}}};
}
const read=(f,path,p={days:0})=>rescueRead(path,p,f.store);

test('public policies do not consult the store and unknown/admin paths are not handled',async()=>{
  const none={list(){throw Error('store access');},get(){throw Error('store access');}};
  assert.equal((await rescueRead('/api/journals',{},none)).items.length,17);
  assert.equal((await rescueRead('/api/topics',{lang:'en'},none)).items.length,5);
  assert.equal(await rescueRead('/api/admin/records',{},none),null);
  assert.equal(await rescueRead('/health',{},none),null);
});
test('company history, aliases, focus, region groups, topics and pagination preserve the directory policy',async()=>{
  const f=fixture();assert.equal((await read(f,'/api/companies')).total,3);
  assert.equal((await read(f,'/api/companies',{history:true})).total,5);
  assert.equal((await read(f,'/api/companies',{q:'cell models'})).items[0].slug,'atlas');
  assert.equal((await read(f,'/api/companies',{region_group:'cn'})).total,1);
  assert.equal((await read(f,'/api/companies',{region_group:'hk'})).items[0].slug,'bay');
  assert.equal((await read(f,'/api/companies',{region_group:'cross'})).items[0].slug,'cross');
  assert.equal((await read(f,'/api/companies',{topic_id:'organoid'})).items[0].slug,'bay');
  const p=await read(f,'/api/companies',{limit:1,offset:1});assert.equal(p.total,3);assert.equal(p.items.length,1);assert.equal(p.offset,1);
  assert.ok(!('alias_records'in p.items[0]));
});
test('identity resolution uses Unicode normalization and preserves ambiguity and unresolved results',async()=>{
  const f=fixture();assert.equal((await read(f,'/api/identity/resolve',{name:'ＡＴＬＡＳ'})).status,'matched');
  assert.equal((await read(f,'/api/identity/resolve',{name:'shared'})).status,'ambiguous');
  assert.equal((await read(f,'/api/identity/resolve',{name:'missing'})).status,'unresolved');
});
test('default records exclude directories and unrelated historical papers; archive selection is explicit',async()=>{
  const f=fixture(),normal=await read(f,'/api/records');assert.deepEqual(normal.items.map(r=>r.id),[uid(2),uid(1),uid(5),uid(6)]);
  assert.equal(normal.focused,true);assert.ok(normal.items.every(r=>!('content_text'in r)&&!('_listed'in r)&&!('raw_payload'in r)));
  const papers=await read(f,'/api/records',{days:0,academic:true});assert.deepEqual(papers.items.map(r=>r.id),[uid(1)]);
  const archive=await read(f,'/api/records',{days:0,academic:true,journal_tier:'all',scope:'all'});assert.equal(archive.total,2);
  assert.equal((await read(f,'/api/records',{days:0,source:'pubmed'})).items[0].id,uid(1));
});
test('reviewed company/source directories include title-only records without leaking fabricated body or provenance',async()=>{
  const f=fixture(),rows=await read(f,'/api/records',{days:0,company:'atlas'});
  assert.equal(rows.focused,false);const index=rows.items.find(r=>r.id===uid(3));assert.equal(index.excerpt,'');assert.equal(index.fulltext_status,'not_fetched');
  assert.ok(!('_private'in index.provenance));assert.ok(!('config'in index.provenance));
  assert.equal((await read(f,'/api/records',{days:0,company:'atlas',focused:true})).items.some(r=>r.id===uid(3)),false);
  assert.equal((await read(f,'/api/records',{days:0,collection_mode:'existing'})).items.some(r=>r.id===uid(3)),false);
  const detail=await read(f,'/api/records/'+uid(3));assert.equal(detail.content_text,'');
});
test('date ranges use Beijing boundaries and future source dates never make old collections look recent',async()=>{
  const f=fixture();
  f.data.record.push({...f.data.record[1],id:uid(7),published_at:'2026-12-21T16:00:00Z',fetched_at:'2026-12-21T16:00:00Z'});
  const rows=await read(f,'/api/records',{days:0,start:'2026-12-22',end:'2026-12-22'});
  assert.deepEqual(rows.items.map(r=>r.id),[uid(2),uid(7)]);
  assert.equal((await read(f,'/api/records',{days:0,start:'2026-12-20'})).items.some(r=>r.id===uid(5)),false);
  const detail=await read(f,'/api/records/'+uid(5));assert.equal(detail.published_at,'2099-01-01T00:00:00Z');
});
test('full body searches use the store search index once without fetching record details',async()=>{
  const f=fixture();const rows=await read(f,'/api/records',{days:0,q:'deepkeyword'});
  assert.equal(rows.total,1);assert.equal(rows.items[0].id,uid(1));assert.equal(f.calls.match,1);assert.equal(f.calls.get,0);
});
test('funding text and title-only funding indexes retain separate gates and linked event IDs',async()=>{
  const f=fixture();const text=await read(f,'/api/records',{days:0,industry_event:'funding'});
  assert.deepEqual(text.items.map(r=>r.id),[uid(2)]);assert.deepEqual(text.items[0].funding_event_ids,[uid(201)]);
  const index=await read(f,'/api/records',{days:0,collection_mode:'index_metadata',industry_event:'funding_index'});
  assert.deepEqual(index.items.map(r=>r.id),[uid(3)]);assert.equal(index.items[0].excerpt,'');
  f.data.record[2].published_at=null;
  assert.equal((await read(f,'/api/records',{days:30,collection_mode:'index_metadata',industry_event:'funding_index'})).total,0);
});
test('events filter by company, region, type, pick and public evidence topic without leaking details in list',async()=>{
  const f=fixture();assert.equal((await read(f,'/api/events')).total,2);
  assert.equal((await read(f,'/api/events',{days:0,company:'atlas'})).total,1);
  assert.equal((await read(f,'/api/events',{days:0,region:'hk'})).total,2);
  assert.equal((await read(f,'/api/events',{days:0,picked:true})).total,1);
  const focused=await read(f,'/api/events',{days:0,topic:'virtual-cell'});assert.equal(focused.total,1);assert.ok(!('evidence'in focused.items[0]));
  const detail=await read(f,'/api/events/'+uid(201));assert.equal(detail.evidence[0].evidence_text,'public evidence');assert.ok(!('_private'in detail.evidence[0]));
});
test('graph filters names, predicates and linked events, returning only nodes used by retained edges',async()=>{
  const f=fixture();let graph=await read(f,'/api/graph',{days:0,predicate:'invests_in'});assert.equal(graph.edges.length,1);assert.equal(graph.nodes.length,2);
  graph=await read(f,'/api/graph',{days:0,q:'Atlas'});assert.equal(graph.edges.length,2);
  graph=await read(f,'/api/graph',{days:0,event_type:'funding'});assert.equal(graph.edges.length,1);
  graph=await read(f,'/api/graph',{days:0,q:'missing'});assert.deepEqual(graph.nodes,[]);
});
test('details and nested projections strip private keys without mutating the underlying store',async()=>{
  const f=fixture();f.data.company[0].ADMIN_TOKEN='must not leak';f.data.company[0].events=[{id:uid(201),details:{api_secret:'must not leak',public_fact:'retained'}}];
  const company=await read(f,'/api/companies/atlas');assert.ok(!('_private'in company));assert.ok(!('seed_payload'in company));assert.ok(!('ADMIN_TOKEN'in company));assert.equal(f.data.company[0]._private,'hidden');assert.deepEqual(company.events[0].details,{public_fact:'retained'});
  const record=await read(f,'/api/records/'+uid(1));assert.equal(record.content_text,'full body with deepkeyword');assert.ok(!('raw_payload'in record));
  const sources=await read(f,'/api/sources');assert.equal(sources.length,2);assert.ok(!('config'in sources[0]));
  assert.ok(!('_private'in await read(f,'/api/overview')));
});
test('invalid filters and missing details fail with the same public error contract',async()=>{
  const f=fixture();
  for(const [path,params] of [['/api/records',{limit:101}],['/api/records',{offset:-1}],['/api/records',{topic:'unknown'}],['/api/records',{journal_tier:'top'}],['/api/records',{collection_mode:'raw'}],['/api/records',{focused:'maybe'}],['/api/records',{scope:'bad'}],['/api/events',{start:'2026-02-30'}],['/api/events',{start:'2026-12-22',end:'2026-12-21'}],['/api/companies',{region_group:'bad'}],['/api/identity/resolve',{}],['/api/records/bad',{}]])await assert.rejects(read(f,path,params),e=>e instanceof ApiError&&e.status===422);
  for(const path of ['/api/records/'+uid(999),'/api/events/'+uid(999),'/api/companies/missing'])await assert.rejects(read(f,path),e=>e.status===404);
});
