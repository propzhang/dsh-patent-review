# 专利审查助手（@local/dsh-patent-review）v0.1.2

> 仅供审查辅助草稿，不构成法律结论。所有检索结果、特征对照与建议必须由具备资格的审查员/代理人人工复核。

## 它做什么

1. **解析**：`patent_parse` 支持 `.txt/.md/.xml/.docx/.pdf`、直接粘贴文本或公开号；抽取申请号/公开号/申请日/优先权日/公开日/申请人/发明人/IPC/CPC/摘要/权利要求（独立/从属）/说明书。`cutoff = min(优先权日, 申请日)`；缺失时不默认今天、直接拦截检索并提示补充（`needsInput`）。未公开/无公开号/草稿默认 `strict`（本地零外网）。
2. **CNIPA PDF 版式组装**（v0.1.2）：`extractPdfText` 返回逐页文本 `pages`，`assemblePdfPages(pages)` 按页脚签名/封面标记分类 `cover`/`claims`/`description`/`drawings` 页（页类型记 `pageTypes`），只从签名行自底向上剥离严格 CNIPA 页脚（不误删正文数字/CN 引用），解析封面 `(NN)` 著录项块（`10`/`43` 公开号与公开日、`21` 申请号、`22` 申请日、`30` 优先权日、`51` IPC、`54` 标题、`57` 摘要、`71` 申请人、`72` 发明人），权利要求/摘要断行归并、说明书保留清理后换行；`source.pdf` 记录 `layout`/`pageCount`/`pageTypes`/`sections`/`fields`/`rawChars`/`assembledChars`（`rawChars`/`rawHash` 仍基于原始提取文本）。非 CNIPA 版式回退 `layout:"generic-fallback"` 并带 warning（解析结果不变）；`DESC_END` 移除「附图说明」，说明书不再在「附图说明」处截断 `具体实施方式`。公开号来源记 `pdf-cover`/`pdf-footer`（不再因文件名回退 strict）；文件名-only 仍 strict、无公开日仍 strict、未来公开日仍 strict。真实样本 CN122885145A 验证：10 项权项、独立 1/8/9/10、说明书 20,381 字、公开日 2026-10-09、`auto→standard`。
3. **拆特征、关键词与检索式**：`FEATURE_RULES_VERSION='features-2026.12.2'`。规则特征先归并 PDF 断行，只按 `；;`/`。`/显式编号（`（1）`、`①`、`步骤1`/`S1`、`第一步`）/「其特征在于」切分独立权利要求为 `F1..Fn`，保留原文；裸换行不作步骤分隔，仅全文无显式边界时才退回逗号/顿号；默认 `max=24`，超 200 字特征保留整句并 warning；截断不静默（`featuresTruncated`/`featuresDropped`/`featureWarnings` 进 `manifest`/warnings；`features_json` 上限 30 项同样告警）。生成 ≥4 组检索式（全要素、核心+分类号、单要素+分类号、英文/`site:patents.google.com`、分类号扩展）。支持 `features_json` 人工精修覆盖：`keywords` 视为人工词（`keywordsManual`；别名 `keywords_zh`/`keywordsManual`/`keywords_manual`），自动词进 `keywordsAuto`；人工词存在时**只以人工词为覆盖率分母**，自动词仅供检索式扩展，不追加进覆盖率分母；回传 `keywordsSource:'auto'` 的特征仍按自动词处理。自动关键词清洗：不按单字切分、去泛词、不截前后 4 字，上限中文 10/英文 12。`features_json` 示例见 README §4.2。
4. **多源并发检索**：`patent_search` 对启用源并发查询（Google Patents、官方 web_search、OpenAlex、EPO OPS、USPTO、localCn 占位）；每源状态/耗时/命中数；缓存；关闭的源绝不发 HTTP；未配置凭据的源不发请求。外呼统一经插件 transport（见「网络代理」）。
5. **过滤/排序/扩展**：公开日 < cutoff 才是现有技术；公开日 ≥ cutoff 剔除；公开日 unknown 单列；抵触申请（申请日 < cutoff 且公开日 ≥ cutoff）单列、不参与 X/Y；公开日 ≥ cutoff 但缺申请日单列为「抵触申请待确认」（`conflictUnknown`）；同族/同号去重保留最早公开；确定性排序；`patent_expand` 取同族/引证/相似。
6. **详情候选分层与回退**（v0.1.2）：取详情/证据对照的候选按 `detailTierOf` 分层——tier0 已有 seed 全文（`claims`/`descriptionText`/`fullText`，零外呼）→ tier1 有公开号且 `googlePatents` 启用（可在线抓取/复用本地缓存）→ tier2 无公开号/NPL/源关闭。tier0 先占名额，tier1 随后按得分；tier2 只在名额仍有剩余时补位并标「未核验」，**绝不挤占可取证名额**。tier1 取详情失败（429/503/超时/解析失败/熔断）记审计并回退下一候选；候选尝试上限 `2 × detailTopN`；Google 熔断（`PROVIDER_BLOCKED`/`HTTP_503_ANTIBOT`/`blocked`）立即停止后续详情尝试；`strict`/离线仍可复用本地详情缓存、零外呼。
7. **证据对照与 X/Y/A 口径**：`hit` 必须是候选权要/说明书/摘要中的**逐字子串**（精确或 NFKC/空白折叠归一化；仅大小写/去空白归一化后一致者降为 `partial`（归一化命中），不计入 X/Y）。**关键词部分命中**：中文正文只比中文池、英文正文只比英文池（缺池回退到另一非空池，**不合并两池作分母**），门槛仍为 ≥2 个关键词且覆盖率 ≥50%，标 `partial` 但**仅为线索**——不计入 `hitCoverage`、Y 的 50% 门槛或 X；**A 类不再由加权 `coverage`（含 partial）触发**，仅凭逐字命中 ≥1 或 `hitCoverage ≥ 0.3`。`miss` 也保留 `keywordCoverage`/`matchedKeywords`/`missingKeywords`/`keywordDetail`。摘要/建议区分「已对照 N 篇全文」与「未取到原文/未做详情对照 M 篇（未核验）」。不做语义/等同/隐含公开/结合启示判断。
8. **多独立权利要求提示**（v0.1.2）：`target`/`manifest` 增 `independentClaimCount`/`independentClaims`（`{no, analyzed}`）/`analyzedClaimNos`/`unanalyzedIndependentClaims`；检测到多项独立权利要求时 warnings 与报告 D.3 明示「检测到 N 项独立权利要求，仅自动分析权利要求 1；其余需人工补充」。仍只自动分析第一项独立权利要求（通常为权利要求 1），从属项亦未自动分析。
9. **报告**：`patent_review` 端到端生成 A–G 报告（含 B.1 抵触申请、B.1.1 抵触申请待确认、B.2 公开日 unknown、C.2b 关键词线索、D.3 多独权提示、F 审计）、`candidates.json`、`matrix.json`、`queries.json`、`manifest.json`、`candidates.csv`、`matrix.csv`、`advice_draft.json`、`audit.jsonl`。证据必须是候选权要/说明书/摘要的逐字子串（NFKC/空白归一化后）；仅关键词部分重合标「部分」；未命中/未取到原文标「未命中/未核验」，不编造。
10. **自动触发**：内嵌 `patent-review` skill、系统提示短规则、`/patent review <path> --offline` 命令（不经过模型）。
11. **设置页**：设置对话框左侧「专利审查设置」（`settings.section`）→ 搜索源开关、**网络代理（含测试代理）**、多子智能体并行、检索深度、隐私模式、并发/超时/限速、报告目录、凭据（只写不回显）、测试全部源。**当前为插件自管配置（`~/.dsh/patent-review/`）+ 同源桥 `/api/patent-review`，不是 DSH 原生 Config/configForms；真实 GUI 尚未自动化点击验证（仅 stub 渲染 + 桥/服务单测）。**

