import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import recovery from '../../docs/bootstrap/bioai_source_recovery_20261225_v1.json' with {type:'json'};
import {novartisRows,novartisIndex,HEX_VERSION} from './novartis-index.js';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const reviewed=recovery.sources.find(s=>s.registry_key==='novartis-global-hexml');
const source=()=>({...structuredClone(reviewed),company_id:'novartis-company-id'});
const location=id=>'https://rss.globenewswire.com/HexMLItem/Content/FullText/Attachments/All/Identifier/'+id+'/language/en/keywordtags/true//timezone/UTC';
const entry=(id,day='2026-12-21T06:00:00',extra='')=>`<press_release id="${id}" joint_id="${id}" language="en" type="5"><headline><![CDATA[Novartis published release ${id}]]></headline><published date="${day}"/><location href="${location(id)}"/>${extra}</press_release>`;
const wrap=rows=>`<?xml version="1.0" encoding="utf-8"?><hexML><head><title><![CDATA[Novartis Pharma  AG]]></title></head><body><press_releases>${rows}</press_releases></body></hexML>`;
const fixture=()=>wrap(entry(11));

test('Novartis HexML reads exact publisher and original UTC identifiers without returning article bodies',()=>{
  const body=wrap(entry(11,'2026-12-21T06:00:00','<main><![CDATA[UNREAD_ARTICLE_BODY]]></main><files><file><location href="https://unreviewed.example/attachment"/></file></files>'));
  assert.deepEqual(novartisRows(body),[{
    title:'Novartis published release 11',published_at:'2026-12-21T06:00:00.000Z',
    canonical_url:location(11),external_id:'novartis-hexml-11',publication_date_raw:'2026-12-21T06:00:00',
  }]);
  assert(!JSON.stringify(novartisRows(body)).includes('UNREAD_ARTICLE_BODY'));
  for(const change of ['Other Publisher','Novartis Pharma US','Novartis Pharma AG affiliate']) {
    assert.throws(()=>novartisRows(body.replace('Novartis Pharma  AG',change)),/identity changed/);
  }
});

test('Novartis HexML rejects malformed XML, declarations, empty lists and inputs beyond reviewed bounds',()=>{
  const body=fixture();
  for(const invalid of [null,'','<bad',body.slice(0,-3),
    '<!DOCTYPE hexML>'+body,'<!ENTITY external SYSTEM "file:///private/test">'+body,
    body+' '.repeat(500001),wrap(''),wrap(Array.from({length:101},(_,i)=>entry(i+1)).join('')),
    body.replace('<hexML>','<hexML><unexpected/>')]) {
    assert.throws(()=>novartisRows(invalid),error=>error.permanent===true);
  }
});

test('Novartis HexML dates must be real UTC seconds, links must match the recorded release identifier',()=>{
  const good=entry(11);
  const invalidDates=['2026-02-31T06:00:00','2026-13-01T06:00:00','2026-12-21T25:00:00','2026-12-21T06:60:00',
    '2026-12-21','2026-12-21T06:00:00+01:00','2026-12-21T06:00:00Z'];
  for(const date of invalidDates)assert.throws(()=>novartisRows(wrap(entry(11,date))),/No reviewed/);
  for(const invalid of [
    good.replace('rss.globenewswire.com','unreviewed.example'),good.replace('https://','http://'),
    good.replace('/Identifier/11/','/Identifier/12/'),good.replace('/timezone/UTC','/timezone/CET'),
    good.replace('/timezone/UTC','/timezone/UTC?redirect=1'),good.replace('/timezone/UTC','/timezone/UTC#x'),
    good.replace('https://rss.','https://user@rss.'),good.replace('rss.globenewswire.com/','rss.globenewswire.com:443/'),
    good.replace('joint_id="11"','joint_id="0"'),good.replace('id="11"','id="bad"'),
  ])assert.throws(()=>novartisRows(wrap(invalid)),/No reviewed/);
  assert.equal(novartisRows(wrap(entry(11,'2024-02-29T23:59:59')))[0].published_at,'2024-02-29T23:59:59.000Z');
});

