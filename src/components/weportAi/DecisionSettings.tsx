import { useEffect, useState } from 'react'
import { Check, ListFilter } from 'lucide-react'
import type { DecisionSettings, DecisionStatus } from '../../../electron/services/decision/decisionCredentials'
import type { ProviderProfileSummary } from './aiPanelTypes'

function fromStatus(status: DecisionStatus): DecisionSettings {
  if (status.mode === 'profile') return { mode: 'profile', profileId: status.profileId!, model: status.model }
  if (status.mode === 'native') return { mode: 'native', endpoint: status.endpoint!, model: status.model }
  return { mode: 'auto' }
}

export function useDecisionSettings(profiles: ProviderProfileSummary[]) {
  const [status, setStatus] = useState<DecisionStatus>()
  const [draft, setDraft] = useState<DecisionSettings>({ mode: 'auto' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const api = window.electronAPI.decision
  useEffect(() => {
    let active = true
    api.status().then(value => {
      if (active) { setStatus(value); setDraft(fromStatus(value)) }
    }).catch(() => { if (active) setError('无法读取决策模型配置') })
    return () => { active = false }
  }, [api])

  const change = (value: DecisionSettings) => {
    setSaved(false)
    setError('')
    setDraft(value)
  }
  const dirty = status && JSON.stringify(draft) !== JSON.stringify(fromStatus(status))
  const profile = draft.mode === 'profile' ? profiles.find(p => p.id === draft.profileId) : undefined
  const models = Array.from(new Set([profile?.model, ...profile?.discovery?.models || []].filter(Boolean)))
  const missing = draft.mode === 'profile' && !profile
  const keepKey = draft.mode === 'native' && status?.hasKey && status.endpoint === draft.endpoint
  async function save() {
    if (busy) return false
    if (!dirty) return true
    setBusy(true)
    try {
      const next = await api.configure(draft)
      setStatus(next)
      setDraft(fromStatus(next))
      setSaved(true)
      setError('')
      window.dispatchEvent(new Event('decision-settings-changed'))
      return true
    } catch (failure) {
      setError(String((failure as Error).message || failure).replace(/^.*Error: /, ''))
      return false
    } finally { setBusy(false) }
  }

  const section = (
    <section className="ai-settings-section ai-decision-settings" aria-label="决策模型">
      <div className="ai-settings-sec-head">
        <ListFilter size={14} />决策模型
        <button type="button" className="secondary-btn ai-sec-action" disabled={!dirty || busy || missing} onClick={() => void save()}>
          {saved && <Check size={13} />}{saved ? '已保存' : busy ? '保存中…' : '保存决策模型'}
        </button>
      </div>
      <p className="ai-settings-hint">用于 WeportAI 消息判断和朋友圈图片筛选，独立于对话模型。筛选图片需要模型支持图片输入。</p>
      <fieldset className="ai-decision-fields" disabled={!status || busy}>
        <div className="field">
          <label htmlFor="decision-provider">决策服务</label>
          <select className="path-input" id="decision-provider" value={draft.mode === 'profile' ? draft.profileId : draft.mode}
            onChange={event => {
              const id = event.target.value
              const item = profiles.find(p => p.id === id)
              if (item) change({ mode: 'profile', profileId: item.id, model: status?.profileId === id ? status.model : item.model })
              else if (id === 'native') change(status?.mode === 'native' ? fromStatus(status) : { mode: 'native', endpoint: '', model: '' })
              else change({ mode: 'auto' })
            }}>
            <option value="auto">OpenCode（自动）</option>
            {missing && <option value={draft.mode === 'profile' ? draft.profileId : ''} disabled>服务已移除</option>}
            {profiles.map(p => <option key={p.id} value={p.id} translate="no">{p.name}</option>)}
            <option value="native">自定义 System One 接口</option>
          </select>
        </div>
        {draft.mode === 'auto' ? (
          <p className="ai-settings-hint">优先使用 OpenCode 密钥调用 jev-1.16，无密钥或服务不可用时改用 jev-1.13-free。</p>
        ) : (
          <div className="field">
            <label htmlFor="decision-model">模型 ID</label>
            <input id="decision-model" className="path-input" value={draft.model} list="decision-model-ids"
              placeholder="选择或输入模型 ID" spellCheck={false} maxLength={200} onChange={e => change({ ...draft, model: e.target.value })} />
            <datalist id="decision-model-ids">{models.map(model => <option value={model} key={model} />)}</datalist>
          </div>
        )}
        {draft.mode === 'native' && <>
          <div className="field">
            <label htmlFor="decision-url">完整接口地址</label>
            <input id="decision-url" type="url" className="path-input" placeholder="https://example.com/v1/systemone" value={draft.endpoint}
              onChange={e => change({ ...draft, endpoint: e.target.value, apiKey: undefined })} />
          </div>
          <div className="field">
            <label htmlFor="decision-key">API 密钥</label>
            <input id="decision-key" className="path-input" type="password" autoComplete="off" value={draft.apiKey ?? ''}
              placeholder={keepKey ? '已保存，留空保持不变' : '无需密钥时可留空'}
              onChange={e => change({ ...draft, apiKey: e.target.value || undefined })} />
          </div>
        </>}
      </fieldset>
      {draft.mode !== 'auto' && <p className="ai-settings-hint">
        {draft.mode === 'profile' ? '使用所选服务的地址和密钥。模型须能返回 JSON。' : '仅支持 System One 格式的决策请求。更换地址后需重新填写密钥。'}
        调用失败时不会切换服务。
      </p>}
      {(error || missing) && <div role="alert" className="ai-profile-error">{error || '决策服务已移除，请重新选择。'}</div>}
    </section>
  )
  return { section, save }
}
