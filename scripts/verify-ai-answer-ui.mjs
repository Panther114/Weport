// Offscreen acceptance for WeportAI answers and attached chats. Demo profile only; no real data.
//   node scripts/verify-ai-answer-ui.mjs            # current dist/ and dist-electron/
//   node scripts/verify-ai-answer-ui.mjs --packaged # release/win-unpacked
import { _electron } from 'playwright-core'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const packaged = process.argv.includes('--packaged')
const profile = mkdtempSync(join(tmpdir(), 'weport-ai-answer-'))
const output = resolve('.ui-probe/ai-answer'); mkdirSync(output, { recursive: true })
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
  page.on('pageerror', error => errors.push(error.message))
  await page.locator('.rail-item').first().waitFor()
  await app.evaluate(({ ipcMain, BrowserWindow }) => {
    const at = Date.now() - 60000, timing = { ttftMs: 500, decodeMs: 1000, outputTokens: 200 }
    const answer = 'I found three programme links:\n\n**1. Overview**\nhttps://example.edu/index.html\n\n**2. HCI programme**\nhttps://example.edu/hci.html\n\n**3. Application portal**\nhttps://apply.example.edu/apply/\n\n- The portal closes on 1 March; places are first come, first served.\n- The overview lists every session, including the AI and computer science options.'
    const call = (id, name, history) => ({ id, name, args: {}, friendly: `Fixture ${name}`, ok: true, result: 'Fixture result', history })
    const history = { title: 'Fixture group', hasMore: false, clipped: false, rows: [{ time: '2026-12-04 19:45:52', sender: 'Fixture sender', text: 'https://example.edu/index.html' }] }
    const data = { chat: { id: 'fixture', title: 'Summer links', createdAt: at, updatedAt: at }, running: false, workspaceDir: '', memoryDir: '', messages: [
      { id: 'u1', role: 'user', content: 'find the summer school links', context: 'MODEL-ONLY-TEXT room@chatroom', references: [{ id: 'room@chatroom', label: 'HEC | Fixture planning group', kind: 'group' }], createdAt: at },
      { id: 'a1', role: 'assistant', content: 'NARRATION-ONLY', toolCalls: [call('c1', 'search_messages')], createdAt: at + 1, timing },
      { id: 'a2', role: 'assistant', content: answer, toolCalls: [call('c2', 'display_chat_history', history)], createdAt: at + 2, timing },
      { id: 'a3', role: 'assistant', content: 'The source messages are shown as a card, with the links above.', createdAt: at + 3, timing },
      { id: 'u2', role: 'user', content: 'summarise these dates', context: 'PREVIEW-TEXT', contextRange: { from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 20) }, references: [{ id: 'wxid_f', label: 'Fixture friend', kind: 'private' }], createdAt: at + 4 },
      { id: 'a4', role: 'assistant', content: 'Partial reply', incomplete: true, createdAt: at + 5 }] }
    const qa = globalThis.aiQa = { sent: null }
    const replace = (name, fn) => { ipcMain.removeHandler(name); ipcMain.handle(name, fn) }
    replace('ai:listChats', () => ({ chats: [data.chat] }))
    replace('ai:getChat', () => data)
    replace('ai:send', (event, id, text, options) => { qa.sent = { text, options }; return { success: false, error: 'Fixture failure' } })
    const sender = () => BrowserWindow.getAllWindows().find(window => !window.webContents.getURL().includes('popup')).webContents
    qa.emit = events => { for (const item of events) sender().send('ai:event', { chatId: 'fixture', ...item }) }
  })
  await page.locator('.rail-item[data-nav-label="WeportAI"]').click()
  const turn = page.locator('.ai-turn').first()
  await turn.getByText('https://apply.example.edu/apply/').waitFor({ timeout: 10000 })
  assert(await turn.getByText('The source messages are shown').isVisible())
  assert.equal(await turn.locator('.ai-history-card').count(), 1)
  assert(await turn.locator('.ai-history-card').isVisible(), 'the record card is visible without expanding the process')
  assert.equal(await turn.getByText('NARRATION-ONLY').isVisible(), false)
  assert.equal(await turn.getByText('Application portal').count(), 1, 'the answer is not repeated in the process details')
  assert.equal(await turn.locator('.ai-attached-chat').innerText().then(text => text.includes('HEC | Fixture planning group')), true)
  const body = await page.locator('.ai-thread').innerText()
  assert(!body.includes('MODEL-ONLY-TEXT') && !body.includes('@chatroom'), 'model instructions stay out of the thread')
  await page.getByText('回答未完成', { exact: true }).waitFor()
  assert.equal(await page.locator('.ai-attached-context pre').isVisible(), false)
  await page.screenshot({ path: join(output, 'thread.png') })
  await page.locator('.ai-thread').evaluate(element => { element.scrollTop = 0 })
  await page.screenshot({ path: join(output, 'thread-top.png') })

  // Attach through the picker, send, and restore everything after a failure.
  await page.locator('.ai-input').click(); await page.keyboard.type('question @')
  const option = page.locator('.ref-picker [role="option"]').first()
  await option.waitFor(); await option.click()
  await page.locator('.ai-attached-composer .ai-attached-chat').waitFor()
  await page.screenshot({ path: join(output, 'composer.png') })
  await page.locator('.ai-send').first().click()
  const restore = page.getByRole('button', { name: '恢复输入并检查范围' })
  await restore.waitFor()
  const sent = await app.evaluate(() => globalThis.aiQa.sent)
  assert.equal(sent.text, 'question'); assert.equal(sent.options.references.length, 1)
  assert.equal(await page.locator('.ai-attached-composer').count(), 0)
  await restore.click()
  await page.locator('.ai-attached-composer .ai-attached-chat').waitFor()
  assert.equal(await page.locator('.ai-input').inputValue(), 'question')
  await page.locator('.ai-attached-composer button').click()
  assert.equal(await page.locator('.ai-attached-composer').count(), 0)

  // Mid-run: an answer delivered beside a card stays on screen while the model continues.
  await app.evaluate(() => globalThis.aiQa.emit([{ type: 'status', running: true },
    { type: 'assistant_message', message: { id: 'live', role: 'assistant', content: 'LIVE-ANSWER', createdAt: Date.now(),
      toolCalls: [{ id: 'l1', name: 'display_chat_history', args: {}, friendly: 'x', ok: true, history: { title: 'Live card', rows: [], hasMore: false, clipped: false } }] } }]))
  await page.getByText('LIVE-ANSWER').waitFor()
  assert(await page.getByText('LIVE-ANSWER').isVisible())
  assert.deepEqual(errors, [])
  console.log('PASS: visible answer, record card, attachments, restore after failure, mid-run answer')
} finally {
  await app?.close().catch(() => undefined)
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
}
