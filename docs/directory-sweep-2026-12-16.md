# 日知公司库核查与复现

2026 年 12 月 16 日按公司原有稳定标识复核 135 个主体，新增 34 家，形成 169 条主体记录。公司黄页按 active 和 include_in_company_wall 展示 167 家，另保留 2 个历史主体。公司地区描述业务布局，不能推断股权或出资来源。

## 资料范围

- [公司增量](bootstrap/bioai_directory_sweep_v1.json) 收录 14 家国内公司、19 家海外公司和另列的耀速科技。耀速官网列有美国与上海地点。补充 90 家原有公司简介，保留 11 家公司更正前的资料。改名公司可以用旧名查询。MindRank 的错误中文名仅留在审计历史里。
- 栏目是 107 家公司官网链接的 84 个新闻页、29 个出版物入口、28 个博客和 14 个投资者关系入口。它们均已读到具体条目，仍可能随时变化。此批链接不自动采集。165 个社交主页候选默认待核验，不能自动发布。
- [新增订阅](bootstrap/bioai_industry_scan_rss_v1.json) 仅含百迈客、华大智造与 Quantum-Si。首批分别入库 1、4、1 篇行业原文。订阅使用现有每小时任务，来源没有更新或内容未通过主题筛选时可返回零篇。
- [融资清单](bootstrap/bioai_finance_sweep_v1.json) 是 7 家公司 8 篇历史报道或公告。记录按发表日归档，标记为单篇短摘和待审候选。分子之心相关报道的累计融资没有转成单轮金额。未录入投资边或已核验事件。
- 公司主题将官网披露的研究方向与已公开原文主题合并，用于查找相关公司。体外组织和器官芯片不会直接归入虚拟器官。原文主题仍按原文分类规则判断。

## 复现与变更保护

先运行现有数据库迁移，导入基础种子、focus supplement、既有行业来源与 Vitaura 补充清单。使用项目 Python 环境进行离线检查。

```sh
python scripts/import_directory_sweep.py
python scripts/import_finance_sweep.py
python scripts/configure_industry.py --manifest docs/bootstrap/bioai_industry_scan_rss_v1.json
```

以下导入仅供已配置目标数据库的维护人员使用。连接上下文成功退出后才提交。三个清单按文件名和校验和幂等，复跑不能重新开启已停用的订阅。导入器检测到已编辑的主体、已核验的旧名或重复融资出处时会停止。

```python
from pathlib import Path
from backend.db import connection
from scripts.import_directory_sweep import import_directory
from scripts.import_finance_sweep import import_sweep
from scripts.configure_industry import import_industry

with connection() as conn:
    import_directory(conn)
    import_sweep(conn)
    import_industry(Path('docs/bootstrap/bioai_industry_scan_rss_v1.json'), conn=conn)
```

仅在管理员核对官网回链、账号所有权和抓取条件后，才考虑验证社交账号。撤回来源时先停用采集并撤销来源验证，保留原始记录与审核历史。公司更正可按 audit_log 的变更前值复核，维持原有 slug 和历史事件引用。

本次完整复扫中 36 家的首页仍需复查，包括访问规则限制、网络或证书异常、前端动态渲染、名称匹配不足等情况。其中部分公司另有独立的官网资料可供核实。官网访问状态不说明公司是否仍在运营。
