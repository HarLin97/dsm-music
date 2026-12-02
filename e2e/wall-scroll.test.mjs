import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { _electron } from 'playwright-core'

const require = createRequire(import.meta.url)
const root = join(import.meta.dirname, '..')
const { createMockServer } = require(join(root, 'dev/mock-dsm.js'))
const userDirs = []
let mock
let port

before(async () => {
  mock = createMockServer({ requireOtp: false })
  port = await mock.start(0)
})

after(async () => {
  await mock?.close()
  for (const dir of userDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
  }
})

async function launch(scale) {
  const userData = mkdtempSync(join(tmpdir(), 'dsm-wall-scroll-'))
  userDirs.push(userData)
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [
      root,
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      `--force-device-scale-factor=${scale}`,
    ],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DSM_USER_DATA: userData,
      DSM_UPDATE_AUTOCHECK: '0',
    },
  })
  const win = await app.firstWindow()
  win.setDefaultTimeout(15000)
  await app.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.setBackgroundThrottling(false)
  })
  return { app, win }
}

async function openWall(win) {
  await win.getByPlaceholder(/192\.168/).fill(`127.0.0.1:${port}`)
  await win.getByText('已连接到群晖 Audio Station').waitFor()
  await win.getByPlaceholder('群晖账号').fill('demo')
  await win.getByPlaceholder('密码').fill('demo')
  await win.getByRole('button', { name: '登录', exact: true }).click()
  await win.getByRole('heading', { name: '主页', exact: true }).waitFor()
  await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '海报墙', exact: true }).click()
  await win.locator('.poster-wall').waitFor()
  await win.locator('.wall-band').first().waitFor()
}

async function clickAuto(win, running) {
  const name = running ? '暂停自动滚动' : '开启自动滚动'
  await win.getByRole('button', { name, exact: true }).evaluate((el) => el.click())
}

async function sampleMovement(win, ms = 1400) {
  return win.evaluate((duration) => new Promise((resolve) => {
    const scroll = document.querySelector('.wall-scroll')
    const band = document.querySelector('.wall-band')
    const samples = []
    const start = performance.now()
    const tick = (now) => {
      samples.push({ t: now - start, top: band.getBoundingClientRect().top, scroll: scroll.scrollTop })
      if (now - start < duration) requestAnimationFrame(tick)
      else {
        const deltas = samples.slice(1).map((p, i) => p.top - samples[i].top)
        const n = samples.length
        const meanT = samples.reduce((sum, p) => sum + p.t, 0) / n
        const meanY = samples.reduce((sum, p) => sum + p.top, 0) / n
        const slope = samples.reduce((sum, p) => sum + (p.t - meanT) * (p.top - meanY), 0) /
          samples.reduce((sum, p) => sum + (p.t - meanT) ** 2, 0)
        resolve({
          dpr: devicePixelRatio,
          samples: n,
          reverseMoves: deltas.filter((d) => d > 0.02).length,
          forwardMoves: deltas.filter((d) => d < -0.02).length,
          speed: -slope * 1000,
        })
      }
    }
    requestAnimationFrame(tick)
  }), ms)
}

async function withPerformance(win, fn) {
  const cdp = await win.context().newCDPSession(win)
  await cdp.send('Performance.enable')
  const read = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
  const before = await read()
  const result = await fn()
  const after = await read()
  await cdp.detach().catch(() => {})
  const metrics = {}
  for (const key of ['RecalcStyleCount', 'RecalcStyleDuration', 'LayoutCount', 'LayoutDuration', 'ScriptDuration']) {
    metrics[key] = (after[key] || 0) - (before[key] || 0)
  }
  return { ...result, metrics }
}

for (const scale of [1, 1.25, 1.5, 2]) {
  test(`${scale * 100}% 缩放自动滚动不回跳且保持约 20px/s`, { timeout: 60000 }, async () => {
    const { app, win } = await launch(scale)
    try {
      await openWall(win)
      await clickAuto(win, true)
      await win.locator('.wall-scroll').evaluate((el) => { el.scrollTop = 240 })
      await clickAuto(win, false)
      await win.waitForTimeout(250)
      assert.equal(await win.locator('.wall-bands').evaluate((el) => el.style.getPropertyValue('--wall-sub')), '')
      const result = await withPerformance(win, () => sampleMovement(win))
      console.log(`wall-scroll-${scale * 100}`, JSON.stringify(result))
      assert.ok(Math.abs(result.dpr - scale) < 0.01, `devicePixelRatio 应为 ${scale}，实际 ${result.dpr}`)
      assert.equal(result.reverseMoves, 0, `自动滚动出现 ${result.reverseMoves} 次反向位移`)
      assert.ok(result.speed >= 18 && result.speed <= 22, `自动滚动速度应约 20px/s，实际 ${result.speed.toFixed(2)}px/s`)
    } finally {
      await app.close().catch(() => {})
    }
  })
}

