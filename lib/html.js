/**
 * Tolerant HTML extraction for Google Patents detail pages and answer pages.
 * Google's HTML is not an API contract; this parser is intentionally lenient
 * and always records what it could not find (never fabricates text).
 */

import { normalizeDate } from './util.js'
import { cleanCode, isDependentClaim, normalizePublicationNumber, splitClaims } from './parse.js'

export function decodeEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

export function stripTags(html) {
  const s = String(html ?? '')
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:br|p|div|li|tr|td|th|h[1-6]|section|claim|claim-text|paragraph)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeEntities(s)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function stripTagsInline(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function findBlockByItemprop(html, prop) {
  const re = new RegExp(`<(section|div|table|ul|ol|dl)\\b[^>]*\\bitemprop=["']${prop}["'][^>]*>([\\s\\S]*?)<\\/\\1>`, 'i')
  const m = html.match(re)
  return m ? m[2] : undefined
}

function metaEntries(html) {
  const entries = []
  const tagRe = /<meta\b[^>]*>/gi
  let m
  while ((m = tagRe.exec(html))) {
    entries.push(parseAttrs(m[0]))
  }
  return entries
}

function parseAttrs(tag) {
  const attrs = {}
  const attrRe = /([a-zA-Z][\w:-]*)\s*=\s*(["'])([\s\S]*?)\2/g
  let am
  while ((am = attrRe.exec(String(tag || '')))) attrs[am[1].toLowerCase()] = decodeEntities(am[3])
  return attrs
}

/** Extract a date from an element with itemprop (content/datetime attr or inner text). */
function itemPropDate(html, prop) {
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const openRe = new RegExp(`<([a-zA-Z][\\w-]*)\\b[^>]*\\bitemprop=["']${escaped}["'][^>]*>`, 'i')
  const m = String(html || '').match(openRe)
  if (!m) return undefined
  const attrs = parseAttrs(m[0])
  const fromAttr = normalizeDate(attrs.content || attrs.datetime || attrs.value || '')
  if (fromAttr) return fromAttr
  const tag = m[1]
  const closeRe = new RegExp(`<\\/${tag}\\s*>`, 'i')
  const rest = html.slice(m.index + m[0].length)
  const close = rest.search(closeRe)
  if (close >= 0) return normalizeDate(stripTagsInline(rest.slice(0, close)))
  return undefined
}

function metaValue(entries, name, scheme) {
  const lower = String(name).toLowerCase()
  for (const e of entries) {
    if (String(e.name || e.property || '').toLowerCase() !== lower) continue
    if (scheme && String(e.scheme || '').toLowerCase() !== scheme) continue
    if (e.content) return e.content
  }
  return undefined
}

function metaValues(entries, name, scheme) {
  const lower = String(name).toLowerCase()
  const out = []
  for (const e of entries) {
    if (String(e.name || e.property || '').toLowerCase() !== lower) continue
    if (scheme && String(e.scheme || '').toLowerCase() !== scheme) continue
    if (e.content) out.push(e.content)
  }
  return out
}

function extractClaims(html) {
  let section = findBlockByItemprop(html, 'claims')
  if (!section) {
    const m = html.match(/<div\b[^>]*class=["'][^"']*\bclaims\b[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*<\/section>/i)
    if (m) section = m[1]
  }
  const claims = []
  if (section) {
    // Preferred: explicit claim blocks with num="00001" / id="CLM-00001".
    const markers = []
    const blockRe = /<(?:div|claim)\b[^>]*(?:\bnum=["']0*(\d+)["']|\bid=["']CLM-?0*(\d+)["'])[^>]*>/gi
    let m
    while ((m = blockRe.exec(section))) {
      markers.push({ num: Number(m[1] || m[2]), start: m.index, bodyStart: m.index + m[0].length })
    }
    if (markers.length) {
      for (let i = 0; i < markers.length; i++) {
        const end = i + 1 < markers.length ? markers[i + 1].start : section.length
        let text = stripTags(section.slice(markers[i].bodyStart, end))
        text = text.replace(new RegExp(`^\\s*${markers[i].num}\\s*[.、．]?\\s*`), '').replace(/\s+/g, ' ').trim()
        if (text.length >= 5) claims.push({ no: markers[i].num, text, independent: !isDependentClaim(text) })
      }
    }
    if (!claims.length) {
      const plain = stripTags(section)
      const parsed = splitClaims(plain)
      for (const c of parsed) claims.push({ no: c.no, text: c.text.replace(/\s+/g, ' ').trim(), independent: c.independent })
    }
  }
  return { sectionFound: Boolean(section), claims }
}

function extractDescription(html) {
  let section = findBlockByItemprop(html, 'description')
  if (!section) {
    const m = html.match(/<div\b[^>]*class=["'][^"']*\bdescription\b[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*<\/section>/i)
    if (m) section = m[1]
  }
  if (!section) return { sectionFound: false, paragraphs: [], text: '' }
  const paragraphs = []
  const pRe = /<(?:div|p)\b[^>]*class=["'][^"']*(?:description-paragraph|description-line)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|p)>/gi
  let m
  while ((m = pRe.exec(section))) {
    const text = stripTags(m[1]).replace(/\s+/g, ' ').trim()
    if (text.length >= 2) paragraphs.push(text)
  }
  if (!paragraphs.length) {
    const plain = stripTags(section)
    for (const block of plain.split(/\n{2,}/)) {
      const t = block.replace(/\s+/g, ' ').trim()
      if (t.length >= 2) paragraphs.push(t)
    }
  }
  const numbered = paragraphs.map((text, i) => {
    const nm = text.match(/^\s*\[?(\d{4})\]?/)
    return { paraNo: nm ? `[${nm[1]}]` : `P${i + 1}`, text }
  })
  return { sectionFound: true, paragraphs: numbered, text: paragraphs.join('\n') }
}

function extractPatentLinks(region) {
  const out = []
  const re = /href=["'](?:https?:\/\/(?:www\.)?patents\.google\.com)?\/patent\/([A-Z]{2}[A-Z0-9]+)\/[a-z]{2}(?:[^"']*)["']/gi
  let m
  while ((m = re.exec(region))) {
    const pub = normalizePublicationNumber(m[1])
    if (pub && !out.includes(pub)) out.push(pub)
  }
  return out
}

/**
 * Extract citations/family/similar links by heading regions (English + Chinese
 * headings) with itemprop fallbacks. Returns { citedBy, cited, family, similar }.
 */
export function extractLinkRegions(html, selfPub) {
  const result = { citedBy: [], cited: [], family: [], similar: [] }
  const add = (bucket, values) => {
    for (const v of values) {
      if (!v || v === selfPub) continue
      if (!result[bucket].includes(v)) result[bucket].push(v)
    }
  }
  const headingRe = /<h([2-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi
  const headings = []
  let hm
  while ((hm = headingRe.exec(html))) {
    headings.push({ pos: hm.index, end: hm.index + hm[0].length, title: stripTagsInline(hm[2]).toLowerCase() })
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]
    const regionEnd = i + 1 < headings.length ? headings[i + 1].pos : Math.min(html.length, h.end + 40000)
    const region = html.slice(h.end, regionEnd)
    const links = extractPatentLinks(region)
    if (!links.length) continue
    const t = h.title
    if (/cited\s*by|被引用|引用本文|citing/.test(t)) add('citedBy', links)
    else if (/^(?:patent\s+)?citations?\b|references\s+cited|patent\s+citations|引用文献|参考文献/.test(t)) add('cited', links)
    else if (/family|also\s+published|同族|also\s+published\s+as/.test(t)) add('family', links)
    else if (/similar|相似/.test(t)) add('similar', links)
  }
  // itemprop fallbacks
  for (const [prop, bucket] of [
    ['forwardReferences', 'citedBy'],
    ['backwardReferences', 'cited'],
    ['family', 'family'],
    ['similarDocuments', 'similar'],
  ]) {
    const block = findBlockByItemprop(html, prop)
    if (block) add(bucket, extractPatentLinks(block))
  }
  return result
}

function extractLegalEvents(html) {
  let section = findBlockByItemprop(html, 'legalEvents')
  if (!section) {
    const hi = html.search(/<h[2-4]\b[^>]*>\s*(?:Legal Events|法律事件|法律状态)[\s\S]*?<\/h[2-4]>/i)
    if (hi >= 0) {
      const start = html.indexOf('</h', hi)
      section = html.slice(start, start + 30000)
    }
  }
  const events = []
  if (section) {
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
    let m
    while ((m = rowRe.exec(section))) {
      const cells = []
      const cellRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi
      let cm
      while ((cm = cellRe.exec(m[1]))) {
        const t = stripTagsInline(cm[1])
        if (t) cells.push(t)
      }
      if (cells.length) events.push(cells.join(' | '))
      if (events.length >= 40) break
    }
  }
  return events
}

function extractNumberList(html, prop) {
  const out = []
  const re = new RegExp(`<[^>]+\\bitemprop=["']${prop}["'][^>]*>([\\s\\S]*?)<\\/[^>]+>`, 'gi')
  let m
  while ((m = re.exec(html))) {
    const t = stripTagsInline(m[1])
    if (t && t.length <= 60 && !out.includes(t)) out.push(t)
  }
  return out
}

/** Parse a Google Patents detail page into a structured detail object. */
export function parseGooglePatentHtml(html, { publicationNumber, url, fetchedAt = new Date().toISOString() } = {}) {
  const pubs = normalizePublicationNumber(publicationNumber)
  const metas = metaEntries(html)
  const titleRaw = metaValue(metas, 'DC.title') || metaValue(metas, 'citation_title') || stripTagsInline((html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '') || stripTagsInline((html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '')
  const title = titleRaw.replace(/\s*-\s*Google Patents\s*$/i, '').replace(/\s+/g, ' ').trim() || undefined
  const abstract = stripTags(findBlockByItemprop(html, 'abstract') || '') || metaValue(metas, 'description') || metaValue(metas, 'DC.description') || undefined
  const claims = extractClaims(html)
  const desc = extractDescription(html)
  const links = extractLinkRegions(html, pubs)
  const legalEvents = extractLegalEvents(html)
  const statusText = stripTagsInline(findBlockByItemprop(html, 'status') || '') || undefined
  const assignees = [
    ...metaValues(metas, 'DC.contributor', 'assignee'),
    ...metaValues(metas, 'DC.contributor', 'currentassignee'),
    ...metaValues(metas, 'citation_assignee'),
  ]
  const inventors = [...metaValues(metas, 'DC.contributor', 'inventor'), ...metaValues(metas, 'citation_inventor')]
  const ipc = extractNumberList(html, 'ipc').filter((c) => /^[A-H]\d{2}[A-Z]/.test(c)).map(cleanCode)
  const cpc = extractNumberList(html, 'cpc').filter((c) => /^[A-H]\d{2}[A-Z]/.test(c)).map(cleanCode)
  // Publication date: semantic sources first; DC.date is only a last fallback
  // (real Google pages may carry DC.date with scheme=dateSubmitted = filing date).
  const publicationDate =
    normalizeDate(metaValue(metas, 'citation_publication_date') || '') ||
    itemPropDate(html, 'publicationDate') ||
    normalizeDate(metaValue(metas, 'DC.date', 'publication') || metaValue(metas, 'DC.date', 'issued') || '') ||
    normalizeDate(metaValue(metas, 'DC.date') || '') ||
    undefined
  const priorityDate =
    normalizeDate(metaValue(metas, 'citation_priority_date') || '') ||
    itemPropDate(html, 'priorityDate') ||
    normalizeDate(metaValue(metas, 'DC.date', 'priority') || '') ||
    undefined
  const applicationDate =
    normalizeDate(metaValue(metas, 'citation_filing_date') || metaValue(metas, 'citation_application_date') || '') ||
    itemPropDate(html, 'filingDate') ||
    normalizeDate(metaValue(metas, 'DC.date', 'dateSubmitted') || '') ||
    undefined
  const fullText = [abstract || '', ...claims.claims.map((c) => c.text), desc.text].filter(Boolean).join('\n')
  const familyLinks = links.family
  const familyId = familyLinks.length ? `gpfamily:${[pubs, ...familyLinks].filter(Boolean).sort()[0]}` : undefined
  return {
    publicationNumber: pubs,
    title,
    abstract,
    applicant: assignees.length ? [...new Set(assignees)].join('；') : undefined,
    inventors: [...new Set(inventors)],
    publicationDate,
    priorityDate,
    applicationDate,
    ipc: [...new Set(ipc)],
    cpc: [...new Set(cpc)],
    claims: claims.claims,
    claimsFound: claims.claims.length > 0,
    description: desc.paragraphs,
    descriptionText: desc.text,
    descriptionFound: desc.sectionFound,
    family: familyLinks,
    familyId,
    citedBy: links.citedBy,
    cited: links.cited,
    similar: links.similar,
    legalEvents,
    status: statusText || 'unknown',
    fullText,
    url,
    fetchedAt,
    fetchStatus: fullText ? 'ok' : 'fetch_error',
    error: fullText ? undefined : '页面未解析到权要/说明书/摘要文本',
    source: 'googlePatents',
    parser: 'google-patents-html/2026.12.2',
  }
}

/** Extract a patent publication number from an arbitrary web result URL/title/snippet. */
export function extractPubFromText(value) {
  const s = String(value || '').toUpperCase()
  const m = s.match(/\b(CN|US|EP|WO|JP|KR|DE|GB|FR|TW|HK|AU|CA|RU|IN|BR|MX|ES|IT|SE|NL|CH|AT|BE|DK|FI|NO|PL|PT|CZ|HU|RO|IL|SG|MY|TH|VN|ID|PH|NZ|ZA)\s?(\d{4,}[A-Z]\d?)\b/)
  return m ? normalizePublicationNumber(m[0]) : undefined
}