## 网络代理 / transport（v0.1.2）

- **配置**：`proxy = { mode: 'auto' | 'manual' | 'off', url, noProxy }`，默认 `auto`；存 `config.json` 的 `proxy` 块（旧配置自动补默认）；`patent_config` 的 `patch` 可含 `proxy`；设置页「网络代理」卡片可改模式/手动地址/不走代理/代理用户名密码/清除凭据/查看当前路由，并有「测试代理」按钮。
- **解析顺序**（`lib/proxy.js` `createHttpTransport`，仅在真正外呼时惰性解析、按请求路由）：
  - `auto`：环境变量 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（大小写不敏感，取第一个非空；`NO_PROXY`/`NOPROXY` 并入不走代理列表）→ Windows 当前用户系统代理注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`（`ProxyEnable`/`ProxyServer`/`ProxyOverride`；`ProxyServer` 支持 `host:port` 与 `http=…;https=…`，Windows 查询用隐藏 `reg.exe` 3s 超时、失败降级直连、结果缓存 45s）→ 直连。
  - `manual`：仅接受 `http://`/`https://` 代理地址；拒绝 SOCKS、拒绝内嵌 username/password、拒绝 `#`；空地址视为直连。
  - `off`：始终直连。
- **fail-closed**：系统代理为 SOCKS、检测到 PAC（`AutoConfigURL`）但没有显式代理地址、环境变量代理不受支持、`manual` 地址非法、或需要代理但无法加载 `undici` 时，返回 `PROXY_UNAVAILABLE` 并拒绝直连（不静默绕过）。PAC 自动配置脚本与 SOCKS 代理均不支持。
- **noProxy**：逗号/分号/空白分隔；支持精确主机、后缀（`.corp.local` 或 `corp.local`）、通配符 `*`/`?`、`:端口`、`<local>`；`localhost`/`*.localhost`、`127.0.0.0/8`、`::1` 始终绕过。
- **凭据**：代理用户名/密码写入 `credentials.json` 的 `proxy:{username,password}`（只写不回显；`clearCredentials:["proxy"]` 清除）；按请求以 Basic token 注入 `ProxyAgent`；公开配置/状态/描述/报告/审计/错误/日志只显示 `scheme://host:port`（`maskProxyUrl`），`redactSecrets` 额外拦截 URL userinfo 与 `Basic`/`Bearer` token。
- **传输实现**：`lib/http.js` 的 `fetchText` 支持 transport（`doFetch.__transport` 或显式 `transport`），尝试记录带 `via`/`proxyHost`/`source`。直连走 `globalThis.fetch`；代理时惰性加载 `undici`（先按包解析，再回退 Electron 内置 `resources/app.asar/dsh/node_modules/undici`），按「代理 URL + 认证 token」复用 1 个 `ProxyAgent`，每次请求以 `dispatcher` 注入并使用 **undici 同模块 `fetch`**；**不调用 `setGlobalDispatcher`**，不影响宿主直连行为。`undici` 是 profile/Electron 既有包，不是插件声明依赖；缺失且需要代理时 fail-closed。旧 agent 在配置变更或插件卸载（`dispose`）时关闭。
- **生效范围与热更新**：插件级配置，只影响本插件的外呼请求；保存后 transport 重建，**无需重启 DSH**；子智能体共用宿主 service 自动继承。宿主启动环境变量代理（`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`）在 `auto` 下直接生效（不再需要 `NODE_USE_ENV_PROXY=1`）。`off`、显式注入 `fetchImpl` 不叠加代理、不探测环境变量/注册表、不加载 undici。`strict`/离线零外呼、零代理探测、零 `reg.exe`、零 `ProxyAgent`。
- **测试代理**（设置页「测试代理」/`/patent test-proxy`/桥 `op=testProxy|proxy-test|proxyTest`/service `config action=testProxy|proxyTest|proxy-test`）：`privacyMode=strict` → `disabled`（0 请求）；`off`/自动无代理/手动空地址/注入 fetchImpl → `no_proxy`（0 请求）；有代理时最多 1 次 GET（OpenAlex 公共 works 端点，`retries:0`），返回任何 HTTP 响应即证明代理链路可达（`ok`；目标返回 503/429/403 等时 `target_blocked`），407 → `proxy_auth`，网络/解析失败 → `proxy_unreachable`；结果含 `via`/`proxyHost`/`errorCode`/`hint`/`requests`/`durationMs`，经脱敏。**注意：`patent_config` 工具当前 `action` 枚举只有 `get|set|reset|status|test`，未列 `testProxy`；代理测试走设置页/`/patent test-proxy`/桥注入。**
- **错误与审计字段**：`lib/http.js` 网络错误带稳定 `errorCode`（`NETWORK_PROXY`/`PROXY_UNREACHABLE`/`PROXY_AUTH`/`PROXY_UNAVAILABLE`/`NETWORK_TIMEOUT`/`UND_ERR_INVALID_ARG`/`CERT_ERROR` 或 `CERT_*`）、`causeCode`、`hint`；尝试记录/审计增 `via`/`proxyHost`/`source`/`routeErrorCode`。网络失败提示检查本机网络并到「设置→网络代理」；代理失败提示检查代理地址/认证/证书。确定性代理/认证/证书/参数错误不再做 3 次重试。`testConnection` 各源探针强制 `refresh:true`（避免缓存命中掩盖真实连通失败），结果补 `errorCode`/`via`/`proxyHost`/`hint`；Google Patents / EPO OPS / USPTO JSON 解析失败补 `attempts` 计数，使外呼请求数/审计与实际尝试一致。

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

