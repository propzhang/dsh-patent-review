#!/usr/bin/env node
/**
 * Offline smoke test for @local/dsh-patent-review.
 *
 *   node scripts/smoke.mjs            # offline fixture run (zero network), prints report summary
 *   node scripts/smoke.mjs --online   # one low-frequency real Google Patents detail fetch (optional)
 *
 * Uses a throw-away data dir so it never reads/writes ~/.dsh/patent-review.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createService } from '../lib/service.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.join(HERE, '..')
const FIXTURE = path.join(PLUGIN_DIR, 'test', 'fixtures', 'CN115832199B.txt')
const args = new Set(process.argv.slice(2))
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-patent-review-smoke-'))

function makeService() {
  const service = createService({ dataDir: path.join(tempDir, 'data'), log: () => {} })
  // Keep default sources as shipped; offline runs never touch the network regardless.
  service.configStore.applyPatch({ rateLimitMs: 0, retryBaseMs: 50, timeoutMs: 20000 })
  return service
}

async function offlineSmoke() {
  const service = makeService()
  const claim1 =
    '1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为2μm至8μm；所述活性物质层的单侧厚度为40μm至90μm。'
  const seeds = [
    {
      publicationNumber: 'CN110123456A',
      title: '一种钠离子电池正极极片及其制备方法',
      applicant: '宁德某某科技有限公司',
      publicationDate: '2019-08-13',
      applicationDate: '2019-08-13',
      priorityDate: '2018-08-13',
      ipc: ['H01M4/62', 'H01M10/054'],
      source: 'seed',
      snippet: '钠离子电池正极极片 集流体 活性物质层',
      claims: [{ no: 1, text: claim1 }],
      descriptionText: '[0001] 本发明涉及一种钠离子电池正极极片。',
    },
  ]
  const r = await service.review({
    file_path: FIXTURE,
    offline: true,
    seed_hits: seeds,
    out_dir: path.join(tempDir, 'report'),
  })
  if (r.needsInput?.length) {
    console.error('SMOKE_NEEDS_INPUT', r.needsInput)
    process.exitCode = 1
    return
  }
  console.log('=== 离线冒烟（0 外呼） ===')
  console.log(r.summaryText)
  console.log('')
  console.log('外呼请求数:', r.privacy.outboundRequests, '｜隐私模式:', r.privacy.mode, '｜检索式:', r.queries.queries.length, '组')
  console.log('报告文件:', fs.readdirSync(r.reportDir).join(', '))
  const md = fs.readFileSync(r.reportPath, 'utf8')
  const sections = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].filter((s) => md.includes(`## ${s}.`))
  console.log('报告节:', sections.join(', '), '｜免责声明:', md.includes('不构成法律结论') ? '有' : '缺失')
  console.log('报告目录:', r.reportDir)
  if (r.privacy.outboundRequests !== 0 || sections.length !== 7) {
    console.error('SMOKE_FAIL')
    process.exitCode = 1
  } else {
    console.log('SMOKE_OK')
  }
}

async function onlineSmoke() {
  const service = makeService()
  const started = Date.now()
  console.log('=== 在线冒烟：Google Patents 详情 1 次（低频） ===')
  try {
    const r = await service.get({ publication_number: 'CN115832199B' })
    const d = r.detail || {}
    console.log('ONLINE_OK', JSON.stringify({ publicationNumber: r.publicationNumber, title: d.title, publicationDate: d.publicationDate, claims: (d.claims || []).length, descriptionParagraphs: (d.description || []).length, family: (d.family || []).length, citedBy: (d.citedBy || []).length, fetchedAt: d.fetchedAt, durationMs: Date.now() - started }))
    if (!(d.claims || []).length) {
      console.log('ONLINE_OK_BUT_NO_CLAIMS', d.error || '(无错误说明)')
    }
  } catch (error) {
    console.log('ONLINE_FAIL', JSON.stringify({ code: error?.code || error?.name || 'ERROR', status: error?.status, message: String(error?.message || error).slice(0, 400), durationMs: Date.now() - started }))
  }
}

if (args.has('--online')) {
  await onlineSmoke()
} else {
  await offlineSmoke()
}
