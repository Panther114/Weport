process.env.TZ = 'Asia/Shanghai'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEngine } from '../core/createEngine'
import type { EngineCore } from '../core/EngineCore'
import { buildFixtureAccount, type BuiltFixture } from '../testing/fixture/builder'
import { ALICE, BOB, defaultFixtureAccount, MOMENT_IDS, OWNER } from '../testing/fixture/defaultAccount'

const JSON_ROW = '02232153494c4b5f5633' + '07'.repeat(64)
const IMAGE_MD5 = '4f2a9c1d7e3b5086a1c2d3e4f5061728'
const VIDEO_MD5 = '9b8c7d6e5f40312233445566778899aa'
const EMOJI_MD5 = '7d6e5f4a3b2c19080716253443526170'
// Unsigned post ids as the UI sees them; SQLite stores them as signed 64-bit values.
const [POST_1, POST_2, POST_3] = MOMENT_IDS.map(String)
const MOMENT_TIMES = [1_765_188_000, 1_765_267_200, 1_765_391_400]

interface Fixture {
  root: string
  built: BuiltFixture
  engine: EngineCore
}

const build = async (): Promise<Fixture> => {
  const root = mkdtempSync(join(tmpdir(), 'weport-media-'))
  const built = buildFixtureAccount(root, defaultFixtureAccount())
  const engine = createEngine()
  expect(await engine.open(built.accountDir, built.key)).toBe(true)
  return { root, built, engine }
}