test('125% 下暂停不位移，滚轮接管后从新位置继续', { timeout: 60000 }, async () => {
  const { app, win } = await launch(1.25)
  try {
    await openWall(win)
    await win.waitForTimeout(250)
    await clickAuto(win, true)
    await win.waitForTimeout(100)
    const paused = await win.locator('.wall-band').first().evaluate((el) => el.getBoundingClientRect().top)
    await win.waitForTimeout(700)
    const still = await win.locator('.wall-band').first().evaluate((el) => el.getBoundingClientRect().top)
    assert.ok(Math.abs(still - paused) <= 0.02, `暂停后分带仍移动 ${Math.abs(still - paused).toFixed(3)}px`)

    await clickAuto(win, false)
    const resumed = await sampleMovement(win, 800)
    assert.equal(resumed.reverseMoves, 0)
    assert.ok(resumed.speed >= 18 && resumed.speed <= 22)

    await app.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((item) => item.webContents.getURL().includes('index.html'))
      main.setContentSize(1040, 700)
    })
    await win.waitForTimeout(700)
    const resized = await sampleMovement(win, 900)
    assert.equal(resized.reverseMoves, 0, '窗口缩放重建后不应反向回跳')
    assert.ok(resized.speed >= 18 && resized.speed <= 22, `窗口缩放后速度应约 20px/s，实际 ${resized.speed.toFixed(2)}px/s`)

    const scroll = win.locator('.wall-scroll')
    await win.mouse.move(700, 420)
    const beforeWheel = await scroll.evaluate((el) => ({ top: el.scrollTop, bandTop: el.closest('.poster-wall').querySelector('.wall-band').getBoundingClientRect().top }))
    await win.mouse.wheel(0, 600)
    await win.waitForTimeout(180)
    const afterWheel = await scroll.evaluate((el) => ({ top: el.scrollTop, bandTop: el.closest('.poster-wall').querySelector('.wall-band').getBoundingClientRect().top }))
    assert.ok(afterWheel.top > beforeWheel.top + 100, '滚轮应接管并移动原生滚动位置')
    await win.waitForTimeout(600)
    const held = await scroll.evaluate((el) => ({ top: el.scrollTop, bandTop: el.closest('.poster-wall').querySelector('.wall-band').getBoundingClientRect().top }))
    assert.ok(Math.abs(held.top - afterWheel.top) <= 0.02, '滚轮接管期间不应回拉到旧目标')
    assert.ok(Math.abs(held.bandTop - afterWheel.bandTop) <= 0.02, '滚轮接管期间画面不应回跳')

    await win.waitForTimeout(2100)
    const afterHold = await sampleMovement(win, 900)
    assert.equal(afterHold.reverseMoves, 0)
    assert.ok(afterHold.speed >= 17 && afterHold.speed <= 23, `恢复后速度应约 20px/s，实际 ${afterHold.speed.toFixed(2)}px/s`)
    const finalTop = await scroll.evaluate((el) => el.scrollTop)
    assert.ok(finalTop > afterWheel.top + 5, '自动滚动应从滚轮后的新位置继续，而不是旧位置')
  } finally {
    await app.close().catch(() => {})
  }
})

test('分带追加裁剪保持保留元素位置且 DOM 数量有界', { timeout: 60000 }, async () => {
  const { app, win } = await launch(1.25)
  try {
    await openWall(win)
    await clickAuto(win, true)
    await win.waitForTimeout(350)
    const scroll = win.locator('.wall-scroll')
    const bumpToBottom = async () => {
      await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight })
      await win.waitForTimeout(500)
      return win.locator('.wall-band').count()
    }

    const initial = await win.locator('.wall-band').count()
    const appended = await bumpToBottom()
    assert.ok(appended > initial, `滚动到底部应追加分带，分带数 ${initial} -> ${appended}`)

    const retained = await win.locator('.wall-band').evaluateAll((bands) => {
      const band = bands[bands.length - 1]
      return { id: band.dataset.bandId, top: band.getBoundingClientRect().top }
    })
    const justBeforeCrop = await scroll.evaluate((el, id) => {
      el.scrollTop = el.scrollHeight
      const band = [...document.querySelectorAll('.wall-band')].find((item) => item.dataset.bandId === id)
      return { top: band.getBoundingClientRect().top, scrollTop: el.scrollTop }
    }, retained.id)
    await win.waitForTimeout(500)
    const afterCrop = await win.locator('.wall-band').count()
    const kept = await win.locator('.wall-band').evaluateAll((bands, id) => {
      const band = bands.find((item) => item.dataset.bandId === id)
      return { count: bands.length, top: band?.getBoundingClientRect().top ?? null }
    }, retained.id)
    assert.ok(kept.top !== null, '裁剪后保留分带的 DOM 元素不应被重建')
    // 亚像素补偿会留下 <1px 的残差，这里只验证没有按“整条带”回跳
    assert.ok(Math.abs(kept.top - justBeforeCrop.top) <= 1, `裁剪后保留元素位移 ${Math.abs(kept.top - justBeforeCrop.top).toFixed(3)}px`)

    const counts = [afterCrop]
    for (let i = 0; i < 4; i++) counts.push(await bumpToBottom())
    assert.ok(Math.max(...counts) <= 10, `分带 DOM 数量应有界，实际序列 ${counts.join(', ')}`)
    assert.ok(Math.min(...counts) >= 5, `分带 DOM 数量不应裁到不足一屏，实际序列 ${counts.join(', ')}`)
  } finally {
    await app.close().catch(() => {})
  }
})
