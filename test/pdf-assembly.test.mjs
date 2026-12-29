import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assemblePdfPages, parseText, parseFile, decidePrivacy, extractPdfText } from '../lib/parse.js'
import { fixture, fixturePath } from './helpers/mock.mjs'

const FIXTURE = JSON.parse(fixture('cnipa-pages.json'))
const PAGES = FIXTURE.pages
const TODAY = '2026-12-29'

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('assemblePdfPages: 页分类与 sections（5 页合成 CNIPA 样本）', () => {
  const a = assemblePdfPages(PAGES)
  assert.equal(a.layout, 'cnipa')
  assert.equal(a.pageCount, 5)
  assert.deepEqual(a.pageTypes, ['cover', 'claims', 'claims', 'description', 'drawings'])
  assert.deepEqual(a.warnings, [])
  assert.match(a.sections.cover, /\(19\)国家知识产权局/)
  // 页脚已剥离：页签名/页码/CN 号都不在 sections 和组装文本中
  for (const section of ['cover', 'claims', 'description', 'drawings']) {
    assert.ok(!/权\s*利\s*要\s*求\s*书\s*\d+\s*\/\s*\d+\s*页/.test(a.sections[section]), `${section} 不应残留页脚`)
    assert.ok(!/CN\s*100000001\s*A/.test(a.sections[section]), `${section} 不应残留 CN 页脚`)
    assert.ok(!/\u3000/.test(a.sections[section]), `${section} 不应残留全角空格`)
  }
  assert.ok(!a.sections.description.includes('说 明 书 1/1 页'))
  assert.equal(a.sections.drawings, '图1')
  assert.ok(a.text.startsWith('公开号：CN100000001A\n申请号：202411384008.1\n申请日：2024-09-08\n公开日：2025-05-06\n申请人：'))
  assert.ok(!a.text.includes('优先权日'))
  assert.ok(!a.text.includes('（优先权日）'))
  assert.ok(!a.text.includes('CN 100000001 A'))
  assert.ok(a.text.includes('摘要\n'))
  assert.ok(a.text.includes('权利要求书\n'))
  assert.ok(a.text.includes('说明书\n'))
  assert.ok(a.text.includes('说明书附图\n'))
})

test('页脚剥离：无 CNIPA 页脚签名时自底向上立即停止，不误删正文数字/CN 引用', () => {
  const noFooter = [
    '技术领域',
    '[0001] 本发明涉及一种装置，相关现有技术可参考 CN 100000001 A。',
    '2025',
    '权利要求书',
    '1. 一种装置，其特征在于，包括本体。',
  ]
  // 正文末尾紧邻页边数字与 CN 号，但缺 x/y 页签名：不得作为页脚剥除。
  const a = assemblePdfPages([noFooter.join('\n')])
  assert.equal(a.layout, 'generic-fallback')
  assert.ok(a.warnings.some((w) => /generic-fallback|CNIPA/.test(w)))
  assert.equal(a.text, noFooter.join('\n'))
  assert.deepEqual(a.fields, {})

  // 只有 claims 页签名的页面仍启用；签名上方的正文数字/CN 引用保留。
  const keptBody = [
    '权利要求书',
    '1. 一种装置，其特征在于，包括处理器，引用 CN 100000001 A。',
    '2025',
    '相关实施方式包括 3 个步骤。',
    '权 利 要 求 书 1/1 页',
    '2',
    'CN 100000001 A',
    '2',
  ].join('\n')
  const b = assemblePdfPages([keptBody])
  assert.equal(b.layout, 'cnipa')
  assert.deepEqual(b.pageTypes, ['claims'])
  assert.ok(b.sections.claims.includes('相关实施方式包括 3 个步骤。'))
  assert.ok(b.sections.claims.includes('引用 CN 100000001 A。'))
  assert.ok(!b.text.includes('权 利 要 求 书 1/1 页'))
  assert.ok(!b.text.includes('\nCN 100000001 A\n'))
})

