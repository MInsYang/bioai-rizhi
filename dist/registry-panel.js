window.RegistryPanel = {
  mount(root, slug, onTitle) {
    const l = window.BioAILocale, tr = (key, vars) => l.t(key, vars);
    // Interface copy only. Company names, original titles and evidence remain verbatim.
    const copy = {
      browse: ["从公司，找到一手来源。", "從公司，找到第一手來源。", "Find a company. Go to the source."],
      guide: ["按名称、研究方向与地区查找公司，直接访问官网，继续核查原始进展。", "按名稱、研究方向與地區尋找公司，直接造訪官網，繼續核查原始進展。", "Explore by name, research area and region. Visit official websites and trace the original updates."],
      search: ["名称、别名或研究方向", "名稱、別名或研究方向", "Name, alias or research area"],
      searchPlaceholder: ["搜索中文名、英文名、历史别名或研究方向", "搜尋中文名、英文名、歷史別名或研究方向", "Search names, former aliases or research areas"],
      track: ["公司类别", "公司類別", "Company category"],
      topic: ["官网方向或原文主题", "官網方向或原文主題", "Website areas or source topics"],
      region: ["地区与布局", "地區與布局", "Region & presence"],
      clear: ["清空筛选", "清除篩選", "Clear filters"],
      result: ["匹配公司", "符合條件的公司", "Matching companies"],
      range: ["显示 {start}–{end} / {total} 家", "顯示 {start}–{end} / {total} 家", "Showing {start}–{end} of {total}"],
      previous: ["上一页", "上一頁", "Previous"],
      next: ["下一页", "下一頁", "Next"],
      page: ["第 {page} / {pages} 页", "第 {page} / {pages} 頁", "Page {page} of {pages}"],
      pagination: ["公司列表分页", "公司列表分頁", "Company directory pages"],
      retry: ["重新读取", "重新讀取", "Try again"],
      emptyTitle: ["暂时没有匹配的公司", "暫時沒有符合條件的公司", "No matching companies"],
      emptyHelp: ["试试英文名称、历史品牌，或减少筛选条件。历史品牌也可开启“包含历史实体”后查找。", "試試英文名稱、歷史品牌，或減少篩選條件。歷史品牌也可開啟「包含歷史實體」後尋找。", "Try an English name or former brand, or remove a filter. Enable historical entities to include former companies."],
      browseProfile: ["查看公司档案", "查看公司檔案", "View company profile"],
      sourceTopics: ["官网方向或已收录原文涉及", "官網方向或已收錄原文涉及", "Official website areas or indexed source coverage"],
      network: ["探索合作关系", "探索合作關係", "Explore relationships"],
      localFollow: ["关注保存在当前浏览器", "關注儲存在目前瀏覽器", "Follows stay in this browser"],
      eventEmpty: ["尚无已核验进展", "尚無已核驗進展", "No verified updates yet"],
      recent: ["近 30 天 · {count} 条已核验进展", "近 30 天 · {count} 條已核驗進展", "Past 30 days · {count} verified updates"],
      elsewhere: ["其他公司公告中的提及", "其他公司公告中的提及", "Mentions in other companies’ updates"],
      mentionScope: ["从已接入的其他公司标题中匹配名称。仅供查找线索，不代表存在合作或投资关系。", "從已接入的其他公司標題中比對名稱。僅供查找線索，不代表存在合作或投資關係。", "Name matches in other companies’ headlines are leads only. They do not establish a partnership or investment."],
      watching: ["正在监测其他公司的公开公告，暂未匹配到标题。", "正在追蹤其他公司的公開公告，暫未比對到標題。", "Monitoring other companies’ public updates. No matching headlines yet."],
      filings: ["监管披露 · SEC 申报目录", "監管披露 · SEC 申報目錄", "Regulatory disclosure · SEC filing index"],
      filingNote: ["申报主体、表格和披露日期由 SEC 提供，点击查看原始文件。", "申報主體、表格和披露日期由 SEC 提供，點擊查看原始文件。", "Issuer, form and filing date from the SEC. Open the original filing for details."],
      trials: ["临床试验登记", "臨床試驗登記", "Clinical trial registrations"],
      registrant: ["登记申办方", "登記申辦方", "Lead sponsor"],
      dbDate: ["数据处理日", "資料處理日", "Data processed"],
      dbUpdate: ["登记更新", "登記更新", "Registry update"],
      trialNote: ["美国政府公开数据库。按申办方全名筛选，列出至多 8 项登记的原始简题、编号和最近更新日。日期不代表试验启动或获批。", "美國政府公開資料庫。按申辦方全名篩選，列出至多 8 項登記的原始簡題、編號和最近更新日。日期不代表試驗啟動或獲批。", "US government database. Filtered by exact lead sponsor. Up to eight original brief titles, IDs and last update dates. Updates do not imply trial initiation or approval."],
      overview: ["档案概览", "檔案概覽", "Company overview"],
      aliases: ["名称与主体记录", "名稱與主體記錄", "Names & identity records"],
      noAliases: ["暂未收录其他名称。", "暫未收錄其他名稱。", "No additional names indexed."],
      verifiedEvents: ["已核验事件", "已核驗事件", "Verified events"],
      evidenceLinks: ["附有证据的关系", "附有證據的關係", "Evidence-backed relationships"],
      sourceCount: ["已收录来源", "已收錄來源", "Indexed sources"],
      recordsMore: ["显示最近 {shown} / {total} 条，更多条目可从下方官方来源继续浏览。", "顯示最近 {shown} / {total} 條，更多條目可從下方官方來源繼續瀏覽。", "Showing the latest {shown} of {total}. Continue through the official source links for more."],
      noRecords: ["尚无已收录原文，可直接访问官方网站。", "尚無已收錄原文，可直接造訪官方網站。", "No source records indexed yet. Visit the official website directly."],
      recordsError: ["原文记录暂时无法读取，可从官方来源继续查阅。", "原文記錄暫時無法讀取，可從官方來源繼續查閱。", "Source records could not be loaded. Continue through the official sources."],
      back: ["返回公司目录", "返回公司目錄", "Back to directory"],
      pendingWebsite: ["官网待补充", "官網待補充", "Website not indexed"],
      classificationNote: ["主题来自已核实公司官网的研究方向或已收录原文，仅表示资料关联，不据此判断技术能力。", "主題來自已核實公司官網的研究方向或已收錄原文，僅表示資料關聯，不據此判斷技術能力。", "Topics link verified research areas on official company websites or indexed source records. They do not assess technical capabilities."],
      missingEnglishName: ["英文名未提供", "英文名未提供", "English name not provided"],
      filterApplied: ["已应用筛选", "已套用篩選", "Filters applied"],
      missingRegion: ["地区待补充", "地區待補充", "Region not indexed"],
      unknown: ["未提供", "未提供", "Not provided"]
    };
    const text = (key, vars = {}) => (copy[key]?.[l.language === "en" ? 2 : l.language === "zh-Hant" ? 1 : 0] || key).replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ""));
    root.innerHTML =
      `<div id="intro" class="directory-intro"><div class="directory-lead"><div><h2>${text("browse")}</h2><p>${text("guide")}</p></div><a class="directory-network-link" href="#hot">${text("network")} <span aria-hidden="true">↗</span></a></div><form class="directory-filters" role="search"><label class="directory-search" for="q"><span>${text("search")}</span><div><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg><input id="q" type="search" maxlength="200" placeholder="${text("searchPlaceholder")}" autocomplete="off" aria-label="${tr("搜索公司")}"></div></label><label for="track"><span>${text("track")}</span><select id="track"><option value="">${tr("全部公司类别")}</option><option value="测序与多组学">${tr("测序与多组学")}</option><option value="AI与模型数据">${tr("AI与模型数据")}</option><option value="生物医药">${tr("生物医药")}</option></select></label><label for="region"><span>${text("region")}</span><select id="region"><option value="">${tr("全部地区与布局")}</option><option value="cn">${tr("中国大陆")}</option><option value="hk">${tr("中国香港")}</option><option value="global">${tr("海外")}</option><option value="cross">${tr("跨地区布局")}</option></select></label><label for="company-topic"><span>${text("topic")}</span><select id="company-topic"><option value="">${tr("全部关联主题")}</option><option value="virtual-cell">${tr("AI 虚拟细胞")}</option><option value="organoid">${tr("类器官")}</option><option value="virtual-embryo">${tr("虚拟胚胎")}</option><option value="virtual-organ">${tr("虚拟器官")}</option><option value="drug-discovery">${tr("AI 制药")}</option></select></label><div class="directory-filter-foot"><label class="directory-history"><input id="history" type="checkbox"> ${tr("包含历史实体")}</label><button type="button" class="directory-clear" data-clear>${text("clear")}</button></div></form><p class="directory-method">${text("classificationNote")}</p></div><div id="registry-result" class="directory-results" aria-live="polite" aria-atomic="false">${tr("正在读取数据库…")}</div>`;
    const $ = (s) => root.querySelector(s),
      esc = (s) =>
        String(s ?? "").replace(
          /[&<>"']/g,
          (c) =>
            ({
              "&": "&amp;",
              "<": "&lt;",
              ">": "&gt;",
              '"': "&quot;",
              "'": "&#39;",
            })[c],
        );
    const safeURL = (u) => typeof u === "string" && /^https:\/\/[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:[/?#][^\s]*)?$/i.test(u) ? u : "";
    const domain = (u) => safeURL(u).replace(/^https:\/\//i, "").split(/[/?#]/)[0].replace(/^www\./i, "");
    const link = (u, t, className = "") => safeURL(u)
      ? `<a class="${className}" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(t)} <span aria-hidden="true">↗</span></a>`
      : `<span class="directory-missing">${text("pendingWebsite")}</span>`;
    const title = (c) => [l.companyName(c), c.name_en, c.name_zh, c.slug].find(value => typeof value === "string" && value.trim()) || text("unknown");
    const englishName = (c) => typeof c.name_en === "string" && c.name_en.trim() ? c.name_en.trim() : text("missingEnglishName");
    const companyNotes = (c) => typeof c.notes === "string" ? c.notes.trim() : "";
    const array = (value) => Array.isArray(value) ? value : [];
    const topics = {"virtual-cell": "AI 虚拟细胞", "organoid": "类器官", "virtual-embryo": "虚拟胚胎", "virtual-organ": "虚拟器官", "drug-discovery": "AI 制药"};
    const topicTags = (c) => array(c.topic_ids).filter(id => topics[id]).map(id => `<a href="#topic/${id}" class="directory-topic">${esc(l.t(topics[id]))}</a>`).join("");
    const state = window.RegistryPanel.state || {};
    const pageSize = 24;
    let offset = Math.max(0, Number(state.offset) || 0), total = 0;
    let request = 0;
    let followed = [];
    try {
      followed = JSON.parse(localStorage.getItem("bioai-followed") || "[]");
      if (!Array.isArray(followed)) followed = [];
    } catch {}
    async function api(url) {
      let r;
      try { r = await fetch(l.url(url)); }
      catch { throw Error(tr("网络连接失败，请检查连接后重试。")); }
      if (!r.ok) throw Error(tr("数据库服务暂不可用，请稍后重试。"));
      try { return await r.json(); }
      catch { throw Error(tr("数据库服务暂不可用，请稍后重试。")); }
    }
    function follow(c) {
      return `<button class="directory-follow" data-follow="${esc(c.slug)}" aria-label="${esc((followed.includes(c.slug) ? tr("已关注") : tr("关注")) + " " + title(c))}" aria-pressed="${followed.includes(c.slug)}">${followed.includes(c.slug) ? tr("已关注") : tr("关注")}</button>`;
    }
    function companyCard(c) {
      const otherName = l.language === "en" ? c.name_zh : c.name_en;
      return `<article class="directory-company"><div class="directory-company-main"><p class="directory-company-category">${esc(l.label(c.track))}${c.status && c.status !== "active" ? `<span class="directory-status">${esc(l.label(c.status))}</span>` : ""}</p><h2><a href="#company/${encodeURIComponent(c.slug)}">${esc(title(c))}</a></h2>${otherName && otherName !== title(c) ? `<p class="directory-company-other" data-source-original>${esc(otherName)}</p>` : ""}<div class="directory-company-meta"><span>${esc(c.region ? l.label(c.region) : text("missingRegion"))}</span>${array(c.focus).slice(0, 3).map(t => `<span>${esc(l.label(t))}</span>`).join("")}</div>${topicTags(c) ? `<div class="directory-company-topics" aria-label="${text("sourceTopics")}">${topicTags(c)}</div>` : ""}</div><div class="directory-company-progress"><p class="directory-event" data-source-original>${c.latest_event ? esc(c.latest_event) : text("eventEmpty")}</p><small>${text("recent", {count: Number(c.events_30d) || 0})}</small></div><footer class="directory-company-actions">${safeURL(c.official_website) ? link(c.official_website, tr("官方网站"), "directory-website") + `<small>${esc(domain(c.official_website))}</small>` : `<span class="directory-missing">${text("pendingWebsite")}</span>`}<div><a class="directory-profile" href="#company/${encodeURIComponent(c.slug)}">${text("browseProfile")}</a>${follow(c)}</div></footer></article>`;
    }
    function pagination() {
      if (total <= pageSize) return "";
      return `<nav class="directory-pagination" aria-label="${text("pagination")}"><button data-page="${Math.max(0, offset - pageSize)}" ${offset <= 0 ? "disabled" : ""}>${text("previous")}</button><span>${text("page", {page: Math.floor(offset / pageSize) + 1, pages: Math.ceil(total / pageSize)})}</span><button data-page="${offset + pageSize}" ${offset + pageSize >= total ? "disabled" : ""}>${text("next")}</button></nav>`;
    }
    async function list(reset = false) {
      if (reset) offset = 0;
      window.RegistryPanel.state = {
        q: $("#q").value,
        track: $("#track").value,
        region: $("#region").value,
        "company-topic": $("#company-topic").value,
        history: $("#history").checked,
        offset,
      };
      const seq = ++request;
      const p = new URLSearchParams({q: $("#q").value.trim(), track: $("#track").value, topic: $("#company-topic").value, region_group: $("#region").value, history: $("#history").checked, limit: pageSize, offset});
      const result = $("#registry-result");
      result.setAttribute?.("aria-busy", "true");
      if (!result.innerHTML) result.innerHTML = `<p class="directory-loading">${tr("正在读取数据库…")}</p>`;
      try {
        const d = await api("/api/companies?" + p);
        if (seq !== request || !root.isConnected) return;
        total = Math.max(0, Number(d.total) || 0);
        const items = array(d.items);
        if (offset >= total && offset > 0) { offset = Math.max(0, Math.ceil(total / pageSize) - 1) * pageSize; return list(); }
        const regionNames = {cn:"中国大陆", hk:"中国香港", global:"海外", cross:"跨地区布局"};
        const active = [$("#q").value.trim(), $("#track").value ? l.label($("#track").value) : "", $("#company-topic").value ? l.t(topics[$("#company-topic").value]) : "", $("#region").value ? l.t(regionNames[$("#region").value]) : ""].filter(Boolean);
        result.innerHTML = `<div class="directory-result-heading"><div><strong>${text("result")} <span>${total}</span></strong><p>${text("range", {start: total && items.length ? offset + 1 : 0, end: Math.min(offset + items.length, total), total})}</p></div><small>${text("localFollow")}</small></div>${active.length ? `<div class="directory-applied" aria-label="${text("filterApplied")}">${active.map(t => `<span>${esc(t)}</span>`).join("")}</div>` : ""}<div class="directory-companies">${items.map(companyCard).join("") || `<div class="directory-empty"><span aria-hidden="true">⌕</span><h3>${text("emptyTitle")}</h3><p>${text("emptyHelp")}</p><button data-clear>${text("clear")}</button></div>`}</div>${pagination()}`;
      } catch (e) {
        if (seq !== request || !root.isConnected) return;
        result.innerHTML = `<div class="directory-empty directory-error" role="alert"><h3>${esc(e.message)}</h3><button data-retry>${text("retry")}</button></div>`;
      } finally {
        if (seq === request) result.setAttribute?.("aria-busy", "false");
      }
    }
    function registrations(sources) {
      const data=sources.find(s=>s.source_type==="trial_registry" && s.verified && s.enabled && s.trial_snapshot)?.trial_snapshot;
      if(!data || !array(data.items).length) return "";
      return `<section class="panel directory-trials" data-trial-registry id="trial-list"><h2>${text("trials")}</h2>
        <p>${link("https://clinicaltrials.gov/","ClinicalTrials.gov")} · ${text("dbDate")} ${esc(data.processed_on)}</p>
        <p>${text("registrant")} · ${esc(data.sponsor)}</p>
        <p class="directory-missing">${text("trialNote")}</p>
        ${array(data.items).map(i=>`<article class="record"><p class="record-meta"><span>${esc(i.id)}</span><time>${text("dbUpdate")} ${esc(i.updated)}</time></p><h3 data-source-original>${link(i.url,i.title)}</h3></article>`).join("")}
        </section>`;
    }
    function mentions(watch) {
      if (!watch?.enabled) return "";
      const hits = array(watch.items);
      return `<section class="panel directory-mentions" data-title-watch><h2>${text("elsewhere")}</h2>
        <p class="directory-missing">${text(hits.length ? "mentionScope" : "watching")}</p>
        ${hits.map(item => `<article class="record"><p class="record-meta"><a href="#company/${esc(encodeURIComponent(item.company_slug))}">${esc(item.source_name)}</a>
          <time>${esc(item.published_at ? l.date(item.published_at) : tr("未注明发布日期"))}</time></p>
          <h3 data-source-original>${link(item.canonical_url,item.title)}</h3></article>`).join("")}</section>`;
    }
    async function detail(slug) {
      $("#intro").hidden = true;
      try {
        const c = await api("/api/companies/" + encodeURIComponent(slug));
        let records;
        try { records = await api("/api/records?" + new URLSearchParams({company:slug,days:0,limit:40})); }
        catch { records = {items:[], unavailable:true}; }
        for (const key of ["focus", "alias_records", "identity_links", "events", "relations", "sources"]) c[key] = array(c[key]);
        records.items = array(records.items);
        if (!root.isConnected) return;
        document.title = title(c) + tr(" · BioAI 日知 · 问象");
        onTitle?.(title(c));
        if (!root.isConnected) return;
        $("#registry-result").innerHTML =
          `<div class="directory-detail"><a class="directory-back" href="#directory"><span aria-hidden="true">←</span> ${text("back")}</a><div class="directory-detail-hero"><div><p class="directory-company-category">${esc(l.label(c.track))}</p><h2>${esc(title(c))}</h2><p>${esc(englishName(c))} · ${esc(l.label(c.region))} · ${esc(l.label(c.track))} · ${esc(l.label(c.status))}</p><div class="tags">${c.focus.map((t) => `<span class="tag">${esc(l.label(t))}</span>`).join("")}</div>${topicTags(c) ? `<div class="directory-company-topics">${topicTags(c)}</div>` : ""}</div><div class="directory-detail-actions">${link(c.official_website, tr("官方网站"), "directory-website")}${safeURL(c.official_website) ? `<small>${esc(domain(c.official_website))}</small>` : ""}${follow(c)}<a class="text-link" href="#hot/finance?q=${esc(encodeURIComponent(c.name_zh || c.name_en))}">${tr("查看投融资动态")} ↗</a></div></div><div class="directory-detail-metrics"><div><strong>${c.events.length}${c.events.length === 100 ? "+" : ""}</strong><span>${text("verifiedEvents")}</span></div><div><strong>${c.relations.length}</strong><span>${text("evidenceLinks")}</span></div><div><strong>${c.sources.length}</strong><span>${text("sourceCount")}</span></div><a href="#hot">${text("network")} <span aria-hidden="true">↗</span></a></div><div class="grid directory-detail-grid"><div><section class="panel"><h2>${text("overview")}</h2><p data-source-original>${esc(companyNotes(c) || tr("暂未收录公司简介。"))}</p><h3 class="directory-subheading">${text("aliases")}</h3><div class="directory-aliases">${c.alias_records.map((a) => `<span class="tag">${esc(a.alias)} · ${a.alias_type === "historical_brand" ? tr("历史品牌 / ") : ""}${["manual_reviewed", "verified"].includes(a.verification_status) ? tr("已复核") : tr("资料待复核")}</span>`).join("") || `<p class="directory-missing">${text("noAliases")}</p>`}</div>${c.identity_links.map((l) => `<p>${tr("归属记录：")}${esc(l.related_name)} · ${l.verification_status === "pending" ? tr("待人工核验") : esc(window.BioAILocale.label(l.verification_status))}<br><small>${esc(l.notes)}</small>${safeURL(l.evidence_url) ? `<br>${link(l.evidence_url, tr("原始出处"))}` : ""}</p>`).join("")}</section>${`<section class="panel directory-records"><h2>${tr("公开来源记录与官方目录")}</h2><p class="source-note">${tr("目录信息与已保存正文分别标注；历史正文保留，目录条目不用于研究摘要或事件证据。")}</p>${records.unavailable ? `<p class="directory-missing">${text("recordsError")}</p>` : !records.items.length ? `<p class="directory-missing">${text("noRecords")}</p>` : ""}${Number(records.total) > records.items.length ? `<p class="directory-missing">${text("recordsMore", {shown:records.items.length,total:records.total})}</p>` : ""}${records.items.map(r=>`<article class="record"${r.content_level === "index_metadata" ? ' data-content-level="index_metadata"' : ""}><p class="record-meta">${r.content_level === "index_metadata" ? `<span class="pill gold">${r.source_type === "regulatory_filing" ? text("filings") : tr("官方目录信息，正文未采集")}</span>` : ""}<span>${esc(r.source_name)}</span><time>${esc(r.content_level === "index_metadata" && r.provenance?.publication_date_raw ? r.provenance.publication_date_raw : r.content_level === "index_metadata" && !r.published_at ? tr("未注明发布日期") : l.date(r.published_at || r.fetched_at))}</time></p><h3 data-source-original><button data-record="${esc(r.id)}">${esc(r.title)}</button></h3>${r.content_level !== "index_metadata" && r.excerpt ? `<p data-source-original>${esc(r.excerpt.slice(0,220))}</p>` : ""}<p>${link(r.canonical_url,tr(r.content_level === "index_metadata" ? "官方链接" : "原始出处"))} · <a href="${esc(l.url("/records/" + encodeURIComponent(r.id)))}">${tr("分享页 ↗")}</a></p></article>`).join("")}</section>`}${registrations(c.sources)}${mentions(c.title_watch)}<section class="panel directory-timeline"><h2>${tr("独立进展时间线")}</h2>${c.events.map((e) => `<article><time>${esc(l.date(e.occurred_at || e.published_at))}</time><h3 data-source-original><button data-event="${esc(e.id)}">${esc(e.title)}</button></h3><p data-source-original>${esc(e.summary)}</p></article>`).join("") || `<p class="empty">${tr("尚无已核验进展。")}</p>`}</section><section class="panel"><h2>${tr("合作网络")}</h2>${c.relations.length ? c.relations.map((r) => `<p><button data-event="${esc(r.event_id)}">${esc(l.label(r.predicate))} ${tr("· 查看事件证据")}</button></p>`).join("") : `<p>${tr("暂无附有证据的关系记录。")}</p>`}</section></div><aside><section class="panel"><h2>${tr("信息来源与采集状态")}</h2>${c.sources.map((s) => s.source_type === "funding_clip" ? `<div class="source">${link(s.url,s.name)}<br><span class="status">${tr("单篇收录 · 不自动抓取")}</span></div>` : `<div class="source">${link(s.url, s.name)}${s.source_type === "regulatory_filing" ? `<p>${text("filingNote")}</p>` : ""}<br><span class="status">${s.verified ? tr("归属已验证") : s.verification_status === "rejected" ? tr("验证已拒绝") : tr("待验证")} · ${s.adapter === "youtube_websub" && s.enabled ? (s.cloud_runtime_enabled ? tr("已订阅频道推送") : tr("等待平台确认")) : s.source_type === "social" && s.adapter === "unsupported" ? tr("官网已列出 · 暂无帖子读取权限") : s.integration_status === "needs_review" ? tr("已暂停 · 待复核") : s.adapter === "unsupported" ? tr("采集适配未接入") : s.enabled && s.cloud_runtime_enabled ? tr("已接入自动采集") : tr("待接入自动更新")}</span><br><small>${tr("最近成功：")}${s.last_success_at ? esc(l.date(s.last_success_at, true)) : s.adapter === "youtube_websub" && s.cloud_runtime_enabled ? tr("尚未收到推送") : tr("尚无")}<br>${tr("连续失败：")}${Number(s.consecutive_failures) || 0}${s.consecutive_failures >= 3 ? tr(" · 需要复核") : ""}${s.collection_mode === "index_metadata" ? `<br>${tr("官方目录采集；不采集正文")}` : ""}${s.registry_key && s.source_type !== "trial_registry" ? `<br><a href="#source/${esc(encodeURIComponent(s.registry_key))}">${tr("浏览已收录条目")}</a>` : ""}</small></div>`).join("") || `<p>${tr("暂无来源。")}</p>`}<small>${tr("未验证的社交账号只在管理后台显示。")}</small></section></aside></div></div>`;
      } catch (e) {
        if (!root.isConnected) return;
        $("#registry-result").innerHTML =
          `<div class="directory-empty directory-error" role="alert"><h3>${esc(e.message)}</h3><button data-retry>${text("retry")}</button><a href="#directory">${text("back")}</a></div>`;
      }
    }
    root.addEventListener("click", (e) => {
      const target = e.target.closest("button");
      if (target?.hasAttribute("data-clear")) {
        clearTimeout(timer);
        for (const id of ["q", "track", "region", "company-topic"]) $("#" + id).value = "";
        $("#history").checked = false;
        list(true);
        $("#q").focus?.();
        return;
      }
      if (target?.hasAttribute("data-retry")) { slug ? detail(slug) : list(); return; }
      if (target?.hasAttribute("data-page") && !target.disabled) {
        offset = Math.max(0, Number(target.dataset.page) || 0);
        list().then(() => { $("#registry-result").scrollIntoView?.({block:"start", behavior:"instant"}); $("#registry-result").focus?.({preventScroll:true}); });
        return;
      }
      const b = e.target.closest("[data-follow]");
      if (!b) return;
      const id = b.dataset.follow;
      followed = followed.includes(id)
        ? followed.filter((x) => x !== id)
        : [...followed, id];
      try {
        localStorage.setItem("bioai-followed", JSON.stringify(followed));
      } catch {}
      b.textContent = followed.includes(id) ? tr("已关注") : tr("关注");
      b.setAttribute("aria-pressed", followed.includes(id));
      b.setAttribute("aria-label", b.textContent + " " + id);
    });
    for (const id of ["q", "track", "region", "company-topic"])
      $("#" + id).value = state[id] || "";
    $("#history").checked = !!state.history;
    let timer;
    $("#q").addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => list(true), 200);
    });
    for (const id of ["track", "region", "history", "company-topic"])
      $("#" + id).addEventListener("change", () => list(true));
    $(".directory-filters")?.addEventListener("submit", (event) => { event.preventDefault(); clearTimeout(timer); list(true); });
    $("#registry-result").setAttribute?.("tabindex", "-1");
    slug ? detail(slug) : list();
  },
};
