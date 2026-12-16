import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {userInfo} from 'node:os';
import {isAbsolute} from 'node:path';
import {renewChannels,youtubeCallback,videoRecords} from './youtube.js';

// Synthetic channel, video and secret. Tests never contact YouTube or the hub.
const CHANNEL='UC'+'A'.repeat(22),OTHER='UC'+'B'.repeat(22),VIDEO='testVID0001';
const SOURCE_ID='30000000-0000-4000-8000-000000000001';
const SECRET='unit-test-only-websub-master-key-0123456789';
const ORIGIN='https://bioai-rizhi.pages.dev';
const NOW=Date.parse('2026-12-16T10:00:00Z');
const TOPIC='https://www.youtube.com/xml/feeds/videos.xml?channel_id='+CHANNEL;
const derive=(scope,id=CHANNEL)=>createHmac('sha256',SECRET).update('youtube/'+scope+'/'+id).digest('hex');
const CALLBACK=ORIGIN+'/api/youtube/'+CHANNEL+'/'+derive('callback');
const env=(extra={})=>({SITE_ORIGIN:ORIGIN,WEBSUB_SIGNING_KEY:SECRET,
  FETCH:async()=>assert.fail('Unexpected outbound request'),...extra});
const source=()=>({id:SOURCE_ID,url:'https://www.youtube.com/channel/'+CHANNEL,
  config:{collection_mode:'index_metadata',official_industry_source:true,content_domain:'industry'}});
const escape=x=>String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const entry=(values={})=>{
  const v={video:VIDEO,channel:CHANNEL,title:'Routine investor update',published:'2020-01-02T03:04:05+00:00',...values};
  return '<entry><yt:videoId>'+escape(v.video)+'</yt:videoId><yt:channelId>'+escape(v.channel)+'</yt:channelId>'+
    '<title>'+escape(v.title)+'</title><published>'+escape(v.published)+'</published>'+
    '<link rel="alternate" href="https://evil.example/ignored-detail"/>'+
    '<media:group><media:description>Unrequested full description must never become body content.</media:description></media:group></entry>';
};
const atom=(entries=[entry()])=>'<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom" '+
  'xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" '+
  'xmlns:at="http://purl.org/atompub/tombstones/1.0">'+entries.join('')+'</feed>';
const raw=x=>Buffer.from(x,'utf8');
const sign=(body,algorithm='sha256')=>algorithm+'='+createHmac(algorithm,derive('content')).update(body).digest('hex');
function post(body=atom(),options={}) {
  const payload=typeof body==='string'?raw(body):body;
  const {headers={},signature=sign(payload),...rest}=options;
  return new Request(CALLBACK,{method:'POST',body:payload,headers:{'x-hub-signature-256':signature,...headers},...rest});
}
function confirmation(changes={},base=CALLBACK) {
  const u=new URL(base),params={'hub.mode':'subscribe','hub.topic':TOPIC,'hub.challenge':'challenge-123','hub.lease_seconds':'3600',...changes};
  for(const [k,v] of Object.entries(params))if(v!==null)u.searchParams.set(k,String(v));
  return new Request(u);
}
function fakeSQL({confirm=[{id:SOURCE_ID}],selected=[source()],saved=[{inserted:1}],due=[]}={}) {
  const calls=[];
  return {calls,async query(text,params=[]) {
    calls.push({text,params});
    if(text.includes('WITH due AS'))return due;
    if(text.includes("'websub_status','confirmed'"))return confirm;
    if(text.startsWith('SELECT id,url,config'))return selected;
    if(text.includes('ingestion_store_records'))return saved;
    if(text.includes('consecutive_failures=consecutive_failures+1'))return [];
    assert.fail('Unexpected SQL statement');
  }};
}

test('YouTube renewal is inert without a configured key and rejects a foreign callback origin',async()=>{
  const sql=fakeSQL();
  assert.deepEqual(await renewChannels(sql,env({WEBSUB_SIGNING_KEY:''})),{requested:0,accepted:0});
  assert.equal(sql.calls.length,0);
  await assert.rejects(renewChannels(sql,env({SITE_ORIGIN:'https://evil.example'})),/Invalid callback origin/);
  assert.equal(sql.calls.length,0);
});

