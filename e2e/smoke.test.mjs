// 端到端冒烟测试：启动 DSM 模拟服务器与打包后的 Electron 应用，
// 走一遍 OTP 登录、浏览、播放、搜索、重启恢复、封面缓存、外观、悬浮球与托盘。
// 运行：npm run build && npm run test:e2e（Linux 无显示器时用 xvfb-run）
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { _electron } from 'playwright-core'

const require = createRequire(import.meta.url)
const root = join(import.meta.dirname, '..')
const MCP_CLI = join(root, 'resources', 'bin', 'dsm-music-mcp.exe')
const PORT = String(15000 + Math.floor(Math.random() * 5000))
const SERVER = `127.0.0.1:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'dsm-e2e-'))
let mock, app, win
let playedTitle = ''

// 假的 GitHub Releases / 下载服务器：在线更新测试不访问真实 GitHub。
// 更新器会按当前运行形态选择产物：Windows 安装版、Linux AppImage / deb、macOS zip。
const UPDATE_VERSION = '9.9.9'
const UPDATE_KIND = process.platform === 'win32'
  ? 'setup'
  : process.platform === 'darwin'
    ? 'zip'
    : (process.env.APPIMAGE ? 'appimage' : 'deb')
const UPDATE_ARCH = process.arch === 'arm64' ? 'arm64' : 'x64'
const UPDATE_ARCH_NAME = UPDATE_KIND === 'appimage'
  ? (UPDATE_ARCH === 'x64' ? 'x86_64' : 'arm64')
  : UPDATE_KIND === 'deb'
    ? (UPDATE_ARCH === 'x64' ? 'amd64' : 'arm64')
    : UPDATE_ARCH
const UPDATE_ASSET_NAME = UPDATE_KIND === 'setup'
  ? `DSM-Music-Setup-${UPDATE_VERSION}.exe`
  : `DSM-Music-${UPDATE_VERSION}-${UPDATE_ARCH_NAME}.${UPDATE_KIND === 'appimage' ? 'AppImage' : UPDATE_KIND}`
const UPDATE_INSTALL_LABEL = UPDATE_KIND === 'setup'
  ? '立即安装并重启'
  : UPDATE_KIND === 'deb'
    ? '打开安装包'
    : '替换并重启'
const UPDATE_BYTES = UPDATE_KIND === 'setup'
  ? Buffer.concat([Buffer.from('MZ'), Buffer.alloc(4094, 7)])
  : UPDATE_KIND === 'deb'
    ? Buffer.concat([Buffer.from('!<arch>\n'), Buffer.alloc(4090, 7)])
    : UPDATE_KIND === 'appimage'
      ? Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x41, 0x49, 0x02]), Buffer.alloc(4085, 7)])
      : Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(4092, 7)])
const UPDATE_SHA = createHash('sha256').update(UPDATE_BYTES).digest('hex')
const UPDATE_ASSET_PATH = `/HarLin97/dsm-music/releases/download/v${UPDATE_VERSION}/${UPDATE_ASSET_NAME}`
let updatePort = 0
const updateRequests = { api: 0, download: 0 }
const updateServer = createServer((req, res) => {
  if (req.url === '/repos/HarLin97/dsm-music/releases/latest') {
    updateRequests.api++
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({
      tag_name: `v${UPDATE_VERSION}`,
      body: '### 测试更新\n\n- 新增在线升级',
      published_at: '2026-11-30T00:00:00Z',
      html_url: `http://127.0.0.1:${updatePort}/release`,
      assets: [{
        name: UPDATE_ASSET_NAME,
        size: UPDATE_BYTES.length,
        browser_download_url: `http://127.0.0.1:${updatePort}${UPDATE_ASSET_PATH}`,
        digest: `sha256:${UPDATE_SHA}`,
      }],
    }))
    return
  }
  if (req.url === UPDATE_ASSET_PATH) {
    updateRequests.download++
    res.setHeader('content-type', 'application/octet-stream')
    res.setHeader('content-length', String(UPDATE_BYTES.length))
    res.end(UPDATE_BYTES)
    return
  }
  if (req.url === '/release') {
    res.setHeader('content-type', 'text/html')
    res.end('<html><title>release</title></html>')
    return
  }
  res.statusCode = 404
  res.end('not found')
})

const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ kind: w.webContents.getURL().includes('ball.html') ? 'ball' : w.webContents.getURL().includes('lyrics.html') ? 'lyrics' : 'main', visible: w.isVisible() })))
const mainVisible = async () => (await windows()).find((w) => w.kind === 'main')?.visible
const ballVisible = async () => !!(await windows()).find((w) => w.kind === 'ball')?.visible
const lyricsVisible = async () => !!(await windows()).find((w) => w.kind === 'lyrics')?.visible
const closeMain = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('ball.html') && !w.webContents.getURL().includes('lyrics.html')).close())
const until = async (fn, msg) => {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)) }
  assert.fail(msg)
}
const poll = { polling: 250 }

// 当前句卡拉 OK 填充：--lp 必须是 0~1 的数字，且背景按文字裁剪为渐变
async function karaokeFill(page, selector) {
  const loc = page.locator(selector).first()
  await loc.waitFor()
  return loc.evaluate((el) => {
    const cs = getComputedStyle(el)
    return {
      lp: cs.getPropertyValue('--lp').trim(),
      clip: cs.webkitBackgroundClip || cs.backgroundClip,
      image: cs.backgroundImage,
    }
  })
}

function assertKaraokeFill(fill) {
  const p = Number(fill.lp)
  assert.ok(Number.isFinite(p) && p >= 0 && p <= 1, `--lp 应为 0~1，实际为 "${fill.lp}"`)
  assert.equal(fill.clip, 'text')
  assert.match(fill.image, /linear-gradient/)
}

