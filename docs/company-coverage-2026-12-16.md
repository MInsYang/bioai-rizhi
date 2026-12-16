# 2026-12-16 公司来源与融资复核

本轮以[上一批验收](monitoring-2026-12-16.md)后待接入的 78 家为固定名单，统计截至北京时间 21 时 16 分的生产结果。只接入免费公开渠道。所有数量均按公司标识、来源标识或披露事件去重。

## 公司覆盖

| 这 78 家的主要来源 | 公司数 | 本轮查到的内容 |
| --- | ---: | --- |
| 官网栏目、公开列表、RSS | 49 | 31 个 HTML 栏目、15 个 JSON 列表和 3 个订阅源，共 328 条目录记录 |
| 仅有 SEC 申报 | 12 | 另有 7 家同时接入官网和 SEC。19 家合计 152 条申报 |
| 仅有临床试验登记 | 4 | 康方、勃林格殷格翰、石药和强生创新制药，各 8 项登记 |
| 仅有开源软件发布 | 2 | Elix 和 GenBio AI 各 8 条版本记录，沿用实际发布日期 |
| 没有直接来源 | 11 | 继续匹配其他公司的公告标题，不计作直接接入 |

共 67 家取得 74 个可用直接来源。全站 167 家中，146 家有可查的自动采集记录或有效登记快照，另有 8 家仅有已确认的频道订阅，礼来和 Vertex 两家仅有轮询成功记录，尚无合格条目。沿用上一轮“成功轮询或频道已确认”的口径，覆盖从 89 家增至 156 家。30 个频道订阅有重合，仍需观察首次签名推送和续订。

78 家共使用 201 个核对过的名称和别名，在其他已验证公司来源的标题中匹配。相同链接仅保留最新版本，每家公司最多显示 12 条。验收时共 12 家有 25 条匹配，其中耀速科技仅有其他公告提及。公司页和 MCP 的 `title_watch` 单列这些结果，不据此建立关系。

## 直接来源与限制

- [SEC 披露接口](https://www.sec.gov/search-filings/edgar-application-programming-interfaces)使用发行人 CIK、名称和股票代码核对身份。显示申报表格、日期及原链接，不从表格代码推断融资。可查看[莫德纳](https://bioai-rizhi.pages.dev/#company/moderna)。
- [ClinicalTrials.gov](https://clinicaltrials.gov/data-api/how-download-study-records) 提供美国政府公开数据。依[使用条款](https://clinicaltrials.gov/terms-conditions)显示处理日、登记编号、简题、登记更新日、申办方和链接。仅匹配选定的主要申办方全名，快照超过 48 小时即隐藏。子公司主体保留原名，见[石药集团年报](https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0428/2026042803421.pdf#page=161)和[强生说明](https://www.jnj.com/privacy-center/en-us/privacy-statement)。登记不代表获批或合作。可查看[康方](https://bioai-rizhi.pages.dev/#company/akeso)。
- [Elix 官网公告](https://www.elix-inc.com/news/newsrelease/1470/)指向 kMoL 仓库，通过 [GitHub 公开发布接口](https://docs.github.com/en/rest/releases/releases#list-releases)读取稳定版本。GenBio AI 的 GitHub 入口在云端返回 403，已单独暂停。改用 [PyPI 项目信息](https://pypi.org/project/modelgenerator/)并核验项目名、作者和源仓库，使用首个未撤回文件的发布时间。只存版本元数据，不下载软件。查看 [Elix](https://bioai-rizhi.pages.dev/#company/elix) 和 [GenBio AI](https://bioai-rizhi.pages.dev/#company/genbio-ai)。
- 11 家仍待接入。百普赛斯、华大基因、金斯瑞、LabGenius、Ochre Bio 和 Terray 的官网访问或抓取规则受限。镁伽科技、水木分子、Rivercell 和耀速科技未找到有内容的稳定新闻入口。药明生物两处云端入口返回 601。燃石医学的官网栏目 404，保留 SEC。吉因加已恢复。
- 60 个 X、74 个 LinkedIn 账号已核对官网链接，未读取帖子。X 需要[开发者应用及用量额度](https://docs.x.com/x-api/getting-started/pricing)。LinkedIn 需要[社区管理应用审核](https://learn.microsoft.com/en-us/linkedin/marketing/community-management-app-review)以及具备对应组织角色的用户授权。个人登录不能批量授权第三方主页。未使用登录态、购买额度或绕过访问控制。

## 融资与原文

[融资页](https://bioai-rizhi.pages.dev/#hot/finance)现有 31 组披露、183 条具名投资关系。原来 12 条已逐条核实，得到 54 条关系。新增来源又核实两笔，[Enveda E 轮](https://enveda.com/news/enveda-raises-311-million/)有 15 家具名直接投资人，[无界进化天使轮](https://www.prnewswire.com/apac/zh/news-releases/-infevo-302787769.html)有 3 家。孵化方、未具名账户、管理方及主权基金均未据推测连边。

披露日不作交割日。费米子三笔采用原始披露年份 2019、2020、2022。Vivodyne 的累计种子金额不与此前融资相加，Somite 的前次金额不计入 AMD 战略投资。新增的分子之心 2024 年 A 轮仅存[新京报旁证](https://m.bjnews.com.cn/detail/1726205353168177.html)，原链接受限，待厘清与其他披露的重叠范围后再审。

## 部署与复核

- 已应用 PostgreSQL 018。Cloudflare 每小时第 7 分钟按到期时间派发，新增来源中 48 个每 6 小时检查、26 个每天检查。同域限速，任务有租约、重试及失败记录。实测一次手动派发 105 项，拆成两批，后续定时派发也已执行。
- `scripts/recover_company_indexes.py` 按清单摘要校验公司与来源。生产验收以启用、已核验、任务成功和实际记录为准。导入日志也保留了后续暂停的失败入口，不能仅用清单行数统计覆盖。复用生产数据库时按已记录的清单校验和幂等跳过。新环境必须先核对其自己的来源状态和原始记录。
- `scripts/import_verified_leads.py` 分批校验原始记录、标题、地址、复核清单及短引文。原始标题记录保持空正文，单篇证据不轮询。撤销证据来源会从公开视图撤下相应关系。未公开本地整页快照或后台凭据。
- 本轮已检查生产公司详情、来源列表、融资事件与证据、投资图谱、MCP、手机与桌面浏览。HTTP 接口、实际入库和推送确认分别验收。数据库备份包含 `company_title_watch`。如需回滚，应先停用本轮来源、保留审核与原始记录，再回退 Worker，避免老版本领取新适配器任务。
