# 专利审查助手（@local/dsh-patent-review）

DeepSeek Harness（DSH）0.4 插件：对一份待审专利做**本地解析 → 拆独立权利要求特征 → 生成 ≥4 组检索式 → 多源并发检索/多子智能体按源分工 → cutoff 硬过滤/同族去重/抵触申请单列 → 逐字证据对照 → A–G 审查辅助报告草稿**。

> **免责声明**：本插件输出仅供审查辅助草稿，**不构成法律结论**。所有检索结果、特征对照、X/Y/A 线索与建议均须由具备资格的审查员/代理人人工复核；文献原文与法律状态以官方公报/登记簿为准。插件不自动判定 A26.3 充分公开、A26.4 清楚性/支持，也不输出「具备新颖性/创造性」「应当授权/驳回」等结论。

- 仓库：<https://github.com/propzhang/dsh-patent-review>
- 版本：v0.1.2（2026-12-29）
- 运行环境：DSH `^0.4.0-rc.1`，Node.js ≥ 22；**零 npm 运行时依赖**（只用 Node 内置模块；客户端只用浏览器模块表里的 `react`）
- 许可证：MIT

---

## 1. 功能一览

| 能力 | 说明 |
|---|---|
| 本地解析 `patent_parse` | `.txt/.md/.xml/.docx/.pdf`、直接粘贴文本或公开号；抽取申请号/公开号/申请日/优先权日/公开日/申请人/发明人/IPC/CPC/摘要/权利要求（独立/从属）/说明书；`cutoff = min(优先权日, 申请日)`。缺申请日/优先权日**不默认今天**，明确返回 `cutoff.missing` 并拦截检索（`needsInput`）。**CNIPA PDF 版式组装**：识别封面/权利要求书/说明书/说明书附图页，剥离页脚签名，解析封面 `(NN)` 著录项，权要/摘要断行归并、说明书保留段落换行；非 CNIPA 版式回退 `generic-fallback` 并 warning；真实样本 CN122885145A 已验证（10 权项/独立 1,8,9,10/说明书 20,381 字/公开日 2026-10-09） |
| 权要拆特征 | 规则版本 `features-2026.12.2`：先归并 PDF 断行，只按 `；;`/`。`/显式编号（`（1）`、`①`、`步骤1`/`S1`、`第一步`）/「其特征在于」拆分独立权利要求为 `F1..Fn`，**逐字保留原文**；裸换行不作步骤分隔，仅全文无显式边界时才按逗号/顿号切；默认 `max=24`，超 200 字特征保留整句并 warning，截断（`featuresTruncated/featuresDropped/featureWarnings`）进 `manifest`/warnings 不静默；识别从属项；核心特征默认前两项（可被 `features_json` 覆盖） |
| 检索式 | 由特征关键词 + 分类号（原文 IPC/CPC + 启发式）生成 ≥4 组：全要素、核心+分类号、单要素+分类号、英文/`site:patents.google.com`、分类号扩展；只发派生检索词/分类号，**绝不把权要/说明书全文放进外部 query** |
| 多源检索 | Google Patents、DSH 官方 `web_search`（`web.search`）、OpenAlex（NPL）、EPO OPS（默认关，需凭据）、USPTO（默认关，需 key）、localCn（占位，未接入）；源开关关闭/未选择 → **绝不发请求**；并发、单请求超时、有限重试、退避、缓存、错误降级不崩 |
| 过滤/排序/扩展 | 公开日 < cutoff 才进入现有技术；公开日 ≥ cutoff 剔除；**公开日 unknown 单列**不冒充合规现有技术；**抵触申请**（申请日 < cutoff 且公开日 ≥ cutoff）单列、不参与 X/Y；**公开日 ≥ cutoff 但缺申请日**单列为「抵触申请待确认」（不冒充抵触申请）；同号/同族合并保留最早公开；排序确定性（证据标签→得分→公开日→公开号）；`patent_expand` 取同族/引证/被引/相似 |
| 证据对照 | 特征全文在候选权要/说明书/摘要中的**逐字子串**（允许 NFKC、空白归一化）才算 `hit`；返回原文摘录 + 权项号/段落号/URL/抓取日；关键词部分命中门槛仍为 ≥50% 且 ≥2 个，但**仅作线索**（中英文分池、不高并集分母；关键词部分命中不计入 `hitCoverage`/X/Y；A 类不再由加权 partial 触发）；`miss` 也带关键词覆盖率/命中/缺失词；未取到原文标「未核验」；**未命中/未核验不编造证据** |
| 详情候选分层 | 详情对照名额分层：tier0 已有 seed 全文（零外呼）→ tier1 有公开号且 `googlePatents` 启用可抓/可缓存 → tier2 无公开号/NPL/源关闭；tier2 只在名额有剩余时补位并标未核验，绝不挤占可取证名额；tier1 取详情失败记审计并回退下一候选，尝试上限 `2×detailTopN`，Google 熔断即停；strict/离线可复用本地缓存、零外呼 |
| 多独立权利要求 | 检测到多项独立权利要求时，`target`/`manifest` 记录 `independentClaimCount`/`independentClaims`/`analyzedClaimNos`/`unanalyzedIndependentClaims`，warnings 与报告 D.3 明示「检测到 N 项独立权利要求，仅自动分析权利要求 1；其余需人工补充」 |
| 报告 | `report.md`（A–G 节 + 免责声明 + 审计；C.2 单元格显示如 `未命中（关键词 43%，3/7）`，新增 C.2b 关键词线索（非公开结论）、D.3 多独权提示）、`candidates.json`、`matrix.json`、`queries.json`、`advice_draft.json`、`candidates.csv`（25 列）、`matrix.csv`（9 列，每候选×特征一行）、`audit.jsonl`、`manifest.json`（sha256、耗时、版本、源状态、检索式执行、隐私审计；含矩阵/关键词口径字段） |
| 自动触发 | 内嵌 `patent-review` skill + 系统提示短规则；`/patent` 命令（`/patent review <path> --offline` 不经过模型） |
| 多子智能体 | 默认开，**仅公开 standard 场景**：按源派 2–4 个子智能体各自检索，回传 `seed_hits` JSON，主智能体汇总后 `patent_review` 去重/对照/出报告；strict/未公开/offline 禁止派子智能体 |
| 网络代理 | 插件级 `proxy` 配置（默认 `auto`：环境变量 `HTTPS_PROXY/HTTP_PROXY/ALL_PROXY` → Windows 系统代理注册表 → 直连；`manual` 仅 http/https；`off` 直连）；`socks`/PAC 不支持并 fail-closed；`noProxy` 支持精确/后缀/通配/端口，localhost/127.0.0.0/8/::1 始终绕过；代理用户名/密码只写不回显；需要代理但 undici 缺失时 fail-closed `PROXY_UNAVAILABLE`；设置页「网络代理」卡片 +「测试代理」/`/patent test-proxy`；详见 §7.4 |
| 设置页 | 侧栏「专利审查设置」：源开关、**网络代理（含测试代理）**、多子智能体、检索深度、隐私模式、并发/超时、报告目录、凭据（只写不回显）——**自管配置 + `settings.section`**，详见 §7.2 |

---

## 2. 快速开始

