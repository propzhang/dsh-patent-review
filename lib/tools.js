/**
 * Eight agent tools exposed by the plugin. All tools are thin wrappers around
 * the shared service; output text always states when a result is a draft.
 */

import { errorMessage, redactSecrets } from './util.js'
import {
  formatReviewSummary,
  formatSearchText,
  formatDetailText,
  formatExpandText,
  formatCompareText,
  formatReportText,
  formatConfigText,
  formatStatusText,
} from './format.js'

const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '(没有可返回的内容)') }],
}

function makeTool(def) {
  return {
    name: def.name,
    description: def.description,
    host: 'independent',
    parameters: def.parameters,
    output: OUTPUT,
    timeoutMs: def.timeoutMs ?? 90000,
    isConcurrencySafe: def.isConcurrencySafe ?? (() => true),
    async execute(rawArgs = {}) {
      try {
        const r = await def.run(rawArgs || {})
        return { ok: r?.ok !== false, text: redactSecrets(String(r?.text ?? '')) }
      } catch (error) {
        return { ok: false, text: redactSecrets(`专利审查错误：${errorMessage(error)}`) }
      }
    },
  }
}

const PRIVACY_PROP = { type: 'string', enum: ['auto', 'strict', 'standard'], description: '隐私模式：auto（默认；无公开号/草稿→strict，已公开→standard）、strict（本地零外网）、standard（已公开在线检索）。' }

