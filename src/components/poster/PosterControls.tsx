import { useCallback, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ShieldCheck } from 'lucide-react'
import { ColorPicker } from '../settings/ColorPicker'
import { useEscape } from '../../utils/useEscape'
import type { PosterOptions, PosterTemplateId, RedactionKind, RedactionStrength } from './posterTypes.ts'
import { POSTER_TEMPLATES } from './posterTemplates.ts'
import { REDACTION_LABELS, summarizeMatches, type RedactionMatch } from './posterRedaction.ts'

/** 版式选择。 */
export function PosterTemplatePicker({
    options,
    onApply,
}: {
    options: PosterOptions
    onApply: (id: PosterTemplateId) => void
}) {
    return (
        <div className="poster-template-chooser" role="group" aria-label="版式">
            <div className="poster-template-grid">
                {POSTER_TEMPLATES.map((template) => (
                    <button
                        key={template.id}
                        type="button"
                        className="poster-template-card"
                        data-active={template.id === options.template}
                        aria-pressed={template.id === options.template}
                        onClick={() => onApply(template.id)}
                    >
                        <span className="poster-thumb" data-shape={template.preview} aria-hidden="true">
                            <i />
                            <i />
                            <i />
                            <i />
                            <i />
                            <i />
                            <i />
                            <i />
                            <i />
                        </span>
                        <b>{template.name}</b>
                        <span>{template.hint}</span>
                    </button>
                ))}
            </div>
        </div>
    )
}

const STRENGTHS: Array<{ id: RedactionStrength; label: string; hint: string }> = [
    { id: 'light', label: '部分', hint: '只遮住中间部分' },
    { id: 'normal', label: '标准', hint: '只保留首尾各一个字符' },
    { id: 'strong', label: '全部', hint: '全部遮住' },
]

const KIND_ORDER: RedactionKind[] = ['phone', 'wxid', 'idcard', 'bankcard', 'email', 'address', 'code', 'name']

/**
 * 打码面板。
 *
 * **关掉要一次明确确认**（§4 硬要求）：打码是"默认开、关掉要负责"的功能，所以
 * 关闭走一个真正的模态确认（`role="dialog" aria-modal`，`createPortal` 到 body），
 * 而不是一个静默的开关。确认之后本次会话内不再重复询问（状态留在页面里）。
 */
export function PosterRedactionPanel({
    options,
    onChange,
    matches,
    confirmRequired,
    onConfirmDisable,
}: {
    options: PosterOptions
    onChange: (patch: Partial<PosterOptions['redaction']>) => void
    /** 当前预览里真实命中的打码（**证据**：预览里到底涂了什么） */
    matches: RedactionMatch[]
    /** 关闭时需要确认（第一次关闭时由页面置 true） */
    confirmRequired: boolean
    onConfirmDisable: () => void
}) {
    const [confirmOpen, setConfirmOpen] = useState(false)
    const { enabled, strength, kinds } = options.redaction
    const summary = summarizeMatches(matches)

    const requestDisable = useCallback(() => {
        if (confirmRequired) setConfirmOpen(true)
        else onChange({ enabled: false })
    }, [confirmRequired, onChange])

    const toggleKind = (kind: RedactionKind) => {
        const next = kinds.includes(kind) ? kinds.filter((k) => k !== kind) : [...kinds, kind]
        onChange({ kinds: KIND_ORDER.filter((k) => next.includes(k)) })
    }

    return (
        <div className="poster-form">
            <label className="check-row">
                <input type="checkbox" checked={enabled} onChange={() => (enabled ? requestDisable() : onChange({ enabled: true }))} />
                自动遮住文字中的隐私信息
            </label>

            <div className="poster-line" role="group" aria-label="遮挡内容">
                <span>遮挡内容</span>
                <div className="poster-kind-chips">
                    {KIND_ORDER.map((kind) => (
                        <button key={kind} type="button" className="chip" data-active={enabled && kinds.includes(kind)} aria-pressed={kinds.includes(kind)} disabled={!enabled} onClick={() => toggleKind(kind)}>
                            {REDACTION_LABELS[kind]}
                        </button>
                    ))}
                </div>
            </div>

            <div className="poster-line" role="group" aria-label="遮挡方式">
                <span>遮挡方式</span>
                <div className="ui-segmented">
                    {STRENGTHS.map((item) => (
                        <button key={item.id} type="button" aria-pressed={strength === item.id} title={item.hint} disabled={!enabled} onClick={() => onChange({ strength: item.id })}>
                            {item.label}
                        </button>
                    ))}
                </div>
            </div>

            <div className="poster-mask-strip" data-enabled={enabled} role="status">
                {enabled ? <ShieldCheck size={14} /> : <AlertTriangle size={14} />}
                {!enabled ? '自动打码已关闭，导出的图片会显示原始号码与昵称。'
                    : summary.length > 0 ? `已遮挡 ${matches.length} 处：${summary.map((item) => `${item.label} ${item.count}`).join('、')}`
                        : '当前内容中没有需要遮挡的信息。'}
            </div>

            {confirmOpen
                ? createPortal(
                      <ConfirmDisableRedaction
                          onCancel={() => setConfirmOpen(false)}
                          onConfirm={() => {
                              setConfirmOpen(false)
                              onConfirmDisable()
                              onChange({ enabled: false })
                          }}
                      />,
                      document.body
                  )
                : null}
        </div>
    )
}

