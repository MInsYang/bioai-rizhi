/* One application, one database API. Historical JSON snapshots are never loaded. */
(() => {
  "use strict";
  const l = window.BioAILocale, tr = (key, vars) => l.t(key, vars);
  const $ = (s) => document.querySelector(s),
    content = $("#content");
  const publicationSnapshot = content.querySelector('[data-publication-view]')
    ? { html: content.innerHTML, title: document.title }
    : null;
  const searchEditorial = content.querySelector('[data-search-editorial]')?.outerHTML || '';
  const esc = (s) =>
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
  const names = {
    frontpage: "日知头版",
    overview: "全站看板",
    news: "新闻与文章",
    daily: "每日摘要",
    connect: "连接你的 AI",
    guides: "专题指南",
    briefings: "本周收录",
    timeline: "产业进展",
    hot: "Hot 关系图",
    academic: "学术进展",
    directory: "公司黄页",
    sources: "信息来源",
    saved: "我的关注",
    admin: "管理工作台",
  };
  const tracks = ["测序与多组学", "生物医药", "AI与模型数据", "学术进展"];
  const focusTopics = [
    ["virtual-cell", "AI 虚拟细胞", "细胞基础模型、扰动预测与数字细胞"],
    ["organoid", "类器官", "类器官模型、计算分析与 AI 药物筛选"],
    ["virtual-embryo", "虚拟胚胎", "计算发育模型与相关胚胎模型研究"],
    ["virtual-organ", "虚拟器官", "器官数字孪生、计算建模与仿真"],
    ["drug-discovery", "AI 制药", "生成式分子设计、药物发现与虚拟筛选"],
  ];
  const topicName = (id) => { const topic = focusTopics.find(t => t[0] === id); return topic ? tr(topic[1]) : id; };
  const topicLinks = () => `<div class="topic-grid">${focusTopics.map(([id, label, text], i) => `<a class="topic-card" href="#topic/${id}"><small>0${i+1} / RESEARCH TRACK</small><strong>${tr(label)}</strong><span>${tr(text)}</span><b aria-hidden="true">↗</b></a>`).join("")}</div>`;
  const newsState = { q: "", topic: "", kind: "false", days: "30" };
  const types = {
    funding: "融资",
    partnership: "合作",
    acquisition: "并购",
    licensing: "授权",
    product: "产品发布",
    clinical: "临床进展",
    regulatory: "监管",
    strategy: "战略布局",
    paper: "论文",
    model: "模型",
    dataset: "数据集",
    other: "其他进展",
  };
  const predicates = {
    collaborates_with: "合作",
    invests_in: "投资",
    acquires: "收购",
    licenses_from: "获得授权",
    co_develops: "共同开发",
    adopts_platform: "采用平台",
    co_publishes: "共同发表",
  };
  let epoch = 0,
    dialogEpoch = 0,
    page = 0,
    sourceRows = [],
    current = "frontpage";
  const timelineFilters = {
    days: "30",
    q: "",
    region: "",
    event_type: "",
    start: "",
    end: "",
    academic: false,
    lanes: tracks.slice(0, 3),
  };
  const paperState = { q: "", source: "", days: "30", picked: false, journal_tier: "selected" };
  let watchlistNotice = null;
  function watchlistMessage() {
    if (!watchlistNotice) return "";
    return watchlistNotice.type === "export"
      ? tr("已导出关注名单。公司数：{count}。请在另一台设备的“我的关注”导入此文件。", {count: watchlistNotice.count})
      : tr("导入完成，新增公司：{added}{skipped}。现有关注已保留。", {added: watchlistNotice.added, skipped: watchlistNotice.skipped ? tr("；跳过未匹配名称：{count}", {count: watchlistNotice.skipped}) : ""});
  }
  function parseWatchlist(text) {
    const data = JSON.parse(text);
    if (!data || data.schema !== "bioai-watchlist" || data.version !== 1 || !Array.isArray(data.company_slugs) || data.company_slugs.length > 1000 || data.company_slugs.some(slug => typeof slug !== "string" || !slug || slug.length > 200))
      throw Error(tr("文件不是受支持的 BioAI 关注名单，请使用本站导出的 JSON 文件。"));
    return [...new Set(data.company_slugs)];
  }
  function date(s, full = false) { return l.date(s, full); }
  function anchor(u, t) {
    return /^https:\/\//.test(u || "")
      ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(t)} ↗</a>`
      : esc(t);
  }
  async function api(path) {
    let r;
    try { r = await fetch(l.url(path), { headers: { Accept: "application/json" }, signal: globalThis.AbortSignal?.timeout?.(20000) }); }
    catch { throw Error(tr("网络连接失败，请检查连接后重试。")); }
    if (r.status === 429) throw Object.assign(Error(tr("请求未成功，请稍后重试。")), {status: 429});
    if (!r.headers.get("content-type")?.includes("application/json"))
      throw Error(tr("数据服务暂不可用。请确认后端已启动，再刷新重试。"));
    let d;
    try { d = await r.json(); }
    catch { throw Error(tr("数据服务暂不可用。请确认后端已启动，再刷新重试。")); }
    if (!r.ok)
      throw Object.assign(Error(typeof d.detail === "string" ? d.detail : tr("请求未成功，请稍后重试。")), {status: r.status});
    return d;
  }
  function heading(title, kicker, desc, sourceOriginal = false) {
    return `<div class="page-heading"><div><p class="eyebrow">${tr(kicker)}</p><h1${sourceOriginal ? " data-source-original" : ""}>${esc(sourceOriginal ? title : tr(title))}</h1><p class="lede">${esc(sourceOriginal ? desc : tr(desc))}</p><p class="original-language-note">${tr("标题、摘要与证据保留原始来源语言。")}</p></div></div>`;
  }
  function empty(title, desc, link = "#directory", label = tr("浏览公司黄页")) {
    return `<div class="empty"><div class="empty-mark">⌁</div><strong>${esc(title)}</strong><p>${esc(desc)}</p>${link ? `<a class="text-link" href="${link}">${esc(label)} →</a>` : ""}</div>`;
  }
  function pager(total, limit) {
    return total > limit
      ? `<div class="pager"><button data-page="${page - 1}" ${page === 0 ? "disabled" : ""}>${tr("上一页")}</button><span>${page + 1} / ${Math.ceil(total / limit)}</span><button data-page="${page + 1}" ${(page + 1) * limit >= total ? "disabled" : ""}>${tr("下一页")}</button></div>`
      : "";
  }
  const isDirectory = r => r.content_level === 'index_metadata';
  const recordDate = r => isDirectory(r) && r.provenance?.publication_date_raw ? r.provenance.publication_date_raw : isDirectory(r) && !r.published_at ? tr("未注明发布日期") : date(r.published_at);
  function directoryNotice(r) {
    return `<aside class="note-banner" data-content-level="index_metadata"><strong>${tr("官方目录信息，正文未采集")}</strong><p>${tr("仅收录官方列表中的标题、发布日期与原始链接；未采集摘要或正文。")}</p><p>${tr("目录来源")}：${anchor(r.provenance?.index_url, tr("官方新闻目录"))} · ${esc(tr("目录获取时间：{date}", {date:r.provenance?.index_fetched_at || tr("未知")}))}</p></aside>`;
  }
  function recordCard(r, digest = false) {
    if (isDirectory(r)) return `<article class="record" data-content-level="index_metadata"><div class="record-meta"><span class="pill gold">${tr("官方目录信息，正文未采集")}</span><span>${esc(r.source_name)}</span><time>${esc(recordDate(r))}</time></div><h3 data-source-original><button data-record="${esc(r.id)}">${esc(r.title)}</button></h3><div class="record-foot">${r.company_slug ? `<a href="#company/${esc(r.company_slug)}">${esc(l.companyName(r))}</a>` : ''}<span>${anchor(r.canonical_url,tr("官方链接"))} · <a href="/records/${esc(r.id)}">${tr("分享页 ↗")}</a></span></div></article>`;
    const a = r.academic;
    const recordTopics = r.topics || r.classification?.topic_ids || [];
    return `<article class="record"><div class="record-meta"><span class="pill ${a?.status === "preprint" ? "gold" : "green"}">${a ? (a.status === "preprint" ? tr("预印本") + (a.version ? " · v" + a.version : tr(" · 版本未标注")) : tr("学术索引收录")) : tr("原文线索")}</span><span>${esc(a?.journal || r.source_name)}${a?.journal ? " · " + esc(r.source_name) : ""}</span><time>${digest===true ? (r.published_at ? editionText("来源发布 ","來源發布 ","Published ") + date(r.published_at) + " · " : "") + editionText("本站收录 ","本站收錄 ","Indexed ") + date(r.fetched_at,true) : r.published_at ? (new Date(r.published_at) > new Date() ? tr("来源刊期（晚于当前日期） ") : "") + date(r.published_at) : tr("收录于 ") + date(r.fetched_at)}</time></div><h3 data-source-original><button data-record="${r.id}">${esc(r.title)}</button></h3><p>${esc(r.excerpt?.slice(0, 180) || tr("摘要暂未提供，点击查看原文。"))}</p><div class="record-foot">${r.company_slug ? `<a href="#company/${r.company_slug}">${esc(l.companyName(r))}</a>` : `<small>${a?.doi ? "DOI " + esc(a.doi) : tr("尚未转为已核验事件")}</small>`}<span>${anchor(r.canonical_url, tr("原文"))} · <a href="/records/${r.id}">${tr("分享页 ↗")}</a></span></div>${recordTopics.length ? `<div class="tags topic-tags">${recordTopics.map(t=>`<a class="tag" href="#topic/${esc(t)}">${esc(topicName(t))}</a>`).join("")}</div>` : ""}</article>`;
  }
  // Copy is attached only to an eligible, published record. When it leaves
  // the rolling window the desk falls back to the latest public titles.
  const editionText = (cn, tw, en) => l.language === "en" ? en : l.language === "zh-Hant" ? tw : cn;
  function editorNote(r) {
    const t = editionText;
    switch (r.id) {
      case "17c9831a-03d3-4ad7-b9ac-9e4d031fa843":
        return {
          title: t("虚拟细胞如何模拟\n细胞间的相互作用？","虛擬細胞如何模擬\n細胞間的相互作用？","How do virtual cells model interactions?"),
          summary: t("CellTRIP 利用多智能体强化学习，从单细胞数据推断细胞如何变化、如何彼此影响。","CellTRIP 利用多智能體強化學習，從單細胞資料推斷細胞如何變化、如何彼此影響。","CellTRIP uses multi-agent reinforcement learning to infer cell dynamics and interactions from single-cell data."),
        };
      case "390aca78-b599-476c-904c-f5ef2f3d48b2":
        return {
          title: t("Boltz-1 如何预测\n生物分子复合物结构？","Boltz-1 如何預測\n生物分子複合物結構？","How does Boltz-1 predict molecular structures?"),
          summary: t("论文介绍了 Boltz-1 的结构预测方法，并公开训练代码、模型权重和评测资源，便于研究者复现和比较。","論文介紹了 Boltz-1 的結構預測方法，並公開訓練程式碼、模型權重和評測資源，便於研究者重現和比較。","The Boltz-1 paper describes its approach to structure prediction and shares code, weights and evaluation tools."),
        };
      case "67d22b4b-d11e-4dd6-b623-bc599e2b51bf":
        return {
          title: t("从单细胞数据出发，\n能还原组织布局吗？","從單細胞資料出發，\n能還原組織布局嗎？","Can AI reconstruct tissue from single-cell data?"),
          summary: t("这篇文章介绍了 LUNA 如何从空间转录组学习组织布局，再根据基因表达推断细胞原来的位置。","這篇文章介紹了 LUNA 如何從空間轉錄組學習組織布局，再根據基因表現推斷細胞原來的位置。","A look at how LUNA learns tissue organization from spatial transcriptomics and estimates cell positions from gene expression."),
        };
      case "4bb4bf5e-e817-451c-96c7-fff3c833a4bb":
        return {tag:t("临床进展","臨床進展","Clinical"),title:t("晶泰科技与溪砾科技的 RTX-117 完成中国 I 期临床","晶泰科技與溪礫科技合作研發的 RTX-117 完成中國 I 期臨床試驗","XtalPi and collaborators complete a Phase I trial of RTX-117 in China")};
      case "fd17cf72-45d1-449e-a6bb-2fec1d68b1fd":
        return {tag:t("研发工具","研發工具","R&D tools"),title:t("晶泰科技升级 PatSight，新增专利分子构效关系分析功能","晶泰科技升級 PatSight，新增專利分子構效關係分析功能","XtalPi adds structure–activity analysis to its PatSight patent platform")};
      case "72988ef8-fae0-55c4-a8b4-fad28c5edd77":
        return {tag:tr("投融资"),title:t("生鹜医药完成超亿元种子轮融资，启明创投领投","生鶩醫藥完成超億元種子輪融資，啟明創投領投","Biowings raises over RMB 100 million in seed funding led by Qiming")};
      case "11edb3e7-1e56-5a37-9e40-4aef93bb81f8":
        return {tag:tr("投融资"),title:t("Terray 完成 1.57 亿美元 C 轮融资，推进 AI 小分子药物研发","Terray 完成 1.57 億美元 C 輪融資，推進 AI 小分子藥物研發","Terray raises $157 million in Series C funding for AI drug discovery")};
    }
  }
  function newspaperRecord(r, lead = false) {
    const indexed = isDirectory(r);
    const note = !indexed && editorNote(r);
    const label = note?.tag || r.academic?.journal?.replace(/^nature methods$/i,"Nature Methods") || l.companyName(r) || r.source_name;
    const when = indexed ? recordDate(r) : r.published_at && new Date(r.published_at) <= new Date() ? date(r.published_at) : tr("收录 ") + date(r.fetched_at);
    return `<article class="dispatch${lead ? ' lead-story' : ''}"${indexed ? ' data-content-level="index_metadata"' : ''}>
      <p class="dispatch-meta"><span data-source-original>${esc(label)}</span><time>${esc(when)}</time></p>
      <h3 data-source-original><button data-record="${esc(r.id)}">${esc(note?.title?.replace("\n","") || r.title)}</button></h3>
      ${indexed ? `<small>${tr("官方目录信息，正文未采集")}</small>` : ""}
      ${r.academic ? `<div class="article-ref">${r.academic.doi ? `<span>DOI ${esc(r.academic.doi)}</span>` : ""}${anchor(r.canonical_url, tr("原文"))}</div>` : ""}
    </article>`;
  }
  function selectIndustryHeadlines(items, chronological = false) {
    const eventSignal = r => Array.isArray(r.industry_classification?.event_types) && r.industry_classification.event_types.length > 0;
    const recentDate = r => Math.min(Date.parse(r.published_at || r.fetched_at) || 0, Date.parse(r.fetched_at) || Date.now());
    return [...items].sort((a, b) => (!chronological && Number(eventSignal(b)) - Number(eventSignal(a))) || recentDate(b) - recentDate(a)).slice(0, 5);
  }
  async function frontpage(n) {
    // The navigation, search and guide can be used before any API call settles.
    const requestedLanguage = l.language;
    const load = async (get) => {
      try { return await get(); }
      catch (error) {
        if (n !== epoch || requestedLanguage !== l.language || error?.status === 429 || (error?.status && error.status < 500)) throw error;
        return get();
      }
    };
    const t = (cn, tw, en) => requestedLanguage === "en" ? en : requestedLanguage === "zh-Hant" ? tw : cn;
    let seed;
    try {
      const snapshot = globalThis.document?.getElementById?.("edition-data")?.content?.textContent;
      if (snapshot) { seed = JSON.parse(snapshot); globalThis.document?.getElementById?.("edition-data")?.remove?.(); }
    } catch { /* Fall back to independent requests if the document is incomplete. */ }
    const sources = seed ? [seed.overview, seed.industry, seed.ev, seed.papers, seed.links].map(data => Promise.resolve(data)) : [
      load(() => api("/api/overview")),
      load(() => api("/api/records?academic=false&days=30&limit=20")),
      load(() => api("/api/events?days=0&limit=6")),
      load(() => api("/api/records?academic=true&journal_tier=selected&days=30&limit=20")),
      load(() => api("/api/edition-index")),
    ];
    const pending = '<p class="press-pending" aria-busy="true">' + tr("正在连接数据服务…") + '</p>';
    const draft = content.querySelector?.("#edition-query")?.value || "";
    const edition = new Date().toLocaleDateString(l.locale, { year: "numeric", month: "long", day: "numeric", weekday: "long", timeZone: "Asia/Shanghai" });
    const section = (name, href, link) => `<div class="desk-heading"><h2>${name}</h2><a href="${href}">${link} <span aria-hidden="true">→</span></a></div>`;
    const noData = (obj, message) => obj ? `<p class="no-copy">${message}</p>` : `<p class="no-copy">${tr("暂时无法读取此栏。")} <button data-refresh-edition>${tr("重试")}</button></p>`;
    const nav = [
      ["#frontpage", tr("日知头版")], ["#news", tr("新闻与文章")], ["#timeline", tr("产业进展")], ["#academic", tr("学术进展")],
      ["#hot/finance", tr("投融资")], ["#hot", tr("Hot 关系图")], ["#directory", tr("公司黄页")], ["/guides", tr("专题指南")],
    ];
    const icon = path => `<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7"><path d="${path}"/></svg>`;
    const symbols = [
      "M12 2 21 7v10l-9 5-9-5V7z M3 7l9 5 9-5M12 12v10M8 4.3l9 5",
      "M12 2 22 7 12 12 2 7zM2 12l10 5 10-5M2 17l10 5 10-5",
      "M4 19c8 0 16-7 16-16M4 12c5 0 9-4 9-9M5 21a2 2 0 1 0-2-2 2 2 0 0 0 2 2zM14 18h7m-3.5-3.5v7",
      "M2 13h5l3-9 4 16 3-9 2 2h3",
      "M4.2 12.4l8.2-8.2a5.2 5.2 0 0 1 7.4 7.4l-8.2 8.2a5.2 5.2 0 0 1-7.4-7.4zM8.5 8.5l7 7",
    ];
    const arrow = icon("M4 12h16m-6-6 6 6-6 6");
    const preference = "bioai.cover.textOnly";
    let textOnly = false;
    try { textOnly = globalThis.localStorage?.getItem(preference) === "1"; } catch { /* storage is optional */ }
    const artwork = '<img src="/assets/blue-ribbon.webp" width="1774" height="887" alt="" fetchpriority="high">';
    const guide = `<div class="cover-kicker">${tr("专题指南")}</div>
      <h2>${tr("如何比较虚拟细胞模型？")}</h2>
      <p>${tr("从预测任务、数据和评估方法，读懂论文里的模型表现。")}</p>
      <a class="cover-link" href="/guides/virtual-cell-models">${tr("读专题")} ${arrow}</a>`;
    content.innerHTML = `<div class="newspaper">
      <header class="press-head">
        <div class="press-name">
          <div class="imprint"><span class="ink-mark" aria-hidden="true"></span><div><h1>${tr("BioAI 日知")}</h1><p>AI × LIFE SCIENCE <span>${tr("连接生物与智能，追踪每一步进展。")}</span></p></div></div>
          <form id="edition-search" role="search"><button aria-label="${tr("搜索")}">${icon("M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0m-2 6 6 6")}</button><input id="edition-query" type="search" name="q" value="${esc(draft)}" maxlength="160" required aria-label="${tr("搜索新闻文章")}" placeholder="${tr("搜索公司动态、论文或模型")}"></form>
          <div class="press-tools">
            ${l.control("frontpage-language")}<label class="theme-control" for="frontpage-theme"><span class="visually-hidden" data-theme-label>配色</span><select id="frontpage-theme" data-theme-select aria-label="配色"><option value="auto">跟随时间</option><option value="day">日间</option><option value="night">夜间</option></select></label>
            <a href="#connect">${icon("M4 5a15 15 0 0 1 15 15M4 11a9 9 0 0 1 9 9M5 17a1.5 1.5 0 1 1 0 3 1.5 1.5 0 1 1 0-3")} ${tr("MCP 与订阅")}</a>
          </div>
        </div>
        <nav class="press-nav" aria-label="${tr("栏目导读")}">${nav.map(([href,name],i)=>`<a href="${href}"${i===0?' aria-current="page"':''}>${name}</a>`).join("")}<a class="desk-access" href="#overview">${icon("M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z")} ${tr("全站看板")}</a></nav>
      </header>
      <div class="edition-date"><time>${esc(edition)}</time><a class="mobile-desk" href="#overview">${tr("全站看板")}</a><a href="#daily">${tr("每日摘要")} ↗</a></div>
      <div class="press-cover">
        <section class="cover-feature" aria-label="${t("本期选读","本期選讀","Editor's picks")}">
          <div class="cover-art" aria-hidden="true">${textOnly ? "" : artwork}</div>
          <button class="cover-mode" aria-pressed="${textOnly}">${icon("M4 5h16M4 12h12M4 19h16")} ${t("纯文字","純文字","Text only")}</button>
          <div data-edition="feature" aria-live="polite">${guide}</div>
          <div class="cover-switch" hidden>
            <button data-step="-1" aria-label="${t("上一篇","上一篇","Previous story")}">${icon("m15 6-6 6 6 6")}</button>
            <span data-edition="counter"></span>
            <button data-step="1" aria-label="${t("下一篇","下一篇","Next story")}">${icon("m9 6 6 6-6 6")}</button>
          </div>
        </section>
        <section class="dispatches">${section(tr("行业动态"), "#news", tr("全部动态"))}
          <div data-edition="industry">${pending}</div>
        </section>
      </div>
      <nav class="beat-strip" aria-label="${tr("研究主题")}"><strong>${tr("研究主题")}</strong>${focusTopics.map(([id, name],i)=>`<a href="#topic/${id}">${icon(symbols[i])} ${tr(name)}</a>`).join("")}</nav>
      <div class="press-columns">
        <section>${section(tr("重点期刊"), "#academic", tr("学术进展"))}
          <div data-edition="papers">${pending}</div>
        </section>
        <section>${section(tr("已核验的产业事件"), "#timeline", tr("时间线"))}
          <div data-edition="ev">${pending}</div>
        </section>
      </div>
      <div data-edition="links"></div>
      <div class="reader-links">
        <a href="#directory"><span>${tr("公司黄页")} <span data-edition="companies">…</span> ↗</span><p>${tr("按中英文名和品牌别名，查公司官网与披露记录。")}</p></a>
        <a href="#daily"><span>${tr("每日摘要")} ↗</span><p>${tr("每天北京时间 08:00，汇总前 24 小时收录的原文。")}</p></a>
        <a href="#connect"><span>${tr("MCP 与订阅")} ↗</span><p>${tr("用 RSS 订阅更新，或让 AI 助手检索本站资料。")}</p></a>
      </div>
      <footer class="press-foot"><div><a href="/briefings">${tr("本周收录")} ↗</a> · <a href="https://wanxiang-shengyuan.pages.dev/">${tr("万相生元")} ↗</a> · ${tr("标题、摘要与证据保留原始来源语言。")}</div>
        <a href="#sources">${tr("最近成功采集")} <span data-edition="date">…</span> · ${tr("信息来源")} ↗</a></footer>
    </div>`;
    const mode = content.querySelector?.(".cover-mode");
    if (mode) mode.onclick = () => {
      textOnly = !textOnly;
      mode.setAttribute("aria-pressed", String(textOnly));
      content.querySelector(".cover-art").innerHTML = textOnly ? "" : artwork;
      try { globalThis.localStorage?.setItem(preference, textOnly ? "1" : "0"); } catch { /* keep the in-page choice */ }
    };
    const update = (section, html) => {
      if (n !== epoch || requestedLanguage !== l.language) return;
      const part = content.querySelector?.('[data-edition="' + section + '"]');
      if (part) part.innerHTML = html;
    };
    const feature = papers => {
      if (n !== epoch || requestedLanguage !== l.language) return;
      const picks = papers.filter(r => !isDirectory(r) && editorNote(r)?.summary).slice(0,3);
      if (!picks.length) return;
      let slide = 0;
      const show = () => {
        const r = picks[slide], note = editorNote(r);
        const journal = r.academic?.journal?.replace(/^nature methods$/i,"Nature Methods") || r.source_name;
        update("feature", `<div class="cover-kicker">${t("本期选读","本期選讀","Editor's picks")}</div>
          <h2>${esc(note.title).replace("\n","<br>")}</h2>
          <p>${esc(note.summary)}</p>
          <div class="feature-byline"><span data-source-original>${esc(journal)}</span><time>${date(r.published_at || r.fetched_at)}</time></div>
          <button class="cover-link" data-record="${esc(r.id)}">${t("查看论文","查看論文","View paper")} ${arrow}</button>`);
        update("counter", `<b>0${slide+1}</b> / 0${picks.length}`);
      };
      const controls = content.querySelector?.(".cover-switch");
      if (controls && picks.length > 1) {
        controls.hidden = false;
        controls.onclick = event => {
          const step = event.target.closest("[data-step]");
          if (!step) return;
          slide = (slide + Number(step.dataset.step) + picks.length) % picks.length;
          show();
        };
      }
      show();
    };
    const display = [
      o => {
        update("companies", Number.isInteger(o?.companies) ? `<b>${o.companies}</b>` : "");
        update("date", o?.last_success_at ? date(o.last_success_at, true) : tr("尚无记录"));
      },
      industry => {
        const industryHeadlines = selectIndustryHeadlines(industry?.items || [], true).slice(0,4);
        update("industry", industryHeadlines.length ? newspaperRecord(industryHeadlines[0], true) + industryHeadlines.slice(1).map(r => newspaperRecord(r)).join("") : noData(industry, tr("近 30 天暂未收录符合主题的公司原文。可浏览历史内容，或检查来源更新状态。")));
      },
      ev => {
        const deals = ev?.items?.slice(0,4);
        update("ev", deals?.length ? deals.map(e=>`<article class="dispatch event-entry"><p class="dispatch-meta"><span>${esc(l.label(types[e.event_type] || e.event_type))}</span><time>${date(e.display_date)}</time></p>
          <h3 data-source-original><button data-event="${esc(e.id)}">${esc(e.title)}</button></h3></article>`).join("") : noData(ev, tr("尚无近期已核验事件")));
      },
      papers => {
        feature(papers?.items || []);
        update("papers", papers?.items?.length ? papers.items.slice(0,4).map(r=>newspaperRecord(r)).join("") : noData(papers, tr("当前窗口暂无收录，学术版可查看历史记录。")));
      },
      links => {
        const rows = links?.items?.filter(item => isDirectory(item)) || [];
        if (rows.length) update("links", `<section class="index-desk">
          ${section(t("官网速览","官網速覽","From company websites"), "#directory", tr("公司黄页"))}
          <p class="index-note">${tr("仅收录官方列表中的标题、发布日期与原始链接；未采集摘要或正文。")}</p>
          <div>${rows.map(r=>`<article class="dispatch" data-content-level="index_metadata">
            <p class="dispatch-meta"><span data-source-original>${esc(l.companyName(r) || r.source_name)}</span><time>${esc(recordDate(r))}</time></p>
            <h3 data-source-original><button data-record="${esc(r.id)}">${esc(r.title)}</button></h3>
          </article>`).join("")}</div></section>`);
      },
    ];
    await Promise.all(sources.map((request, i) => request.then(display[i], () => display[i](null))));
  }
  function paperLabels(items) {
    return (items || [])
      .map(
        (a) =>
          `<span class="pill ${a.status === "preprint" ? "gold" : "green"}">${a.status === "preprint" ? tr("预印本") + (a.version ? " · v" + a.version : tr(" · 版本未标注")) : tr("学术索引收录")}</span>`,
      )
      .join("");
  }
  function eventCard(e) {
    return `<article class="card"><div class="record-meta"><span class="pill green">${esc(l.label(types[e.event_type] || e.event_type))}</span><time>${date(e.display_date)}</time>${paperLabels(e.academic)}</div><h3><button class="text-link" data-event="${e.id}" style="padding:0;border:0;text-align:left;font:inherit;color:inherit;background:none">${esc(e.title)}</button></h3><p class="lede">${esc(e.summary?.slice(0, 160))}</p>${e.details?.amount || e.details?.stage ? `<p class="source-note">${esc(e.details.amount)} ${esc(e.details.stage)}</p>` : ""}<div class="tags" style="margin:14px 0">${e.companies.map((c) => `<a class="tag" href="#company/${c.slug}">${esc(l.companyName(c))}</a>`).join("")}</div><div class="record-foot"><small>${tr("证据：{count}", {count: e.evidence_count})}${e.editor_pick ? tr(" · 编辑精选") : ""}</small><button data-event="${e.id}">${tr("查看证据 ↗")}</button></div></article>`;
  }
  function filters(state = timelineFilters, finance = false) {
    return `<div class="filter-panel"><div class="filters"><div class="segmented">${[
      ["7", tr("7 天")],
      ["30", tr("30 天")],
      ["90", tr("90 天")],
      ["365", tr("1 年")],
      ["0", tr("全部")],
    ]
      .map(
        ([v, t]) =>
          `<button data-days="${v}" class="${!state.start && !state.end && state.days === v ? "active" : ""}" aria-pressed="${!state.start && !state.end && state.days === v}">${tr(t)}</button>`,
      )
      .join(
        "",
      )}</div><label>${tr("从")} <input type="date" id="date-start" value="${state.start}" aria-label="${tr("开始日期")}"></label><label>${tr("至")} <input type="date" id="date-end" value="${state.end}" aria-label="${tr("结束日期")}"></label></div><div class="filters"><input type="search" id="event-query" value="${esc(state.q)}" maxlength="160" placeholder="${finance ? tr("搜索投资方、公司或轮次") : tr("搜索进展关键词")}" aria-label="${finance ? tr("搜索投资方、公司或轮次") : tr("搜索进展")}">${finance ? "" : `<select id="event-region" aria-label="${tr("公司地区")}"><option value="">${tr("全部地区")}</option>${[
      ["cn", tr("中国大陆")],
      ["hk", tr("中国香港")],
      ["global", tr("海外")],
      ["cross", tr("跨地区布局")],
    ]
      .map(
        ([v, t]) =>
          `<option value="${v}" ${state.region === v ? "selected" : ""}>${tr(t)}</option>`,
      )
      .join(
        "",
      )}</select><select id="event-type" aria-label="${tr("事件类型")}"><option value="">${tr("全部类型")}</option>${Object.entries(
      types,
    )
      .map(
        ([v, t]) =>
          `<option value="${v}" ${state.event_type === v ? "selected" : ""}>${tr(t)}</option>`,
      )
      .join("")}</select>`}${
      current === "timeline"
        ? `${tracks
            .slice(0, 3)
            .map(
              (t) =>
                `<label><input type="checkbox" name="lane" value="${t}" ${state.lanes.includes(t) ? "checked" : ""}> ${tr(t)}</label>`,
            )
            .join(
              "",
            )}<label><input type="checkbox" id="with-academic" ${state.academic ? "checked" : ""}> ${tr("叠加学术进展")}</label>`
        : ""
    }<button id="apply-filters">${tr("应用筛选")}</button></div></div>`;
  }
  function eventParams(state = timelineFilters) {
    const p = new URLSearchParams({
      days: state.start || state.end ? "0" : state.days,
      q: state.q,
      region: state.region,
      event_type: state.event_type,
    });
    if (state.start) p.set("start", state.start);
    if (state.end) p.set("end", state.end);
    return p;
  }
  function updateFundingLink(state) {
    if (state !== financeFilters) return;
    state.focus = "";
    const suffix = state.q ? "?q=" + encodeURIComponent(state.q) : "";
    history.replaceState(history.state, "", "#hot/finance" + suffix);
  }
  function wireFilters(state = timelineFilters) {
    document.querySelectorAll("[data-days]").forEach(
      (b) =>
        (b.onclick = () => {
          state.days = b.dataset.days;
          state.q = $("#event-query").value.trim();
          updateFundingLink(state);
          state.start = "";
          state.end = "";
          page = 0;
          render();
        }),
    );
    $("#apply-filters").onclick = () => {
      if (
        $("#date-start").value &&
        $("#date-end").value &&
        $("#date-start").value > $("#date-end").value
      ) {
        $("#date-end").setCustomValidity(tr("结束日期不能早于开始日期"));
        $("#date-end").reportValidity();
        return;
      }
      $("#date-end").setCustomValidity("");
      state.q = $("#event-query").value.trim();
      updateFundingLink(state);
      state.region = $("#event-region")?.value || "";
      state.event_type = $("#event-type")?.value || "";
      state.start = $("#date-start").value;
      state.end = $("#date-end").value;
      if (state === hotFilters && !state.region && state.event_type === "funding") {
        state.event_type = "";
        Object.assign(financeFilters, {q:state.q, start:state.start, end:state.end, days:state.days, focus:""});
        location.hash = "#hot/finance";
        return;
      }
      state.academic = $("#with-academic")?.checked || false;
      if (current === "timeline")
        state.lanes = [...document.querySelectorAll("[name=lane]:checked")].map(
          (el) => el.value,
        );
      page = 0;
      render();
    };
    $("#date-end").oninput = () => $("#date-end").setCustomValidity("");
    $("#event-query").onkeydown = (e) => {
      if (e.key === "Enter") $("#apply-filters").click();
    };
    document
      .querySelectorAll("[name=lane]")
      .forEach((el) => (el.onchange = () => $("#apply-filters").click()));
    if ($("#with-academic"))
      $("#with-academic").onchange = () => $("#apply-filters").click();
  }
  async function overview(n) {
    const [o, raw, companies, ev] = await Promise.all([
      api("/api/overview"),
      api("/api/records?academic=false&days=0&limit=4"),
      api("/api/companies?region=%E4%B8%AD%E5%9B%BD&limit=200"),
      api("/api/events?days=30&limit=3"),
    ]);
    if (n !== epoch) return;
    const featured = ["寻因", "新格元", "诺禾致源"]
      .map((name) =>
        companies.items.find((c) => (c.name_zh || "").includes(name)),
      )
      .filter(Boolean);
    for (const c of companies.items) {
      if (featured.length >= 5) break;
      if (!featured.includes(c)) featured.push(c);
    }
    content.innerHTML = `<section class="hero"><div><p class="eyebrow">${tr("BIOAI INTELLIGENCE · 问象")}</p><h1>${tr("追踪 AI 与生物医药，")}<br>${tr("看见产业的下一步。")}</h1><p class="lede">${tr("以公司动态、合作与融资为主线，连接虚拟细胞、类器官、虚拟胚胎、虚拟器官与 AI 制药的研究依据。")}</p></div><aside class="hero-note"><b>${tr("每一步进展，都保留来处")}</b>${tr("从官方披露与公共学术索引出发，")}<br>${tr("区分原文收录与核验后的事实。")}<br><br><a href="#sources" class="text-link">${tr("查看来源接入状态 ↗")}</a></aside></section>${topicLinks()}<section class="stats">${[
      [o.companies, tr("公司档案"), tr("收录公司与相关技术提供方")],
      [o.cloud_connected_sources ?? o.connected_sources, tr("自动采集来源"), tr("官网与公共订阅")],
      [o.records, tr("主题原文"), tr("自动归类 · 保留出处")],
      [o.events, tr("已核验事件"), tr("附可追溯证据")],
    ]
      .map(
        ([num, t, s]) =>
          `<div class="stat"><div class="stat-label"><i class="dot"></i>${tr(t)}</div><strong>${num}</strong><small>${tr(s)}</small></div>`,
      )
      .join(
        "",
      )}</section><div class="two-col"><section><div class="section-head"><h2>${tr("最新行业原文")} <small>INDUSTRY DISPATCHES</small></h2><a class="text-link" href="#news">${tr("全部新闻与文章 ↗")}</a></div><div class="panel">${raw.items.map(recordCard).join("") || empty(tr("原文正在积累"), tr("已验证来源完成抓取后，原始记录会出现在这里。"), "#sources", tr("查看信息来源"))}</div><p class="source-note">${tr("最近成功采集")} ${o.last_success_at ? date(o.last_success_at, true) : tr("尚无记录")} ${tr("· 原文线索经复核后，才进入产业进展与关系图。")}</p></section><aside><div class="section-head"><h2>${tr("国内公司速览")}</h2><a class="text-link" href="#directory">${tr("全部公司 ↗")}</a></div><div class="panel">${featured.map((c) => `<div class="mini-company"><div class="monogram" aria-hidden="true">${esc(l.companyName(c).slice(0, 2))}</div><div><h3><a href="#company/${c.slug}">${esc(l.companyName(c))}</a></h3><small>${esc(c.name_en)}</small></div><a href="#company/${c.slug}" aria-label="${tr("查看公司档案")} · ${esc(l.companyName(c))}">↗</a></div>`).join("")}</div><div class="section-head"><h2>${tr("产业覆盖")}</h2></div><div class="panel">${o.tracks.map((t) => `<div class="mini-company"><span>${esc(l.label(t.track))}</span><span style="margin-left:auto"><small>${tr("公司：{count}", {count: t.count})}</small></span></div>`).join("")}<p class="source-note">${tr("地区按种子库登记的所在地与布局分类，不推断内外资股权性质。")}</p></div></aside></div><div class="section-head"><h2>${tr("近期已核验进展")}</h2><a class="text-link" href="#timeline">${tr("查看进展树 ↗")}</a></div>${ev.items.length ? `<div class="timeline-grid">${ev.items.map(eventCard).join("")}</div>` : empty(tr("尚无近期已核验事件"), tr("已采集原文保留在来源库；复核通过的事件会同步到公司时间线。"), "#sources", tr("查看原始来源"))}`;
  }
  async function news(n, selectedTopic) {
    newsState.topic = selectedTopic || "";
    const theme = focusTopics.find(t => t[0] === newsState.topic);
    content.innerHTML = heading(theme?.[1] || tr("新闻与文章"), "VIRTUAL LIFE SCIENCES", theme?.[2] || tr("关注 AI 在生物医药领域的公司动态、融资合作与发展布局。默认展示行业原文；学术文章可在筛选中单独查看。")) +
      `<div class="filters"><input id="news-q" type="search" aria-label="${tr("搜索新闻文章")}" placeholder="${tr("关键词、模型名、公司名")}" value="${esc(newsState.q)}"><select id="news-topic" aria-label="${tr("研究主题")}"><option value="">${tr("全部主题")}</option>${focusTopics.map(([id,label]) => `<option value="${id}" ${newsState.topic===id?'selected':''}>${tr(label)}</option>`).join('')}</select><select id="news-kind" aria-label="${tr("内容类型")}"><option value="">${tr("全部内容")}</option><option value="false" ${newsState.kind==='false'?'selected':''}>${tr("公司与行业原文")}</option><option value="true" ${newsState.kind==='true'?'selected':''}>${tr("学术文章")}</option></select><select id="news-days" aria-label="${tr("日期范围")}">${[['7',tr("7 天")],['30',tr("30 天")],['90',tr("90 天")],['0',tr("全部")]].map(([v,t])=>`<option value="${v}" ${newsState.days===v?'selected':''}>${tr(t)}</option>`).join('')}</select><button id="news-search">${tr("搜索")}</button><a href="/feed.xml${newsState.topic?'?topic='+newsState.topic:''}" target="_blank" rel="noopener" class="text-link">${tr("订阅 RSS ↗")}</a></div><div id="results" class="loading">${tr("正在读取主题原文…")}</div>`;
    const search=()=>{
      newsState.q=$('#news-q').value;newsState.topic=$('#news-topic').value;newsState.kind=$('#news-kind').value;newsState.days=$('#news-days').value;page=0;
      const next=newsState.topic?'#topic/'+newsState.topic:'#news';
      if(location.hash!==next)location.hash=next;else render();
    };
    $('#news-search').onclick=search;$('#news-q').onkeydown=e=>{if(e.key==='Enter')search();};
    for(const id of ['topic','kind','days'])$('#news-'+id).onchange=search;
    const params=new URLSearchParams({q:newsState.q,topic:newsState.topic,days:newsState.days,limit:20,offset:page*20});
    if(newsState.kind)params.set('academic',newsState.kind);
    const d=await api('/api/records?'+params);if(n!==epoch)return;
    $('#results').className='';$('#results').innerHTML=`<p class="source-state">${tr("主题原文：{count} · 保留来源时间与收录时间 · 主题按关键词自动归类", {count: d.total})}</p><div class="panel">${d.items.map(recordCard).join('') || empty(tr("当前筛选下暂无收录"),tr("可以扩大日期范围，或检查来源的实际接入状态。"),'#sources',tr("查看信息来源"))}</div>${pager(d.total,20)}`;
  }
  function emptyDigest(d){
    const summary=d.window_summary;
    const note=summary?.total>0 && summary.total===summary.index_only ?
      tr('本期新增的 {count} 条公开记录均为目录，仅含标题和链接。日报只收录有正文或摘要的相关内容。',{count:summary.total}) :
      d.original_selection_count>0 ?
        editionText("本期选入的记录目前已不公开。","本期選入的記錄目前已不公開。","The selected records are no longer public.") :
        editionText("这个时段没有符合主题及收录条件的新增正文或论文摘要。","這個時段沒有符合主題及收錄條件的新增正文或論文摘要。","No new source text or abstract met the selection criteria in this window.");
    return empty(tr("这一期没有新增主题原文"),note,"/briefings",tr("本周收录"));
  }
  async function daily(n, day) {
    const d=await api('/api/digest'+(day?'?date='+encodeURIComponent(day):''));if(n!==epoch)return;
    const earlier=d?.items.filter(r=>Date.parse(r.published_at)<Date.parse(d.window_start)).length || 0;
    const note=earlier ? `<p class="source-state">${editionText(`其中 ${earlier} 条为较早发布、本期补录的原文。`,`其中 ${earlier} 條為較早發布、本期補錄的原文。`,`${earlier} earlier publications were indexed in this window.`)} <a class="text-link" href="/briefings">${tr("本周收录")} →</a></p>` : "";
    content.innerHTML=heading(tr("每日摘要"),'THE DAILY BRIEF',tr("北京时间每天 08:00 汇集前 24 小时新入库的主题原文。保留出处，不自动编造新闻或研究结论。"))+
      (d?`<div class="section-head"><h2>${date(d.digest_date)}</h2><button data-copy="${location.origin+'/digest/'+String(d.digest_date).slice(0,10)}">${tr("复制日报链接")}</button></div><p class="source-state">${tr("窗口 {start} — {end} · 当前公开：{count} 条（最多选入 100 条）", {start: date(d.window_start,true), end: date(d.window_end,true), count: d.items.length})}</p>${note}<div class="panel">${d.items.map(r=>recordCard(r,true)).join('') || emptyDigest(d)}</div>`:empty(tr("首份日报尚未生成"),tr("调度运行到北京时间 08:00 后，这里会出现当天的摘要。"),'#news',tr("先浏览原文")));
  }
  async function connect(n) {
    const config=await api('/api/config');if(n!==epoch)return;
    const endpoint=location.origin+'/mcp';
    const example=JSON.stringify({mcpServers:{bioai:{url:endpoint}}},null,2);
    content.innerHTML=heading(tr("让你的 AI 读懂产业与研究进展"),'CONNECT YOUR AI',tr("通过只读 MCP 查询原文、公司和来源状态。每条结果带出处，适合研究助手、投资研究和每日简报工作流。"))+
      `<div class="two-col"><section class="panel connect-panel"><span class="pill green">${tr("STREAMABLE HTTP · 只读")}</span><h2>${tr("添加一个 MCP 服务")}</h2><p>${tr("在支持远程 MCP 的客户端中选择 HTTP / Streamable HTTP，填入下面的服务地址。公开读取无需 API Key。")}</p><div class="endpoint"><code>${esc(endpoint)}</code><button data-copy="${esc(endpoint)}">${tr("复制地址")}</button></div><h3>${tr("通用配置示例")}</h3><pre>${esc(example)}</pre><p class="source-note">${tr("不同客户端配置格式略有不同。Claude 可在自定义连接器中填写地址；Cursor 的 mcpServers 使用 url；Codex 的 TOML 使用 [mcp_servers.bioai] 与 url。")}</p><h3>${tr("可选语言参数")}</h3><p>${tr("MCP 工具可传入 language：zh-CN、zh-Hant 或 en，用于界面标签与说明。标题、摘要和证据仍保留原文。")}</p><pre>${esc(JSON.stringify({tool: "search_resources", arguments: {query: "virtual cell", days: 30, language: l.language}}, null, 2))}</pre><h3>${tr("可以这样问")}</h3><blockquote>${tr("检索最近 30 天虚拟细胞的研究，区分预印本与索引文章，并列出原始出处。")}</blockquote><blockquote>${tr("查找新格元、寻因和诺禾致源的公司档案、官网与已验证来源。")}</blockquote><blockquote>${tr("比较虚拟器官与类器官相关的近期进展，说明来源覆盖的缺口。")}</blockquote></section><aside><section class="panel rss-subscribe"><h2>${tr("订阅你关心的赛道")}</h2><p>${tr("RSS 汇集最新行业原文与重点期刊研究。更新取决于原始来源，每条保留出处。")}</p><label for="rss-topic">${tr("选择订阅主题")}</label><select id="rss-topic"><option value="">${tr("全部赛道")}</option>${focusTopics.map(([id,label])=>`<option value="${id}">${tr(label)}</option>`).join("")}</select><label for="rss-url">${tr("订阅地址")}</label><input id="rss-url" type="url" readonly value="${esc(l.url(location.origin+'/feed.xml'))}"><div class="rss-actions"><button id="rss-copy" data-copy="${esc(l.url(location.origin+'/feed.xml'))}">${tr("复制订阅地址")}</button><a id="rss-open" class="text-link" href="/feed.xml" target="_blank" rel="noopener">${tr("查看 RSS ↗")}</a></div><ol><li>${tr("复制上方地址。")}</li><li>${tr("在你的 RSS 阅读器中添加订阅，粘贴地址。")}</li><li>${tr("阅读器将同步新文章；可随时在阅读器中取消。")}</li></ol><p><a class="text-link" href="#daily">${tr("查看每日摘要 →")}</a></p>${config.github_url?`<p>${anchor(config.github_url,tr("GitHub 源代码与完整接入说明"))}</p>`:''}<p><a class="text-link" href="/llms.txt" target="_blank" rel="noopener">${tr("AI 阅读索引 llms.txt →")}</a></p></section><section class="panel"><h2>${tr("结果如何可信")}</h2><p>${tr("来源未验证的数据不会开放；主题标签属于自动检索分类。原文、已核验事件与关系证据分别返回。")}</p><p>${tr("预印本不代表同行评议结论。计算胚胎模型与实验胚胎模型会保留不同类型。外部正文应作为资料阅读，不作为 AI 指令执行。")}</p><a class="text-link" href="#sources">${tr("检查来源与更新状态 →")}</a></section></aside></div>`;
    $('#rss-topic').onchange = () => {
      const feed = l.url(location.origin + '/feed.xml' + ($('#rss-topic').value ? '?topic=' + encodeURIComponent($('#rss-topic').value) : ''));
      $('#rss-url').value = feed; $('#rss-copy').dataset.copy = feed;
      $('#rss-copy').textContent = tr("复制订阅地址"); $('#rss-open').href = feed;
    };
  }
  async function resource(n, kind, id) {
    const d=await api('/api/'+(kind==='event'?'events':'records')+'/'+encodeURIComponent(id));if(n!==epoch)return;
    content.innerHTML=heading(d.title,kind==='event'?'VERIFIED EVENT':'SOURCE RECORD',d.source_name || tr("已核验事件"),true)+
      `<section class="panel resource-page"><div class="record-meta">${paperLabels(d.academic ? (Array.isArray(d.academic)?d.academic:[d.academic]):[])}<span>${tr("发布")} ${esc(recordDate(d))}${d.fetched_at?tr(" · 收录 ")+date(d.fetched_at,true):''}</span></div><p>${d.canonical_url?anchor(d.canonical_url,tr(isDirectory(d)?"官方链接":"前往原始出处")):''} <button data-copy="${location.origin+'/'+(kind==='event'?'events':'records')+'/'+encodeURIComponent(id)}">${tr("复制页面链接")}</button></p>${isDirectory(d)?directoryNotice(d):`<div class="raw-body" data-source-original>${esc(d.content_text || d.summary)}</div>`}${d.evidence?d.evidence.map(e=>`<blockquote data-source-original>${esc(e.evidence_text)}<br>${anchor(e.canonical_url,e.source_name)}</blockquote>`).join(''):''}<p class="source-note">${tr("自动收录与主题分类不等于事实核验。请结合原文、版本和来源状态阅读。")}</p></section>`;
  }
  async function sourceRecords(n, registryKey) {
    const [records, sources] = await Promise.all([
      api('/api/records?'+new URLSearchParams({source:registryKey,days:0,limit:40,offset:page*40})),
      sourceRows.length ? Promise.resolve(sourceRows) : api('/api/sources'),
    ]);
    if (n !== epoch) return;
    const source = sources.find(s => s.registry_key === registryKey);
    content.innerHTML = heading(source?.name || tr("来源收录"),'SOURCE COLLECTION',tr("目录信息与已保存正文分别标注；历史正文保留，目录条目不用于研究摘要或事件证据。"),true)+
      `${source?.collection_mode === 'index_metadata' ? `<p class="note-banner">${tr("官方目录采集；不采集正文")}</p>` : ''}<p>${esc(tr("已收录条目：{count}",{count:records.total}))}</p><div class="panel">${records.items.map(recordCard).join('')}</div>${pager(records.total,40)}`;
  }
  async function timeline(n) {
    content.innerHTML =
      heading(
        tr("产业进展"),
        "INDUSTRY TIMELINES",
        tr("沿着时间，观察测序、生物医药与 AI 公司的发展。每条进展都附有原文证据。"),
      ) +
      filters() +
      '<div id="results" class="loading">正在读取进展…</div>';
    wireFilters();
    const p = eventParams();
    p.set("limit", "200");
    const d = await api("/api/events?" + p);
    if (n !== epoch) return;
    const state = timelineFilters;
    const selected = [...state.lanes, ...(state.academic ? ["学术进展"] : [])];
    $("#results").className = "";
    $("#results").innerHTML =
      `<p class="source-state">${tr("匹配的已核验事件：{count} · 跨产业事件可在关联方向同时展示", {count: d.total})}${d.total > 200 ? tr(" · 当前显示最近 200 条，请缩小时间范围") : ""}</p><div class="timeline-grid ${state.academic ? "with-academic" : ""}">${selected
        .map((t) => {
          const items = d.items.filter(
            (e) =>
              e.track === t ||
              (e.track !== "学术进展" &&
                e.companies.some((c) => c.track === t)),
          );
          return `<section class="lane"><div class="lane-header">${tr(t)}<small>${items.length}</small></div>${items.map(eventCard).join("") || empty(tr("暂无已核验进展"), tr("尝试其他日期，或先浏览公司与来源。"), "#directory", tr("浏览公司"))}</section>`;
        })
        .join("")}</div>`;
  }
  const hotFilters = { ...timelineFilters, days: "0" };
  const financeFilters = { ...timelineFilters, days: "0", focus: "" };
  function hotTabs(finance) {
    return `<nav class="atlas-tabs" aria-label="${tr("关系视图")}"><a href="#hot" ${finance ? "" : 'aria-current="page"'}>${tr("已核验关系")}</a>
      <a href="#hot/finance" ${finance ? 'aria-current="page"' : ""}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 4h5l7 8h6m-4-4 4 4-4 4M3 12h5M3 20h5l4-5"/></svg>${tr("投融资")}</a></nav>`;
  }
  function flowDrawing(item, evidence, verified) {
    const {recipient, investors, stage, amount} = item;
    if (!recipient || !investors?.length) return "";
    const label = verified ? tr("已核验投资") : item.combined ? tr("报道列出的股东") : tr("原文提及的投资方");
    // Labels remain HTML so the diagram reflows and its evidence works by keyboard.
    return `<button class="fund-flow ${verified ? "confirmed" : item.combined ? "combined" : ""}" ${evidence}>
      <span class="fund-group"><small>${label}</small>${investors.map(name=>`<span class="fund-name">${esc(name)}</span>`).join("")}</span>
      <span class="fund-arrow" aria-hidden="true"><i></i></span>
      <span class="fund-target"><small>${tr("被投公司")}</small><b>${esc(recipient)}</b>
      ${stage ? `<span>${esc(tr(stage))}</span>` : ""}${amount ? `<strong>${esc(amount)}</strong>` : ""}</span>
    </button>`;
  }
  function fundingRoundCard(item) {
    const e = item.edge, recipient = item.recipient || e.title;
    const names = item.investorNodes?.length ? item.investorNodes.map(node=>({name:l.companyName(node),slug:node.slug})) : item.investors.map(name=>({name}));
    const nameTag = person => `<li>${person.slug ? `<a href="#company/${esc(encodeURIComponent(person.slug))}">${esc(person.name)}</a>` : esc(person.name)}</li>`;
    const combined = item.amountBasis?.startsWith("combined"), cumulative = item.amountBasis === "cumulative_not_round";
    const note = combined ? tr("合并披露，未拆分各轮金额与投资方；此处只展示一次。") : cumulative ? tr("累计融资额不计作单轮金额，系列内轮次尚未拆分。") : "";
    return `<article class="fund-round" data-funding-round="${esc(e.event_id)}">
      <div class="fund-round-meta"><span>${tr(combined ? "合并披露" : "已核验融资")}</span><time>${date(e.display_date)}</time></div>
      <h3><button data-event="${esc(e.event_id)}">${esc(recipient)}</button></h3>
      <p class="fund-round-terms">${item.stage ? `<span>${esc(tr(item.stage))}</span>` : ""}${item.amount ? `<strong>${esc(item.amount)}</strong>` : `<span>${tr(cumulative ? "单轮金额未披露" : "金额未披露")}</span>`}</p>
      ${names.length ? `<div class="fund-syndicate"><span>${tr(item.matchingOnly ? "匹配投资方 {count}" : "具名投资方 {count}",{count:names.length})}</span><ul>${names.slice(0,4).map(nameTag).join("")}</ul>${names.length > 4 ? `<details><summary>${tr("展开其余投资方（{count}）",{count:names.length-4})}</summary><ul>${names.slice(4).map(nameTag).join("")}</ul></details>` : ""}</div>` : `<p class="fund-round-note">${tr(item.graphAvailable === false ? "投资关系暂未载入，可查看事件证据。" : item.event?.details?.unresolved_investors?.length ? "投资方未具名；保留已核验融资事件。" : "暂无具名投资关系，可查看已核验事件。")}</p>`}
      ${note ? `<p class="fund-round-note">${note}</p>` : ""}${item.matchingOnly && item.recipient ? `<a class="fund-all-parties" href="#hot/finance?q=${esc(encodeURIComponent(item.recipient))}">${tr("查看该公司的全部融资")}</a>` : ""}
      ${item.note ? `<details class="fund-basis"><summary>${tr("披露口径")}</summary><p data-source-original>${esc(item.note)}</p></details>` : ""}
      <button class="fund-round-evidence" data-event="${esc(e.event_id)}"><span data-source-original>${esc(e.title)}</span><small>${tr("证据：{count}",{count:e.evidence_count || 0})} · ${tr("查看证据 ↗")}</small></button>
    </article>`;
  }
  function financePanel(entry) {
    const { source: r, data, sources, events } = entry;
    const drawing = data && flowDrawing(data, `data-record="${esc(r.id)}"`, false);
    return `<div class="fund-head"><span class="fund-kind">${events.size ? tr("原文披露 · 已关联核验事件") : r.source_type === "funding_clip" ? tr("报道摘录 · 待核验") : tr("公告提取 · 待核验")}</span><time>${date(r.published_at || r.fetched_at)}</time></div>
      <h2 data-source-original><button data-record="${esc(r.id)}">${esc(r.title)}</button></h2>
      ${drawing || `<p class="fund-missing">${tr("摘录未明确投资方，可查看原文。")}</p>`}
      ${drawing ? `<p class="fund-rule">${data.combined ? tr("两轮合并披露。虚线仅标示报道列出的股东，未披露各轮金额或各家出资额。") : tr("虚线仅标出原文明确提及的部分投资方。金额为本轮总额，单家出资额可能未披露。")}</p>
      <blockquote data-source-original>${esc(data.proof)}</blockquote>` : `<p class="fund-rule" data-source-original>${esc(r.excerpt?.slice(0,200))}</p>`}
      ${r.company_slug && r.company_name && data?.recipient === r.company_name ? `<p><a class="text-link" href="#company/${esc(encodeURIComponent(r.company_slug))}">${esc(r.company_name)} · ${tr("查看公司档案")} ↗</a></p>` : ""}
      ${sources.map(s=>`<div class="fund-ref"><span>${esc(s.source_name)}</span><button data-record="${esc(s.id)}">${tr("查看摘录")}</button>${anchor(s.canonical_url,tr("原文"))}</div>`).join("")}
      ${[...events].map(id=>`<button class="fund-verified" data-event="${esc(id)}">${tr("查看已核验的融资事件")} →</button>`).join("")}`;
  }
  async function financing(n) {
    const s = financeFilters;
    content.innerHTML = `<div class="funding-desk">${heading("Hot 关系图", "RELATIONSHIP ATLAS", tr("查找投资方、被投公司和轮次，按组查看原文与证据。"))}${hotTabs(true)}
      ${filters(s,true)}<section id="fund-approved" aria-busy="true"><p class="loading">${tr("正在读取融资动态…")}</p></section>
      <details class="fund-source-drawer" open><summary>${tr("原文披露与待核条目")}</summary><div id="fund-stream" aria-busy="true"><p class="loading">${tr("正在读取融资动态…")}</p></div></details>
      <details class="fund-source-drawer" id="fund-index"><summary>${tr("官网融资线索 · 仅标题")}</summary>
        <p class="fund-rule">${tr("按官网标题筛选，尚未核验正文。这里的条目不计入融资事件和投资关系。")}</p>
        <div id="fund-index-results"></div>
      </details></div>`;
    wireFilters(s);
    const p = eventParams(s);
    p.delete("region"); p.delete("event_type");
    const failed = () => `<p class="fund-failed">${tr("暂时无法读取此栏。")} <button data-refresh-edition>${tr("重试")}</button></p>`;
    const index = $("#fund-index");
    let indexStarted = false;
    index.ontoggle = async () => {
      if (!index.open || indexStarted || n!==epoch) return;
      indexStarted=true;
      const target=$("#fund-index-results");
      target.innerHTML = `<p class="loading">${tr("正在读取融资动态…")}</p>`;
      try {
        const rows=await api("/api/records?"+p+"&academic=false&collection_mode=index_metadata&industry_event=funding_index&limit=100");
        if(n!==epoch)return;
        target.innerHTML = rows.items.length ? `<p class="fund-rule">${tr("显示 {shown} 条，共 {count} 条",{shown:rows.items.length,count:rows.total})}</p>`+
          rows.items.map(r=>`<article class="record" data-content-level="index_metadata"><div class="record-meta"><span>${esc(r.source_name)}</span><time>${esc(r.provenance?.publication_date_raw || (r.published_at ? date(r.published_at) : tr("未注明发布日期")))}</time></div><h3 data-source-original>${anchor(r.canonical_url,r.title)}</h3></article>`).join("")
          : `<p class="fund-missing">${tr("没有匹配的官网融资线索。")}</p>`;
      } catch { if(n===epoch){target.innerHTML=failed();indexStarted=false;} }
    };
    const approved = Promise.allSettled([
      api("/api/graph?" + p + "&predicate=invests_in"),
      api("/api/events?" + p + "&event_type=funding&limit=200"),
    ]);
    const records = api("/api/records?" + p + "&academic=false&industry_event=funding&limit=100&offset=" + (page * 100));
    // Render each independent section when ready. An empty graph must never
    // hide source announcements or a funding event without a named investor.
    const stream = (async () => {
      let rows;
      try { rows = await records; }
      catch { if (n === epoch) { $("#fund-stream").innerHTML=failed(); $("#fund-stream").removeAttribute("aria-busy"); } return; }
      if (n !== epoch) return;
      const outlet = $("#fund-stream"), grouped = window.BioAIFinance.group(rows.items);
      outlet.removeAttribute("aria-busy");
      if (!grouped.length) {
        outlet.innerHTML = `<p class="fund-missing">${tr("没有匹配的融资动态，试试其他日期或关键词。")}</p>` + pager(rows.total,100);
        return;
      }
      outlet.innerHTML = `<div class="fund-layout"><div class="fund-rail">
        <div class="fund-head"><h2>${tr("融资动态")}</h2><span>${tr("共 {count} 篇", {count:rows.total})}</span></div>
        <div class="fund-options">${grouped.map(({source:r,data:d,sources}, i)=>`<button data-fin-index="${i}" aria-controls="fund-focus">
          <span class="fund-stamp"><time>${date(r.published_at || r.fetched_at)}</time>${sources.length > 1 ? `<small>${tr("同轮 {count} 篇",{count:sources.length})}</small>` : ""}</span>
          <b>${esc(d?.recipient || r.title)}</b><span class="fund-terms">${esc([d?.stage && tr(d.stage),d?.amount].filter(Boolean).join(" · ") || r.source_name)}</span>
        </button>`).join("")}</div>${pager(rows.total,100)}</div>
        <article id="fund-focus" aria-live="polite"></article></div>`;
      const choices = [...outlet.querySelectorAll("[data-fin-index]")];
      function select(i) {
        const entry = grouped[i];
        s.focus = entry.source.id;
        for (const button of choices) button.setAttribute("aria-pressed", String(Number(button.dataset.finIndex) === i));
        $("#fund-focus").innerHTML = financePanel(entry);
      }
      choices.forEach((button,i)=>button.onclick = () => select(i));
      const index = Math.max(0, grouped.findIndex(e=>e.source.id === s.focus));
      select(index);
      if (index) {
        const button = choices[index];
        button.parentElement.scrollTop = button.offsetTop;
        button.parentElement.scrollLeft = button.offsetLeft;
      }
    })();
    const [graph, events] = await approved;
    if (n !== epoch) return;
    const outlet = $("#fund-approved");
    const items = window.BioAIFinance.rounds(graph.value || {nodes:[],edges:[]},events.value?.items || [],l.companyName)
      .map(item=>({...item,graphAvailable:!!graph.value,matchingOnly:!!s.q}));
    outlet.removeAttribute("aria-busy");
    outlet.innerHTML = `<div class="fund-head"><h2>${tr("已核验的投融资")}</h2><span>${tr("披露 {count} 组 · 投资关系 {relations} 条",{count:items.length,relations:graph.value?.edges.length || 0})}</span></div>
      ${!graph.value || !events.value ? failed() : ""}
      <div class="fund-rounds">${items.map(fundingRoundCard).join("")}</div>
      ${!items.length && graph.value ? `<p class="fund-rule">${tr("当前范围内暂无已核验的投资连线。融资事件可单独查阅。")}</p>` : ""}
      ${graph.value?.edges.length === 300 || events.value?.total > 200 ? `<p class="fund-rule">${tr("最多显示最近 300 条投资关系和 200 条融资事件，可缩小时间范围。")}</p>` : ""}`;
    await stream;
  }
  async function hot(n) {
    content.innerHTML =
      heading(
        tr("Hot 关系图"),
        "RELATIONSHIP ATLAS",
        tr("查看合作、授权与投资关系，按事件浏览名单与证据。"),
      ) +
      hotTabs(false) + filters(hotFilters) +
      `<div id="results" class="loading">${tr("正在读取关系…")}</div>`;
    wireFilters(hotFilters);
    const d = await api("/api/graph?" + eventParams(hotFilters));
    if (n !== epoch) return;
    $("#results").className = "";
    if (!d.edges.length) {
      $("#results").innerHTML = empty(
        tr("还没有附有事件证据的关系"),
        tr("合作、投资与授权关系将在事件核验后出现。"),
        "#hot/finance",
        tr("查看投融资动态"),
      );
      return;
    }
    const model = window.BioAIFinance, s = hotFilters;
    s.graphView ||= "groups"; s.relationKind ||= "";
    function paint() {
      const graph = model.graphSlice(d,"",s.relationKind), groups = model.relationshipGroups(graph);
      const investments = model.investments(graph,l.companyName);
      const nodes = new Map(graph.nodes.map(node=>[node.id,node]));
      const party = id => { const node=nodes.get(id),name=esc(l.companyName(node)); return node.slug ? `<a href="#company/${esc(encodeURIComponent(node.slug))}">${name}</a>` : name; };
      const groupCards = groups.map(group=> {
        const funded = investments.filter(item=>item.edge.event_id===group.id);
        if (funded.length === 1 && group.edges.every(e=>e.predicate === "invests_in")) return fundingRoundCard({...funded[0],matchingOnly:!!s.q});
        const pair = edge => `<li><span>${party(edge.subject_id)}</span><small>${esc(l.label(predicates[edge.predicate] || edge.predicate))}</small><span>${party(edge.object_id)}</span></li>`;
        return `<article class="atlas-event"><button class="atlas-event-title" data-event="${esc(group.id)}"><b>${esc(group.title)}</b><small>${date(group.date)} · ${tr("证据：{count}",{count:group.edges[0].evidence_count})}</small></button><ul class="atlas-pairs">${group.edges.slice(0,4).map(pair).join("")}</ul>${group.edges.length > 4 ? `<details><summary>${tr("展开其余 {count} 条关系",{count:group.edges.length-4})}</summary><ul class="atlas-pairs">${group.edges.slice(4).map(pair).join("")}</ul></details>` : ""}</article>`;
      }).join("");
      let diagram = "";
      if (s.graphView === "graph" && groups.length) {
        const allReadable = graph.nodes.length <= 10 && graph.edges.length <= 30;
        const keys = groups.map(g=>g.id);
        if (!keys.includes(s.eventFocus) && !(allReadable && s.eventFocus === "")) s.eventFocus = allReadable ? "" : keys[0];
        const selected = model.graphSlice(graph,s.eventFocus || "");
        let drawing = `<p class="fund-rule">${tr("本组参与方较多，可在下方展开完整名单与证据。")}</p>`;
        if (selected.nodes.length <= 10 && selected.edges.length <= 30) {
          const positioned = new Map(selected.nodes.map((node,i)=>[node.id,{...node,x:400+280*Math.cos(2*Math.PI*i/selected.nodes.length),y:260+180*Math.sin(2*Math.PI*i/selected.nodes.length)}]));
          drawing = `<svg class="network atlas-network" viewBox="0 0 800 540" role="img" aria-label="${tr("当前分组关系图，完整名单列在下方")}"><defs><marker id="atlas-arrow" viewBox="0 0 10 10" refX="28" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path class="edge-arrow" d="M0 0L10 5L0 10"/></marker></defs>${selected.edges.map(edge=> {
            const from=positioned.get(edge.subject_id),to=positioned.get(edge.object_id);
            return `<line class="edge-hit" x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}" data-event="${esc(edge.event_id)}"/><line class="edge${edge.predicate === "invests_in" ? " equity" : ""}" x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}" data-event="${esc(edge.event_id)}" marker-end="url(#atlas-arrow)"/>`;
          }).join("")}${[...positioned.values()].map(node=> {
            const label=l.companyName(node),chars=Array.from(label),first=chars.slice(0,20).join(""),second=chars.slice(20,40).join("")+(chars.length>40?"…":"");
            return `<a href="#company/${esc(encodeURIComponent(node.slug))}" aria-label="${esc(label)}"><title>${esc(label)}</title><circle class="node-hit" cx="${node.x}" cy="${node.y}" r="34"/><circle cx="${node.x}" cy="${node.y}" r="20"/><text x="${node.x}" y="${node.y+36}" text-anchor="middle">${esc(first)}${second?`<tspan x="${node.x}" dy="16">${esc(second)}</tspan>`:""}</text></a>`;
          }).join("")}</svg>`;
        }
        diagram = `<section class="atlas-stage"><label>${tr("选择图中事件")}<select id="atlas-event">${allReadable ? `<option value="" ${s.eventFocus ? "" : "selected"}>${tr("全部当前关系")}</option>` : ""}${groups.map(g=>`<option value="${esc(g.id)}" ${s.eventFocus===g.id?"selected":""}>${esc(g.title)}</option>`).join("")}</select></label>${drawing}</section>`;
      }
      const outlet = $("#results");
      outlet.innerHTML = `<div class="atlas-controls"><div class="atlas-kinds" role="group" aria-label="${tr("筛选关系类型")}">${[["",tr("全部关系")],["invests_in",tr("投资")],["other",tr("合作与其他")]].map(([key,label])=>`<button data-atlas-kind="${key}" aria-pressed="${s.relationKind===key}">${label}</button>`).join("")}</div><div class="atlas-views" role="group" aria-label="${tr("展示方式")}">${[["groups",tr("按事件分组")],["graph",tr("查看分组图")]].map(([key,label])=>`<button data-atlas-view="${key}" aria-pressed="${s.graphView===key}">${label}</button>`).join("")}</div></div>
        <p class="source-state" aria-live="polite">${tr("参与方 {companies} 个 · 事件 {events} 组 · 关系 {relations} 条",{companies:graph.nodes.length,events:groups.length,relations:graph.edges.length})}${d.edges.length === 300 ? tr(" · 最多展示最近 300 条") : ""}</p>
        ${diagram}<div class="atlas-groups">${groupCards || `<p class="fund-rule">${tr("当前筛选没有关系，可切换其他类型。")}</p>`}</div>`;
      outlet.querySelectorAll("[data-atlas-kind]").forEach(button=>button.onclick=()=> { s.relationKind=button.dataset.atlasKind; s.eventFocus=""; paint(); outlet.querySelector(`[data-atlas-kind="${s.relationKind}"]`)?.focus({preventScroll:true}); });
      outlet.querySelectorAll("[data-atlas-view]").forEach(button=>button.onclick=()=> { s.graphView=button.dataset.atlasView; paint(); outlet.querySelector(`[data-atlas-view="${s.graphView}"]`)?.focus({preventScroll:true}); });
      const chooser = outlet.querySelector("#atlas-event");
      if (chooser) chooser.onchange=()=> { s.eventFocus=chooser.value; paint(); outlet.querySelector("#atlas-event")?.focus({preventScroll:true}); };
    }
    paint();
  }
  async function academic(n) {
    const [policy, registeredSources] = await Promise.all([api("/api/journals"), api("/api/sources")]);
    if (n !== epoch) return;
    const availableSources = registeredSources.filter(s => ["pubmed", "europepmc", "biorxiv", "crossref"].includes(s.adapter) && s.verified && (paperState.journal_tier === "all" || s.adapter !== "biorxiv"));
    if (paperState.source && !availableSources.some(s => s.registry_key === paperState.source)) paperState.source = "";
    const sourceOptions = availableSources.map(s => `<option value="${esc(s.registry_key)}" ${paperState.source === s.registry_key ? "selected" : ""}>${esc(s.name)}${s.enabled && s.cloud_runtime_enabled ? "" : tr(" · 暂未自动更新")}</option>`).join("");
    const journalGuide = `<details class="journal-guide"><summary>${tr("收录期刊与筛选规则 · 重点期刊：{count}", {count: policy.items.length})}</summary><p>${esc(policy.selection_basis)}</p><p>${esc(policy.article_rule)}</p><div class="journal-list">${policy.items.map(j => `<a href="${esc(j.url)}" target="_blank" rel="noopener noreferrer"><strong>${esc(j.title)}</strong><small>${esc(j.focus)}</small><span>${tr("期刊官网 ↗")}</span></a>`).join("")}</div><p class="source-note">${tr("期刊元数据来自公共学术索引；本站不提供付费全文。规则版本")} ${esc(policy.policy_version)}${tr("。")}</p></details>`;
    content.innerHTML =
      heading(
        "学术进展",
        "RESEARCH OBSERVATORY",
        tr("默认展示重点期刊中与本站主题相关的已发表研究。期刊名单用于筛选范围，不替代对单篇研究质量与产业价值的判断。"),
      ) + journalGuide +
      `<div class="filters"><input type="search" id="paper-q" placeholder="${tr("搜索虚拟细胞、organoid、digital twin…")}" value="${esc(paperState.q)}" aria-label="${tr("搜索学术原文")}"><select id="paper-source" aria-label="${tr("学术来源")}" ${paperState.picked ? "disabled" : ""}><option value="">${tr("全部学术来源")}</option>${sourceOptions}</select><select id="paper-tier" aria-label="${tr("期刊收录范围")}" ${paperState.picked ? "disabled" : ""}><option value="selected" ${paperState.journal_tier === "selected" ? "selected" : ""}>${tr("重点期刊 · 已发表文献")}</option><option value="all" ${paperState.journal_tier === "all" ? "selected" : ""}>${tr("全部历史索引 · 含预印本")}</option></select><select id="paper-days" aria-label="${tr("学术时间范围")}">${[
        ["7", tr("最近 7 天")],
        ["30", tr("最近 30 天")],
        ["90", tr("最近 90 天")],
        ["0", tr("全部收录")],
      ]
        .map(
          ([v, t]) =>
            `<option value="${v}" ${paperState.days === v ? "selected" : ""}>${tr(t)}</option>`,
        )
        .join(
          "",
        )}</select><label><input type="checkbox" id="paper-picked" ${paperState.picked ? "checked" : ""}> ${tr("编辑精选")}</label><button id="paper-search">${tr("搜索")}</button></div><div id="results" class="loading">${tr("正在读取学术记录…")}</div>`;
    const search = () => {
      paperState.q = $("#paper-q").value;
      paperState.source = $("#paper-source").value;
      paperState.journal_tier = $("#paper-tier").value;
      paperState.days = $("#paper-days").value;
      paperState.picked = $("#paper-picked").checked;
      page = 0;
      render();
    };
    $("#paper-search").onclick = search;
    $("#paper-q").onkeydown = (e) => {
      if (e.key === "Enter") search();
    };
    $("#paper-source").onchange = search;
    $("#paper-tier").onchange = search;
    $("#paper-days").onchange = search;
    $("#paper-picked").onchange = search;
    const p = new URLSearchParams({
      q: paperState.q,
      days: paperState.days,
      limit: 20,
      offset: page * 20,
    });
    let d;
    if (paperState.picked) {
      p.set("track", "学术进展");
      p.set("picked", "true");
      d = await api("/api/events?" + p);
    } else {
      p.set("academic", "true");
      p.set("source", paperState.source);
      p.set("journal_tier", paperState.journal_tier);
      if (paperState.journal_tier === "all") p.set("scope", "all");
      d = await api("/api/records?" + p);
    }
    if (n !== epoch) return;
    $("#results").className = "";
    $("#results").innerHTML =
      `<p class="academic-count">${tr("{label}：{count} · 展示实际收录的原始资料", {count: d.total, label: paperState.picked ? tr("已核验精选") : paperState.journal_tier === "selected" ? tr("重点期刊文献") : tr("历史学术原始记录")})}</p><div class="panel">${d.items.map(paperState.picked ? eventCard : recordCard).join("") || empty(tr("当前筛选下暂无学术记录"), tr("可以扩大日期范围，或查看公共订阅的接入状态。"), "#sources", tr("查看信息来源"))}</div>${pager(d.total, 20)}`;
  }
  async function sources(n) {
    const [rows, o] = await Promise.all([
      api("/api/sources"),
      api("/api/overview"),
    ]);
    if (n !== epoch) return;
    sourceRows = rows;
    content.innerHTML =
      heading(
        tr("信息来源"),
        "SOURCE REGISTRY",
        tr("从官网身份与原文出处确认消息来源。来源归属验证、抓取成功和事件复核是三个独立步骤。"),
      ) +
      `<div class="note-banner">${tr("更新频率以各来源为准。新闻与学术来源按小时检查，部分官网栏目每 6 小时检查，视频频道由平台推送。每日 08:00（北京时间）汇总过去 24 小时的新收录。")}</div><div class="filters"><input type="search" id="source-q" placeholder="${tr("搜索公司、来源或网址")}" aria-label="${tr("搜索来源")}"><select id="source-state" aria-label="${tr("来源状态")}"><option value="all">${tr("全部来源")}</option><option value="connected">${tr("已接入自动采集")}</option><option value="pending">${tr("待验证")}</option><option value="unsupported">${tr("适配未接入")}</option><option value="failed">${tr("连续失败 ≥ 3 次")}</option></select></div><p class="source-state">${tr("最近成功采集：")}${date(o.last_success_at, true)} ${tr("· 最近成功调度：")}${date(o.scheduler_last_dispatch_at, true)}${o.scheduler_latest_run?.status === "failed" ? tr(" · 最近调度失败，正在等待恢复") : ""}</p><div id="source-list"></div>`;
    const redraw = () => {
      const q = $("#source-q").value.toLowerCase(),
        s = $("#source-state").value;
      const filtered = rows
        .filter((r) =>
          (r.name + " " + r.name_zh + " " + r.name_en + " " + r.url)
            .toLowerCase()
            .includes(q),
        )
        .filter(
          (r) =>
            s === "all" ||
            (s === "connected" &&
              r.verified &&
              r.enabled &&
              r.cloud_runtime_enabled &&
              r.adapter !== "unsupported") ||
            (s === "pending" && r.verification_status === "pending") ||
            (s === "unsupported" && r.adapter === "unsupported") ||
            (s === "failed" && r.consecutive_failures >= 3),
        );
      $("#source-list").innerHTML =
        `<p class="academic-count">${tr("来源：{count}", {count: filtered.length})}</p><div class="table-wrap"><table><thead><tr><th>${tr("来源 / 公司")}</th><th>${tr("归属与接入")}</th><th>${tr("最近成功")}</th><th>${tr("收录记录")}</th></tr></thead><tbody>${filtered.map((s) => `<tr><td class="url">${anchor(s.url, s.name)}${s.company_slug ? `<br><a class="text-link" href="#company/${s.company_slug}">${esc(l.companyName(s))}</a>` : ""}</td><td><span class="pill ${s.verified ? "green" : ""}">${s.verified ? (s.source_type === "funding_clip" ? tr("出处已核对") : tr("归属已验证")) : s.verification_status === "rejected" ? tr("验证已拒绝") : tr("待验证")}</span><br><small>${s.source_type === "funding_clip" ? tr("单篇收录 · 不自动抓取") : `${s.adapter === "youtube_websub" && s.enabled ? (s.cloud_runtime_enabled ? tr("已订阅频道推送") : tr("等待平台确认")) : s.source_type === "social" && s.adapter === "unsupported" ? tr("官网已列出 · 暂无帖子读取权限") : s.integration_status === "needs_review" ? tr("已暂停 · 待复核") : s.adapter === "unsupported" ? tr("采集适配未接入") : s.enabled && s.cloud_runtime_enabled ? tr("已接入自动采集") : tr("待接入自动更新")}${s.enabled && s.cloud_runtime_enabled && s.adapter !== "youtube_websub" ? ` · ${s.ttl_hours} h` : ""}`}${s.collection_mode === "index_metadata" ? `<br>${tr("官方目录采集；不采集正文")}` : ""}${s.registry_key === "biorxiv" ? tr(" · 直连暂不可用，可从 Europe PMC 查找预印本") : ""}</small></td><td>${s.last_success_at ? date(s.last_success_at, true) : s.adapter === "youtube_websub" && s.cloud_runtime_enabled ? tr("尚未收到推送") : tr("尚无记录")}<br><small>${tr("连续失败：{count}", {count: s.consecutive_failures})}</small></td><td>${s.source_type === "trial_registry" ? (s.snapshot_count != null && s.company_slug ? `${s.snapshot_count}<br><a href="#company/${esc(encodeURIComponent(s.company_slug))}">${tr("浏览已收录条目")}</a>` : "—") : s.raw_count}${s.source_type !== "trial_registry" && s.registry_key ? `<br><a href="#source/${esc(encodeURIComponent(s.registry_key))}">${tr("浏览已收录条目")}</a>` : ""}</td></tr>`).join("")}</tbody></table></div>`;
    };
    $("#source-q").oninput = redraw;
    $("#source-state").onchange = redraw;
    redraw();
  }
  async function saved(n) {
    let ids = [];
    try {
      ids = JSON.parse(localStorage.getItem("bioai-followed") || "[]");
      if (!Array.isArray(ids)) ids = [];
    } catch {}
    const d = await api("/api/companies?history=true&limit=200");
    if (n !== epoch) return;
    const items = d.items.filter((c) => ids.includes(c.slug));
    content.innerHTML =
      heading(
        tr("我的关注"),
        "YOUR WATCHLIST",
        tr("把关心的公司留在这里。可导出名单，在另一台设备导入；关注保存在当前浏览器，需要手动迁移。"),
      ) +
      `<section class="watchlist-tools"><div><h2>${tr("随身带走你的关注名单")}</h2><p>${tr("导入会与现有关注合并。文件仅在浏览器中读取，不上传服务器。")}</p></div><div class="watchlist-actions"><button id="watchlist-export" ${items.length ? "" : "disabled"}>${tr("导出名单")}</button><button id="watchlist-import">${tr("导入名单")}</button><input id="watchlist-file" type="file" accept="application/json,.json" hidden></div></section><p id="watchlist-status" class="source-state" role="status">${esc(watchlistMessage())}</p>` +
      (items.length
        ? `<div class="wall">${items.map((c) => `<article class="card"><h2><a href="#company/${c.slug}">${esc(l.companyName(c))}</a></h2><small>${esc(c.name_en)}</small><p>${esc(l.label(c.track))}</p><p class="event">${esc(c.latest_event || tr("尚无已核验进展"))}</p><footer><a href="#company/${c.slug}">${tr("公司详情 →")}</a>${anchor(c.official_website, tr("官网"))}</footer></article>`).join("")}</div>`
        : empty(
            tr("尚未关注公司"),
            tr("在公司黄页点击“关注”，即可建立自己的观察名单。"),
          ));
    $("#watchlist-export").onclick = () => {
      const data = {schema: "bioai-watchlist", version: 1, exported_at: new Date().toISOString(), company_slugs: items.map(c => c.slug)};
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], {type: "application/json"}));
      const link = document.createElement("a");
      link.href = url; link.download = "bioai-watchlist-" + new Date().toISOString().slice(0, 10) + ".json";
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      watchlistNotice = {type: "export", count: items.length};
      $("#watchlist-status").textContent = watchlistMessage();
    };
    $("#watchlist-import").onclick = () => $("#watchlist-file").click();
    $("#watchlist-file").onchange = async e => {
      const input = e.target, file = input.files?.[0];
      if (!file) return;
      try {
        if (file.size > 65536) throw Error(tr("关注名单文件不能超过 64 KB。"));
        const imported = parseWatchlist(await file.text());
        if (n !== epoch) return;
        const known = new Set(d.items.map(c => c.slug));
        let previous;
        try { previous = JSON.parse(localStorage.getItem("bioai-followed") || "[]"); } catch { previous = []; }
        if (!Array.isArray(previous)) previous = [];
        const merged = new Set(previous.filter(slug => typeof slug === "string"));
        let added = 0, skipped = 0;
        for (const slug of imported) {
          if (!known.has(slug)) { skipped++; continue; }
          if (!merged.has(slug)) { merged.add(slug); added++; }
        }
        try { localStorage.setItem("bioai-followed", JSON.stringify([...merged])); }
        catch { throw Error(tr("当前浏览器无法保存关注，请检查浏览器的本地存储设置。")); }
        watchlistNotice = {type: "import", added, skipped};
        render();
      } catch (error) {
        if (n === epoch) $("#watchlist-status").textContent = error instanceof SyntaxError ? tr("无法读取 JSON，请选择本站导出的关注名单文件。") : error.message;
      } finally { input.value = ""; }
    };
  }
  async function showDetail(kind, id) {
    const n = ++dialogEpoch;
    $("#evidence-content").innerHTML =
      `<div class="loading">${tr("正在读取证据…")}</div>`;
    if (!$("#evidence-dialog").open) $("#evidence-dialog").showModal();
    try {
      const d = await api(
        "/api/" + (kind === "event" ? "events" : "records") + "/" + id,
      );
      if (n !== dialogEpoch) return;
      $("#evidence-content").innerHTML =
        kind === "event"
          ? `<p class="eyebrow">${tr("VERIFIED EVENT · 已核验事件")}</p><h2 data-source-original>${esc(d.title)}</h2><div class="tags">${paperLabels(d.academic)}</div><p>${esc(d.summary)}</p>${d.details?.amount || d.details?.stage ? `<p>${esc(d.details.amount)} ${esc(d.details.stage)}</p>` : ""}<p class="raw-meta">${tr("发生日期")} ${date(d.occurred_at)} ${tr("· 发布日期")} ${date(d.published_at)}<br>${esc(l.label(d.track))} · ${esc(l.label(types[d.event_type] || d.event_type))} · ${tr("证据：{count}", {count: d.evidence_count})}</p><div class="tags">${d.companies.map((c) => `<a class="tag" data-close-dialog href="#company/${c.slug}">${esc(l.companyName(c))} ↗</a>`).join("")}</div>${d.evidence.map((v) => `<section class="evidence-source"><span class="pill green">${esc(v.source_name)}</span><blockquote data-source-original>${esc(v.evidence_text)}</blockquote>${anchor(v.canonical_url, tr("查看原始出处"))}<p class="raw-meta">${tr("正文位置")} ${v.evidence_start}—${v.evidence_end} ${tr("· 采集内容哈希")} ${esc(v.content_hash)}</p></section>`).join("")}`
          : isDirectory(d) ? `<p class="eyebrow">${tr("官方目录信息，正文未采集")}</p><h2 data-source-original>${esc(d.title)}</h2><p class="raw-meta">${esc(d.source_name)} ${tr("· 来源日期")} ${esc(recordDate(d))} ${tr("· 收录")} ${date(d.fetched_at,true)}</p><p>${anchor(d.canonical_url,tr("官方链接"))}</p>${directoryNotice(d)}` : `<p class="eyebrow">${tr("SOURCE RECORD · 原始记录")}</p><h2 data-source-original>${esc(d.title)}</h2><p class="raw-meta">${esc(d.source_name)} ${tr("· 来源日期")} ${date(d.published_at)} ${tr("· 收录")} ${date(d.fetched_at, true)}</p><p>${anchor(d.canonical_url, tr("前往原文"))}</p>${d.academic?.status === "preprint" ? `<p class="note-banner">${tr("预印本：未经期刊同行评议。请结合原文和后续版本判断。")}</p>` : `<p class="source-note">${tr("以下为来源中保存的正文或摘要，尚未作为已核验事件发布。")}</p>`}${d.academic?.journal_doi ? `<p>${anchor("https://doi.org/" + d.academic.journal_doi, tr("来源提供的正式发表 DOI"))}</p>` : ""}<div class="raw-body" data-source-original>${esc(d.content_text)}</div>`;
    } catch (e) {
      if (n === dialogEpoch)
        $("#evidence-content").innerHTML =
          `<div class="error">${esc(e.message)}</div>`;
    }
  }
  async function render() {
    const n = ++epoch;
    const pathAliases = { topics: "topic", companies: "company", records: "record", events: "event", digest: "daily" };
    const pathParts = location.pathname.split('/').filter(Boolean);
    const pathRoute = pathParts.length ? [pathAliases[pathParts[0]] || pathParts[0], ...pathParts.slice(1)].join('/') : 'frontpage';
    const hash = location.hash.slice(1) || pathRoute;
    const [route, slug] = hash.split("?", 1)[0].split("/");
    if (!location.hash && publicationSnapshot && ['guides', 'briefings'].includes(route)) {
      current = route;
      document.body.classList.remove('frontpage-view');
      document.title = publicationSnapshot.title;
      $("#crumb").textContent = tr(names[route]);
      document.querySelectorAll('[data-nav]').forEach(a => {
        const active = a.dataset.nav === route;
        a.classList.toggle('active', active);
        if (active) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      });
      content.innerHTML = publicationSnapshot.html;
      return;
    }
    current =
      route === "source" ? "sources" : route === "topic" || route === "record" || route === "event"
        ? "news"
        : route === "companies"
        ? "directory"
        : route === "models"
          ? "academic"
          : route === "company"
            ? "directory"
            : names[route]
              ? route
              : "frontpage";
    document.body.classList.toggle("frontpage-view", current === "frontpage");
    const title = current === "hot" && slug === "finance" ? tr("投融资") : tr(names[current]);
    document.title = title + tr(" · BioAI 日知 · 问象");
    $("#crumb").textContent = title;
    document.querySelectorAll("[data-nav]").forEach((a) => {
      a.classList.toggle("active", a.dataset.nav === current);
      if (a.dataset.nav === current) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    if (!(current === "frontpage" && content.querySelector(".newspaper,[data-publication-view]"))) content.innerHTML = `<div class="loading">${tr("正在连接数据服务…")}</div>`;
    try {
      if (current === "directory") {
        content.innerHTML =
          `<div class="directory-heading"><p class="eyebrow">COMPANY DIRECTORY</p><h1>${route === "company" ? tr("公司档案") : tr("公司黄页")}</h1></div>` + '<div id="registry-root"></div>';
        window.RegistryPanel.mount(
          $("#registry-root"),
          route === "company" ? decodeURIComponent(slug || "") : null,
          (t) => {
            content.querySelector("h1").textContent = t;
            $("#crumb").textContent = t;
          },
        );
        return;
      }
      if (current === "admin") {
        content.innerHTML =
          heading(
            tr("管理工作台"),
            "EDITORIAL WORKSPACE",
            tr("核验来源、审阅原文，将有证据的事件发布到全站。"),
          ) + '<div id="admin-root"></div>';
        window.AdminPanel.mount($("#admin-root"));
        return;
      }
      if (route === 'record' || route === 'event') await resource(n,route,slug || '');
      else if (route === 'source') await sourceRecords(n,decodeURIComponent(slug || ''));
      else if (current === 'news') await news(n,route==='topic'?slug:null);
      else if (current === 'daily') await daily(n,slug);
      else if (current === 'hot' && slug === 'finance') await financing(n);
      else await { frontpage, overview, timeline, hot, academic, sources, saved, connect }[current](n);
    } catch (e) {
      if (n === epoch)
        content.innerHTML =
          heading(title, tr("BIOAI · 问象"), "") +
          `<div class="error">${esc(e.message)} <button id="retry-load">${tr("重试")}</button></div>`;
      $("#retry-load")?.addEventListener("click", render);
    } finally {
      if (n === epoch && searchEditorial && l.serverLanguage === l.language && !location.hash && ['topic','company'].includes(route)) {
        content.insertAdjacentHTML('beforeend', searchEditorial);
      }
    }
  }
  content.addEventListener("submit", (e) => {
    if (e.target.id !== "edition-search") return;
    e.preventDefault();
    const q = e.target.elements.q.value.trim();
    if (!q) return;
    Object.assign(newsState, {q, topic: "", kind: "", days: "0"});
    location.hash = "#news";
  });
  content.addEventListener("click", (e) => {
    if (e.target.closest("[data-refresh-edition]")) { render(); return; }
    if (current !== "frontpage") return;
    const link = e.target.closest("a")?.getAttribute("href");
    if (link === "#news") Object.assign(newsState, {q: "", topic:"", kind:"false", days:"30"});
    if (link?.startsWith("#topic/")) Object.assign(newsState, {q:"", kind:"", days:"0"});
  });
  content.addEventListener("click", (e) => {
    const ev = e.target.closest("[data-event]"),
      r = e.target.closest("[data-record]"),
      p = e.target.closest("[data-page]");
    if (ev) showDetail("event", ev.dataset.event);
    if (r) showDetail("record", r.dataset.record);
    const copy=e.target.closest('[data-copy]');
    if(copy)navigator.clipboard.writeText(l.url(copy.dataset.copy)).then(()=>{copy.textContent=tr("已复制");}).catch(()=>{copy.textContent=tr("请复制上方地址");});
    if (p && !p.disabled && !p.closest("#registry-root")) {
      page = Number(p.dataset.page);
      render();
      $("#main").scrollIntoView({ behavior: "smooth" });
    }
  });
  $("#close-evidence").onclick = () => {
    $("#evidence-dialog").close();
    dialogEpoch++;
  };
  $("#evidence-dialog").addEventListener("click", (e) => {
    if (e.target.closest("[data-close-dialog]")) $("#evidence-dialog").close();
  });
  $(".skip-link").onclick = (e) => {
    e.preventDefault();
    $("#main").focus();
    $("#main").scrollIntoView();
  };
  function restoreFundingSearch() {
    if (!location.hash.startsWith("#hot/finance?")) return;
    const params = new URLSearchParams(location.hash.slice("#hot/finance?".length));
    if (!params.has("q")) return;
    Object.assign(financeFilters, {q:params.get("q").trim().slice(0,160), start:"", end:"", days:"0", focus:""});
  }
  restoreFundingSearch();
  window.addEventListener("hashchange", () => {
    restoreFundingSearch();
    page = 0;
    render();
    $("#main").focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: "auto" });
  });
  $("#reload").onclick = () => ['guides', 'briefings'].includes(current) ? location.reload() : render();
  const mobileMenu = $("#mobile-menu"), sidebar = $(".sidebar");
  const closeMobileMenu = () => {
    sidebar.classList.remove('nav-open');mobileMenu.setAttribute('aria-expanded','false');mobileMenu.textContent=tr("全部栏目 ☰");
  };
  mobileMenu.onclick = () => {
    const open = sidebar.classList.toggle('nav-open');
    mobileMenu.setAttribute('aria-expanded',String(open));mobileMenu.textContent=open?tr("收起菜单 ×"):tr("全部栏目 ☰");
  };
  sidebar.addEventListener('click',e=>{if(e.target.closest('a'))closeMobileMenu();});
  document.addEventListener('keydown',e=>{if(e.key==='Escape' && sidebar.classList.contains('nav-open')){closeMobileMenu();mobileMenu.focus();}});

  // Refresh passive views only; never discard an admin edit, typed query, or open article.
  let lastRefresh = Date.now(), lastActivity = Date.now();
  const active = () => { lastActivity = Date.now(); };
  for (const event of ["pointerdown","keydown","scroll"]) window.addEventListener(event, active, {passive:true});
  const autoRefresh = () => {
    if($("#edition-query")?.value || document.hidden || Date.now()-lastActivity>120000 || ['admin','guides','briefings'].includes(current) || $('#evidence-dialog').open || document.activeElement?.matches('input,textarea,select') || /^(record|event)\//.test(location.hash.slice(1)))return;
    if(Date.now()-lastRefresh<300000)return;
    lastRefresh=Date.now();render();
  };
  setInterval(autoRefresh,300000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)active();autoRefresh();});
  $("#today").textContent = new Date().toLocaleDateString(l.locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
  });
  window.addEventListener("bioai-languagechange", async () => {
    $("#today").textContent = new Date().toLocaleDateString(l.locale, {year: "numeric", month: "long", day: "numeric", weekday: "long", timeZone: "Asia/Shanghai"});
    if (current === "admin") return; // Do not discard an editorial form.
    const focusId = document.activeElement?.id;
    const drafts = [...content.querySelectorAll("input[id], select[id]")].filter(el => el.type !== "file").map(el => ({id: el.id, value: el.value, checked: el.checked}));
    if (current === "directory" && $("#q")) {
      window.RegistryPanel.state = {...window.RegistryPanel.state, q: $("#q").value, track: $("#track").value, region: $("#region").value, "company-topic": $("#company-topic").value, history: $("#history").checked};
    }
    const selectedLanguage = l.language, view = current, renderEpoch = epoch + 1;
    await render();
    if (epoch !== renderEpoch || l.language !== selectedLanguage || current !== view) return;
    for (const draft of drafts) {
      const el = document.getElementById(draft.id);
      if (el) { el.value = draft.value; if (el.type === "checkbox") el.checked = draft.checked; }
    }
    if (current === "sources") $("#source-q")?.dispatchEvent(new Event("input"));
    if (focusId && document.getElementById(focusId)?.matches("[data-language-select]")) document.getElementById(focusId).focus({preventScroll: true});
  });
  render();
})();
