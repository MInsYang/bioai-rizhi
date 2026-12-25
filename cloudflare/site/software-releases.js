import recovery from '../../docs/bootstrap/bioai_source_recovery_20261225_v1.json' with {type:'json'};
import {XMLParser,XMLValidator} from 'fast-xml-parser';
import reviewed from '../../docs/bootstrap/bioai_public_releases_v1.json' with {type:'json'};
import packages from '../../docs/bootstrap/bioai_package_releases_v1.json' with {type:'json'};
export const PACKAGE_VERSION='pypi-public-releases-v1';
export const RELEASE_VERSION='github-public-releases-v1';
const contracts=new Map([...reviewed.sources,...packages.sources].map(s=>[s.registry_key,s]));
const reject=msg=>{throw Object.assign(new Error(msg),{permanent:true});};

// Keep public release identifiers only. No assets, author profiles or release notes.
export function releaseRows(page,repo) {
  if(!Array.isArray(page) || page.length>8) reject('Unexpected public release list');
  const entries=[],seen=new Set();
  for(const r of page) {
    const tag=r?.tag_name,stamp=r?.published_at;
    if(r?.draft!==false || r.prerelease!==false || !Number.isSafeInteger(r.id) || r.id<=0 ||
        seen.has(r.id) || typeof tag!=='string' || !/^v?\d[\w.-]{0,63}$/.test(tag) ||
        typeof stamp!=='string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(stamp) ||
        !Number.isFinite(Date.parse(stamp)) || new Date(stamp).toISOString()!==stamp.replace('Z','.000Z'))continue;
    if(r.url!=='https://api.github.com/repos/'+repo+'/releases/'+r.id ||
       r.html_url!=='https://github.com/'+repo+'/releases/tag/'+tag)reject('Release repository mismatch');
    seen.add(r.id);
    entries.push({canonical_url:r.html_url,external_id:repo+':'+r.id,published_at:stamp,
      title:repo+' · GitHub Release '+tag,content_text:''});
  }
  if(!entries.length)reject('No stable public releases');
  return entries;
}

// Publish only version metadata reported by the package index, never files or descriptions.
export function packageRows(page) {
  const i=page?.info;
  if(i?.name!=='modelgenerator' || i.author!=='GenBio AI' ||
      i.project_urls?.Source!=='https://github.com/genbio-ai/ModelGenerator' || !page.releases)
    reject('Package identity mismatch');
  const entries=[];
  for(const [version,files] of Object.entries(page.releases)) {
    if(!/^\d+(?:\.\d+){1,4}(?:\.post\d+)?$/.test(version) || !Array.isArray(files))continue;
    const dates=files.filter(f=>f?.yanked===false && typeof f.upload_time_iso_8601==='string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(f.upload_time_iso_8601) &&
      Number.isFinite(Date.parse(f.upload_time_iso_8601)) &&
      new Date(f.upload_time_iso_8601).toISOString().slice(0,19)===f.upload_time_iso_8601.slice(0,19))
      .map(f=>new Date(f.upload_time_iso_8601).toISOString()).sort();
    if(dates.length)entries.push({canonical_url:'https://pypi.org/project/modelgenerator/'+version+'/',
      external_id:'modelgenerator:'+version,published_at:dates[0],title:'GenBio AI · ModelGenerator · PyPI '+version,content_text:''});
  }
  if(!entries.length)reject('No stable public package versions');
  return entries.sort((a,b)=>b.published_at.localeCompare(a.published_at)).slice(0,8);
}