describe('media domain', () => {
  let fixture: Fixture

  const call = (method: string, ...args: unknown[]): Promise<any> => {
    const handler = fixture.engine.resolve(method)
    if (!handler) throw new Error(`missing ${method}`)
    return Promise.resolve(handler(...args))
  }
  const mediaDb = (): string => join(fixture.built.storageDir, 'message', 'media_0.db')
  const hardlinkDb = (): string => join(fixture.built.storageDir, 'hardlink', 'hardlink.db')
  const emoticonDb = (): string => join(fixture.built.storageDir, 'emoticon', 'emoticon.db')

  beforeAll(async () => { fixture = await build() })
  afterAll(async () => {
    await fixture.engine.close()
    rmSync(fixture.root, { recursive: true, force: true })
  })

  it('returns the voice blob for an exact server id', async () => {
    const result = await call('getVoiceData', BOB, 1765003720, [BOB, OWNER], 3, '7000000000011000033')
    expect(result).toEqual({ success: true, hex: JSON_ROW })
  })

  it('returns an empty success for an unknown voice', async () => {
    expect(await call('getVoiceData', ALICE, 1, [ALICE], 1, 0)).toEqual({ success: true })
    expect(await call('getVoiceData', 'wxid_unknown', 1, ['wxid_unknown'], 0, 0)).toEqual({ success: true })
  })

  it('keeps request order in the voice batch', async () => {
    const result = await call('getVoiceDataBatch', [
      { session_id: BOB, create_time: 1765003720, local_id: 3, svr_id: '7000000000011000033', candidates: [BOB] },
      { session_id: ALICE, create_time: 1, local_id: 1, svr_id: 0, candidates: [ALICE] },
    ])
    expect(result).toEqual({ success: true, rows: [{ index: 0, hex: JSON_ROW }, { index: 1 }] })
    expect(await call('getVoiceDataBatch', [])).toEqual({ success: true, rows: [] })
    expect(await call('getVoiceDataBatch', 'not-an-array')).toEqual({ success: false, error: '参数错误: requests 必须是数组' })
  })

  it('summarises the media schema', async () => {
    expect(await call('getMediaSchemaSummary', mediaDb())).toEqual({
      success: true,
      data: {
        voice_table: 'VoiceInfo',
        name2id_table: 'Name2Id',
        data_col: 'voice_data',
        chat_name_id_col: 'chat_name_id',
        time_col: 'create_time',
        local_id_col: 'local_id',
        svr_id_col: 'svr_id',
      },
    })
    expect(await call('getMediaSchemaSummary', '')).toEqual(await call('getMediaSchemaSummary', mediaDb()))
    const missing = await call('getMediaSchemaSummary', join(fixture.built.storageDir, 'message', 'media_9.db'))
    expect(missing).toEqual({ success: true, data: {} })
  })

  it('resolves image hardlinks only when a row and a file exist', async () => {
    expect(await call('resolveImageHardlink', IMAGE_MD5, fixture.built.accountDir)).toEqual({ success: true, data: {} })
    expect(await call('resolveImageHardlink', '00000000000000000000000000000000')).toEqual({ success: true, data: {} })
    expect(await call('resolveImageHardlink', '', fixture.built.accountDir)).toEqual({ success: false, error: 'md5 为空' })
    expect(await call('resolveImageHardlinkBatch', [
      { md5: IMAGE_MD5, accountDir: fixture.built.accountDir },
      { md5: '' },
    ])).toEqual({
      success: true,
      rows: [
        { index: 0, md5: IMAGE_MD5, success: true, data: {} },
        { index: 1, md5: '', success: false, error: 'md5 为空' },
      ],
    })
    expect(await call('resolveImageHardlinkBatch', null)).toEqual({ success: false, error: '参数错误: requests 必须是数组' })
  })

  it('resolves a video hardlink by md5', async () => {
    const resolved = await call('resolveVideoHardlinkMd5', VIDEO_MD5, hardlinkDb())
    expect(resolved).toEqual({
      success: true,
      data: { db_path: hardlinkDb(), file_name: `${VIDEO_MD5}.mp4`, resolved_md5: VIDEO_MD5 },
    })
    expect(await call('resolveVideoHardlinkMd5', IMAGE_MD5)).toEqual({ success: true, data: {} })
    const batch = await call('resolveVideoHardlinkMd5Batch', [
      { md5: VIDEO_MD5, dbPath: hardlinkDb() },
      { md5: IMAGE_MD5 },
    ])
    expect(batch.rows[0].data.resolved_md5).toBe(VIDEO_MD5)
    expect(batch.rows[1]).toEqual({ index: 1, md5: IMAGE_MD5, success: true, data: {} })
  })

  it('returns no emoticon values that are absent from the database', async () => {
    expect(await call('getEmoticonCdnUrl', emoticonDb(), EMOJI_MD5)).toEqual({ success: true })
    expect(await call('getEmoticonCaption', emoticonDb(), EMOJI_MD5)).toEqual({ success: true })
    expect(await call('getEmoticonCaptionStrict', EMOJI_MD5)).toEqual({ success: true })
    expect(await call('getEmoticonCdnUrl', '', EMOJI_MD5)).toEqual({ success: true })
  })

  it('orders the Moments timeline newest first', async () => {
    const all = await call('getSnsTimeline', 20, 0)
    expect(all.timeline.map((post: any) => post.id)).toEqual([POST_3, POST_2, POST_1])
    // The post time is derived from the id, as WeChat encodes it.
    expect(all.timeline.map((post: any) => post.createTime)).toEqual([...MOMENT_TIMES].reverse())
    const second = await call('getSnsTimeline', 1, 1, [], '', 0, 0)
    expect(second.timeline.map((post: any) => post.id)).toEqual([POST_2])
  })

  it('filters Moments by author and keyword', async () => {
    const alice = await call('getSnsTimeline', 20, 0, [ALICE])
    expect(alice.timeline.map((post: any) => post.username)).toEqual([ALICE])
    expect((await call('getSnsTimeline', 20, 0, ['wxid_unknown'])).timeline).toEqual([])
    const seeded = await call('getSnsTimeline', 20, 0, [], 'seed packets')
    expect(seeded.timeline).toHaveLength(1)
    expect((await call('getSnsTimeline', 20, 0, [], 'garden')).timeline).toEqual([])
  })

  it('applies inclusive Moments time bounds', async () => {
    const [first, second, third] = MOMENT_TIMES
    expect((await call('getSnsTimeline', 20, 0, [], '', second, second)).timeline.map((post: any) => post.id)).toEqual([POST_2])
    expect((await call('getSnsTimeline', 20, 0, [], '', first, third)).timeline).toHaveLength(3)
    expect((await call('getSnsTimeline', 20, 0, [], '', third + 1, 0)).timeline).toEqual([])
    expect((await call('getSnsTimeline', 20, 0, [], '', 0, first - 1)).timeline).toEqual([])
  })

  it('parses the Moment post shape from the SnsDataItem layout', async () => {
    const [finder, photos, text] = (await call('getSnsTimeline', 20, 0)).timeline
    expect(Object.keys(finder).sort()).toEqual([
      'comments', 'contentDesc', 'createTime', 'id', 'likes', 'media', 'nickname', 'rawXml', 'tid', 'type', 'username',
    ])
    expect(finder.id).toBe(POST_3)
    expect(finder.tid).toBe(String(BigInt.asIntN(64, MOMENT_IDS[2])))
    expect(finder.rawXml.startsWith(`\n\t<id>${POST_3}</id>`)).toBe(true)
    expect(finder.rawXml.endsWith('</streamvideo>\n')).toBe(true)
    // A Channels feed leaves <mediaList /> empty; its cover is nested under finderFeed.
    expect(finder.type).toBe(28)
    expect(finder.media).toHaveLength(1)
    expect(finder.media[0].url).toBe('https://example.invalid/sns/greenhouse-vent.jpg?idx=1&token=tok_14809176424618917892')
    expect(finder.likes).toEqual(['Carol Lin'])
    // Photos with a live photo: URLs decoded, the clip without CDN token or key.
    expect(photos.type).toBe(1)
    expect(photos.media[0]).toEqual({
      url: 'https://example.invalid/sns/seed-packets.jpg?idx=1&token=tok_14808134558356078595',
      thumb: 'https://example.invalid/sns/seed-packets.jpg-thumb?idx=1&token=tok_14808134558356078595',
      md5: '8e9f0a1b2c3d4e5f60718293a4b5c6d7',
      token: 'tok_14808134558356078595',
      key: 'key_14808134558356078595',
      encIdx: '1',
    })
    expect(photos.media[1].livePhoto).toEqual({
      url: 'https://example.invalid/sns/seed-tray-live.mp4?idx=1&clip=1',
      thumb: 'https://example.invalid/sns/seed-tray-live.mp4-thumb?idx=1&clip=1',
      md5: '908f7e6d5c4b3a291807f6e5d4c3b2a1',
      token: '',
      key: '',
      encIdx: '',
    })
    // Stored text is neither decoded nor trimmed; comments carry emojis and replies.
    expect(text.type).toBe(2)
    expect(text.media).toEqual([])
    expect(text.nickname).toBe('Fixture Owner ')
    expect(text.contentDesc).toBe('The first frost arrived early this year. Beds covered &amp; taps drained. ')
    expect(text.likes).toEqual(['Alice Chen'])
    expect(text.comments).toEqual([
      { id: '', nickname: 'Alice Chen', content: '', refCommentId: '0', refNickname: '', emojis: [{
        url: 'https://example.invalid/emoji/frost.gif?m=5a6b', md5: '5a6b7c8d9e0f11223344556677889900', width: 120, height: 96,
        encryptUrl: 'https://example.invalid/emoji/frost.enc?m=5a6b', aesKey: '00112233445566778899aabbccddeeff',
      }] },
      { id: '', nickname: 'Fixture Owner ', content: 'Thank you &amp; see you on Saturday.', refCommentId: '11', refNickname: 'Alice Chen', emojis: [] },
      { id: '', nickname: 'Bob Li\n', content: 'Same here, the pond froze overnight.  ', refCommentId: '0', refNickname: '', emojis: [] },
    ])
  })

  it('matches Moments keywords case-sensitively in the stored description', async () => {
    expect((await call('getSnsTimeline', 20, 0, [], 'frost')).timeline.map((post: any) => post.id)).toEqual([POST_1])
    expect((await call('getSnsTimeline', 20, 0, [], 'Frost')).timeline).toEqual([])
    expect((await call('getSnsTimeline', 20, 0, [], '&amp;')).timeline.map((post: any) => post.id)).toEqual([POST_1])
    expect((await call('getSnsTimeline', 20, 0, [], 'Saturday')).timeline).toEqual([])
  })

  it('lists Moments authors and export counts', async () => {
    expect(await call('getSnsUsernames')).toEqual({ success: true, usernames: [ALICE, BOB, OWNER] })
    expect(await call('getSnsExportStats', OWNER)).toEqual({
      success: true,
      data: { totalPosts: 3, totalFriends: 3, myPosts: 1 },
    })
    expect(await call('getSnsExportStats', 'wxid_fixture')).toEqual({
      success: true,
      data: { totalPosts: 3, totalFriends: 3, myPosts: 0 },
    })
    expect(await call('getSnsExportStats')).toEqual({
      success: true,
      data: { totalPosts: 3, totalFriends: 3, myPosts: null },
    })
  })

  it('counts the owner\'s Moments, their likers and the authors the owner liked', async () => {
    const year = await call('getSnsAnnualStats', 1735660800, 1767196799)
    expect(year).toEqual({
      success: true,
      data: {
        totalPosts: 1,
        typeCounts: { 2: 1 },
        topLikers: [{ username: ALICE, count: 1 }],
        topLiked: [{ username: ALICE, count: 1 }],
      },
    })
    // Inclusive bounds without an open end: (0, 0) selects nothing.
    expect((await call('getSnsAnnualStats', 0, 0)).data).toEqual({ totalPosts: 0, typeCounts: {}, topLikers: [], topLiked: [] })
    const others = await call('getSnsAnnualStats', MOMENT_TIMES[1], MOMENT_TIMES[2])
    expect(others.data).toEqual({ totalPosts: 0, typeCounts: {}, topLikers: [], topLiked: [{ username: ALICE, count: 1 }] })
  })
})

describe('Moments deletion', () => {
  let fixture: Fixture

  beforeAll(async () => { fixture = await build() })
  afterAll(async () => {
    await fixture.engine.close()
    rmSync(fixture.root, { recursive: true, force: true })
  })

  it('removes a post before the next timeline read', async () => {
    const invoke = (method: string, ...args: unknown[]): Promise<any> => {
      const handler = fixture.engine.resolve(method)
      if (!handler) throw new Error(`missing ${method}`)
      return Promise.resolve(handler(...args))
    }
    expect(await invoke('deleteSnsPost', POST_3)).toEqual({ success: true })
    const timeline = await invoke('getSnsTimeline', 20, 0)
    expect(timeline.timeline.map((post: any) => post.id)).toEqual([POST_2, POST_1])
  })
})
