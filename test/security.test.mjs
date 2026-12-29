import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { startMock, makeService, tempDir, fixturePath } from './helpers/mock.mjs'
import { createConnectionBridge } from '../lib/bridge.js'
import { redactSecrets, isAllowedPythonPath } from '../lib/util.js'
import { parseText, parseFile, decidePrivacy } from '../lib/parse.js'
import { formatConfigText } from '../lib/format.js'

const TXT = fixturePath('CN115832199B.txt')
const DRAFT_TEXT = `申请号：CN202211234567.8
申请日：2022-11-25
优先权日：2021-11-25
申请人：北京某某新能源科技有限公司
发明名称：一种钠离子电池的正极极片

摘要
本发明公开了一种钠离子电池的正极极片。

权利要求书
1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述钠离子电池正极活性材料的平均粒径为2μm至8μm。
2. 根据权利要求1所述的正极极片，其特征在于，所述导电剂包括导电炭黑。

说明书
[0001] 本发明属于电池技术领域。相关现有技术可参考 CN115832199B。
`
const DRAFT_WITH_KEYWORD = DRAFT_TEXT.replace('说明书\n', '说明书\n[0000] 本文件为未公开的申请稿，仅供内部使用。\n')

test('strict config gate: privacyMode=strict blocks search/get/expand/test, and review stays offline', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { privacyMode: 'strict', sources: { webSearch: false, googlePatents: true, openAlex: true, epoOps: false, uspto: false, localCn: false } } })
  const s = await service.search({ query: 'sodium ion battery', sources: ['googlePatents', 'openAlex'] })
  assert.equal(s.sourceStatus.googlePatents.status, 'no_results')
  assert.equal(s.sourceStatus.googlePatents.requests, 0)
  assert.equal(s.outboundRequests, 0)
  await assert.rejects(() => service.get({ publication_number: 'CN110123456A' }), /strict/)
  await assert.rejects(() => service.expand({ publication_number: 'CN110123456A', via: 'family' }), /strict/)
  const tested = await service.config({ action: 'test' })
  assert.equal(tested.tested.googlePatents.status, 'disabled')
  assert.equal(tested.tested.openAlex.status, 'disabled')
  assert.equal(mock.total(), 0, 'config privacyMode=strict must make zero HTTP for search/get/expand/test')
  const r = await service.review({ file_path: TXT, sources: ['googlePatents', 'openAlex'] })
  assert.equal(r.privacy.mode, 'strict')
  assert.equal(r.privacy.outboundRequests, 0)
  assert.equal(mock.total(), 0)
  // Explicit offline on a permissive config still works.
  await service.config({ action: 'set', patch: { privacyMode: 'auto' } })
  await service.search({ query: 'x', sources: ['googlePatents'] })
  assert.ok(mock.total() > 0, 'auto mode still allows online search')
})