配置 `multiAgent = {enabled:true, maxAgents:4, mode:'bySource'}`。满足 `enabled && 已启用且已配置源 ≥ 2 && searchDepth != 'fast' && 当前不是子智能体` 时，主智能体按源派 2–4 个子智能体（googlePatents / webSearch / openAlex / epoOps，仅启用且已配置的源）各自调用 `patent_search`，把命中的 `seed_hits` 以 JSON 回传；主智能体汇总后调用 `patent_review` 做去重/对照/报告。子智能体只做一路，不派孙；子智能体共用宿主 service，自动继承插件代理与配置。插件内部 `patent_search` 仍并发扇出保底。`seed_hits` 格式见 README §6。

## 隐私

- `strict`：代码层白名单，仅本地解析 + 本地缓存/`localCn`（占位）/调用方传入的 `seed_hits`；外呼请求数 = 0；零代理探测（不读环境变量/注册表、不调 `reg.exe`、不加载 undici、不建 `ProxyAgent`）。对 review/compare/parse、search/get/expand、config test/testProxy 全部生效（search 只读缓存+webSearch 跳过；get/expand 只读缓存、未命中 CACHE_MISS；strict 下 refresh=true 触发 PRIVACY_VIOLATION；test 不探测；testProxy 直接 `disabled`）。
- `standard`：只发送派生检索词/分类号/公开号，绝不把权利要求或说明书全文放进外部检索 query；每次外呼记入 `audit.jsonl`（URL 中 key 参数脱敏；含 `via`/`proxyHost` 路由信息）。
- `auto`：无公开号/公开日缺失（仅正文或文件名提到公开号不算已公开证明；显式 publication_number 输入除外）/公开号仅来自文件名（`publicationNumberSource='filename'`）/草稿关键词/公开日晚于今天 → `strict`；已公开（有公开号且公开日 ≤ 今天，含 CNIPA PDF 的 `pdf-cover`/`pdf-footer` 来源）→ `standard`。残余风险：正文同时含公开号与早于今天的公开日仍可能被判 standard，未公开稿请显式 strict/offline。
- `strict` 不等于「主模型本地」：普通会话中模型仍可能看到附件内容与工具返回；未公开申请建议用 `/patent review <path> --offline` 命令通道，不经过模型。
- 凭据存 `~/.dsh/patent-review/credentials.json`（0600）或环境变量（代理用户名/密码只存 credentials.json）；只写不回显、不写报告/日志/缓存（测试覆盖）。

