// Renders docs/media/infographic/index.html to docs/media/weport-infographic.png.
//   node scripts/render-infographic.mjs
// Uses the installed Edge or Chrome. Fonts load from a CDN, so network access is required.
import { chromium } from 'playwright-core'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const source = resolve('docs/media/infographic/index.html')
const output = resolve('docs/media/weport-infographic.png')
const channel = process.platform === 'win32' ? 'msedge' : 'chrome'
const browser = await chromium.launch({ channel })
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1200 }, deviceScaleFactor: 1.5 })
  await page.goto(pathToFileURL(source).href, { waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)
  const missing = await page.evaluate(() => ['ZCOOL KuaiLe', 'LXGW WenKai Screen']
    .filter(name => ![...document.fonts].some(font => font.family.replaceAll('"', '') === name && font.status === 'loaded')))
  if (missing.length) throw new Error(`Fonts not loaded: ${missing.join(', ')}`)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - 1600)
  if (overflow > 0) throw new Error(`The layout is ${overflow}px too wide`)
  await page.screenshot({ path: output, fullPage: true })
  console.log(output)
} finally {
  await browser.close()
}
