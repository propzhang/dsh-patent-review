# Changelog

本项目遵循语义化版本；日期为 Asia/Shanghai。

## [0.1.2] — 2026-12-29

网络代理、CNIPA PDF 版式组装、特征/关键词/证据口径与多独立权利要求提示版本。测试 **135 pass / 0 fail**（新增 `test/proxy.test.mjs` 16 项、`test/pdf-assembly.test.mjs` 8 项、`test/evidence-keyword.test.mjs` 4 项、`test/report-keyword.test.mjs` 5 项、`test/v012-integration.test.mjs` 4 项，`test/features.test.mjs` 扩充 4 项；离线 mock 零外网，本机有真实 CNIPA PDF 样本与 pypdf 时端到端用例通过）。离线 `scripts/smoke.mjs` 输出 `SMOKE_OK`。

### Added
- **插件级网络代理**（`lib/proxy.js`，新增 transport）：配置 `proxy = { mode: 'auto' | 'manual' | 'off', url, noProxy }`，默认 `auto`。
  - `auto` 按「环境变量 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（大小写不敏感；`NO_PROXY`/`NOPROXY` 并入不走代理列表）→ Windows 当前用户系统代理注册表（`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 的 `ProxyEnable`/`ProxyServer`/`ProxyOverride`）→ 直连」惰性解析；Windows 查询用隐藏 `reg.exe`（3s 超时，失败降级直连），结果缓存 45s；PAC（`AutoConfigURL`）不支持且 fail-closed，SOCKS 拒绝并 fail-closed。
  - `manual` 仅接受 `http://`/`https://` 代理地址，拒绝 SOCKS 与内嵌用户名/密码（改用代理凭据）；`off` 始终直连。
  - 凭据写入 `credentials.json` 的 `proxy: { username, password }`（只写不回显，支持 `clearCredentials:["proxy"]`）；认证以 Basic token 按请求注入，不进入公开配置/状态/报告/日志/错误，代理地址对外只显示 `scheme://host:port`。
  - `noProxy` 支持逗号/分号/空白分隔，精确主机、后缀（`.corp.local`）、通配符 `*`/`?`、`:端口`、`<local>`；`localhost`/`*.localhost`、`127.0.0.0/8`、`::1` 始终绕过。
  - 通过按请求注入 undici `ProxyAgent`（`dispatcher`，同模块 `fetch`，不调用 `setGlobalDispatcher`）走代理；undici 从 profile 既有包解析并回退 Electron 内置 `resources/app.asar/dsh/node_modules/undici`；需要代理但 undici 缺失时 fail-closed `PROXY_UNAVAILABLE`，不静默直连。直连仍走 `globalThis.fetch`。
  - 运行时修改配置后热更新 transport 并关闭旧 agent，无需重启；子智能体共用宿主 service 自动继承代理；宿主启动环境变量代理（插件 `auto` 模式读取）继续生效；显式注入 `fetchImpl` 时不叠加代理、不探测环境变量/注册表/undici。
  - `strict`/离线零外呼、零代理探测、零 `reg.exe`、零 `ProxyAgent`；`off` 与显式注入 `fetchImpl` 不探测。
- **代理测试与诊断**：
  - 设置页新增「网络代理」卡片（模式/手动地址/不走代理/代理用户名密码/清除凭据/当前路由）与「测试代理」按钮；桥 `/api/patent-review` 新增 `op=testProxy|proxy-test|proxyTest`；新增 `/patent test-proxy` 命令（别名 `testproxy`）；`service.config` 接受 `action=testProxy|proxyTest|proxy-test`。
  - `testProxy`：`privacyMode=strict` 直接 `disabled`（0 请求）；`off`/自动解析不到代理/手动空地址/注入 fetchImpl 时 `no_proxy`（0 请求）；有代理时最多 1 次 GET（OpenAlex works 端点，`retries:0`），返回 `ok`/`target_blocked`（目标返回 HTTP 503/429/403 等但代理链路可达）/`proxy_auth`（407）/`proxy_unreachable`，含 `via`/`proxyHost`/`errorCode`/`hint`/`requests`/`durationMs`，结果脱敏。
  - `testConnection` 源探针强制 `refresh:true`，避免缓存命中掩盖真实连通失败；结果补 `errorCode`/`via`/`proxyHost`/`hint`。
  - `lib/http.js` 网络错误新增稳定的 `errorCode`（`NETWORK_PROXY`/`PROXY_UNREACHABLE`/`PROXY_AUTH`/`PROXY_UNAVAILABLE`/`NETWORK_TIMEOUT`/`UND_ERR_INVALID_ARG`/`CERT_ERROR` 或 `CERT_*`）、`causeCode`、`hint`，并写入尝试记录与审计的 `via`/`proxyHost`；网络失败提示到「设置→网络代理」，代理失败提示检查地址/认证/证书；确定性代理/认证/证书/参数错误不再做 3 次重试。
  - Google Patents / EPO OPS / USPTO 在 JSON 解析失败时补 `attempts` 计数，外呼请求数/审计与其它错误一致。
