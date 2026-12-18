/**
 * 一行消息。
 *
 * ## 这一层是性能的门面
 *
 * 5000 条会话滚动时，每帧真正被 React 处理的就是"这几行"。所以：
 * - `React.memo` + 传进来的全是**原始值**（string / number / boolean）：父组件
 *   每次翻页重建回调数组，行不会因此重渲染（`onXxx` 走 ref 稳定引用）；
 * - 日期分隔、未读锚点由**行自己**渲染（见 `readerWindow.ts` 顶部注释：行数恒等于
 *   消息数，双向插入的锚点才是精确的）；
 * - 悬停才出现的操作条不预先渲染占位（避免每条多 6 个节点）。
 *
 * 单条消息的 DOM 预算 ≈ 200 节点：普通文本 6 个，媒体 10 个左右，最复杂的
 * 群聊引用 + 标记 + 备注 ≈ 30 个。
 */
import { memo, useEffect, useRef, useState } from 'react'
import FloatingLayer from '../ui/FloatingLayer'
import { AlertTriangle, ArrowRightLeft, Ban, Gift, Lock, LockOpen, Megaphone, MessageSquareQuote, Phone, Sparkles } from 'lucide-react'
import { Avatar } from '../Avatar'
import type { ReaderMessage } from './readerTypes'
import { formatClock, formatDayLabel } from './readerMessage'
import {
  CardBlock,
  ChatRecordBlock,
  CompactRow,
  CopyAction,
  FileBlock,
  ImageBlock,
  LinkBlock,
  LocationBlock,
  QuoteBlock,
  RichText,
  StarAction,
  StickerBlock,
  VideoBlock,
  VoiceBlock,
  type BlockActions,
} from './MessageBlocks'

export interface MessageRowProps {
  message: ReaderMessage
  /** 群聊里显示发送者昵称与头像。 */
  group: boolean
  previous?: ReaderMessage
  showDay: boolean
  showUnreadAnchor: boolean
  marked: boolean
  note: string
  /** 注解通道可用时为 true；不可用时标记按钮禁用并说明原因。 */
  annotationsReady: boolean
  highlight?: string
  imageChannel: boolean
  videoChannel: boolean
  voiceChannel: boolean
  fileChannel: boolean
  /** 搜索命中的那一条（滚动定位后高亮整行）。 */
  active: boolean
  /** 多选态：整个会话进入"点消息选取一段"的模式。 */
  pickable: boolean
  picked: boolean
  onPick: (message: ReaderMessage) => void
  onToggleMark: (message: ReaderMessage) => void
  onEditNote: (message: ReaderMessage, note: string) => void
  onCopy: (message: ReaderMessage) => void
  /** 媒体/复制这类"内容块要用的回调"打包成稳定引用：行是 memo 的，回调逐帧新建就白 memo 了。 */
  actions: BlockActions
}

function MessageContent({
  message,
  highlight,
  imageChannel,
  videoChannel,
  voiceChannel,
  fileChannel,
  actions,
}: {
  message: ReaderMessage
  highlight?: string
  imageChannel: boolean
  videoChannel: boolean
  voiceChannel: boolean
  fileChannel: boolean
  actions: BlockActions
}) {
  const quote = message.quote ? <QuoteBlock sender={message.quote.sender} text={message.quote.text} /> : null

  switch (message.kind) {
    case 'text':
      return (
        <>
          {quote}
          <RichText text={message.text} highlight={highlight} />
        </>
      )
    case 'quote':
      return (
        <>
          {quote}
          <RichText text={message.text} highlight={highlight} />
          {!message.text && !quote ? (
            <CompactRow icon={<MessageSquareQuote size={16} />} title="引用消息（原文未解析）" />
          ) : null}
        </>
      )
    case 'image':
      return (
        <>
          {quote}
          <ImageBlock message={message} onOpen={actions.onOpenImage} imageChannel={imageChannel} />
        </>
      )
    case 'video':
      return (
        <>
          {quote}
          <VideoBlock message={message} videoChannel={videoChannel} />
        </>
      )
    case 'voice':
      return (
        <>
          {quote}
          <VoiceBlock message={message} voiceChannel={voiceChannel} />
        </>
      )
    case 'sticker':
      return (
        <>
          {quote}
          <StickerBlock message={message} />
        </>
      )
    case 'file':
      return (
        <>
          {quote}
          <FileBlock message={message} fileChannel={fileChannel} />
        </>
      )
    case 'link':
      return <LinkBlock message={message} />
    case 'miniprogram':
      return (
        <CompactRow
          icon={<Gift size={16} />}
          title={message.linkTitle || message.text || '小程序'}
          sub={message.appName || '小程序卡片'}
        />
      )
    case 'music':
      return <CompactRow icon={<Sparkles size={16} />} title={message.linkTitle || '音乐'} sub={message.linkUrl || ''} />
    case 'finder':
      return <CompactRow icon={<Sparkles size={16} />} title={message.linkTitle || '视频号'} sub={message.text} />
    case 'chatrecord':
      return <ChatRecordBlock message={message} />
    case 'location':
      return <LocationBlock message={message} />
    case 'card':
      return <CardBlock message={message} />
    case 'call':
      return <CompactRow icon={<Phone size={16} />} title={message.text || '通话'} />
    case 'transfer':
      return (
        <CompactRow
          icon={<ArrowRightLeft size={16} />}
          title={message.text || '转账'}
          sub="转账详情需要在微信或导出记录中查看"
          tone="transfer"
        />
      )
    case 'redpacket':
      return <CompactRow icon={<Gift size={16} />} title={message.text || '红包'} sub="红包详情不可读取（微信未保存在本地消息里）" tone="redpacket" />
    case 'pat':
      return <CompactRow icon={<Sparkles size={16} />} title={message.text || '拍一拍'} tone="pat" />
    case 'announcement':
      return <CompactRow icon={<Megaphone size={16} />} title={message.text || '群公告'} />
    case 'system':
      return (
        <CompactRow
          icon={message.revoked ? <Ban size={15} /> : <AlertTriangle size={15} />}
          title={message.text || '系统消息'}
          sub={message.revoked ? '原文保留需要防撤回通道（引擎未提供）' : undefined}
          tone="system"
        />
      )
    default:
      return (
        <>
          {quote}
          <RichText text={message.text || `[未识别的消息类型 ${message.kind}]`} highlight={highlight} />
        </>
      )
  }
}

