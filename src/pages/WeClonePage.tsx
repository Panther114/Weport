import { pushToast } from '../components/ui/ToastStack'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  HardDrive,
  ArrowRight,
  CheckCircle2,
  Fingerprint,
  Info,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react'
import { EmptyState } from '../components/EmptyState'
import WeCloneProgress from '../components/weclone/WeCloneProgress'
import WeCloneCard from '../components/weclone/WeCloneCard'
import WeCloneModelCard from '../components/weclone/WeCloneModelCard'
import WeCloneChatDrawer from '../components/weclone/WeCloneChatDrawer'
import WeCloneSettingsPanel from '../components/weclone/WeCloneSettingsPanel'
import { useLiveTask } from '../hooks/useLiveTask'
import { LIVE_TASK, liveTask } from '../utils/liveTask'
import type { WeCloneListItem, WeCloneProgressInfo } from '../types/weclone'

type WeCloneSection = 'manage' | 'create'

/**
 * 上次停留的分区 —— **模块级**，活得比这个页面久。
 *
 * 页面是条件渲染的：切到「导出数据」再切回来，整个组件重新挂载，
 * `useState('hub')` 会把用户扔回入口页。用户看到的是"我刚才在生成，回来
 * 怎么变回首页了"。修法有两层：
 *
 *   1. 记住上次的分区，回来还在原来那一屏；
 *   2. **有任务在跑时优先回到 create** —— 生成进度长在那个分区上，
 *      把用户送回 manage/hub 等于让他自己再点一次才能看见进度。
 *      "切走再回来还得重新找一遍进度"正是用户报的那件事。
 */
let lastSection: WeCloneSection = 'manage'

