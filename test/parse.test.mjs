import test from 'node:test'
import assert from 'node:assert/strict'

import {
  parseText,
  parseFile,
  parseCase,
  splitClaims,
  isDependentClaim,
  computeCutoff,
  decidePrivacy,
  normalizePublicationNumber,
} from '../lib/parse.js'
import { fixture, fixturePath } from './helpers/mock.mjs'

test('txt: 解析 CN115832199B 的著录项、权利要求、说明书与 cutoff', async () => {
  const p = await parseFile(fixturePath('CN115832199B.txt'))
  assert.equal(p.publicationNumber, 'CN115832199B')
  assert.equal(p.applicationNumber, 'CN202211234567.8')
  assert.equal(p.applicationDate, '2022-11-25')
  assert.equal(p.priorityDate, '2021-11-25')
  assert.equal(p.publicationDate, '2023-01-10')
  assert.equal(p.applicant, '北京某某新能源科技有限公司')
  assert.equal(p.inventor, '张三；李四')
  assert.deepEqual(p.ipc, ['H01M4/62', 'H01M10/054'])
  assert.deepEqual(p.cpc, ['H01M4/62', 'H01M10/054'])
  assert.match(p.title, /钠离子电池的正极极片/)
  assert.match(p.abstract, /集流体和设置在所述集流体至少一侧表面的活性物质层/)
  assert.equal(p.claims.length, 6)
  assert.equal(p.independentClaims.length, 3, '独立权利要求：1、5（方法）、6（电池）')
  assert.equal(p.dependentClaims.length, 3, '从属权利要求：2、3、4')
  assert.deepEqual(p.independentClaims.map((c) => c.no), [1, 5, 6])
  assert.deepEqual(p.dependentClaims.map((c) => c.no), [2, 3, 4])
  // cutoff = min(优先权日, 申请日) → 优先权日更早
  assert.deepEqual(p.cutoff, { date: '2021-11-25', source: 'priority', missing: false })
  assert.equal(p.source.format, 'txt')
  assert.equal(p.source.fileName, 'CN115832199B.txt')
  assert.match(p.source.sha256, /^[0-9a-f]{64}$/)
  assert.equal(p.source.parser, 'text-utf8')
  assert.ok(p.descriptionChars > 100)
})

test('xml: CNIPA 风格 XML 字段与权要优先于正文标签解析', async () => {
  const p = await parseFile(fixturePath('CN115832199B.xml'))
  assert.equal(p.publicationNumber, 'CN115832199B')
  assert.equal(p.publicationNumberSource, 'xml')
  assert.equal(p.applicationNumber, 'CN202211234567.8')
  assert.equal(p.applicationDate, '2022-11-25')
  assert.equal(p.priorityDate, '2021-11-25')
  assert.equal(p.publicationDate, '2023-01-10')
  assert.equal(p.applicant, '北京某某新能源科技有限公司')
  assert.match(p.title, /钠离子电池的正极极片/)
  assert.deepEqual(p.ipc, ['H01M4/62', 'H01M10/054'])
  assert.equal(p.claims.length, 3)
  assert.deepEqual(p.independentClaims.map((c) => c.no), [1])
  assert.deepEqual(p.dependentClaims.map((c) => c.no), [2, 3])
  assert.match(p.abstract, /活性物质层/)
  assert.match(p.description, /本发明属于电池技术领域/)
  assert.equal(p.cutoff.date, '2021-11-25')
  assert.equal(p.source.parser, 'xml-tags')
})

test('docx: 解压 word/document.xml 并抽取文本、权要', async () => {
  const p = await parseFile(fixturePath('CN115832199B.docx'))
  assert.equal(p.publicationNumber, 'CN115832199B')
  assert.equal(p.applicationDate, '2022-11-25')
  assert.equal(p.priorityDate, '2021-11-25')
  assert.equal(p.publicationDate, '2023-01-10')
  assert.equal(p.claims.length, 6)
  assert.equal(p.independentClaims.length, 3)
  assert.match(p.title, /钠离子电池的正极极片/)
  assert.equal(p.source.parser, 'docx-zip-xml')
  assert.match(p.source.sha256, /^[0-9a-f]{64}$/)
})

