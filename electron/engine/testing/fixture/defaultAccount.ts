import { FIXTURE_KEY, type FixtureAccount, type FixtureMessage } from './builder'

/**
 * The default synthetic account. All names, identifiers and texts are invented.
 *
 * Layout:
 * - a private chat with Alice spread over message shards 0 and 1;
 * - a private chat with Bob;
 * - a group chat with the owner, Alice, Bob and a non-friend member (Carol);
 * - an official account.
 */

export const OWNER = 'wxid_fixture_owner'
export const ALICE = 'wxid_fixture_alice'
export const BOB = 'wxid_fixture_bob'
export const CAROL = 'wxid_fixture_carol'
export const GROUP = '20000000001@chatroom'
export const OFFICIAL = 'gh_fixture_news'

const BASE = 1_765_000_000 // 2025-12-06, fixed so outputs are reproducible

let serverSeed = 7_000_000_000_000_000_000n
const msg = (partial: Omit<FixtureMessage, 'serverId'> & { serverId?: bigint }): FixtureMessage => ({
  serverId: partial.serverId ?? (serverSeed += 1_000_003n),
  ...partial,
})

const text = (localId: number, minute: number, sender: string, content: string, compress = false) =>
  msg({ localId, type: 1, createTime: BASE + minute * 60, sender, content, compress })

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
      { username: ALICE, shards: { 0: aliceOld, 1: aliceNew }, unreadCount: 1 },
      { username: BOB, shards: { 0: bob } },
      { username: GROUP, shards: { 1: group } },
      { username: OFFICIAL, shards: { 0: official } },
    ],
    voices: [{ chat: BOB, localId: 3, serverId: 7_000_000_000_000_000_000n + 11n * 1_000_003n, createTime: BASE + 62 * 60,
      data: Buffer.concat([Buffer.from('\x02#!SILK_V3', 'latin1'), Buffer.alloc(64, 7)]) }],
    walTail: 1,
  }
}
