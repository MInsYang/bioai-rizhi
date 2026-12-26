import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {rescueYoutube} from './rescue-youtube.js';
import {renewChannels,youtubeCallback} from './youtube.js';

const CHANNEL='UC'+'A'.repeat(22),VIDEO='testVID0001',OTHER='UC'+'B'.repeat(22);
const ORIGIN='https://bioai-rizhi.pages.dev',SECRET='synthetic-test-websub-master-secret-0123456789';
const derive=(scope,id=CHANNEL)=>createHmac('sha256',SECRET).update('youtube/'+scope+'/'+id).digest('hex');
const CALLBACK=ORIGIN+'/api/youtube/'+CHANNEL+'/'+derive('callback');
const atom=(channel=CHANNEL,title='Routine investor update')=>'<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"><entry><yt:videoId>'+VIDEO+'</yt:videoId><yt:channelId>'+channel+'</yt:channelId><title>'+title+'</title><published>2020-01-02T03:04:05Z</published><content>Must never enter body</content></entry></feed>';
const env=(extra={})=>({SITE_ORIGIN:ORIGIN,WEBSUB_SIGNING_KEY:SECRET,FETCH:async()=>assert.fail('Unexpected network request'),...extra});
const post=(body=atom(),signature)=>new Request(CALLBACK,{method:'POST',body,headers:{'x-hub-signature-256':signature??'sha256='+createHmac('sha256',derive('content')).update(body).digest('hex')}});
const confirmation=()=>new Request(CALLBACK+'?'+new URLSearchParams({'hub.mode':'subscribe','hub.topic':'https://www.youtube.com/xml/feeds/videos.xml?channel_id='+CHANNEL,'hub.challenge':'synthetic-challenge','hub.lease_seconds':'3600'}));
function fixture(changes={}) {
  const channel={id:'10000000-0000-4000-8000-000000000001',account_id:CHANNEL,name:'Atlas YouTube',registry_key:'atlas-youtube',company_slug:'atlas',company_name:'图谱',company_name_en:'Atlas',adapter:'youtube_websub',platform:'YouTube',source_type:'social',verified:true,enabled:true,url:'https://www.youtube.com/channel/'+CHANNEL,next_poll_at:null,consecutive_failures:0,config:{collection_mode:'index_metadata',lease_until:new Date(Date.now()+3600000).toISOString(),websub_status:'confirmed'},...changes};
  const channels=[channel],records=new Map(),accepted=[];
  const store={list:kind=>kind==='channel'?channels:[],put(kind,id,value){assert.equal(kind,'channel');const n=channels.findIndex(s=>s.id===id);if(n<0)channels.push(value);else channels[n]=value;}};
  const accept=(source,rows)=>{accepted.push({source,rows});let n=0;for(const row of rows)if(!records.has(row._key)){records.set(row._key,row);n++;}return n;};
  return {store,accept,channels,records,accepted,sql:rescueYoutube(store,accept)};
}

