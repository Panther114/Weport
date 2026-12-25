/**
 * README 真实数据截图的隐私层（WEPORT_SCREENSHOT_POPUP=1 + WEPORT_REAL_SCREENSHOT=1）。
 *
 * 目标：README 截图来自真实账号的副本，保留真实的会话结构、时间、消息类型、媒体与统计形态，
 * 但不暴露任何个人信息。分两层：
 *
 * 1. 主进程数据层（本文件 `installReadmeIpcRedaction`）：在任何 IPC 处理器注册之前包装
 *    `ipcMain.handle` 与 `webContents.send`。数据类通道的返回值按字段名改写 ——
 *    人名 / 群名 → 稳定的虚构名称；消息正文、朋友圈文字、标题、笔记 → 中性的替代句子
 *    （长度相近，保持版式）；XML 正文只改写可见文本节点。ID、路径、时间戳、数值不变，
 *    渲染进程的回调逻辑因此照常工作。
 * 2. 渲染层（`buildRendererPrivacyScript`）：所有内容图片（头像、聊天图片、朋友圈图片、
 *    表情、视频封面）施加强玻璃模糊（按尺寸自适应半径，放大后裁回原框，边缘不透光）；
 *    每次截图前扫描文本节点 / 输入框 / title 属性，把仍然出现的真实姓名、微信号、
 *    群 ID 与用户目录替换掉，并统计替换次数写进日志 —— 次数不为零说明有字段漏过了第 1 层。
 *
 * 不修改真实数据库或配置；副本由 scripts/capture-readme-screenshots.ps1 在临时目录创建并删除。
 */
import { createHash } from 'crypto'
import { homedir } from 'os'
import { join } from 'path'

const SURNAMES = [
  '林', '陈', '周', '许', '沈', '顾', '叶', '苏', '宋', '程', '唐', '韩', '杨', '方', '魏', '江',
  '吴', '赵', '孙', '钱', '何', '高', '罗', '谢', '邓', '袁', '曹', '彭', '曾', '蒋', '傅', '余',
]
const GIVEN = [
  '知远', '若溪', '景明', '书瑶', '亦凡', '清和', '思源', '雨桐', '子墨', '安然', '一航', '晓岚',
  '嘉树', '明轩', '语晨', '沐阳', '星辰', '可欣', '浩然', '静怡', '泽宇', '梓萱', '承志', '佳宁',
  '逸飞', '欣妍', '天佑', '诗涵', '志远', '雅琴', '文博', '慧敏', '立言', '晴川', '远航', '思齐',
  '小满', '南乔', '北辰', '初夏', '望舒', '行之', '听澜', '知秋', '允之', '鹤年', '青禾', '朝颜',
]
const GROUPS = [
  '周末读书会', '城市骑行小队', '项目协作组', '摄影交流群', '羽毛球俱乐部', '家庭群', '大学同学会',
  '咖啡爱好者', '徒步路线分享', '前端技术讨论', '研究生课题组', '租房信息互助', '烘焙学习群',
  '年度旅行计划', '社区志愿者', '桌游之夜', '健身打卡群', '电影观后感', '亲子活动群', '开源项目讨论',
  '校友创业交流', '周三晚跑团', '植物养护群', '语言交换小组', '音乐节同行', '数据分析学习',
]
const SENTENCES = [
  '周末一起去看展吗？', '我刚到公司，等会儿再聊。', '这份资料我整理好了，稍后发你。', '今天的天气真不错。',
  '晚上七点在老地方见。', '收到，我这边没有问题。', '会议改到下午三点了。', '这家店的咖啡很好喝。',
  '记得带上充电器。', '明天早上我去接你。', '这个方案我觉得可以再优化一下。', '刚看完那部电影，挺推荐的。',
  '照片已经上传到相册了。', '下周二之前提交就可以。', '路上有点堵，晚到十分钟。', '谢谢你的帮忙！',
  '我们先把大纲定下来吧。', '这周的训练计划发群里了。', '有空的话一起吃个午饭。', '快递已经到楼下了。',
  '我把链接整理在文档里了。', '这次旅行的路线基本确定。', '好的，那就这么定了。', '新版本今天上线了。',
  '我查了一下，周六有票。', '辛苦了，早点休息。', '这道题的思路可以换一下。', '明天的活动照常进行。',
  '我在路上了，马上到。', '书已经看完了，下次带给你。', '晚饭想吃点清淡的。', '报名表我已经填好了。',
  '这个问题我再确认一下。', '生日快乐，祝一切顺利！', '周日上午有空吗？', '参考资料放在共享文件夹里。',
]
/** WeportAI / WeBot 输出使用分析口吻的句子，聊天正文使用日常口吻的句子。 */
const ANALYSIS = [
  '根据近三个月的聊天记录，讨论主要集中在周末活动和工作安排上。', '双方的联系频率在九月明显上升，之后保持稳定。',
  '群内最活跃的时段是工作日晚上八点到十点。', '这段时间共提到三次出行计划，其中两次已经落实。',
  '引用的原文显示，会议时间在当天下午做过一次调整。', '从消息类型看，图片和链接分享占比较高。',
  '相关讨论分散在两个群聊中，时间跨度约两周。', '以上结论基于已读取的 1,240 条消息，未覆盖更早的记录。',
  '建议结合原文核对具体日期，部分消息只保留了缩略图。', '近期待办事项包括提交报名表和确认活动场地。',
  '对话中多次提到同一份资料，最后一次在周五晚上发送。', '整体语气轻松，讨论以协调时间和分享信息为主。',
]
/** 词云词条：真实词频反映个人用语，统一替换为中性的常用词。 */
const WORDS = [
  '周末', '明天', '会议', '资料', '照片', '晚饭', '电影', '咖啡', '出发', '报名', '作业', '课程', '项目', '链接',
  '时间', '地点', '确认', '安排', '谢谢', '好的', '收到', '没问题', '下午', '晚上', '活动', '计划', '文件', '表格',
  '图书馆', '健身', '旅行', '天气', '音乐', '比赛', '练习', '考试', '复习', '分享', '推荐', '生日', '聚会', '快递',
  '早上', '中午', '学校', '公司', '地铁', '车票', '酒店', '预约', '提交', '修改', '讨论', '总结', '笔记', '视频',
  '截图', '红包', '群公告', '通知', '投票', '报告', '数据', '模型', '代码', '版本', '测试', '上线', '设计', '方案',
]
let wordIndex = 0
const wordMap = new Map<string, string>()
function neutralWord(original: string): string {
  let out = wordMap.get(original)
  if (!out) { out = WORDS[wordIndex % WORDS.length] + (wordIndex >= WORDS.length ? String(Math.floor(wordIndex / WORDS.length) + 1) : ''); wordIndex += 1; wordMap.set(original, out) }
  return out
}

