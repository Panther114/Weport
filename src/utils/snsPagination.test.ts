import { describe, expect, it } from 'vitest'
import { readTimelinePage, type TimelineCursor } from './snsPagination'

const start = { end: 0, offset: 0 }
const data = Array.from({ length: 450 }, (_, i) => ({ id: String(i), createTime: 20 - Math.floor(i / 215) }))
const read = async (limit: number, { end, offset }: TimelineCursor) => ({
  success: true, timeline: data.filter(row => !end || row.createTime <= end).slice(offset, offset + limit),
})

describe('Moments time windows', () => {
  it('keeps every row in a boundary second across multiple pages', async () => {
    let cursor: TimelineCursor | null = start
    const ids: string[] = []
    while (cursor) {
      const result: { rows: typeof data; next: TimelineCursor | null } = await readTimelinePage(read, cursor, 20)
      ids.push(...result.rows.map(row => row.id))
      cursor = result.next
    }
    expect(ids).toEqual(data.map(row => row.id))
  })
  it('resumes sparse comment matches inside a raw chunk and preserves date bounds', async () => {
    const match = (row: typeof data[number]) => Number(row.id) % 11 === 0
    const first = await readTimelinePage(read, { end: 19, offset: 0 }, 5, match)
    const last = await readTimelinePage(read, first.next!, 50, match)
    expect(first.rows.concat(last.rows)).toEqual(data.filter(row => row.createTime <= 19 && match(row)))
    expect(last.next).toBeNull()
  })
  it('distinguishes failures and stale scans from successful empty results', async () => {
    await expect(readTimelinePage(async () => ({ success: false, error: 'offline' }), start, 20)).rejects.toThrow('offline')
    await expect(readTimelinePage(read, start, 20, undefined, () => false)).rejects.toThrow('筛选')
    expect(await readTimelinePage(read, { end: 1, offset: 0 }, 20)).toEqual({ rows: [], next: null })
  })
})