- **CNIPA PDF 版式组装**（`lib/parse.js`）：
  - 新增纯函数 `assemblePdfPages(pages)`：按页脚签名/封面标记分类 `cover`/`claims`/`description`/`drawings` 页；仅从签名行自底向上剥离严格 CNIPA 页脚（不误删正文数字/CN 引用）；解析封面 `(NN)` 块（`10`/`43` 公开号与公开日、`21` 申请号、`22` 申请日、`30` 优先权日、`51` IPC、`54` 标题、`57` 摘要、`71` 申请人、`72` 发明人）；权利要求与摘要断行归并、说明书保留清理后换行；声明 `description` 的结束标记移除「附图说明」，不再在「附图说明」处截断具体实施方式。
  - `extractPdfText` 返回 `{ text, pages, pageCount, parser }`；`.pdf` 解析结果 `source.pdf` 记录 `layout`/`pageCount`/`pageTypes`/`sections`/`fields`/`rawChars`/`assembledChars`（`rawChars`/`rawHash` 仍基于原始提取文本）。
  - 非 CNIPA 版式回退 `layout:'generic-fallback'` 并带 warning（原解析结果不变）；公开号来源记 `pdf-cover`/`pdf-footer`（不再因文件名回退 strict）；文件名-only 仍 strict、无公开日仍 strict、未来公开日仍 strict。
  - 真实样本 `CN122885145A` 验证：10 项权利要求、独立权利要求 1/8/9/10、说明书 20,381 字、公开日 2026-10-09、`auto` 判为 `standard`；合成英文 PDF 回退 `generic-fallback`。
- **特征拆分与关键词口径**（`lib/features.js`，`FEATURE_RULES_VERSION='features-2026.12.2'`）：
  - 规则特征先归并 PDF 断行，只按 `；;`/`。`/显式编号（`（1）`、`①`、`步骤1`/`S1`、`第一步`）/「其特征在于」切分；裸换行不再作为步骤分隔，仅在全文无显式边界时才退回逗号/顿号切分；默认 `max=24`，超过 200 字的特征保留整句并 warning，截断不静默（`featuresTruncated`/`featuresDropped`/`featureWarnings` 进入 `manifest` 与 `warnings`；`features_json` 上限 30 项同样显式告警）。
  - 关键词清洗：不按单字切分（保留「上/下/内/外/中/为/在/有」等完整词）、去除泛词、不把长词截成前 4/后 4 字碎片；自动关键词上限中文 10、英文 12。
  - `features_json` 人工关键词与自动关键词分离：`keywordsManual`/`keywordsAuto`/`keywordsSource`（及英文对应字段）；人工关键词存在时只以人工词作为覆盖率分母，自动词仅留在 `keywordsAuto` 供检索式扩展，不追加进覆盖率分母；回传 `keywordsSource:'auto'` 的规则特征不会被误升为人工词。
  - 中英文关键词分池：中文正文只比中文池、英文正文只比英文池，缺池才回退到另一非空池，不再合并两池作分母；`miss` 同样保留 `keywordCoverage`/`matchedKeywords`/`missingKeywords`/`keywordDetail`。
  - 证据与 X/Y 口径不变并更明确：`hit` 仍严格逐字/NFKC/空白归一化；关键词部分命中（门槛仍为 ≥2 个且覆盖率 ≥50%）只作线索，不计入 `hitCoverage`/X/Y 门槛；A 类不再由加权 `coverage`（含 partial）触发，仅凭逐字命中 ≥1 或 `hitCoverage ≥ 0.3`。
