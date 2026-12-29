/**
 * `/patent` slash command. Registered through the Host commands service; the
 * handler runs directly against the agent without creating a model message,
 * so `/patent review <path> --offline` keeps unpublished text out of the model
 * context (command input/result only go to the local session log).
 */

import { errorMessage, redactSecrets, truncate } from './util.js'
import { formatReviewSummary, formatStatusText, formatReportText, formatConfigText, formatProxyTestText } from './format.js'

export function tokenize(input) {
  const tokens = []
  const s = String(input ?? '')
  let cur = ''
  let quote = ''
  let has = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
      continue
    }
    if (/\s/.test(ch)) {
      if (cur || has) {
        tokens.push(cur)
        cur = ''
        has = false
      }
      continue
    }
    cur += ch
  }
  if (cur || has) tokens.push(cur)
  return tokens
}

export const PATENT_COMMAND_HELP = [
  '用法：/patent <子命令>',
  '  /patent review <本地路径|附件> [--offline] [--cutoff YYYY-MM-DD] [--out <dir>] [--max-candidates N] [--detail-top-n N] [--published] [--allow-online]',
  '      解析→检索→证据对照→报告；--offline 强制 strict/零外网（仅缓存/本地）；默认 auto（无公开号/草稿→strict）。',
  '  /patent status                              显示各源开关/凭据配置（不回显 key）、并行/深度/隐私、上次运行',
  '  /patent runs [n]                            列出最近报告',
  '  /patent report <目录|runId> [md|json|csv|all] [--out <dir>]  读取/导出报告',
  '  /patent config [test]                       查看配置 / 对启用源做一次轻量连通探测',
  '  /patent test-proxy                          测试当前网络代理（strict 零外呼；直连不发请求；有代理发 1 次 GET）',
  '  /patent help                                本帮助',
].join('\n')

export function createPatentCommand({ service, attachments, log = () => {} }) {
  return {
    name: 'patent',
    description: '专利审查：/patent review <path> [--offline] [--cutoff YYYY-MM-DD] | status | runs | report <dir|runId> | config | help',
    input: { hint: 'review <patent.pdf> [--offline] [--cutoff YYYY-MM-DD] | status | runs | report <runId> | help', attachments: true },
    async handler(invocation) {
      try {
        const raw = String(invocation?.rawInput ?? '')
        const tokens = tokenize(raw)
        const cmd = (tokens.shift() || 'help').toLowerCase()
        if (cmd === 'help' || cmd === '-h' || cmd === '--help') return { kind: 'success', text: PATENT_COMMAND_HELP }

        if (cmd === 'status') {
          const s = await service.status()
          return { kind: 'success', text: formatStatusText(s) }
        }
        if (cmd === 'runs') {
          const n = Number(tokens[0]) || 10
          const r = await service.report({ action: 'list', limit: n })
          return { kind: 'success', text: formatReportText(r) }
        }
        if (cmd === 'config') {
          const sub = (tokens[0] || '').toLowerCase()
          if (sub === 'test') {
            const r = await service.config({ action: 'test' })
            return { kind: 'success', text: formatConfigText(r) }
          }
          const r = await service.config({ action: 'get' })
          return { kind: 'success', text: formatConfigText(r) }
        }
        if (cmd === 'test-proxy' || cmd === 'testproxy') {
          const r = await service.config({ action: 'testProxy' })
          return { kind: 'success', text: formatProxyTestText(r.proxyTest || r) }
        }
        if (cmd === 'report') {
          const target = tokens.shift()
          if (!target) return { kind: 'error', text: '用法：/patent report <报告目录|runId> [md|json|csv|all] [--out <dir>]' }
          let format = 'md'
          let outDir
          for (let i = 0; i < tokens.length; i++) {
            if (tokens[i] === '--out') outDir = tokens[++i]
            else if (['md', 'json', 'csv', 'all'].includes(tokens[i])) format = tokens[i]
          }
          const looksDir = /[\\/]/.test(target)
          const r = await service.report({ action: 'export', ...(looksDir ? { report_dir: target } : { case_id: target }), format, out_dir: outDir })
          return { kind: 'success', text: formatReportText(r) }
        }
        if (cmd === 'review') {
          const flags = { offline: false, published: false, allowOnline: false, cutoff: undefined, outDir: undefined, maxCandidates: undefined, detailTopN: undefined }
          const positional = []
          for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i]
            if (t === '--offline') flags.offline = true
            else if (t === '--published') flags.published = true
            else if (t === '--allow-online') flags.allowOnline = true
            else if (t === '--cutoff') flags.cutoff = tokens[++i]
            else if (t === '--out') flags.outDir = tokens[++i]
            else if (t === '--max-candidates') flags.maxCandidates = Number(tokens[++i])
            else if (t === '--detail-top-n') flags.detailTopN = Number(tokens[++i])
            else if (t.startsWith('--')) return { kind: 'error', text: `未知选项：${t}\n\n${PATENT_COMMAND_HELP}` }
            else positional.push(t)
          }
          let filePath = positional[0]
          if (!filePath && attachments && typeof attachments.fileHostPath === 'function' && Array.isArray(invocation?.attachments)) {
            const fileBlock = invocation.attachments.find((b) => b && b.type === 'file' && b.attachment)
            if (fileBlock) {
              try {
                filePath = attachments.fileHostPath(fileBlock.attachment)
              } catch {}
            }
          }
          if (!filePath) return { kind: 'error', text: `缺少专利文件路径。\n\n${PATENT_COMMAND_HELP}` }
          if (flags.cutoff && !/^\d{4}-\d{2}-\d{2}$/.test(String(flags.cutoff))) return { kind: 'error', text: '--cutoff 需要 YYYY-MM-DD 格式' }
          const privacy = flags.offline ? 'strict' : flags.published ? 'standard' : 'auto'
          const r = await service.review({
            file_path: filePath,
            cutoff_date: flags.cutoff,
            privacy,
            offline: flags.offline,
            allow_online: flags.allowOnline === true && flags.published === true,
            out_dir: flags.outDir,
            max_candidates: flags.maxCandidates,
            detail_top_n: flags.detailTopN,
          })
          if (r.needsInput?.length) return { kind: 'error', text: r.summaryText || formatReviewSummary(r) }
          // Command result is verbatim-logged in the local session; summary only (no claim full text).
          return { kind: 'success', text: truncate(r.summaryText || formatReviewSummary(r), 6000, '\n…（摘要过长已截断，详见报告）') }
        }
        return { kind: 'error', text: `未知子命令：${cmd}\n\n${PATENT_COMMAND_HELP}` }
      } catch (error) {
        log('warn', `command error: ${redactSecrets(errorMessage(error))}`)
        return { kind: 'error', text: redactSecrets(`专利审查错误：${errorMessage(error)}`) }
      }
    },
  }
}