test('封面字段：标题续行、12 人发明人、IPC 续行、摘要 ≤3000 边界、日期规范化、缺优先权不造', () => {
  const a = assemblePdfPages(PAGES)
  const f = a.fields
  assert.equal(f.publicationNumber, 'CN100000001A')
  assert.equal(f.publicationNumberSource, 'pdf-footer')
  assert.equal(f.applicationNumber, '202411384008.1')
  assert.equal(f.applicationDate, '2024-09-08')
  assert.equal(f.publicationDate, '2025-05-06')
  assert.equal('priorityDate' in f, false, '摘要/封面无 (30) 块时不造优先权日')
  assert.equal(f.title, '一种基于知识图谱的制度问答方法、系统及存储介质')
  assert.equal(f.applicant, '某某科技有限公司')
  assert.ok(!f.applicant.includes('地址'), '申请人到地址标签前停止')
  assert.equal(f.inventors.length, 12)
  assert.deepEqual(f.inventors.slice(0, 3), ['张三', '李四', '王五'])
  assert.equal(f.inventors[11], '陈四')
  assert.equal(f.inventor, f.inventors.join('；'))
  assert.deepEqual(f.ipc, ['G06F16/3329', 'G06F16/33', 'G06N5/04'])
  assert.ok(f.abstract.length <= 3000)
  assert.ok(f.abstract.length > 2900)
  assert.ok(!f.abstract.includes('权利要求书2页'), '摘要不越界到封面统计/页脚')
  assert.ok(!f.abstract.includes('边界之外'), '摘要不越界到其他块')
  // 封面 (43) 块内无日期时回退到封面页脚裸日期；有 (43) 块日期时优先块内日期。
  const coverOnlyDateInBlock = PAGES[0].replace('(43)申请公布日 ', '(43)申请公布日 2025.05.07')
  assert.equal(assemblePdfPages([coverOnlyDateInBlock, PAGES[1]]).fields.publicationDate, '2025-05-07')
  // 仅在封面块中出现公开号时来源为 pdf-cover。
  const coverPub = [
    '(19)国家知识产权局',
    '(10)申请公布号 CN 100000002 B',
    '(22)申请日 2025.01.02',
    '(43)申请公布日 2025.06.03',
    '(51)Int.Cl. G06F 16/00',
    '(54)发明名称',
    '测试标题',
    '(57)摘要',
    '测试摘要内容。',
    '(71)申请人 测试公司',
    '(72)发明人 甲、乙',
    '权利要求书1页 说明书1页 附图0页',
  ].join('\n')
  const c = assemblePdfPages([coverPub, '权利要求书\n1. 一种测试方法，其特征在于，包括步骤A。\n权 利 要 求 书 1/1 页'])
  assert.equal(c.fields.publicationNumber, 'CN100000002B')
  assert.equal(c.fields.publicationNumberSource, 'pdf-cover')
  assert.equal(c.fields.publicationDate, '2025-06-03')
  assert.deepEqual(c.fields.inventors, ['甲', '乙'])
  assert.equal(parseText(c.text, { sourceMeta: { pdf: c } }).publicationNumberSource, 'pdf-cover')
})