- **详情候选分层与回退**（`lib/service.js`/`lib/evidence.js`）：
  - `detailTierOf` 分层：tier0 已有 seed 全文（`claims`/`descriptionText`/`fullText`，零外呼）→ tier1 有公开号且 `googlePatents` 启用可抓/可复用缓存 → tier2 无公开号/NPL/源关闭；tier0 优先、其余按得分排序；tier2 只在名额仍有剩余时补位并标「未核验」，绝不挤占可取证名额。
  - tier1 取详情失败（429/503/超时/解析失败/熔断）记录审计并继续下一候选；抓取尝试上限 `2 × detailTopN`；Google 熔断（`PROVIDER_BLOCKED`/`HTTP_503_ANTIBOT`/`blocked`）立即停止后续详情尝试；`strict`/离线仍可复用本地详情缓存、零外呼。
- **多独立权利要求提示**：`target`/`manifest` 增 `independentClaimCount`/`independentClaims`/`analyzedClaimNos`/`unanalyzedIndependentClaims`；检测到多项独立权利要求时 `warnings` 与报告 D.3 明示「检测到 N 项独立权利要求，仅自动分析权利要求 1；其余需人工补充」。
- **报告与 CSV**：
  - `report.md` C.2 单元格显示关键词线索，如 `未命中（关键词 43%，3/7）`、`部分（关键词 75%，3/4：…）`；汇总行分列逐字覆盖率、关键词线索最高/平均、关键词部分数、未核验与已对照数；新增 **C.2b 关键词线索（非公开结论；不计入 X/Y；按候选语言分池）** 与图例说明；`summary`/`advice.summary` 区分「已对照 N 篇全文」与「未取到原文/未做详情对照 M 篇（未核验）」。
  - `candidates.csv` 扩到 25 列（原 15 列保持不变，追加 `detailAvailable`/`detailOrigin`/`fetchReason`/`hits`/`partials`/`keywordPartials`/`verbatimCoverage`/`keywordCoverageAvg`/`matchedKeywords`/`independentClaimNo`）；新增 `matrix.csv`（`candidate,featureId,status,coverage,matchedKeywords,claimNo,quote,paraNo,url`，9 列，每候选×特征一行），纳入 `FILES`、`manifest.files` 的 sha256 与报告导出。
- **测试**：新增 `test/proxy.test.mjs`（16 项：纯函数/transport/注册表/PAC/SOCKS/undici 缺失 fail-closed/错误码与不重试/JSON attempts/testConnection 刷新/testProxy/配置与凭据/bridge 脱敏/热更新/format/命令/client 源码）、`test/pdf-assembly.test.mjs`（8 项，含真实样本存在时端到端）、`test/evidence-keyword.test.mjs`（4 项，分池/partial 门槛/线索不计 X-Y/A/detailTierOf）、`test/report-keyword.test.mjs`（5 项，cellLabel/C.2b/兼容旧数据/CSV/matrixCsv）、`test/v012-integration.test.mjs`（4 项：多独权提示、报告关键词与 matrix.csv、tier0 优先、详情失败回退与 2N 上限）；`test/features.test.mjs` 扩充 4 项（PDF 断行、切分边界、截断告警、关键词清洗与人工/自动分离）。

### Changed
- 详情对照名额按 tier 分层消耗：seed 全文与可抓候选优先，tier2 仅补剩余名额；`candidates.csv` 保留旧列顺序并在尾部追加新列。
- 关键词覆盖率分母改为「按候选语言分池 + 人工词优先」；`partial` 仍是线索，`miss` 也输出覆盖率/命中/缺失词；报告 C.2 单元格与汇总行文案同步，`matrix.csv` 的 `coverage` 列输出关键词覆盖率。
- `patent_review` 摘要/建议文案区分已对照全文与未取到原文篇数；报告 A 节与 advice 同步展示关键词线索口径说明。
- `features_json` 回传特征的关键词来源语义收紧：`keywordsSource:'auto'` 的关键词仍按自动词处理。
- 版本统一 `0.1.2`（`package.json`/`PLUGIN_VERSION`/工具与桥默认/客户端 fallback）。