function ConfirmDisableRedaction({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
    const titleId = 'poster-redaction-disable-title'
    useEscape(onCancel)
    return (
        <div className="modal-backdrop" onClick={onCancel}>
            <div className="modal danger" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
                <h3 id={titleId}>关闭自动打码？</h3>
                <p className="v09-sub">
                    关闭后，手机号、微信号、身份证号、银行卡号、邮箱、地址、验证码与昵称会原样显示在导出的图片中。
                </p>
                <div className="modal-actions">
                    <button type="button" className="ghost-btn" onClick={onCancel}>
                        保持开启
                    </button>
                    <button type="button" className="danger-btn" onClick={onConfirm}>
                        确认关闭
                    </button>
                </div>
            </div>
        </div>
    )
}

/** 标题、配色、字号与显示内容（取色器复用设置页的 `ColorPicker`，同样是浮层）。 */
export function PosterStylePanel({ options, onChange }: { options: PosterOptions; onChange: (patch: Partial<PosterOptions>) => void }) {
    const toggles = [
        ['showBubble', '聊天气泡'], ['showAvatar', '头像'], ['showTimestamp', '发送时间'], ['showWatermark', 'Weport 标记'],
    ] as const
    return (
        <>
            <label className="poster-line">
                <span>标题</span>
                <input id="poster-title-text" type="text" className="ui-input" value={options.title} placeholder="默认使用聊天名称" maxLength={40} onChange={(event) => onChange({ title: event.target.value })} />
            </label>
            <label className="poster-line">
                <span>页脚</span>
                <input id="poster-footer-text" type="text" className="ui-input" value={options.footer} placeholder="例如：2026 年春节" maxLength={60} onChange={(event) => onChange({ footer: event.target.value })} />
            </label>
            <div className="poster-line" role="group" aria-label="背景">
                <span>背景</span>
                <div className="ui-segmented">
                    {(['dark', 'light'] as const).map((theme) => (
                        <button key={theme} type="button" aria-pressed={options.theme === theme} onClick={() => onChange({ theme })}>
                            {theme === 'dark' ? '深色' : '浅色'}
                        </button>
                    ))}
                </div>
            </div>
            <div className="poster-line">
                <span>主色</span>
                <ColorPicker value={options.accent} label="海报主色" onChange={(hex) => onChange({ accent: hex })} />
            </div>
            <label className="poster-line">
                <span>字号</span>
                <span className="poster-range">
                    <input id="poster-font-scale" type="range" min={80} max={160} step={2} value={Math.round(options.fontScale * 100)} aria-label="字号" onChange={(event) => onChange({ fontScale: Number(event.target.value) / 100 })} />
                    <output>{Math.round(options.fontScale * 100)}%</output>
                </span>
            </label>
            <div className="poster-line" role="group" aria-label="显示内容">
                <span>显示</span>
                <div className="poster-checks">
                    {toggles.map(([key, label]) => (
                        <label key={key} className="check-row">
                            <input type="checkbox" checked={options[key]} onChange={(event) => onChange({ [key]: event.target.checked })} />
                            {label}
                        </label>
                    ))}
                </div>
            </div>
        </>
    )
}
