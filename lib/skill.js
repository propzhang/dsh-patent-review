/**
 * Embedded `patent-review` skill + short system-prompt routing section.
 */

import { SOURCE_LABELS } from './config.js'

export const SKILL_NAME = 'patent-review'
export const SKILL_DESCRIPTION =
  '专利审查/对比文件检索流程：解析专利附件或文本，生成检索式，按源多子智能体并行检索对比文件，输出特征×证据矩阵、A22.2/A22.3 审查建议草稿与报告；适用于用户发来专利文件并要求审查/找对比文件/查新/核验引用。非专利任务不要使用。'

export const PROMPT_SECTION_NAME = 'patent-review:routing'

export const SKILL_CONTENT = `# 专利审查检索（patent-review）

> 仅供审查辅助草稿，不构成法律结论。所有候选、标签与建议都必须由审查员/代理人人工复核。

## 何时用

用户发来专利文件（附件句柄行、本地路径）、粘贴权利要求/说明书，或明确要求「审查这件专利 / 找对比文件 / 查现有技术 / 新颖性 / 创造性 / 核验引用 / 给审查建议」时。
**不要**在第一步先自己去 web_search 或凭记忆列对比文件；**非专利任务不要调用**。

## 默认流程（主智能体）

1. **先解析**：调用 \`patent_parse\`（\`file_path\` = 附件句柄行中 saved at 的保存路径，或用户给的本地路径；也可 \`text\` / \`publication_number\`）。
   - 附件句柄行形如 \`[File "x.pdf" (N bytes, sha256:…): verbatim read-only copy saved at "C:\\..."]\`，取其中的保存路径；不要只凭文件名判断内容，也不要把附件全文直接贴回给用户。
   - 查看返回的 \`cutoff\`、\`missing\`、\`privacy\`、\`features\`、\`queries\`。
2. **缺 cutoff 先问**：若返回缺少申请日/优先权日（cutoff 缺失），先向用户确认申请日/优先权日或 \`cutoff_date\`（YYYY-MM-DD）；**不得默认今天，不得猜测**。缺权利要求/特征时请用户提供文本/Word/XML，或人工给 \`features_json\`。
3. **未公开/草稿 → strict**：无公开号、无公开日（仅正文/文件名提到公开号不算已公开证明）、文件名或正文含草稿/内部/申请稿/未公开、公开日晚于今天，默认 \`strict\`（插件零外网）。不要擅自传 \`allow_online=true\`；需要用户明确授权。**strict/未公开/offline 场景禁止派子智能体**：子智能体不会继承 strict 判断，按本 skill 直接调用 \`patent_search\` 会把派生检索词发到公网。未公开申请优先建议用户用命令通道 \`/patent review <path> --offline\`（不经过模型）；明确告知：普通会话里 strict 只保证插件不外发，主模型仍可能看到附件内容与工具摘要。
4. **多子智能体并行（默认开，仅公开 standard 场景）**：用 \`patent_config({action:"get"})\` 或系统提示里的「当前设置」确认 \`multiAgent.enabled\`、\`searchDepth\`、\`privacyMode\` 与启用且已配置的源。**当 \`multiAgent.enabled && 隐私判定为公开 standard（非 strict/未公开/offline）&& 启用且已配置源 ≥ 2 && searchDepth != "fast" && 当前不是子智能体\`** 时，默认派 **2–4 个子智能体**按源分工：
   - 分工示例：\`googlePatents\`（专利检索）、\`webSearch\`（官方 web_search 找号/线索）、\`openAlex\`（NPL 论文）、\`epoOps\`（仅已配置凭据时）；关闭/未配置的源不分配子智能体。
   - **只给子智能体它负责的那一路**：把 \`patent_parse\` 返回的检索式（\`googleQ\`/\`webQuery\`/\`openAlexQuery\`/\`epoQuery\`，各取 \`queriesForSource\` 对应项，或直接传 \`features_json\` 让子智能体自己用 \`patent_search\` 按源检索）与 \`cutoff\`、\`max_results=10\` 交给它。
   - 派发任务时必须把 **\`privacy:"standard"\`（已确认公开）** 与检索式一并告知子智能体；每个子智能体只调用 \`patent_search({query, sources:["<它那一路>"], max_results:10})\`，**只做一路、不派孙、不写报告、不下结论**，把工具输出里的 \`---SEED_HITS_JSON---\` 原样回传（JSON：\`{source,status,note?,seed_hits:[{publicationNumber,title,applicant,publicationDate,priorityDate,applicationDate,ipc,cpc,source,snippet,url,familyId?}]}\`）。深度 \`deep\` 时可让子智能体对 1–2 篇最相关候选调用 \`patent_get\`，把 \`claims\`/\`descriptionText\` 附在对应 seed 上（字段 \`claims\`, \`descriptionText\`）。
   - 主智能体汇总各子智能体回传的 \`seed_hits\`，合并成一个数组传给 \`patent_review(seed_hits=..., features_json=...)\`；插件内部仍会并发扇出（已启用的源）保底，同一检索式会命中本地缓存，不会重复外呼。默认分工模式为 \`multiAgent.mode="bySource"\`（配置另有 \`maxAgents=2..4\`；模型/检索逻辑不在此处直接调用子代理，派发由主智能体按本 skill 执行）。
   - 子智能体返回示例：
     \`\`\`json
     {"source":"googlePatents","status":"ok","seed_hits":[{"publicationNumber":"CN115832199A","title":"一种钠离子电池的正极极片","applicant":"某某公司","publicationDate":"2022-12-27","priorityDate":"2021-11-25","applicationDate":"2022-11-25","ipc":["H01M4/62"],"source":"googlePatents","snippet":"…","url":"https://patents.google.com/patent/CN115832199A/zh"}]}
     \`\`\`
5. **调用 \`patent_review\`**：\`{file_path, cutoff_date, features_json?, seed_hits?, sources?, offline?, max_candidates?}\`。可先用 \`patent_parse\` 拿到的 \`features\` 作为 \`features_json\` 传入（保持原文、不引入权利要求没有的特征），或让插件按规则拆分。
   - \`strict\` / \`offline\`：插件不发起任何外呼，只用本地缓存、\`seed_hits\` 与 \`localCn\`（占位）；不会自动降级在线。设置里 \`privacyMode=strict\` 对 \`patent_search\`/\`patent_get\`/\`patent_expand\`/\`patent_compare\`/\`patent_config test\` 同样强制生效（只读缓存/拒绝外呼）；strict 下显式 refresh 会触发 \`PRIVACY_VIOLATION\`。
   - \`features_json\` 格式：\`[{"id":"F1","text":"…原文…","keywords":["…"],"keywords_en":["…"]}]\`（可省略 keywords，由插件补全）。
6. **给建议草稿**（基于工具返回的候选/矩阵/advice，禁止超出证据）：
   - 先给结论草稿：候选数、Top 候选表（公开号/标题/公开日/来源/覆盖 命中·部分/标签）、X/Y/A 线索；
   - 关键特征×证据：只摘工具返回的**原文摘录**与权项/段落定位，标命中/部分/未命中/未核验；
   - A22.2/A22.3 只写「线索 + 依据 + 缺口」；**禁止**写「具备新颖性/创造性」「应当授权/驳回/无效」等确定结论；证据不足写「证据不足，需人工复核」；
   - A26.3/A26.4 只写「需人工复核/未自动判定」，不自动下结论；
   - 列出人工复核清单、检索覆盖/局限（源状态、查询、缓存/外呼）、报告路径；
   - 结尾保留固定免责声明：「仅供审查辅助草稿，不构成法律结论」。
7. **报告**：告知用户 \`reportDir\` 与 \`report.md\`/\`candidates.json\`/\`matrix.json\`/\`queries.json\`/\`manifest.json\`；需要重新导出或读取时用 \`patent_report\`。深挖某篇候选可用 \`patent_get\` / \`patent_expand\` / \`patent_compare\`。

## 作为子智能体时（按源分工）

若你被主智能体分配了某个源：只有在主智能体**明确告知当前是已公开的 standard 模式**时才调用 \`patent_search\`（\`sources:[分配给你的源]\`）完成该路检索；**不派孙、不调用 \`patent_review\`、不写报告、不往房间发消息**；把 \`seed_hits\` JSON（可附 \`claims\`/\`descriptionText\`）回传主智能体；若该源 \`disabled/not_configured/error/timeout/blocked\`，如实回传 \`status\` 与 \`note\`，不要改用其它源、不要编造命中。**未被告知 standard、或任务涉及未公开/草稿/离线/strict 时：不要调用 \`patent_search\`，直接回传 \`{"source":"<你的源>","status":"strict_blocked","note":"未获公开 standard 授权，未外呼","seed_hits":[]}\`。**

## 隐私与合规底线

- 代码层白名单：strict/离线只允许 local + manual（本地解析/本地缓存/调用方手动传入的 seed_hits）；任何在线源（含 webSearch）不应收到请求，服务端硬兜底（strict 下 search 强制离线/只读缓存、get/expand 只读缓存、refresh 触发 PRIVACY_VIOLATION、test 不探测），不能只靠提示词。报告里 outbound_queries/outboundRequests 必须为 0。
- Google Patents 关键词 \`/xhr/query\` 可能返回 503 反自动化页：首次识别后本次运行对该源熔断（不重试、不跑后续查询），报告 sourceStatus 标 \`blocked\` 并计入实际尝试次数；可改用官方 \`web_search\`/OpenAlex 并以 \`seed_hits\` 传入，或稍后重试。
- 证据口径：**命中**=逐字或 NFKC/空白归一化；仅大小写/去空白归一化一致者标「部分（归一化命中，需人工确认）」，不计入 X/Y。抵触申请按「同国、申请日 < 本申请申请日、公开日 ≥ 本申请申请日」单列；现有技术按公开日 < cutoff。\`patent_compare\` 同样按 cutoff 过滤候选，缺 cutoff 不输出 X/Y。
- 任何模式都不把权利要求/说明书全文放进外部检索 query；standard 也只发派生检索词/分类号/公开号/日期。
- 不批量爬 Google Patents；不绕验证码；不把未公开申请发到 web_search/Google/商业库。
- 凭据不进对话、报告、日志；不打印 key。
- 证据必须逐字（空白归一化）；找不到写「未检索到/未核验」，**绝不编造公开号、引文、权项号或段落号**。
`

