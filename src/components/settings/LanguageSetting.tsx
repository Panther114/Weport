import { useEffect, useState } from 'react'
import { Languages } from 'lucide-react'
import { switchLanguage } from '../../i18n/boot'

/** Kept in step with `UI_LANGUAGES` in `src/i18n/runtime.ts` (that module loads lazily). */
const OPTIONS: Array<{ id: string; label: string; machine: boolean }> = [
  { id: 'zh-CN', label: '简体中文', machine: false },
  { id: 'en', label: 'English', machine: false },
  { id: 'zh-TW', label: '繁體中文', machine: true },
  { id: 'ja', label: '日本語', machine: true },
  { id: 'ko', label: '한국어', machine: true },
  { id: 'es', label: 'Español', machine: true },
  { id: 'fr', label: 'Français', machine: true },
  { id: 'de', label: 'Deutsch', machine: true },
  { id: 'ru', label: 'Русский', machine: true },
]

/** 设置 → 通用 → 界面语言（v1.3.5）。切换立即生效，不需要重启。 */
export default function LanguageSetting() {
  const [language, setLanguage] = useState('zh-CN')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void Promise.resolve(window.electronAPI.config.get('language')).then((value) => {
      const id = String(value || 'zh-CN')
      setLanguage(OPTIONS.some((option) => option.id === id) ? id : 'zh-CN')
    })
  }, [])

  const choose = async (id: string) => {
    setBusy(true)
    setError('')
    try {
      await window.electronAPI.config.set('language', id)
      setLanguage(id)
      if (!(await switchLanguage(id))) setError('这个语言的翻译文件缺失，界面保持中文。')
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const machine = OPTIONS.find((option) => option.id === language)?.machine
  return (
    <div className="setting-row">
      <div className="setting-label">
        <Languages size={14} />
        <div>
          <strong>界面语言{language !== 'en' && <span translate="no"> · Language</span>}</strong>
          <span className="hint">
            {machine ? '这个语言的界面文字为机器翻译。聊天内容不会被翻译。' : '只改变界面文字，聊天内容不会被翻译。'}
          </span>
          {error ? <span className="hint" role="alert">{error}</span> : null}
        </div>
      </div>
      <select
        className="path-input language-select"
        translate="no"
        aria-label="界面语言"
        value={language}
        disabled={busy}
        onChange={(event) => void choose(event.target.value)}
      >
        {OPTIONS.map((option) => (
          <option key={option.id} value={option.id}>{option.label}</option>
        ))}
      </select>
    </div>
  )
}
