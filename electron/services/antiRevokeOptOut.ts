/**
 * 用户手动关闭过防撤回的会话。自动开启必须跳过它们，否则手动关闭在下次启动时就会失效。
 * 按账号保存；用户重新手动开启后移除。
 */
export interface AntiRevokeOptOutStore {
  getMyWxidCleaned(): string
  get(key: 'antiRevokeOptOuts'): Record<string, string[]>
  set(key: 'antiRevokeOptOuts', value: Record<string, string[]>): void
}

const readAll = (store: AntiRevokeOptOutStore): Record<string, string[]> => {
  const value = store.get('antiRevokeOptOuts')
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function readAntiRevokeOptOuts(store: AntiRevokeOptOutStore): Set<string> {
  const ids = readAll(store)[store.getMyWxidCleaned()]
  return new Set(Array.isArray(ids) ? ids : [])
}

/** Record only the rows the native layer confirmed, under the account the request was made for. */
export function recordAntiRevokeChoice(
  store: AntiRevokeOptOutStore,
  account: string,
  rows: Array<{ sessionId: string; success: boolean }> | undefined,
  optedOut: boolean
): void {
  const changed = (rows || []).filter((row) => row.success && row.sessionId).map((row) => row.sessionId)
  if (!account || changed.length === 0) return
  const all = readAll(store)
  const current = new Set(Array.isArray(all[account]) ? all[account] : [])
  const before = current.size
  for (const id of changed) {
    if (optedOut) current.add(id)
    else current.delete(id)
  }
  if (current.size !== before) store.set('antiRevokeOptOuts', { ...all, [account]: [...current] })
}
