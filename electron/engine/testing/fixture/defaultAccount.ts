import { FIXTURE_KEY, type FixtureAccount, type FixtureMessage } from './builder'

/**
 * The default synthetic account. All names, identifiers and texts are invented.
 *
 * Layout:
 * - a private chat with Alice spread over message shards 0, 1 and 2;
 * - a private chat with Bob;
 * - a group chat with the owner, Alice, Bob and a non-friend member (Carol);
 * - an official account.
 *
 * Every message kind the application renders has at least one example somewhere
 * in the account. Shard 0 holds 2023 and 2024 history, shard 1 the start of the
 * 2025 conversation and shard 2 its continuation.
 */

// Real wxids have no underscore after the prefix; the legacy engine relies on that
// when it derives the owner from the account folder name (`wxid_[^_]+`).
export const OWNER = 'wxid_fixtureowner'
export const ALICE = 'wxid_fixture_alice'
export const BOB = 'wxid_fixture_bob'
export const CAROL = 'wxid_fixture_carol'
export const GROUP = '20000000001@chatroom'
export const OFFICIAL = 'gh_fixture_news'

const BASE = 1_765_000_000 // 2025-12-06, fixed so outputs are reproducible
const SPRING_2023 = 1_684_056_600 // 2023-05-14 09:30 UTC
const AUTUMN_2024 = 1_726_932_000 // 2024-09-21 15:20 UTC

let serverSeed = 7_000_000_000_000_000_000n
const msg = (partial: Omit<FixtureMessage, 'serverId'> & { serverId?: bigint }): FixtureMessage => ({
  serverId: partial.serverId ?? (serverSeed += 1_000_003n),
  ...partial,
})

const text = (localId: number, minute: number, sender: string, content: string, compress = false) =>
  msg({ localId, type: 1, createTime: BASE + minute * 60, sender, content, compress })

const textAt = (localId: number, createTime: number, sender: string, content: string) =>
  msg({ localId, type: 1, createTime, sender, content })

const xmlAt = (localId: number, createTime: number, sender: string, type: number, content: string, compress = true) =>
  msg({ localId, type, createTime, sender, content, compress })

const xmlMessage = (localId: number, minute: number, sender: string, type: number, content: string, compress = true) =>
  xmlAt(localId, BASE + minute * 60, sender, type, content, compress)

const system = (localId: number, minute: number, content: string) =>
  msg({ localId, type: 10000, createTime: BASE + minute * 60, sender: OWNER, content, compress: false, status: 4 })

const appMessage = (localId: number, minute: number, sender: string, subType: number, body: string) =>
  msg({
    localId,
    type: 49,
    subType,
    createTime: BASE + minute * 60,
    sender,
    content: `<?xml version="1.0"?>\n<msg>\n\t<appmsg appid="" sdkver="0">\n${body}\n\t</appmsg>\n\t<fromusername>${sender}</fromusername>\n</msg>`,
  })

// Invented media identifiers. The image and video md5 values also appear in
// hardlink.db, as WeChat records them for received media.
const IMAGE_MD5 = '4f2a9c1d7e3b5086a1c2d3e4f5061728'
const IMAGE_THUMB_MD5 = '5a3b0d2e8f4c6197b2d3e4f506172839'
const VIDEO_MD5 = '9b8c7d6e5f40312233445566778899aa'
const VIDEO_THUMB_MD5 = '0c1d2e3f4a5b69788796a5b4c3d2e1f0'
const EMOJI_MD5 = '7d6e5f4a3b2c19080716253443526170'
const MUSIC_COVER_MD5 = '1a2b3c4d5e6f708192a3b4c5d6e7f809'

interface SnsMediaSpec {
  id: string
  md5: string
  width: number
  height: number
  path: string
  /** Clip of a live photo, stored as LivePhoto>liveMedia. */
  livePath?: string
}

/**
 * One <media> entry in WeChat 4.x layout. URLs carry an escaped query string,
 * as real records do, and the CDN attributes sit on <url>/<thumb>.
 */