```bash
# 在 DSH 中安装（推荐，见 INSTALL.md）
# plugin_manager action="install_bundle" target="github:propzhang/dsh-patent-review"

# 离线验证（不联网、不写 ~/.dsh）
node scripts/smoke.mjs          # 用内置 fixture + seed 跑一次端到端，打印摘要与报告节

# 单元/集成测试（零依赖，离线确定性）
node --test test/*.test.mjs     # 期望：tests 135, pass 135, fail 0（PDF 真实样本用例在有样本+pypdf 时运行）
```

对智能体说：

> 「帮我审查这个专利文件，找对比文件并给审查建议草稿」+ 附件/本地路径；或直接粘贴权利要求。

或使用命令（不经过模型，适合未公开申请）：

```text
/patent review C:\path\to\patent.txt --offline
/patent review C:\path\to\patent.txt --cutoff 2021-11-25
/patent status
/patent runs
/patent report <runId|报告目录> md
/patent config
/patent config test
/patent test-proxy
/patent help
```

---

## 3. 安装

见 [INSTALL.md](./INSTALL.md)。摘要：DSH 0.4 的插件管理器安装 GitHub 仓库 `propzhang/dsh-patent-review`，或 `link:<本地插件目录>`。**本插件零 npm 依赖**，不需要 `schemastery`/`cosmokit`/`@standard-schema/spec`；但 `plugin_manager` 的安装/移除可能触发 profile `node_modules` 的 hoist 依赖被 prune（影响其它依赖它们的插件，如 outbound-scrub），恢复办法见 INSTALL.md 的「hoist 依赖」一节。

---

## 4. 工具与命令

### 4.1 智能体工具（8 个）

| 工具 | 作用 | 关键入参 |
|---|---|---|
| `patent_review` | 主入口：解析→特征→检索式→多源检索→过滤/同族/抵触→详情→逐字证据→A–G 报告 | `file_path` / `text` / `publication_number`；`cutoff_date`；`features_json`；`seed_hits`；`sources`；`privacy`（`auto`/`strict`/`standard`）；`offline`；`allow_online`；`max_candidates`（5–100，默认 30）；`detail_top_n`（0–10，默认 8）；`out_dir`；`refresh` |
| `patent_parse` | 只做本地解析 + 拆特征 + 生成检索式（**零外网**），供多子智能体先解析再分工 | `file_path` / `text` / `publication_number`；`cutoff_date`；`features_json` |
| `patent_search` | 单条检索式对启用源并发检索；输出末尾含 `---SEED_HITS_JSON---`（`{source,status,note,seed_hits:[...]}`，status 按源聚合 ok/partial/error/blocked/timeout 等，不再恒为 ok）供子智能体回传；`privacyMode=strict`/`offline` 只读缓存（webSearch 跳过，0 外呼），`refresh=true` 触发 `PRIVACY_VIOLATION` | `query`（必填）；`sources`；`max_results`（1–30）；`language`（`zh`/`en`）；`offline`；`refresh`；`privacy` |
| `patent_get` | 按公开号取 Google Patents 详情：标题/摘要/权利要求/说明书/同族/引证/相似/法律事件/公开日/优先权日/申请日 | `publication_number`（必填）；`sections`；`refresh`；`offline`；`privacy`（strict/offline 只读缓存，未命中报 `CACHE_MISS`，0 外呼） |
| `patent_expand` | 按公开号扩展：`via=family\|cited\|citing\|similar` | `publication_number`、`via`（必填）；`max`；`refresh`；`offline`；`privacy` |
| `patent_compare` | 特征×候选对照矩阵（逐字证据/部分/未命中/未核验）；**强制 cutoff 日期过滤**（公开日 ≥ cutoff、公开日 unknown、抵触申请、待审自身不参与 X/Y 并单列；缺 cutoff 返回 `needsInput`、0 外呼、不输出 X/Y） | `candidates`（必填）；`file_path` / `text` / `publication_number`；`features_json`；`cutoff_date`；`privacy`；`offline`；`refresh` |
| `patent_report` | 报告管理：`action=read\|export\|list`；导出 `md/json/csv/all`；仅允许报告根目录内或本插件生成的报告目录，`case_id` 拒绝路径穿越，export 不覆盖既有文件（目标非空时写入新子目录） | `report_dir` / `case_id`；`format`；`out_dir`；`limit` |
| `patent_config` | 读写插件配置/凭据（与设置页同一份）：`get\|set\|reset\|status\|test`；`patch` 支持 `proxy`；`credentials` 支持 `proxy.{username,password}` | `patch`；`credentials`（只写不回显）；`clearCredentials`（含 `proxy`）；`source` |

所有工具返回 `{ok, text}`；错误以 `专利审查错误：…` 结构化返回（不抛给会话）。`patent_*` 均为独立 Host 工具（不经模型代理执行）。`features_json`/`seed_hits` 的 schema 为 `oneOf: string | array<object> | object`，字符串或数组/对象均可直接传。

> 代理测试入口：设置页「网络代理 → 测试代理」、`/patent test-proxy`、桥 `POST /api/patent-review` 的 `op=testProxy|proxy-test|proxyTest`；服务层 `service.config({action:'testProxy'|'proxyTest'|'proxy-test'})` 同样可用。注意：`patent_config` 工具当前声明的 `action` 枚举为 `get|set|reset|status|test`，尚未列出 `testProxy`（以本仓库源码为准）。

### 4.2 `features_json` 格式

```json
[
  { "id": "F1", "text": "一种钠离子电池的正极极片", "keywords": ["钠离子电池", "正极极片"], "keywords_en": ["sodium ion battery", "positive electrode sheet"], "core": true }
]
```

- 也接受 `{"features":[...]}` 或字符串数组；`text` 必须是**权利要求原文片段**（证据按该文本逐字匹配，改写会改变命中）。
- `keywords` 视为**人工关键词**（进入 `keywordsManual`；另有 `keywords_zh`/`keywordsManual`/`keywords_manual` 别名），`keywords_en`/`keywordsEnManual` 为人工英文词；规则自动提取的词进入 `keywordsAuto`（英文 `keywordsEnAuto`），来源记 `keywordsSource`/`keywordsEnSource`（`manual`/`auto`）。
- **人工词存在时只以人工词作为覆盖率分母**，自动词不追加进覆盖率分母，仅供检索式扩展；省略全部关键词时自动补全（自动词上限中文 10、英文 12）。回传的规则特征若带 `keywordsSource:'auto'` 仍按自动词处理，不会误升为人工词。`core` 省略时默认前两项为核心；`essential` 默认 `true`。
- 建议：先 `patent_parse` 拿规则特征，人工/LLM 只做「合并同义、补英文词、标核心」，不要引入权要里没有的特征。

### 4.3 `/patent` 命令

在会话输入框执行；命令结果**不进入模型上下文**（只进本地会话日志），未公开申请推荐用这个通道：

```text
/patent review <本地路径|附件> [--offline] [--cutoff YYYY-MM-DD] [--out <dir>] [--max-candidates N] [--detail-top-n N] [--published] [--allow-online]
/patent status
/patent runs [n]
/patent report <目录|runId> [md|json|csv|all] [--out <dir>]
/patent config [test]
/patent test-proxy
/patent help
```

