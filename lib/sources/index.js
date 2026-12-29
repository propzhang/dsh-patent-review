import { createCache } from '../cache.js'
import { createGooglePatents } from './googlePatents.js'
import { createOpenAlex } from './openAlex.js'
import { createEpoOps } from './epoOps.js'
import { createUspto } from './uspto.js'
import { createWebSearch } from './webSearch.js'
import { createLocalCn } from './localCn.js'
import { PrivacyViolationError } from '../util.js'

export const ONLINE_SOURCES = ['webSearch', 'googlePatents', 'epoOps', 'uspto', 'openAlex']
export const CACHEABLE_SOURCES = ['googlePatents', 'openAlex', 'epoOps', 'uspto']

// Defence in depth for privacyMode=strict: every online adapter call must pass
// offline:true while the config is strict. If a future code path forgets, the
// gate throws PRIVACY_VIOLATION before any request can be made.
function privacyGate(name, impl, methods, config) {
  const guarded = { ...impl }
  for (const method of methods) {
    if (typeof impl[method] !== 'function') continue
    guarded[method] = (...args) => {
      const opts = args[args.length - 1]
      if (config?.privacyMode === 'strict' && !(opts && typeof opts === 'object' && opts.offline === true)) {
        throw new PrivacyViolationError(name, 'strict')
      }
      return impl[method](...args)
    }
  }
  return guarded
}

export function createSources({ ctx, config, dataDir, fetchImpl, endpoints, log = () => {}, getCredentials }) {
  const cache = createCache({ dataDir, defaultTtlMs: Number(config.cacheTtlMs ?? 24 * 3600 * 1000) })
  const deps = { config, cache, fetchImpl, endpoints, log, getCredentials }
  return {
    cache,
    googlePatents: privacyGate('googlePatents', createGooglePatents(deps), ['search', 'get', 'expand'], config),
    openAlex: privacyGate('openAlex', createOpenAlex(deps), ['search'], config),
    epoOps: privacyGate('epoOps', createEpoOps(deps), ['search'], config),
    uspto: privacyGate('uspto', createUspto(deps), ['search'], config),
    webSearch: privacyGate('webSearch', createWebSearch({ ctx, config, log }), ['search'], config),
    localCn: createLocalCn(),
  }
}

export { createGooglePatents, createOpenAlex, createEpoOps, createUspto, createWebSearch, createLocalCn }
