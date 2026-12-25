// Offscreen acceptance for the decision mode in WeportAI and the image export in Moments. Demo profile only.
//   node scripts/verify-decision-ui.mjs            # current dist/ and dist-electron/
//   node scripts/verify-decision-ui.mjs --packaged # release/win-unpacked
import { _electron } from 'playwright-core'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const packaged = process.argv.includes('--packaged')
const profile = mkdtempSync(join(tmpdir(), 'weport-decision-'))
const output = resolve('.ui-probe/decision'); mkdirSync(output, { recursive: true })
const executablePath = packaged ? require('./verify-packaged-native.cjs').resolveLayout(resolve('release')).appExe : require('electron')
const errors = []
let app
try {
  app = await _electron.launch({ executablePath, args: [...(packaged ? [] : ['.']), '--background', '--disable-features=CalculateNativeWinOcclusion', `--user-data-dir=${profile}`],
    env: { ...process.env, WEPORT_UI_DEMO: '1', WEPORT_PROBE_OFFSCREEN: '1', WEPORT_NATIVE_GLASS: '0' }, timeout: 60000 })
  await app.evaluate(async ({ app, BrowserWindow }) => {
    await app.whenReady()
    while (!app.listenerCount('activate')) await new Promise(done => setTimeout(done, 25))
    const { setPosition, showInactive } = BrowserWindow.prototype
    BrowserWindow.prototype.show = BrowserWindow.prototype.showInactive = function () { setPosition.call(this, -4000, 0); showInactive.call(this) }
    BrowserWindow.prototype.focus = function () {}
    app.emit('activate')
  })
  const page = await app.firstWindow()
  // 'activate' can fire before the window exists; show it (offscreen) so it keeps painting.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.showInactive()))
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
  const shot = name => page.screenshot({ path: join(output, `${name}.png`) })
  const overflow = selector => page.locator(selector).evaluate(node => node.scrollWidth - node.clientWidth)
  await page.locator('.rail-item').first().waitFor()
  await app.evaluate(({ ipcMain, BrowserWindow }) => {
    const qa = globalThis.decisionQa = { runs: [], started: null, images: null, tasks: {} }
    const replace = (name, fn) => { ipcMain.removeHandler(name); ipcMain.handle(name, fn) }
    const now = Math.floor(Date.now() / 1000)
    const texts = ['晚饭每人 68，转给我就行', '报名费 200 元，周五前交', '这个月的房租 3500 已经付了，收据我晚点发给你，押金等退租的时候再一起结算，到时候记得提醒我检查水电表', '打车一共 43，先记着', '那本书 59，要不要一起买']
    const hits = Array.from({ length: 60 }, (_, i) => ({ sessionId: 'room@chatroom', sessionName: '周末计划', localId: String(i + 1), serverId: '', createTime: now - i * 5400, sender: i % 3 ? '林小雨' : '我', text: texts[i % 5], score: [0.99, 0.93, 0.71, 0.55, 0.36][i % 5], label: ['金钱往来', '工作学习', undefined][i % 3] }))
    const push = () => BrowserWindow.getAllWindows().forEach(window => window.webContents.send('task:statusChanged', qa.tasks))
    replace('task:status', () => qa.tasks)
    replace('decision:status', () => ({ hasKey: true, model: 'jev-1.16', freeModel: 'jev-1.13-free' }))
    replace('decision:list', () => ({ success: true, value: qa.runs.map(({ hits: _hits, ...run }) => run) }))
    replace('decision:get', (_e, id) => qa.runs.find(run => run.id === id) || null)
    replace('decision:delete', (_e, id) => { qa.runs = qa.runs.filter(run => run.id !== id); return { success: true, value: null } })
    replace('decision:start', (_e, spec) => {
      qa.started = spec
      const run = { id: `run-${qa.runs.length + 1}`, title: spec.mode === 'filter' ? spec.criterion : '工作学习 / 金钱往来', createdAt: Date.now(), status: 'running', spec, scanned: 480, total: 412, judged: 160, undecided: 0, truncated: false, model: 'jev-1.16', fallbackReason: '', inputTokens: 16840, failedSessions: [], hits: hits.slice(0, 20) }
      qa.runs.unshift(run)
      qa.tasks = { 'ai.decision': { status: 'running', progress: 39, message: '已判断 160 / 412 条', startedAt: Date.now(), logs: [], detail: { runId: run.id } } }
      push()
      return { success: true, value: run.id }
    })
    qa.finish = patch => {
      Object.assign(qa.runs[0], { status: 'done', judged: 412, inputTokens: 43210, finishedAt: Date.now(), hits }, patch)
      qa.tasks = { 'ai.decision': { ...qa.tasks['ai.decision'], status: 'done', progress: 100, message: '', finishedAt: Date.now() } }
      push()
    }
    replace('sns:exportImages', async (_e, options) => {
      qa.images = options
      const startedAt = Date.now()
      const set = patch => { qa.tasks = { 'sns.imageExport': { status: 'running', progress: 40, message: '正在判断并保存图片…', startedAt, logs: [], detail: { taskId: options.taskId, current: 48, total: 120, saved: 21 }, ...patch } }; push() }
      set({})
      await new Promise(done => { qa.finishImages = done })
      const result = { success: true, filePath: 'D:\\demo\\朋友圈图片 2026-12-24 20.00.00', postCount: 60, total: 120, saved: 51, rejected: 65, undecided: 2, failed: 2, thumbnails: 1, model: 'jev-1.16', fallbackReason: '' }
      set({ status: 'done', progress: 100, message: '', finishedAt: Date.now(), detail: { result } })
      return result
    })
  })

  // WeportAI: third mode
  await page.locator('.rail-item[data-nav-label="WeportAI"]').click()
  const modes = page.locator('.ai-library').first().getByRole('button')
  await modes.nth(2).waitFor()
  assert.deepEqual(await modes.allInnerTexts(), ['对话', 'WeBot', '决策'])
  await modes.nth(2).click()
  await page.locator('.decision-form').waitFor()
  assert.equal(await page.locator('.ai-workspace').count(), 0)
  const start = page.getByRole('button', { name: '开始判断' })
  assert(await start.isDisabled())
  await page.locator('.decision-form .chip').first().click()
  await page.locator('.multi-picker-row').first().waitFor()
  await page.locator('.multi-picker-row').first().click()
  await page.locator('.multi-picker-row').nth(1).click()
  assert.equal(await page.locator('.multi-picker-row[aria-checked="true"]').count(), 2)
  assert(await start.isEnabled())
  await shot('form'); assert(await overflow('.decision-scroll') <= 0)
  await start.click()
  await page.getByText('已判断 160 / 412 条文字消息').waitFor()
  const spec = await app.evaluate(() => globalThis.decisionQa.started)
  assert.equal(spec.sessions.length, 2); assert.equal(spec.mode, 'filter'); assert(spec.from > 0 && spec.to === 0)
  assert(spec.sessions.every(session => session.name && session.id))
  await shot('running')
  await app.evaluate(() => globalThis.decisionQa.finish({ fallbackReason: '额度已用尽', undecided: 3, judged: 409, model: 'jev-1.16 → jev-1.13-free' }))
  await page.getByText('48 条符合').waitFor()
  await page.getByText('已完成', { exact: true }).waitFor()
  await shot('result')
  await page.getByRole('button', { name: '严格', exact: true }).click(); await page.getByText('24 条符合').waitFor()
  await page.getByRole('button', { name: '宽松', exact: true }).click(); await page.getByText('60 条符合').waitFor()
  await page.getByRole('button', { name: '按匹配度' }).click()
  assert.equal(await page.locator('.decision-score b').first().innerText(), '99%')
  // Locking something elsewhere takes effect on the open result.
  await app.evaluate(({ BrowserWindow }) => { const run = globalThis.decisionQa.runs[0]; run.hits = run.hits.slice(0, 5); BrowserWindow.getAllWindows().forEach(window => window.webContents.send('privacy:changed')) })
  await page.getByText('5 条符合').waitFor()
  // Reuse the conditions, then classify.
  await page.getByRole('button', { name: '调整条件' }).click()
  await page.locator('.multi-picker-row[aria-checked="true"]').nth(1).waitFor()
  assert.equal(await page.locator('.multi-picker-row[aria-checked="true"]').count(), 2)
  await page.getByRole('button', { name: '按类别归类' }).click()
  await shot('form-classify')
  await start.click(); await page.getByText('已判断 160 / 412 条文字消息').waitFor()
  await app.evaluate(() => globalThis.decisionQa.finish({}))
  await page.locator('.decision-toolbar .chip', { hasText: '未归类' }).waitFor()
  await page.locator('.decision-toolbar .chip', { hasText: '金钱往来' }).click()
  await shot('result-classify'); assert(await overflow('.decision-result') <= 0)
  // Remains selected after leaving the page; opening a hit goes to the reader.
  await page.locator('.rail-item[data-nav-label="朋友圈"]').click()
  await page.locator('.rail-item[data-nav-label="WeportAI"]').click()
  await page.locator('.decision-hit').first().click()
  await page.locator('.decision-result').waitFor({ state: 'detached' })
  await page.locator('.rail-item[data-nav-label="WeportAI"]').click()
  await page.locator('.ai-chat-item').first().hover()
  await page.getByTitle('删除决策记录').first().click(); await shot('delete')
  await page.getByRole('button', { name: '确认删除' }).click()
  await page.waitForFunction(() => document.querySelectorAll('.ai-chat-list .ai-chat-item').length === 1)
  await page.locator('.decision-form').waitFor()
  await page.locator('.ai-library').first().getByRole('button').first().click()
  await page.locator('.ai-thread, .ai-input').first().waitFor()

  // Moments: image export
  await page.locator('.rail-item[data-nav-label="朋友圈"]').click()
  await page.getByRole('button', { name: '导出', exact: true }).click()
  const dialog = page.locator('dialog[open]')
  await dialog.getByRole('button', { name: '仅图片' }).click()
  await dialog.getByText(/共 \d+ 张图片|当前范围内没有图片/).waitFor()
  await shot('images-all')
  await dialog.getByRole('button', { name: '指定的人' }).click()
  await dialog.locator('.multi-picker-row').first().click()
  await dialog.getByRole('button', { name: '按描述挑选' }).click()
  await dialog.getByRole('button', { name: '自然风景' }).click()
  await dialog.getByText(/共 \d+ 张图片/).waitFor()
  await shot('images-smart')
  await dialog.locator('.multi-picker').scrollIntoViewIfNeeded()
  await dialog.getByRole('button', { name: '开始导出' }).click()
  await dialog.getByText('已处理 48 / 120 张').waitFor()
  await shot('images-running')
  const images = await app.evaluate(() => globalThis.decisionQa.images)
  assert.equal(images.usernames.length, 1); assert.deepEqual(images.decision, { criterion: '自然风景', threshold: 0.5 }); assert.equal(images.groupByAuthor, true)
  // The dialog can be closed while the export continues.
  await dialog.getByRole('button', { name: '后台运行' }).click()
  await page.getByText('导出朋友圈图片').first().waitFor()
  await shot('images-background')
  await app.evaluate(() => globalThis.decisionQa.finishImages())
  await page.getByRole('button', { name: '导出', exact: true }).click()
  await dialog.getByText('不符合描述').waitFor()
  await shot('images-result')
  await dialog.getByRole('button', { name: '再次导出' }).click()
  await dialog.getByRole('button', { name: '开始导出' }).waitFor()
  await page.waitForTimeout(1600)
  assert.equal(await dialog.getByText('不符合描述').count(), 0, 'a dismissed result does not come back')
  assert.deepEqual(errors, [])
  console.log('PASS: decision mode, strictness, labels, history, reader hand-off, image export scope, background run, result')
} catch (error) {
  const page = app && await app.firstWindow().catch(() => null)
  await page?.screenshot({ path: join(output, 'failure.png') }).catch(() => undefined)
  throw error
} finally {
  await app?.close().catch(() => undefined)
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
}
