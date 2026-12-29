# Changelog

本项目遵循语义化版本；日期为 Asia/Shanghai。

## [0.1.0] — 2026-12-29

首个公开版本（DSH 0.4 插件，零 npm 运行时依赖）。

### 新增
- **8 个智能体工具**：`patent_review`（端到端主入口）、`patent_parse`、`patent_search`、`patent_get`、`patent_expand`、`patent_compare`、`patent_report`、`patent_config`。
- **`/patent` 命令**：`review <path> [--offline] [--cutoff YYYY-MM-DD] [--out] [--published] [--allow-online]`、`status`、`runs`、`report`、`config [test]`、`help`；`--offline` 走 strict 零外网，命令不经过模型。
- **内嵌 skill `patent-review` + 系统提示路由段**：自动触发、cutoff 缺失先问、隐私规则、多子智能体按源分工协议、`seed_hits` JSON 格式。
- **解析**：`.txt/.md/.xml/.docx/.pdf`、文本、公开号；著录项/权利要求（独立/从属）/说明书抽取；`cutoff = min(优先权日, 申请日)`，缺失不默认今天并拦截检索（`needsInput` + `summaryText`）。
- **权要拆特征与检索式**：规则拆分 `F1..Fn` 保留原文；`features_json` 覆盖；生成 ≥4 组检索式（全要素/核心+分类号/单要素+分类号/英文或 `site:patents.google.com`/分类号扩展）；`queriesForSource` 按源与深度分配。
- **多源检索**：Google Patents（非官方 `/xhr/query` + 详情页）、官方 `web.search`、OpenAlex（NPL）、EPO OPS、USPTO、localCn 占位；并发、超时、重试退避、限速、缓存（24h 搜索/≥7d 详情）、错误降级；源关闭/未选择 0 请求；未配置凭据 0 请求。
- **过滤/排序**：公开日 < cutoff 合格；公开日 ≥ cutoff 剔除；公开日 unknown 单列；抵触申请（申请日 < cutoff 且公开日 ≥ cutoff）单列；**公开日 ≥ cutoff 但缺申请日 → `conflictUnknown`「抵触申请待确认」单列**（不冒充抵触申请、不并入现有技术）；同号/同族合并保留最早公开；确定性排序（标签→得分→公开日→公开号）；`patent_expand`。
- **逐字证据对照**：NFKC/空白归一化逐字子串命中 → 摘录 + 权项号/段落号/URL/抓取日 + 匹配类型；关键词部分命中标 `partial`（明确不构成公开结论）；未命中原样 `miss`；未取到原文 `unverified` 不填证据；X/Y/A 草稿标签（Y 要求主候选命中核心特征且缺失特征可由其他候选逐字补缺）。
- **报告**：`report.md`（A–G 节 + 免责声明 + 审计）、`candidates.json`、`matrix.json`、`queries.json`、`advice_draft.json`、`candidates.csv`、`audit.jsonl`、`manifest.json`（sha256/耗时/版本/源状态/隐私审计）。
- **设置页**：客户端 `settings.section`（「专利审查设置」）+ 同源 `POST /api/patent-review` 桥（state/save/reset/test/health）；源开关、多智能体、深度/隐私/并发/超时/限速、报告与候选、凭据只写不回显。配置自管于 `~/.dsh/patent-review/`（非 DSH 原生 Config/configForms）。
- **测试与冒烟**：`node --test test/*.test.mjs` 60 项（离线 mock，零外部依赖）；`node scripts/smoke.mjs` 离线端到端；`--online` 可选真实 Google Patents 详情 1 次。
- **文档**：`README.md`、`INSTALL.md`、`docs/DETAIL.md`、`locale/{zh-CN,en}.json`、`CHANGELOG.md`、`LICENSE`（MIT）。

### 修复（开发期）
- `decidePrivacySafe` 误把 `parsed` 当 options 传入 `decidePrivacy`，导致文件/文本输入被误判为无公开号而全部退化为 strict；改为传 `{ parsed, ... }`。
- `buildAdvice` 的 Y 候选在特征未显式带 `core` 时应默认前两项为核心；改为显式 `core` 优先、缺省取前两项，避免 Y 候选虚增。
- `service.review` 在 `needsInput` 拦截分支补充 `summaryText`（`/patent review` 与工具摘要可正确显示）。
- `review` 报告/结果/manifest 补全 `conflictUnknown`（B.1.1 节、摘要、candidates.json）。

### 已知限制
- Google Patents 为非官方网页接口，可能 503/限流/改版；EPO OPS/USPTO 为按文档尽力实现；CNIPA 数据与本地 CN 全量库未接入（`localCn` 占位）；BigQuery 等未接入。
- 设置页仅在 stub React 下验证注册与渲染树，**真实 DSH Web GUI 未实测**；自管配置非原生 Config。
- 证据仅逐字/关键词匹配，不做语义/等同/隐含公开/结合启示判断；A26.3/A26.4 不自动判定。
- 多子智能体仅提供协议与 `seed_hits` 输出，是否派由主智能体决定；`concurrency` 配置未实际限流并发。
- PDF 解析依赖 Python + `pypdf`（无后端时自动 skip，报错明确）；扫描件 PDF 需 OCR 后提供文本。
- 同族去重跨局可能不全；抵触申请仅日期规则线索，需人工核对。