export default function WeClonePage() {
  const api = window.electronAPI

  // ---------------------------------------------------------------- 分区导航
  //
  // 初值不能直接写 'hub'：这个组件在切页时会被卸载重建，固定初值等于每次
  // 回来都把用户扔回入口页。有生成任务在跑时更要直接落到 create ——
  // 那是唯一能看到进度的地方。
  const [section, setSection] = useState<WeCloneSection>(() => {
    const task = liveTask(LIVE_TASK.wecloneGenerate).getState()
    if (task.status === 'running') return 'create'
    return lastSection
  })

  /** 切分区时同时记到模块变量里，供下次挂载恢复 */
  const gotoSection = useCallback((next: WeCloneSection) => {
    lastSection = next
    setSection(next)
  }, [])

  // ---------------------------------------------------------------- 列表 / 状态
  const [clones, setClones] = useState<WeCloneListItem[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [remoteError, setRemoteError] = useState('')

  // ---------------------------------------------------------------- 生成流程
  //
  // 进度**不放在这个页面的 state 里**。
  //
  // 用户报的问题：生成克隆时切到别的面板，再切回来就什么都看不到了 —— 页面被
  // 卸载，`generating` / `progress` / `logs` 一起消失，而主进程还在跑。更狠的是
  // 托盘隐藏会销毁整个窗口。
  //
  // 现在进度活在模块级 store（`utils/liveTask.ts`，由 `main.tsx` 在启动时接线）
  // 里，这个组件只是它的一个视图：切回来时读到的就是最新值，窗口重建后
  // `task:status` 快照还会把日志和开始时间一起补回来。
  const generateTask = useLiveTask(LIVE_TASK.wecloneGenerate)
  const generating = generateTask.status === 'running'
  /**
   * 终态文案认 **store 的 status**，不认主进程的 stage。
   *
   * 主进程两个方向都用 `stage: 'done'` 收尾（成功是"克隆已生成"，失败是
   * "生成失败：…"），所以只按 stage 判会把**一次失败显示成「生成完成」**——
   * 实测撞上过：卡在 relationships.md 之后报"生成完成"，而磁盘上的 metadata
   * 还是上一版的。status 是渲染层与主进程各自显式写入的终态，它没有歧义。
   */
  const taskStatus = generateTask.status
  /**
   * 用户点了「收起」的那一轮（用它的 startedAt 标识）。
   *
   * 收起的判断必须写在**任务轮次**上而不是一个布尔值：布尔值在页面卸载时丢掉，
   * 切回来就会把用户已经收起的面板又弹出来；而"这一轮被收起过"是可以从
   * startedAt 复原的。
   */
  const dismissedTaskId = useRef<number | undefined>(undefined)
  /** 收起/展开是纯 UI 动作，用一个计数器强制重算（可见性由上面的 ref 决定） */
  const [, setPanelTick] = useState(0)
  const panelOpen = generating || dismissedTaskId.current !== generateTask.startedAt
  const progress: WeCloneProgressInfo | null =
    generateTask.status === 'idle'
      ? null
      : {
          stage: (generateTask.stage as WeCloneProgressInfo['stage']) || 'scan',
          progress: generateTask.progress,
          message: generateTask.message,
        }
  const logs = generateTask.logs
  /** 对话抽屉的目标分身：非空即打开 */
  const [chatTarget, setChatTarget] = useState<WeCloneListItem | null>(null)
  /** 设置的编辑目标：非空即打开 */
  const [settingsTarget, setSettingsTarget] = useState<WeCloneListItem | null>(null)
  /** 渲染侧取消句柄：中止本地 UI 状态跟踪（真正的取消走 weclone.cancel IPC） */
  const abortRef = useRef<AbortController | null>(null)

  // ---------------------------------------------------------------- 删除确认
  const [confirmDelete, setConfirmDelete] = useState<WeCloneListItem | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)

  // ---------------------------------------------------------------- 生成选项
  /**
   * 导出时是否做敏感信息脱敏。**默认开**，并且存在配置里 —— 勾了之后再切页面
   * 回来，勾选状态不该自己变回默认。
   */
  const [redact, setRedact] = useState(true)
  useEffect(() => {
    void (async () => {
      try {
        const result = await api.weclone.getRedact()
        if (result.success) setRedact(result.redact !== false)
      } catch { /* 读不到就用默认（开） */ }
    })()
  }, [api])

  const toggleRedact = useCallback(
    (next: boolean) => {
      setRedact(next)
      void api.weclone.setRedact(next).catch(() => undefined)
    },
    [api]
  )

  // ---------------------------------------------------------------- 数据加载
  const refreshList = useCallback(async () => {
    try {
      const result = await api.weclone.list()
      if (result.success) {
        setClones(result.clones || [])
        setRemoteError(String(result.error || ''))
      } else {
        pushToast('err', '克隆列表加载失败', result.error)
      }
    } catch (e) {
      pushToast('err', '克隆列表加载失败', String(e))
    } finally {
      setListLoading(false)
    }
  }, [api, pushToast])

  // 列表首次加载（仅挂载一次）。
  //
  // 进度**不订阅**：订阅在 `utils/liveTaskWiring.ts` 里、由 main.tsx 启动时装好，
  // 所以这里不再需要 useEffect 去接 IPC —— 也正因为如此，卸载这个页面不会
  // 打断任何东西。
  useEffect(() => {
    void refreshList()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * 生成一结束就重读列表。
   *
   * 为什么不能只靠 `handleGenerate` 成功分支里那句 `refreshList()`：那句话只有在
   * **发起生成的那个组件实例还活着**时才跑得掉。用户切走过、或者这一轮是被全局
   * 任务条感知到的，列表就会停在生成之前的那条记录上 —— 卡片上显示的是上一版的
   * 段数/token/时间，而点「行为」保存又会因为 clone id 已经换了而报「找不到该克隆」。
   * 实测就是这么翻车的：卡片上是「17 分 54 秒 / 1,044,454 tok」，磁盘上是
   * 「19 分 32 秒 / 1,159,698 tok」，设置改了保存不住。
   *
   * 挂在 store 的状态上就没有这个前提 —— 谁先发现任务结束都无所谓。
   */
  useEffect(() => {
    if (generateTask.status === 'done') void refreshList()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generateTask.status])

  // ---------------------------------------------------------------- 派生统计
  const totalClones = clones.length
  const [models, setModels] = useState('读取模型分配…')
  useEffect(() => {
    void api.ai.getConsumerAssignments().then(({consumers}) => {
      const name = (id: string) => consumers.find(item => item.consumer === id)?.model || '尚未配置'
      setModels(`生成：${name('weclone')} · 对话首选：${name('chat')}`)
    }).catch(() => setModels('模型信息不可用，请在设置中检查服务分配'))
  }, [api, section])

  const handleRefreshAll = useCallback(() => {
    setListLoading(true)
    void refreshList()
  }, [refreshList])

  // ---------------------------------------------------------------- 一键生成
  const handleGenerate = useCallback(async () => {
    if (generating) return

    // 前置检查 1：数据目录 / 账号 / 密钥（与连接页 allReady 同口径）
    try {
      const [dbPath, decryptKey, myWxid] = await Promise.all([
        api.config.get('dbPath'),
        api.config.get('decryptKey'),
        api.config.get('myWxid'),
      ])
      if (!String(dbPath || '').trim() || String(decryptKey || '').trim().length !== 64 || !String(myWxid || '').trim()) {
        pushToast('err', '请先完成“连接微信”配置', '需要数据目录、账号与 64 位解密密钥就绪后才能扫描聊天记录')
        return
      }
    } catch { /* 主进程不可用时让服务端报错 */ }

    // 前置检查 2：AI 服务配置
    try {
      const { consumers, profiles } = await api.ai.getConsumerAssignments()
      const generation = consumers.find(row => row.consumer === 'weclone')
      if (!generation?.model || !profiles.some(row => row.id === generation.profileId && row.hasApiKey)) {
        pushToast('err', '请先配置 AI 服务', '请前往“设置 → AI 服务”添加可用的模型。')
        return
      }
    } catch { /* 忽略预检失败，由主进程兜底报错 */ }

    const ctrl = new AbortController()
    abortRef.current = ctrl
    dismissedTaskId.current = undefined
    // 唯一的进度起点：写进模块级 store，这个页面卸载也不会丢
    liveTask(LIVE_TASK.wecloneGenerate).start('正在检查配置…')

    try {
      const result = await api.weclone.generate({ redact })
      const task = liveTask(LIVE_TASK.wecloneGenerate)
      if (result.success) {
        pushToast('ok', 'WeClone 已生成', '可以开始对话了', 7000)
        task.update({ status: 'done', progress: 100, message: '生成完成' })
        void refreshList()
      } else if (result.aborted) {
        pushToast('info', '已取消生成')
        task.update({ status: 'aborted', message: '已取消' })
      } else {
        const msg = String(result.error || '未知错误')
        task.update({ status: 'failed', message: msg, error: msg })
        if (msg.includes('未配置 AI')) {
          pushToast('err', '请先配置 AI 服务', msg, 9000)
        } else {
          pushToast('err', '克隆生成失败', msg, 10000)
        }
      }
    } catch (e) {
      const msg = String(e)
      liveTask(LIVE_TASK.wecloneGenerate).update({ status: 'failed', message: msg, error: msg })
      pushToast('err', '克隆生成失败', msg, 10000)
    } finally {
      abortRef.current = null
    }
  }, [api, generating, pushToast, refreshList, redact])

  const handleCancelGenerate = useCallback(async () => {
    abortRef.current?.abort()
    try {
      await api.weclone.cancel()
      pushToast('info', '正在取消生成…')
    } catch { /* noop */ }
  }, [api, pushToast])

  // ---------------------------------------------------------------- 删除
  const handleDelete = useCallback(async () => {
    const target = confirmDelete
    if (!target || deleteBusy) return
    setDeleteBusy(true)
    try {
      const result = await api.weclone.delete(target.id)
      if (result.success) {
        pushToast('ok', '已删除')
        setConfirmDelete(null)
        void refreshList()
      } else {
        pushToast('err', '删除失败', result.error)
      }
    } catch (e) {
      pushToast('err', '删除失败', String(e))
    } finally {
      setDeleteBusy(false)
    }
  }, [api, confirmDelete, deleteBusy, pushToast, refreshList])

  // ---------------------------------------------------------------- 工具栏（manage / create 共用）
  const toolbar = (
    <div className="v09-toolbar">
      <div className="v09-toolbar-title">
        <Fingerprint size={17} />
        <span>{section === 'manage' ? '我的 WeClone' : '新建 WeClone'}</span>
        {section === 'manage' && clones.length > 0 && <span className="v09-sub">{models}</span>}
      </div>
      <div className="v09-actions">
        {section === 'create' ? <button type="button" className="chip" onClick={() => gotoSection('manage')}><ArrowLeft size={14} />返回</button> :
          (generating || clones.length > 0) && <button type="button" className="chip weclone-new" onClick={() => gotoSection('create')}><Sparkles size={14} />{generating ? '查看进度' : '新建 WeClone'}</button>}
      </div>
    </div>
  )

  // 对话抽屉必须挂在**每个**分支上，不能只挂在文件末尾那个 return。
  // 「管理分身」是独立的 early return，之前只把抽屉加到末尾，于是从列表点
  // 「开始对话」永远不会打开任何东西 —— 状态改了，但没有地方渲染它。
  const chatDrawer = chatTarget ? (
    <WeCloneChatDrawer clone={chatTarget} onClose={() => setChatTarget(null)} />
  ) : null

  // ---------------------------------------------------------------- Manage（列表）
  if (section === 'manage') {
    return (
      <div className="v09-page">
        {toolbar}

        {listLoading ? (
          <div className="page-loading">
            <Loader2 size={22} className="spin" />
            <span className="hint">正在加载…</span>
          </div>
        ) : clones.length === 0 ? (
          <div className="v09-panel">
            <EmptyState
              icon={Fingerprint}
              title="还没有 WeClone"
              hint="根据聊天记录生成档案，之后可以与它对话。生成时，聊天内容会发送给所选的 AI 服务。"
            />
            <div className="weclone-empty-cta">
              <button className="primary-btn" type="button" disabled={generating} onClick={() => gotoSection('create')}>
                <Sparkles size={14} />
                新建 WeClone
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="v09-toolbar-sub">
              <h3>全部</h3>
              {totalClones > 0 && <span className="badge">{totalClones}</span>}
              {remoteError && (
                <span className="hint">远端列表获取失败：{remoteError}（仅显示本地档案）</span>
              )}
              <button
                className="ghost-btn compact"
                type="button"
                style={{ marginLeft: 'auto' }}
                disabled={listLoading}
                onClick={handleRefreshAll}
              >
                <RefreshCw size={13} />
                刷新
              </button>
            </div>
            <div className="weclone-grid">
              {clones.map((clone) => (
                <WeCloneCard
                  key={clone.id}
                  clone={clone}
                  onDeleteRequest={(c) => setConfirmDelete(c)}
                  onChat={(c) => setChatTarget(c)}
                  onSettings={(c) => setSettingsTarget(c)}
                />
              ))}
            </div>
            {chatDrawer}
            {settingsTarget && (
              <WeCloneSettingsPanel
                clone={settingsTarget}
                onClose={() => setSettingsTarget(null)}
                onStale={() => {
                  // 这个 clone id 已经不存在（重新生成过克隆）——
                  // 关掉设置、重读列表，让卡片显示的是当前这一版，而不是继续
                  // 让用户在上一版上改设置（改十次十次都会被回滚）。
                  setSettingsTarget(null)
                  pushToast('info', '这个 WeClone 已重新生成', '列表已刷新，请在新的卡片上修改设置', 8000)
                  void refreshList()
                }}
              />
            )}
          </>
        )}

        {/* ---- 删除确认 ---- */}
        {confirmDelete && (
          <div className="wp-overlay" onClick={() => !deleteBusy && setConfirmDelete(null)}>
            <div className="wp-dialog weclone-delete-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
              <div className="wp-dialog-icon danger">
                <Trash2 size={20} />
              </div>
              <h3 className="wp-dialog-title">删除“{confirmDelete.displayName || confirmDelete.id}”？</h3>
              <p className="wp-dialog-desc">
                将删除本机保存的档案，删除后无法恢复。
              </p>
              <div className="wp-dialog-actions">
                <button className="secondary-btn" type="button" disabled={deleteBusy} onClick={() => setConfirmDelete(null)}>
                  取消
                </button>
                <button className="danger-btn" type="button" disabled={deleteBusy} onClick={() => void handleDelete()}>
                  {deleteBusy ? '删除中…' : '确认删除'}
                </button>
              </div>
            </div>
          </div>
        )}

      </div>
    )
  }

  // ---------------------------------------------------------------- Create（生成 + 配置）
  return (
    <div className="v09-page">
      {toolbar}

      <div className="v09-panel weclone-generate">
        <div className="weclone-generate-main">
          <strong>从聊天记录生成</strong>
          <span>
            AI 会阅读全部聊天记录，整理出你的性格、人际关系、经历和说话习惯，之后可以像和你本人一样与它对话。通常需要几分钟到十几分钟。
          </span>
        </div>
      </div>

      {/*
        生成选项。
        脱敏开关放在"开始生成"正下方，因为它改变的是**这一次**生成的产物，
        而不是某个全局偏好 —— 用户点之前就该看见它，而不是事后在设置里翻到。
      */}
      <div className="v09-panel weclone-options">
        <div className="weclone-option-row">
          <label className="weclone-option" data-active={redact}>
            <input
              type="checkbox"
              checked={redact}
              disabled={generating}
              onChange={(e) => toggleRedact(e.target.checked)}
            />
            <span className="weclone-option-main">
              <strong>移除敏感信息（推荐）</strong>
              <span>
                隐去身份证号、手机号、银行卡号、密码和详细住址。
              </span>
            </span>
          </label>
        </div>
        {!redact && (
          <p className="weclone-option-warn">
            <ShieldAlert size={12} />
            <span>
              聊天中的手机号、住址等信息会发送给 AI 服务，并保留在档案中。
            </span>
          </p>
        )}
        <p className="weclone-exp-sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ShieldCheck size={12} />
          <span>
            可以切换页面或最小化窗口，生成会继续进行。
          </span>
        </p>
        <div className="weclone-generate-actions">
          <button
            className="primary-btn weclone-generate-btn"
            type="button"
            disabled={generating}
            onClick={() => void handleGenerate()}
          >
            {generating ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
            {generating ? '生成中…' : '开始生成'}
          </button>
        </div>
      </div>

      {(generating || panelOpen) && (
        <WeCloneProgress
          running={generating}
          progress={progress}
          logs={logs}
          startedAt={generateTask.startedAt}
          status={taskStatus}
          onCancel={() => void handleCancelGenerate()}
          onDismiss={() => {
            // 收起只是隐藏面板，**不取消任务** —— 用户可能只是想去看别的页面。
            // 记住"这一轮被收起过"（用 startedAt 标识轮次）而不是一个布尔值：
            // 布尔值在页面卸载时会丢，切回来就会把已经收起的面板又弹出来。
            dismissedTaskId.current = generateTask.startedAt
            setPanelTick((n) => n + 1)
          }}
        />
      )}

      {/*
        生成完成后的下一步。
        面板只说"完成了"，而用户此刻最想做的事是**去看那个克隆 / 直接开始对话**。
        以前这一步要自己点「返回」再点「管理 WeClone」—— 而生成页的返回按钮在
        页头右上角，跟刚跑完的进度面板隔了整整一屏。
      */}
      {generateTask.status === 'done' && (
        <div className="v09-panel weclone-done-cta">
          <div className="weclone-done-main">
            <CheckCircle2 size={16} />
            <span>
              <strong>已生成。</strong>
              档案已保存在本机，可以开始对话了。
            </span>
          </div>
          <button className="primary-btn" type="button" onClick={() => gotoSection('manage')}>
            查看与对话
            <ArrowRight size={14} />
          </button>
        </div>
      )}

      <div className="v09-panel">
        <div className="v09-panel-head">
          <h3>
            <KeyRound size={15} />
            使用的 AI 服务
          </h3>
        </div>

        <WeCloneModelCard />

        <p className="weclone-exp-sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ShieldCheck size={12} />
          <span>
            档案保存在本机。生成和对话时，相关聊天内容会发送给所选的 AI 服务。
          </span>
        </p>
      </div>

      {chatDrawer}
    </div>
  )
}
