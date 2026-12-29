/**
 * localCn placeholder. A full local CN full-text index (ipdps / SQLite FTS) is
 * not bundled in the v0.1.0 MVP; enabling it returns `not_available` and never
 * touches the network.
 */

export function createLocalCn() {
  async function search() {
    return {
      items: [],
      total: 0,
      notAvailable: true,
      note: '本地 CN 全量库未接入（占位）：待导入 CNIPA ipdps 数据/本地 SQLite FTS 后启用；本次未发起任何外网请求。',
      url: 'local://localCn',
      fetchedAt: new Date().toISOString(),
    }
  }
  return { id: 'localCn', search, base: 'local://localCn' }
}
