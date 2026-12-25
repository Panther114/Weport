import { pushToast } from '../ui/ToastStack'
import { useEffect, useState } from 'react'
import { Sparkles } from 'lucide-react'
import { useLiveTask } from '../../hooks/useLiveTask'
import { LIVE_TASK } from '../../utils/liveTask'
import type { LocalEmbeddingConfig } from '../../../electron/services/semanticIndex'
import type { QueryParams } from './searchQuery'
import '../v13Controls.css'
import './semanticSearch.css'

const DEFAULT_CONFIG: LocalEmbeddingConfig = { enabled: false, endpoint: 'http://127.0.0.1:5083/v1/embeddings', model: '', revision: '' }
export default function SemanticSearchControls({ settings, onSettings, mode, onModeChange, scope, coverage, canBuild, onChanged }: {
  settings?: boolean; onSettings?: () => void
  mode: NonNullable<QueryParams['retrieval']>
  onModeChange: (mode: NonNullable<QueryParams['retrieval']>) => void
  scope?: SearchScope; coverage?: SearchCoverage; canBuild: boolean; onChanged: () => void
}) {
  const [config, setConfig] = useState(DEFAULT_CONFIG)
  const [saved, setSaved] = useState(DEFAULT_CONFIG)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const task = useLiveTask(LIVE_TASK.searchIndex)
  useEffect(() => {
    let alive = true
    void window.electronAPI.search.semanticConfig().then(value => {
      if (!alive) return
      setConfig(value)
      setSaved(value)
      // On returning from Settings the preserved query may request a disabled model.
      if (!settings && !value.enabled && mode !== 'lexical') onModeChange('lexical')
    })
      .catch(() => { if (alive) setError('本地语义配置暂不可用') })
    return () => { alive = false }
  }, [])
  const dirty = JSON.stringify(config) !== JSON.stringify(saved)
  const semantic = coverage?.semantic
  const patch = (value: Partial<LocalEmbeddingConfig>) => setConfig(previous => ({ ...previous, ...value }))
  return <div className="sp-semantic v13-controls" data-settings={settings ? 'true' : undefined}>
    {!settings && (saved.enabled || mode !== 'lexical') && <div className="sp-semantic-row">
      <span className="sp-semantic-label">搜索方式</span>
      <div className="seg" role="group" aria-label="搜索方式">
        {([['lexical', '关键词'], ['hybrid', '关键词和语义'], ['semantic', '语义']] as const).map(([value, label]) =>
          <button key={value} type="button" data-active={mode === value} aria-pressed={mode === value}
            disabled={value !== 'lexical' && !saved.enabled} onClick={() => onModeChange(value)}>{label}</button>)}
      </div>
      {mode !== 'lexical' ? <span className="sp-semantic-hint">结果按意思匹配，请核对原文</span> : null}
    </div>}
    {settings ? <>
      <div className="panel-head"><h2><Sparkles size={15} />语义搜索</h2></div>
      <p>使用本机的模型服务，按意思而不只是字面搜索消息。模型需要自行准备，每次最多处理 10,000 条消息。</p>
      <label className="sp-semantic-enable"><input type="checkbox" checked={config.enabled} onChange={event => patch({ enabled: event.target.checked })} />允许本机模型读取消息内容</label>
      <div className="sp-semantic-presets">
        <span className="sp-semantic-label">前缀预设</span>
        <div className="seg" role="group" aria-label="前缀预设">
          {([
            ['query: ', 'E5 · 聊天'],
            ['passage: ', 'E5 · 问答'],
          ] as const).map(([passagePrefix, label]) => {
            const active = config.queryPrefix === 'query: ' && config.passagePrefix === passagePrefix
            return <button type="button" key={passagePrefix} aria-pressed={active} data-active={active} disabled={saving}
              onClick={() => patch({ queryPrefix: 'query: ', passagePrefix })}>{label}</button>
          })}
        </div>
      </div>
      <p>E5 系列模型需要填写前缀。更改账号、模型或前缀后需要重建索引。</p>
      <div className="sp-semantic-fields">
        <label>本机服务地址<input value={config.endpoint} placeholder="http://127.0.0.1:5083/v1/embeddings" onChange={event => patch({ endpoint: event.target.value })} /></label>
        <label>模型名称<input value={config.model} placeholder="Xenova/multilingual-e5-small" onChange={event => patch({ model: event.target.value })} /></label>
        <label>模型版本<input value={config.revision} placeholder="例如：v1" onChange={event => patch({ revision: event.target.value })} /></label>
        <label>查询前缀<input value={config.queryPrefix || ''} placeholder="query: " onChange={event => patch({ queryPrefix: event.target.value })} /></label>
        <label>正文前缀<input value={config.passagePrefix || ''} placeholder="passage: " onChange={event => patch({ passagePrefix: event.target.value })} /></label>
      </div>
      <div className="sp-semantic-actions">
      <button className="secondary-btn" type="button" disabled={saving || task.status === 'running' || !dirty} onClick={() => {
        setSaving(true); setError('')
        void window.electronAPI.search.saveSemanticConfig(config).then(value => {
          setSaved(value); setConfig(value); pushToast('ok', '已保存语义搜索设置'); if (!value.enabled) onModeChange('lexical'); onChanged()
        }).catch(() => setError('配置保存失败，请检查本机地址、模型名称和版本')).finally(() => setSaving(false))
      }}>保存</button>
      </div>
    </> : <div className="sp-semantic-actions">
      <button type="button" className="ui-link" onClick={onSettings}>语义搜索设置</button>
      {task.status === 'running' && <span role="status">{task.message} · {Math.round(task.progress)}%</span>}
      {saved.enabled && <button className="secondary-btn" type="button" disabled={!canBuild || !saved.enabled || dirty || saving || task.status === 'running'} onClick={() => {
        setError('')
        void window.electronAPI.search.buildSemantic({ scope }).then(onChanged)
          .catch(() => setError('语义索引启动失败，请检查本机模型服务和当前账号索引'))
      }}>建立语义索引</button>}
      </div>}
    {error ? <p className="sp-semantic-warning" role="alert">{error}</p> : null}
    {semantic ? <p className={semantic.error || semantic.truncated ? 'sp-semantic-warning' : 'sp-semantic-hint'} role="status">
      {semantic.error ? '语义搜索不可用，已改用关键词搜索。' :
        `语义索引 ${semantic.indexedDocuments.toLocaleString()} 条${semantic.truncated ? ' · 部分内容未读取' : ''}`}
    </p> : null}
  </div>
}