/** WeportAI 对话中用户一方的提问。 */
const QUESTIONS = [
  '最近一个月群里主要在讨论什么？', '帮我整理一下上周提到的待办事项。', '这个群最活跃的成员和时段分别是什么？',
  '总结一下我们关于周末活动的讨论，并给出原文出处。', '上次提到的会议时间最后定在哪天？', '统计一下近三个月的聊天频率变化。',
]
const TAGS = ['同事', '同学', '朋友', '家人', '客户', '邻居']
const FILE_STEMS = ['会议纪要', '项目计划', '旅行清单', '课程笔记', '读书摘录', '活动安排', '数据汇总', '设计草稿']

function hash32(value: string): number {
  return createHash('sha256').update(value).digest().readUInt32BE(0)
}

const CJK = /[㐀-鿿豈-﫿]/

/** 原值 → 替代值。人名与群名保持一致映射，渲染层兜底扫描也用它。 */
export interface ReadmeRedactionState {
  names: Map<string, string>
  ids: Map<string, string>
  replacedTexts: number
}

const state: ReadmeRedactionState = { names: new Map(), ids: new Map(), replacedTexts: 0 }

export function getReadmeRedactionState(): ReadmeRedactionState {
  return state
}

/** 微信与界面使用的通用称呼：不属于个人信息，替换它们只会改坏界面文字（例如「群聊」标签）。 */
const GENERIC_NAMES = new Set([
  '群聊', '私聊', '公众号', '服务号', '订阅号', '企业微信', '文件传输助手', '微信团队', '微信支付', '朋友圈',
  '未命名群聊', '未命名', '未知', '未知用户', '我', '自己', '本人', '对方', '好友', '联系人', '收藏',
  '微信', '系统消息', '新的朋友', '折叠的群聊', '群成员', '所有人', '漂流瓶', '腾讯新闻', '视频号',
])

