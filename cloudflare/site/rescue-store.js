// This database contains public projections and verified source settings only.
// Private session metrics are in separate tables, never part of the publication.
const kinds=new Set(['record','alternate','poll','channel','overview','company','event','graph','digest','review','source']);
const time=x=>new Date(x).toISOString();
const DAY=86400000;
const parse=x=>x?JSON.parse(x):null;
export class RescueStore {
  constructor(storage){
    this.storage=storage;
    this.cache=new Map();
    this.exec=(query,...args)=>storage.sql.exec(query,...args).toArray();
    this.exec('CREATE TABLE IF NOT EXISTS objects(kind TEXT,id TEXT,data TEXT NOT NULL, PRIMARY KEY(kind,id))');
    this.exec('CREATE TABLE IF NOT EXISTS identity_map(key TEXT PRIMARY KEY,id TEXT NOT NULL)');
    this.exec('CREATE TABLE IF NOT EXISTS work(id TEXT PRIMARY KEY,due INTEGER, slot TEXT, lease TEXT, attempts INTEGER DEFAULT 0, checkpoint TEXT, finished INTEGER, failure TEXT, pages INTEGER DEFAULT 0, added INTEGER DEFAULT 0)');
    this.exec('CREATE INDEX IF NOT EXISTS work_by_due ON work(due)');
    this.exec('CREATE TABLE IF NOT EXISTS batches(seq INTEGER PRIMARY KEY,tag TEXT NOT NULL)');
  }
  transaction(fn){
    try{return this.storage.transactionSync(fn);}
    catch(e){this.cache.clear();this.archiveHead=null;this.search=null;throw e;}
  }
  get(kind,id){
    const value=parse(this.exec('SELECT data FROM objects WHERE kind=? AND id=?',kind,id)[0]?.data);
    if(kind==='record'&&!value)return this.get('alternate',id);
    if(kind==='company'&&value?.sources) {
      value.sources=value.sources.map(s=>{
        const recent=this.get('source',s.id);
        if(!recent)return s;
        const {last_success_at,next_poll_at,cloud_runtime_enabled,consecutive_failures}=recent;
        return {...s,last_success_at,next_poll_at,cloud_runtime_enabled,consecutive_failures,
          ...(s.source_type==='trial_registry'?{trial_snapshot:this.get('poll',s.id)?.config?.last_collection?.registry??s.trial_snapshot}:{} )};
      });
    }
    return value;
  }
  list(kind){
    if(this.cache.has(kind))return this.cache.get(kind);
    const list=[];
    for(const row of this.storage.sql.exec('SELECT data FROM objects WHERE kind=?',kind)){
      const obj=JSON.parse(row.data);
      if(kind==='record')delete obj.content_text;
      if(kind==='company'){delete obj.sources;delete obj.relations;delete obj.events;}
      list.push(obj);
    }
    if(['company','event','record','source','digest'].includes(kind))this.cache.set(kind,list);
    return list;
  }
  matchText(q){
    const term=String(q).normalize('NFKC').toLowerCase();
    // Reuse the public search index for later queries, avoiding a full table
    // scan per user. Discard it when the publication changes.
    if(!this.search){
      const rows=new Map();
      for(const row of this.storage.sql.exec("SELECT id,json_extract(data,'$.title') title,json_extract(data,'$.content_text') body FROM objects WHERE kind='record'")){
        rows.set(row.id,((row.title||'')+'\n'+(row.body||'')).normalize('NFKC').toLowerCase());
      }
      this.search=rows;
    }
    const ids=new Set();
    for(const [id,searchable] of this.search)if(searchable.includes(term))ids.add(id);
    return ids;
  }
  put(kind,id,obj){
    if(!id||!obj)throw Error('Missing row');
    if(kinds.has(kind))this.archiveHead=null;
    this.exec('INSERT INTO objects(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data',kind,id,JSON.stringify(obj));
    if(kind==='record'&&this.cache.has(kind)){
      const list=this.cache.get(kind),idx=list.findIndex(row=>row.id===id);
      const copy={...obj};delete copy.content_text;
      if(idx<0)list.push(copy);else list[idx]=copy;
    }else this.cache.delete(kind);
    if(kind==='record'){
      this.search=null;
      if(!obj._key)throw Error('Missing provenance key');
      this.exec('INSERT INTO identity_map(key,id) VALUES(?,?) ON CONFLICT(key) DO NOTHING',obj._key,id);
    }
  }
  status(){return this.get('state','active');}
  stage({seq,tag,items}){
    if(this.status())throw Error('Recovery is already live');
    if(!Number.isInteger(seq)||seq<0||seq>=4096||!Array.isArray(items)||!items.length||items.length>600||!/^[a-f0-9]{64}$/.test(tag))throw Error('Invalid batch');
    return this.transaction(()=>{
      const found=this.exec('SELECT tag FROM batches WHERE seq=?',seq)[0];
      if(found){if(found.tag!==tag)throw Error('Sequence conflict');return {seq,repeat:true};}
      for(const [kind,id,v] of items){
        if(!kinds.has(kind)||typeof id!=='string'||!id||typeof v!=='object'||!v||this.get(kind,id))throw Error('Invalid or duplicate row');
        this.put(kind,id,v);
      }
      this.exec('INSERT INTO batches(seq,tag) VALUES(?,?)',seq,tag);
      return {seq,count:items.length};
    });
  }
  archive(offset){
    if(!this.status()||!Number.isSafeInteger(offset)||offset<0)throw Error('Invalid archive offset');
    // A projection write, rollback or eviction changes the revision. Readers
    // must discard partial pages if this happens. No database copy is retained.
    if(!this.archiveHead||Date.now()-Date.parse(this.archiveHead.snapshot_at)>10*60000){
      const counts=this.counts();
      this.archiveHead={revision:crypto.randomUUID(),snapshot_at:time(Date.now()),
        counts:Object.fromEntries([...kinds].map(k=>[k,counts[k]||0]))};
    }
    const count=Object.values(this.archiveHead.counts).reduce((a,b)=>a+b,0);
    if(offset>=count)throw Error('Invalid archive offset');
    const items=[];
    let bytes=0;
    const query=`SELECT kind,id,data FROM objects WHERE kind IN (${[...kinds].map(()=>'?').join(',')})
      ORDER BY rowid LIMIT 400 OFFSET ?`;
    for(const row of this.storage.sql.exec(query,...kinds,offset)){
      bytes+=new TextEncoder().encode(row.data).byteLength;
      if(items.length&&bytes>1150000)break;
      items.push([row.kind,row.id,JSON.parse(row.data)]);
    }
    if(!items.length)throw Error('Archive unavailable');
    const next=offset+items.length;
    return {...this.archiveHead,items,next:next<count?next:null};
  }
  counts(){return Object.fromEntries(this.exec('SELECT kind,count(*) AS n FROM objects GROUP BY kind').map(x=>[x.kind,x.n]));}
  activate({counts,tags,snapshot_at},now=Date.now()){
    if(this.status())return this.status();
    const actual=this.counts(),batches=this.exec('SELECT tag FROM batches ORDER BY seq');
    if(!Array.isArray(tags)||!tags.length||tags.length!==batches.length||tags.some((v,i)=>v!==batches[i].tag)
      ||[...kinds].some(k=>!Number.isSafeInteger(actual[k])||actual[k]<1||actual[k]!==counts?.[k])
      ||this.exec('SELECT count(*) n FROM identity_map')[0].n!==actual.record||!Number.isFinite(Date.parse(snapshot_at)))throw Error('Incomplete recovery');
    return this.transaction(()=>{
      const state={engine:'cloudflare-sqlite',activated_at:time(now),snapshot_at,counts:actual};
      for(const source of this.list('poll')){
        if(!source.verified||!source.enabled||!source.config.cloud_runtime_enabled)throw Error('Unverified source');
        if(['section-index-2026-12-v1','company-json-2026-12-v1'].includes(source.config.query_version)&&
            source.config.robots?.allowed_source!==true)throw Error('Unverified source');
        const priority={europepmc:0,pubmed:1,crossref:2,rss:3}[source.adapter]??(source.config.collection_mode?5:4);
        this.exec('INSERT INTO work(id,due) VALUES(?,?)',source.id,now+priority*10);
      }
      this.put('state','active',state);
      this.digest(now);
      return state;
    });
  }
  digest(now=Date.now()){
    // Latest closed Beijing 08:00 window is also a UTC calendar day boundary.
    const day=time(now).slice(0,10),cutoff=Date.parse(day);
    const old=this.get('digest',day);
    if(old)return old;
    const fresh=this.list('record').filter(r=>Date.parse(r.fetched_at)>=cutoff-DAY&&Date.parse(r.fetched_at)<cutoff);
    const ids=fresh.filter(r=>r._digest&&r._focused&&r.excerpt?.trim()&&r.content_level!=='index_metadata')
      .sort((a,b)=>Number(a._academic)-Number(b._academic)||Date.parse(b.fetched_at)-Date.parse(a.fetched_at)||a.id.localeCompare(b.id)).slice(0,100).map(r=>r.id);
    const digest={digest_date:day,generated_at:time(now),window_start:time(cutoff-DAY),window_end:time(cutoff),
      record_ids:ids,total_records:ids.length,window_summary:{total:fresh.length,index_only:fresh.filter(r=>r.content_level==='index_metadata').length,
        with_text:fresh.filter(r=>r.content_level!=='index_metadata'&&r.excerpt?.trim()).length}};
    this.put('digest',day,digest);return digest;
  }
  insert(source,rows){
    const summary=this.get('overview','all');
    let inserted=0;
    for(const row of rows){
      if(!row._key||row.registry_key!==source.registry_key||!row.title||!row.canonical_url?.startsWith('https://'))throw Error('Invalid source');
      const hit=this.exec('SELECT id FROM identity_map WHERE key=?',row._key)[0];
      // Upgrade a title-only listing when a verified feed supplies the body.
      if(hit&&(row.content_level==='index_metadata'||this.get('record',hit.id)?.content_level!=='index_metadata'))continue;
      if(hit){
        const item=this.get('record',hit.id);
        if(hit.id!==row.id){
          this.cache.delete('record');
          this.put('alternate',hit.id,item);
          this.exec("DELETE FROM objects WHERE kind='record' AND id=?",hit.id);
          this.exec('UPDATE identity_map SET id=? WHERE key=?',row.id,row._key);
        }
      }
      this.put('record',row.id,{...row,fetched_at:time(Date.now())});
      inserted++;
      if(row._listed){summary.records++;if(row._academic)summary.selected_academic_records++;}
    }
    if(inserted){summary.all_records+=inserted;this.put('overview','all',summary);}
    return inserted;
  }
}