- `--offline` → `privacy=strict`、零外网；默认 `auto`（无公开号/草稿/公开日晚于今天 → strict）。
- `--published` → `standard`（仅当用户确认已公开）；`--allow-online` 需与 `--published` 同用才生效。
- 不传路径时，若命令带附件，尝试 `attachments.fileHostPath()` 解析保存路径。
- 命令只输出摘要（截断 6000 字符），完整报告在报告目录。
- `/patent test-proxy`：测试当前网络代理（strict 零外呼；直连/无代理不发请求；有代理最多发 1 次 GET），输出状态、`via`/`proxyHost`、请求数、错误码与提示。

---

## 5. 自动触发约定（给主智能体 / 子智能体）

- 插件注册内嵌 skill `patent-review`（`modelInvocable` + `userInvocable`）与系统提示短规则 `patent-review:routing`（动态带当前源开关/多子智能体/深度）。
- 触发：用户发来专利文件附件（含保存路径）、粘贴权利要求/说明书，或明确要求「审查/找对比文件/查新/新颖性/创造性/核验引用」。
- 规则要点（完整见 skill 内容）：
  1. 先 `patent_parse`（或直接 `patent_review`），**不要先凭记忆列对比文件**；
  2. cutoff 缺失先问用户，不猜日期、不默认今天；
  3. 无公开号/缺公开日/草稿/未公开 → `strict`，不得擅自 `allow_online=true`；未公开申请优先建议 `/patent review <path> --offline`；**strict/未公开/offline 禁止派子智能体**，子智能体未获公开 standard 授权时回传 `strict_blocked` 且不调用 `patent_search`；
  4. 多子智能体默认开，但仅限公开 standard 场景（见 §6）；
  5. 结论只写「线索 + 依据 + 缺口」，固定带「建议草稿，不构成法律结论」；A26.3/A26.4 只写「需人工复核/未自动判定」；
  6. 证据只引用工具返回的原文摘录与权项/段落定位；未命中/未核验照实写。

---

## 6. 多子智能体默认协议与 `seed_hits` JSON

默认配置：`multiAgent = { enabled: true, maxAgents: 4, mode: "bySource" }`，`searchDepth = "standard"`。

**何时派**（主智能体判断）：`multiAgent.enabled && 隐私判定为公开 standard（非 strict/未公开/offline）&& 启用且已配置的源 ≥ 2 && searchDepth != "fast" && 当前不是子智能体`。满足时默认派 2–4 个子智能体按源分工；`fast`、strict/未公开或只有 1 个可用源时不必派，插件内部仍会并发扇出保底。派发任务必须明确告知子智能体 `privacy:"standard"`（已确认公开）。

**分工示例**（按当前启用且已配置的源分配，关闭/未配置的源不分配）：

| 子智能体 | 只调用 | 说明 |
|---|---|---|
| googlePatents | `patent_search({query, sources:["googlePatents"], max_results:10})` | 专利检索；详细对照可对 1–2 篇 `patent_get` 附 `claims`/`descriptionText` |
| webSearch | `patent_search({query, sources:["webSearch"], max_results:10})` | 官方 `web_search` 找公开号/线索；profile 无 provider 时返回 `not_configured`，如实回传 |
| openAlex | `patent_search({query, sources:["openAlex"], max_results:10})` | NPL 论文线索（`NPL:W…` / `WEB:…` 记录） |
| epoOps | `patent_search({query, sources:["epoOps"], max_results:10})` | 仅当已配置 EPO 凭据时分配 |

**子智能体规则**：只做分配的一路；**不派孙**、不调用 `patent_review`、不写报告、不下结论、不往房间发消息；源状态 `disabled/not_configured/error/timeout` 时如实回传 `status` 与 `note`，不改用其它源、不编造命中。

**回传 JSON**（`patent_search` 输出末尾 `---SEED_HITS_JSON---` 与 `---END_SEED_HITS_JSON---` 之间即此结构，可原样回传）：

```json
{
  "source": "googlePatents",
  "status": "ok",
  "seed_hits": [
    {
      "publicationNumber": "CN110123456A",
      "title": "一种钠离子电池正极极片及其制备方法",
      "applicant": "某某公司",
      "publicationDate": "2019-08-13",
      "priorityDate": "2018-08-13",
      "applicationDate": "2019-08-13",
      "ipc": ["H01M4/62"],
      "cpc": [],
      "familyId": null,
      "snippet": "…",
      "url": "https://patents.google.com/patent/CN110123456A/zh",
      "source": "googlePatents",
      "claims": [{ "no": 1, "text": "1. …权要原文…" }],
      "descriptionText": "[0001] …说明书原文（可选，用于逐字证据）…"
    }
  ]
}
```

- `claims` 可为字符串数组或 `{no,text,independent?}`；也接受 `fullText`/`abstract`。附带原文的 seed 在 strict/离线也能做逐字证据对照（证据 URL/抓取日取 seed 或候选 URL）。
- 主智能体把各子智能体 `seed_hits` 合并为一个数组传给 `patent_review(seed_hits=..., features_json=...)`；插件内部仍会并发查询已启用源（同检索式命中本地缓存，不会重复外呼）；seed 与内部结果按公开号/同族去重，并排除目标自身（同号 base）。
- seed 中带 `claims`/`descriptionText` 但无公开日 → 会进「公开日 unknown」单列，不参与 X/Y；务必带上 `publicationDate`。

`patent_search` 单条检索式由 `query` 直接指定；若要按源分配多组检索式，用 `patent_parse` 返回的 `queries`（每项含 `googleQ`/`webQuery`/`openAlexQuery`/`epoQuery`），或直接让子智能体用 `patent_search({query, sources:[<它的源>]})` 取对应字段。

---

## 7. 搜索源、设置页与配置

### 7.1 数据源

| 源 | 默认 | 行为 / 限制 |
|---|---|---|
| `googlePatents` | 开 | 免 key。检索 `GET {base}/xhr/query?url=…`，详情 `GET {base}/patent/<号>/zh\|en`；**非官方网页接口**，不保证稳定、可能 503/限流/改版/要求验证。识别 503/反自动化 HTML 后本次运行对该源**熔断**（不重试、不跑剩余检索式；report 源状态 `blocked`，实际尝试次数照记外呼审计），建议改用官方 `web_search`/OpenAlex 并经 `seed_hits` 传入或稍后重试；冷却后/新运行恢复尝试。单件、低频、限速（默认 1200ms 间隔）、24h 搜索缓存/7d 详情缓存、有限重试与退避。详情公开日优先 `citation_publication_date`/`itemprop=publicationDate`（`DC.date` 仅兜底），并解析优先权日/申请日。页面解析不到正文时标 `fetch_error`/「未核验」，不编造 |
| `webSearch` | 开 | 直接调用 Host `ctx.get('web').search`（DSH 官方 `web_search`）；当前 profile 无可用 provider 时 `not_configured`（不发 HTTP）；可由主智能体先 `web_search` 再以 `seed_hits` 传入 |
| `openAlex` | 开 | NPL 论文线索；免 key（共享日额度），可选 `OPENALEX_KEY`；401/403/429 降级为 `not_configured`；记录 `NPL:W…`，无公开号/公开日时按 NPL 规则过滤（有公开日且 <cutoff 可作 A 类线索；无全文，默认「未核验」） |
| `epoOps` | 关 | 需 `EPO_OPS_KEY`/`EPO_OPS_SECRET` 或设置页凭据；未配置 → `not_configured` 且 0 请求；走 OPS `biblio-search`（题录/摘要级），**不提供 CN 全文**；个人邮箱注册的 consumer key 可能被 OPS 拒绝或配额受限，需自测 |
| `uspto` | 关 | 需 `USPTO_API_KEY`；未配置 → `not_configured` 且 0 请求；按 USPTO Open Data Portal 文档的尽力实现，字段/端点可能随官方变更 |
| `localCn` | 关 | **占位**：本地 CN 全量库/CNIPA 数据未接入，返回 `not_available`，不联网；因此 strict/离线通常没有可用对比文件库（除非有缓存或 `seed_hits`） |