## 报告文件与 CSV 列（v0.1.2）

- `report.md`：**C.2** 单元格显示关键词线索，如 `未命中（关键词 43%，3/7）`、`部分（关键词 75%，3/4：…）`、`部分（归一化命中，需人工确认）`；汇总行分列逐字覆盖率、关键词线索最高/平均、关键词部分数、未核验/已对照与标签；新增 **C.2b 关键词线索（非公开结论；不计入 X/Y；按候选语言分池）**（每候选最多 8 条特征，列覆盖率/命中词/缺失词/所在段）与图例说明；D.3 多独立权利要求提示；`advice.summary`/摘要区分已对照全文与未取到原文篇数。
- `candidates.csv`（25 列）：原 15 列不变——`rank,publicationNumber,title,applicant,publicationDate,applicationDate,priorityDate,source,score,coverage,hits,partials,adviceLabel,dateStatus,url`；追加 10 列——`detailAvailable,detailOrigin,fetchReason,hits,partials,keywordPartials,verbatimCoverage,keywordCoverageAvg,matchedKeywords,independentClaimNo`（`hits`/`partials` 出现两次且值相同；`matchedKeywords` 分号分隔；旧数据新列留空；公式注入前缀 `'` 中和）。
- `matrix.csv`（9 列）：`candidate,featureId,status,coverage,matchedKeywords,claimNo,paraNo,quote,url`，每候选×特征一行；`coverage` 为关键词覆盖率（0–1 小数），`quote`/`claimNo`/`paraNo` 取首条证据；纳入 `FILES`、`manifest.files` sha256 与报告导出。
- `manifest.json` 增 `featuresTruncated`/`featuresDropped`/`featureWarnings`、各特征的 `keywordsManual`/`keywordsAuto`/`keywordsSource` 等、`target.independentClaimCount`/`independentClaims`/`analyzedClaimNos`/`unanalyzedIndependentClaims`；报告打开方式：插件生成的是 Markdown，可用任意 Markdown 查看器打开，对外交付时由主智能体另行导出样式化 HTML+PDF 一起给（或让智能体转换）。