// Only use the official Atom feed to compare release links with already
// confirmed REST identities. Atom "updated" is not a publication date.
export function elixTags(xml) {
  if(typeof xml!=='string' || xml.length>500000 || /<!DOCTYPE|<!ENTITY/i.test(xml) ||
      XMLValidator.validate(xml)!==true)reject('Invalid Elix Atom response');
  const feed=new XMLParser({ignoreAttributes:false,parseTagValue:false}).parse(xml).feed;
  const root='https://github.com/elix-tech/kmol/releases';
  if(feed?.id!=='tag:github.com,2008:'+root || !Array.isArray(feed.link) ||
    !feed.link.some(l=>l['@_rel']==='self' && l['@_href']===recovery.release_probe.url) ||
    !feed.link.some(l=>l['@_rel']==='alternate' && l['@_href']===root))reject('Elix Atom identity changed');
  const urls=[], prefix='tag:github.com,2008:Repository/'+recovery.release_probe.repository_id+'/';
  const entries=[feed.entry].flat();
  if(!entries.length || entries.length>40)reject('Unexpected Elix Atom list');
  for(const item of entries) {
    const alt=[item?.link].flat().filter(l=>l?.['@_rel']==='alternate');
    if(typeof item?.id!=='string' || !item.id.startsWith(prefix) || alt.length!==1)reject('Unexpected Elix Atom entry');
    const tag=item.id.slice(prefix.length),href=alt[0]['@_href'];
    if(!/^v?\d[\w.-]{0,63}$/.test(tag) || href!==root+'/tag/'+tag || urls.includes(href))
      reject('Elix Atom tag mismatch');
    urls.push(href);
  }
  return urls.slice(0,8);
}

async function elixUnchanged(source,state,env,request,knownReleases) {
  const probe=recovery.release_probe;
  if(source.registry_key!==probe.registry_key || source.config.release_probe!==probe.url ||
     source.config.repository!=='elix-tech/kmol' || !knownReleases)return null;
  const url=probe.url;
  let response,urls;
  try {
    response=await request(url,['github.com'],env,{Accept:'application/atom+xml'},{allow_redirects:false});
    if(response.status!==200 || response.url!==url)return null;
    urls=elixTags(response.body);
  } catch {
    // If the independent public feed is unavailable, use the original API.
    return null;
  }
  const known=await knownReleases(source.id);
  if(!known.length || urls.length!==known.length || urls.some((u,i)=>u!==known[i].canonical_url))return null;
  return {done:true,response,records:[],state:{...state,query_version:RELEASE_VERSION,collection_mode:'index_metadata',
    release_probe:'atom_unchanged',retrieved_total:urls.length,matched_total:0,card_count:urls.length,bytes_total:response.bytes}};
}

export async function softwareReleases(source,state,env,{request,record,knownReleases}) {
  const ref=contracts.get(source.registry_key),c=source.config;
  if(!ref || source.url!==ref.url || c.repository!==ref.config.repository || c.query_version!==ref.config.query_version ||
     c.company_identity?.canonical_slug!==ref.company_slug || c.request_interval_seconds!==3 ||
     c.collection_mode!=='index_metadata' || c.official_index_verified!==true ||
     source.source_type!=='software_release' || source.adapter!=='public_index')reject('Unreviewed public repository');
  const unchanged=await elixUnchanged(source,state,env,request,knownReleases);
  if(unchanged)return unchanged;
  const pkg=c.query_version===PACKAGE_VERSION;
  const response=await request(ref.url,[pkg?'pypi.org':'api.github.com'],env,{
    'User-Agent':'BioAI-Daily',Accept:pkg?'application/json':'application/vnd.github+json'
  },{allow_redirects:false});
  if(response.url!==ref.url || response.status!==200)reject('Unexpected public release response');
  const entries=pkg?packageRows(JSON.parse(response.body)):releaseRows(JSON.parse(response.body),c.repository),records=[];
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(response.body));
  const index_content_hash=Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');
  const index_fetched_at=new Date(env.NOW?.()??Date.now()).toISOString();
  for(const row of entries) {
    const r=await record(source,row,{format:'official_index',content_level:'index_metadata',fulltext_status:'not_fetched',
      index_url:ref.url,index_fetched_at,index_content_hash,classification_scope:'title_only',title_basis:pkg?'package_version':'repository_tag',
      publication_date_raw:row.published_at,publication_date_precision:'second',source_company_id:source.company_id},state,response);
    if(r)records.push(r);
  }
  return {done:true,state:{...state,query_version:c.query_version,collection_mode:'index_metadata',card_count:entries.length,
    retrieved_total:entries.length,matched_total:records.length,bytes_total:response.bytes},records,response};
}