未接入/不采用的途径：CNIPA 官方数据（需授权/同步，未接入）、Google BigQuery 公共专利数据集（与在线 MVP 无关，未接入）、商业库（PatSnap/智慧芽等，无凭据/未对接）。法律状态以 CNIPA 登记/公报为准；Google Patents Legal 仅二次加工。

> 所有在线源的外呼都经插件级 transport（§7.4 网络代理）；`strict`/离线不发任何外呼、也不做代理探测。

### 7.2 设置页与自管配置（重要如实说明）

- 设置页入口：DSH 设置对话框左侧「专利审查设置」（客户端 `client.js` 注册 `settings.section`，`id=patent-review`，`order=60`）；页面含搜索源开关、**网络代理**（模式/手动地址/不走代理/代理用户名密码/当前路由/「测试代理」按钮/清除代理凭据）、多子智能体并行、检索深度/隐私/并发/超时/限速、报告与候选、凭据输入（只写不回显）、测试全部源/单源、保存/恢复默认。
- 安全纵深：`/api/patent-review` 桥在 DSH `/api` 的 owner+Origin 信任层之上，额外检查「Origin 若存在必须同源」「`Sec-Fetch-Site` 若存在必须 same-origin/none」「浏览器请求（带 Origin/Sec-Fetch-Site）Content-Type 必须 application/json」；无 Origin 的本机命令行调用仍可用（依赖 DSH 认证层）。凭据输入框 `type=password` + `autoComplete=new-password`。
- **当前实现是插件自管配置 + `settings.section` 设置页 + 同源桥 `POST /api/patent-review`，不是 DSH 原生 `Config`/`configForms` volatile 配置方案。**
  - 配置不在 profile 的 `cordis.patch.yml`/原生 Config 里，而在数据目录：`~/.dsh/patent-review/config.json`（非敏感）、`credentials.json`（只写不回显，0600）、`runtime-state.json`（上次连通/运行）；缓存 `cache/`、报告 `reports/`。
  - 保存后服务立即读取新配置（热生效，无需重启 DSH）；`/patent config` 命令、`patent_config` 工具、设置页读写同一份配置。
  - `cordis.patch.yml` 仅声明插件与 `config.dataDir`/`config.reportDir`（可选覆盖数据/报告目录）；`dataDir` 也可由环境变量 `DSH_PATENT_REVIEW_DIR` 指定。旧版 `config.json` 无 `proxy` 块时自动补默认 `{mode:'auto',url:'',noProxy:''}`。
  - 与原生 Config 方案差异：没有 DSH 配置 schema/设置表单自动生成、不参与 DSH 配置导出/迁移；数据随 `~/.dsh/patent-review` 走；设置页 UI 为插件自绘（内联样式 + DSH `--dsw-alias-*` token）。
- **真实验证边界**：设置页客户端只用 stub React 做了加载/注册/渲染树测试（`test/api.test.mjs`、`test/plugin.test.mjs`），**尚未在真实 DSH Web GUI 中点击验证**（桥接口 `handleJson` 与注册逻辑有单测/模拟 ctx 覆盖）。如 GUI 中不可见或样式异常，优先检查：插件是否已被 DSH 加载（`list_plugins` 中 `patent-review` active）、客户端 bundle 是否注入、`/api/patent-review` 桥是否注册（Host 日志 `settings bridge registered`）。
- 兼容性说明：本插件 `package.json` 的 `dsh.client.inject` 声明了 `@deepseek-ai/dsh-client-locale`、`dsh-client-ui-settings`、`dsh-client-ui-settings-general`、`dsh-client-ui-plugin-manager`；客户端只从模块表 `require('react')`，不 import 上述 UI 包的具体组件。

### 7.3 配置项（`patent_config action=get/set` / 设置页 / `config.json`）

| 键 | 默认 | 取值/说明 |
|---|---|---|
| `sources` | 见 §7.1 | 每个源布尔开关；关闭后任何路径都不发请求（`patent_get/expand` 直接报错提示，`patent_search`/`patent_review` 标 `disabled` 0 请求） |
| `multiAgent` | `{enabled:true,maxAgents:4,mode:"bySource"}` | `maxAgents` 2–4；`mode` 仅 `bySource`；`enabled` 布尔 |
| `proxy` | `{mode:"auto",url:"",noProxy:""}` | 插件外呼代理。`mode`: `auto`（环境变量 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` → Windows 系统代理注册表 → 直连；PAC 不支持并 fail-closed）/`manual`（仅 `http://`/`https://`，拒绝 SOCKS 与内嵌 userinfo；空地址=直连）/`off`（始终直连）；`url` 上限 500；`noProxy` 上限 500，逗号/分号/空白分隔，支持精确/后缀/通配/`:端口`/`<local>`；localhost/127.0.0.0/8/::1 始终绕过。详见 §7.4 |
| `searchDepth` | `standard` | `fast`（googlePatents 2 组，其它 1 组）/`standard`（gp 3 组，其它 2 组）/`deep`（全部） |
| `privacyMode` | `auto` | `auto`/`strict`/`standard`；`strict` 全局强制零外网；`standard` 仍需请求级 `allow_online` 才允许无公开号在线 |
| `concurrency` | 3 | 1–8；`patent_review` 源间扇出按 `mapLimit(concurrency)` 限流（`concurrency=1` 时源间串行）；每源内部查询顺序执行 |
| `timeoutMs` | 20000 | 3000–120000；单 HTTP 请求超时 |
| `rateLimitMs` | 1200 | 0–10000；Google Patents 最小请求间隔 |
| `retryBaseMs` | 600 | 0–10000；重试退避基数（可重试状态：408/425/429/500/502/503/504） |
| `maxCandidates` | 30 | 5–100；输出候选上限（`patent_review.max_candidates` 可覆盖） |
| `detailTopN` | 8 | 0–15（工具入参上限 10）；取详情/证据对照的 Top N |
| `openAlexPerPage` | 8 | 1–25；OpenAlex 每页条数 |
| `cacheTtlMs` | 86400000 | 缓存 TTL（详情缓存至少 7 天） |
| `reportDir` | `""` | 空= `<dataDir>/reports`；可设绝对路径 |
| `pythonPath` | `""` | 可选：PDF 解析用 Python；必须为**已存在的 Python 解释器绝对路径**（basename 匹配 python/py*.exe），其它程序（如 node.exe/evil.exe）会被拒绝；读取配置时同样校验，手改 config.json 无效。环境变量 `DSH_PATENT_PYTHON`/`DSH_PYTHON`/`PATENT_REVIEW_PYTHON` 与自动探测也套用同一白名单 |

凭据（只写不回显）：`credentials.epoOps.{consumerKey,consumerSecret}`、`credentials.uspto.apiKey`、`credentials.openAlex.apiKey`、`credentials.proxy.{username,password}`；环境变量 `EPO_OPS_KEY`/`EPO_OPS_SECRET`、`USPTO_API_KEY`、`OPENALEX_KEY`（文件优先于环境变量，空字符串不覆盖已有值）。`patent_config set` 的 `clearCredentials` 可清除凭据分组（含 `"proxy"`）；`reset` 恢复默认配置但保留凭据文件。

