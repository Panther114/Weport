import { useState } from 'react'
import './connectionCapability.css'

const PLATFORM_LABEL: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
const SCAN_STATUS_LABEL: Record<string, string> = {
  verified: '已认证',
  pass: '已通过',
  fail: '未通过',
  missing: '未认证',
  unknown: '未知',
}

export default function ConnectionCapabilityPanel() {
  const [report, setReport] = useState<KeyHealthReport | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inspect = async () => {
    setBusy(true); setError('')
    try { setReport(await window.electronAPI.keyHealth.get()) } catch (err) { setError(String((err as Error).message || err)) } finally { setBusy(false) }
  }
  const c = report?.capabilities
  return <section className="dx-monitor dx-capability" aria-label="连接检查">
    <div className="dx-monitor-head">
      <div><h3>连接检查</h3><p>分别检查数据库、媒体文件和实时通知。能打开一个数据库，并不代表全部聊天记录都可读。</p></div>
      <button type="button" className="ghost-btn compact" disabled={busy} onClick={() => void inspect()}>{busy ? '正在校验…' : '检查账号能力'}</button>
    </div>
    {error ? <p className="dx-capability-error" role="alert">{error}</p> : null}
    {c ? <div className="dx-capability-body">
      <p>当前平台：{PLATFORM_LABEL[c.platform] || c.platform}。已保存的密钥：{c.existingKey.complete ? '逐库校验完整，连接仍需实际打开数据库验证' : '尚不完整'}。</p>
      <p>免登录读取暂不可用。请使用登录时自动获取，或手动填写密钥。</p>
      {c.scan.missing.length ? <details><summary>免登录读取未完成的数据库</summary><ul>{c.scan.missing.map(row => <li key={row.id}>{row.id} · {SCAN_STATUS_LABEL[row.status] || row.status}</li>)}</ul></details> : null}
      <p>媒体密钥：{c.media.authenticated}/{c.media.required}；本地附件是否下载尚未检查。只读快照不提供实时通知或源库写入。</p>
      <p>实时通知：{c.liveNotifications === 'original-key-eligible-not-verified' ? '实时通知尚待验证。macOS/Linux 的密钥获取、导出和通知需在对应设备上测试。' : '不可用。'}</p>
    </div> : report ? <p className="dx-capability-body">当前运行版本尚未提供能力报告。</p> : null}
  </section>
}