test('auto mode no longer sends drafts citing a publication number / filename hints / long keyword-less text', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { privacyMode: 'auto', sources: { webSearch: false, googlePatents: true, openAlex: false, epoOps: false, uspto: false, localCn: false } } })
  const r = await service.review({ text: DRAFT_TEXT, cutoff_date: '2022-11-25', sources: ['googlePatents'] })
  assert.equal(r.privacy.mode, 'strict')
  assert.equal(r.privacy.outboundRequests, 0)
  assert.equal(mock.total(), 0)
  assert.ok(r.privacy.reasons.includes('publication_date_missing'))
  assert.equal(r.target.publicationNumber, 'CN115832199B', 'citation still parsed as a number, but not trusted as publication proof')

  // Draft keyword pushed beyond the first 3000 chars still counts as strict
  // because there is no publication date to prove publication.
  const longPrefix = '技术领域说明。'.repeat(700)
  const pLong = parseText(DRAFT_TEXT.replace('说明书\n', `说明书\n${longPrefix}\n[0000] 草稿\n`), { explicitCutoff: '2022-11-25' })
  assert.equal(decidePrivacy({ parsed: pLong, requested: 'auto', configMode: 'auto' }).mode, 'strict')

  // Filename-only publication number is treated as a draft hint.
  const dir = tempDir('dsh-pr-fn-')
  const fn = path.join(dir, 'CN115832199B-新申请.txt')
  fs.writeFileSync(fn, DRAFT_TEXT.replace('相关现有技术可参考 CN115832199B。', '相关现有技术可参考现有技术。'))
  const pFile = await parseFile(fn, { explicitCutoff: '2022-11-25' })
  assert.equal(pFile.publicationNumberSource, 'filename')
  assert.ok(pFile.draftKeywords.includes('filename_only_publication_number'))
  assert.equal(decidePrivacy({ parsed: pFile, requested: 'auto', configMode: 'auto' }).mode, 'strict')
  mock.resetCounts()
  const rf = await service.review({ file_path: fn, cutoff_date: '2022-11-25', sources: ['googlePatents'] })
  assert.equal(rf.privacy.mode, 'strict')
  assert.equal(mock.total(), 0)

  // Explicit publication_number-only input is still standard (published doc).
  mock.resetCounts()
  const rp = await service.review({ publication_number: 'CN110123456A', cutoff_date: '2021-11-25', sources: ['googlePatents'] })
  assert.equal(rp.privacy.mode, 'standard')
  assert.ok(mock.total() > 0)
})

test('allow_online + standard remains an explicit override, but config strict cannot be bypassed', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { privacyMode: 'auto', sources: { webSearch: false, googlePatents: true, openAlex: false, epoOps: false, uspto: false, localCn: false } } })
  const onlyStandard = await service.review({ text: DRAFT_WITH_KEYWORD, cutoff_date: '2022-11-25', privacy: 'standard', sources: ['googlePatents'] })
  assert.equal(onlyStandard.privacy.mode, 'strict')
  assert.equal(onlyStandard.privacy.outboundRequests, 0)
  const override = await service.review({ text: DRAFT_WITH_KEYWORD, cutoff_date: '2022-11-25', privacy: 'standard', allow_online: true, sources: ['googlePatents'] })
  assert.equal(override.privacy.mode, 'standard')
  assert.equal(override.privacy.allowOnline, true)
  assert.ok(override.privacy.outboundRequests > 0)
  // config strict wins over the explicit override
  await service.config({ action: 'set', patch: { privacyMode: 'strict' } })
  mock.resetCounts()
  const blocked = await service.review({ text: DRAFT_WITH_KEYWORD, cutoff_date: '2022-11-25', privacy: 'standard', allow_online: true, sources: ['googlePatents'] })
  assert.equal(blocked.privacy.mode, 'strict')
  assert.equal(mock.total(), 0)
})