/** 只由类型标记组成的文本（如「[图片]」「[链接] 」）不含个人内容，保持原样以保留消息类型信息。 */
function isTypeMarker(value: string): boolean {
  return /^(\s*\[[^\]\n]{1,8}\]\s*)+$/.test(value)
}

function pseudonym(original: string, group: boolean): string {
  const key = original.trim()
  if (!key || GENERIC_NAMES.has(key)) return original
  const existing = state.names.get(key)
  if (existing) return existing
  const h = hash32(key)
  let name: string
  if (group || /群|@chatroom/.test(key)) {
    name = GROUPS[h % GROUPS.length]
    if ([...state.names.values()].includes(name)) name = `${name}${(h >>> 8) % 9 + 1}`
  } else if (!CJK.test(key) && /^[\x20-\x7e]+$/.test(key)) {
    const latin = ['Alex', 'Jamie', 'Taylor', 'Morgan', 'Casey', 'Riley', 'Jordan', 'Avery', 'Quinn', 'Rowan', 'Sky', 'Robin']
    name = `${latin[h % latin.length]} ${String.fromCharCode(65 + ((h >>> 8) % 26))}.`
  } else {
    name = SURNAMES[h % SURNAMES.length] + GIVEN[(h >>> 8) % GIVEN.length]
  }
  state.names.set(key, name)
  return name
}

function maskId(original: string): string {
  const key = original.trim()
  if (key.length < 5) return original
  const existing = state.ids.get(key)
  if (existing) return existing
  const h = hash32(key).toString(16).padStart(8, '0').slice(0, 6)
  const masked = key.endsWith('@chatroom') ? `${h}@chatroom` : key.startsWith('gh_') ? `gh_${h}` : `wxid_${h}`
  state.ids.set(key, masked)
  return masked
}

let analysisMode = false
let questionMode = false

function sentence(original: string, maxLen = 120): string {
  if (isTypeMarker(original)) return original
  if (analysisMode && questionMode) return QUESTIONS[hash32(original) % QUESTIONS.length]
  if (analysisMode) {
    const len = Math.max(8, Math.min(400, [...original.trim()].length))
    let i = hash32(original) % ANALYSIS.length
    let out = ''
    while ([...out].length < len) { out += ANALYSIS[i % ANALYSIS.length]; i += 5 }
    return out
  }
  // 「发送者: [图片]」这类摘要：只保留类型标记
  const marker = /^[^:：\n]{1,24}[:：]\s*((\[[^\]\n]{1,8}\]\s*)+)$/.exec(original)
  if (marker) return marker[1].trim()
  const len = Math.max(4, Math.min(maxLen, [...original.trim()].length))
  let i = hash32(original) % SENTENCES.length
  let out = ''
  while ([...out].length < len) {
    out += SENTENCES[i % SENTENCES.length]
    i += 7
    if ([...out].length > maxLen) break
  }
  const chars = [...out]
  if (chars.length > len + 6) {
    // 在句末标点处截断，避免半句话
    const cut = chars.slice(0, len + 6)
    const lastStop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'))
    return (lastStop >= 3 ? cut.slice(0, lastStop + 1) : cut.slice(0, len)).join('')
  }
  return out
}

const TITLES = [
  '周末活动安排', '读书笔记', '旅行攻略', '项目进展汇总', '健身计划', '城市散步路线', '年度回顾', '摄影作品分享',
  '新店探访', '学习资料整理', '会议纪要', '家庭聚会', '课程安排', '本周待办', '电影推荐', '饮食记录',
  '搬家清单', '春季出游', '技术分享会', '读书会讨论', '运动打卡', '生日聚会', '工作周报', '露营装备清单',
]

function shortTitle(original: string): string {
  if (isTypeMarker(original)) return original
  return TITLES[hash32(original) % TITLES.length]
}

function fileName(original: string): string {
  const ext = /\.[A-Za-z0-9]{1,6}$/.exec(original)?.[0] || ''
  return FILE_STEMS[hash32(original) % FILE_STEMS.length] + ext
}

