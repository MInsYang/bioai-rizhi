/* Build disclosure diagrams from current public records. Never write or infer
   approved relations. A publisher is not automatically the recipient. */
(function (global) {
  "use strict";
  const clean = value => String(value || "").replace(/\s+/g, " ").trim();
  const compact = value => clean(value).replace(/\s/g, "");
  function parties(list) {
    if (!list || /未|无意|辟谣|暂缓|否认|并非|尚|拟|计划|意向|可能|曾|合作|退出|不再|洽谈|预计|顾问|报道|没有|放弃|[。；：！？]|(?:\b(?:not|former|without|excluding|potential|may|declined)\b)/i.test(list)) return [];
    // Avoid cutting names such as 和玉资本. 及 is a separator only after a fund suffix.
    const names = list.replace(/(基金|创投|资本)及/g,"$1、").split(/[、，,]|\s+and\s+/).map(clean);
    return names.every(name => /^[\p{L}\p{N}][\p{L}\p{N} &'’.-]{1,46}$/u.test(name)) ? names : [];
  }
  function disclosure(record) {
    if (record.academic || record.content_level === "index_metadata") return null;
    const title = clean(record.title), lead = clean(record.excerpt);
    if (!lead || !title || /(?:尚未|计划|拟完成|拟融资|正寻求|澄清|否认|rumou?rs?|plans? to|in talks|seeking|denies)/i.test(title)) return null;
    const name = clean(record.company_name_en);
    // Only accept the issuer as subject when both headline and lead name it.
    if (name && title.startsWith(name + " ") && /^(announces|secures|raises|closes)\b/i.test(title.slice(name.length + 1)) && lead.includes(name + " ")) {
      const body = lead.slice(lead.indexOf(name + " ") + name.length);
      const round = body.match(/^(?: announces| secures [^!?]{0,175}?today announced|,? (?:today )?announced) it has raised ([$€£][\d,.]+ (?:Million|Billion)) in (?:its )?(Series [A-H][0-9+]?|first external) funding\b/i);
      if (!round) return null;
      const next = body.slice(round[0].length).match(/^(?: round)?\. (The (?:financing )?round (?:was|is) (?:co-)?led by [^.]+[.])/i)?.[1] || "";
      const named = next.match(/led by ([^,.]+)[,.]/i)?.[1];
      const investors = parties(named).filter(n=>n!==name);
      return { recipient: name, stage: round[2], amount: round[1], investors, proof: next };
    }
    // Require a matching recipient plus a completed transaction in the lead.
    // Stop before historical totals, aggregate support or unrelated pipeline figures.
    const body = lead.startsWith(title + " ") ? lead.slice(title.length + 1) : lead;
    const subject = title.split(/孵化企业|[！!，,：:\s]/).map(part => part.match(/^([\p{Script=Han}A-Za-z0-9]{2,16}?)(?:再获|完成|宣布完成|获(?=近|超|数|\d))/u)?.[1]).filter(Boolean).at(-1);
    if (!subject || !body.includes(subject) || /孵化|投资|旗下|子公司|领投|支持|消息|报道/.test(subject)) return null;
    if (/未曾|否认|澄清|不实|辟谣/.test(body.slice(0,body.indexOf(subject)))) return null;
    const afterSubject = body.slice(body.indexOf(subject) + subject.length);
    const clause = compact(afterSubject);
    // A combined disclosure names shareholders across rounds. Do not
    // attribute an individual cheque, round, lead or verified investment.
    const multi = afterSubject.match(/^宣布完成连续两轮融资，(?:半年内累计完成四轮，)?股东方包括([^，。；]{2,110}?)等机构，融资金额((?:近|超|约)?\d+(?:\.\d+)?(?:亿|万)元)。/);
    if (multi && title.includes(multi[2])) {
      const investors = parties(multi[1]).filter(n=>n!==subject);
      return {recipient:subject, stage:"连续两轮融资", amount:multi[2], investors,
        combined:true, proof:subject+multi[0]};
    }
    const closing = clause.match(/^(?:[（(](?:[\w.-]{1,24}|以下简称“公司”)[）)])?(?:近日)?(?:宣布|快速)完成([^。；]{2,78})[。；]/)?.[1]?.split(/，(?!融资金额)/)[0];
    if (!closing || !closing.includes("融资") || /累计|共计|历次|至今|多轮|合计|拟|计划|目标|估值|总额达|未完成/.test(closing)) return null;
    const stage = closing.match(/(?:Pre[- ]?)?[A-H]\d?\+?轮|天使轮|种子轮|战略(?=融资)/i)?.[0];
    const amounts = closing.match(/(?:接近|超过|近|超|约|逾|数)?(?:\d+(?:\.\d+)?|数)?(?:千万|百万|亿|万)(?:美元|港元|欧元|元(?:人民币)?)/g) || [];
    if (!stage && !amounts.length) return null;
    const proof = afterSubject.match(/[，。；]\s*(本轮融资(?:由|获得)[^。；]{2,168}[。；])/)?.[1] || "";
    // Do not join a later round or a second issuer in a multi-company report.
    const intervening = proof && afterSubject.slice(0,afterSubject.indexOf(proof)).split(/[。；]/).slice(1).join("");
    if (intervening && /(?:宣布完成|再获|领投|战略投资|分别完成|另一家)/.test(intervening)) return null;
    const matched = proof.match(/^本轮融资(?:由|获得)([^。；]+?)(?:(?:等(?:境内外)?机构)?(?:联合投资|联合领投|领投|参投)|等相关投资主体支持)(?:，天使轮股东([^。]+?)全部继续追加)?[。；]$/);
    const roles = proof.match(/^本轮融资由([^，。；]{2,54}?)领投，([^，。；]{2,60})跟投，老股东([^，。；]{2,60})追加投资。$/);
    const investors = matched ? [...parties(matched[1]), ...parties(matched[2])] : [];
    if (roles) {
      const group = roles.slice(1).map(names => parties(names.replace(/(资本|基金|创投)[和与]/g,"$1、")));
      if (group.every(names=>names.length)) {
        investors.push(...group.flat().map(n=>n.split("旗下").at(-1)).filter(Boolean));
      }
    }
    return { recipient: subject, stage: stage || (closing.includes("新一轮融资") ? "新一轮融资" : ""), amount: amounts.length === 1 ? amounts[0] : "", investors: [...new Set(investors)].filter(n=>n!==subject), proof };
  }
  function group(records) {
    const grouped = new Map();
    for (const record of records) {
      const data = disclosure(record);
      // Require the exact round, amount, recipient and publication day to merge
      // alternate releases. Don't merge by date, publisher or keywords alone.
      const key = data?.stage && data.amount && record.published_at
        ? JSON.stringify([data.recipient, data.stage, data.amount, record.published_at.slice(0,10)]) : record.id;
      let entry = grouped.get(key);
      if (!entry) {
        entry = { data, source: record, sources: [], events: new Set() };
        grouped.set(key, entry);
      }
      entry.sources.push(record);
      if (data?.investors.length > (entry.data?.investors.length || 0)) Object.assign(entry, {data, source: record});
      for (const id of record.funding_event_ids || []) entry.events.add(id);
    }
    return [...grouped.values()];
  }
  function investments(graph, name) {
    const names = new Map(graph.nodes.map(c => [c.id, name(c)])), keyed = new Map();
    for (const edge of graph.edges) {
      if (edge.predicate !== "invests_in" || !edge.event_id || edge.subject_id === edge.object_id ||
          !names.get(edge.subject_id) || !names.get(edge.object_id)) continue;
      const k = edge.event_id + "/" + edge.object_id;
      if (!keyed.has(k)) keyed.set(k, {edge, recipient:names.get(edge.object_id), investors:[]});
      const investors = keyed.get(k).investors;
      if (!investors.includes(names.get(edge.subject_id))) investors.push(names.get(edge.subject_id));
    }
    return [...keyed.values()];
  }
  const api = { disclosure, group, investments };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else global.BioAIFinance = api;
})(globalThis);
