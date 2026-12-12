/** WCDB orders newest first and includes both time bounds. Only skip rows
 * already consumed at the boundary second. Newer arrivals cannot shift it. */
export interface TimelineCursor {
  end: number
  offset: number
}

type Row = { id: string; createTime: number }
type Result<T> = { success: boolean; timeline?: T[]; error?: string }

export async function readTimelinePage<T extends Row>(
  read: (limit: number, cursor: TimelineCursor) => Promise<Result<T>>,
  cursor: TimelineCursor,
  limit: number,
  matches?: (row: T) => boolean,
  current: () => boolean = () => true,
): Promise<{ rows: T[]; next: TimelineCursor | null }> {
  const rows: T[] = []
  let previousFirst: string | undefined
  while (current()) {
    const size = matches ? 200 : Math.min(200, limit - rows.length)
    const result = await read(size, cursor)
    if (!result.success || !Array.isArray(result.timeline)) {
      throw Error(result.error || '无法读取朋友圈，请检查连接后重试')
    }
    const page = result.timeline
    if (page.length && previousFirst === page[0].id) throw Error('朋友圈分页未推进，请刷新后重试')
    previousFirst = page[0]?.id
    for (const row of page) {
      cursor = { end: row.createTime, offset: row.createTime === cursor.end ? cursor.offset + 1 : 1 }
      if (!matches || matches(row)) rows.push(row)
      // Resume at the last consumed row even if a comment scan read ahead.
      if (rows.length === limit) return { rows, next: cursor }
    }
    if (page.length < size) return { rows, next: null }
  }
  throw Error('筛选条件已更改')
}
