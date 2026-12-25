/** Local time as the interface writes it: `15:22:08`, independent of the system's regional format. */
export function formatTimeOfDay(ms: number, seconds = true): string {
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' as const } : {}), hourCycle: 'h23',
  })
}

/** Local date and time: `2026/3/14 15:22:08`. */
export function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hourCycle: 'h23' })
}