test('pdf: 有 pypdf 后端时解析英文 PDF；无后端时给出明确错误（此处可跳过）', async (t) => {
  let p
  try {
    p = await parseFile(fixturePath('sample-en.pdf'))
  } catch (error) {
    assert.match(String(error.message), /PDF 解析失败/)
    t.skip('本机无 Python+pypdf 后端，PDF 实测跳过（错误信息已明确）')
    return
  }
  assert.equal(p.publicationNumber, 'CN115832199B')
  assert.match(p.title, /Positive electrode sheet/)
  assert.ok(p.claims.length >= 2)
  assert.match(p.source.parser, /python-pypdf/)
})

test('splitClaims / isDependentClaim：编号权项拆分、独立/从属识别、保留原文', () => {
  assert.equal(isDependentClaim('根据权利要求1所述的正极极片，其特征在于，所述导电剂包括导电炭黑。'), true)
  assert.equal(isDependentClaim('如权利要求2所述的方法，其特征在于，还包括干燥步骤。'), true)
  assert.equal(isDependentClaim('一种钠离子电池，其特征在于，包括权利要求1至4任一项所述的正极极片。'), false)
  assert.equal(isDependentClaim('一种制备权利要求1至4任一项所述的正极极片的方法，其特征在于，包括以下步骤：混合。'), false)
  assert.equal(isDependentClaim('As claimed in claim 1, the device further comprises a sensor.'), true)

  const claims = splitClaims(fixture('CN115832199B.txt').split('权利要求书')[1].split('说明书')[0])
  assert.equal(claims.length, 6)
  assert.deepEqual(claims.map((c) => c.no), [1, 2, 3, 4, 5, 6])
  assert.equal(claims[0].independent, true)
  assert.equal(claims[1].independent, false)
  assert.equal(claims[4].independent, true)
  assert.equal(claims[5].independent, true)
  // 原文保留：权项文本含完整特征句
  assert.match(claims[0].text, /所述活性物质层的单侧厚度为40μm至90μm/)
  assert.match(claims[4].text, /对涂布后的集流体进行辊压和干燥/)
})

test('computeCutoff：cutoff = min(优先权日, 申请日)，显式 cutoff 优先，缺失不默认今天', () => {
  assert.deepEqual(computeCutoff({ priorityDate: '2021-11-25', applicationDate: '2022-11-25' }), { date: '2021-11-25', source: 'priority', missing: false })
  assert.deepEqual(computeCutoff({ priorityDate: '2023-01-01', applicationDate: '2022-11-25' }), { date: '2022-11-25', source: 'application', missing: false })
  assert.deepEqual(computeCutoff({ priorityDate: '2021-11-25' }), { date: '2021-11-25', source: 'priority', missing: false, warning: 'application_date_missing' })
  assert.deepEqual(computeCutoff({ applicationDate: '2022-11-25' }), { date: '2022-11-25', source: 'application', missing: false, warning: 'priority_date_missing' })
  assert.deepEqual(computeCutoff({ priorityDate: '2021-11-25', applicationDate: '2022-11-25', explicit: '2021-06-01' }), { date: '2021-06-01', source: 'user', missing: false })
  const missing = computeCutoff({})
  assert.equal(missing.missing, true)
  assert.equal(missing.date, undefined)
})

test('cutoff 缺失：parseText 标记 missing=cutoff 并给出明确警告，不填今天', () => {
  const text = '公开号：CN115832199B\n公开日：2023-01-10\n权利要求书\n1. 一种测试装置，其特征在于，包括本体和设置在所述本体上的传感器。'
  const p = parseText(text, { format: 'txt' })
  assert.equal(p.cutoff.missing, true)
  assert.equal(p.cutoff.date, undefined)
  assert.ok(p.missing.includes('cutoff'))
  assert.ok(p.warnings.some((w) => /缺少申请日与优先权日.*cutoff/.test(w)))
  assert.ok(!JSON.stringify(p.cutoff).includes(new Date().toISOString().slice(0, 10)))
})