test('out_dir/report_dir hardening: no silent overwrite, no arbitrary report reads/traversal, export never clobbers', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { privacyMode: 'auto' } })
  // 1) review out_dir with existing content: keep sentinel, write into a fresh subdir.
  const out = path.join(tempDir('dsh-pr-out-'), 'victim')
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, 'report.md'), 'SENTINEL-ORIGINAL-REPORT')
  fs.writeFileSync(path.join(out, 'candidates.json'), '{"sentinel":true}')
  const r = await service.review({ text: DRAFT_WITH_KEYWORD, cutoff_date: '2022-11-25', offline: true, out_dir: out })
  assert.equal(fs.readFileSync(path.join(out, 'report.md'), 'utf8'), 'SENTINEL-ORIGINAL-REPORT')
  assert.equal(fs.readFileSync(path.join(out, 'candidates.json'), 'utf8'), '{"sentinel":true}')
  assert.notEqual(r.reportDir, out)
  assert.ok(r.reportDir.startsWith(out + path.sep))
  assert.ok(fs.existsSync(path.join(r.reportDir, 'report.md')))
  // 2) fresh/empty out_dir is used directly
  const fresh = path.join(tempDir('dsh-pr-fresh-'), 'newdir')
  const r2 = await service.review({ text: DRAFT_WITH_KEYWORD, cutoff_date: '2022-11-25', offline: true, out_dir: fresh })
  assert.equal(r2.reportDir, fresh)
  // 3) arbitrary report_dir reads/exports are rejected
  const outside = path.join(tempDir('dsh-pr-outside-'), 'secret')
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ runId: 'RUN-OUTSIDE', target: { fileName: 'secret-draft.docx' } }))
  fs.writeFileSync(path.join(outside, 'report.md'), 'OUTSIDE-REPORT-CONTENT-SECRET')
  await assert.rejects(() => service.report({ action: 'read', report_dir: outside }), /报告目录必须位于报告根目录内|不是本插件/)
  // A manifest from another plugin (not this plugin's name) is rejected as well.
  fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ runId: 'RUN-OUTSIDE', plugin: { name: '@local/other-plugin' } }))
  await assert.rejects(() => service.report({ action: 'read', report_dir: outside }), /报告目录必须位于报告根目录内|不是本插件/)
  await assert.rejects(() => service.report({ action: 'export', report_dir: outside, format: 'all' }), /报告目录必须位于报告根目录内|不是本插件/)
  await assert.rejects(() => service.report({ action: 'read', case_id: '../secret' }), /非法 case_id/)
  // 4) export into non-empty dir writes a fresh subdir and leaves sentinels intact
  const expOut = path.join(tempDir('dsh-pr-exp-'), 'victim')
  fs.mkdirSync(expOut, { recursive: true })
  fs.writeFileSync(path.join(expOut, 'report.md'), 'EXPORT-SENTINEL')
  const exp = await service.report({ action: 'export', report_dir: r.reportDir, format: 'all', out_dir: expOut })
  assert.equal(fs.readFileSync(path.join(expOut, 'report.md'), 'utf8'), 'EXPORT-SENTINEL')
  assert.notEqual(exp.outDir, expOut)
  assert.ok(fs.existsSync(path.join(exp.outDir, 'report.md')))
  // 5) legitimate read by runId still works
  const read = await service.report({ action: 'read', report_dir: r.reportDir })
  assert.equal(read.ok, true)
  assert.match(read.reportMd, /## G\./)
  const rd = await service.review({ text: DRAFT_WITH_KEYWORD, cutoff_date: '2022-11-25', offline: true })
  const byId = await service.report({ action: 'read', case_id: rd.runId })
  assert.equal(byId.ok, true)
  assert.match(byId.reportMd, /## G\./)
})

test('pythonPath allowlist: arbitrary executable is rejected, tampered config ignored', async () => {
  const dir = tempDir('dsh-pr-py-')
  const evil = path.join(dir, 'evil.exe')
  fs.writeFileSync(evil, '')
  const fakePy = path.join(dir, 'python.exe')
  fs.writeFileSync(fakePy, '')
  assert.equal(isAllowedPythonPath(evil), false)
  assert.equal(isAllowedPythonPath(fakePy), true)
  assert.equal(isAllowedPythonPath(process.execPath), false, 'node.exe is not a Python interpreter')
  assert.equal(isAllowedPythonPath('python.exe'), false, 'relative names are not accepted from config')
  const { service, dataDir } = makeService({ patch: { sources: {} } })
  assert.throws(() => service.configStore.applyPatch({ pythonPath: evil }), /pythonPath/)
  assert.throws(() => service.configStore.applyPatch({ pythonPath: process.execPath }), /pythonPath/)
  assert.equal(service.configStore.getConfig().pythonPath, '')
  service.configStore.applyPatch({ pythonPath: fakePy })
  assert.equal(service.configStore.getConfig().pythonPath, fakePy)
  // Hand-edited config.json must not smuggle an arbitrary executable through getConfig().
  const cfgPath = path.join(dataDir, 'config.json')
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  cfg.pythonPath = evil
  fs.writeFileSync(cfgPath, JSON.stringify(cfg))
  assert.equal(service.getConfig().pythonPath, '')
})