### Fixed
- 权 1 多步骤（如 CN122885145A 的 11 项：前序 + 10 步）不再因 PDF 断行/逗号切分丢失末步；超长特征不再被逗号碎切。
- 关键词不再被切成无意义的单字或前 4/后 4 字碎片；泛词不再进入自动关键词。
- 详情候选选择不再让无公开号/NPL/源关闭的 tier2 候选挤掉可取证候选名额；tier1 取详情失败不再直接浪费名额。
- PDF 说明书不再在「附图说明」处截断，`具体实施方式` 全文保留；CNIPA 页脚/全角空格/权项 `1 .` 等版式噪音被清理。
- 确定性的代理/认证/证书/参数错误不再做无意义重试；网络/代理错误带稳定 `errorCode`/`hint`/`via`/`proxyHost` 便于定位。
- `testConnection` 不再被缓存命中误报为连通成功。
- Google Patents / EPO OPS / USPTO 返回非 JSON 时外呼请求数/审计与实际尝试一致。
- 多项独立权利要求不再静默只分析权 1：`manifest`/warnings/报告 D.3 显式提示未分析的独立权利要求号。

### 已知限制（v0.1.2）
- PDF 组装针对 CNIPA 标准页脚版式；其它版式（无 `权利要求书/说明书 x/y 页` 页脚）回退 `generic-fallback` 通用文本解析并 warning；仍依赖 Python + `pypdf`，扫描件需 OCR；CNIPA 全量库/OCR 未接入。
- 代理依赖 profile 既有 `undici`（或 Electron 内置 undici），并非插件声明/自带依赖；缺失时需手动改配置为 `off`/直连，或补齐 undici；需要代理且无法加载时 fail-closed（`PROXY_UNAVAILABLE`）。未内置零依赖 CONNECT 隧道/curl 兜底（P2）。
- macOS/Linux 系统代理读取未实现（仅环境变量代理/手动/关闭）；Windows PAC 自动配置脚本不支持并 fail-closed；SOCKS 代理不支持。
- 多独立权利要求仍只自动分析权利要求 1（通常是第一项独立权利要求），其余独立权利要求与所有从属权利要求需人工补充分析。
- Google Patents 仍为非官方网页接口，可能 503/限流/改版并熔断；EPO OPS/USPTO 真实凭据仍未实测；`localCn` 仍为占位；设置页真实 DSH Web GUI 自动化点击验证仍有限（stub 渲染 + 桥/服务单测）；Windows 下 `credentials.json` 的 0600 不生效，依赖目录 ACL；`auto` 隐私模式对「正文同时含公开号与早于今天的公开日」的未公开稿仍可能误判 `standard`（未公开稿请显式 `strict`/`offline`）。

## [0.1.1] — 2026-12-29

安全、数据源与证据链加固版本。合并三路独立审计（pc-home / desktop-work / security）的 P0/P1 修复；**strict 语义、报告落盘与 auto 隐私判定有向后不兼容的收紧**。测试 **93 pass / 0 fail**（原 60 + audit-b 5 + audit 16 + desktop-fixes 2 + security 10，离线 mock 零外网）；离线 `scripts/smoke.mjs` 输出 `SMOKE_OK`。