// ---------------------------------------------------------------------------
// 字段分类
// ---------------------------------------------------------------------------
const NAME_KEY_EXACT = new Set([
  'displayName', 'remark', 'nickName', 'nickname', 'alias', 'senderDisplayName', 'lastSenderDisplayName',
  'sessionDisplayName', 'quotedSender', 'finderNickname', 'cardNickname', 'sourcename', 'refNickname',
  'groupName', 'memberName', 'name', 'sender', 'senderName', 'author', 'authorName', 'publisher',
  'friendName', 'contactName', 'sessionName', 'chatName', 'ownerName', 'fromName', 'toName', 'nick',
  'accountName', 'selfName', 'userName', 'targetName', 'peerName', 'partnerName', 'personaName',
])
const NAME_KEY_EXCLUDE = new Set([
  'fileName', 'appName', 'appMsgAppName', 'appMsgSourceName', 'providerName', 'modelName', 'fieldName',
  'className', 'hostName', 'keyName', 'typeName', 'tableName', 'dbName', 'formatName', 'toolName',
  'themeName', 'fontName', 'profileName', 'taskName', 'stageName', 'eventName', 'channelName',
])
const ID_KEY = /(^|[a-z])(username|wxid|talker|sessionId|chatroom|userId|ownerId|accountId)$/i
const TEXT_KEY_EXACT = new Set([
  'summary', 'parsedContent', 'content', 'quotedContent', 'voiceTranscript', 'linkTitle', 'appMsgDesc',
  'chatRecordTitle', 'chatRecordDesc', 'datadesc', 'datatitle', 'contentDesc', 'giftWish', 'text',
  'snippet', 'preview', 'excerpt', 'body', 'note', 'description', 'detailDescription', 'signature',
  'locationPoiname', 'locationLabel', 'appMsgLocationLabel', 'poiName', 'poiAddress', 'poiAddressName',
  'linkDesc', 'des', 'desc', 'quote', 'highlight', 'answer', 'question', 'prompt', 'markdown', 'lastMessage',
  'lastMessagePreview', 'transcript', 'reply', 'comment', 'caption', 'memo', 'annotation', 'bio',
])
const TITLE_KEY = new Set(['title', 'subject', 'heading', 'label_text', 'topic'])
const RAW_XML_KEY = new Set(['rawContent', 'rawXml', 'xml', 'source'])
const FILE_KEY = new Set(['fileName', 'filename'])
const NAME_ARRAY_KEY = new Set(['likes', 'members', 'participants', 'mentions', 'atUsers'])
const KEEP_KEY = /^(type|kind|status|state|format|mode|role|level|category|icon|color|mime|ext|fileExt|unit|lang|locale|error|reason|message|hint|code|phase|stage|severity|action|tool|model|provider|version)$/i

/** 只改写会携带个人数据的通道；配置、诊断、存储、更新等界面文字保持原样，再由渲染层兜底扫描 ID 与路径。 */
const DATA_CHANNEL = /^(dbpath|keyHealth|key:|chat|sns|search|archive|annotations|analytics|annualReport|dualReport|groupAnalytics|webot|weclone|notification:getMuteReport|ai:(listChats|getChat|listNotes|readNoteFile|listMemoryClaims|previewContext|resolveEvidence|event)|contacts?|poster|messagePush|export:getExportLog)/

export function isReadmeDataChannel(channel: string): boolean {
  return DATA_CHANNEL.test(channel)
}

function redactXml(xml: string): string {
  const nameTags = 'nickname|displayname|sourcename|fromnickname|remark|chatroomname'
  const textTags = 'title|des|desc|content|datadesc|datatitle|poiname|label|recordinfo|appname_text|summary'
  let out = xml.replace(
    new RegExp(`<(${nameTags})>(<!\\[CDATA\\[)?([\\s\\S]*?)(\\]\\]>)?</\\1>`, 'gi'),
    (_m, tag, cdOpen, inner, cdClose) => `<${tag}>${cdOpen || ''}${inner.trim() ? pseudonym(inner, false) : inner}${cdClose || ''}</${tag}>`,
  )
  out = out.replace(
    new RegExp(`<(${textTags})>(<!\\[CDATA\\[)?([^<]*?)(\\]\\]>)?</\\1>`, 'gi'),
    (_m, tag, cdOpen, inner, cdClose) => {
      if (!inner.trim() || /^https?:/i.test(inner.trim())) return _m
      state.replacedTexts += 1
      return `<${tag}>${cdOpen || ''}${tag.toLowerCase() === 'title' ? shortTitle(inner) : sentence(inner)}${cdClose || ''}</${tag}>`
    },
  )
  out = out.replace(/\b(nickname|displayname|fromnickname)="([^"]+)"/gi, (_m, attr, value) => `${attr}="${pseudonym(value, false)}"`)
  return out
}