### 7.4 网络代理与测试代理

- **解析顺序（`auto`，默认）**：① 进程环境变量 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（大小写不敏感，取第一个非空；`NO_PROXY`/`NOPROXY` 并入不走代理列表）→ ② Windows 当前用户系统代理注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`（`ProxyEnable`/`ProxyServer`/`ProxyOverride`；`ProxyServer` 支持 `host:port` 与 `http=…;https=…`，查询结果缓存 45s）→ ③ 直连。注册表查询用隐藏 `reg.exe`（3s 超时），失败降级直连。
- **fail-closed**：系统代理为 SOCKS、检测到 PAC（`AutoConfigURL`）但无显式代理、环境变量代理不受支持、`manual` 地址非法、或需要代理但无法加载 undici 时，一律返回 `PROXY_UNAVAILABLE` 并拒绝直连，不会静默绕过代理。SOCKS 代理不支持；PAC 自动配置脚本不支持。
- **凭据**：代理用户名/密码写入 `~/.dsh/patent-review/credentials.json` 的 `proxy:{username,password}`（只写不回显，支持清除），以 Basic token 仅在请求时注入 `ProxyAgent`；公开配置/状态/描述/审计/错误/日志只显示 `scheme://host:port`（`maskProxyUrl`），不泄露用户名密码。`clearCredentials:["proxy"]` 或设置页「清除代理凭据」清除。
- **传输实现**：`lib/proxy.js` 的 `createHttpTransport` 在真正外呼时惰性解析路由；直连走 `globalThis.fetch`；代理时惰性加载 `undici`（先按包解析，再回退 Electron 内置 `resources/app.asar/dsh/node_modules/undici`），按「代理 URL + 认证 token」复用 1 个 `ProxyAgent`，每次请求以 `dispatcher` 注入并使用 undici 自身 `fetch`；**不调用 `setGlobalDispatcher`**，不影响宿主直连行为。undici 是 profile/Electron 既有包，不是插件声明的依赖；缺失且需要代理时 fail-closed。旧 agent 在配置变更或插件卸载（`dispose`）时关闭。
- **生效范围与热更新**：代理是插件级配置，只影响本插件的外呼请求；修改后 transport 重建、无需重启 DSH，子智能体共用宿主 service 自动继承。宿主启动环境变量代理（`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`）在 `auto` 模式下直接生效（不再需要 `NODE_USE_ENV_PROXY=1`）；`off`、显式注入 `fetchImpl` 不探测环境变量/注册表、不加载 undici；`strict`/离线零外呼、零代理探测、零 `reg.exe`、零 `ProxyAgent`。
- **测试代理**（设置页「测试代理」/`/patent test-proxy`/桥 `op=testProxy`/service `config action=testProxy`）：`privacyMode=strict` → `disabled`（0 请求）；`off`/自动无代理/手动空地址/注入 fetchImpl → `no_proxy`（0 请求）；有代理时最多 1 次 GET（OpenAlex 公共 works 端点，`retries:0`）——返回任何 HTTP 响应即证明代理链路可达（`ok` 或目标返回 503/429/403 等时的 `target_blocked`），407 → `proxy_auth`，网络/解析失败 → `proxy_unreachable`；输出 `via`/`proxyHost`/`errorCode`/`hint`/`requests`/`durationMs`，结果经脱敏。
- **诊断字段**：网络失败在尝试记录/审计/工具错误中带稳定 `errorCode`（`NETWORK_PROXY`/`PROXY_UNREACHABLE`/`PROXY_AUTH`/`PROXY_UNAVAILABLE`/`NETWORK_TIMEOUT`/`UND_ERR_INVALID_ARG`/`CERT_ERROR` 或 `CERT_*`）、`causeCode`、`hint`、`via`、`proxyHost`。普通网络失败提示检查本机网络并到「设置→网络代理」；代理失败提示检查代理地址/认证/证书。确定性代理/认证/证书/参数错误不做重试。`testConnection` 各源探针强制 `refresh:true`，避免缓存掩盖真实连通性。

---

## 8. key 与隐私

### 8.1 隐私模式

| 模式 | 行为 |
|---|---|
| `strict` | 代码层白名单：仅本地解析 + 本地缓存/`localCn`（占位）/调用方传入的 `seed_hits`；`webSearch` 被跳过、所有在线源以 `offline=true` 只读缓存、详情不抓取；**外呼请求数 = 0**（`privacy.outboundRequests=0`、`audit=[]`；若自检发现 >0 会写警告）；**零代理探测**（不读环境变量/系统代理注册表、不调 `reg.exe`、不加载 undici、不建 `ProxyAgent`）。**对全部入口生效**：`review/compare/parse`、`search/get/expand`（只读缓存，未命中报 `CACHE_MISS`/`no_results`；`privacy:"strict"`、`offline:true` 或配置 `privacyMode=strict` 均可）、`config test`/`testProxy`（`disabled`，不发探测）、`patent_report` 本地读写；strict 下显式 `refresh=true` 触发 `PRIVACY_VIOLATION`。触发：`privacy:"strict"`、`offline:true`、`privacyMode:"strict"`、`auto` 下无公开号/公开日缺失（仅正文/文件名提到公开号不算已公开证明）/草稿关键词/公开日晚于今天 |
| `standard` | 仅已公开文献；只发送派生检索词/分类号/公开号/日期，**绝不发送权利要求/说明书全文**；请求均记录到 `audit.jsonl`/`manifest.privacy.audit`（时间、来源、URL、queryHash；`openAlex` `api_key` 脱敏；不含凭据）。**外呼计数 = 实际 HTTP 尝试数（含失败/重试/目标详情/候选详情/compare），可与审计逐条对应** |
| `auto` | 默认：无公开号 / **公开日缺失（除非是显式 `publication_number` 输入）** / 公开号仅来自文件名（`publicationNumberSource='filename'`） / 正文或文件名含 `未公开|内部资料|申请稿|草稿|draft|confidential|…` / 公开日晚于今天 → `strict`；已公开（有公开号且公开日 ≤ 今天，含 CNIPA PDF 从封面 `(43)` 或页脚解析出的 `pdf-cover`/`pdf-footer` 来源）→ `standard`；`standard` 请求下无公开号（如仅粘贴文本）仍会 strict，除非显式 `allow_online:true` 且 `privacy:"standard"`（配置 `privacyMode=strict` 时任何请求级 override 均无效）。残余风险：正文同时含公开号与一个早于今天的公开日仍可能被 auto 判 standard，未公开稿请显式 `offline`/`strict` 或用 `/patent review --offline` |

> **strict ≠「主模型本地」**：普通会话中模型仍可能看到附件内容与工具返回摘要。未公开申请请用 `/patent review <path> --offline`（命令不经过模型；输入/结果只进本地会话日志）。strict 下插件不会自动降级联网，也不会编造候选。

### 8.2 凭据处理