### 安全 / 隐私（不兼容收紧）
- **strict 对所有入口强制生效**（security P0-1 / pc-home P0-1 / DW-P0-1）：`patent_search`/`patent_get`/`patent_expand`/`patent_compare`/`patent_review`/`patent_parse`/`patent_config test` 在 `privacyMode=strict` 或 `offline:true`/`privacy:"strict"` 下零外呼；search 只读缓存（webSearch 跳过、未命中 `no_results`），get/expand 只读缓存（未命中 `CACHE_MISS`，不抛笼统 503），`test` 不探测；strict 下 `refresh:true` 真实抛出 `PRIVACY_VIOLATION`；源适配器层加 privacy gate 防未来漏传。
- **提示词侧防误派**（DW-P0-1）：skill 与系统提示明确 strict/未公开/offline **禁止派子智能体**；只有主智能体明确告知公开 `standard` 时子智能体才可调 `patent_search`，否则回传 `strict_blocked` 且不外呼；动态路由文字带当前 `privacy` 模式。
- **auto 隐私误判修复**（security P0-2）：仅正文/文件名出现公开号、或缺少公开日（非显式 `publication_number` 输入）不再判 standard；文件名公开号按草稿处理；`allow_online:true` 仍是显式 override，但配置 `privacyMode=strict` 不可绕过。残余风险：正文同时给出公开号与早于今天的公开日仍可能 standard，未公开稿请显式 strict/offline。
- **报告与路径硬化**（security P0-3/P1-5）：`out_dir` 已存在且非空时写入新 `run-…` 子目录不覆盖；`patent_report` 仅允许报告根目录内或带本插件 `plugin.name` 的目录，`case_id` 拒绝 `..`/路径分隔符，export 到非空目录写新子目录且拒绝覆盖同名文件。
- **`pythonPath` 白名单**（security P1-4）：仅接受存在且 basename 为 Python 解释器的绝对路径；applyPatch、getConfig（手改 config.json 无效）、findPythonCandidates（含环境变量）均校验。
- **脱敏加强**（security P2-1/2）：`redactSecrets` 覆盖 JSON/camelCase/OAuth/short/bare `sk-`/`ck-`/`cs-`/`tok-`/URL `?key=`，并用于 web.search 异常、testConnection、sourceHealth、runtime-state、bridge/command 日志与错误回显。
- **设置桥纵深防御**（DW-P1-3）：`/api/patent-review` 在 DSH `/api` 认证之上，校验 Origin 若存在必须同源、`Sec-Fetch-Site` 必须 same-origin/none、带浏览器头时 Content-Type 必须 JSON；无头本机 CLI 调用保留（主要依赖 DSH 认证层）。
- **凭据输入框**加 `autoComplete='new-password'`（security P2-5）；`package.json files` 补 `CHANGELOG.md`。

