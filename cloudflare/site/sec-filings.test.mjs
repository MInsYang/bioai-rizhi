import test from 'node:test';
import assert from 'node:assert/strict';
import {filingRows,filings,SEC_VERSION} from './sec-filings.js';
import {dispatch} from './ingestion.js';
import registry from '../../docs/bootstrap/bioai_sec_issuers_v1.json' with {type:'json'};
const issuer=registry.issuers[0];
const row={cik:Number(issuer.cik),name:issuer.issuer,tickers:[issuer.ticker],filings:{recent:{
  form:['8-K','4','10-Q','8-K'],filingDate:['2026-03-04','2026-03-03','2026-02-30','2026-02-01'],
  accessionNumber:['0000000001-26-000001','0000000001-26-000002','0000000001-26-000003','0000000001-26-000004'],
  primaryDocument:['report.htm','other.htm','bad-date.htm','../escape.htm']}}};
test('SEC accepts only confirmed issuer, valid reporting forms, dates and archive documents',async()=>{
  assert.equal(new Set(registry.issuers.map(a=>a.cik)).size,19);
  const r=filingRows(row,issuer);assert.equal(r.length,1);assert.equal(r[0].content_text,'');
  assert.equal(r[0].canonical_url,'https://www.sec.gov/Archives/edgar/data/'+Number(issuer.cik)+'/000000000126000001/report.htm');
  for(const change of [{cik:1},{name:'Other'},{tickers:['NEW']}])assert.throws(()=>filingRows({...row,...change},issuer),/identity/);
  const source={url:issuer.url,registry_key:'sec-'+issuer.company_slug,source_type:'regulatory_filing',adapter:'public_index',
    config:{query_version:SEC_VERSION,collection_mode:'index_metadata',official_index_verified:true,issuer_cik:issuer.cik,
      issuer_ticker:issuer.ticker,request_interval_seconds:2,company_identity:{canonical_slug:issuer.company_slug}}};
  let n=0;
  const hooks={request:async(url,hosts,env,headers,opts)=>{n++;assert.equal(opts.allow_redirects,false);
    assert.deepEqual(hosts,['data.sec.gov']);return {body:JSON.stringify(row),status:200,bytes:50,url};},
    record:async(s,f,p)=>p};
  const page=await filings(source,{}, {},hooks);
  assert.equal(page.records[0].fulltext_status,'not_fetched');
  await assert.rejects(filings({...source,url:issuer.url+'?x'}, {}, {},hooks),/Unreviewed/);assert.equal(n,1);
});
test('dispatcher sends at most 100 and accounts for partial deliveries',async()=>{
  const jobs=Array.from({length:163},(_,i)=>({job_id:String(i)})),stats=[],sizes=[];
  const sql={async query(statement,args){if(statement.startsWith('SELECT'))return jobs;stats.push(args);return [];}};
  const result=await dispatch(sql,{async sendBatch(messages){sizes.push(messages.length);}});
  assert.deepEqual(sizes,[100,63]);assert.equal(result.enqueued,163);
  await assert.rejects(dispatch(sql,{async sendBatch(messages){if(messages.length===63)throw new Error('transient');}}),/transient/);
  assert.equal(stats.at(-1)[2],100);
});
