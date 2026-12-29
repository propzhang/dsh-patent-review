/**
 * @local/dsh-patent-review — Host plugin entry (DSH 0.4).
 *
 * Wires: config store → review service → 8 agent tools + /patent command +
 * embedded patent-review skill + short system-prompt routing section +
 * same-origin settings bridge (/api/patent-review).
 */

import { createService } from './service.js'
import { createTools, TOOL_NAMES } from './tools.js'
import { createPatentCommand } from './commands.js'
import { createConnectionBridge } from './bridge.js'
import { resolveDataDir } from './config.js'
import { SKILL_NAME, SKILL_DESCRIPTION, SKILL_CONTENT, PROMPT_SECTION_NAME, buildRoutingText } from './skill.js'
import { PLUGIN_VERSION, errorMessage } from './util.js'

export const name = 'patent-review'
/** `tools` is the only hard dependency; commands/skills/systemPrompt/connection/web are optional. */
export const inject = ['tools']

export function apply(ctx, rawConfig = {}) {
  const dataDir = resolveDataDir(rawConfig)
  const log = (level, message) => {
    try {
      const logger = ctx?.logger
      if (logger && typeof logger[level] === 'function') logger[level](`[patent-review] ${message}`)
      else if (level === 'error' || level === 'warn') console.error(`[patent-review] ${message}`)
      else console.log(`[patent-review] ${message}`)
    } catch {}
  }
  const effect = (fn, label) => {
    try {
      if (typeof ctx?.effect === 'function') return ctx.effect(fn, label)
      return fn()
    } catch (error) {
      log('warn', `${label || 'effect'} failed: ${errorMessage(error)}`)
      return () => {}
    }
  }
  const get = (key) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]
    } catch {
      return undefined
    }
  }

  const service = createService({ ctx, dataDir, rawConfig, log })
  // Close cached proxy agents when the plugin is unloaded/reloaded.
  effect(
    () => () => {
      try {
        const pending = service.dispose?.()
        if (pending && typeof pending.catch === 'function') pending.catch(() => {})
      } catch {}
    },
    'patent-review: dispose',
  )

  // 1) Tools
  try {
    for (const tool of createTools({ service, version: PLUGIN_VERSION })) {
      effect(() => ctx.tools.register(tool), `patent-review: tool ${tool.name}`)
    }
  } catch (error) {
    log('error', `tool registration failed: ${errorMessage(error)}`)
    throw error
  }

  // 2) Slash command (/patent ...)
  const commands = get('commands')
  if (commands && typeof commands.register === 'function') {
    try {
      effect(() => commands.register(createPatentCommand({ service, attachments: get('attachments'), log })), 'patent-review: command')
    } catch (error) {
      log('warn', `command registration failed: ${errorMessage(error)}`)
    }
  } else {
    log('info', 'commands service not available; /patent command skipped')
  }

  // 3) Embedded skill
  const skills = get('skills')
  if (skills && typeof skills.register === 'function') {
    try {
      effect(
        () =>
          skills.register({
            name: SKILL_NAME,
            description: SKILL_DESCRIPTION,
            whenToUse: '用户发来专利文件/粘贴权利要求并表达审查、找对比文件、查新、新颖性/创造性、核验引用等意图时。',
            content: SKILL_CONTENT,
            source: 'runtime',
            invocation: { modelInvocable: true, userInvocable: true },
          }),
        'patent-review: skill',
      )
    } catch (error) {
      log('warn', `skill registration failed: ${errorMessage(error)}`)
    }
  } else {
    log('info', 'skills service not available; embedded skill skipped')
  }

  // 4) Short routing section in the system prompt
  const systemPrompt = get('systemPrompt')
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    try {
      effect(
        () =>
          systemPrompt.section({
            name: PROMPT_SECTION_NAME,
            order: 275,
            text: () => {
              try {
                return buildRoutingText(service.getConfig())
              } catch {
                return ''
              }
            },
          }),
        'patent-review: prompt section',
      )
    } catch (error) {
      log('warn', `system prompt section registration failed: ${errorMessage(error)}`)
    }
  } else {
    log('info', 'systemPrompt service not available; routing section skipped')
  }

  // 5) Same-origin settings bridge
  const connection = get('connection')
  const bridge = createConnectionBridge({ service, version: PLUGIN_VERSION, log })
  if (connection && connection.fetch && typeof connection.fetch.register === 'function') {
    effect(() => {
      try {
        const dispose = bridge.register(connection)
        log('info', `settings bridge registered (${bridge.paths.join(', ')})`)
        return () => {
          try {
            dispose()
          } catch {}
        }
      } catch (error) {
        log('warn', `settings bridge unavailable: ${errorMessage(error)}`)
        return () => {}
      }
    }, 'patent-review: settings bridge')
  } else {
    log('info', 'Host Connection service not available; settings bridge skipped')
  }

  log('info', `ready (v${PLUGIN_VERSION}, dataDir=${dataDir}, tools=${TOOL_NAMES.length})`)
  return { service, bridge }
}