function looksLikeXml(value: string): boolean {
  const t = value.trimStart()
  return t.startsWith('<') && /<\/?[a-z][\w:-]*[\s>]/i.test(t)
}

function isGroupContext(obj: Record<string, unknown>): boolean {
  for (const key of ['username', 'sessionId', 'id', 'talker', 'chatroom']) {
    const v = obj[key]
    if (typeof v === 'string' && v.endsWith('@chatroom')) return true
  }
  return obj.type === 'group' || obj.isGroup === true
}

function redactString(value: string, key: string, group: boolean, catchAll: boolean): string {
  if (!value || !value.trim()) return value
  if (ID_KEY.test(key)) {
    if (value.length >= 5) maskId(value) // 记录，供渲染层兜底替换；返回值不改，回调逻辑依赖它
    return value
  }
  if (/(url|path|md5|key|token|hash|uri|src|thumb|dir|file)$/i.test(key) && !FILE_KEY.has(key)) return value
  if (FILE_KEY.has(key)) return fileName(value)
  if (NAME_KEY_EXACT.has(key) && !NAME_KEY_EXCLUDE.has(key)) return pseudonym(value, group)
  if (/(^|[a-z])(Name|Nickname|Remark)$/.test(key) && !NAME_KEY_EXCLUDE.has(key)) return pseudonym(value, group)
  if (RAW_XML_KEY.has(key) || looksLikeXml(value)) return looksLikeXml(value) ? redactXml(value) : value
  if (key === 'word' || key === 'term') { state.replacedTexts += 1; return neutralWord(value) }
  if (TITLE_KEY.has(key) || /Title$/.test(key)) { state.replacedTexts += 1; return shortTitle(value) }
  if (TEXT_KEY_EXACT.has(key)) { state.replacedTexts += 1; return sentence(value) }
  if (key === 'labels' || key === 'tags') return TAGS[hash32(value) % TAGS.length]
  if (KEEP_KEY.test(key)) return value
  if (catchAll && CJK.test(value)) { state.replacedTexts += 1; return [...value].length <= 8 ? shortTitle(value) : sentence(value) }
  // 英文自由文本（至少两个单词）：同样视为个人内容；枚举值与标识符不含空格，不受影响
  if (catchAll && /[A-Za-z]{2,}[ ,.'!?]+[A-Za-z]{2,}/.test(value) && !/^[a-z]+:\/\//i.test(value)) { state.replacedTexts += 1; return value.length <= 24 ? shortTitle(value) : sentence(value) }
  return value
}

export function redactReadmeValue(value: unknown, key = '', group = false, depth = 0): unknown {
  if (depth > 40 || value == null) return value
  if (typeof value === 'string') return redactString(value, key, group, true)
  if (Array.isArray(value)) {
    if (NAME_ARRAY_KEY.has(key)) return value.map((item) => (typeof item === 'string' ? pseudonym(item, false) : redactReadmeValue(item, key, false, depth + 1)))
    return value.map((item) => redactReadmeValue(item, key, group, depth + 1))
  }
  if (typeof value === 'object') {
    if (value instanceof Date || Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return value
    const obj = value as Record<string, unknown>
    const groupHere = isGroupContext(obj)
    const outerQuestion = questionMode
    if (obj.role === 'user') questionMode = true
    else if (typeof obj.role === 'string') questionMode = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
      // 群会话对象里的 displayName 是群名；群成员 / 发送者字段仍是人名
      const nameIsGroup = groupHere && (k === 'displayName' || k === 'remark' || k === 'nickName' || k === 'name' || k === 'groupName')
      const isReference = k === 'label' && typeof v === 'string' && typeof obj.id === 'string' && /^(group|private|official)$/.test(String(obj.kind))
      out[k] = isReference ? pseudonym(v, obj.kind === 'group') : redactReadmeValue(v, k, nameIsGroup || (group && k === key), depth + 1)
    }
    questionMode = outerQuestion
    return out
  }
  return value
}

/**
 * 在 appMain 加载前调用：包装 ipcMain.handle 与 webContents.send。
 * 必须早于任何 `ipcMain.handle(...)`，否则已注册的处理器不会被包装。
 */
export function installReadmeIpcRedaction(): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { ipcMain, app } = require('electron') as typeof import('electron')
  const originalHandle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = ((channel: string, listener: (...args: any[]) => unknown) => {
    if (!isReadmeDataChannel(channel)) return originalHandle(channel, listener as any)
    return originalHandle(channel, async (...args: any[]) => {
      const result = await (listener as any)(...args)
      analysisMode = /^(ai:|webot:)/.test(channel)
      try { return redactReadmeValue(result) } finally { analysisMode = false }
    })
  }) as typeof ipcMain.handle
  app.on('web-contents-created', (_event, contents) => {
    const originalSend = contents.send.bind(contents)
    contents.send = ((channel: string, ...args: any[]) => {
      if (!isReadmeDataChannel(channel)) return originalSend(channel, ...args)
      analysisMode = /^(ai:|webot:)/.test(channel)
      try { return originalSend(channel, ...args.map((arg) => redactReadmeValue(arg))) } finally { analysisMode = false }
    }) as typeof contents.send
  })
  console.log('[readme-redaction] IPC redaction installed')
}

/** 记录主进程直接读到的标识（当前账号 wxid、数据目录），供渲染层兜底替换。 */
export function registerReadmeIdentity(values: Array<string | undefined | null>): void {
  for (const value of values) {
    const v = String(value || '').trim()
    if (v.length >= 5) maskId(v)
  }
}

/** 渲染层兜底：替换映射表（按长度降序，避免短名先替换破坏长名）。 */
export function readmeReplacementTable(): Array<[string, string]> {
  const rows: Array<[string, string]> = []
  for (const [original, fake] of state.names) {
    if ([...original].length >= 2 && original !== fake && !GENERIC_NAMES.has(original)) rows.push([original, fake])
  }
  for (const [original, fake] of state.ids) rows.push([original, fake])
  const home = homedir()
  try {
    // 截图运行在临时副本上；路径显示成常规安装位置，而不是临时目录
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const userData = (require('electron') as typeof import('electron')).app.getPath('userData')
    if (userData && home) rows.push([userData, join(home.replace(/[^\\/]+$/, 'user'), 'AppData', 'Roaming', 'Weport')])
  } catch { /* not in Electron */ }
  if (home) rows.push([home, home.replace(/[^\\/]+$/, 'user')])
  rows.sort((a, b) => b[0].length - a[0].length)
  return rows
}

/** 注入渲染进程的脚本：图片玻璃模糊 + 文本兜底替换。返回可重复执行的 IIFE 字符串。 */
export function buildRendererPrivacyScript(): string {
  const table = readmeReplacementTable()
  return `(() => {
    const table = ${JSON.stringify(table)};
    const w = window;
    w.__weportReadmeTable = table;
    const esc = (s) => s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
    // 替换必须是不动点：虚构名称可能包含某个真实名称（如「明远」→「李明远」），
    // 因此虚构值本身也加入同一个正则并映射到自身，按长度降序优先匹配。
    // 否则每次替换都会再次触发 MutationObserver，形成无限循环并卡死渲染进程。
    const build = () => {
      const rows = w.__weportReadmeTable || [];
      const map = new Map();
      for (const [original, fake] of rows) { if (!map.has(fake)) map.set(fake, fake); }
      for (const [original, fake] of rows) map.set(original, fake);
      const keys = [...map.keys()].filter((k) => k.length >= 2).sort((a, b) => b.length - a.length);
      w.__weportReadmeMap = map;
      w.__weportReadmeRe = keys.length ? new RegExp(keys.map(esc).join('|'), 'g') : null;
    };
    build();
    const wxidRe = /wxid_[A-Za-z0-9_-]{4,}/g;
    const replaceText = (text) => {
      if (!text) return { text, n: 0 };
      let n = 0;
      let out = text;
      if (w.__weportReadmeRe) out = out.replace(w.__weportReadmeRe, (m) => { const v = w.__weportReadmeMap.get(m) || m; if (v !== m) n += 1; return v; });
      out = out.replace(wxidRe, (m) => { if (/^wxid_[0-9a-f]{6}$/.test(m)) return m; n += 1; return 'wxid_' + (m.length * 7919 % 0xffffff).toString(16).padStart(6, '0'); });
      return { text: out, n };
    };
    const isContentImage = (img) => {
      const src = img.currentSrc || img.src || '';
      if (!src) return false;
      if (/icon\\.png|\\.svg(\\?|$)|^data:image\\/svg/i.test(src)) return false;
      if (img.closest('.brand, .app-logo, .rail-brand, .sidebar-brand, .titlebar')) return false;
      return true;
    };
    // 先统一读取尺寸再统一写样式，避免逐个元素强制重排
    const glassAll = (els) => {
      const todo = [];
      for (const el of els) {
        if (!(el instanceof HTMLElement)) continue;
        if (el.tagName === 'IMG' && !isContentImage(el)) continue;
        const rect = el.getBoundingClientRect();
        todo.push([el, rect, getComputedStyle(el).borderRadius || '0px']);
      }
      for (const [el, rect, br] of todo) applyGlass(el, rect, br);
    };
    const glass = (el) => glassAll([el]);
    const applyGlass = (el, rect, br) => {
      const key = Math.round(rect.width) + 'x' + Math.round(rect.height);
      if (el.dataset.weportGlass === key) return;
      const size = Math.max(8, Math.min(rect.width || el.clientWidth || 40, rect.height || el.clientHeight || 40));
      const radius = Math.max(5, Math.min(26, Math.round(size * 0.16)));
      const scale = size > 2 * radius + 2 ? size / (size - 2 * radius) : 1.6;
      const inset = ((1 - 1 / scale) / 2 * 100).toFixed(2);
      el.style.setProperty('filter', 'blur(' + radius + 'px) saturate(1.35) brightness(1.03)', 'important');
      el.style.setProperty('transform', 'scale(' + scale.toFixed(3) + ')', 'important');
      el.style.setProperty('clip-path', 'inset(' + inset + '% round ' + br + ')', 'important');
      el.style.setProperty('transition', 'none', 'important');
      el.dataset.weportGlass = key;
    };
    if (!document.getElementById('__weport-readme-privacy')) {
      const style = document.createElement('style');
      style.id = '__weport-readme-privacy';
      // 兜底：JS 计算半径之前，内容图片先整体模糊，保证从不以清晰状态入画
      style.textContent = 'img:not([src*="icon.png"]):not([src$=".svg"]), video { filter: blur(14px) saturate(1.3) !important; }';
      document.head.appendChild(style);
    }
    const sweep = (root) => {
      let count = 0;
      const scope = root && root.nodeType ? root : document.body;
      if (!scope) return 0;
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.parentElement && /^(SCRIPT|STYLE)$/.test(node.parentElement.tagName)) continue;
        const r = replaceText(node.nodeValue);
        if (r.n) { node.nodeValue = r.text; count += r.n; }
      }
      const els = scope.querySelectorAll ? scope.querySelectorAll('input, textarea, [title], [aria-label], [alt], [placeholder]') : [];
      for (const el of els) {
        if ('value' in el && typeof el.value === 'string' && el.value) {
          const r = replaceText(el.value);
          if (r.n) { el.value = r.text; count += r.n; }
        }
        for (const attr of ['title', 'aria-label', 'alt', 'placeholder']) {
          const v = el.getAttribute(attr);
          if (!v) continue;
          const r = replaceText(v);
          if (r.n) { el.setAttribute(attr, r.text); count += r.n; }
        }
      }
      const media = scope.querySelectorAll ? [...scope.querySelectorAll('img, video')] : [];
      if (scope instanceof HTMLElement && /^(IMG|VIDEO)$/.test(scope.tagName)) media.push(scope);
      glassAll(media);
      return count;
    };
    w.__weportReadmeSetTable = (rows) => { w.__weportReadmeTable = rows; build(); };
    w.__weportReadmeSweep = () => sweep(document.body);
    if (!w.__weportReadmeObserver) {
      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'characterData' && m.target.nodeValue) {
            const r = replaceText(m.target.nodeValue);
            if (r.n) m.target.nodeValue = r.text;
          }
          for (const added of m.addedNodes || []) {
            if (added.nodeType === 3) { const r = replaceText(added.nodeValue); if (r.n) added.nodeValue = r.text; }
            else if (added.nodeType === 1) sweep(added);
          }
          if (m.type === 'attributes' && m.target instanceof HTMLElement && /^(IMG|VIDEO)$/.test(m.target.tagName)) glass(m.target);
        }
        // 丢弃本回调自身写入引起的记录
        observer.takeRecords();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['src'] });
      document.addEventListener('load', (e) => { const t = e.target; if (t && /^(IMG|VIDEO)$/.test(t.tagName)) glass(t); }, true);
      w.__weportReadmeObserver = observer;
    }
    return sweep(document.body);
  })()`
}