const snsMedia = (media: SnsMediaSpec): string => {
  const cdn = (path: string, kind: string, md5: string) =>
    `<${kind} type="1" md5="${md5}" token="tok_${media.id}" key="key_${media.id}" enc_idx="1">` +
    `https://example.invalid/sns/${path}?idx=1&amp;token=tok_${media.id}</${kind}>`
  // Live photo: <LivePhoto><liveMedia>…</liveMedia></LivePhoto>, the clip's <url> with type and md5 only.
  const live = media.livePath
    ? '\n\t\t\t\t<LivePhoto><liveMedia><id>' + media.id + '1</id><type>2</type><title></title><description></description>' +
      '<private>0</private><userData></userData><subType>0</subType>' +
      `<videoSize width="${media.width}" height="${media.height}" />` +
      `<url type="1" md5="${media.md5.split('').reverse().join('')}">https://example.invalid/sns/${media.livePath}?idx=1&amp;clip=1</url>` +
      `<thumb type="1">https://example.invalid/sns/${media.livePath}-thumb?idx=1&amp;clip=1</thumb>` +
      `<size width="${media.width}" height="${media.height}" totalSize="1048576" /><videoDuration>2.5</videoDuration>` +
      `<liveStillImageTimeMs>1200</liveStillImageTimeMs><enc key="live_${media.id}" /></liveMedia></LivePhoto>`
    : ''
  return `\n\t\t\t<media>\n\t\t\t\t<id>${media.id}</id>\n\t\t\t\t<type>2</type>\n\t\t\t\t<sub_type>0</sub_type>\n` +
    `\t\t\t\t${cdn(`${media.path}-thumb`, 'thumb', '')}\n\t\t\t\t${cdn(media.path, 'url', media.md5)}\n` +
    `\t\t\t\t<size width="${media.width}" height="${media.height}" totalSize="${media.width * media.height}"></size>` +
    `${live}\n\t\t\t\t<title></title>\n\t\t\t\t<description></description>\n\t\t\t\t<private>0</private>\n` +
    '\t\t\t\t<userData></userData>\n\t\t\t</media>'
}

interface SnsEmojiSpec { md5: string; width: number; height: number; externUrl: string; encryptUrl: string; aesKey: string }

interface SnsCommentSpec {
  id: number
  username: string
  nickname: string
  content: string
  createTime: number
  /** Comment id this one replies to, with the replied-to user. */
  replyTo?: { id: number; username: string }
  emoji?: SnsEmojiSpec
}

/** One <user_comment> of a like, comment or mention list. */
const snsUserComment = (entry: SnsCommentSpec, kind: 'like' | 'comment'): string => {
  const emoji = entry.emoji
    ? `<emojiinfo><desc></desc><expired_time>0</expired_time><height>${entry.emoji.height}</height>` +
      `<md5>${entry.emoji.md5}</md5><ret>0</ret><size>2048</size>` +
      `<sns_emoji_data><emoji><url>${entry.emoji.externUrl}&amp;fallback=1</url><extern_url>${entry.emoji.externUrl}</extern_url>` +
      `<encrypt_url>${entry.emoji.encryptUrl}</encrypt_url><aes_key>${entry.emoji.aesKey}</aes_key></emoji></sns_emoji_data>` +
      `<width>${entry.emoji.width}</width></emojiinfo>`
    : ''
  return '<user_comment>' +
    `<username>${entry.username}</username><nickname>${entry.nickname}</nickname><source>0</source>` +
    `<type>${kind === 'like' ? 1 : 2}</type><comment_id>${kind === 'like' ? 0 : entry.id}</comment_id>` +
    `<comment_64id>${kind === 'like' ? 0 : entry.id + 9_000_000}</comment_64id>` +
    (kind === 'comment' ? `<content>${entry.content}</content>` : '') +
    `<create_time>${entry.createTime}</create_time><is_rich_text>0</is_rich_text><comment_flag>0</comment_flag>` +
    `<ref_comment_id>${entry.replyTo?.id ?? 0}</ref_comment_id><ref_comment_64id>${entry.replyTo ? entry.replyTo.id + 9_000_000 : 0}</ref_comment_64id>` +
    (entry.replyTo ? `<ref_username>${entry.replyTo.username}</ref_username>` : '') +
    `<comment_content_type>${entry.emoji ? 1 : 0}</comment_content_type><comment_emojiinfo_count>${entry.emoji ? 1 : 0}</comment_emojiinfo_count>` +
    `<comment_imageinfo_count>0</comment_imageinfo_count><emojilist>${emoji}</emojilist><imagelist></imagelist>` +
    '<b_deleted>0</b_deleted><is_local_added>0</is_local_added></user_comment>'
}