test('组装后 parseText：10 权项 / 独立 1,8,9,10 / 来源 pdf-footer / 说明书含附图说明并到具体实施方式末尾', () => {
  const a = assemblePdfPages(PAGES)
  const p = parseText(a.text, { sourceMeta: { pdf: a } })
  assert.equal(p.publicationNumber, 'CN100000001A')
  assert.equal(p.publicationNumberSource, 'pdf-footer')
  assert.equal(p.applicationNumber, '202411384008.1')
  assert.equal(p.applicationDate, '2024-09-08')
  assert.equal(p.publicationDate, '2025-05-06')
  assert.equal(p.priorityDate, undefined)
  assert.ok(p.missing.includes('priorityDate'))
  assert.ok(p.missing.includes('cpc'))
  assert.equal(p.title, '一种基于知识图谱的制度问答方法、系统及存储介质')
  assert.equal(p.applicant, '某某科技有限公司')
  assert.equal(p.inventors.length, 12)
  assert.deepEqual(p.ipc, ['G06F16/3329', 'G06F16/33', 'G06N5/04'])
  assert.ok(p.abstract.length <= 3000)
  assert.equal(p.claims.length, 10)
  assert.deepEqual(p.claims.map((c) => c.no), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(p.independentClaims.map((c) => c.no), [1, 8, 9, 10])
  assert.deepEqual(p.dependentClaims.map((c) => c.no), [2, 3, 4, 5, 6, 7])
  assert.ok(p.description.includes('附图说明'))
  assert.ok(p.description.includes('具体实施方式'))
  assert.ok(p.description.trimEnd().endsWith('问答结果应当附带依据。'), '说明书保留到具体实施方式末尾（附图说明不再截断）')
  assert.ok(p.description.includes('[0006] 本实施例中，所述上位制\n度可以被替代'))
  assert.equal(p.cutoff.date, '2024-09-08')
  assert.ok(!JSON.stringify(p.warnings).includes('pdf-cover'))
})

test('清理/归并：断行拼接、CJK 标点空格、权项 1 . 与跨行断句、说明文保留换行', () => {
  const a = assemblePdfPages(PAGES)
  // 中文无缝拼接，英文单词间保留一个空格
  assert.ok(a.sections.claims.includes('获取关系信息，所述关系信息包括替代、被替代、修订、废止、引用、依据、上位制度、下位细则和配套关系；'))
  assert.ok(a.sections.claims.includes('1.一种制度问答方法，其特征在于，包括：获取制度文件；'))
  assert.ok(a.sections.claims.includes('2.根据权利要求1所述的方法，其特征在于，还包括：对候选文件进行有效性判定。'))
  assert.ok(a.sections.claims.includes('10.一种可读存储介质，其特征在于，其上存储有程序'))
  assert.ok(!a.sections.claims.includes('1 .'), '权项号 1 . 归一为 1.')
  assert.ok(!/ [，。；：]/.test(a.sections.claims))
  assert.ok(!/[\u4e00-\u9fff] [\u4e00-\u9fff]/.test(a.sections.claims.replace(/根据权利要求 \d+/, '根据权利要求1')))
  // 说明书保留清理后换行，不合并为一段
  const descLines = a.sections.description.split('\n')
  assert.ok(descLines.includes('技术领域'))
  assert.ok(descLines.includes('背景技术'))
  assert.ok(descLines.includes('发明内容'))
  assert.ok(descLines.includes('附图说明'))
  assert.ok(descLines.includes('具体实施方式'))
  assert.ok(a.sections.description.includes('所述上位制\n度可以被替代'))
  // 无标点断行归并：摘要/权项/标题两端字母数字才加一个空格
  const mixed = assemblePdfPages(['权利要求书\n1. 一种装置，包括\nUSB\n接口和\n存储器。\n权 利 要 求 书 1/1 页'])
  // 仅「两端均为字母数字」的行缝补一个空格；中文与英文相邻按规则不补空格。
  assert.match(mixed.sections.claims, /包括USB接口和存储器。/)
  const en = assemblePdfPages(['Claims\n1. A device comprising\na processor and\nmemory.\n权 利 要 求 书 1/1 页'])
  assert.match(en.sections.claims, /1\.A device comprising a processor and memory\./)
})

test('隐私：pdf-footer/pdf-cover + 有效公开日 auto→standard；无公开日/future/filename→strict', async () => {
  const a = assemblePdfPages(PAGES)
  const p = parseText(a.text, { sourceMeta: { pdf: a } })
  const auto = decidePrivacy({ parsed: p, requested: 'auto', configMode: 'auto', today: TODAY })
  assert.equal(auto.mode, 'standard')
  assert.ok(auto.reasons.includes('published_auto_standard'))

  // 删除公开日（(43) 块与封面页脚日期都去掉）→ strict(publication_date_missing)
  const noDatePages = PAGES.map((page, i) => {
    if (i !== 0) return page
    return page
      .replace('(43)申请公布日 ', '(43)申请公布日')
      .replace(/^2025\.05\.06$/m, '')
      .replace('2025.05.06', '')
  })
  const noDateAssembly = assemblePdfPages(noDatePages)
  const noDate = parseText(noDateAssembly.text, { sourceMeta: { pdf: noDateAssembly } })
  assert.equal(noDate.publicationDate, undefined)
  assert.equal(noDate.publicationNumber, 'CN100000001A')
  const dNoDate = decidePrivacy({ parsed: noDate, requested: 'auto', configMode: 'auto', today: TODAY })
  assert.equal(dNoDate.mode, 'strict')
  assert.ok(dNoDate.reasons.includes('publication_date_missing'))
  assert.ok(noDate.warnings.some((w) => /公开日缺失/.test(w) && /privacy=standard/.test(w) && /allow_online=true/.test(w)))
  // 显式 standard + allow_online 才可覆盖无公开日
  assert.equal(decidePrivacy({ parsed: noDate, requested: 'standard', configMode: 'auto', allowOnline: true, today: TODAY }).mode, 'standard')
  assert.equal(decidePrivacy({ parsed: noDate, requested: 'standard', configMode: 'auto', allowOnline: false, today: TODAY }).mode, 'strict')

  // 未来公开日→strict(publication_date_in_future)，即使来源为 pdf-footer 也不放松
  assert.equal(decidePrivacy({ parsed: p, requested: 'auto', configMode: 'auto', today: '2025-05-05' }).mode, 'strict')
  assert.ok(decidePrivacy({ parsed: p, requested: 'auto', configMode: 'auto', today: '2025-05-05' }).reasons.includes('publication_date_in_future'))

  // offline/requested strict/config strict 仍 strict
  assert.equal(decidePrivacy({ parsed: p, requested: 'auto', configMode: 'auto', offline: true, today: TODAY }).mode, 'strict')
  assert.equal(decidePrivacy({ parsed: p, requested: 'strict', configMode: 'auto', today: TODAY }).mode, 'strict')
  assert.equal(decidePrivacy({ parsed: p, requested: 'auto', configMode: 'strict', today: TODAY }).mode, 'strict')

  // 仅文件名有公开号：仍加 filename_only_publication_number，来源 filename → strict
  const dir = tempDir('dsh-pr-pdf-fn-')
  const fn = path.join(dir, 'CN100000001A-测试.txt')
  fs.writeFileSync(fn, '技术领域\n本发明涉及一种装置。\n权利要求书\n1. 一种装置，其特征在于，包括本体。')
  const pFile = await parseFile(fn)
  assert.equal(pFile.publicationNumberSource, 'filename')
  assert.ok(pFile.draftKeywords.includes('filename_only_publication_number'))
  assert.equal(decidePrivacy({ parsed: pFile, requested: 'auto', configMode: 'auto', today: TODAY }).mode, 'strict')
  // 即使文件名来源的 parsed 对象带有公开日，也不能仅凭文件名认定已公开。
  const fnWithDate = { publicationNumber: 'CN100000001A', publicationNumberSource: 'filename', publicationDate: '2025-05-06' }
  const dFn = decidePrivacy({ parsed: fnWithDate, requested: 'auto', configMode: 'auto', today: TODAY })
  assert.equal(dFn.mode, 'strict')
  assert.ok(dFn.reasons.includes('filename_only_publication_number'))

  // 文件名 + 正文公开号/页脚：正文有公开号和有效公开日时来源非 filename，auto→standard
  const body = '公开号：CN100000001A\n公开日：2025-05-06\n申请日：2024-09-08\n权利要求书\n1. 一种方法，其特征在于，包括步骤A。'
  const pBody = parseText(body, { fileName: 'CN100000001A-测试.txt', format: 'txt' })
  assert.equal(pBody.publicationNumberSource, 'label')
  assert.ok(!pBody.draftKeywords.includes('filename_only_publication_number'))
  assert.equal(decidePrivacy({ parsed: pBody, requested: 'auto', configMode: 'auto', today: TODAY }).mode, 'standard')
})

test('generic-fallback：无 CNIPA 页脚的英文 sample-en.pdf 回退原始文本，原解析结果不变', async (t) => {
  let r
  try {
    r = await extractPdfText(fixturePath('sample-en.pdf'))
  } catch (error) {
    assert.match(String(error.message), /PDF 解析失败/)
    t.skip('本机无 Python+pypdf 后端')
    return
  }
  assert.ok(Array.isArray(r.pages) && r.pages.length >= 1)
  const a = assemblePdfPages(r.pages)
  assert.equal(a.layout, 'generic-fallback')
  assert.equal(a.text, r.pages.join('\n'))
  assert.ok(a.warnings.length >= 1 && /generic-fallback|CNIPA/.test(a.warnings[0]))

  let p
  try {
    p = await parseFile(fixturePath('sample-en.pdf'))
  } catch (error) {
    t.skip('本机无 Python+pypdf 后端')
    return
  }
  assert.equal(p.publicationNumber, 'CN115832199B')
  assert.match(p.title, /Positive electrode sheet/)
  assert.ok(p.claims.length >= 2)
  assert.match(p.source.parser, /python-pypdf/)
  assert.equal(p.source.pdf.layout, 'generic-fallback')
  assert.equal(p.source.pdf.pageCount, r.pageCount)
  assert.ok(p.warnings.some((w) => /generic-fallback/.test(w)))
})

test('parseFile：真实 CNIPA PDF（存在样本时）端到端，source.pdf/rawHash 约定', async (t) => {
  const realPdf = 'C:\\Users\\PROPZHANG\\Documents\\xwechat_files\\wxid_guauz5l909j441_686f\\msg\\file\\2026-12\\CN122885145A_规章制度的问答生成方法、系统和可读存储介质.pdf'
  if (!fs.existsSync(realPdf)) {
    t.skip('真实 CNIPA PDF 样本不在本机')
    return
  }
  let r
  try {
    r = await extractPdfText(realPdf)
  } catch (error) {
    t.skip(`本机无 Python+pypdf 后端：${error.message}`)
    return
  }
  assert.equal(r.pageCount, 21)
  assert.ok(Array.isArray(r.pages) && r.pages.length === 21)
  const p = await parseFile(realPdf)
  // 顶层字段 schema 不变；source.pdf 承载组装元数据
  assert.equal(p.source.pdf.layout, 'cnipa')
  assert.equal(p.source.pdf.pageCount, 21)
  assert.equal(p.source.pdf.sections.cover.length > 500, true)
  assert.equal(p.publicationNumber, 'CN122885145A')
  assert.equal(p.publicationNumberSource, 'pdf-footer')
  assert.equal(p.applicationNumber, '202611384008.1')
  assert.equal(p.applicationDate, '2026-09-08')
  assert.equal(p.publicationDate, '2026-10-09')
  assert.equal(p.priorityDate, undefined)
  assert.equal(p.applicants.length, 1)
  assert.equal(p.inventors.length, 12)
  assert.equal(p.ipc.length, 6)
  assert.equal(p.title, '规章制度的问答生成方法、系统和可读存储介质')
  assert.ok(p.abstract.length > 250 && p.abstract.length <= 3000)
  assert.equal(p.claims.length, 10)
  assert.deepEqual(p.independentClaims.map((c) => c.no), [1, 8, 9, 10])
  assert.ok(p.descriptionChars > 20000)
  assert.ok(p.description.includes('附图说明'))
  assert.ok(p.description.includes('具体实施方式'))
  assert.ok(p.description.trimEnd().endsWith('均应包含在本发明的保护范围之内。'))
  assert.ok(p.missing.includes('priorityDate') && p.missing.includes('cpc'))
  const auto = decidePrivacy({ parsed: p, requested: 'auto', configMode: 'auto', today: '2026-12-29' })
  assert.equal(auto.mode, 'standard')
  assert.ok(auto.reasons.includes('published_auto_standard'))
  // rawChars/rawHash 继续基于原始提取文本（r.text），source.pdf.rawChars 记录同一基准
  assert.equal(p.rawChars, r.text.length)
  assert.equal(p.source.pdf.rawChars, r.text.length)
  assert.equal(p.source.pdf.rawChars !== p.source.pdf.assembledChars, true)
  // 页脚/全角空格已清理
  assert.ok(!p.claimsText.includes('\u3000'))
  assert.ok(!p.description.includes('说　明　书 1/15 页'))
  assert.ok(!p.claimsText.includes('CN 122885145 A'))
})