// 命名管道 / 子进程 stdout 上的 MCP JSON-RPC（换行分隔）读取器。
function lineReader(stream) {
  let buf = ''
  const queue = []
  const waiters = []
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    for (;;) {
      const i = buf.indexOf('\n')
      if (i < 0) break
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      const w = waiters.shift()
      if (w) w(msg)
      else queue.push(msg)
    }
  })
  return (ms = 8000) => {
    if (queue.length) return Promise.resolve(queue.shift())
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 MCP 响应超时')), ms)
      waiters.push((msg) => { clearTimeout(timer); resolve(msg) })
    })
  }
}

function lineRpc(socket) {
  const read = lineReader(socket)
  const send = (msg) => socket.write(`${JSON.stringify(msg)}\n`)
  return { read, send }
}

async function ballPage() {
  for (let i = 0; i < 100; i++) {
    const p = app.windows().find((w) => !w.isClosed() && w.url().includes('ball.html'))
    if (p) return p
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('悬浮球窗口没有出现')
}

async function lyricsPage() {
  for (let i = 0; i < 100; i++) {
    const p = app.windows().find((w) => !w.isClosed() && w.url().includes('lyrics.html'))
    if (p) return p
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('悬浮歌词窗口没有出现')
}

async function launch() {
  app = await _electron.launch({
    executablePath: require('electron'),
    args: [root, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DSM_USER_DATA: userData,
      // 更新检查指向本地假 GitHub；禁用自动检查，由测试手动触发。
      DSM_UPDATE_API_BASE: `http://127.0.0.1:${updatePort}`,
      DSM_UPDATE_PAGE_BASE: `http://127.0.0.1:${updatePort}`,
      DSM_UPDATE_MIRRORS: '',
      DSM_UPDATE_ALLOW_HTTP: '1',
      DSM_UPDATE_AUTOCHECK: '0',
    },
  })
  await app.firstWindow()
  for (let i = 0; i < 100 && !(win = app.windows().find((w) => !w.url().includes('ball.html') && !w.url().includes('lyrics.html'))); i++) await new Promise((r) => setTimeout(r, 100))
  win.setDefaultTimeout(15000)
}

before(async () => {
  await new Promise((resolve) => updateServer.listen(0, '127.0.0.1', resolve))
  updatePort = updateServer.address().port
  mock = spawn(process.execPath, [join(root, 'dev/mock-dsm.js')], {
    env: { ...process.env, PORT, MOCK_REQUIRE_OTP: '1', MOCK_OTP: '123456' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  await new Promise((resolve, reject) => {
    mock.stdout.on('data', (d) => String(d).includes('已启动') && resolve())
    mock.on('exit', (c) => reject(new Error('模拟服务器退出：' + c)))
  })
  await launch()
})

after(async () => {
  await app?.close().catch(() => {})
  mock?.kill()
  await new Promise((r) => updateServer.close(r))
  await new Promise((r) => setTimeout(r, 500))
  try { rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch {}
})

test('群晖账号登录（OTP + 记住设备）', async () => {
  await win.getByPlaceholder(/192\.168/).fill(SERVER)
  await win.getByText('已连接到群晖 Audio Station').waitFor()
  await win.getByPlaceholder('群晖账号').fill('demo')
  await win.getByPlaceholder('密码').fill('demo')
  await win.getByRole('button', { name: '登录', exact: true }).click()
  await win.getByPlaceholder('6 位验证码').waitFor()
  await win.getByPlaceholder('6 位验证码').fill('123456')
  await win.getByRole('button', { name: '登录', exact: true }).click()
  await win.getByRole('heading', { name: '主页' }).waitFor()
  await win.getByText('最近添加').first().waitFor()
})

test('侧栏提供最近播放与喜欢的歌曲入口', async () => {
  const nav = win.getByRole('navigation', { name: '主导航' })
  assert.equal(await nav.getByRole('link', { name: '最近播放', exact: true }).count(), 1)
  assert.equal(await nav.getByRole('link', { name: '喜欢的歌曲', exact: true }).count(), 1)
})

test('浏览歌曲并播放', async () => {
  await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()
  const first = win.getByRole('row').nth(1)
  playedTitle = await first.locator('.t1').innerText()
  const title = playedTitle
  await first.dblclick()
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.locator('.pb-title').getByText(title, { exact: true }).waitFor()
  await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
  await win.waitForFunction(() => !document.title.startsWith('⏸') && document.title !== '群晖音乐')
})

test('最近播放：记录刚播放的歌曲，可移除', async () => {
  const nav = win.getByRole('navigation', { name: '主导航' })
  await nav.getByRole('link', { name: '最近播放', exact: true }).click()
  await win.getByRole('heading', { name: '最近播放' }).waitFor()

  const row = win.locator('.songlist .song-row:not(.song-head)').first()
  await row.waitFor()
  assert.equal(await row.locator('.t1').innerText(), playedTitle)

  await row.hover()
  await row.click({ button: 'right' })
  await win.getByRole('menuitem', { name: '从最近播放中移除' }).click()
  await win.locator('.songlist .t1').getByText(playedTitle, { exact: true }).waitFor({ state: 'detached' })
  await win.getByText('还没有最近播放').waitFor()
})

test('喜欢的歌曲：红心添加与移除', async () => {
  const nav = win.getByRole('navigation', { name: '主导航' })
  await nav.getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()

  const row = win.locator('.songlist .song-row:not(.song-head)').first()
  await row.waitFor()
  assert.equal(await row.locator('.t1').innerText(), playedTitle)

  await row.hover()
  await row.getByRole('button', { name: '喜欢', exact: true }).click()
  await row.getByRole('button', { name: '取消喜欢', exact: true }).waitFor()
  await win.getByText('已添加到“喜欢的歌曲”').waitFor()

  await nav.getByRole('link', { name: '喜欢的歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '喜欢的歌曲' }).waitFor()
  await win.locator('.songlist .t1').getByText(playedTitle, { exact: true }).waitFor()

  const favRow = win.locator('.songlist .song-row:not(.song-head)').first()
  await favRow.hover()
  await favRow.getByRole('button', { name: '取消喜欢', exact: true }).click()
  await win.getByText('已从“喜欢的歌曲”移除').waitFor()
  await win.locator('.songlist .t1').getByText(playedTitle, { exact: true }).waitFor({ state: 'detached' })
  await win.getByText('还没有喜欢的歌曲').waitFor()

  // 回归：喜欢列表里还有别的歌时，用播放栏重新喜欢刚移除的当前歌曲。
  // SongList 不会卸载，旧的 A:false 覆盖若不清除会盖住重新拉取到的 favorite:true。
  await nav.getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()
  const otherRow = win.locator('.songlist .song-row:not(.song-head)').nth(1)
  await otherRow.waitFor()
  await otherRow.hover()
  await otherRow.getByRole('button', { name: '喜欢', exact: true }).click()
  await win.getByText('已添加到“喜欢的歌曲”').waitFor()

  await nav.getByRole('link', { name: '喜欢的歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '喜欢的歌曲' }).waitFor()
  const bar = win.getByRole('contentinfo', { name: '播放器' })

  // 先把当前歌曲加回来，再从喜欢页移除；列表里还有另一首，SongList 保持挂载
  await bar.getByRole('button', { name: '喜欢', exact: true }).click()
  await win.locator('.songlist .t1').getByText(playedTitle, { exact: true }).waitFor()
  const rowA = win.locator('.songlist .song-row:not(.song-head)').first()
  await rowA.waitFor()
  assert.equal(await rowA.locator('.t1').innerText(), playedTitle)
  await rowA.hover()
  await rowA.getByRole('button', { name: '取消喜欢', exact: true }).click()
  await win.getByText('已从“喜欢的歌曲”移除').waitFor()
  await win.locator('.songlist .t1').getByText(playedTitle, { exact: true }).waitFor({ state: 'detached' })

  // 播放栏重新喜欢：A 不在当前列表 ref 中，事件被跳过；重新拉取的列表必须覆盖旧状态
  await bar.getByRole('button', { name: '喜欢', exact: true }).click()
  await win.locator('.songlist .t1').getByText(playedTitle, { exact: true }).waitFor()
  const readded = win.locator('.songlist .song-row:not(.song-head)').first()
  await readded.waitFor()
  assert.equal(await readded.locator('.t1').innerText(), playedTitle)
  await readded.getByRole('button', { name: '取消喜欢', exact: true }).waitFor()

  // 清理：移除两首，恢复空列表
  await readded.hover()
  await readded.getByRole('button', { name: '取消喜欢', exact: true }).click()
  await win.getByText('已从“喜欢的歌曲”移除').waitFor()
  await win.locator('.songlist .t1').getByText(playedTitle, { exact: true }).waitFor({ state: 'detached' })
  const otherFav = win.locator('.songlist .song-row:not(.song-head)').first()
  await otherFav.waitFor()
  await otherFav.hover()
  await otherFav.getByRole('button', { name: '取消喜欢', exact: true }).click()
  await win.getByText('已从“喜欢的歌曲”移除').waitFor()
  await win.getByText('还没有喜欢的歌曲').waitFor()
})

test('批量喜欢：多选两首并出现在喜欢页', async () => {
  const nav = win.getByRole('navigation', { name: '主导航' })
  await nav.getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()
  await win.locator('.songlist .song-row:not(.song-head)').nth(1).waitFor()
  await win.locator('.songlist .song-row:not(.song-head)').nth(1).click()
  await win.locator('.songlist .song-row:not(.song-head)').nth(2).click({ modifiers: ['Control'] })
  await win.locator('.songlist .song-row:not(.song-head)').nth(2).click({ button: 'right' })
  await win.getByRole('menuitem', { name: '喜欢', exact: true }).click()
  await win.getByText('已将 2 首歌曲添加到“喜欢的歌曲”').waitFor()

  await nav.getByRole('link', { name: '喜欢的歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '喜欢的歌曲' }).waitFor()
  await win.getByText('2 首歌曲', { exact: true }).waitFor()
  await win.locator('.songlist .song-row:not(.song-head)').nth(1).waitFor()

  for (let i = 0; i < 2; i++) {
    const row = win.locator('.songlist .song-row:not(.song-head)').first()
    await row.waitFor()
    await row.hover()
    await row.getByRole('button', { name: '取消喜欢', exact: true }).click()
    await win.getByText('已从“喜欢的歌曲”移除').waitFor()
  }
  await win.getByText('还没有喜欢的歌曲').waitFor()
})

test('歌词面板显示同步歌词', async () => {
  await win.keyboard.press('Control+L')
  await win.locator('.sidepanel .lyrics.synced .lyric-line').first().waitFor()
  assertKaraokeFill(await karaokeFill(win, '.sidepanel .lyrics.synced .lyric-line.active .lt-main'))
  await win.keyboard.press('Control+L')
})

test('悬浮歌词：播放栏按钮可开关浮窗', async () => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.getByRole('button', { name: '开启悬浮歌词' }).click()
  await until(lyricsVisible, '开启后应出现悬浮歌词窗口')
  const lp = await lyricsPage()
  lp.setDefaultTimeout(15000)
  await lp.locator('.lc').waitFor()
  await lp.locator('.lmain').waitFor()
  assertKaraokeFill(await karaokeFill(lp, '.lmain-txt.karaoke'))
  await bar.getByRole('button', { name: '关闭悬浮歌词' }).click()
  await until(async () => !(await lyricsVisible()), '关闭后应隐藏悬浮歌词窗口')
})

test('全屏播放页显示歌词', async () => {
  await win.locator('.pb-cover').click()
  await win.locator('.fullplayer.open .fp-side .lyrics.synced .lyric-line').first().waitFor()
  assertKaraokeFill(await karaokeFill(win, '.fullplayer.open .fp-side .lyrics.synced .lyric-line.active .lt-main'))
  await win.keyboard.press('Escape')
  await win.waitForFunction(() => !document.querySelector('.fullplayer.open'))
})

test('海报墙：拼贴、自动滚动与播放', async (t) => {
  t.after(async () => {
    // 断言失败时也退出海报墙，否则侧栏保持 display:none，后续用例全部超时
    if (!(await win.locator('.poster-wall').count())) return
    await win.keyboard.press('Escape').catch(() => {})
    await win.evaluate(() => { if (location.hash.startsWith('#/wall')) location.hash = '#/' }).catch(() => {})
    await win.locator('.poster-wall').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
  })

  const nav = win.getByRole('navigation', { name: '主导航' })
  await nav.getByRole('link', { name: '海报墙', exact: true }).click()

  const wall = win.locator('.poster-wall')
  await wall.waitFor()
  await win.locator('.wall-tile').first().waitFor()
  assert.equal(await win.locator('.wall-scroll .cover-skeleton').count(), 0, '墙面离屏封面不应渲染动画骨架')
  assert.equal(await win.locator('.sidebar').isVisible(), false, '海报墙应隐藏侧栏')

  // 顶部工具条与底部播放栏静止后一起隐藏，移动鼠标后恢复
  await win.waitForFunction(() => document.querySelector('.app')?.classList.contains('wall-chrome-hidden'), null, { timeout: 5000 })
  await win.waitForFunction(() => {
    const el = document.querySelector('.wall-top')
    if (!el) return false
    return getComputedStyle(el).opacity === '0' || el.getBoundingClientRect().bottom <= 0
  }, null, { timeout: 2000 })
  await win.mouse.move(600, 500)
  await win.waitForFunction(() => !document.querySelector('.app')?.classList.contains('wall-chrome-hidden'), null, { timeout: 2000 })
  await win.waitForFunction(() => {
    const el = document.querySelector('.wall-top')
    if (!el) return false
    return getComputedStyle(el).opacity !== '0' && el.getBoundingClientRect().top >= 0
  }, null, { timeout: 2000 })

  const scroll = win.locator('.wall-scroll')
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  // 鼠标移到墙面空白处：显示底部播放栏，同时不悬停顶部工具条
  await win.mouse.move(600, 500)
  const before = await scroll.evaluate((el) => el.scrollTop)
  await until(async () => (await scroll.evaluate((el) => el.scrollTop)) > before, '自动滚动应让 scrollTop 增加')

  const tile = win.locator('.wall-tile').first()
  const label = await tile.getAttribute('aria-label')
  const album = label.split('，')[0]
  // 顶部工具条或自动滚动位置可能影响命中，直接用 DOM click 验证播放动作
  await tile.evaluate((el) => el.click())
  await until(async () => (await bar.locator('.pb-sub').textContent()).includes(album), '点击封面后应播放该专辑')
  assert.equal(
    await bar.locator('.pb-title').evaluate((el) => getComputedStyle(el).color),
    'rgb(245, 245, 247)',
    '浅色主题下海报墙底部播放栏歌名应为浅色，不能继承正文黑色',
  )

  // 从专辑墙切到全部歌曲墙（替换历史记录），退出后应回到进入海报墙之前的页面
  await win.mouse.move(600, 500)
  await bar.getByRole('button', { name: '海报墙', exact: true }).click()
  const allWall = win.locator('.poster-wall')
  await allWall.waitFor()
  await win.locator('.wall-source-name').getByText('全部歌曲', { exact: true }).waitFor({ state: 'attached' })
  let total = 0
  await until(async () => {
    total = Number((await win.locator('.wall-source-count').textContent()).replace(/\D+/g, ''))
    return total > 0
  }, '全部歌曲墙应显示歌曲数量')
  const firstSong = win.locator('.wall-tile').first()
  const songId = await firstSong.getAttribute('data-item-id')
  const songLabel = await firstSong.getAttribute('aria-label')
  const songTitle = songLabel.split('，')[0]
  await firstSong.evaluate((el) => el.click())
  await until(async () => (await bar.locator('.pb-title').textContent()) === songTitle, '全部歌曲墙点歌后应从该曲开始播放')
  const saved = await win.evaluate(() => JSON.parse(localStorage.getItem('dsm:queue')))
  assert.equal(saved.queue.length, total, '全部歌曲墙点歌后队列应包含全部歌曲')
  assert.equal(saved.original.length, total, '全部歌曲墙原始队列应包含全部歌曲')
  assert.equal(saved.queue[saved.index].id, songId, '应从点击的歌曲开始播放')
  await bar.getByRole('button', { name: '退出海报墙' }).click()
  await allWall.waitFor({ state: 'detached' })
  assert.ok(!(await win.evaluate(() => location.hash)).startsWith('#/wall'), '从专辑墙进入全部歌曲墙后退出应回到原页面')
})

test('播放列表：新建、加歌、移除、重命名、删除', async () => {
  const nav = win.getByRole('navigation', { name: '主导航' })
  const name = 'E2E 测试歌单'
  await nav.getByRole('button', { name: '新建播放列表' }).click()
  await win.getByPlaceholder('播放列表名称').fill(name)
  await win.getByRole('button', { name: '创建', exact: true }).click()
  await nav.getByRole('link', { name, exact: true }).waitFor()

  await nav.getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()
  const first = win.getByRole('row').nth(1)
  const title = await first.locator('.t1').innerText()
  await first.click({ button: 'right' })
  await win.getByRole('menuitem', { name: '添加到播放列表' }).hover()
  await win.getByRole('menuitem', { name, exact: true }).click()

  await nav.getByRole('link', { name, exact: true }).click()
  await win.getByRole('heading', { name, exact: true }).waitFor()
  await win.locator('.songlist .t1').getByText(title, { exact: true }).waitFor()

  await win.locator('.songlist .song-row').nth(1).click({ button: 'right' })
  await win.getByRole('menuitem', { name: '从播放列表中移除' }).click()
  await win.locator('.songlist .t1').getByText(title, { exact: true }).waitFor({ state: 'detached' })

  await nav.getByRole('link', { name, exact: true }).click({ button: 'right' })
  await win.getByRole('menuitem', { name: '重命名' }).click()
  await win.getByRole('dialog').getByRole('textbox').fill('E2E 测试歌单 2')
  await win.getByRole('button', { name: '保存', exact: true }).click()
  const renamed = nav.getByRole('link', { name: 'E2E 测试歌单 2', exact: true })
  await renamed.waitFor()

  await renamed.click({ button: 'right' })
  await win.getByRole('menuitem', { name: '删除播放列表' }).click()
  await win.getByRole('button', { name: '删除', exact: true }).click()
  await renamed.waitFor({ state: 'detached' })
})

test('播放列表：拖拽调整歌曲顺序', async () => {
  const nav = win.getByRole('navigation', { name: '主导航' })
  await nav.getByRole('link', { name: '通勤路上', exact: true }).click()
  await win.getByRole('heading', { name: '通勤路上' }).waitFor()
  const rows = win.locator('.songlist .song-row:not(.song-head)')
  await rows.nth(2).waitFor()
  await rows.nth(2).waitFor()
  const titleAt = (i) => rows.nth(i).locator('.t1').innerText()
  const [first, second, third] = [await titleAt(0), await titleAt(1), await titleAt(2)]

  await rows.nth(0).dragTo(rows.nth(2), { targetPosition: { x: 80, y: 2 } })
  await until(async () => (await titleAt(0)) === second && (await titleAt(1)) === first, '拖到第三首之前后顺序应为 2、1、3')

  // 还原顺序，避免影响后续测试
  await rows.nth(0).dragTo(rows.nth(2), { targetPosition: { x: 80, y: 2 } })
  await until(async () => (await titleAt(0)) === first && (await titleAt(1)) === second && (await titleAt(2)) === third, '还原后顺序应为 1、2、3')
})

test('编辑歌曲信息：读取标签，确认后写回 NAS 文件', async () => {
  await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()
  const first = win.getByRole('row').nth(1)
  const oldTitle = await first.locator('.t1').innerText()
  await first.click({ button: 'right' })
  await win.getByRole('menuitem', { name: '编辑歌曲信息…' }).click()

  const editor = win.getByRole('dialog', { name: '编辑歌曲信息' })
  const titleInput = editor.locator('input[data-autofocus]')
  await titleInput.waitFor()
  assert.equal(await titleInput.inputValue(), oldTitle, '应读取 NAS 上的原始标题')

  const next = `${oldTitle}（已编辑）`
  await titleInput.fill(next)
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  const confirm = win.getByRole('dialog', { name: '保存到音乐文件？' })
  await confirm.getByRole('button', { name: '保存', exact: true }).click()

  await win.getByText('歌曲信息已保存到 NAS').waitFor()
  await editor.waitFor({ state: 'detached' })
  await win.locator('.songlist .t1').getByText(next, { exact: true }).waitFor()
})

test('批量编辑歌曲信息：只写入勾选的字段', async () => {
  await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()
  const rows = win.locator('.songlist .song-row:not(.song-head)')
  await rows.nth(3).waitFor()
  const selectTwo = async () => {
    await rows.nth(2).click()
    await rows.nth(3).click({ modifiers: ['Control'] })
    await rows.nth(3).click({ button: 'right' })
    await win.getByRole('menuitem', { name: '批量编辑歌曲信息…' }).click()
    return win.getByRole('dialog', { name: '批量编辑歌曲信息' })
  }

  const editor = await selectTwo()
  const albumInput = editor.locator('input[data-field="album"]')
  await albumInput.waitFor()
  assert.equal(await albumInput.isDisabled(), true, '批量编辑默认不修改任何字段')
  await editor.getByRole('checkbox', { name: '修改专辑', exact: true }).check()
  assert.equal(await albumInput.isDisabled(), false)
  const album = 'E2E 批量专辑'
  await albumInput.fill(album)
  await editor.getByRole('button', { name: '保存 2 首', exact: true }).click()
  await win.getByRole('dialog', { name: '保存到这些音乐文件？' }).getByRole('button', { name: '保存', exact: true }).click()
  await win.getByText('已保存 2 首歌曲的信息').waitFor()
  await editor.waitFor({ state: 'detached' })

  const editor2 = await selectTwo()
  await editor2.getByRole('checkbox', { name: '修改专辑', exact: true }).check()
  assert.equal(await editor2.locator('input[data-field="album"]').inputValue(), album, '重新读取应看到写入后的专辑')
  await win.keyboard.press('Escape')
  await editor2.waitFor({ state: 'detached' })
})

test('会话过期后使用设备令牌静默续期', async () => {
  await fetch(`http://${SERVER}/__mock/expire`)
  await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '专辑', exact: true }).click()
  await win.getByRole('heading', { name: '专辑' }).waitFor()
  await win.locator('.grid .card').first().waitFor()
})

test('搜索', async () => {
  await win.keyboard.press('Control+F')
  await win.keyboard.type('周杰伦')
  await win.getByRole('heading', { name: /周杰伦/ }).waitFor()
  await win.locator('.artist-card, .card').first().waitFor()

  // 搜索页不订阅 dsm:favorite-changed，且 api.search 返回共享的歌单缓存对象；
  // SongList 内部的红心覆盖必须让这一行重绘。
  const searchRow = win.locator('.songlist .song-row:not(.song-head)').first()
  await searchRow.waitFor()
  await searchRow.hover()
  await searchRow.getByRole('button', { name: '喜欢', exact: true }).click()
  await searchRow.getByRole('button', { name: '取消喜欢', exact: true }).waitFor()
  await searchRow.getByRole('button', { name: '取消喜欢', exact: true }).click()
  await searchRow.getByRole('button', { name: '喜欢', exact: true }).waitFor()
})

test('切换页面后立刻搜索，输入不丢字；离开搜索页后清空搜索框', async () => {
  const nav = win.getByRole('navigation', { name: '主导航' })
  const input = win.locator('[data-search-input]')
  for (let i = 0; i < 6; i++) {
    const q = i % 2 ? '林俊杰' : '陈奕迅'
    await nav.getByRole('link', { name: i % 2 ? '歌曲' : '专辑', exact: true }).click()
    await win.keyboard.press('Control+F')
    await win.keyboard.type(q)
    assert.equal(await input.inputValue(), q, `第 ${i + 1} 次输入被清空`)
    await win.getByRole('heading', { name: `“${q}”的搜索结果` }).waitFor()
    assert.equal(await input.inputValue(), q, '跳到搜索页后应保留输入')
  }
  await nav.getByRole('link', { name: '主页', exact: true }).click()
  await win.getByRole('heading', { name: '主页' }).waitFor()
  await until(async () => (await input.inputValue()) === '', '离开搜索页后应清空搜索框')
})

test('重启后保持登录并恢复播放队列与位置', async () => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.getByRole('slider', { name: '播放进度' }).focus()
  await win.keyboard.press('PageUp') // 前进 20 秒
  await bar.getByRole('button', { name: '暂停', exact: true }).click()
  await bar.getByRole('button', { name: '播放', exact: true }).waitFor()
  const title = await bar.locator('.pb-title').innerText()
  await app.close()

  await launch()
  const bar2 = win.getByRole('contentinfo', { name: '播放器' })
  await bar2.locator('.pb-title').getByText(title, { exact: true }).waitFor()
  const pos = await bar2.locator('.pb-time').first().innerText()
  const [m, s] = pos.split(':').map(Number)
  assert.ok(m * 60 + s >= 15, `播放位置应已恢复，实际为 ${pos}`)
  await bar2.getByRole('button', { name: '播放', exact: true }).click()
  await bar2.getByRole('button', { name: '暂停', exact: true }).waitFor()
})

test('封面磁盘缓存：重启后不再向 NAS 请求已显示过的封面', async () => {
  const mockCovers = (method = 'GET') => fetch(`http://${SERVER}/__mock/covers`, { method }).then((r) => r.json())
  const openAlbums = async () => {
    await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '专辑', exact: true }).click()
    await win.getByRole('heading', { name: '专辑' }).waitFor()
    await win.waitForFunction(() => document.querySelectorAll('.grid .cover img.loaded').length >= 8)
    return win.evaluate(() => [...document.querySelectorAll('.grid .cover')].filter((c) => c.querySelector('img.loaded')).map((c) => c.dataset.cover))
  }
  const toMockKey = (k) => {
    const [coverId, px] = k.split('@')
    const [kind, id] = coverId.split(':')
    const method = { album: 'getalbumcover', artist: 'getartistcover', song: 'getsongcover' }[kind]
    const size = +px <= 160 ? 'small' : +px <= 600 ? 'medium' : +px <= 1024 ? 'large' : 'original'
    return `${method}:${id}@${size}`
  }

  const shown = await openAlbums()
  const requested = await mockCovers()
  for (const k of shown) assert.ok(requested.includes(toMockKey(k)), `首次显示的封面应来自 NAS：${k}`)

  await mockCovers('DELETE')
  await app.close()
  await launch()
  const shownAgain = await openAlbums()
  const both = shownAgain.filter((k) => shown.includes(k))
  assert.ok(both.length >= 4, `重启后应再次显示之前的封面，实际只有 ${both.length} 张`)
  const refetched = (await mockCovers()).filter((k) => shown.map(toMockKey).includes(k))
  assert.deepEqual(refetched, [], '已缓存的封面不应再向 NAS 请求')

  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.getByRole('button', { name: '播放', exact: true }).click()
  await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
})

test('外观：切换主题色与壁纸（含自选图片），重启后保持', async () => {
  const cssVar = (name) => win.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name)
  const openPanel = async () => {
    await win.getByRole('button', { name: '账户菜单' }).click()
    await win.getByText('外观、主题色与壁纸…').click()
    return win.getByRole('dialog', { name: '外观' })
  }
  const stubDialog = () => app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, join(root, 'build/icon.png'))

  let panel = await openPanel()
  await panel.getByRole('radio', { name: '墨绿' }).click()
  assert.equal(await win.evaluate(() => document.documentElement.dataset.palette), 'green')
  assert.equal(await cssVar('--accent'), '#0f7a5a')

  await panel.getByRole('radio', { name: '极光' }).click()
  await win.locator('.wallpaper.wp-aurora').waitFor({ state: 'attached' })
  assert.ok(await win.locator('.root.wp').count(), '有壁纸时界面应切换为半透明')

  await stubDialog()
  await panel.getByRole('radio', { name: '选择图片…' }).click()
  await until(async () => /^url\("blob:/.test(await win.locator('.wallpaper').evaluate((el) => el.style.backgroundImage)), '应显示自选图片壁纸')
  await panel.getByRole('radio', { name: '自选图片' }).waitFor()
  await win.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })

  await app.close()
  await launch()
  await win.getByRole('contentinfo', { name: '播放器' }).waitFor()
  assert.equal(await win.evaluate(() => document.documentElement.dataset.palette), 'green')
  await until(async () => /^url\("blob:/.test((await win.locator('.wallpaper').evaluate((el) => el.style.backgroundImage).catch(() => '')) || ''), '重启后应保留自选壁纸')

  panel = await openPanel()
  await panel.getByRole('button', { name: '移除自选图片' }).click()
  await win.locator('.wallpaper').waitFor({ state: 'detached' })
  await panel.getByRole('radio', { name: '经典红' }).click()
  assert.equal(await cssVar('--accent'), '#fa233b')
  await panel.getByRole('button', { name: '完成' }).click()

  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.getByRole('button', { name: '播放', exact: true }).click()
  await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
})

test('悬浮球：显示当前歌曲，并能控制播放与音量', async (t) => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  const title = await bar.locator('.pb-title').innerText()
  assert.equal(await ballVisible(), false, '默认只在主窗口隐藏时显示')

  await win.evaluate(() => window.dsm.setPrefs({ ballMode: 'always' }))
  t.after(() => win.evaluate(() => window.dsm.setPrefs({ ballMode: 'hidden' })).catch(() => {}))
  const ball = await ballPage()
  await until(ballVisible, '“始终显示”时应显示悬浮球')
  ball.setDefaultTimeout(15000)
  await ball.locator('.title').getByText(title, { exact: true }).waitFor()

  await ball.locator('.orb').hover()
  await ball.locator('.stage[data-expanded]').waitFor()
  await ball.locator('.sub').waitFor()
  assert.ok((await ball.locator('.sub').innerText()).length > 0)
  await ball.getByRole('button', { name: '暂停', exact: true }).click()
  await win.waitForFunction(() => document.title.startsWith('⏸'), null, poll)
  await ball.getByRole('button', { name: '播放', exact: true }).click()
  await win.waitForFunction(() => !document.title.startsWith('⏸'), null, poll)

  await ball.getByRole('button', { name: '下一首' }).click()
  await until(async () => (await bar.locator('.pb-title').innerText()) !== title, '应切到下一首')
  const next = await bar.locator('.pb-title').innerText()
  await ball.locator('.title').getByText(next, { exact: true }).waitFor()

  const volume = () => win.evaluate(() => JSON.parse(localStorage.getItem('dsm:volume')) ?? 0.8)
  const vol = await volume()
  await ball.locator('.orb').hover()
  await ball.mouse.wheel(0, 120)
  await until(async () => (await volume()) < vol, '滚轮向下应降低音量')
  await ball.locator('.hud').waitFor()

  await win.evaluate(() => window.dsm.setPrefs({ ballMode: 'hidden' }))
  await until(async () => !(await ballVisible()), '“主窗口隐藏时显示”且主窗口可见时应隐藏悬浮球')
})

test('关闭窗口后停留在托盘，音乐继续播放', async () => {
  const info = await win.evaluate(() => window.dsm.trayInfo())
  assert.ok(info.available, '应已创建托盘图标')
  await win.evaluate(() => window.dsm.setPrefs({ closeToTray: true }))
  await win.waitForFunction(() => !document.title.startsWith('⏸') && document.title !== '群晖音乐')

  await closeMain()
  assert.equal(await mainVisible(), false, '窗口应隐藏而不是关闭')
  await until(ballVisible, '主窗口隐藏后应显示悬浮球')
  const before = await win.evaluate(() => document.querySelector('.pb-time').textContent)
  await win.waitForFunction((t) => document.querySelector('.pb-time').textContent !== t, before, poll)

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('ball.html') && !w.webContents.getURL().includes('lyrics.html')).webContents.send('player:command', 'toggle'))
  await win.waitForFunction(() => document.title.startsWith('⏸'), null, poll)

  await app.evaluate(({ app }) => app.emit('second-instance'))
  assert.equal(await mainVisible(), true)
  await until(async () => !(await ballVisible()), '主窗口显示后应隐藏悬浮球')
})

// 回归：悬浮球隐藏再显示后按钮和拖动都失效
test('悬浮球：主窗口反复显示 / 隐藏后，悬浮球仍可控制', async () => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  const ballBounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('ball.html'))?.getBounds())
  const nextOnBall = async () => {
    const ball = await ballPage()
    ball.setDefaultTimeout(15000)
    await ball.locator('.orb').hover()
    await ball.locator('.stage[data-expanded]').waitFor()
    const title = await bar.locator('.pb-title').innerText()
    await ball.getByRole('button', { name: '下一首' }).click()
    await until(async () => (await bar.locator('.pb-title').innerText()) !== title, '悬浮球的“下一首”应切歌')
    const playing = await win.evaluate(() => !document.title.startsWith('⏸'))
    await ball.locator('.ctrl.main').click()
    await win.waitForFunction((p) => document.title.startsWith('⏸') === p, playing, poll)
    return ball
  }

  let lastBounds = null
  for (let round = 0; round < 3; round++) {
    await closeMain()
    await until(ballVisible, `第 ${round + 1} 次隐藏主窗口后应显示悬浮球`)
    const before = await ballBounds()
    const ball = await nextOnBall()
    // 点击圆球会打开主窗口并销毁悬浮球窗口；窗口在点击过程中关闭时 Playwright 会报 target closed
    await ball.locator('.orb').click().catch((e) => { if (!/closed/i.test(e.message)) throw e })
    await until(mainVisible, '点击圆球应打开主窗口')
    await until(async () => !(await windows()).some((w) => w.kind === 'ball'), '悬浮球隐藏时应销毁窗口')
    if (round) assert.deepEqual(lastBounds, before, '重新创建后应留在原位置')
    lastBounds = before
  }
  await closeMain()
  await until(ballVisible, '再次隐藏主窗口后应显示悬浮球')
  await nextOnBall()
  await app.evaluate(({ app }) => app.emit('second-instance'))
  await until(async () => !(await ballVisible()), '主窗口显示后应隐藏悬浮球')
})

