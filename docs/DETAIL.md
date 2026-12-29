# 专利审查助手（@local/dsh-patent-review）

> 仅供审查辅助草稿，不构成法律结论。所有检索结果、特征对照与建议必须由具备资格的审查员/代理人人工复核。

## 它做什么

1. **解析**：`patent_parse` 支持 `.txt/.md/.xml/.docx/.pdf`、直接粘贴文本或公开号；抽取申请号/公开号/申请日/优先权日/公开日/申请人/发明人/IPC/CPC/摘要/权利要求（独立/从属）/说明书。`cutoff = min(优先权日, 申请日)`；缺失时不默认今天、直接拦截检索并提示补充（`needsInput`）。未公开/无公开号/草稿默认 `strict`（本地零外网）。
2. **拆特征与检索式**：按分句/编号/分号/「其特征在于」拆分独立权利要求为 F1..Fn，保留原文；生成 ≥4 组检索式（全要素、核心+分类号、单要素+分类号、英文/site:patents.google.com、分类号扩展）。支持 `features_json` 人工精修覆盖。
3. **多源并发检索**：`patent_search` 对启用源并发查询（Google Patents、官方 web_search、OpenAlex、EPO OPS、USPTO、localCn 占位）；每源状态/耗时/命中数；缓存；关闭的源绝不发 HTTP；未配置凭据的源不发请求。
4. **过滤/排序/扩展**：公开日 < cutoff 才是现有技术；公开日 ≥ cutoff 剔除；公开日 unknown 单列；抵触申请（申请日 < cutoff 且公开日 ≥ cutoff）单列、不参与 X/Y；公开日 ≥ cutoff 但缺申请日单列为「抵触申请待确认」（`conflictUnknown`）；同族/同号去重保留最早公开；确定性排序；`patent_expand` 取同族/引证/相似。
5. **证据对照与报告**：`patent_review` 端到端生成 A–G 报告（含 B.1 抵触申请、B.1.1 抵触申请待确认、B.2 公开日 unknown、F 审计）、`candidates.json`、`matrix.json`、`queries.json`、`manifest.json`、`candidates.csv`、`advice_draft.json`、`audit.jsonl`。证据必须是候选权要/说明书/摘要的逐字子串（NFKC/空白归一化后）；仅关键词部分重合标「部分」；未命中/未取到原文标「未命中/未核验」，不编造。
6. **自动触发**：内嵌 `patent-review` skill、系统提示短规则、`/patent review <path> --offline` 命令（不经过模型）。
7. **设置页**：设置对话框左侧「专利审查设置」（`settings.section`）→ 搜索源开关、多子智能体并行、检索深度、隐私模式、并发/超时/限速、报告目录、凭据（只写不回显）、测试全部源。**当前为插件自管配置（`~/.dsh/patent-review/`）+ 同源桥 `/api/patent-review`，不是 DSH 原生 Config/configForms；真实 GUI 尚未实测（仅 stub 渲染测试）。**

## 默认数据源

| 源 | 默认 | 说明 |
|---|---|---|
| `webSearch` | 开 | 调用 DSH 官方 `web.search`（若当前 profile 无可用 provider 则 `not_configured`）；也可由主智能体先 `web_search` 后把结果作为 `seed_hits` 传入 |
| `googlePatents` | 开 | 免 key；`/xhr/query` 检索 + `/patent/<号>/zh` 详情；低频、限速、缓存、退避重试；非官方接口，可能 503/限流/改版 |
| `epoOps` | 关 | 需 `EPO_OPS_KEY`/`EPO_OPS_SECRET` 或设置页凭据；未配置返回 `not_configured`；题录级、不含 CN 全文 |
| `uspto` | 关 | 需 `USPTO_API_KEY`；未配置返回 `not_configured` |
| `openAlex` | 开 | NPL 论文线索；免 key（共享日额度），可选 `OPENALEX_KEY`；401/403/429 降级 |
| `localCn` | 关 | 占位：本地 CN 全量库/CNIPA 数据未接入；返回 `not_available`，不联网 |

## 工具

`patent_review`（主入口）、`patent_parse`、`patent_search`、`patent_get`、`patent_expand`、`patent_compare`、`patent_report`、`patent_config`。

## 多子智能体并行（默认开）

配置 `multiAgent = {enabled:true, maxAgents:4, mode:'bySource'}`。满足 `enabled && 已启用且已配置源 ≥ 2 && searchDepth != 'fast' && 当前不是子智能体` 时，主智能体按源派 2–4 个子智能体（googlePatents / webSearch / openAlex / epoOps，仅启用且已配置的源）各自调用 `patent_search`，把命中的 `seed_hits` 以 JSON 回传；主智能体汇总后调用 `patent_review` 做去重/对照/报告。子智能体只做一路，不派孙。插件内部 `patent_search` 仍并发扇出保底。`seed_hits` 格式见 README §6。