### 数据源 / 报告 / 证据链
- **报告转义**（pc-home P0-2）：`esc()` 转义 `& < > "`、`|`、换行，覆盖 A–G 全部外部字段（标题/申请人/摘录/URL/报错/seed）；CSV 中和公式注入前缀；`matrix.json`/`candidates.json` 保留原文供核对。
- **Google 503 反自动化熔断**（pc-home P0-3）：识别 503 或 200 HTML 反自动化页后本次运行对该源熔断（不重试、不跑剩余检索式，后续标 `blocked`/`skipped`），`sourceStatus` 标 `blocked` 并提示改用官方 web_search/OpenAlex+`seed_hits` 或稍后重试；冷却/新实例可恢复；详情同样熔断。
- **外呼审计按实际尝试计数**（pc-home P1-8 / security P2-3）：`requests`/`outboundRequests` = 实际 HTTP 尝试数（含失败/重试/目标详情/候选详情/compare/EPO OAuth token 请求），与 audit 逐条对应；`http.js` 所有错误（HTTP/超时/网络）挂 `attempts`；`queries.json` 记录 `tries`、blocked 状态。
- **quote 窗口包含命中特征**（pc-home P0-4）：证据摘录以命中 span 为中心（320–600 字，含完整特征；超长特征全文保留），支持归一化命中映射回原文字符；去掉报告 500 字二次截断。
- **抵触申请基准日与法域**（pc-home P1-5）：改为「同国、申请日 < 本申请申请日、公开日 ≥ 本申请申请日」；申请日优先取本申请申请日，缺省时回退 cutoff 并在 `dateContext`/报告标注；缺申请日晚公开列 `conflictUnknown`；他国不混入本国抵触；目标自身不参与。报告 B.1/日期上下文文案同步。
- **`patent_compare` 日期过滤**（pc-home P1-6）：缺 cutoff 返回 `needsInput`、0 外呼、不输出 X/Y；有 cutoff 时按候选详情公开日/申请日过滤，公开日 ≥ cutoff、unknown、抵触申请、待审自身 `dateEligible:false` 不参与 X/Y，行内给 `dateStatus`/`dateReason`，并输出 compare 的 `outboundRequests/outboundAudit`。
- **缺 cutoff 先询问、0 外呼**（pc-home P1-7）：`review` 在抓目标详情前预检 cutoff，缺失立即 needsInput（0 请求）；已有 cutoff 且仅公开号输入时 standard 才抓目标详情，strict 不抓。公开号+cutoff+文本/features 仍可用。
- **HTML 详情日期**（pc-home P1-9）：公开日优先 `citation_publication_date` → `itemprop=publicationDate` → 限定 scheme 的 DC.date → 无 citation 时 DC.date 兜底；解析 `citation_priority_date`/`citation_filing_date`/`itemprop=priorityDate/filingDate`；`mergeTargetDetail` 补优先权日/申请日并记录来源。真实 XHR 公开日 2024-09-06/优先权日与申请日 2022-12-02 由 fixture `gp-real-meta.html` 验证（本次真实详情页 503 未能重抓）。
- **归一化口径**（pc-home P1-10）：`hit` = 精确逐字或 NFKC/空白折叠归一化（大小写保留）；仅大小写或去空白归一化一致降为 `partial`（`kind:"normalized"`、`normalizedOnly:true`、note 不计入 X/Y）；summary 增 `exactHits/normalizedHits/normalizedOnly/hitCoverage`；报告/格式文案与图例同步。
- **Y 判定收紧**：50% 门槛只按逐字 hit（含空白归一化）计，关键词 partial 不计入；`yCandidates` 增 `weightedCoverage/partialFeatures` 与说明。
- **`sources:[]`** 视为 0 源（仅 undefined/null/`auto` 表示全部启用）；**`seed_hits` 无 fetchedAt** 不再写当前时间（`origin:'seed'`、`fetchedAtProvided:false`，报告标「seed（未提供抓取日）」）；**`concurrency`** 接入 review 源间 `mapLimit`（1–8，1 时串行）；`parseGoogleXhr` 支持真实 `family_metadata`（对象/数组/字符串），并如实注明真实 XHR 无 IPC/CPC；OPS 命名空间（`@country/@doc-number/@kind`、`ops:*:date`）与 USPTO `publicationBag/applicationStatusBag` 兼容。
- **工具契约**（DW-P1-1/2）：`features_json`/`seed_hits` schema 改 `oneOf: string | array<object> | object`；`---SEED_HITS_JSON---` 的 `status` 按源聚合最差（ok/partial/error/blocked/timeout/disabled/not_configured…）并带失败源 `note`。
- **版本**：`package.json`/`PLUGIN_VERSION`/工具与桥默认/客户端 fallback 统一 `0.1.1`；README/INSTALL/docs 同步。

### 测试
- 新增 `test/audit-b.test.mjs`（5 项）、`test/audit.test.mjs`（16 项）、`test/desktop-fixes.test.mjs`（2 项）、`test/security.test.mjs`（10 项）；`test/helpers/mock.mjs` 支持自定义失败 body/content-type、并发计数、新增详情 fixture（`gp-D4.html`/`gp-real-meta.html`）；`sources.test`/`evidence.test`/`plugin.test` 相关断言随新行为更新（版本号、失败尝试计数、`requests` 语义、归一化降级、抵触申请日期基准、缺 cutoff 零外呼）。
- 真实联网验证见交付报告 `patent-review-plugin-v0.1.1-fix-20261229.md`（本次 Google 详情/关键词 503，未重抓；公开号 XHR 记录与熔断行为如实记录）。

### 已知限制（v0.1.1）
- Google Patents 关键词/详情仍可能被 503 反自动化拦截并熔断；真实详情页本次未重抓，详情日期依赖 meta/itemprop 解析与合成 fixture。
- EPO OPS / USPTO 仅 mock 验证（解析器已兼容命名空间/字段，但真实凭据未实测）；`localCn` 仍为占位。
- Windows 下 `credentials.json` 的 0600 不生效，依赖目录 ACL；设置页真实 GUI 未自动化验证（仅 stub 渲染 + 桥单测）；真实多子智能体端到端未跑。
- auto 模式对「正文同时含公开号与早于今天的公开日」的未公开稿仍可能误判 standard（建议显式 strict/offline，或使用 `/patent review --offline`）。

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