/** 系统消息、拍一拍这类"居中细行"，不画气泡。 */
function isCentered(message: ReaderMessage): boolean {
  return message.kind === 'system' || message.kind === 'pat' || message.kind === 'announcement'
}

export const MessageRow = memo(function MessageRow({
  message,
  group,
  previous,
  showDay,
  showUnreadAnchor,
  marked,
  note,
  annotationsReady,
  imageChannel,
  videoChannel,
  voiceChannel,
  fileChannel,
  highlight,
  active,
  pickable,
  picked,
  onPick,
  onToggleMark,
  onEditNote,
  onCopy,
  actions,
}: MessageRowProps) {
  const centered = isCentered(message)
  const incoming = group && !message.isSend && !centered
  const grouped = incoming && previous && !previous.isSend && !isCentered(previous) &&
    !showDay && !showUnreadAnchor && !!message.senderUsername && previous.senderUsername === message.senderUsername &&
    message.ts >= previous.ts && message.ts - previous.ts < 5 * 60_000
  const showSender = incoming && !grouped
  const [open, setOpen] = useState(false)
  // 锁定的消息默认折叠；点开只在这一次查看中显示，换会话或重新加载后重新折叠。
  const [revealed, setRevealed] = useState(false)
  const locked = message.privacyLocked === true
  const anchor = useRef<HTMLButtonElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const exact = message.ts ? new Date(message.ts).toLocaleString('zh-CN', { hour12: false }) : '时间未知'
  useEffect(() => {
    if (!open) return
    const closeOutside = (e: Event) => {
      if (e.target instanceof Node && !controls.current?.contains(e.target) && !anchor.current?.contains(e.target)) setOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
        anchor.current?.focus({ preventScroll: true })
      }
    }
    const frame = requestAnimationFrame(() => controls.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true }))
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('focusin', closeOutside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', closeOutside, true)
      document.removeEventListener('focusin', closeOutside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])
  return (
    <div className="reader-row-wrap" data-active={active ? 'true' : undefined}>
      {showDay && (
        <div className="reader-day" role="separator" aria-label={formatDayLabel(message.ts)}>
          <span>{formatDayLabel(message.ts)}</span>
        </div>
      )}
      {showUnreadAnchor && (
        <div className="reader-unread" role="separator" aria-label="未读起点">
          <span>以下是未读消息</span>
        </div>
      )}
      <div
        className="reader-row"
        data-send={message.isSend ? 'true' : 'false'}
        data-centered={centered ? 'true' : undefined}
        data-grouped={grouped || undefined}
        data-kind={message.kind}
        data-locked={locked ? 'true' : undefined}
        data-marked={marked ? 'true' : undefined}
        data-pickable={pickable ? 'true' : undefined}
        data-picked={picked ? 'true' : undefined}
        onClick={pickable ? () => onPick(message) : undefined}
        // 多选态下整行是一个可操作控件：键盘必须也能选（V12 §3 的验收里有
        // "键盘可完成选会话→搜索→打开图片→另存"，多选复制同样不能只靠鼠标）。
        role={pickable ? 'button' : undefined}
        tabIndex={pickable ? 0 : undefined}
        aria-pressed={pickable ? picked : undefined}
        onKeyDown={
          pickable
            ? (event) => {
                if (event.target !== event.currentTarget) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onPick(message)
                }
              }
            : undefined
        }
      >
        {showSender && (
          <Avatar
            className="reader-avatar"
            src={message.senderAvatarUrl}
            name={message.senderName}
            size={24}
            lazy
          />
        )}
        <div className="reader-bubble-col">
          {showSender && <div className="reader-sender" translate="no">{message.senderName || message.senderUsername}</div>}
          {locked && !revealed ? (
            <button
              type="button"
              className="reader-bubble reader-locked"
              title="这条消息已锁定。AI、导出、搜索和外部工具都读不到它。"
              onClick={(event) => { if (pickable) return; event.stopPropagation(); setRevealed(true) }}
            >
              <Lock size={12} aria-hidden /> 已锁定的消息 <span className="reader-locked-hint">点按查看</span>
            </button>
          ) : (
            <div className="reader-bubble" data-locked={locked ? 'true' : undefined}>
              {locked && <span className="reader-locked-tag"><Lock size={10} aria-hidden /> 已锁定</span>}
              {/* 消息内容是用户数据：切换界面语言时不翻译（见 src/i18n/runtime.ts）。 */}
              <span className="reader-bubble-content" translate="no">
                <MessageContent
                  message={message}
                  highlight={highlight}
                  imageChannel={imageChannel}
                  videoChannel={videoChannel}
                  voiceChannel={voiceChannel}
                  fileChannel={fileChannel}
                  actions={actions}
                />
              </span>
            </div>
          )}
          {note && <span className="reader-note" title={note}>备注：<span translate="no">{note}</span></span>}
        </div>
        <button type="button" ref={anchor} className="reader-time" title={exact + ' · 消息操作'}
          aria-label={exact + ' · 消息操作'} aria-expanded={open}
          onClick={event => { event.stopPropagation(); setOpen(value => !value) }}>
          {marked && <span aria-label="已标记">★ </span>}{formatClock(message.ts) || '···'}
        </button>
        <FloatingLayer anchor={anchor} open={open} className="reader-action-layer"
          placement={message.isSend ? 'bottom-end' : 'bottom-start'} role="group" aria-label="消息操作">
            <div className="reader-actions" ref={controls} onClick={event => event.stopPropagation()}>
              <StarAction
                marked={marked}
                disabled={!annotationsReady}
                title={annotationsReady ? (marked ? '取消标记' : '标记这条消息') : '注解通道不可用（annotations:mutate 未接线），标记不会保存'}
                onToggle={() => onToggleMark(message)}
              />
              {(!locked || revealed) && <CopyAction message={message} onCopy={onCopy} />}
              {!centered && actions.onToggleLock ? (
                <button
                  type="button"
                  className="icon-btn-ghost"
                  title={locked ? '解除锁定' : '锁定这条消息：AI、导出、搜索和外部工具都将读不到它'}
                  aria-label={locked ? '解除锁定' : '锁定这条消息'}
                  onClick={() => { setOpen(false); setRevealed(false); actions.onToggleLock?.(message) }}
                >
                  {locked ? <LockOpen size={13} /> : <Lock size={13} />}
                </button>
              ) : null}
              {!centered && actions.onReferences ? <button type="button" className="icon-btn-ghost" title="查看引用此消息的消息" aria-label="查看引用此消息的消息" onClick={() => { setOpen(false); actions.onReferences?.(message) }}><MessageSquareQuote size={13} /></button> : null}
              {!centered && (
                <NoteAction
                  disabled={!annotationsReady}
                  note={note}
                  onSave={(value) => { onEditNote(message, value); setOpen(false) }}
                />
              )}
            </div>
        </FloatingLayer>
      </div>
    </div>
  )
})

/** 备注编辑：一个内联输入，保存时回传（空串 = 删除备注）。 */
function NoteAction({
  note,
  onSave,
  disabled,
}: {
  note: string
  onSave: (value: string) => void
  disabled: boolean
}) {
  return (
    <form
      className="reader-note-form"
      onSubmit={(event) => {
        event.preventDefault()
        const input = event.currentTarget.elements.namedItem('note') as HTMLInputElement | null
        onSave((input?.value || '').trim())
      }}
    >
      <input
        className="reader-note-input"
        name="note"
        defaultValue={note}
        placeholder={disabled ? '注解通道不可用' : '备注（回车保存）'}
        disabled={disabled}
        title={disabled ? 'annotations:mutate 未接线，备注无法保存' : '备注保存在本机，不写入微信数据'}
      />
    </form>
  )
}
