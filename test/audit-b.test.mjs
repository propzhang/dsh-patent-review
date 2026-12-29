// Audit-B regression candidates (offline). Run: node --test test/audit-b.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { startMock, makeService, tempDir } from './helpers/mock.mjs'
import { filterAndRank, matchFeature } from '../lib/evidence.js'

const CLAIM = '1. 一种钠离子电池的正极极片，其特征在于，包括集流体和设置在所述集流体至少一侧表面的活性物质层；所述活性物质层包括钠离子电池正极活性材料、导电剂和粘结剂；所述钠离子电池正极活性材料的平均粒径为2μm至8μm；所述活性物质层的单侧厚度为40μm至90μm。'
const TEXT = `公开号：CN115832199B\n申请日：2022-11-25\n优先权日：2021-11-25\n公开日：2023-01-10\n权利要求书\n${CLAIM}\n说明书\n本发明公开了一种钠离子电池正极极片。`

test('B-01 抵触申请判定必须限定同国（CN 申请在先公开在后；US/EP/WO 申请在先公开在后不得标为抵触申请）', () => {
  const fr = filterAndRank({
    candidates: [
      { publicationNumber: 'CN113444555A', publicationDate: '2022-01-15', applicationDate: '2021-10-01', source: 'seed' },
      { publicationNumber: 'US20220123456A1', publicationDate: '2022-06-01', applicationDate: '2021-01-01', source: 'seed' },
      { publicationNumber: 'EP4000001A1', publicationDate: '2022-06-01', applicationDate: '2021-01-01', source: 'seed' },
    ],
    cutoff: '2021-11-25',
    features: [],
  })
  assert.deepEqual(fr.conflictApplications.map((c) => c.publicationNumber), ['CN113444555A'])
})

test('B-02 逐字命中的 quote 必须包含命中的特征原文（长段落不得只截前 420 字）', () => {
  const prefix = '本发明公开了一种钠离子电池正极极片，包括集流体和设置在集流体至少一侧表面的活性物质层，'.repeat(12)
  const feature = '活性物质层的单侧厚度为40μm至90μm'
  const section = prefix + feature + '。'
  const ev = matchFeature({ id: 'F1', text: feature, keywords: ['活性物质层', '厚度'] }, [{ kind: 'claim', claimNo: '1', label: '权利要求1', text: section }])
  assert.equal(ev.status, 'hit')
  assert.ok(ev.evidence[0].quote.includes(feature), 'quote 未包含命中特征')
})

test('B-03 仅公开号 + 缺 cutoff：needsInput 拦截前不得抓取目标详情（0 外呼）', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: true, openAlex: false } } })
  const r = await service.review({ publication_number: 'CN115832199A', sources: ['googlePatents'] })
  assert.ok(r.needsInput.some((x) => /cutoff/.test(x)))
  assert.equal(mock.total(), 0, `缺 cutoff 仍发起了 ${mock.total()} 次外呼：${JSON.stringify(mock.counts)}`)
})

test('B-04 patent_compare 不得把公开日晚于 cutoff 的候选标成 X/Y 参与评价', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { sources: { webSearch: false, googlePatents: true, openAlex: false } } })
  const c = await service.compare({ text: TEXT, cutoff_date: '2021-11-25', candidates: ['CN115832199A'] })
  // CN115832199A 详情公开日 2022-12-27 > cutoff 2021-11-25，必须被日期过滤排除、不参与 X/Y。
  assert.equal(mock.counts.googlePatentsDetail, 1, '候选详情应被实际取到（避免 mock 404 掩盖问题）')
  assert.equal(c.rows[0].candidate.publicationDate, '2022-12-27')
  assert.equal(c.rows[0].dateEligible, false)
  assert.equal(c.rows[0].dateStatus, 'excluded')
  assert.match(c.rows[0].dateReason, /2022-12-27.*2021-11-25/)
  assert.equal(c.advice.xCandidates.includes('CN115832199A'), false, '公开日 2022-12-27 晚于 cutoff 2021-11-25 仍被标为 X')
  assert.deepEqual(c.advice.xCandidates, [])
  assert.equal(c.advice.label, 'none')
})

test('B-05 privacyMode=strict 配置必须约束 patent_search / patent_get（0 外呼）', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const { service } = makeService({ mock, patch: { privacyMode: 'strict', sources: { webSearch: false, googlePatents: true, openAlex: false } } })
  await service.search({ query: 'sodium ion battery', sources: ['googlePatents'] })
  assert.equal(mock.total(), 0, `strict 配置下 patent_search 仍发起 ${mock.total()} 次外呼：${JSON.stringify(mock.counts)}`)
})
