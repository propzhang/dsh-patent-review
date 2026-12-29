import test from 'node:test'
import assert from 'node:assert/strict'

import { formatSearchText } from '../lib/format.js'
import { createTools } from '../lib/tools.js'
import { SKILL_CONTENT, PROMPT_SECTION_TEXT, buildRoutingText } from '../lib/skill.js'

function payloadOf(text) {
  const m = text.match(/---SEED_HITS_JSON---\n([\s\S]*?)\n---END_SEED_HITS_JSON---/)
  assert.ok(m, 'seed JSON fence present')
  return JSON.parse(m[1])
}

test('desktop-work P1: seed JSON status reflects failed/partial sources, not always ok', () => {
  const base = { query: 'test', durationMs: 1, outboundRequests: 1, candidates: [], seeds: [{ publicationNumber: 'CN1A' }] }
  const partial = payloadOf(formatSearchText({
    ...base,
    sourceStatus: {
      googlePatents: { source: 'googlePatents', status: 'error', note: 'HTTP 503' },
      openAlex: { source: 'openAlex', status: 'ok', note: '' },
    },
  }))
  assert.equal(partial.status, 'partial')
  assert.match(partial.note, /googlePatents:error\(HTTP 503\)/)
  assert.equal(partial.seed_hits.length, 1)

  const failed = payloadOf(formatSearchText({
    ...base,
    outboundRequests: 0,
    seeds: [],
    sourceStatus: { googlePatents: { source: 'googlePatents', status: 'timeout', note: 'timeout' } },
  }))
  assert.equal(failed.status, 'timeout')

  const ok = payloadOf(formatSearchText({
    ...base,
    sourceStatus: { googlePatents: { source: 'googlePatents', status: 'ok', note: '' } },
  }))
  assert.equal(ok.status, 'ok')
  assert.equal(ok.note, '')
})

test('desktop-work P1: strict/未公开场景在 skill 与提示词中明确禁止派子智能体；schema 接受数组/对象/字符串', () => {
  assert.match(SKILL_CONTENT, /strict\/未公开\/offline 场景禁止派子智能体/)
  assert.match(SKILL_CONTENT, /status":"strict_blocked"/)
  assert.match(PROMPT_SECTION_TEXT, /strict\/未公开\/离线场景禁止派子智能体/)
  assert.match(PROMPT_SECTION_TEXT, /2–4 个子智能体/)
  assert.ok(PROMPT_SECTION_TEXT.length <= 420, `prompt length ${PROMPT_SECTION_TEXT.length}`)
  const routing = buildRoutingText({ sources: { googlePatents: true, webSearch: true }, multiAgent: { enabled: true, maxAgents: 4, mode: 'bySource' }, searchDepth: 'standard', privacyMode: 'strict' })
  assert.match(routing, /隐私=strict/)
  assert.match(routing, /strict\/未公开\/offline 不派子智能体/)

  const tools = createTools({ service: {} })
  for (const name of ['patent_review', 'patent_parse']) {
    const props = tools.find((t) => t.name === name).parameters.properties
    assert.deepEqual(props.features_json.oneOf.map((x) => x.type), ['string', 'array', 'object'])
    if (name === 'patent_review') assert.deepEqual(props.seed_hits.oneOf.map((x) => x.type), ['string', 'array', 'object'])
  }
})