test('在线更新：检查、显示直连地址并下载校验', async () => {
  await app.evaluate(({ app }) => app.emit('second-instance'))
  await until(mainVisible, '主窗口应可见')

  await win.getByRole('button', { name: '账户菜单' }).click()
  await win.getByRole('menuitem', { name: '检查更新…' }).click()

  const dialog = win.getByRole('dialog', { name: '软件更新' })
  await dialog.waitFor()
  await dialog.getByText(`最新版本 ${UPDATE_VERSION}`).waitFor()
  assert.match(await dialog.locator('.update-notes').innerText(), /测试更新/)
  await dialog.getByText('直连', { exact: true }).waitFor()
  await dialog.getByText(`http://127.0.0.1:${updatePort}${UPDATE_ASSET_PATH}`).waitFor()

  await dialog.getByRole('button', { name: '下载并安装' }).click()
  await dialog.getByText('已下载', { exact: true }).waitFor({ timeout: 15000 })
  await dialog.getByRole('button', { name: UPDATE_INSTALL_LABEL }).waitFor()
  const file = join(userData, 'updates', UPDATE_ASSET_NAME)
  await until(() => existsSync(file), '安装包应下载到 userData/updates')
  assert.equal(updateRequests.api, 1, '应只请求一次更新接口')
  assert.equal(updateRequests.download, 1, '直连成功时不应再请求镜像')

  await dialog.getByRole('button', { name: '关闭' }).click()
  await dialog.waitFor({ state: 'detached' })
  const banner = win.locator('.update-banner')
  if (await banner.count()) await banner.getByRole('button', { name: '稍后提醒' }).click()
})

