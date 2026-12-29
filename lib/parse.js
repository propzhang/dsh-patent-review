/**
 * Local patent document parsing (txt/md/xml/docx/pdf), field extraction,
 * claim splitting, cutoff and privacy decisions. Zero network calls.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

import { readZipEntry } from './zip.js'
import {
  UserError,
  errorMessage,
  earliestDate,
  isAllowedPythonPath,
  normalizeDate,
  normalizeNewlines,
  nowIso,
  sha256Hex,
  shortHash,
  stripBom,
  todayIso,
} from './util.js'

const CN_APP_RE = /(?:CN\s*)?\d{12}\s*\.\s*\d/g
const PUB_GLOBAL_RE = /\b(CN|US|EP|WO|JP|KR|DE|GB|FR|TW|HK|AU|CA|RU|IN|BR|MX|ES|IT|SE|NL|CH|AT|BE|DK|FI|NO|PL|PT|CZ|HU|RO|IL|SG|MY|TH|VN|ID|PH|NZ|ZA)(\d{4,}[A-Z]\d?)\b/g
const CLASS_RE = /[A-H]\d{2}[A-Z]\s?\d+\s?\/\s?\d+/g

export function cleanCode(code) {
  return String(code || '').toUpperCase().replace(/\s+/g, '')
}

/** Normalize a publication number such as "cn 115832199 b" -> "CN115832199B". */
export function normalizePublicationNumber(value) {
  if (value === undefined || value === null) return undefined
  let s = String(value).trim().toUpperCase().replace(/[\s\-_]/g, '')
  if (!s) return undefined
  let m = s.match(/^([A-Z]{2})(\d{4,})([A-Z]\d?)?$/)
  if (!m) {
    const m2 = s.match(/(?:^|[^A-Z0-9])([A-Z]{2})(\d{4,})([A-Z]\d?)(?![A-Z0-9])/)
    if (m2) m = m2
  }
  if (!m) return undefined
  const country = m[1]
  const digits = m[2]
  const kind = m[3] || ''
  // CN application numbers are 12 digits (+check digit); reject as publication numbers when no kind.
  if (!kind && country === 'CN' && digits.length >= 12) return undefined
  if (!kind && country === 'WO' && digits.length >= 12) return undefined
  return `${country}${digits}${kind}`
}

export function normalizeApplicationNumber(value) {
  if (value === undefined || value === null) return undefined
  let s = String(value).trim().toUpperCase().replace(/\s+/g, '')
  if (!s) return undefined
  // Tolerate "CN 202211234567 8" (check digit separated by whitespace).
  s = s.replace(/^(CN)?(\d{12})(\d)$/, (_, c, n, d) => `${c || ''}${n}.${d}`)
  const m = s.match(/(CN)?(\d{8,12})(?:\.(\d))?/)
  if (!m) return undefined
  return `${m[1] || ''}${m[2]}${m[3] ? '.' + m[3] : ''}`
}

export function splitBasePub(pub) {
  const p = normalizePublicationNumber(pub) || String(pub || '').toUpperCase()
  const m = p.match(/^([A-Z]{2})(\d{4,})([A-Z]\d?)?$/)
  return m ? { country: m[1], digits: m[2], kind: m[3] || '', base: `${m[1]}${m[2]}` } : { country: '', digits: p, kind: '', base: p }
}

export function isDependentClaim(text) {
  const t = String(text || '').trim()
  return (
    /^(?:根据|如|按照|依据|按)?\s*权利要求\s*\d+/.test(t) ||
    /^如权利要求/.test(t) ||
    /^(?:according to|as claimed in|of)\s+claim\s+\d+/i.test(t) ||
    /^claim\s+\d+\s*(?:wherein|according)/i.test(t) ||
    /\b(?:according to|as claimed in)\s+claim\s+\d+/i.test(t)
  )
}

export function splitClaims(claimsText) {
  const text = normalizeNewlines(claimsText || '').trim()
  if (!text) return []
  // Numbered claim blocks: prefer line-start numbers, then inline numbers.
  const candidates = []
  for (const re of [/(?:^|\n)[ \t]*(?:权利要求\s*)?(\d{1,3})[ \t]*[.、．][ \t]*/g, /(\d{1,3})[ \t]*[.、．](?=[\u4e00-\u9fffA-Za-z])/g]) {
    let m
    while ((m = re.exec(text))) {
      candidates.push({ num: Number(m[1]), start: m.index, bodyStart: m.index + m[0].length })
    }
    if (candidates.length >= 1) break
  }
  // Keep a strictly increasing sequence starting at 1 (or at the first number) to avoid body numbers.
  const picked = []
  let expected = candidates.length ? candidates[0].num : 1
  for (const c of candidates) {
    if (c.num === expected || picked.length === 0) {
      picked.push(c)
      expected = c.num + 1
    }
  }
  let claims = []
  if (picked.length === 0) {
    claims = [{ no: 1, text: text.replace(/\s+/g, ' ').trim() }]
  } else {
    for (let i = 0; i < picked.length; i++) {
      const start = picked[i].bodyStart
      const end = i + 1 < picked.length ? picked[i + 1].start : text.length
      const body = text.slice(start, end).trim()
      if (body) claims.push({ no: picked[i].num, text: body.replace(/\n+/g, '\n').trim() })
    }
  }
  return claims.map((c) => ({ ...c, independent: !isDependentClaim(c.text) }))
}