test('YouTube subscription uses an authenticated per-channel callback and content secret; HTTP 202 does not confirm',async()=>{
  const sql=fakeSQL({due:[{id:SOURCE_ID,account_id:CHANNEL}]}),calls=[];let canceled=0;
  const result=await renewChannels(sql,env({FETCH:async(url,options)=>{
    calls.push({url,options});return {status:202,ok:true,body:{async cancel(){canceled++;}}};
  }}));
  assert.deepEqual(result,{requested:1,accepted:1});assert.equal(canceled,1);
  assert.equal(calls[0].url,'https://pubsubhubbub.appspot.com/subscribe');
  const options=calls[0].options;assert.equal(options.method,'POST');assert.ok(['manual','error'].includes(options.redirect));
  assert.equal(options.headers['Content-Type'],'application/x-www-form-urlencoded');assert.ok(options.signal instanceof AbortSignal);
  const form=new URLSearchParams(options.body);
  assert.equal(form.get('hub.callback'),CALLBACK);assert.equal(form.get('hub.topic'),TOPIC);
  assert.equal(form.get('hub.secret'),derive('content'));assert.notEqual(derive('callback'),derive('content'));
  assert.notEqual(form.get('hub.secret'),SECRET);assert.equal(form.get('hub.verify'),'async');
  assert.equal(form.get('hub.mode'),'subscribe');assert.equal(form.get('hub.lease_seconds'),'432000');
  assert.equal(sql.calls.length,1);assert.doesNotMatch(sql.calls[0].text,/'websub_status','confirmed'/);
});

test('YouTube renewal rejects invalid channel IDs without an outbound request',async()=>{
  const sql=fakeSQL({due:[{id:SOURCE_ID,account_id:'@not-a-channel-id'}]});
  assert.deepEqual(await renewChannels(sql,env()),{requested:1,accepted:0});assert.equal(sql.calls.length,1);
});

test('hub HTTP errors and transport failures schedule a recorded retry without activating the subscription',async()=>{
  for(const failure of [403,429,'transport']) {
    const sql=fakeSQL({due:[{id:SOURCE_ID,account_id:CHANNEL}]});
    const result=await renewChannels(sql,env({FETCH:async()=>{
      if(failure==='transport')throw Error('synthetic network failure');return new Response(null,{status:failure});
    }}));
    assert.deepEqual(result,{requested:1,accepted:0});assert.equal(sql.calls.length,2);
    assert.deepEqual(sql.calls[1].params,[SOURCE_ID,'YouTube hub subscription failed ('+(failure==='transport'?0:failure)+')']);
    assert.match(sql.calls[1].text,/3 hours/);assert.match(sql.calls[1].text,/websub_status.*pending.*renewing/s);
    assert.doesNotMatch(sql.calls[1].text,/cloud_runtime_enabled.*true/s);
  }
});

