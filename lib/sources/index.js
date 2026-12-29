import { createCache } from '../cache.js'
import { createGooglePatents } from './googlePatents.js'
import { createOpenAlex } from './openAlex.js'
import { createEpoOps } from './epoOps.js'
import { createUspto } from './uspto.js'
import { createWebSearch } from './webSearch.js'
import { createLocalCn } from './localCn.js'

export const ONLINE_SOURCES = ['webSearch', 'googlePatents', 'epoOps', 'uspto', 'openAlex']
export const CACHEABLE_SOURCES = ['googlePatents', 'openAlex', 'epoOps', 'uspto']

export function createSources({ ctx, config, dataDir, fetchImpl, endpoints, log = () => {}, getCredentials }) {
  const cache = createCache({ dataDir, defaultTtlMs: Number(config.cacheTtlMs ?? 24 * 3600 * 1000) })
  const deps = { config, cache, fetchImpl, endpoints, log, getCredentials }
  return {
    cache,
    googlePatents: createGooglePatents(deps),
    openAlex: createOpenAlex(deps),
    epoOps: createEpoOps(deps),
    uspto: createUspto(deps),
    webSearch: createWebSearch({ ctx, config, log }),
    localCn: createLocalCn(),
  }
}

export { createGooglePatents, createOpenAlex, createEpoOps, createUspto, createWebSearch, createLocalCn }