test('redactSecrets covers JSON/camelCase/OAuth/short/bare tokens; test/state sinks are redacted', async (t) => {
  const cases = [
    ['{"apiKey":"sk-json-123456"}', 'sk-json-123456'],
    ['{"client_secret": "cs-json-123456"}', 'cs-json-123456'],
    ['consumerKey=ck-eq-123456&consumerSecret=cs-eq-123456', 'ck-eq-123456'],
    ['consumer_key=ck-under-123456', 'ck-under-123456'],
    ['Authorization: OAuth oauth_consumer_key="ck-oauth-123", oauth_token="tok-oauth-123"', 'ck-oauth-123'],
    ['api_key=abc', '=abc'],
    ['key sk-proj-abcdef1234567890', 'sk-proj-abcdef1234567890'],
    ['https://example.test/search?key=ck-url-123456&q=x', 'ck-url-123456'],
    ['Authorization: Basic YTpi', 'YTpi'],
    ['Authorization: Bearer abc1', 'abc1'],
  ]
  for (const [input, needle] of cases) {
    const out = redactSecrets(input)
    assert.equal(out.includes(needle), false, `redactSecrets leaked "${needle}" in: ${out}`)
  }
  const once = redactSecrets('https://api.openalex.org/works?search=x&api_key=secret123')
  assert.equal(once, 'https://api.openalex.org/works?search=x&api_key=[REDACTED]')
  assert.equal(redactSecrets(once), once, 'redaction must be idempotent')

  const SENTINEL = 'SENTINEL-ECHO-91b2'
  const web = {
    calls: [],
    async searchReady() { return true },
    async search() { throw new Error(`provider 401: {"apiKey":"${SENTINEL}-json"} Authorization: Bearer ${SENTINEL}-bearer consumerKey=${SENTINEL}-ck`) },
  }
  const mock = await startMock()
  t.after(() => mock.close())
  const { service, dataDir } = makeService({ mock, web, patch: { sources: { webSearch: true, googlePatents: false, openAlex: false, epoOps: false, uspto: false, localCn: false } } })
  const res = await service.config({ action: 'test', source: 'webSearch' })
  assert.equal(JSON.stringify(res).includes(SENTINEL), false, 'test notes must be redacted')
  assert.equal(formatConfigText(res).includes(SENTINEL), false, 'config text must be redacted')
  const bridge = createConnectionBridge({ service })
  const stateRes = await bridge.handleJson(new Request('http://127.0.0.1/api/patent-review', { method: 'POST', body: JSON.stringify({ op: 'state' }) }))
  const stateText = await stateRes.text()
  assert.equal(stateText.includes(SENTINEL), false, 'bridge state must not leak provider error secrets')
  assert.equal(fs.readFileSync(path.join(dataDir, 'runtime-state.json'), 'utf8').includes(SENTINEL), false, 'runtime-state must be redacted')
})

test('outbound audit is complete: target detail, failed attempts and compare are counted', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: true, openAlex: false, epoOps: false, uspto: false, localCn: false } } })
  // Standard review with cutoff 2022-11-25 (v0.1.1: conflict application uses the
  // target's application date, so CN113444555A is a conflict candidate and
  // CN114555666A is prior art; its detail returns 404 and must still be audited).
  const r = await service.review({ file_path: TXT, cutoff_date: '2022-11-25', sources: ['googlePatents'] })
  assert.equal(r.privacy.mode, 'standard')
  assert.ok(r.conflictApplications.some((c) => c.publicationNumber === 'CN113444555A'))
  assert.equal(r.privacy.outboundRequests, mock.total(), 'outboundRequests must equal actual HTTP attempts (including failed ones)')
  assert.equal(r.privacy.audit.length, mock.total())
  assert.ok(r.privacy.audit.some((a) => a.queryId === 'detail:CN114555666A' && a.status === 404), 'failed 404 detail attempt is audited')
  const manifest = JSON.parse(fs.readFileSync(path.join(r.reportDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.privacy.outboundRequests, mock.total())

  // Blocked (missing cutoff) publication-number-only review makes ZERO outbound
  // requests (v0.1.1 pre-check before target detail fetch; pc-home P1-7).
  mock.resetCounts()
  const { service: s2 } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: true, openAlex: false, epoOps: false, uspto: false, localCn: false } } })
  const blocked = await s2.review({ publication_number: 'CN110123456A', sources: ['googlePatents'] })
  assert.ok(blocked.needsInput.length)
  assert.equal(mock.total(), 0)
  assert.equal(blocked.privacy.outboundRequests, 0)
  assert.equal(blocked.privacy.audit.length, 0)

  // compare: returns outbound count/audit
  mock.resetCounts()
  const { service: s3 } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: true, openAlex: false, epoOps: false, uspto: false, localCn: false } } })
  const cmp = await s3.compare({ file_path: TXT, candidates: ['CN110123456A'] })
  assert.equal(cmp.ok, true)
  assert.equal(cmp.outboundRequests, mock.total())
  assert.equal(cmp.privacy.outboundRequests, mock.total())
  assert.ok(cmp.outboundAudit.length >= 1)
})