test('a valid GET challenge confirms exactly one requested channel and returns plain text',async()=>{
  const sql=fakeSQL(),challenge='<script>literal challenge</script>';
  const response=await youtubeCallback(confirmation({'hub.challenge':challenge}),env(),sql);
  assert.equal(response.status,200);assert.equal(await response.text(),challenge);
  assert.match(response.headers.get('content-type'),/^text\/plain/);assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal(sql.calls.length,1);assert.deepEqual(sql.calls[0].params,[CHANNEL,3600]);
  assert.match(sql.calls[0].text,/websub_requested_at.*1 hour/s);
  assert.match(sql.calls[0].text,/lease_until/);assert.match(sql.calls[0].text,/cloud_runtime_enabled',true/);
});

test('malformed challenge, wrong topic/mode and invalid leases do not query or activate sources',async()=>{
  for(const changes of [{'hub.mode':'unsubscribe'},{'hub.topic':TOPIC+'&wrong=1'},
    {'hub.challenge':''},{'hub.challenge':'x'.repeat(1025)},{'hub.lease_seconds':null},
    {'hub.lease_seconds':'59'},{'hub.lease_seconds':'31536001'},{'hub.lease_seconds':'60.5'},{'hub.lease_seconds':'NaN'}]) {
    const sql=fakeSQL();assert.equal((await youtubeCallback(confirmation(changes),env(),sql)).status,400);
    assert.equal(sql.calls.length,0);
  }
  for(const lease of [60,31536000])assert.equal((await youtubeCallback(confirmation({'hub.lease_seconds':lease}),env(),fakeSQL())).status,200);
});

test('callback paths, tokens, missing configuration and methods fail before SQL',async()=>{
  const sql=fakeSQL();
  for(const url of [ORIGIN+'/api/youtube/'+CHANNEL, CALLBACK+'/', CALLBACK.replace(derive('callback'),'0'.repeat(64)),
    CALLBACK.replace(CHANNEL,OTHER),CALLBACK.replace(derive('callback'),derive('callback').toUpperCase())]) {
    assert.equal((await youtubeCallback(new Request(url),env(),sql)).status,404);
  }
  assert.equal((await youtubeCallback(confirmation(),env({WEBSUB_SIGNING_KEY:''}),sql)).status,404);
  assert.equal((await youtubeCallback(new Request(CALLBACK,{method:'PUT'}),env(),sql)).status,405);
  assert.equal(sql.calls.length,0);
});

test('unsolicited, stale or ambiguous confirmations are not reported as successful',async()=>{
  for(const confirm of [[],[{id:SOURCE_ID},{id:'other-source'}]]) {
    assert.equal((await youtubeCallback(confirmation(),env(),fakeSQL({confirm}))).status,404);
  }
});

test('Atom parsing emits empty-body directory metadata and ignores publisher descriptions and external detail links',async()=>{
  const body=raw(atom([entry({title:'  AI & organoid drug discovery  '})])),src=source();
  const records=await videoRecords(body,CHANNEL,src,NOW);assert.equal(records.length,1);
  const row=records[0],payload=row.raw_payload;
  assert.equal(row.title,'AI & organoid drug discovery');assert.equal(row.external_id,VIDEO);
  assert.equal(row.canonical_url,'https://www.youtube.com/watch?v='+VIDEO);assert.equal(row.content_text,'');
  assert.equal(row.published_at,'2020-01-02T03:04:05.000Z');
  assert.equal(row.content_hash,createHash('sha256').update(JSON.stringify([row.canonical_url,row.title,row.published_at])).digest('hex'));
  assert.equal(payload.content_level,'index_metadata');assert.equal(payload.format,'official_index');
  assert.equal(payload.fulltext_status,'not_fetched');assert.equal(payload.index_url,src.url);
  assert.equal(payload.index_content_hash,createHash('sha256').update(body).digest('hex'));
  assert.equal(payload.index_fetched_at,new Date(NOW).toISOString());
  assert.equal(payload.classification.input_scope,'title_only');assert.equal(payload.industry_classification.input_scope,'title_only');
  assert.deepEqual(payload.retrieval,{adapter:'youtube_websub',channel_id:CHANNEL,request_scope:'signed_atom_notification'});
  assert.ok(!JSON.stringify(row).includes('Unrequested full description'));assert.ok(!JSON.stringify(row).includes('evil.example'));
});

test('ordinary out-of-topic titles remain unreviewed metadata without changing their title classification',async()=>{
  const [row]=await videoRecords(raw(atom()),CHANNEL,source(),NOW);
  assert.equal(row.content_text,'');assert.equal(row.raw_payload.classification.in_scope,false);
  assert.equal(row.raw_payload.industry_classification.relevant,false);
});

test('Atom bounds reject unsupported XML, wrong channel/video identity, missing fields and future dates',async()=>{
  for(const xml of ['not XML','<rss><channel/></rss>',atom([]),
    '<!DOCTYPE feed [<!ENTITY exploit "unrequested">]>'+atom(),
    atom([entry({channel:OTHER})]),atom([entry({video:'wrong'})]),atom([entry({title:''})]),
    atom([entry({title:'x'.repeat(501)})]),atom([entry({published:''})]),atom([entry({published:'not-a-date'})]),
    atom([entry({published:new Date(NOW+300001).toISOString()})]),atom(Array.from({length:21},()=>entry()))]) {
    await assert.rejects(videoRecords(raw(xml),CHANNEL,source(),NOW));
  }
  await assert.rejects(videoRecords(Uint8Array.of(0xc3,0x28),CHANNEL,source(),NOW));
  assert.equal((await videoRecords(raw(atom([entry({published:new Date(NOW+300000).toISOString()})])),CHANNEL,source(),NOW)).length,1);
});

test('calendar-invalid publication dates cannot be normalized into a different day',async()=>{
  for(const published of ['2026-02-30T10:00:00Z','2025-02-29T10:00:00Z','2026-04-31T10:00:00Z']) {
    await assert.rejects(videoRecords(raw(atom([entry({published})])),CHANNEL,source(),NOW),undefined,published);
  }
});

test('a signed Atom tombstone acknowledges an empty delivery without inventing a video record',async()=>{
  const xml=atom([]).replace('</feed>','<at:deleted-entry ref="yt:video:'+VIDEO+'" when="2020-01-02T03:04:05Z"/></feed>');
  assert.deepEqual(await videoRecords(raw(xml),CHANNEL,source(),NOW),[]);
  const sql=fakeSQL();assert.equal((await youtubeCallback(post(xml),env(),sql)).status,204);
  assert.deepEqual(JSON.parse(sql.calls.at(-1).params[2]),[]);
});

test('valid SHA-256 and legacy SHA-1 signatures store only authenticated, active-channel metadata',async()=>{
  for(const algorithm of ['sha256','sha1']) {
    const body=raw(atom()),sql=fakeSQL(),signature=sign(body,algorithm);
    const request=algorithm==='sha1'?post(body,{headers:{'x-hub-signature-256':'','x-hub-signature':signature}}):post(body);
    const response=await youtubeCallback(request,env(),sql);assert.equal(response.status,204);assert.equal(await response.text(),'');
    assert.equal(sql.calls.length,2);assert.deepEqual(sql.calls[0].params,[CHANNEL]);
    const saved=sql.calls[1];assert.deepEqual(saved.params.slice(0,2),[SOURCE_ID,CHANNEL]);
    const [row]=JSON.parse(saved.params[2]);assert.equal(row.content_text,'');assert.equal(row.external_id,VIDEO);
    // Revocation and lease checks must be in the statement that stores delivery.
    assert.match(saved.text,/WHERE id=\$1 AND account_id=\$2/);assert.match(saved.text,/verified AND enabled/);
    assert.match(saved.text,/lease_until.*>now\(\)/s);
  }
});

test('invalid, missing, malformed and mismatched signatures never reach SQL',async()=>{
  const body=raw(atom());
  for(const signature of ['', 'sha256='+'0'.repeat(64),'sha1='+'0'.repeat(64),'sha256=xyz','md5='+'0'.repeat(32)]) {
    const sql=fakeSQL();assert.equal((await youtubeCallback(post(body,{signature}),env(),sql)).status,403);
    assert.equal(sql.calls.length,0);
  }
  const sql=fakeSQL();assert.equal((await youtubeCallback(post(raw(atom([entry({title:'tampered'})])),{signature:sign(body)}),env(),sql)).status,403);
  assert.equal(sql.calls.length,0);
  const preferred=fakeSQL();assert.equal((await youtubeCallback(post(body,{signature:'sha256='+'0'.repeat(64),headers:{'x-hub-signature':sign(body,'sha1')}}),env(),preferred)).status,403);
  assert.equal(preferred.calls.length,0);
});

test('body bounds reject declared and streamed oversize requests and accept exactly 128 KiB',async()=>{
  const declared=fakeSQL();assert.equal((await youtubeCallback(post(atom(),{headers:{'content-length':'131073'}}),env(),declared)).status,413);
  assert.equal(declared.calls.length,0);
  let canceled=false;
  const stream=new ReadableStream({start(controller){controller.enqueue(new Uint8Array(65536));controller.enqueue(new Uint8Array(65537));},cancel(){canceled=true;}});
  const streamed=fakeSQL(),request=new Request(CALLBACK,{method:'POST',body:stream,duplex:'half',headers:{'x-hub-signature-256':'sha256='+'0'.repeat(64)}});
  assert.equal((await youtubeCallback(request,env(),streamed)).status,413);assert.equal(canceled,true);assert.equal(streamed.calls.length,0);
  const xml=atom(),exact=raw(xml+' '.repeat(131072-Buffer.byteLength(xml))),bounded=fakeSQL();
  assert.equal(exact.length,131072);assert.equal((await youtubeCallback(post(exact),env(),bounded)).status,204);
});

test('an absent POST body is rejected before source lookup',async()=>{
  const sql=fakeSQL(),request=new Request(CALLBACK,{method:'POST',headers:{'x-hub-signature-256':sign(Buffer.alloc(0))}});
  assert.equal((await youtubeCallback(request,env(),sql)).status,413);assert.equal(sql.calls.length,0);
});

test('valid signatures do not authorize expired, revoked or ambiguous channels, nor revocation during delivery',async()=>{
  for(const selected of [[],[source(),source()]]) {
    const sql=fakeSQL({selected});assert.equal((await youtubeCallback(post(),env(),sql)).status,404);assert.equal(sql.calls.length,1);
  }
  const revoked=fakeSQL({saved:[]});assert.equal((await youtubeCallback(post(),env(),revoked)).status,404);assert.equal(revoked.calls.length,2);
  const duplicate=fakeSQL({saved:[{inserted:0}]});assert.equal((await youtubeCallback(post(),env(),duplicate)).status,204);
});

test('signed invalid Atom returns 400 without storing any record and database failure is not acknowledged',async()=>{
  for(const xml of ['not XML',atom([entry({channel:OTHER})]),atom([entry({title:''})])]) {
    const sql=fakeSQL();assert.equal((await youtubeCallback(post(xml),env(),sql)).status,400);assert.equal(sql.calls.length,1);
  }
  const sql={async query(){throw Error('synthetic database unavailable');}};
  await assert.rejects(youtubeCallback(post(),env(),sql),/synthetic database unavailable/);
});

// Opt-in CI/local SQL test: set BIOAI_TEST_YOUTUBE_SQL=1 plus explicit PGHOST,
// PGPORT and PGDATABASE. Only Unix sockets or loopback are allowed. No .env or
// DATABASE_URL is read. All objects live in a random schema in one rolled-back
// transaction; existing tables/functions are outside the connection search path.
test('subscription, confirmation and delivery SQL gates work in an explicitly selected local PostgreSQL',
  {skip:process.env.BIOAI_TEST_YOUTUBE_SQL!=='1'},async t=>{
    const host=process.env.PGHOST||'',port=Number(process.env.PGPORT),database=process.env.PGDATABASE;
    assert.ok(isAbsolute(host)||['localhost','127.0.0.1','::1'].includes(host),'Explicit Unix socket or loopback PGHOST required');
    assert.ok(process.env.PGPORT&&Number.isInteger(port)&&port>=1&&port<=65535,'Explicit PGPORT required');
    assert.ok(database&&database.trim()===database,'Explicit PGDATABASE required');
    const {default:pg}=await import('pg');
    const client=new pg.Client({host,port,database,
      user:process.env.PGUSER||userInfo().username,password:process.env.PGPASSWORD||'',ssl:false,connectionTimeoutMillis:5000,
      application_name:'bioai-youtube-fixture'});
    await client.connect();const sql={async query(text,params=[]){return (await client.query(text,params)).rows;}};
    try {
      await client.query('BEGIN');
      const schema='youtube_test_'+randomUUID().replaceAll('-','');
      await client.query(`CREATE SCHEMA "${schema}"; SET LOCAL search_path TO "${schema}",pg_catalog`);
      await client.query(`CREATE TABLE sources (
        id uuid PRIMARY KEY,account_id text,url text,adapter text,platform text,source_type text,
        verified boolean,enabled boolean,config jsonb,next_poll_at timestamptz,last_success_at timestamptz,
        consecutive_failures integer NOT NULL DEFAULT 0,last_error text);
        CREATE TABLE youtube_test_deliveries(source_id uuid,payload jsonb);
        CREATE FUNCTION ingestion_store_records(source_id uuid,job_id uuid,payload jsonb)
        RETURNS integer LANGUAGE plpgsql AS $$ BEGIN
          INSERT INTO youtube_test_deliveries VALUES(source_id,payload);
          RETURN jsonb_array_length(payload); END $$;`);
      const insert=async(id,changes={})=>{
        const v={account:CHANNEL,url:source().url,adapter:'youtube_websub',platform:'YouTube',type:'social',verified:true,enabled:true,
          config:{collection_mode:'index_metadata'},next:'2000-01-01T00:00:00Z',...changes};
        await client.query('INSERT INTO sources(id,account_id,url,adapter,platform,source_type,verified,enabled,config,next_poll_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)',
          [id,v.account,v.url,v.adapter,v.platform,v.type,v.verified,v.enabled,JSON.stringify(v.config),v.next]);
      };
      await insert(SOURCE_ID);
      let suffix=2;
      for(const changes of [{verified:false},{enabled:false},{platform:'X'},{adapter:'rss'},{type:'newsroom'},
        {config:{collection_mode:'fulltext'}},{next:'2100-01-01T00:00:00Z',account:OTHER}]) {
        await insert('30000000-0000-4000-8000-'+String(suffix++).padStart(12,'0'),changes);
      }
      let outbound=0;
      const result=await renewChannels(sql,env({FETCH:async()=>{outbound++;return new Response(null,{status:202});}}));
      assert.deepEqual(result,{requested:1,accepted:1});assert.equal(outbound,1);
      const state=async()=> (await client.query('SELECT * FROM sources WHERE id=$1',[SOURCE_ID])).rows[0];
      assert.equal((await state()).config.websub_status,'pending');assert.equal((await state()).config.cloud_runtime_enabled,false);
      const confirmationResponse=await youtubeCallback(confirmation(),env(),sql);assert.equal(confirmationResponse.status,200);
      const active=await state();assert.equal(active.config.websub_status,'confirmed');assert.equal(active.config.cloud_runtime_enabled,true);
      assert.equal(active.last_success_at,null);assert.ok(Date.parse(active.config.lease_until)>Date.now());
      assert.ok(active.next_poll_at.getTime()>Date.now()+2_000_000);
      assert.equal((await youtubeCallback(post(),env(),sql)).status,204);assert.ok((await state()).last_success_at);
      let deliveries=(await client.query('SELECT * FROM youtube_test_deliveries')).rows;
      assert.equal(deliveries.length,1);assert.equal(deliveries[0].payload[0].content_text,'');
      const racingSQL={async query(text,params=[]) {
        const rows=(await client.query(text,params)).rows;
        if(text.startsWith('SELECT id,url,config'))await client.query('UPDATE sources SET enabled=false WHERE id=$1',[SOURCE_ID]);
        return rows;
      }};
      assert.equal((await youtubeCallback(post(),env(),racingSQL)).status,404);
      assert.equal((await client.query('SELECT count(*)::integer AS count FROM youtube_test_deliveries')).rows[0].count,1);
      await client.query('UPDATE sources SET enabled=true WHERE id=$1',[SOURCE_ID]);
      await client.query("UPDATE sources SET config=config||jsonb_build_object('lease_until',now()-interval '1 minute') WHERE id=$1",[SOURCE_ID]);
      assert.equal((await youtubeCallback(post(),env(),sql)).status,404);
      await client.query("UPDATE sources SET enabled=false,config=config||jsonb_build_object('lease_until',now()+interval '1 hour') WHERE id=$1",[SOURCE_ID]);
      assert.equal((await youtubeCallback(post(),env(),sql)).status,404);
      deliveries=(await client.query('SELECT * FROM youtube_test_deliveries')).rows;assert.equal(deliveries.length,1);
      // A confirmation outside the reservation window cannot turn a channel on.
      await client.query("UPDATE sources SET enabled=true,config=config||jsonb_build_object('websub_status','pending','cloud_runtime_enabled',false,'websub_requested_at',now()-interval '2 hours') WHERE id=$1",[SOURCE_ID]);
      assert.equal((await youtubeCallback(confirmation(),env(),sql)).status,404);assert.equal((await state()).config.cloud_runtime_enabled,false);
      t.diagnostic('Actual SQL verified: due eligibility, pending reservation, challenge activation, signed empty-body delivery, lease expiration, revocation, stale challenge. Transaction rolled back.');
      await t.test('ambiguous duplicate channel confirmation must not activate either source',async()=>{
        await client.query("UPDATE sources SET config=config||jsonb_build_object('websub_requested_at',now()) WHERE id=$1",[SOURCE_ID]);
        const duplicateID='30000000-0000-4000-8000-000000000099';
        await insert(duplicateID,{config:{collection_mode:'index_metadata',websub_status:'pending',cloud_runtime_enabled:false,websub_requested_at:new Date().toISOString()}});
        assert.equal((await youtubeCallback(confirmation(),env(),sql)).status,404);
        const {rows}=await client.query("SELECT id,config->'cloud_runtime_enabled' AS active FROM sources WHERE id=ANY($1::uuid[])",[ [SOURCE_ID,duplicateID] ]);
        assert.equal(rows.length,2);assert.ok(rows.every(x=>x.active===false),'An ambiguous confirmation must not persist activation before returning 404');
      });
    } finally {
      try{await client.query('ROLLBACK');}finally{await client.end();}
    }
  });