test('Novartis HexML filters changed languages and unsafe titles, deduplicates then selects the newest eight',()=>{
  const rows=Array.from({length:12},(_,i)=>entry(i+1,'2026-12-'+String(i+1).padStart(2,'0')+'T06:00:00'));
  const invalid=[entry(20).replace('language="en"','language="de"'),entry(21).replace('type="5"','type="4"'),
    entry(22).replace('Novartis published release 22','<script>unsafe</script>'),
    entry(23).replace('Novartis published release 23','short'),
    entry(24).replace('Novartis published release 24','x'.repeat(501))];
  const result=novartisRows(wrap(rows.join('')+rows[0]+invalid.join('')));
  assert.equal(result.length,8);assert.equal(new Set(result.map(r=>r.external_id)).size,8);
  assert.deepEqual(result.map(r=>r.external_id),[12,11,10,9,8,7,6,5].map(n=>'novartis-hexml-'+n));
});

async function run(overrides={}) {
  let requests=0;const records=[];const s=overrides.source||source();
  const body=overrides.body||fixture();
  const response={url:s.url,status:200,body,bytes:Buffer.byteLength(body),...overrides.response};
  const page=await novartisIndex(s,{cursor:'preserved'},{NOW:()=>Date.UTC(2026,11,25,4)}, {
    request:async(url,hosts,env,headers,options)=>{
      requests++;assert.equal(url,reviewed.url);assert.deepEqual(hosts,['www.feeds.novartis.com']);
      assert.equal(headers.Accept,'application/xml,text/xml');assert.equal(options.allow_redirects,false);
      return response;
    },
    record:async(src,fields,payload,state,res)=>{
      records.push({src,fields,payload,state,res});
      return overrides.skipRecord?null:{fields,payload};
    },
  });
  return {page,requests,records,response};
}

test('Novartis adapter fetches one pinned directory and emits blank-body metadata with exact provenance',async()=>{
  const {page,requests,records,response}=await run();
  assert.equal(requests,1);assert.equal(page.done,true);assert.equal(records.length,1);
  const {fields,payload,state,res}=records[0];
  assert.equal(fields.content_text,'');assert.equal(fields.external_id,'novartis-hexml-11');
  assert.deepEqual(payload,{
    format:'official_index',content_level:'index_metadata',fulltext_status:'not_fetched',index_url:reviewed.url,
    index_fetched_at:'2026-12-25T04:00:00.000Z',
    index_content_hash:Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(response.body))).toString('hex'),
    classification_scope:'title_only',title_basis:'publisher_headline',publication_date_raw:'2026-12-21T06:00:00Z',
    publication_date_precision:'second',source_company_id:'novartis-company-id',
  });
  assert.equal(state.cursor,'preserved');assert.equal(res,response);
  assert.equal(page.state.query_version,HEX_VERSION);assert.equal(page.state.card_count,1);
  assert.equal(page.state.retrieved_total,1);assert.equal(page.state.matched_total,1);
  assert.equal(page.state.bytes_total,response.bytes);assert.equal(page.state.cursor,'preserved');
  const skipped=await run({skipRecord:true});
  assert.equal(skipped.page.records.length,0);assert.equal(skipped.page.state.retrieved_total,1);assert.equal(skipped.page.state.matched_total,0);
});

test('Novartis adapter rejects changed source identities and review contracts before making requests',async()=>{
  const changes=[s=>s.registry_key+='-other',s=>s.url+='?other=1',s=>s.adapter='rss',s=>s.source_type='blog',
    s=>s.config.company_identity.canonical_slug='other',s=>s.config.query_version='other',
    s=>s.config.official_index_verified=false,s=>s.config.collection_mode='body',s=>s.config.request_interval_seconds=0,
    s=>s.config.collection_mode_review.index_url+='?other=1',s=>s.config.collection_mode_review.validated_index_sha256='0'.repeat(64)];
  for(const change of changes) {
    const s=source();change(s);let called=false;
    await assert.rejects(novartisIndex(s,{}, {},{
      request:async()=>{called=true;throw Error('should not request');},record:async()=>{throw Error('should not record');},
    }),/Unreviewed Novartis source/);
    assert.equal(called,false);
  }
});

test('Novartis adapter refuses redirects and unexpected HTTP results before recording',async()=>{
  for(const response of [{status:403},{status:301},{url:reviewed.url+'?other=1'},{url:'https://unreviewed.example/feed'}]) {
    await assert.rejects(run({response}),/Unexpected Novartis response/);
  }
});