## 已知限制

- **PDF 版式**：组装针对 CNIPA 标准页脚版式；其它版式回退 `generic-fallback` 通用文本解析并 warning；仍依赖 Python + `pypdf`（可用 `pythonPath`/`DSH_PATENT_PYTHON`）；无后端时报错明确、测试自动 skip；扫描件需 OCR；CNIPA 全量库/OCR 未接入。
- **网络代理**：依赖 profile/Electron 既有 `undici`（非插件声明依赖），缺失且需要代理时 fail-closed `PROXY_UNAVAILABLE`；macOS/Linux 系统代理读取未实现（可用环境变量/手动/关闭）；Windows PAC 不支持并 fail-closed；SOCKS 不支持；零依赖 CONNECT 隧道/curl 兜底未做（P2）；代理只影响本插件外呼，`plugin_manager` 安装/升级访问 GitHub 仍依赖宿主/DSH 自身网络或系统代理。
- **多独立权利要求**：仍只自动分析权利要求 1（第一项独立权利要求），其余独立权利要求与全部从属权利要求需人工补充分析。
- Google Patents XHR/详情页是非官方网页接口，可能 503、限流或改版；本插件只做单件、低频、按需取件。
- `localCn` 仅占位，无本地 CN 全量库时 strict/离线通常无对比文件候选（不自动降级在线）；CNIPA 官方检索库、BigQuery 未接入。
- 同族识别基于族字段/号码前缀/详情页 Family 链接，跨局同族可能识别不全；保留最早公开。
- 证据对照只做逐字/归一化空白匹配与关键词部分命中（分池、人工词优先）；不做语义/等同/隐含公开/结合启示判断；`partial` 不是公开结论；关键词部分命中不进入 X/Y 门槛也不触发 A 类；A26.3/A26.4 不自动判定（只写「需人工复核/未自动判定」）。
- 标准模式下未做 CNIPA 权威库核验；法律状态以 CNIPA 登记/公报为准。
- EPO OPS/USPTO 为按官方接口文档的尽力实现，无凭据不联网；个人邮箱注册的 OPS key 可能被拒；未做付费额度统计；真实凭据未实测。
- 设置页真实 DSH Web GUI 尚未自动化点击验证（仅 stub 渲染 + 桥/服务单测）；`concurrency` 已接入 `patent_review` 源间 mapLimit 限流（1–8；单源查询顺序执行）。Google 关键词查询遇 503 反自动化 HTML 会本次运行熔断（blocked），失败/重试尝试均计入外呼审计。详情页公开日优先 citation_publication_date/itemprop=publicationDate（DC.date 仅兜底），priority/filing 从 meta/itemprop 解析。
- 抵触申请按「同国、申请日 < 本申请申请日、公开日 ≥ 本申请申请日」判定（缺本申请申请日时以 cutoff 近似并标注日期来源；缺申请日晚公开列 conflictUnknown；他国不混入）。`patent_compare` 强制 cutoff 过滤候选，缺 cutoff 返回 needsInput 且 0 外呼、不输出 X/Y。
- 证据命中=精确逐字或 NFKC/空白折叠归一化；仅大小写/去空白归一化后一致者降为「部分（归一化命中）」，不计入 X/Y；Y 的 50% 门槛只按 hit 计；A 类不由加权 partial 触发；quote 窗口以命中 span 为中心且必须包含完整特征（长特征全文保留）。
- 安全：报告/CSV 转义外部文本；`patent_report` 限制在报告根目录或本插件生成的报告目录，拒绝 case_id 穿越，export/out_dir 不覆盖既有文件；`pythonPath` 仅允许存在的 Python 解释器绝对路径；凭据/错误/日志经 redactSecrets 脱敏（含 URL userinfo、Basic/Bearer token）；auto 模式不再因正文引用公开号或文件名含公开号就判 standard（需显式 publication_number 或有公开日；文件名-only 仍 strict）；`allow_online:true` 是显式 override，但配置 privacyMode=strict 不可绕过。bridge 额外校验 Origin/Sec-Fetch-Site/Content-Type（带浏览器头时）；`testProxy` 桥响应经递归脱敏。
- 工具 schema `features_json`/`seed_hits` 为 string | array<object> | object；`---SEED_HITS_JSON---` 的 status 按源聚合（ok/partial/error/blocked/timeout/disabled…）并带失败源 note；`sources:[]` 视为 0 源；seed 未提供 fetchedAt 时证据/报告不写当前时间。
- 测试 fixtures 为合成数据，仅用于离线确定性测试（`cnipa-pages.json` 为合成页面）；真实 CNIPA PDF 样本 CN122885145A 的端到端验证（解析出 10 项权利要求、独立 1/8/9/10、说明书 20,381 字、公开日 2026-10-09）仅在样本存在的本机完成。v0.1.2 真实联网验证（2026-12-29，pc-beijing）：未设置代理环境变量时，插件 `auto` 自动读取 Windows 系统代理 `127.0.0.1:10808`；经 transport 访问 OpenAlex 曾获 HTTP 200（随后共享额度下 `testProxy` 返回目标 HTTP 429，状态 `target_blocked`，代理链路可达）；宿主内 `patent_search(sources:["googlePatents"])` 约 1 秒返回 HTTP 503 反自动化（`blocked`，非 `fetch failed`）；v0.1.1 的宿主直连约 32.8 秒超时问题已由代理路径消除。