- 存储：`~/.dsh/patent-review/credentials.json`（0600；Windows 上 0600 不生效，依赖目录 ACL/用户配置，属已知限制）或环境变量；代理用户名/密码存 `credentials.json` 的 `proxy:{username,password}`，不从环境变量读取；不读系统其它凭据。
- `getPublicConfig()`/`patent_config`/设置页/bridge 只返回 `configured` 布尔与是否来自文件，**绝不回显密钥值**；`credentials` 写入只接受已知分组/字段，空串不覆盖；日志不记录值；报告/缓存/审计/runtime-state/错误回显不写入密钥（OpenAlex URL 中 `api_key` 参数经 `sanitizeUrl` 脱敏；`redactSecrets` 覆盖 JSON/camelCase/OAuth/短值/裸 `sk-`/`ck-`/`cs-`/`tok-` 与 URL `?key=`，并用于 webSearch 异常、testConnection、sourceHealth、bridge/command 日志）。
- `reset` 不删凭据文件；清除用 `clearCredentials`（含 `"proxy"`；设置页「清除」/「清除代理凭据」）。代理地址只在对外配置/状态中显示 `scheme://host:port`（去掉 userinfo/path/query），`redactSecrets` 额外拦截 URL userinfo 与 Basic token。

---

## 9. 报告与审计

默认报告目录：`~/.dsh/patent-review/reports/<公开号或申请号或 case>-<UTC 时间>-<runId 短哈希>/`（或 `out_dir`；若 `out_dir` 已存在且非空，自动写入其下新的 `run-…` 子目录，不覆盖既有文件）。`patent_report` 的 `report_dir` 必须位于报告根目录内或带本插件 `manifest.plugin.name`；`case_id` 拒绝 `..`/路径分隔符；export 到非空目录时写入新的 `patent-review-export-…` 子目录且拒绝覆盖同名文件。

| 文件 | 内容 |
|---|---|
| `report.md` | **A** 初步结论草稿（X/Y/A/证据不足；抵触申请/待确认提示；`advice.summary` 区分「已对照 N 篇全文」与「未取到原文/未做详情对照 M 篇（未核验）」）；**B** 候选对比文件表 + B.1 抵触申请（单列）+ B.1.1 抵触申请待确认（缺申请日）+ B.2 公开日 unknown + 排除/同族说明；**C** 特征×证据矩阵（C.1 特征原文、C.2 矩阵：单元格含关键词线索如 `未命中（关键词 43%，3/7）`/`部分（关键词 75%，3/4：…）`，汇总行分列逐字覆盖率、关键词线索最高/平均、关键词部分数、未核验/已对照；**C.2b 关键词线索（非公开结论；不计入 X/Y；按候选语言分池）** 列出命中/缺失词与所在段；C.3 逐特征证据摘录：原文摘录/权项或段落/URL/抓取日/匹配类型；seed 未提供抓取日时显示「seed（未提供抓取日）」）；**D** 逐权项简评（A22.2/A22.3 仅线索；D.3 明示多独立权利要求仅自动分析权 1、其余需人工补充；从属项未自动分析）；**E** 附带检查（A26.3/A26.4 未自动判定）；**F** 源状态/检索式执行/隐私与外发审计/已知局限/耗时与版本；**G** 人工复核清单；固定免责声明。所有外部文本（标题/申请人/原文摘录/URL/报错）经 Markdown/HTML 转义（`& < > "` 与 `|`），CSV 中和公式注入前缀；JSON 保留原文用于核对 |
| `candidates.json` | 合格候选（含得分明细、覆盖、标签）、`conflictApplications`、`conflictUnknown`、`undated`、`excluded`、`duplicates` |
| `matrix.json` | 特征、advice、逐候选逐特征矩阵（命中/部分/未命中/未核验 + 证据） |
| `queries.json` | 全部检索式（各源变体）+ 实际执行记录 + 各源状态 |
| `advice_draft.json` | X/Y/A 草稿标签、候选补缺、说明 |
| `candidates.csv` | 候选表（UTF-8，25 列）：保留原 15 列（`rank`…`url`），追加 `detailAvailable`/`detailOrigin`/`fetchReason`/`hits`/`partials`/`keywordPartials`/`verbatimCoverage`/`keywordCoverageAvg`/`matchedKeywords`/`independentClaimNo`（注意 `hits`/`partials` 在原列与追加列各出现一次，值相同；新字段旧数据留空） |
| `matrix.csv` | 每候选×特征一行（UTF-8，9 列）：`candidate,featureId,status,coverage,matchedKeywords,claimNo,paraNo,quote,url`；`coverage` 为关键词覆盖率；纳入导出与 `manifest.files` sha256 |
| `audit.jsonl` | 每次对外请求一行（`at`/`source`/`url`/`queryHash`/`queryId`/`attempt`/`label`），严格模式为空 |
| `manifest.json` | runId、插件/规则/特征/解析器/Node 版本、报告格式、目标元数据（含 `independentClaimCount`/`independentClaims`/`analyzedClaimNos`/`unanalyzedIndependentClaims`）、cutoff、隐私/外呼审计、特征（含 `keywordsManual`/`keywordsAuto`/`keywordsSource` 等）、`featuresSource`/`featureCount`/`featuresTruncated`/`featuresDropped`/`featureWarnings`、检索式、源状态、计数、决策、警告、耗时、各文件 sha256（含 `matrix.csv`） |

- 报告生成后 `patent_report action=read/export/list` 可读取/导出；`out_dir` 指定输出目录；`patent_review` 返回 `reportDir`/`reportPath`/`files`。报告内所有外部字段转义，`matrix.json`/`candidates.json` 保留原始文本。
- **报告打开方式**：插件生成的 `report.md` 是 Markdown，可用任意 Markdown 查看器打开；对外交付报告时由主智能体另行导出样式化 HTML+PDF 一并交付（也可让智能体把 `report.md` 转换为 HTML/PDF）。CSV（`candidates.csv`/`matrix.csv`）可用表格软件打开。
- 运行状态：`runtime-state.json` 记录各源最后状态与最近一次运行（`patent_config action=status`/`/patent status`）。
- 证据等级：`hit`（逐字精确或 NFKC/空白折叠归一化命中；记录 `matchType`/`grade`/`exactSubstring`/`normalized`）> `partial`（关键词池按候选语言分池后重合 ≥50% 且 ≥2 关键词，或仅大小写/去空白归一化后一致 `kind:"normalized"`，明确仅为线索、不计入 X/Y、需人工确认）> `miss` > `unverified`；X/Y 仅按 `hit` 计（Y 的 50% 门槛不计 partial；A 类仅凭逐字命中 ≥1 或逐字覆盖率 ≥0.3，不由加权 partial 触发）；`miss` 也保留关键词覆盖率/`matchedKeywords`/`missingKeywords`；摘录窗口以命中 span 为中心且必须包含完整特征（超长特征全文保留，报告不再二次截断 500 字）；`—` 表示已对照但无 X/Y/A 标签。

---

## 10. 数据源限制与已知局限