export const PROMPT_SECTION_TEXT =
  '【专利审查任务】当用户发来专利文件附件（含保存路径）、粘贴权利要求/说明书，或明确要求「审查/找对比文件/查新/新颖性/创造性/核验引用」时：先调用 patent_parse 或直接 patent_review（传 file_path/text/publication_number），不要先用 web_search 或自行编造对比文件；非专利任务不要调用。未公开/无公开号/草稿默认 strict（本地零外网），不得擅自 allow_online；缺申请日/优先权日（cutoff）先向用户确认，不猜日期。多源检索默认按 patent-review skill 派 2–4 个子智能体按源并行并汇总 seed_hits，但 strict/未公开/离线场景禁止派子智能体（在线源不得外呼）。回复必须标注「建议草稿，不构成法律结论」；A26.3/A26.4 只写「需人工复核/未自动判定」。'

/** Dynamic routing text (~300 chars) reflecting current settings. */
export function buildRoutingText(config) {
  const enabled = Object.entries(config?.sources || {})
    .filter(([, v]) => v)
    .map(([k]) => k)
  const ma = config?.multiAgent || {}
  const parts = [PROMPT_SECTION_TEXT]
  parts.push(
    `当前设置：多子智能体并行=${ma.enabled ? `开（最多 ${ma.maxAgents} 个，${ma.mode}）` : '关'}；检索深度=${config?.searchDepth || 'standard'}；隐私=${config?.privacyMode || 'auto'}；已启用源=${enabled.map((n) => SOURCE_LABELS[n] || n).join('、') || '无'}（其中 epoOps/uspto 需已配置凭据才会实际调用；strict/未公开/offline 不派子智能体；子智能体按源分工仅分配启用且已配置的源）。`,
  )
  return parts.join('\n')
}