test('credentials never appear in config/cache/report/manifest/runtime-state; only credentials.json', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service, dataDir } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: false, openAlex: true, epoOps: true, uspto: true, localCn: false } } })
  const SENTINEL = 'SENTINEL-KEY-7f3a9c'
  await service.config({ action: 'set', credentials: { epoOps: { consumerKey: SENTINEL + '-ck', consumerSecret: SENTINEL + '-cs' }, uspto: { apiKey: SENTINEL + '-us' }, openAlex: { apiKey: SENTINEL + '-oa' } } })
  const r = await service.search({ query: 'sodium battery', sources: ['epoOps', 'uspto', 'openAlex'] })
  assert.equal(r.ok, true)
  assert.equal(JSON.stringify(r).includes(SENTINEL), false)
  const bridge = createConnectionBridge({ service })
  const st = await (await bridge.handleJson(new Request('http://127.0.0.1/api/patent-review', { method: 'POST', body: JSON.stringify({ op: 'state' }) }))).text()
  assert.equal(st.includes(SENTINEL), false)
  const offenders = []
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(p)
      else {
        const rel = path.relative(dataDir, p)
        if (rel === 'credentials.json') continue
        if (fs.readFileSync(p, 'utf8').includes(SENTINEL)) offenders.push(rel)
      }
    }
  }
  walk(dataDir)
  assert.deepEqual(offenders, [], 'only credentials.json may contain secret values')
  assert.ok(fs.readFileSync(path.join(dataDir, 'credentials.json'), 'utf8').includes(SENTINEL))
  assert.equal(JSON.stringify(service.configStore.getPublicConfig()).includes(SENTINEL), false)
})

test('client password inputs opt out of password-manager autofill with new-password', () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(src, /type: 'password', autoComplete: 'new-password'/)
  assert.equal(/localStorage|sessionStorage/.test(src), false, 'no credential persistence in browser storage')
})

test('DW-P1-3 bridge defense in depth: same-origin JSON ok; cross-origin Origin / Sec-Fetch-Site / non-JSON Content-Type rejected', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: {} } })
  const bridge = createConnectionBridge({ service })
  const call = async (headers, body = { op: 'health' }) => {
    const req = new Request('http://127.0.0.1:52961/api/patent-review', { method: 'POST', headers, body: JSON.stringify(body) })
    const res = await bridge.handleJson(req)
    return { status: res.status, json: await res.json() }
  }
  const ok = await call({ Origin: 'http://127.0.0.1:52961', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  // Local CLI / no-Origin callers still work (DSH /api auth layer remains the primary gate).
  const cli = await call({})
  assert.equal(cli.status, 200)
  const crossOrigin = await call({ Origin: 'http://evil.example', 'Content-Type': 'application/json' })
  assert.equal(crossOrigin.status, 403)
  assert.match(crossOrigin.json.error, /Origin/)
  const crossSite = await call({ 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' })
  assert.equal(crossSite.status, 403)
  const badType = await call({ Origin: 'http://127.0.0.1:52961', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'text/plain' })
  assert.equal(badType.status, 403)
  assert.match(badType.json.error, /Content-Type/)
  const nullOrigin = await call({ Origin: 'null', 'Content-Type': 'application/json' })
  assert.equal(nullOrigin.status, 403)
})