test('MCP 服务：启用后可通过命名管道调用工具', { skip: process.platform !== 'win32' }, async () => {
  await app.evaluate(({ app }) => app.emit('second-instance'))
  await until(mainVisible, '主窗口应可见')

  const info = await win.evaluate(() => window.dsm.mcpSetEnabled(true))
  assert.equal(info.supported, true)
  assert.equal(info.enabled, true)
  assert.equal(info.running, true, info.error || 'MCP 服务应启动')

  const socket = net.connect(info.pipe)
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const { send, read } = lineRpc(socket)
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } })
  const init = await read()
  assert.equal(init.result.serverInfo.name, 'dsm-music')

  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const list = await read()
  const names = list.result.tools.map((t) => t.name)
  assert.ok(names.includes('search_library'))
  assert.ok(names.includes('get_now_playing'))
  assert.ok(names.includes('play_songs'))

  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_now_playing', arguments: {} } })
  const now = await read()
  const snapshot = JSON.parse(now.result.content[0].text)
  assert.ok(snapshot.song?.title, '应返回当前歌曲')

  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_albums', arguments: { limit: 5 } } })
  const albums = await read()
  const page = JSON.parse(albums.result.content[0].text)
  assert.ok(page.total > 0, '资料库应能读取专辑')

  socket.destroy()
  const off = await win.evaluate(() => window.dsm.mcpSetEnabled(false))
  assert.equal(off.running, false)
  assert.equal(off.enabled, false)
})

test('MCP CLI：独立 exe 可直接作为 stdio 客户端', { skip: process.platform !== 'win32' || !existsSync(MCP_CLI) }, async () => {
  await app.evaluate(({ app }) => app.emit('second-instance'))
  await until(mainVisible, '主窗口应可见')
  const info = await win.evaluate(() => window.dsm.mcpSetEnabled(true))
  assert.equal(info.running, true, info.error || 'MCP 服务应启动')

  const child = spawn(MCP_CLI, [], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString() })
  const read = lineReader(child.stdout)
  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`)
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e-cli', version: '1' } } })
    const init = await read()
    assert.equal(init.result.serverInfo.name, 'dsm-music', stderr)

    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const list = await read()
    assert.ok(list.result.tools.some((t) => t.name === 'get_now_playing'))
  } finally {
    child.stdin.end()
    child.kill()
    await win.evaluate(() => window.dsm.mcpSetEnabled(false))
  }
})

test('关闭“最小化到托盘”后，关闭窗口即退出', async () => {
  await win.evaluate(() => window.dsm.setPrefs({ closeToTray: false }))
  const exited = new Promise((resolve) => app.process().once('exit', resolve))
  await closeMain()
  await exited
})