function decodeXmlEntities(s) {
  return String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

function stripXmlTags(s) {
  return normalizeNewlines(
    decodeXmlEntities(
      String(s ?? '')
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<\/?(?:p|br|div|li|tr|claim|claim-text|paragraph|row)\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' '),
    ),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
}

function tagValue(xml, names) {
  for (const name of names) {
    const re = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`, 'i')
    const m = xml.match(re)
    if (m) {
      const value = stripXmlTags(m[1]).trim()
      if (value) return value
    }
  }
  return undefined
}

function labelLine(text, labels) {
  const joined = labels.join('|')
  const re = new RegExp(`(?:^|\\n)[ \\t]*(?:\\(\\d{1,2}\\)[ \\t]*)?(?:${joined})[ \\t]*(?:[:：]|为)?[ \\t]*([^\\n]{1,400})`, 'i')
  const m = text.match(re)
  if (m) return m[1].trim()
  const inline = new RegExp(`(?:${joined})[ \\t]*[:：][ \\t]*([^\\n]{1,400})`, 'i')
  const mi = text.match(inline)
  return mi ? mi[1].trim() : undefined
}

const LABELS = {
  applicationNumber: ['申请号', '申请编号', 'Application\\s*(?:Number|No\\.?)', 'Appl\\.?\\s*No\\.?'],
  publicationNumber: ['公开号', '公告号', '公开\\(公告\\)号', '授权公告号', 'Publication\\s*(?:Number|No\\.?)', 'Pub\\.?\\s*No\\.?'],
  applicationDate: ['申请日', '申请日期', 'Filing\\s*Date', 'Application\\s*Date'],
  priorityDate: ['优先权日', '优先权日期', '最早优先权日', 'Priority\\s*Date(?:s)?'],
  publicationDate: ['公开日', '公开日期', '公告日', '授权公告日', 'Publication\\s*Date', 'Date\\s*of\\s*Publication'],
  applicant: ['申请（专利权）人', '申请人', '专利权人', 'Applicant', 'Assignee', 'Patentee'],
  inventor: ['发明人', '设计人', 'Inventor(?:s)?'],
  title: ['发明名称', '实用新型名称', '外观设计名称', 'Title', 'Invention\\s*Title'],
  ipc: ['IPC\\s*分类号', '国际专利分类号', 'Int\\.?\\s*Cl\\.?', 'IPC'],
  cpc: ['CPC\\s*分类号', 'CPC'],
}

function cleanLineValue(value) {
  return String(value || '')
    .replace(/[ \t]+/g, ' ')
    .replace(/[;；,，]\s*$/, '')
    .trim()
}

function splitPeople(value) {
  if (!value) return []
  return value
    .split(/[;；]/)
    .map((s) => cleanLineValue(s))
    .filter((s) => s.length > 0 && s.length <= 120)
}

function extractClasses(text, label) {
  const codes = []
  const joined = label.join('|')
  const re = new RegExp(`(?:^|\\n)[ \\t]*(?:\\(\\d{1,2}\\)[ \\t]*)?(?:${joined})[ \\t]*[:：]?[ \\t]*([^\\n]{1,300})`, 'i')
  const m = text.match(re)
  if (m) {
    let region = m[0]
    if (!CLASS_RE.test(region)) {
      // classification codes may continue on the next line(s)
      const idx = m.index + m[0].length
      region += '\n' + text.slice(idx, idx + 240)
    }
    CLASS_RE.lastIndex = 0
    let c
    while ((c = CLASS_RE.exec(region))) codes.push(cleanCode(c[0]))
  }
  return [...new Set(codes)]
}

function findSection(text, startPatterns, endPatterns) {
  for (const sp of startPatterns) {
    sp.lastIndex = 0
    const m = sp.exec(text)
    if (!m) continue
    const start = m.index + m[0].length
    let end = text.length
    for (const ep of endPatterns) {
      ep.lastIndex = 0
      const rest = text.slice(start)
      const em = ep.exec(rest)
      if (em) end = Math.min(end, start + em.index)
    }
    return text.slice(start, end).trim()
  }
  return undefined
}

const CLAIMS_START = [
  /(?:^|\n)[ \t]*权利要求书[ \t]*(?:\n|$)/m,
  /(?:^|\n)[ \t]*权利要求[ \t]*(?:\n|$)/m,
  /(?:^|\n)[ \t]*Claims?[ \t]*(?:\n|$)/im,
]
const CLAIMS_END = [
  /(?:^|\n)[ \t]*说明书[ \t]*(?:\n|$)/m,
  /(?:^|\n)[ \t]*说明书附图[ \t]*(?:\n|$)/m,
  /(?:^|\n)[ \t]*Description[ \t]*(?:\n|$)/im,
  /(?:^|\n)[ \t]*Drawings[ \t]*(?:\n|$)/im,
]
const DESC_START = [
  /(?:^|\n)[ \t]*说明书[ \t]*(?:\n|$)/m,
  /(?:^|\n)[ \t]*Description[ \t]*(?:\n|$)/im,
]
const DESC_END = [
  /(?:^|\n)[ \t]*说明书附图[ \t]*(?:\n|$)/m,
  /(?:^|\n)[ \t]*Drawings[ \t]*(?:\n|$)/im,
  /(?:^|\n)[ \t]*Claims?[ \t]*(?:\n|$)/im,
]

function extractAbstract(text) {
  const start = [
    /(?:^|\n)[ \t]*(?:\(\d{1,2}\)[ \t]*)?(?:说明书)?摘要[ \t]*[:：]?[ \t]*(?:\n|$)/m,
    /(?:^|\n)[ \t]*Abstract[ \t]*[:：]?[ \t]*(?:\n|$)/im,
  ]
  const end = [/(?:^|\n)[ \t]*(?:权利要求书|权利要求|说明书|Claims?|Description)[ \t]*(?:\n|$)/m]
  const found = findSection(text, start, end)
  if (found) return found.slice(0, 3000).trim()
  // (57)摘要 inline
  const m = text.match(/\(\d{1,2}\)[ \t]*摘要[ \t]*[:：]?[ \t]*([\s\S]{10,3000}?)(?=(?:\n[ \t]*(?:\(\d{1,2}\)|权利要求书|说明书))|$)/)
  return m ? m[1].trim() : undefined
}

function extractTitle(text) {
  const fromLabel = labelLine(text, LABELS.title)
  if (fromLabel) {
    const v = cleanLineValue(fromLabel)
    if (v && v.length <= 200) return v
  }
  return undefined
}

function extractFromXml(xml) {
  const t = (names) => tagValue(xml, names)
  const text = stripXmlTags(xml)
  const claimsRaw = t(['claims', 'claim-set', 'claims-text'])
  const descRaw = t(['description', 'description-text'])
  const abstractRaw = t(['abstract', 'summary'])
  return {
    text,
    fields: {
      applicationNumberRaw: t(['application-number', 'applicationNumber', 'appNo', 'application-no']),
      publicationNumberRaw: t(['publication-number', 'publicationNumber', 'pubNo', 'publication-no']),
      applicationDateRaw: t(['application-date', 'applicationDate', 'filing-date', 'filingDate']),
      priorityDateRaw: t(['priority-date', 'priorityDate', 'priority-date-earliest', 'earliest-priority-date']),
      publicationDateRaw: t(['publication-date', 'publicationDate', 'grant-date', 'grantDate']),
      applicantRaw: t(['applicant', 'applicants', 'assignee', 'assignee-name']),
      inventorRaw: t(['inventor', 'inventors']),
      titleRaw: t(['invention-title', 'title', 'patent-title']),
      ipcRaw: t(['ipc', 'ipc-codes', 'classification-ipc']),
      cpcRaw: t(['cpc', 'cpc-codes', 'classification-cpc']),
      abstractRaw,
      claimsRaw,
      descriptionRaw: descRaw,
    },
  }
}

function extractFields(text) {
  const applicantRaw = labelLine(text, LABELS.applicant)
  const inventorRaw = labelLine(text, LABELS.inventor)
  let publicationNumber = normalizePublicationNumber(labelLine(text, LABELS.publicationNumber))
  let pubSource = publicationNumber ? 'label' : undefined
  if (!publicationNumber) {
    PUB_GLOBAL_RE.lastIndex = 0
    const m = PUB_GLOBAL_RE.exec(text)
    if (m) {
      publicationNumber = normalizePublicationNumber(m[0])
      pubSource = 'text'
    }
  }
  const applicationNumber = normalizeApplicationNumber(labelLine(text, LABELS.applicationNumber) || (text.match(CN_APP_RE) || [])[0])
  const applicationDate = normalizeDate(labelLine(text, LABELS.applicationDate))
  const priorityDate = normalizeDate(labelLine(text, LABELS.priorityDate))
  const publicationDate = normalizeDate(labelLine(text, LABELS.publicationDate))
  const applicants = splitPeople(applicantRaw)
  const inventors = splitPeople(inventorRaw)
  const ipcFromLabel = extractClasses(text, LABELS.ipc)
  let ipc = ipcFromLabel
  if (ipc.length === 0) {
    CLASS_RE.lastIndex = 0
    const all = text.match(CLASS_RE) || []
    ipc = [...new Set(all.map(cleanCode).filter((c) => /^[A-H]\d{2}[A-Z]\d+\/\d+$/.test(c)))]
  }
  const cpc = extractClasses(text, LABELS.cpc)
  const claimsText = findSection(text, CLAIMS_START, CLAIMS_END)
  let description = findSection(text, DESC_START, DESC_END)
  if (description && claimsText && description.length > 400000) description = description.slice(0, 400000)
  return {
    publicationNumber,
    publicationNumberSource: pubSource,
    applicationNumber,
    applicationDate,
    priorityDate,
    publicationDate,
    applicants,
    applicant: applicants.join('；') || undefined,
    inventors,
    inventor: inventors.join('；') || undefined,
    title: extractTitle(text),
    ipc,
    cpc,
    abstract: extractAbstract(text),
    claimsText,
    description,
    claims: splitClaims(claimsText),
  }
}

/* ------------------------------------------------------------------ *
 * CNIPA standard-layout PDF assembly.
 *
 * CNIPA publication PDFs extracted page-by-page contain a fixed page
 * footer at the bottom of each page (signature line, page number, CN
 * publication number, page number). The cover page carries numbered
 * bibliographic blocks (10)/(43)/(21)/(22)/(30)/(51)/(54)/(57)/(71)/(72).
 * This layer classifies pages, strips only strict CNIPA footers, extracts
 * cover fields block-by-block and assembles clean canonical text for the
 * existing text rules (parseText). It never calls the network.
 * ------------------------------------------------------------------ */

const FOOTER_CLAIMS_RE = /^权\s*利\s*要\s*求\s*书\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*页$/
const FOOTER_DESC_RE = /^说\s*明\s*书\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*页$/
const FOOTER_DRAWINGS_RE = /^说\s*明\s*书\s*附\s*图\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*页$/
const COVER_STATS_RE = /^权\s*利\s*要\s*求\s*书\s*(\d{1,4})\s*页\s*说\s*明\s*书\s*(\d{1,4})\s*页\s*附\s*图\s*(\d{1,4})\s*页$/
const FOOTER_CN_RE = /^CN\s*\d{7,12}\s*[A-Z]\d?$/i
const BARE_DATE_RE = /^\d{4}\.\d{1,2}\.\d{1,2}$/
const PURE_PAGE_NUMBER_RE = /^\d{1,4}$/
const COVER_TAG_SET = new Set(['10', '12', '19', '21', '22', '30', '43', '51', '54', '57', '71', '72', '74'])
const FALLBACK_WARNING = '未识别到 CNIPA 标准页脚（权利要求书/说明书/说明书附图 x/y 页）：layout=generic-fallback，已回退通用文本解析'

const CJK_CHAR_CLASS = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff'
const CJK_PUNCT_CLASS = '，。；：、！？（）【】《》〈〉「」『』“”‘’—…·～'
const CJK_PUNCT_SPACE_RE = new RegExp(`[ \\t]*([${CJK_PUNCT_CLASS}])[ \\t]*`, 'g')
const CJK_BETWEEN_SPACE_RE = new RegExp(`(?<=[${CJK_CHAR_CLASS}])[ \\t]+(?=[${CJK_CHAR_CLASS}])`, 'g')
const PROTECTED_LINE_START_RE = /^(?:\d{1,3}\s*[.、．]\s*|\[\d{4}\]|(?:技术领域|背景技术|发明内容|附图说明|具体实施方式|实施例(?:[一二三四五六七八九十百\d]+)?|权利要求书|说明书附图|说明书|摘要|Claims?|Description|Drawings|Technical\s+Field|Background(?:\s+Art)?|Summary|Detailed\s+Description)(?:$|[：:\s]))/

function compactFooterLine(line) {
  return String(line ?? '').replace(/[\s\u3000]+/g, ' ').trim()
}

function footerKindOf(line, pageIsCover) {
  const c = compactFooterLine(line)
  if (!c) return null
  if (FOOTER_CLAIMS_RE.test(c)) return 'claims-sig'
  if (FOOTER_DRAWINGS_RE.test(c)) return 'drawings-sig'
  if (FOOTER_DESC_RE.test(c)) return 'description-sig'
  if (COVER_STATS_RE.test(c)) return 'cover-stats'
  if (FOOTER_CN_RE.test(c)) return 'pub'
  if (PURE_PAGE_NUMBER_RE.test(c)) return 'page'
  if (pageIsCover && BARE_DATE_RE.test(c)) return 'date'
  return null
}

function bottomNonEmptyLines(lines, count = 12) {
  const indices = []
  for (let i = 0; i < lines.length; i++) if (String(lines[i] ?? '').trim()) indices.push(i)
  return indices.slice(-count).map((i) => lines[i])
}

function classifyPdfPage(lines) {
  const bottom = bottomNonEmptyLines(lines, 12)
  const tags = new Set()
  for (const line of lines) {
    const m = compactFooterLine(line).match(/^\((\d{1,2})\)/)
    if (!m) continue
    const tag = String(Number(m[1]))
    if (COVER_TAG_SET.has(tag)) tags.add(tag)
  }
  const hasCoverStats = bottom.some((l) => COVER_STATS_RE.test(compactFooterLine(l)))
  if (hasCoverStats || tags.size >= 3) {
    return { type: 'cover', hasCoverStats, coverTags: tags.size }
  }
  if (bottom.some((l) => FOOTER_DRAWINGS_RE.test(compactFooterLine(l)))) return { type: 'drawings' }
  if (bottom.some((l) => FOOTER_CLAIMS_RE.test(compactFooterLine(l)))) return { type: 'claims' }
  if (bottom.some((l) => FOOTER_DESC_RE.test(compactFooterLine(l)))) return { type: 'description' }
  return { type: 'unknown' }
}

function stripCnipaFooter(lines, info) {
  const isCover = info.type === 'cover'
  const bottom = bottomNonEmptyLines(lines, 12)
  const hasSectionSignature = bottom.some((l) => {
    const k = footerKindOf(l, false)
    return k === 'claims-sig' || k === 'description-sig' || k === 'drawings-sig' || k === 'cover-stats'
  })
  const hasCoverAnchor =
    isCover &&
    bottom.some((l) => {
      const k = footerKindOf(l, true)
      return k === 'cover-stats' || k === 'pub' || k === 'date' || k === 'page'
    })
  const anchored = isCover ? hasCoverAnchor : hasSectionSignature
  if (!anchored) return { ...info, rawLines: lines, bodyLines: lines.slice(), removed: [] }
  let i = lines.length - 1
  while (i >= 0 && !String(lines[i] ?? '').trim()) i--
  const removed = []
  while (i >= 0) {
    const line = lines[i]
    if (!String(line ?? '').trim()) {
      if (removed.length) {
        removed.push({ line, kind: 'blank' })
        i--
        continue
      }
      break
    }
    const kind = footerKindOf(line, isCover)
    if (!kind) break
    removed.push({ line, kind })
    i--
    // The signature line is the top boundary of the footer. Anything above
    // it is body text even if it happens to look like a page number or a CN
    // reference (never strip ordinary body numbers/CN citations).
    if (kind === 'claims-sig' || kind === 'description-sig' || kind === 'drawings-sig' || kind === 'cover-stats') break
  }
  return { ...info, rawLines: lines, bodyLines: lines.slice(0, i + 1), removed }
}

function cleanPdfLine(raw) {
  let s = String(raw ?? '')
    .replace(/\u3000/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
  s = s.replace(CJK_PUNCT_SPACE_RE, '$1')
  s = s.replace(CJK_BETWEEN_SPACE_RE, '')
  s = s.replace(CJK_PUNCT_SPACE_RE, '$1')
  return s.trim()
}

function cleanClaimPdfLine(raw) {
  return cleanPdfLine(raw).replace(/^(\d{1,3})\s*[.、．]\s*/, '$1.')
}

function isProtectedLineStart(line) {
  return PROTECTED_LINE_START_RE.test(line)
}

function joinSeamlessLines(lines) {
  let out = ''
  for (const line of lines) {
    if (!line) continue
    if (!out) {
      out = line
      continue
    }
    const sep = /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(line) ? ' ' : ''
    out += sep + line
  }
  return out
}

function mergePdfLines(lines) {
  const out = []
  for (const line of lines) {
    if (!line) continue
    if (!out.length) {
      out.push(line)
      continue
    }
    const prev = out[out.length - 1]
    if (isProtectedLineStart(line) || /[。；;！？!?]$/.test(prev)) {
      out.push(line)
      continue
    }
    const sep = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(line) ? ' ' : ''
    out[out.length - 1] = prev + sep + line
  }
  return out.join('\n')
}

function parseCoverBlocks(bodyLines) {
  const blocks = {}
  let current = null
  for (const raw of bodyLines) {
    const s = String(raw ?? '').replace(/\u3000/g, ' ').replace(/[ \t]+/g, ' ').trim()
    if (!s) continue
    const m = s.match(/^\((\d{1,2})\)\s*(.*)$/)
    if (m) {
      current = String(Number(m[1]))
      if (!blocks[current]) blocks[current] = []
      if (m[2].trim()) blocks[current].push(m[2].trim())
    } else if (current !== null) {
      blocks[current].push(s)
    }
  }
  return blocks
}

function stripBlockLabel(lines, labelRe) {
  const arr = (lines || []).slice()
  if (arr.length) {
    arr[0] = arr[0].replace(labelRe, '').trim()
    if (!arr[0]) arr.shift()
  }
  return arr
}

function extractCoverFields(coverRecord, footerPub, footerDate) {
  const blocks = parseCoverBlocks(coverRecord ? coverRecord.bodyLines : [])
  const fields = {}

  const pubBlockText = [blocks['10'] || [], blocks['43'] || []].map((a) => a.join(' ')).join(' ')
  const pubMatch = pubBlockText.match(/CN\s*\d{7,12}\s*[A-Z]\d?/i)
  if (pubMatch) {
    const pub = normalizePublicationNumber(pubMatch[0])
    if (pub) {
      fields.publicationNumber = pub
      fields.publicationNumberSource = 'pdf-cover'
    }
  }
  if (!fields.publicationNumber && footerPub) {
    const pub = normalizePublicationNumber(footerPub)
    if (pub) {
      fields.publicationNumber = pub
      fields.publicationNumberSource = 'pdf-footer'
    }
  }

  const appNum = normalizeApplicationNumber((blocks['21'] || []).join(' '))
  if (appNum) fields.applicationNumber = appNum
  const appDate = normalizeDate((blocks['22'] || []).join(' '))
  if (appDate) fields.applicationDate = appDate
  const priorityDate = normalizeDate((blocks['30'] || []).join(' '))
  if (priorityDate) fields.priorityDate = priorityDate

  let publicationDate = normalizeDate((blocks['43'] || []).join(' '))
  if (!publicationDate && footerDate) publicationDate = normalizeDate(footerDate)
  if (publicationDate) fields.publicationDate = publicationDate

  const applicantLines = stripBlockLabel(
    blocks['71'] || [],
    /^(?:申请[（(]专利权[）)]人|申请人|专利权人)\s*[:：]?\s*/,
  )
  const keptApplicantLines = []
  for (const line of applicantLines) {
    const cleaned = cleanPdfLine(line)
    if (/^(?:地址|邮编|邮政编码|代理|专利代理|专利代理机构|代理人|专利代理师|联系人)/.test(cleaned)) break
    keptApplicantLines.push(cleaned)
  }
  const applicant = joinSeamlessLines(keptApplicantLines.filter(Boolean))
  if (applicant) {
    fields.applicant = applicant
    fields.applicants = [applicant]
  }

  const inventorLines = stripBlockLabel(blocks['72'] || [], /^(?:发明人|设计人)\s*[:：]?\s*/)
  const inventors = inventorLines
    .join(' ')
    .split(/[\u3000\s；;，,、]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (inventors.length) {
    fields.inventors = inventors
    fields.inventor = inventors.join('；')
  }

  const titleLines = stripBlockLabel(
    blocks['54'] || [],
    /^(?:发明名称|实用新型名称|外观设计名称)\s*[:：]?\s*/,
  )
  const title = joinSeamlessLines(titleLines.map(cleanPdfLine).filter(Boolean))
  if (title) fields.title = title.slice(0, 200)

  const ipc = []
  const ipcText = (blocks['51'] || []).join(' ')
  const classRe = new RegExp(CLASS_RE.source, 'g')
  let cm
  while ((cm = classRe.exec(ipcText))) {
    const code = cleanCode(cm[0])
    if (code && !ipc.includes(code)) ipc.push(code)
  }
  if (ipc.length) fields.ipc = ipc

  const abstractLines = stripBlockLabel(blocks['57'] || [], /^(?:说明书)?摘要\s*[:：]?\s*/)
  const abstractMerged = mergePdfLines(abstractLines.map(cleanPdfLine).filter(Boolean))
  if (abstractMerged) {
    const abstract = abstractMerged.slice(0, 3000).trim()
    if (abstract) fields.abstract = abstract
  }

  return fields
}

function emptyPdfSections() {
  return { cover: '', claims: '', description: '', drawings: '' }
}

/**
 * Assemble page-wise extracted CNIPA PDF text into canonical text for
 * parseText. Pure function; no filesystem/network. Returns generic-fallback
 * (raw pages.join('\n')) when no CNIPA claims/description page is found.
 */
export function assemblePdfPages(pages) {
  const pageList = (Array.isArray(pages) ? pages : []).map((p) => String(p ?? ''))
  const rawText = pageList.join('\n')
  const pageTypes = []
  const records = []
  for (const rawPage of pageList) {
    const lines = normalizeNewlines(rawPage).split('\n')
    const info = stripCnipaFooter(lines, classifyPdfPage(lines))
    pageTypes.push(info.type)
    records.push({ rawPage, lines, ...info })
  }
  const hasClaimsOrDescription = records.some((r) => r.type === 'claims' || r.type === 'description')
  if (!hasClaimsOrDescription) {
    return {
      layout: 'generic-fallback',
      pageCount: pageList.length,
      pageTypes,
      sections: emptyPdfSections(),
      fields: {},
      text: rawText,
      warnings: [FALLBACK_WARNING],
    }
  }

  let footerPub
  let footerDate
  for (const r of records) {
    for (const rem of r.removed) {
      if (rem.kind === 'pub' && !footerPub) {
        const compact = compactFooterLine(rem.line)
        if (normalizePublicationNumber(compact)) footerPub = compact
      }
      if (rem.kind === 'date' && r.type === 'cover' && !footerDate) {
        footerDate = compactFooterLine(rem.line)
      }
    }
  }
  const coverRecord = records.find((r) => r.type === 'cover')
  const fields = extractCoverFields(coverRecord || null, footerPub, footerDate)

  const byType = { cover: [], claims: [], description: [], drawings: [] }
  for (const r of records) if (byType[r.type]) byType[r.type].push(r)

  const sections = emptyPdfSections()
  sections.cover = byType.cover
    .flatMap((r) => r.bodyLines)
    .map(cleanPdfLine)
    .filter(Boolean)
    .join('\n')
  sections.claims = mergePdfLines(
    byType.claims
      .flatMap((r) => r.bodyLines)
      .map(cleanClaimPdfLine)
      .filter(Boolean),
  )
  sections.description = byType.description
    .flatMap((r) => r.bodyLines)
    .map(cleanPdfLine)
    .filter(Boolean)
    .join('\n')
  sections.drawings = byType.drawings
    .flatMap((r) => r.bodyLines)
    .map(cleanPdfLine)
    .filter(Boolean)
    .join('\n')

  const header = []
  if (fields.publicationNumber) header.push(`公开号：${fields.publicationNumber}`)
  if (fields.applicationNumber) header.push(`申请号：${fields.applicationNumber}`)
  if (fields.applicationDate) header.push(`申请日：${fields.applicationDate}`)
  if (fields.priorityDate) header.push(`优先权日：${fields.priorityDate}`)
  if (fields.publicationDate) header.push(`公开日：${fields.publicationDate}`)
  if (fields.applicant) header.push(`申请人：${fields.applicant}`)
  if (fields.inventor) header.push(`发明人：${fields.inventor}`)
  if (fields.title) header.push(`发明名称：${fields.title}`)
  if (fields.ipc && fields.ipc.length) header.push(`IPC分类号：${fields.ipc.join('；')}`)

  const parts = []
  if (header.length) parts.push(header.join('\n'))
  if (fields.abstract) parts.push(`摘要\n${fields.abstract}`)
  parts.push(`权利要求书\n${sections.claims}`)
  parts.push(`说明书\n${sections.description}`)
  parts.push(`说明书附图\n${sections.drawings}`)

  return {
    layout: 'cnipa',
    pageCount: pageList.length,
    pageTypes,
    sections,
    fields,
    text: parts.join('\n'),
    warnings: [],
  }
}

function pdfSourceOf(pdfMeta) {
  const out = {
    layout: pdfMeta.layout,
    pageCount: pdfMeta.pageCount,
    pageTypes: pdfMeta.pageTypes,
    sections: pdfMeta.sections,
  }
  if (pdfMeta.fields) out.fields = pdfMeta.fields
  if (pdfMeta.rawChars !== undefined) out.rawChars = pdfMeta.rawChars
  if (pdfMeta.assembledChars !== undefined) out.assembledChars = pdfMeta.assembledChars
  return out
}

export function decidePrivacy({ parsed, requested = 'auto', configMode = 'auto', offline = false, allowOnline = false, today = todayIso() }) {
  const reasons = []
  if (offline) reasons.push('offline_flag')
  const strictForced = requested === 'strict' || configMode === 'strict' || offline
  const hasPub = Boolean(parsed?.publicationNumber)
  const pubDate = parsed?.publicationDate
  const draft = (parsed?.draftKeywords || []).length > 0
  const futurePub = Boolean(pubDate && pubDate > today)
  const filenameOnly = parsed?.publicationNumberSource === 'filename'
  // A publication number without a publication date cannot establish that the
  // document is published; treating it as standard leaks drafts that merely
  // cite a prior-art number or carry one in the filename. Require an explicit
  // standard + allowOnline override (or a real publication date) for standard.
  // An explicit publication_number-only request is the caller naming a
  // specific published document; a number merely parsed out of a draft body,
  // filename, label or XML is not proof of publication.
  const explicitPub = parsed?.publicationNumberSource === 'input'
  const pubDateMissing = hasPub && !pubDate && !explicitPub
  const explicitStandard = requested === 'standard'
  if (strictForced) {
    if (requested === 'strict') reasons.push('requested_strict')
    if (configMode === 'strict' && requested !== 'strict') reasons.push('config_privacy_strict')
    const mode = 'strict'
    return { mode, localOnly: true, reasons: reasons.length ? reasons : ['strict_forced'], publicationStatus: publicationStatusOf(parsed, today) }
  }
  if (!hasPub && !allowOnline) {
    reasons.push('no_publication_number')
    return { mode: 'strict', localOnly: true, reasons, publicationStatus: publicationStatusOf(parsed, today) }
  }
  if ((draft || futurePub || pubDateMissing || filenameOnly) && !(explicitStandard && allowOnline)) {
    if (draft) reasons.push('draft_or_unpublished_keyword')
    if (futurePub) reasons.push('publication_date_in_future')
    if (pubDateMissing) reasons.push('publication_date_missing')
    if (filenameOnly && !draft) reasons.push('filename_only_publication_number')
    if (!hasPub) reasons.push('no_publication_number')
    return { mode: 'strict', localOnly: true, reasons, publicationStatus: publicationStatusOf(parsed, today) }
  }
  if (!hasPub && allowOnline) reasons.push('user_authorized_online_without_publication_number')
  if (explicitStandard) reasons.push('requested_standard')
  if (!pubDate) reasons.push('publication_date_missing')
  if (!reasons.length) reasons.push('published_auto_standard')
  return { mode: 'standard', localOnly: false, reasons, publicationStatus: publicationStatusOf(parsed, today) }
}

export function publicationStatusOf(parsed, today = todayIso()) {
  if ((parsed?.draftKeywords || []).length > 0) return 'unpublished_likely'
  if (!parsed?.publicationNumber) return 'unpublished_likely'
  if (parsed.publicationDate && parsed.publicationDate > today) return 'unpublished_likely'
  if (!parsed.publicationDate) return 'published_number_only'
  return 'published'
}

export function computeCutoff({ priorityDate, applicationDate, explicit }) {
  const explicitDate = normalizeDate(explicit)
  if (explicitDate) return { date: explicitDate, source: 'user', missing: false }
  const p = normalizeDate(priorityDate)
  const a = normalizeDate(applicationDate)
  if (p && a) return { date: earliestDate(p, a), source: p <= a ? 'priority' : 'application', missing: false }
  if (p) return { date: p, source: 'priority', missing: false, warning: 'application_date_missing' }
  if (a) return { date: a, source: 'application', missing: false, warning: 'priority_date_missing' }
  return { date: undefined, source: 'missing', missing: true }
}

function draftKeywordsOf(text, filename) {
  const hay = `${filename || ''}\n${String(text || '').slice(0, 3000)}`
  const hits = []
  const re = /未公开|内部资料|内部文件|内部使用|申请稿|草稿|初稿|draft|confidential|仅供内部|秘密文件/gi
  let m
  while ((m = re.exec(hay))) {
    const v = m[0].toLowerCase()
    if (!hits.includes(v)) hits.push(v)
  }
  return hits
}

/** Parse plain text or XML content (already read from disk) into a case object. */
export function parseText(rawText, { format = 'txt', fileName = '', explicitCutoff, sourceMeta = {} } = {}) {
  const text = normalizeNewlines(stripBom(String(rawText ?? '')))
  const pdfMeta = sourceMeta && sourceMeta.pdf && typeof sourceMeta.pdf === 'object' ? sourceMeta.pdf : null
  const baseSourceMeta = { ...(sourceMeta || {}) }
  if (pdfMeta) delete baseSourceMeta.pdf
  let xmlFields = null
  let workingText = text
  if (format === 'xml') {
    const x = extractFromXml(text)
    xmlFields = x.fields
    workingText = x.text || text
  }
  const f = extractFields(workingText)
  // XML tags take precedence where present.
  if (xmlFields) {
    if (xmlFields.applicationNumberRaw) f.applicationNumber = normalizeApplicationNumber(xmlFields.applicationNumberRaw) || f.applicationNumber
    if (xmlFields.publicationNumberRaw) {
      f.publicationNumber = normalizePublicationNumber(xmlFields.publicationNumberRaw) || f.publicationNumber
      if (f.publicationNumber) f.publicationNumberSource = 'xml'
    }
    if (xmlFields.applicationDateRaw) f.applicationDate = normalizeDate(xmlFields.applicationDateRaw) || f.applicationDate
    if (xmlFields.priorityDateRaw) f.priorityDate = normalizeDate(xmlFields.priorityDateRaw) || f.priorityDate
    if (xmlFields.publicationDateRaw) f.publicationDate = normalizeDate(xmlFields.publicationDateRaw) || f.publicationDate
    if (xmlFields.applicantRaw) {
      const list = splitPeople(xmlFields.applicantRaw)
      if (list.length) {
        f.applicants = list
        f.applicant = list.join('；')
      }
    }
    if (xmlFields.inventorRaw) {
      const list = splitPeople(xmlFields.inventorRaw)
      if (list.length) {
        f.inventors = list
        f.inventor = list.join('；')
      }
    }
    if (xmlFields.titleRaw) f.title = cleanLineValue(xmlFields.titleRaw).slice(0, 200) || f.title
    if (xmlFields.ipcRaw) {
      CLASS_RE.lastIndex = 0
      const codes = [...new Set((xmlFields.ipcRaw.match(CLASS_RE) || []).map(cleanCode))]
      if (codes.length) f.ipc = codes
    }
    if (xmlFields.cpcRaw) {
      CLASS_RE.lastIndex = 0
      const codes = [...new Set((xmlFields.cpcRaw.match(CLASS_RE) || []).map(cleanCode))]
      if (codes.length) f.cpc = codes
    }
    if (xmlFields.abstractRaw) {
      const a = stripXmlTags(xmlFields.abstractRaw).trim()
      if (a) f.abstract = a.slice(0, 3000)
    }
    if (xmlFields.claimsRaw) {
      const c = stripXmlTags(xmlFields.claimsRaw).trim()
      if (c) {
        f.claimsText = c
        f.claims = splitClaims(c)
      }
    }
    if (xmlFields.descriptionRaw) {
      const d = stripXmlTags(xmlFields.descriptionRaw).trim()
      if (d) f.description = d.slice(0, 400000)
    }
  }
  // Filename hint for publication number (only when the document body has none).
  if (!f.publicationNumber && fileName) {
    const m = String(fileName).match(/([A-Z]{2}\d{4,}[A-Z]\d?)/)
    if (m) {
      f.publicationNumber = normalizePublicationNumber(m[1])
      if (f.publicationNumber) f.publicationNumberSource = 'filename'
    }
  }
  // CNIPA PDF assembly records whether the publication number came from a
  // cover block or the page footer. Never downgrade it to the generic 'label'
  // source used for the canonical header line.
  if (pdfMeta?.fields?.publicationNumber && f.publicationNumber === pdfMeta.fields.publicationNumber) {
    const ps = pdfMeta.fields.publicationNumberSource
    if (ps === 'pdf-cover' || ps === 'pdf-footer') f.publicationNumberSource = ps
  }
  const cutoff = computeCutoff({ priorityDate: f.priorityDate, applicationDate: f.applicationDate, explicit: explicitCutoff })
  const drafts = draftKeywordsOf(workingText, fileName)
  // A number recovered only from the filename (e.g. a colleague's naming habit
  // "CN115832199B-新申请.docx") is not proof that the document is published.
  const filenameHintUsed = f.publicationNumberSource === 'filename'
  if (filenameHintUsed) drafts.push('filename_only_publication_number')
  const missing = []
  const fields = ['publicationNumber', 'applicationNumber', 'applicationDate', 'priorityDate', 'publicationDate', 'applicant', 'inventor', 'title', 'abstract']
  for (const key of fields) if (!f[key] || (Array.isArray(f[key]) && f[key].length === 0)) missing.push(key)
  if (!f.ipc?.length) missing.push('ipc')
  if (!f.cpc?.length) missing.push('cpc')
  if (!f.claims?.length) missing.push('claims')
  if (!f.description) missing.push('description')
  if (cutoff.missing) missing.push('cutoff')
  const warnings = []
  if (cutoff.warning === 'application_date_missing') warnings.push('申请日缺失：cutoff 暂按优先权日；建议向用户确认申请日')
  if (cutoff.warning === 'priority_date_missing') warnings.push('优先权日缺失：cutoff 暂按申请日（可能晚于真实最早优先权日，建议向用户确认）')
  if (cutoff.missing) warnings.push('缺少申请日与优先权日：无法计算 cutoff，已拦截自动审查，请向用户询问或传 cutoff_date')
  if (!f.publicationNumber) warnings.push('未识别到公开号：默认 strict 本地模式（不出网）')
  if (filenameHintUsed) warnings.push('公开号仅来自文件名（正文未声明）：auto 隐私模式下按草稿处理；确认已公开后显式传 privacy=standard + allow_online=true')
  if (f.publicationNumber && !f.publicationDate) {
    warnings.push('公开日缺失：auto 隐私模式下按未公开处理为 strict；确认已公开后请显式传 privacy=standard + allow_online=true')
  }
  if (!f.claims?.length) warnings.push('未识别到权利要求：无法自动拆特征，请提供文本/Word/XML 或 features_json')
  if (!f.description) warnings.push('未识别到说明书正文（不影响权要特征对照）')
  const independentClaims = (f.claims || []).filter((c) => c.independent)
  const source = {
    ...baseSourceMeta,
    fileName: fileName || undefined,
    format,
    parser: format === 'xml' ? 'xml-tags' : 'text-rules',
    filenameHintUsed,
  }
  if (pdfMeta) source.pdf = pdfSourceOf(pdfMeta)
  return {
    parsedAt: nowIso(),
    source,
    publicationStatus: publicationStatusOf({ publicationNumber: f.publicationNumber, publicationDate: f.publicationDate, draftKeywords: drafts }),
    draftKeywords: drafts,
    publicationNumber: f.publicationNumber,
    publicationNumberSource: f.publicationNumberSource,
    applicationNumber: f.applicationNumber,
    applicationDate: f.applicationDate,
    priorityDate: f.priorityDate,
    publicationDate: f.publicationDate,
    applicants: f.applicants,
    applicant: f.applicant,
    inventors: f.inventors,
    inventor: f.inventor,
    title: f.title,
    ipc: f.ipc,
    cpc: f.cpc,
    abstract: f.abstract,
    claimsText: f.claimsText,
    claims: f.claims,
    independentClaims,
    dependentClaims: (f.claims || []).filter((c) => !c.independent),
    description: f.description,
    descriptionChars: f.description ? f.description.length : 0,
    cutoff,
    missing,
    warnings,
    rawChars: workingText.length,
    rawHash: shortHash(workingText, 12),
  }
}

function extractDocxText(buffer) {
  let xml
  try {
    xml = readZipEntry(buffer, 'word/document.xml')
  } catch (error) {
    throw new UserError(`DOCX 解析失败：${errorMessage(error)}`)
  }
  if (!xml) throw new UserError('DOCX 解析失败：缺少 word/document.xml（不是有效的 .docx 文件）')
  const s = xml.toString('utf8')
  const withBreaks = s
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
  const out = []
  const re = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|(\n)|(\t)/g
  let m
  while ((m = re.exec(withBreaks))) out.push(m[1] !== undefined ? decodeXmlEntities(m[1]) : m[2] !== undefined ? '\n' : '\t')
  return out.join('')
}

function findPythonCandidates(explicit) {
  const list = []
  if (explicit && isAllowedPythonPath(explicit)) list.push(explicit)
  for (const envName of ['DSH_PATENT_PYTHON', 'DSH_PYTHON', 'PATENT_REVIEW_PYTHON']) {
    const v = process.env[envName]
    if (v && v.trim() && isAllowedPythonPath(v.trim())) list.push(v.trim())
  }
  const home = os.homedir()
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  if (process.platform === 'win32') {
    list.push(path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'))
    list.push(path.join(local, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'))
    list.push('python.exe')
    list.push('python')
    list.push('py')
  } else {
    list.push(path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'))
    list.push('python3')
    list.push('python')
  }
  return [...new Set(list)]
}

function runProcess(cmd, args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let child
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: errorMessage(error), code: -1 })
      return
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {}
      resolve({ ok: false, stdout, stderr: stderr + '\nTIMEOUT', code: -1 })
    }, timeoutMs)
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, stdout, stderr: errorMessage(error), code: -1 })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, stdout, stderr, code })
    })
  })
}

const PDF_SCRIPT = [
  'import sys, json',
  'from pypdf import PdfReader',
  'r = PdfReader(sys.argv[1])',
  'pages = []',
  'for p in r.pages:',
  '    try:',
  '        pages.append(p.extract_text() or "")',
  '    except Exception:',
  '        pages.append("")',
  'print(json.dumps({"pages": pages, "pageCount": len(pages)}))',
].join('\n')

export async function extractPdfText(filePath, { pythonPath = '', timeoutMs = 60000 } = {}) {
  const candidates = findPythonCandidates(pythonPath)
  const errors = []
  for (const exe of candidates) {
    const r = await runProcess(exe, ['-c', PDF_SCRIPT, filePath], { timeoutMs })
    if (r.ok) {
      try {
        const parsed = JSON.parse(r.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '{}')
        const pages = Array.isArray(parsed.pages) ? parsed.pages.map((p) => String(p ?? '')) : []
        const text = pages.join('\n')
        if (!text.trim()) {
          throw new UserError('PDF 未提取到文本（可能是扫描件/图片型 PDF）。请提供文本/Word/XML，或粘贴 OCR 后的文本。')
        }
        return { text, pages, pageCount: parsed.pageCount ?? pages.length, parser: `python-pypdf (${path.basename(exe)})` }
      } catch (error) {
        if (error instanceof UserError) throw error
        errors.push(`${exe}: 输出解析失败 ${errorMessage(error)}`)
      }
    } else {
      const tail = (r.stderr || '').trim().split(/\r?\n/).slice(-1)[0] || 'unknown error'
      errors.push(`${exe}: ${tail}`)
      if (/No module named ['"]?pypdf/i.test(r.stderr || '') || /can't open file/i.test(r.stderr || '') || /ENOENT/i.test(r.stderr || '')) continue
    }
  }
  throw new UserError(
    `PDF 解析失败：未找到可用的 Python + pypdf 后端（尝试 ${candidates.length} 个候选）。可配置 pythonPath，或直接提供 .txt/.md/.docx/.xml 或粘贴文本。详情：${errors.slice(-2).join(' | ') || '无'}`,
  )
}

/** Read and parse a local file (.txt/.md/.xml/.docx/.pdf). */
export async function parseFile(filePath, { explicitCutoff, pythonPath = '' } = {}) {
  const abs = path.resolve(String(filePath || ''))
  let stat
  try {
    stat = fs.statSync(abs)
  } catch {
    throw new UserError(`文件不存在或不可读：${abs}`)
  }
  if (!stat.isFile()) throw new UserError(`不是文件：${abs}`)
  if (stat.size > 80 * 1024 * 1024) throw new UserError('文件超过 80MB 上限')
  const ext = path.extname(abs).toLowerCase()
  const base = path.basename(abs)
  let buf
  try {
    buf = fs.readFileSync(abs)
  } catch (error) {
    throw new UserError(`读取文件失败：${errorMessage(error)}`)
  }
  const hash = sha256Hex(buf)
  const meta = { kind: 'file', filePath: abs, fileName: base, bytes: stat.size, sha256: hash }
  let text
  let format
  let parser
  let pdfRaw
  let pdfWarnings = []
  if (ext === '.txt' || ext === '.md' || ext === '.markdown' || ext === '') {
    format = 'txt'
    text = buf.toString('utf8')
    parser = 'text-utf8'
  } else if (ext === '.xml') {
    format = 'xml'
    text = buf.toString('utf8')
    parser = 'xml-tags'
  } else if (ext === '.docx') {
    format = 'txt'
    text = extractDocxText(buf)
    parser = 'docx-zip-xml'
  } else if (ext === '.pdf') {
    const r = await extractPdfText(abs, { pythonPath })
    format = 'txt'
    parser = r.parser
    meta.pageCount = r.pageCount
    const pages = Array.isArray(r.pages) && r.pages.length ? r.pages : [r.text]
    const assembly = assemblePdfPages(pages)
    text = assembly.text
    const rawNorm = normalizeNewlines(stripBom(r.text))
    const assembledNorm = normalizeNewlines(stripBom(text))
    meta.pdf = {
      ...assembly,
      rawChars: rawNorm.length,
      assembledChars: assembledNorm.length,
    }
    pdfRaw = { rawChars: rawNorm.length, rawHash: shortHash(rawNorm, 12) }
    pdfWarnings = Array.isArray(assembly.warnings) ? assembly.warnings : []
  } else {
    throw new UserError(`不支持的文件类型：${ext || '(无扩展名)'}。支持 .txt/.md/.xml/.docx/.pdf`)
  }
  const caseObj = parseText(text, { format, fileName: base, explicitCutoff, sourceMeta: meta })
  caseObj.source.parser = parser
  caseObj.source.bytes = stat.size
  caseObj.source.sha256 = hash
  if (pdfRaw) {
    // Keep the audit hash tied to the raw extracted text, not the assembled form.
    caseObj.rawChars = pdfRaw.rawChars
    caseObj.rawHash = pdfRaw.rawHash
  }
  for (const warning of pdfWarnings) {
    if (!caseObj.warnings.includes(warning)) caseObj.warnings.push(warning)
  }
  return caseObj
}

/** Main entry: parse from file, text, or publication number. */
export async function parseCase({ file_path, text, publication_number, cutoff_date, pythonPath = '' } = {}) {
  const explicitCutoff = cutoff_date
  if (file_path) {
    if (!String(file_path).trim()) throw new UserError('file_path 为空')
    return parseFile(file_path, { explicitCutoff, pythonPath })
  }
  if (text !== undefined && text !== null && String(text).trim()) {
    const raw = String(text)
    return parseText(raw, {
      format: 'txt',
      fileName: '',
      explicitCutoff,
      sourceMeta: { kind: 'text', rawChars: raw.length, sha256: sha256Hex(raw) },
    })
  }
  if (publication_number) {
    const pub = normalizePublicationNumber(publication_number)
    if (!pub) throw new UserError(`公开号格式无法识别：${publication_number}（示例：CN115832199B、US2023123456A1）`)
    const caseObj = parseText(`公开号：${pub}\n`, {
      format: 'txt',
      fileName: '',
      explicitCutoff,
      sourceMeta: { kind: 'publication_number', sha256: sha256Hex(pub) },
    })
    caseObj.publicationNumber = pub
    caseObj.publicationNumberSource = 'input'
    caseObj.missing = caseObj.missing.filter((m) => m !== 'publicationNumber')
    caseObj.warnings = caseObj.warnings.filter((w) => !w.includes('未识别到公开号'))
    return caseObj
  }
  throw new UserError('需要提供 file_path、text 或 publication_number 之一')
}

export { extractFields, decodeXmlEntities, tagValue, stripXmlTags }
