# 公司资料、自动采集与投融资核对

2026 年 12 月 16 日，北京时间。统计取自日知正式数据库与公开 API。公司数、接入口数、目录标题数、带内容的原文数、核验事件数分别计算。

## 公司黄页

[黄页](https://bioai-rizhi.pages.dev/?lang=zh-CN#directory)保留 167 家在列公司，全部有官网和简介。本次补齐 34 家简介，细化 4 家关注方向，并更正 [Terray](https://www.terraytx.ai/) 与 [Tahoe](https://www.tahoelabs.ai/) 的主页。简介依据公司公开材料，不能用作对研发结果的独立验证。部分主页有访问限制，另有官方栏目、公告或其他公司公开材料支持基本资料。

黄页内 81 家至少有一个已成功运行的官网栏目或 RSS，30 家取得 YouTube 推送订阅确认，两者去重后共 89 家。余下 78 家未通过以上两类自动接入的验收。另有作为集团历史实体保留的 HUB Organoids，其 3 个可用来源计入全站入口，不单列进黄页。

## 自动更新

| 范围 | 实际结果 | 收录边界 |
|---|---|---|
| 155 个官网栏目 | 88 个通过真实页面回放，85 个通过生产采集 | 每个栏目单次读取目录页，最多保留 8 个同域条目，无日期保留空值 |
| 新增 RSS | 16 个试运行，15 个正式成功 | 2 个按目录方式收录。其余按相关性筛选，5 个此次未命中合适内容 |
| 官网列出的社交账号 | 165 个入口中 164 个有有效回链 | 30 个 YouTube 频道已确认订阅，74 个 LinkedIn 及 60 个 X 仅提供链接。Legend Biotech 的 LinkedIn 链接尾部有异常标点，保持待核 |
| 生产库采集 | 本批 100 个成功入口共写入 619 条原始记录 | 按公开视图去重后共 578 条，556 条为目录，22 条带有来源内容。来源内容可能是 RSS 摘要 |
| 全站官网及 RSS | 115 个完成过真实抓取并保持启用 | 在本批前已有 15 个。频道推送与学术 API 另计 |

67 个栏目暂未开启。41 个缺少稳定的同域文章卡片，14 个拒绝访问，7 个混有推广或工具链接，4 个受 robots 限制，1 个要求更长访问间隔。燃石医学新闻页返回 404，吉因加新闻页多次超时，药明生物新闻页与 RSS 返回 601。四个入口均已停止轮询并标为待复核，保留归属、失败记录和原始链接。旧的 Tahoe RSS 继续暂停。Europe PMC 在本次改动前出现超时，上次成功记录保留，仍按原定计划重试。

Cloudflare 在每小时第 7 分钟派发任务。已验证的新闻栏目和公司 RSS 采用每小时计划，31 个博客、投资者关系与出版栏目每 6 小时检查一次，分六组启动。每日摘要在北京时间 08:00 生成。目录、视频标题不会作为正文进入日报、论文摘要或自动核验事件。

[YouTube 官方推送](https://developers.google.com/youtube/data/guides/push_notifications)采用官方 hub 确认和签名校验，租期内自动续订。订阅确认与收到内容分开记录。本次 30 个频道取得五天租期，验收时收到的真实新视频为 0。回调只接受有效租期内唯一的匹配频道，核对签名、频道和视频标识，保存标题、日期及原始链接。未读取视频正文或评论。LinkedIn 需要相应的[组织帖子权限](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api?view=li-lms-2026-04)，X 需要可用的读取权限。官方回链不授予这些权限。

## 融资与关系图

[投融资](https://bioai-rizhi.pages.dev/?lang=zh-CN#hot/finance)可查 17 组核验披露及 18 个独立原始链接。其中 16 组列出具名投资方，共 111 条投资关系。另 1 组保留融资事件。6 条既有合作等关系保持原样。图谱用投资方、被投方和事件联合去重，联合投资不会重复加总轮次金额。未具名投资方、报道提及的财务顾问和承销商均未据此生成投资关系。公开事件须保留有效证据。投资机构作为图谱节点，不自动进入黄页。

- [百曜科技](https://bioai-rizhi.pages.dev/?lang=zh-CN#hot/finance?q=百曜科技)可查两组核验披露。12 月报道合并描述连续两轮，未拆分各轮金额、各轮出资方或单家出资额。
- [百奥几何](https://bioai-rizhi.pages.dev/?lang=zh-CN#hot/finance?q=百奥几何)可查 6 月战略融资与 10 月 A+ 轮，共 12 条投资关系。A 轮系列累计超过 1 亿美元，A+ 单轮金额未披露。上海生物医药基金及上海生物医药创新转化基金按原文名称分别保留。
- 另有 12 条仅来自官网目录的融资标题，放在页面下方独立折叠栏，可回到原文复核。无可靠发布日期时不纳入指定时间段，不据标题画投资连线。此前四篇不满足投资方证据的报道继续保留在核验范围外。

## 复核与维护

沿用 PostgreSQL 001–017。先按[上次目录清单](directory-sweep-2026-12-16.md)完成基础、重点公司、行业来源和目录导入。以下操作使用调用者持有的 PostgreSQL 事务，先在隔离库或回滚事务演练，遇到原值变化时保留已有审核。所有清单位于 docs/bootstrap。清单中 work 路径是采集时的本地存档标识，原始网页、运行目录、真实凭据与回调地址均不随代码发布。

1. 使用 scripts.import_profile_completion.import_profiles 补充简介与官网。scripts.configure_industry.import_industry 使用 bioai_extended_industry_rss_v1.json，禁止生成静态事件。清单 SHA-256 为 1d1b3f933c5562f7bf730da0b6cab0c38ee93e1be7000d4714c72ef60dcbb991。
2. 部署 Worker 并配置独立的 WEBSUB_SIGNING_KEY。通过 scripts.activate_monitors.activate 分别执行 social、sections。admin 保护的 POST /internal/youtube 每次处理最多 10 个到期频道，POST /internal/dispatch 派发到期抓取，日常调度自动执行。不要对外记录回调路径或订阅密钥。
3. 首次真实采集后检查任务和入口。scripts/schedule_section_slots.sql 对成功的 P1 栏目只错峰一次。scripts/pause_failed_monitors.sql 需两处绑定同一组已复核失败的 registry_key，保留审核日志，禁止对成功或正运行的栏目执行。网页模板或访问策略变动后需重新核对。
4. 在对应原文实际收录后执行 scripts.import_funding_relations 和 scripts.import_biogeometry_funding 各自的 import_relations。以清单校验值绑定 scripts/complete_reviewed_funding_candidates.sql，只处理唯一匹配的待审记录。无正文的目录标题保持独立。
5. 正式站验收包含双刊封面跳转、1440 与 390 像素宽度、公司页、频道状态、投资图与融资搜索、17 组事件的证据链接、MCP 查询。验收时 [诺禾致源](https://bioai-rizhi.pages.dev/?lang=zh-CN#company/novogene) 的公开页面与 MCP 均返回 8 条同源目录记录。新增内容通过数据库和 API 展示。