## 隐私

- `strict`：代码层白名单，仅本地解析 + 本地缓存/`localCn`（占位）/调用方传入的 `seed_hits`；外呼请求数 = 0。对 review/compare/parse、search/get/expand、config test 全部生效（search 只读缓存+webSearch 跳过；get/expand 只读缓存、未命中 CACHE_MISS；strict 下 refresh=true 触发 PRIVACY_VIOLATION；test 不探测）。
- `standard`：只发送派生检索词/分类号/公开号，绝不把权利要求或说明书全文放进外部检索 query；每次外呼记入 `audit.jsonl`（URL 中 key 参数脱敏）。
- `auto`：无公开号/公开日缺失（仅正文或文件名提到公开号不算已公开证明；显式 publication_number 输入除外）/草稿关键词/公开日晚于今天 → `strict`；已公开 → `standard`。残余风险：正文同时含公开号与早于今天的公开日仍可能被判 standard，未公开稿请显式 strict/offline。
- `strict` 不等于「主模型本地」：普通会话中模型仍可能看到附件内容与工具返回；未公开申请建议用 `/patent review <path> --offline` 命令通道，不经过模型。
- 凭据存 `~/.dsh/patent-review/credentials.json`（0600）或环境变量；只写不回显、不写报告/日志/缓存（测试覆盖）。

## 已知限制

- Google Patents XHR/详情页是非官方网页接口，可能 503、限流或改版；本插件只做单件、低频、按需取件。直连不通时需给 DSH 进程配代理（Node 24 可用 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`）。
- `localCn` 仅占位，无本地 CN 全量库时 strict/离线通常无对比文件候选（不自动降级在线）；CNIPA 官方数据、BigQuery 未接入。
- 同族识别基于族字段/号码前缀/详情页 Family 链接，跨局同族可能识别不全；保留最早公开。
- 证据对照只做逐字/归一化空白匹配与关键词部分命中；不做语义/等同/隐含公开/结合启示判断；`partial` 不是公开结论；A26.3/A26.4 不自动判定。
- 标准模式下未做 CNIPA 权威库核验；法律状态以 CNIPA 登记/公报为准。
- EPO OPS/USPTO 为按官方接口文档的尽力实现，无凭据不联网；个人邮箱注册的 OPS key 可能被拒；未做付费额度统计。
- 设置页真实 GUI 未实测；`concurrency` 已接入 `patent_review` 源间 mapLimit 限流（1–8；单源查询顺序执行）。Google 关键词查询遇 503 反自动化 HTML 会本次运行熔断（blocked），失败/重试尝试均计入外呼审计。详情页公开日优先 citation_publication_date/itemprop=publicationDate（DC.date 仅兜底），priority/filing 从 meta/itemprop 解析。
- 抵触申请按「同国、申请日 < 本申请申请日、公开日 ≥ 本申请申请日」判定（缺本申请申请日时以 cutoff 近似并标注日期来源；缺申请日晚公开列 conflictUnknown；他国不混入）。`patent_compare` 强制 cutoff 过滤候选，缺 cutoff 返回 needsInput 且 0 外呼、不输出 X/Y。
- 证据命中=精确逐字或 NFKC/空白折叠归一化；仅大小写/去空白归一化后一致者降为「部分（归一化命中）」，不计入 X/Y；Y 的 50% 门槛只按 hit 计；quote 窗口以命中 span 为中心且必须包含完整特征（长特征全文保留）。
- 安全：报告/CSV 转义外部文本；`patent_report` 限制在报告根目录或本插件生成的报告目录，拒绝 case_id 穿越，export/out_dir 不覆盖既有文件；`pythonPath` 仅允许存在的 Python 解释器绝对路径；凭据/错误/日志经 redactSecrets 脱敏；auto 模式不再因正文引用公开号或文件名含公开号就判 standard（需显式 publication_number 或有公开日）；`allow_online:true` 是显式 override，但配置 privacyMode=strict 不可绕过。bridge 额外校验 Origin/Sec-Fetch-Site/Content-Type（带浏览器头时）。
- 工具 schema `features_json`/`seed_hits` 为 string | array<object> | object；`---SEED_HITS_JSON---` 的 status 按源聚合（ok/partial/error/blocked/timeout/disabled…）并带失败源 note；`sources:[]` 视为 0 源；seed 未提供 fetchedAt 时证据/报告不写当前时间。
- PDF 解析依赖 Python + `pypdf`（可用 `pythonPath`/`DSH_PATENT_PYTHON`）；无后端时报错明确、测试自动 skip；扫描件需 OCR。
- 测试 fixtures 为合成数据，仅用于离线确定性测试；真实联网仅做过 1 次 Google Patents 详情冒烟（2026-12-29，成功）。