interface SnsPostSpec {
  id: bigint
  username: string
  nickname: string
  createTime: number
  /** Stored (escaped) description text. */
  contentDesc: string
  /** ContentObject type: 1 photos, 2 text, 28 Channels (finder) feed. */
  type: number
  media?: SnsMediaSpec[]
  /** Channels feed: <mediaList/> stays empty and the cover sits under <finderFeed>. */
  finderCover?: SnsMediaSpec
  likes?: SnsCommentSpec[]
  comments?: SnsCommentSpec[]
}

/**
 * A Moments record as WeChat 4.x stores it in SnsTimeLine.content: the post in
 * <TimelineObject>, the owner-side state (nickname, likes, comments) in
 * <LocalExtraInfo>, both inside <SnsDataItem> (layout census of a real profile,
 * 1,320 records).
 */
const snsDataItem = (post: SnsPostSpec): string => {
  const mediaList = post.finderCover
    ? '<mediaList />'
    : `<mediaList>${(post.media ?? []).map(snsMedia).join('')}</mediaList>`
  const finder = post.finderCover
    ? `\n\t\t<finderFeed><objectId>finder_${post.id}</objectId><nickname>Fixture Channel</nickname>` +
      `<mediaCount>1</mediaCount><mediaList>${snsMedia(post.finderCover)}</mediaList></finderFeed>`
    : ''
  const timeline = `<TimelineObject>\n\t<id>${post.id}</id>\n\t<username>${post.username}</username>\n` +
    `\t<createTime>${post.createTime}</createTime>\n\t<contentDescShowType>0</contentDescShowType>\n` +
    `\t<contentDescScene>3</contentDescScene>\n\t<private>0</private>\n\t<sightFolded>0</sightFolded>\n` +
    `\t<showFlag>0</showFlag>\n\t<contentDesc>${post.contentDesc}</contentDesc>\n` +
    `\t<ContentObject>\n\t\t<contentSubStyle>0</contentSubStyle>\n\t\t<title></title>\n\t\t<description></description>\n` +
    `\t\t<type>${post.type}</type>\n\t\t<contentUrl></contentUrl>\n\t\t${mediaList}${finder}\n\t</ContentObject>\n` +
    '\t<location poiClassifyId="" poiName="" poiAddress="" poiClassifyType="0" city=""></location>\n' +
    '\t<appInfo><id></id><version></version><appName></appName><isForceUpdate>0</isForceUpdate><clickable>0</clickable></appInfo>\n' +
    '\t<actionInfo><scene>0</scene><type>0</type><installedWording></installedWording><uninstalledWording></uninstalledWording></actionInfo>\n' +
    '\t<publicUserName></publicUserName>\n\t<sourceUserName></sourceUserName>\n\t<sourceNickName></sourceNickName>\n' +
    '\t<statisticsData></statisticsData>\n\t<statExtStr></statExtStr>\n\t<canvasInfoXml></canvasInfoXml>\n' +
    '\t<streamvideo><streamvideototaltime>0</streamvideototaltime></streamvideo>\n</TimelineObject>'
  const list = (name: string, entries: SnsCommentSpec[] | undefined, kind: 'like' | 'comment') =>
    entries && entries.length > 0 ? `<${name}>${entries.map((entry) => snsUserComment(entry, kind)).join('')}</${name}>` : ''
  const extra = `<LocalExtraInfo><tid>${post.id}</tid><nickname>${post.nickname}</nickname><ext_flag>0</ext_flag>` +
    `<like_flag>${(post.likes ?? []).some((like) => like.username === OWNER) ? 1 : 0}</like_flag><is_bidirectional_fan>1</is_bidirectional_fan>` +
    `<is_rich_text>0</is_rich_text><no_change>0</no_change>` +
    `${list('like_user_list', post.likes, 'like')}${list('comment_user_list', post.comments, 'comment')}</LocalExtraInfo>`
  return `<SnsDataItem>${timeline}${extra}</SnsDataItem>`
}

/**
 * Moments record id in WeChat's encoding: the creation time in milliseconds
 * shifted left by 23 bits plus a sequence. Real ids exceed 2^63, so SQLite
 * stores them as negative 64-bit integers; XML and the UI use the unsigned
 * decimal form. Verified on a real account: (unsigned tid >> 23) / 1000 equals
 * the XML <createTime> for 91% of posts and is within 5 s for all of them.
 */