test('renewal reuses authenticated hub requests and reserves only verified enabled index channels',async()=>{
  const f=fixture({config:{collection_mode:'index_metadata'}});
  for(const changes of [{verified:false},{enabled:false},{platform:'X'},{adapter:'rss'},{source_type:'newsroom'},{account_id:'@handle'},{config:{collection_mode:'fulltext'}}])f.channels.push({...f.channels[0],id:crypto.randomUUID(),...changes});
  let outbound=0;
  const result=await renewChannels(f.sql,env({FETCH:async(url,options)=>{outbound++;assert.equal(url,'https://pubsubhubbub.appspot.com/subscribe');const form=new URLSearchParams(options.body);assert.equal(form.get('hub.callback'),CALLBACK);assert.equal(form.get('hub.secret'),derive('content'));return new Response(null,{status:202});}}));
  assert.deepEqual(result,{requested:1,accepted:1});assert.equal(outbound,1);assert.equal(f.channels[0].config.websub_status,'pending');assert.equal(f.channels[0].config.cloud_runtime_enabled,false);assert.equal(f.channels[0].last_success_at,undefined);
  assert.deepEqual(await renewChannels(f.sql,env()),{requested:0,accepted:0});
});
test('failed subscriptions preserve a valid lease, record failure and defer retry for three hours',async()=>{
  const f=fixture();const before=Date.now();
  assert.deepEqual(await renewChannels(f.sql,env({FETCH:async()=>new Response(null,{status:429})})),{requested:1,accepted:0});
  assert.equal(f.channels[0].consecutive_failures,1);assert.equal(f.channels[0].last_error,'YouTube hub subscription failed (429)');assert.ok(Date.parse(f.channels[0].next_poll_at)>=before+3*3600000);assert.equal(f.channels[0].config.cloud_runtime_enabled,true);
});
test('challenge confirmation requires one eligible recently requested channel and persists a real lease',async()=>{
  const f=fixture({config:{collection_mode:'index_metadata',websub_status:'pending',websub_requested_at:new Date().toISOString()}});
  const res=await youtubeCallback(confirmation(),env(),f.sql);assert.equal(res.status,200);assert.equal(await res.text(),'synthetic-challenge');assert.equal(f.channels[0].config.websub_status,'confirmed');assert.equal(f.channels[0].config.cloud_runtime_enabled,true);assert.ok(Date.parse(f.channels[0].config.lease_until)>Date.now());
  assert.equal((await youtubeCallback(confirmation(),env(),f.sql)).status,404);
  const stale=fixture({config:{collection_mode:'index_metadata',websub_status:'pending',websub_requested_at:'2000-01-01T00:00:00Z'}});assert.equal((await youtubeCallback(confirmation(),env(),stale.sql)).status,404);
});
test('signed notifications create only public title metadata with stable UUIDs and actual collection timestamps',async()=>{
  const f=fixture(),before=Date.now();assert.equal((await youtubeCallback(post(),env(),f.sql)).status,204);assert.equal(f.records.size,1);
  const row=[...f.records.values()][0];assert.match(row.id,/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);assert.equal(row._key,'url:https://www.youtube.com/watch?v='+VIDEO);assert.equal(row.company_slug,'atlas');assert.equal(row.source_name,'Atlas YouTube');assert.equal(row.content_text,'');assert.equal(row.excerpt,'');assert.equal(row.content_level,'index_metadata');assert.equal(row.fulltext_status,'not_fetched');assert.equal(row.published_at,'2020-01-02T03:04:05.000Z');assert.ok(Date.parse(row.fetched_at)>=before);assert.ok(Date.parse(row.fetched_at)<=Date.now());
  for(const flag of ['_listed','_focused','_digest','_academic'])assert.equal(row[flag],false);
  assert.ok(!('raw_payload'in row));assert.ok(!('config'in row));assert.ok(!JSON.stringify(row).includes('Must never enter body'));
  assert.equal((await youtubeCallback(post(atom(CHANNEL,'Updated video title')),env(),f.sql)).status,204);assert.equal(f.records.size,1);assert.equal(f.accepted[1].rows[0].id,row.id);assert.ok(f.channels[0].last_success_at);
});
test('invalid signatures, malformed content, revoked, expired and ambiguous channels never insert',async()=>{
  const f=fixture();assert.equal((await youtubeCallback(post(atom(),'sha256='+'0'.repeat(64)),env(),f.sql)).status,403);assert.equal(f.accepted.length,0);
  assert.equal((await youtubeCallback(post(atom(OTHER)),env(),f.sql)).status,400);assert.equal(f.accepted.length,0);
  for(const changes of [{verified:false},{enabled:false},{config:{collection_mode:'index_metadata',lease_until:'2000-01-01T00:00:00Z'}}]){const bad=fixture(changes);assert.equal((await youtubeCallback(post(),env(),bad.sql)).status,404);assert.equal(bad.accepted.length,0);}
  const ambiguous=fixture();ambiguous.channels.push({...ambiguous.channels[0],id:crypto.randomUUID()});assert.equal((await youtubeCallback(post(),env(),ambiguous.sql)).status,404);assert.equal(ambiguous.accepted.length,0);
});
test('revocation during asynchronous hashing is rechecked immediately before synchronous insertion',async()=>{
  const f=fixture();let selections=0;const list=f.store.list;
  f.store.list=kind=>{const rows=list(kind);if(kind==='channel'&&++selections===3)rows[0]={...rows[0],verified:false};return rows;};
  assert.equal((await youtubeCallback(post(),env(),f.sql)).status,404);assert.equal(f.accepted.length,0);
});
test('signed tombstones acknowledge zero new records and storage failures do not receive success',async()=>{
  const f=fixture();const body='<feed xmlns="http://www.w3.org/2005/Atom" xmlns:at="http://purl.org/atompub/tombstones/1.0"><at:deleted-entry ref="yt:video:'+VIDEO+'" when="2020-01-02T03:04:05Z"/></feed>';
  assert.equal((await youtubeCallback(post(body),env(),f.sql)).status,204);assert.equal(f.records.size,0);assert.deepEqual(f.accepted[0].rows,[]);
  const broken=fixture(),sql=rescueYoutube(broken.store,()=>{throw Error('synthetic store failure');});await assert.rejects(youtubeCallback(post(),env(),sql),/synthetic store failure/);
});
test('no key performs no reservation and unsupported operations are rejected',async()=>{
  const f=fixture();assert.deepEqual(await renewChannels(f.sql,env({WEBSUB_SIGNING_KEY:''})),{requested:0,accepted:0});assert.equal(f.channels[0].next_poll_at,null);await assert.rejects(f.sql.query('SELECT * FROM private_table'),/Unsupported/);
});