export function createTools({ service, version = '0.1.1' }) {
  const tools = []

  tools.push(
    makeTool({
      name: 'patent_review',
      description:
        '专利审查主工具：对一份待审专利做「解析→拆独立权利要求特征→生成≥4组检索式→多源并发检索→cutoff硬过滤/同族去重/抵触申请单列→Top候选取详情→逐特征逐字证据对照→A–G审查辅助报告草稿」。输入 file_path（附件保存路径）或 text（权利要求/说明书文本）或 publication_number（需配 cutoff_date 或全文）；缺申请日/优先权日且未给 cutoff_date 时只返回 needs_input 询问，不默认今天、不编造对比文件。证据必须是候选权要/说明书/摘要的逐字子串（空白归一化）；未取到原文标「未核验」。可传 seed_hits（JSON 字符串/数组，来自子智能体或官方 web_search 的命中）合并去重。返回摘要 + 报告目录（report.md/candidates.json/matrix.json/queries.json/manifest.json）。结果仅供审查辅助草稿，不构成法律结论；A26.3/A26.4 不自动判定。',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '待审专利本地文件路径（附件句柄行中的保存路径）；支持 .txt/.md/.xml/.docx/.pdf。' },
          text: { type: 'string', description: '待审专利文本（权利要求/说明书）；与 file_path 二选一。' },
          publication_number: { type: 'string', description: '公开号（如 CN115832199B）。仅公开号时需 cutoff_date（或另给 text/features_json），标准模式下会抓取目标详情取权要。' },
          cutoff_date: { type: 'string', description: '检索截止日 YYYY-MM-DD（通常=min(优先权日,申请日)）；缺申请日/优先权日时必须由用户确认后传入。' },
          features_json: {
            description: '可选：人工/LLM 精修的特征（[{id,text,keywords,keywords_en}] 或 {features:[...]}），覆盖规则拆分；可传 JSON 字符串，也可直接传数组/对象。',
            oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }, { type: 'object' }],
          },
          seed_hits: {
            description: '可选：子智能体/官方 web_search 回传的命中（[{publicationNumber,title,applicant,publicationDate,applicationDate,priorityDate,ipc,source,snippet,url,familyId?,claims?,descriptionText?,fullText?}] 或 {seed_hits:[...]}）；可传 JSON 字符串，也可直接传数组/对象；与内部检索合并去重。',
            oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }, { type: 'object' }],
          },
          sources: { type: 'array', items: { type: 'string' }, description: '可选：本次限制使用的源（webSearch/googlePatents/epoOps/uspto/openAlex/localCn）；省略=所有已启用源。设置中关闭的源永远不会发请求。' },
          privacy: PRIVACY_PROP,
          allow_online: { type: 'boolean', description: '仅当用户明确授权在线时传 true（无公开号/草稿默认 strict；模型不得擅自传 true）。' },
          offline: { type: 'boolean', description: 'true=强制 strict：零外网，仅本地解析+缓存/seed_hits/localCn。' },
          max_candidates: { type: 'number', description: '输出候选上限（默认 30；5–100）。' },
          detail_top_n: { type: 'number', description: '取详情/全文对照的 Top 候选数（默认 8；0–10）。' },
          out_dir: { type: 'string', description: '可选：指定报告输出目录；默认 ~/.dsh/patent-review/reports/<case>-<时间>-<id>/。' },
          refresh: { type: 'boolean', description: '忽略缓存重新抓取（默认 false）。' },
        },
        additionalProperties: false,
      },
      timeoutMs: 240000,
      async run(args) {
        const r = await service.review(args)
        return { ok: true, text: r.summaryText || formatReviewSummary(r) }
      },
    }),
  )

  tools.push(
    makeTool({
      name: 'patent_parse',
      description:
        '本地解析待审专利（零外网）：支持 .txt/.md/.xml/.docx/.pdf、直接文本或公开号；抽取申请号/公开号/申请日/优先权日/公开日/申请人/发明人/IPC/CPC/摘要/权利要求（独立/从属）/说明书；计算 cutoff=min(优先权日,申请日) 并判定隐私模式。缺字段标缺失不编造；cutoff 缺失明确提示询问。返回还会给出规则拆分的特征与 ≥4 组检索式，供多子智能体并行时先解析再分工。',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '本地文件路径（.txt/.md/.xml/.docx/.pdf）。' },
          text: { type: 'string', description: '直接粘贴的专利文本。' },
          publication_number: { type: 'string', description: '公开号（仅做身份识别；不含权要/日期）。' },
          cutoff_date: { type: 'string', description: '可选：显式检索截止日 YYYY-MM-DD（覆盖自动计算）。' },
          features_json: {
            description: '可选：覆盖规则特征拆分（同 patent_review），可传 JSON 字符串或数组/对象。',
            oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }, { type: 'object' }],
          },
        },
        additionalProperties: false,
      },
      timeoutMs: 90000,
      async run(args) {
        const r = await service.parseOnly(args)
        return { ok: true, text: r.text }
      },
    }),
  )

  tools.push(
    makeTool({
      name: 'patent_search',
      description:
        '单条专利检索：对启用源并发查询（默认 googlePatents/openAlex/webSearch，依设置），返回候选列表、每源状态/耗时/命中数/尝试数、缓存命中与外呼审计；输出末尾含 ---SEED_HITS_JSON---（seed_hits 数组），供子智能体按源分工后回传主智能体。设置里关闭的源绝不发请求；privacyMode=strict 或 offline=true 时只读本地缓存（零外呼，webSearch 直接跳过）；strict 下传 refresh=true 会触发 PRIVACY_VIOLATION。Google Patents 关键词查询遇 503 反自动化会本次熔断并返回 blocked。检索结果未经人工复核；cutoff 过滤/同族去重/证据对照由 patent_review 完成。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索式/关键词（中文或英文；Google Patents 用 q，OpenAlex 用 search，OPS 用 CQL 片段，webSearch 走官方 web.search）。' },
          sources: { type: 'array', items: { type: 'string' }, description: '限定源（如 ["googlePatents"] 或 ["webSearch"]）；省略=所有已启用源。关闭的源即使在此列出也不会发请求。' },
          max_results: { type: 'number', description: '每源最多返回条数（1–30，默认 10）。' },
          language: { type: 'string', enum: ['zh', 'en'], description: 'googlePatents 语言（默认 zh；英文检索式用 en）。' },
          offline: { type: 'boolean', description: 'true=只读本地缓存，零外网（强制 strict）。' },
          refresh: { type: 'boolean', description: '忽略缓存重新请求；privacyMode=strict 时禁止（触发 PRIVACY_VIOLATION）。' },
          privacy: PRIVACY_PROP,
        },
        required: ['query'],
        additionalProperties: false,
      },
      timeoutMs: 90000,
      async run(args) {
        const r = await service.search(args)
        return { ok: true, text: formatSearchText(r) }
      },
    }),
  )

  tools.push(
    makeTool({
      name: 'patent_get',
      description:
        '按公开号取详情（Google Patents 页面解析，受 googlePatents 源开关与 privacyMode 约束）：标题/摘要/权利要求（项号+独立/从属）/说明书段落/同族/引证/相似/法律状态事件/公开日/优先权日/申请日/URL/抓取日。privacyMode=strict 或 offline=true 时只读本地缓存，未命中报 CACHE_MISS（零外呼）。抓不到时返回错误并如实标注，不编造。',
      parameters: {
        type: 'object',
        properties: {
          publication_number: { type: 'string', description: '公开号（如 CN115832199B）。' },
          sections: { type: 'array', items: { type: 'string', enum: ['summary', 'claims', 'description', 'family', 'citations', 'legal'] }, description: '要返回的部分；默认 summary/claims/citations/legal。' },
          refresh: { type: 'boolean', description: '忽略缓存重新抓取。' },
          offline: { type: 'boolean', description: '只读本地缓存（privacyMode=strict 时自动强制）。' },
          privacy: PRIVACY_PROP,
        },
        required: ['publication_number'],
        additionalProperties: false,
      },
      timeoutMs: 90000,
      async run(args) {
        const r = await service.get(args)
        return { ok: true, text: formatDetailText(r) }
      },
    }),
  )

  tools.push(
    makeTool({
      name: 'patent_expand',
      description:
        '按公开号扩展：via=family（同族/also published）、cited（后向引用文献）、citing（被引/Cited By）、similar（相似文献）；数据来自 Google Patents 详情页解析，受 googlePatents 开关、privacyMode 与缓存/限速约束；strict/offline 仅读缓存（未命中报 CACHE_MISS，零外呼）。',
      parameters: {
        type: 'object',
        properties: {
          publication_number: { type: 'string', description: '公开号。' },
          via: { type: 'string', enum: ['family', 'cited', 'citing', 'similar'], description: '扩展方向（默认 family）。' },
          max: { type: 'number', description: '最多返回条数（默认 20）。' },
          refresh: { type: 'boolean', description: '忽略缓存重新抓取。' },
          offline: { type: 'boolean', description: '只读本地缓存（privacyMode=strict 时自动强制）。' },
          privacy: PRIVACY_PROP,
        },
        required: ['publication_number', 'via'],
        additionalProperties: false,
      },
      timeoutMs: 90000,
      async run(args) {
        const r = await service.expand(args)
        return { ok: true, text: formatExpandText(r) }
      },
    }),
  )

  tools.push(
    makeTool({
      name: 'patent_compare',
      description:
        '特征对照：给定待审专利（file_path/text/publication_number，可配 features_json 精修）与候选公开号列表，逐特征对照候选权要/说明书原文，输出命中（逐字或 NFKC/空白归一化）/部分（关键词或归一化命中）/未命中/未核验 + 原文摘录 + X/Y/A 线索草稿。强制 cutoff 日期过滤：公开日 ≥ cutoff、公开日 unknown、抵触申请及待审专利自身均不参与 X/Y（单列说明）；缺 cutoff 时返回 needsInput、不输出 X/Y。受源开关/隐私约束；离线时只能读缓存。',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '待审专利文件路径。' },
          text: { type: 'string', description: '待审专利文本。' },
          publication_number: { type: 'string', description: '待审公开号（需同时给 text/features_json 或可在线取得权要）。' },
          candidates: { type: 'array', items: { type: 'string' }, description: '候选公开号列表（如 ["CN115832199B","CN115832199A"]）。' },
          features_json: { type: 'string', description: '可选：精修特征 JSON。' },
          cutoff_date: { type: 'string', description: '检索截止日 YYYY-MM-DD（通常=min(优先权日,申请日)）；缺申请日/优先权日时必传，否则返回 needsInput、不输出 X/Y。' },
          privacy: PRIVACY_PROP,
          offline: { type: 'boolean', description: '只读缓存、零外网。' },
          refresh: { type: 'boolean', description: '忽略缓存重新抓取候选详情。' },
        },
        required: ['candidates'],
        additionalProperties: false,
      },
      timeoutMs: 180000,
      async run(args) {
        const r = await service.compare(args)
        return { ok: true, text: formatCompareText(r) }
      },
    }),
  )

  tools.push(
    makeTool({
      name: 'patent_report',
      description:
        '报告管理：action=read（读取报告目录的 manifest/report.md 摘要与正文）、export（导出 md/json/csv 到 out_dir）、list（列出最近报告）。报告目录可用之前 patent_review 返回的 reportDir 或 case_id/runId。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'export', 'list'], description: '操作（默认 read）。' },
          report_dir: { type: 'string', description: '报告目录（read/export）。' },
          case_id: { type: 'string', description: '报告目录名前缀或 run_id（read/export）。' },
          format: { type: 'string', enum: ['md', 'json', 'csv', 'all'], description: 'export 格式（默认 all）。' },
          out_dir: { type: 'string', description: 'export 输出目录（默认原报告目录）。' },
          limit: { type: 'number', description: 'list 返回条数（默认 20）。' },
        },
        additionalProperties: false,
      },
      timeoutMs: 30000,
      async run(args) {
        const r = await service.report(args)
        return { ok: true, text: formatReportText(r) }
      },
    }),
  )

  tools.push(
    makeTool({
      name: 'patent_config',
      description:
        '读取/修改专利审查插件配置（与设置页同一份配置）：get/status（当前源开关、多子智能体并行、检索深度、隐私、并发/超时、报告目录、各源已配置/上次连通；不回显 key）、set（patch 可含 sources、multiAgent、searchDepth、privacyMode、concurrency、timeoutMs、rateLimitMs、maxCandidates、detailTopN、reportDir；credentials 只写不回显；clearCredentials 清除）、reset（恢复默认）、test（对各启用源做一次轻量连通探测；可传 source 只测一个）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'reset', 'status', 'test'], description: '操作（默认 get）；status 附带上次运行/报告列表。' },
          patch: { type: 'object', additionalProperties: true, description: 'set 时的配置补丁，如 {"sources":{"epoOps":true},"multiAgent":{"enabled":true,"maxAgents":4},"searchDepth":"standard","privacyMode":"auto","concurrency":3,"timeoutMs":20000,"reportDir":""}。' },
          credentials: { type: 'object', additionalProperties: true, description: '可选：写凭据（只写不回显），如 {"epoOps":{"consumerKey":"...","consumerSecret":"..."},"uspto":{"apiKey":"..."},"openAlex":{"apiKey":"..."}}；也可用环境变量 EPO_OPS_KEY/EPO_OPS_SECRET/USPTO_API_KEY/OPENALEX_KEY。' },
          clearCredentials: { type: 'array', items: { type: 'string' }, description: '可选：清除凭据分组（epoOps/uspto/openAlex）。' },
          source: { type: 'string', description: 'test 时只测该源（webSearch/googlePatents/epoOps/uspto/openAlex/localCn）。' },
        },
        additionalProperties: false,
      },
      timeoutMs: 90000,
      isConcurrencySafe: () => false,
      async run(args) {
        if (args.action === 'status') {
          const s = await service.status()
          return { ok: true, text: formatStatusText(s) }
        }
        const r = await service.config(args)
        return { ok: true, text: formatConfigText(r) }
      },
    }),
  )

  return tools
}

export const TOOL_NAMES = ['patent_review', 'patent_parse', 'patent_search', 'patent_get', 'patent_expand', 'patent_compare', 'patent_report', 'patent_config']