export const momentId = (createTime: number, sequence: number): bigint =>
  ((BigInt(createTime) * 1000n + BigInt(sequence * 137)) << 23n) | BigInt(sequence)

export const MOMENT_IDS = [
  momentId(1_765_188_000, 1),
  momentId(1_765_267_200, 2),
  momentId(1_765_391_400, 3),
] as const

export function defaultFixtureAccount(): FixtureAccount {
  serverSeed = 7_000_000_000_000_000_000n
  const aliceOld = [
    text(1, 0, ALICE, 'Good morning. The garden plan is ready for review.'),
    text(2, 1, OWNER, 'Thank you. I will read it this afternoon.'),
    text(3, 2, ALICE, 'The second section lists the seedlings that arrive next week.', true),
    system(4, 3, 'You recalled a message'),
  ]
  const aliceNew = [
    text(5, 1440, ALICE, 'Did the delivery arrive on time?'),
    appMessage(6, 1441, OWNER, 57,
      '\t\t<title>Yes, it arrived this morning.</title>\n\t\t<type>57</type>\n\t\t<refermsg>\n\t\t\t<type>1</type>\n' +
      `\t\t\t<svrid>${(7_000_000_000_000_000_000n + 5n * 1_000_003n).toString()}</svrid>\n\t\t\t<fromusr>${ALICE}</fromusr>\n` +
      `\t\t\t<chatusr>${ALICE}</chatusr>\n\t\t\t<displayname>Alice Chen</displayname>\n` +
      '\t\t\t<content>Did the delivery arrive on time?</content>\n\t\t</refermsg>'),
    appMessage(7, 1442, ALICE, 5,
      '\t\t<title>Seasonal planting guide</title>\n\t\t<des>A short guide to spring planting.</des>\n\t\t<type>5</type>\n' +
      '\t\t<url>https://example.org/planting-guide</url>'),
    appMessage(8, 1443, OWNER, 6,
      '\t\t<title>garden-plan.pdf</title>\n\t\t<type>6</type>\n\t\t<appattach>\n\t\t\t<totallen>20480</totallen>\n' +
      '\t\t\t<fileext>pdf</fileext>\n\t\t</appattach>\n\t\t<md5>0123456789abcdef0123456789abcdef</md5>'),
  ]
  const bob = [
    text(1, 60, BOB, 'Is the meeting still at three?'),
    text(2, 61, OWNER, 'Yes, in the small conference room.'),
    msg({ localId: 3, type: 34, createTime: BASE + 62 * 60, sender: BOB,
      content: '<msg><voicemsg endflag="1" length="2048" voicelength="3200" fromusername="wxid_fixture_bob" /></msg>' }),
  ]
  const group = [
    text(1, 120, OWNER, 'Welcome to the planning group.'),
    text(2, 121, ALICE, 'Thank you for adding me.'),
    text(3, 122, CAROL, 'Hello everyone, nice to meet you.'),
    text(4, 123, BOB, 'The agenda is attached below.', true),
    system(5, 124, '"Carol Lin" joined the group chat'),
  ]
  const official = [
    appMessage(1, 200, OFFICIAL, 5,
      '\t\t<title>Weekly bulletin</title>\n\t\t<des>News from the community garden.</des>\n\t\t<type>5</type>\n' +
      '\t\t<url>https://example.org/bulletin</url>'),
  ]

  // 2023 and 2024 history for Alice. It lives in shard 0, the oldest shard, so
  // createTime stays increasing with localId inside each shard table.
  const aliceEarlier = [
    textAt(9, SPRING_2023, ALICE, 'The 2023 plot map is pinned inside the shed. The north bed is ready for lavender.'),
    textAt(10, AUTUMN_2024, OWNER, 'The 2024 harvest list is complete. Pumpkins go to the shed on Saturday.'),
  ]

  // Remaining message kinds in Alice's chat, all after the existing 2025 rows.
  const aliceLater = [
    xmlMessage(11, 1500, ALICE, 3,
      '<msg>\n\t<img aeskey="0123456789abcdef0123456789abcdef" encrypver="2" ' +
      'cdnthumburl="https://example.invalid/garden/bed-thumb.jpg" cdnthumbmd5="' + IMAGE_THUMB_MD5 + '" ' +
      'cdnthumblength="18432" cdnthumbheight="240" cdnthumbwidth="320" length="245760" ' +
      'md5="' + IMAGE_MD5 + '" hevc_mid_size="0" />\n</msg>'),
    xmlMessage(12, 1501, ALICE, 43,
      '<msg>\n\t<videomsg aeskey="abcdef0123456789abcdef0123456789" cdnvideourl="https://example.invalid/garden/plot-tour.mp4" ' +
      'cdnvideoencrypttype="1" length="18" playlength="18" rawlength="18" status="2" ' +
      'thumbmd5="' + VIDEO_THUMB_MD5 + '" md5="' + VIDEO_MD5 + '" rawmd5="' + VIDEO_MD5 + '" type="1" />\n</msg>'),
    xmlMessage(13, 1502, ALICE, 47,
      '<msg>\n\t<emoji aeskey="9876543210abcdef9876543210abcdef" cdnurl="https://example.invalid/stickers/sprout.png" ' +
      'encrypturl="https://example.invalid/stickers/sprout.enc" md5="' + EMOJI_MD5 + '" productid="fixture-sprout" ' +
      'thumburl="https://example.invalid/stickers/sprout-thumb.png" width="240" height="240" />\n</msg>'),
    xmlMessage(14, 1503, ALICE, 42,
      '<msg bigheadimgurl="https://example.invalid/avatars/carol.png" ' +
      'smallheadimgurl="https://example.invalid/avatars/carol-small.png" nickname="Carol Lin" ' +
      'username="' + CAROL + '" fullpy="carollin" shortpy="cl" alias="" scene="17" province="Willow" ' +
      'city="Garden" sign="" sex="2" certflag="0" />'),
    xmlMessage(15, 1504, ALICE, 48,
      '<msg>\n\t<location x="31.2304" y="121.4737" scale="16" label="Willow Street Community Garden" ' +
      'poiname="Willow Street Garden" maptype="roadmap" buildingid="" floorid="" />\n</msg>'),
    xmlMessage(16, 1505, ALICE, 50,
      '<msg>\n\t<voipmsg type="VoIPBubbleMsg" status="2">\n\t\t<VoIPBubbleMsg>\n' +
      '\t\t\t<msg><![CDATA[Outgoing call, 03:12]]></msg>\n\t\t\t<room_type>1</room_type>\n' +
      '\t\t\t<duration>192</duration>\n\t\t\t<inviteid>fixture-voip-0001</inviteid>\n' +
      '\t\t</VoIPBubbleMsg>\n\t</voipmsg>\n</msg>'),
    xmlMessage(17, 1506, ALICE, 10002,
      '<sysmsg type="revokemsg">\n\t<revokemsg>\n\t\t<session>' + ALICE + '</session>\n' +
      '\t\t<oldmsgid>7400000000000000001</oldmsgid>\n\t\t<msgid>7400000000000000002</msgid>\n' +
      '\t\t<replacemsg><![CDATA[Alice Chen recalled a message]]></replacemsg>\n\t</revokemsg>\n</sysmsg>',
      true),
    text(18, 1507, ALICE, 'The seed swap is on Saturday [Smile] details at https://example.invalid/seed-swap [ThumbsUp]'),
  ]

  // Bob covers the app-message subtypes that are absent from the other chats.
  const bobLater = [
    appMessage(4, 70, BOB, 3,
      '\t\t<title>Garden Rain</title>\n\t\t<des>Quiet guitar for the potting shed.</des>\n\t\t<type>3</type>\n' +
      '\t\t<url>https://example.invalid/music/garden-rain</url>\n' +
      '\t\t<lowurl>https://example.invalid/music/garden-rain</lowurl>\n' +
      '\t\t<dataurl>https://example.invalid/music/garden-rain.mp3</dataurl>\n' +
      '\t\t<lowdataurl>https://example.invalid/music/garden-rain.mp3</lowdataurl>\n' +
      '\t\t<songalbumurl>https://example.invalid/music/garden-rain-cover.jpg</songalbumurl>\n' +
      '\t\t<musicurl>https://example.invalid/music/garden-rain.mp3</musicurl>\n' +
      '\t\t<appname>Willow Radio</appname>\n' +
      '\t\t<appattach>\n\t\t\t<cdnthumburl>https://example.invalid/music/garden-rain-cover.jpg</cdnthumburl>\n' +
      '\t\t\t<cdnthumbmd5>' + MUSIC_COVER_MD5 + '</cdnthumbmd5>\n\t\t\t<cdnthumblength>16384</cdnthumblength>\n\t\t</appattach>'),
    appMessage(5, 71, ALICE, 4,
      '\t\t<title>Tour of the herb spiral</title>\n\t\t<des>A two-minute walk through the herb beds.</des>\n\t\t<type>4</type>\n' +
      '\t\t<url>https://example.invalid/video/herb-spiral</url>\n' +
      '\t\t<thumburl>https://example.invalid/video/herb-spiral.jpg</thumburl>'),
    appMessage(6, 72, BOB, 19,
      '\t\t<title>Garden volunteers</title>\n\t\t<des>Two messages from the volunteer thread.</des>\n\t\t<type>19</type>\n' +
      '\t\t<recorditem><![CDATA[<recordinfo><title>Garden volunteers</title>' +
      '<desc>Two messages from the volunteer thread.</desc><datalist>' +
      '<dataitem datatype="1"><sourcename>Alice Chen</sourcename><sourcetime>2025-12-05 10:12</sourcetime>' +
      '<datadesc>The compost delivery is confirmed.</datadesc></dataitem>' +
      '<dataitem datatype="1"><sourcename>Bob Li</sourcename><sourcetime>2025-12-05 10:20</sourcetime>' +
      '<datadesc>I will open the gate at nine.</datadesc></dataitem>' +
      '</datalist></recordinfo>]]></recorditem>'),
    appMessage(7, 73, BOB, 33,
      '\t\t<title>Plot Planner</title>\n\t\t<des>Track watering and planting by bed.</des>\n\t\t<type>33</type>\n' +
      '\t\t<url>https://example.invalid/miniapp/plot-planner</url>\n\t\t<appid>wx0000000000000011</appid>\n' +
      '\t\t<pagepath>pages/index/index</pagepath>\n' +
      '\t\t<thumburl>https://example.invalid/miniapp/plot-planner.png</thumburl>'),
    appMessage(8, 74, ALICE, 36,
      '\t\t<title>Harvest Calendar</title>\n\t\t<des>Monthly sowing and picking reminders.</des>\n\t\t<type>36</type>\n' +
      '\t\t<url>https://example.invalid/miniapp/harvest-calendar</url>\n\t\t<appid>wx0000000000000022</appid>\n' +
      '\t\t<pagepath>pages/calendar/index</pagepath>\n' +
      '\t\t<thumburl>https://example.invalid/miniapp/harvest-calendar.png</thumburl>'),
    appMessage(9, 75, BOB, 51,
      '\t\t<title>Evening tour of the greenhouse</title>\n\t\t<des>A short walk among the winter seedlings.</des>\n' +
      '\t\t<type>51</type>\n\t\t<finderusername>finder_fixture_greenhouse</finderusername>\n' +
      '\t\t<findernickname>Greenhouse Notes</findernickname>\n' +
      '\t\t<thumburl>https://example.invalid/finder/greenhouse-cover.jpg</thumburl>\n' +
      '\t\t<coverurl>https://example.invalid/finder/greenhouse-cover.jpg</coverurl>\n' +
      '\t\t<avatar>https://example.invalid/finder/greenhouse-avatar.jpg</avatar>\n' +
      '\t\t<duration>48</duration>\n\t\t<finderobjectid>fixture_finder_object_0001</finderobjectid>'),
    appMessage(10, 76, BOB, 2000,
      '\t\t<title>Community seed fund</title>\n\t\t<des>Contribution for the spring seed order.</des>\n' +
      '\t\t<type>2000</type>\n\t\t<wcpayinfo>\n\t\t\t<paysubtype>1</paysubtype>\n' +
      '\t\t\t<feedesc>CNY 25.00</feedesc>\n\t\t\t<pay_memo>Spring seed fund</pay_memo>\n' +
      '\t\t\t<payer_username>' + BOB + '</payer_username>\n' +
      '\t\t\t<receiver_username>' + OWNER + '</receiver_username>\n' +
      '\t\t\t<begintransfertime>1765000000</begintransfertime>\n' +
      '\t\t\t<transferid>fixture_transfer_0001</transferid>\n\t\t</wcpayinfo>\n' +
      '\t\t<url>https://example.invalid/pay/transfer-0001</url>'),
    appMessage(11, 77, ALICE, 2001,
      '\t\t<title>Seed swap celebration</title>\n\t\t<des>For the volunteers of the autumn planting day.</des>\n' +
      '\t\t<type>2001</type>\n\t\t<wcpayinfo>\n' +
      '\t\t\t<sendertitle>Best wishes from the garden club</sendertitle>\n' +
      '\t\t\t<receivertitle>Enjoy the harvest</receivertitle>\n' +
      '\t\t\t<senderdes>A small thank-you for the volunteers.</senderdes>\n' +
      '\t\t\t<receiverdes>Thank you for your help.</receiverdes>\n' +
      '\t\t\t<innerurl>https://example.invalid/hongbao/seed-swap</innerurl>\n' +
      '\t\t\t<nativeurl>https://example.invalid/hongbao/seed-swap</nativeurl>\n\t\t</wcpayinfo>\n' +
      '\t\t<url>https://example.invalid/hongbao/seed-swap</url>'),
  ]

  // Group-only kinds: a solitaire, a pat and an announcement.
  const groupLater = [
    appMessage(6, 130, ALICE, 53,
      '\t\t<title>Weekend watering roster\n1. Alice Chen - Saturday morning\n2. Bob Li - Saturday evening</title>\n' +
      '\t\t<des>Add your name below.</des>\n\t\t<type>53</type>\n' +
      '\t\t<textannouncement>Weekend watering roster</textannouncement>\n' +
      '\t\t<url>https://example.invalid/solitaire/watering-roster</url>'),
    msg({ localId: 7, type: 49, subType: 62, createTime: BASE + 131 * 60, sender: BOB,
      content: '<sysmsg type="pat">\n\t<patmsg>\n\t\t<chatroom>' + GROUP + '</chatroom>\n' +
        '\t\t<fromuser>' + BOB + '</fromuser>\n\t\t<patteduser>' + ALICE + '</patteduser>\n' +
        '\t\t<template><![CDATA[${fromuser} patted ${patteduser}]]></template>\n\t</patmsg>\n' +
        '\t<title>Bob Li patted Alice Chen</title>\n</sysmsg>', compress: true }),
    appMessage(8, 132, ALICE, 87,
      '\t\t<title>Winter schedule</title>\n\t\t<des>The garden closes at dusk.</des>\n\t\t<type>87</type>\n' +
      '\t\t<textannouncement>The garden closes at dusk from December. Please lock the shed and turn off the tap.</textannouncement>\n' +
      '\t\t<url>https://example.invalid/announcement/winter-schedule</url>'),
  ]

  const officialLater = [
    appMessage(2, 210, OFFICIAL, 51,
      '\t\t<title>Winter pruning workshop</title>\n\t\t<des>A short video from the orchard team.</des>\n' +
      '\t\t<type>51</type>\n\t\t<finderusername>finder_fixture_orchard</finderusername>\n' +
      '\t\t<findernickname>Orchard Notes</findernickname>\n' +
      '\t\t<thumburl>https://example.invalid/finder/orchard-cover.jpg</thumburl>\n' +
      '\t\t<coverurl>https://example.invalid/finder/orchard-cover.jpg</coverurl>\n' +
      '\t\t<avatar>https://example.invalid/finder/orchard-avatar.jpg</avatar>\n' +
      '\t\t<duration>96</duration>\n\t\t<finderobjectid>fixture_finder_object_0002</finderobjectid>'),
  ]

  return {
    wxid: OWNER,
    folderSuffix: 'f1a2',
    key: FIXTURE_KEY,
    contacts: [
      { username: ALICE, nickName: 'Alice Chen', remark: 'Alice (Garden)', alias: 'alice_garden', localType: 1 },
      { username: BOB, nickName: 'Bob Li', localType: 1 },
      { username: CAROL, nickName: 'Carol Lin', localType: 3 },
      { username: GROUP, nickName: 'Garden Planning Group', localType: 2 },
      { username: OFFICIAL, nickName: 'Community Garden News', localType: 0 },
    ],
    groups: [{ username: GROUP, owner: OWNER, members: [OWNER, ALICE, BOB, CAROL] }],
    chats: [
      { username: ALICE, shards: { 0: aliceEarlier, 1: aliceOld, 2: [...aliceNew, ...aliceLater] }, unreadCount: 1 },
      { username: BOB, shards: { 0: [...bob, ...bobLater] } },
      { username: GROUP, shards: { 1: [...group, ...groupLater] } },
      { username: OFFICIAL, shards: { 0: [...official, ...officialLater] } },
    ],
    voices: [{ chat: BOB, localId: 3, serverId: 7_000_000_000_000_000_000n + 11n * 1_000_003n, createTime: BASE + 62 * 60,
      data: Buffer.concat([Buffer.from('\x02#!SILK_V3', 'latin1'), Buffer.alloc(64, 7)]) }],
    hardlinks: [
      { kind: 'image', md5: IMAGE_MD5, fileName: `${IMAGE_MD5}.dat`, fileSize: 245760,
        modifyTime: BASE + 1500 * 60, dir1: 0, dir2: 0 },
      { kind: 'video', md5: VIDEO_MD5, fileName: `${VIDEO_MD5}.mp4`, fileSize: 4194304,
        modifyTime: BASE + 1501 * 60, dir1: 0, dir2: 0 },
    ],
    moments: [
      {
        // The owner's text post: one liker, a comment with an emoji, a reply and
        // stored text with an escaped ampersand and trailing whitespace.
        tid: MOMENT_IDS[0],
        userName: OWNER,
        content: snsDataItem({
          id: MOMENT_IDS[0], username: OWNER, nickname: 'Fixture Owner ', createTime: 1_765_188_000, type: 2,
          contentDesc: 'The first frost arrived early this year. Beds covered &amp; taps drained. ',
          likes: [{ id: 0, username: ALICE, nickname: 'Alice Chen', content: '', createTime: 1_765_188_600 }],
          comments: [
            { id: 11, username: ALICE, nickname: 'Alice Chen', content: '', createTime: 1_765_188_700,
              emoji: { md5: '5a6b7c8d9e0f11223344556677889900', width: 120, height: 96,
                externUrl: 'https://example.invalid/emoji/frost.gif?m=5a6b', encryptUrl: 'https://example.invalid/emoji/frost.enc?m=5a6b',
                aesKey: '00112233445566778899aabbccddeeff' } },
            { id: 12, username: OWNER, nickname: 'Fixture Owner ', content: 'Thank you &amp; see you on Saturday.',
              createTime: 1_765_188_800, replyTo: { id: 11, username: ALICE } },
            { id: 13, username: BOB, nickname: 'Bob Li\n', content: 'Same here, the pond froze overnight.  ', createTime: 1_765_188_900 },
          ],
        }),
      },
      {
        // Alice's photo post with a live photo, liked by the owner.
        tid: MOMENT_IDS[1],
        userName: ALICE,
        content: snsDataItem({
          id: MOMENT_IDS[1], username: ALICE, nickname: 'Alice Chen', createTime: 1_765_267_200, type: 1,
          contentDesc: 'Collected the last of the seed packets for the swap. Twelve varieties, all labelled.',
          media: [
            { id: '14808134558356078595', md5: '8e9f0a1b2c3d4e5f60718293a4b5c6d7', width: 720, height: 480, path: 'seed-packets.jpg' },
            { id: '14808134558356078596', md5: '1a2b3c4d5e6f708192a3b4c5d6e7f809', width: 1080, height: 1440, path: 'seed-tray.jpg', livePath: 'seed-tray-live.mp4' },
          ],
          likes: [{ id: 0, username: OWNER, nickname: 'Fixture Owner ', content: '', createTime: 1_765_268_000 }],
          comments: [{ id: 21, username: OWNER, nickname: 'Fixture Owner ', content: 'Saving two packets of the tomatoes for me?', createTime: 1_765_268_100 }],
        }),
      },
      {
        // Bob's Channels feed share: an empty mediaList and the cover under finderFeed.
        tid: MOMENT_IDS[2],
        userName: BOB,
        content: snsDataItem({
          id: MOMENT_IDS[2], username: BOB, nickname: 'Bob Li', createTime: 1_765_391_400, type: 28,
          contentDesc: 'Repaired the greenhouse vent after the storm. The seedlings are back under cover.',
          finderCover: { id: '14809176424618917892', md5: '0f1e2d3c4b5a69788796a5b4c3d2e1f0', width: 720, height: 540, path: 'greenhouse-vent.jpg' },
          likes: [{ id: 0, username: CAROL, nickname: 'Carol Lin', content: '', createTime: 1_765_392_000 }],
        }),
      },
    ],
    walTail: 1,
  }
}