test('decidePrivacy：auto 无公开号/草稿/未来公开日→strict；已公开→standard；offline 永远 strict', () => {
  const published = { publicationNumber: 'CN115832199B', publicationDate: '2023-01-10' }
  assert.equal(decidePrivacy({ parsed: published, requested: 'auto', configMode: 'auto', today: '2026-12-29' }).mode, 'standard')

  const noPub = { publicationDate: '2023-01-10' }
  const d1 = decidePrivacy({ parsed: noPub, requested: 'auto', configMode: 'auto', today: '2026-12-29' })
  assert.equal(d1.mode, 'strict')
  assert.ok(d1.reasons.includes('no_publication_number'))

  const draft = { publicationNumber: 'CN115832199B', publicationDate: '2023-01-10', draftKeywords: ['申请稿'] }
  const d2 = decidePrivacy({ parsed: draft, requested: 'auto', configMode: 'auto', today: '2026-12-29' })
  assert.equal(d2.mode, 'strict')
  assert.ok(d2.reasons.includes('draft_or_unpublished_keyword'))

  const future = { publicationNumber: 'CN115832199B', publicationDate: '2027-01-01' }
  const d3 = decidePrivacy({ parsed: future, requested: 'auto', configMode: 'auto', today: '2026-12-29' })
  assert.equal(d3.mode, 'strict')
  assert.ok(d3.reasons.includes('publication_date_in_future'))

  const d4 = decidePrivacy({ parsed: published, requested: 'auto', configMode: 'auto', offline: true })
  assert.equal(d4.mode, 'strict')
  assert.ok(d4.reasons.includes('offline_flag'))

  assert.equal(decidePrivacy({ parsed: published, requested: 'strict', configMode: 'auto' }).mode, 'strict')
  assert.equal(decidePrivacy({ parsed: published, requested: 'auto', configMode: 'strict' }).mode, 'strict')

  // allow_online 仅在显式 standard 时生效
  const d5 = decidePrivacy({ parsed: noPub, requested: 'standard', configMode: 'auto', allowOnline: true })
  assert.equal(d5.mode, 'standard')
  assert.ok(d5.reasons.includes('user_authorized_online_without_publication_number'))
})

test('parseText：草稿关键词触发 strict；公开号规范化', () => {
  const p = parseText('内部资料 申请稿\n公开号：CN115832199B\n公开日：2023-01-10\n申请日：2022-11-25\n权利要求书\n1. 一种装置，其特征在于，包括本体。')
  assert.equal(p.publicationNumber, 'CN115832199B')
  assert.ok(p.draftKeywords.includes('申请稿'))
  assert.equal(p.publicationStatus, 'unpublished_likely')
  assert.equal(decidePrivacy({ parsed: p, requested: 'auto', configMode: 'auto', today: '2026-12-29' }).mode, 'strict')
  assert.equal(normalizePublicationNumber('cn 115832199 b'), 'CN115832199B')
  assert.equal(normalizePublicationNumber('CN202211234567.8'), undefined, '12 位申请号不应当作公开号')
})

test('parseCase / parseFile：错误输入给出明确 UserError', async () => {
  await assert.rejects(() => parseFile(fixturePath('does-not-exist.txt')), /文件不存在或不可读/)
  await assert.rejects(() => parseText('', { format: 'txt' }) && parseCase({}), /需要提供 file_path、text 或 publication_number/)
  // 不支持的扩展名：构造一个临时 .xyz 文件
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmp = path.join(os.tmpdir(), `dsh-pr-${Date.now()}.xyz`)
  fs.writeFileSync(tmp, 'hello')
  try {
    await assert.rejects(() => parseFile(tmp), /不支持的文件类型/)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
})