1. **Google Patents 非官方接口**：`/xhr/query` 与详情页 HTML 无稳定性承诺，可能 503/429/验证码/改版；本插件只做单件、低频、限速、缓存、有限退避重试，不批量爬取、不绕验证码；识别反自动化 503 后该源本次运行熔断（`blocked`），失败尝试计入审计；候选详情标「未核验」，不编造。**2026-12-29 17:xx 复测**：详情页（Chrome UA）返回 HTTP 503 反自动化、关键词 `/xhr/query` 也 503，但公开号查询可返回 `publication_date=grant_date=2024-09-06, priority_date=filing_date=2022-12-02`；因此公开日修复以该真实 XHR 记录 + 页面 meta 结构为依据（fixture `gp-real-meta.html`/`gp-D4.html` 合成验证），真实详情页本次未能重抓验证。
2. **真实联网记录（2026-12-29）**：早先（pc-beijing）通过本机代理对 `CN115832199B` 详情 1 次真实抓取成功时，旧解析器把 `DC.date`（filing/priority 2022-12-02）误报为公开日；真实 `/xhr/query` 公开号记录显示公开/授权日为 **2024-09-06**，v0.1.1 已改为优先 `citation_publication_date`/`itemprop=publicationDate`。仓库内置 `test/fixtures` 是**合成测试数据**（公司/日期/权要均为虚构示例），仅用于确定性离线测试。若本机直连 Google 不通：v0.1.2 起可在设置→网络代理选择 `auto`（读宿主环境变量/Windows 系统代理）、`manual`（http/https 地址）或 `off`，并用「测试代理」确认链路；宿主启动环境变量代理（`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`）在 `auto` 模式下仍生效；`NODE_USE_ENV_PROXY=1` 不再是插件走环境变量代理的前提。
3. **EPO OPS**：默认关；需免费注册 consumer key/secret；个人邮箱申请可能被拒/配额受限；仅做题录级 `biblio-search`；**不含 CN 全文**；未做付费额度统计；401/403/400 → `not_configured`。
4. **USPTO**：默认关；需 `USPTO_API_KEY`；按 Open Data Portal 文档尽力实现，接口/字段可能变动；未配置不发请求。
5. **CNIPA 数据未接入**；`localCn` 仅占位；因此 strict/离线通常没有本地对比文件库（只能靠缓存或 `seed_hits`）。CNIPA **公开文本 PDF 的版式组装**已实现（v0.1.2，见 §1/§10.8），但 CNIPA 全量检索库/OCR 未接入。BigQuery 公共专利数据集（含 CNIPA 部分）未接入（与在线 MVP 无关；无 GCP 凭据/成本不适用）。
6. **同族去重**：基于同号 base（CN…A/B）、`familyId`、详情页 Family 链接的并查集；跨局同族可能识别不全；保留最早公开日，重复项进 `duplicates`。
7. **抵触申请**：按「**同国（默认 CN，目标公开号/申请号国别）、申请日 < 本申请申请日、公开日 ≥ 本申请申请日**」筛（申请日基准优先取本申请申请日，缺申请日才以 cutoff 近似并在报告标注）；缺申请日的同国晚公开文献单列为「抵触申请待确认」；公开日在申请日前（即使晚于 cutoff）不误列抵触；不同法域申请在先公开在后的文献按公开日排除并注明需另核，不混入本国抵触申请。是否构成抵触申请、同族关系需人工核对。
8. **证据对照**：只做逐字/NFKC/空白折叠归一化子串与关键词部分重合（关键词按候选语言分池，人工词存在时只以人工词为分母）；**仅大小写/去空白归一化后一致者降为「部分（归一化命中）」，不计入 X/Y**；关键词部分命中只为线索，不计入 X/Y 门槛、不触发 A 类；不做语义、等同、隐含公开、结合启示判断；`partial` 不是公开结论；`miss` 不等于未公开；`unverified` 不填证据。PDF：CNIPA 标准页脚版式走版式组装，其它版式回退 `generic-fallback`（warning）按通用文本解析；扫描件无文本层会报错提示提供文本/Word/XML/OCR；PDF 需 Python + `pypdf`（可用 `pythonPath` 指定，须白名单内解释器）。
9. **A26.3/A26.4**：不自动判定；仅 G 节人工复核清单提示。
10. **设置页**：自管配置 + `settings.section`，非原生 Config/configForms；真实 DSH Web GUI 尚未自动化点击验证（仅 stub 渲染测试 + 桥/服务单测）；bridge 为同源 `POST /api/patent-review`，若 Host `connection.fetch.register` 不可用则设置页不可用（工具/命令不受影响，日志会提示 `settings bridge skipped`）。
11. **多子智能体**：插件只提供 skill/系统提示约定与 `patent_search` 的 `seed_hits` 输出，不强制/不自动创建子智能体；是否派由主智能体按 skill 规则决定。v0.1.1 起 skill/系统提示明确 strict/未公开/offline 禁止派子智能体，子智能体回传 `strict_blocked`；服务端 strict 硬兜底已实测 0 外呼。子智能体共用宿主 service，自动继承代理与插件配置。DSH 原生 `web_search/web_fetch` 仍可被子智能体绕过插件直接调用，属 DSH 层边界。
12. **并发**：`concurrency`（1–8）已接入 `patent_review` 源间调度（`mapLimit`，默认 3；`concurrency=1` 时源间串行）；每源内部查询顺序执行，Google 由 `rateLimitMs` 串行限速。
13. **测试覆盖边界**：`client.js` 仅 stub React 源码/渲染测试（未真实 GUI 点击）；PDF 真实样本用例在样本存在且有 `pypdf` 时运行，不存在/无后端时自动 `skip`；真实联网不在自动测试内（离线确定性）；`/xhr/query` 真实搜索未做联网断言（仅详情真实冒烟 1 次）。
14. **网络代理限制**：依赖 profile/Electron 既有 `undici`（非插件声明依赖）；需要代理但无法加载 `undici`、系统 PAC 或 SOCKS 时 fail-closed `PROXY_UNAVAILABLE`；macOS/Linux 系统代理读取未实现（可用环境变量/手动/关闭）；零依赖 CONNECT 隧道与 curl 兜底未实现（P2）；`auto` 的 Windows 注册表读取用 `reg.exe`（失败降级直连），PAC 自动配置脚本不支持；代理设置只影响本插件外呼，plugin_manager 安装/升级访问 GitHub 仍依赖宿主/DSH 自身网络或系统代理。
15. **多独立权利要求**：检测到多项独立权利要求时仅自动分析权利要求 1（第一项独立权利要求），其余独立权利要求与全部从属权利要求需人工补充拆分/检索/对照；报告 D.3、warnings 与 `manifest.target.unanalyzedIndependentClaims` 会明示。

---

## 11. 测试

```bash
node --test test/*.test.mjs     # 135 tests（Node 24 实测 135 pass / 0 fail；零外部依赖、离线确定性）
node scripts/smoke.mjs          # 离线端到端冒烟（0 外呼）
node scripts/smoke.mjs --online # 可选：真实 Google Patents 详情抓取 1 次
```

覆盖（见 `test/`）：

- `parse.test.mjs`：txt/XML/DOCX（+PDF 可选）解析、字段、权要拆分、从属识别、cutoff 规则与缺失拦截、隐私判定、错误输入。
- `features.test.mjs`：权要拆特征（原文保留、核心标记、方法权项）、PDF 断行归并（CN122885145A 权 1 拆 11 项）、切分边界（裸换行不作步骤分隔/无显式边界才按逗号）、`max` 截断/超长整句告警、检索式 ≥4 组、按源/深度分配、`features_json` 覆盖、关键词清洗与人工/自动关键词分离、分类号。
- `sources.test.mjs`：mock HTTP（`node:http`）下的 Google Patents 检索/详情、缓存/离线、源关闭 0 请求、EPO/USPTO 无凭据 0 请求与凭据后 mock、OpenAlex、webSearch（官方服务/关闭/离线 0 调用）、503 降级、超时、解析器容错。
- `evidence.test.mjs`：cutoff 过滤、公开日 unknown、抵触申请、抵触申请待确认、同族去重保留最早、排序确定性、逐字/归一化/部分/未命中/未核验、X/Y/A、`patent_compare` 矩阵。
- `review.test.mjs`：`patent_review` 端到端（mock）：X/Y、抵触单列、同族、A–G、审计与文件；strict/offline 0 外呼；seed 离线证据；离线复用缓存；源开关；多子智能体搜索源；仅公开号需 cutoff；compare/report/config。
- `api.test.mjs`：配置校验/持久化/重置、凭据只写不回显、设置桥 state/save/health/test、命令 tokenize/review `--offline`/附件/错误、skill/路由文本、seed 归一化、client stub、package manifest。
- `plugin.test.mjs`：`apply()` 注册 8 工具/命令/skill/提示段/桥；缺 cutoff 拦截；`conflictUnknown` 报告 B.1.1；client 加载态与已加载态 stub 渲染。
- `audit-b.test.mjs`：pc-home B 路 5 项（compare cutoff、quote 窗口、缺 cutoff 零外呼、报价转义/circuit breaker 等回归子集）。
- `audit.test.mjs`：strict 三入口/PRIVACY_VIOLATION、报告转义、Google 503 反自动化熔断、quote 窗口、抵触申请按申请日且限同国、compare 缺 cutoff、失败/重试/详情外呼审计、HTML 详情公开日、归一化口径、`sources:[]`、seed fetchedAt、Y partial 阈值、concurrency=1、xhr family_metadata/OPS 命名空间/USPTO publicationBag。
- `desktop-fixes.test.mjs`：SEED_HITS_JSON 状态聚合 + note；skill/提示词 strict 禁止派子智能体 + schema oneOf。
- `security.test.mjs`：strict 配置硬兜底、auto 草稿/文件名/缺公开日误判修复、allow_online override 不可绕过 config strict、out_dir/report_dir/export 不覆盖与路径限制、pythonPath 白名单、redactSecrets 全形态与日志/状态脱敏、外呼审计完整性、凭据不落盘（除 credentials.json）、client new-password、bridge Origin/Content-Type 纵深校验。
- `proxy.test.mjs`（16 项）：代理 URL 校验/脱敏、env 解析、noProxy（localhost/127/::1/通配/端口/后缀）、Windows 注册表/PAC/SOCKS；transport 注入 fetchImpl 优先不探测、auto 走 undici `ProxyAgent`+`dispatcher` 复用/认证/关闭、off/直连、注册表按协议选择与 45s 缓存、undici 缺失 fail-closed；网络错误码/提示与确定性错误不重试；Google/EPO/USPTO JSON 解析失败 attempts 计数；`testConnection` refresh；`testProxy` 各状态；配置/凭据只写不回显与手改 userinfo fail-closed；bridge `testProxy` 脱敏；热更新与 dispose；format/命令；client 设置页源码。
- `pdf-assembly.test.mjs`（8 项）：页分类/sections、页脚剥离不误删正文、封面字段、组装后解析（10 项/独立 1,8,9,10/pdf-footer/说明书到具体实施方式末尾）、清理归并、隐私（pdf-footer/pdf-cover→standard；无公开日/未来/filename→strict）、`generic-fallback`、真实 CNIPA PDF 端到端（存在样本时）。
- `evidence-keyword.test.mjs`（4 项）：中英文关键词分池（缺池回退/不取并集分母）、partial 门槛（≥2 且 ≥50%）、partial 仅为线索（不进 X/Y/A、已对照/未取到区分）、`detailTierOf`（0/1/2）。
- `report-keyword.test.mjs`（5 项）：`cellLabel` 命中/归一化/关键词部分/未命中线索/未核验、C.2/C.2b/汇总/图例/advice 文案、旧数据兼容、`candidates.csv` 25 列与转义/公式注入、`matrix.csv` 9 列。
- `v012-integration.test.mjs`（4 项）：多独立权利要求提示、报告关键词与 `matrix.csv` 行一致、tier0 seed 全优先占名额、详情失败回退与 `2×detailTopN` 上限。

测试全部离线（mock HTTP + fixtures + 本地 mock transport/undici），不访问真实网络、不读写 `~/.dsh`（使用临时目录）；`test/fixtures` 除真实样本路径探测外为合成数据（`cnipa-pages.json` 为合成页面）。`test/helpers/mock.mjs` 提供 mock 服务器、`makeService`/`fakeWeb`/`fixturePath`/`tempDir`。

---

## 12. 开发与目录

```text
dsh-patent-review/
├── package.json / cordis.patch.yml / icon.svg / LICENSE / README.md / INSTALL.md / CHANGELOG.md
├── client.js                 # 设置页（settings.section）
├── locale/{zh-CN,en}.json    # 插件市场标题/描述
├── docs/DETAIL.md            # 插件详情页
├── lib/
│   ├── index.js              # Host 入口：8 工具 + /patent 命令 + skill + 系统提示段 + 设置桥
│   ├── service.js            # 解析→检索→过滤→详情→证据→报告编排
│   ├── tools.js / commands.js / skill.js / bridge.js
│   ├── config.js / cache.js / http.js / proxy.js / util.js / zip.js
│   ├── parse.js / features.js / evidence.js / html.js / report.js / format.js
│   └── sources/{index,googlePatents,openAlex,epoOps,uspto,webSearch,localCn}.js
├── scripts/{smoke.mjs,make-fixtures.py}
└── test/{*.test.mjs,helpers/mock.mjs,fixtures/*}
```

- 无构建步骤；改 `lib/` 后 DSH 需重载插件（或重启 DSH）生效；`client.js` 改动需重启/刷新客户端 bundle（本次发布未做 HMR 验证）。
- `scripts/make-fixtures.py` 用带 `python-docx` + `pypdf` 的 Python 重新生成 DOCX/PDF fixture。
- 可注入测试点（仅测试用，不影响默认线上地址）：`createService({fetchImpl, endpoints})`，各 source 工厂接收 `fetchImpl`/`endpoints`（测试里指向 `127.0.0.1` mock）；默认端点仍为 `https://patents.google.com`、`https://api.openalex.org`、`https://ops.epo.org/3.2/…`、`https://api.uspto.gov`。

---

## 13. 回滚

- 禁用：`plugin_manager action="set_bundle" target="@local/dsh-patent-review" enabled=false`（或 GUI 插件管理里关闭）。
- 卸载：`plugin_manager action="remove_bundle" target="@local/dsh-patent-review"`；若 profile 的 `node_modules` 中 `@deepseek-ai/schemastery`、`@deepseek-ai/cosmokit`、`@standard-schema/spec` 被 prune，按 INSTALL.md 恢复。
- 配置/数据：`~/.dsh/patent-review/`（config/credentials/runtime-state/cache/reports）可整体备份或删除；卸载插件不会自动删除。代理配置在 `config.json` 的 `proxy` 块、代理用户名/密码在 `credentials.json` 的 `proxy` 组；回滚/清理时一并处理。回滚到安装前完全恢复：用安装备份里的 profile `package.json`/`cordis.patch.yml`/`pnpm-lock.yaml` 覆盖并重启 DSH。
- 本次发布在 pc-beijing 的安装备份/记录见运维目录 `patent-search-research-20261229/patent-review-plugin-build-20261229.md`（不在本仓库内）。
