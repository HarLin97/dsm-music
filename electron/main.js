const { app, BrowserWindow, ipcMain, protocol, net, session, safeStorage, nativeTheme, shell, nativeImage, dialog, clipboard } = require('electron')
const path = require('path')
const fs = require('fs')
const { friendlyError, abortAfter, streamWithIdle } = require('./util')
const { normalizeBase, hostOf, coverUrl, authErrorText, isSessionError, coverSessionStatus, sessionHeaders, withSession } = require('./synology')
const { createDsmClient } = require('./dsmClient')
const { createQuickConnect, quickConnectIdOf } = require('./quickconnect')
const { createTray, BALL_MODES } = require('./tray')
const { createBall } = require('./ball')
const { createLyrics } = require('./lyricsWindow')
const { createCoverCache, coverKey } = require('./coverCache')
const { fetchLrclib } = require('./lyricsSource')
const { createUpdater } = require('./updater')
const { createUpdateHttp } = require('./updateHttp')
const { createMcpService, pipeName } = require('./mcp')
const { createMcpServer, MCP_TOOLS } = require('./mcp/handlers')
const { createLibrary } = require('./mcp/library')
const { createMcpDsm } = require('./mcp/dsm')
const { createPlayerBridge } = require('./mcp/player')

const isDev = process.env.NODE_ENV === 'development'
const userData = process.env.DSM_USER_DATA
  ? path.resolve(process.env.DSM_USER_DATA)
  : path.join(app.getPath('appData'), 'DSMusic')
app.setPath('userData', userData)

// 网关对非 ASCII 请求头可能报错，保持纯 ASCII UA。
app.userAgentFallback = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36 DSMusic/${app.getVersion()}`

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'dsm',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
])

// ---------- 会话状态 ----------
// 群晖登录后拿到 sid + synotoken；did 是“记住此设备”的设备令牌。
const state = {
  base: '',
  account: '',
  password: '',
  sid: '',
  synotoken: '',
  did: '',
  apiPaths: {},
  qcId: '', // QuickConnect ID；为空表示直连
  qcOrigin: '', // https://<id>.<region>.quickconnect.to
  qcPingpongPath: '',
  serverLabel: '', // 界面上显示的服务器（QC 时是 <id>.quickconnect.to）
  playing: false, // 由 player:state 同步，供音频流空闲判定：用户暂停时不掐断流
}
let dsm = null // app.whenReady 后创建（依赖 net.fetch）
let qcResolver = null
let qcCached = null // 短时间复用同一个 QC ID 的解析结果，避免登录页探测与登录各建一次中继

const storeFile = () => path.join(app.getPath('userData'), 'session.bin')
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json')

const trustedHosts = new Set()
const trustHost = (url) => { const h = hostOf(url); if (h) trustedHosts.add(h) }
const verifyCert = (req, cb) => cb(trustedHosts.has(String(req.hostname).toLowerCase().replace(/^\[(.*)\]$/, '$1')) ? 0 : -3)

// QuickConnect 中继要求 Origin/Referer，且这两个头不能靠 fetch 的 headers 可靠设置；
// 用 webRequest 统一补上（只针对 Synology 的 *.quickconnect.to）。
function installQuickConnectHeaders() {
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    try {
      const u = new URL(details.url)
      // 只给中继 origin（<id>.<region>.quickconnect.to/.cn）补头；global / control host
      // 是普通的 Serv.php 接口，不需要 Origin。
      const isRelay = u.hostname.endsWith('.quickconnect.to') || u.hostname.endsWith('.quickconnect.cn')
      if (isRelay && u.hostname.split('.').length >= 3) {
        details.requestHeaders.Origin = u.origin
        details.requestHeaders.Referer = u.origin
      }
    } catch {}
    callback({ requestHeaders: details.requestHeaders })
  })
}

function authHeaders() {
  // QC 走 Electron 会话的 Cookie jar（中继 pingpong 与 id=sid 都由它保存/发送），
  // 手动 Cookie 头会覆盖 jar，所以这里只补 SynoToken。
  if (state.qcId) return state.synotoken ? { 'X-SYNO-TOKEN': state.synotoken } : {}
  return sessionHeaders(state.sid, state.synotoken)
}

// QC 登录成功后把 DSM 的 id=<sid> 写进会话 Cookie，后续请求由 jar 自动携带。
async function setQcSessionCookie() {
  if (!state.qcId || !state.qcOrigin || !state.sid) return
  try {
    await session.defaultSession.cookies.set({
      url: state.qcOrigin,
      name: 'id',
      value: state.sid,
      path: '/',
      secure: true,
      httpOnly: true,
    })
  } catch {}
}

async function clearQcSessionCookie() {
  if (!state.qcOrigin) return
  try { await session.defaultSession.cookies.remove(state.qcOrigin, 'id') } catch {}
}

// 解析用户输入：QuickConnect ID / *.quickconnect.to 走 QC；其余按直连地址处理。
// commit=false 用于登录页的预检，避免并发的探测请求覆盖已经登录的 state。
async function resolveServer(input, { commit = true } = {}) {
  const qcId = quickConnectIdOf(input)
  if (qcId) {
    let cached = qcCached && qcCached.id === qcId && Date.now() - qcCached.at < 60_000 ? qcCached : null
    if (!cached) {
      qcResolver ||= createQuickConnect({
        fetchImpl: (url, opts) => net.fetch(url, { ...opts, bypassCustomProtocolHandlers: true }),
      })
      // 解析失败时不改 state，避免把已经保存的直连/QC 会话弄坏。
      const r = await qcResolver.resolve(qcId)
      cached = { id: r.id, at: Date.now(), origin: r.origin, pingpongPath: r.pingpongPath, label: `${r.id}.quickconnect.to` }
      qcCached = cached
    }
    if (commit) {
      Object.assign(state, {
        qcId,
        qcOrigin: cached.origin,
        qcPingpongPath: cached.pingpongPath,
        base: cached.origin,
        serverLabel: cached.label,
      })
    }
    return { quickConnect: true, base: cached.origin, label: cached.label }
  }
  const base = normalizeBase(input)
  if (!base) throw new Error('请输入服务器地址或 QuickConnect ID')
  // 预检也需要信任用户填写的直连主机，才能用自签名证书完成 queryInfo。
  trustHost(base)
  if (commit) {
    Object.assign(state, {
      qcId: '',
      qcOrigin: '',
      qcPingpongPath: '',
      base,
      serverLabel: base,
    })
  }
  return { quickConnect: false, base, label: base }
}

const TIMEOUT = { api: 15000, cover: 30000, stream: 30000, streamIdle: 15000 }

function saveSession() {
  try {
    const payload = JSON.stringify({
      base: state.base,
      account: state.account,
      password: state.password,
      sid: state.sid,
      synotoken: state.synotoken,
      did: state.did,
      apiPaths: state.apiPaths,
      qcId: state.qcId,
      serverLabel: state.serverLabel,
    })
    const buf = safeStorage.isEncryptionAvailable()
      ? Buffer.concat([Buffer.from('E1'), safeStorage.encryptString(payload)])
      : Buffer.concat([Buffer.from('P0'), Buffer.from(payload, 'utf8')])
    fs.writeFileSync(storeFile(), buf)
  } catch (e) { console.error('saveSession failed', e) }
}

function loadSession() {
  try {
    const buf = fs.readFileSync(storeFile())
    const tag = buf.subarray(0, 2).toString()
    const body = buf.subarray(2)
    const json = tag === 'E1' ? safeStorage.decryptString(body) : body.toString('utf8')
    Object.assign(state, JSON.parse(json))
    if (state.qcId && !state.serverLabel) state.serverLabel = `${state.qcId}.quickconnect.to`
    if (!state.serverLabel) state.serverLabel = state.base
    trustHost(state.base)
    return !!(state.base && state.sid)
  } catch { return false }
}

async function clearSession() {
  await clearQcSessionCookie()
  state.base = ''
  state.account = ''
  state.password = ''
  state.sid = ''
  state.synotoken = ''
  state.did = ''
  state.apiPaths = {}
  state.qcId = ''
  state.qcOrigin = ''
  state.qcPingpongPath = ''
  state.serverLabel = ''
  try { fs.unlinkSync(storeFile()) } catch {}
}

// API 路径由 SYNO.API.Info 决定：不同 DSM/Audio Station 版本可能把
// AudioStation.* 放在 entry.cgi 或 AudioStation/*.cgi，不能写死。
async function refreshApiPaths() {
  const info = await dsm.queryInfo(state.base, {
    headers: authHeaders(),
    path: state.qcId ? 'entry.cgi' : 'query.cgi',
  })
  const next = {}
  for (const [name, meta] of Object.entries(info || {})) {
    if (name.startsWith('SYNO.AudioStation.') && meta && meta.path) next[name] = meta.path
  }
  if (Object.keys(next).length) state.apiPaths = next
  return next
}

function readPrefs() {
  try { return JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) } catch { return {} }
}
function writePrefs(p) {
  try { fs.writeFileSync(prefsFile(), JSON.stringify(p)) } catch {}
}

// ---------- 主窗口、托盘与悬浮球 ----------
let mainWindow = null
let tray = null
let ball = null
let lyricsWin = null
let updater = null
let mcp = null
let mcpLibrary = null
let mainHidden = false // 主窗口被用户隐藏到托盘或最小化（启动时窗口还没显示出来不算）
let quitting = false // 为 true 时关闭窗口即退出，不再最小化到托盘

const playerBridge = createPlayerBridge({ getWindow: () => mainWindow })

// 关闭窗口时最小化到托盘：Windows 默认开启，可在账户菜单或托盘菜单中关闭
const closeToTray = () => readPrefs().closeToTray ?? process.platform === 'win32'

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { mainWindow = createWindow(); return }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function quitApp() {
  quitting = true
  app.quit()
}

// 播放控制命令统一由主窗口的渲染进程执行（播放器在那里）
const playerCommand = (cmd, arg) => mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send('player:command', cmd, arg)

// 悬浮球显示方式：always 始终显示｜hidden 主窗口隐藏或最小化时显示（默认）｜off 关闭
const ballMode = () => (BALL_MODES.some(([m]) => m === readPrefs().ballMode) ? readPrefs().ballMode : 'hidden')
function setBallMode(mode) {
  writePrefs({ ...readPrefs(), ballMode: mode })
  syncBall()
  tray?.refresh()
}
function syncBall() {
  if (!ball) return
  const mode = ballMode()
  ball.setVisible(!quitting && (mode === 'always' || (mode === 'hidden' && mainHidden)))
}

// 托盘菜单里显示的当前歌曲封面（从封面磁盘缓存读取）
async function coverImage(coverId) {
  if (!covers || !state.base || !coverId) return null
  const url = coverUrl(state.base, coverId, 'small')
  if (!url) return null
  const r = await covers.get(coverKey(state.base, coverId, 'small'), url)
  if (r.status !== 200) return null
  const src = nativeImage.createFromBuffer(r.body)
  if (src.isEmpty()) return null
  const img = src.resize({ width: 16, height: 16, quality: 'best' })
  img.addRepresentation({ scaleFactor: 2, width: 16, height: 16, buffer: src.resize({ width: 32, height: 32, quality: 'best' }).toPNG() })
  return img
}

function loadPage(win, page) {
  if (isDev) win.loadURL(`http://localhost:5173/${page}`)
  else win.loadFile(path.join(__dirname, '..', 'dist', page))
}

function setupBall() {
  ball = createBall({
    preload: path.join(__dirname, 'ballPreload.js'),
    load: (win) => loadPage(win, 'ball.html'),
    readPrefs,
    writePrefs,
    command: playerCommand,
    showMain: showMainWindow,
    menu: () => [
      { label: '显示群晖音乐', click: showMainWindow },
      { type: 'separator' },
      { label: '悬浮球', submenu: BALL_MODES.map(([mode, label]) => ({ label, type: 'radio', checked: ballMode() === mode, click: () => setBallMode(mode) })) },
      { label: '隐藏悬浮球', click: () => setBallMode('off') },
      { type: 'separator' },
      { label: '退出', click: quitApp },
    ],
  })
  syncBall()
}

// 打开主窗口里的“悬浮歌词样式”面板。主窗口可能是刚重建的，页面还没就绪，
// 所以幂等重发几次（重复打开是幂等的，不会闪烁或叠加）。
function openLyricsSettings() {
  showMainWindow()
  const send = () => mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send('lyrics:open-settings')
  send()
  setTimeout(send, 400)
  setTimeout(send, 1200)
}

// 悬浮歌词：开关状态持久化在 prefs.lyricsOn；样式存在 prefs.lyricsStyle，位置存在 prefs.lyrics
const lyricsOn = () => readPrefs().lyricsOn === true
function setLyricsOn(on) {
  writePrefs({ ...readPrefs(), lyricsOn: !!on })
  syncLyrics()
  tray?.refresh()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('lyrics:on-changed', !!on)
}
function syncLyrics() {
  if (!lyricsWin) return
  lyricsWin.setVisible(!quitting && lyricsOn())
}

function setupLyrics() {
  lyricsWin = createLyrics({
    preload: path.join(__dirname, 'lyricsPreload.js'),
    menuPreload: path.join(__dirname, 'lyricsMenuPreload.js'),
    load: (win) => loadPage(win, 'lyrics.html'),
    readPrefs,
    writePrefs,
    command: playerCommand,
    openSettings: openLyricsSettings,
    onClose: () => setLyricsOn(false),
    onStyleChanged: () => tray?.refresh(),
    menu: () => {
      const s = readPrefs().lyricsStyle || {}
      return [
        { label: '竖排显示', type: 'checkbox', checked: !!s.vertical, click: (it) => setLyricsStyle({ vertical: it.checked }) },
        { label: '显示翻译', type: 'checkbox', checked: s.showTranslation !== false, click: (it) => setLyricsStyle({ showTranslation: it.checked }) },
        { label: '显示下一句', type: 'checkbox', checked: !!s.showNext, click: (it) => setLyricsStyle({ showNext: it.checked }) },
        { label: '鼠标穿透', type: 'checkbox', checked: !!s.clickThrough, click: (it) => setLyricsStyle({ clickThrough: it.checked }) },
        { type: 'separator' },
        { label: '歌词样式…', click: openLyricsSettings },
        { label: '重置位置', click: () => lyricsWin?.resetPosition() },
        { type: 'separator' },
        { label: '关闭悬浮歌词', click: () => setLyricsOn(false) },
      ]
    },
  })
  syncLyrics()
}

function setLyricsStyle(patch) {
  const merged = { ...(readPrefs().lyricsStyle || {}), ...patch }
  if (lyricsWin) lyricsWin.setStyle(merged)
  else {
    writePrefs({ ...readPrefs(), lyricsStyle: merged })
    tray?.refresh()
  }
}

function setupTray() {
  try {
    tray = createTray({
      show: showMainWindow,
      command: playerCommand,
      getCloseToTray: closeToTray,
      setCloseToTray: (on) => writePrefs({ ...readPrefs(), closeToTray: on }),
      getBallMode: ballMode,
      setBallMode,
      getLyricsOn: lyricsOn,
      setLyricsOn,
      openLyricsSettings,
      checkUpdate: () => { showMainWindow(); openUpdate(); updater?.check({ manual: true }).catch(() => {}) },
      showUpdate: openUpdate,
      updateSupported: updateSupported(),
      coverImage,
      quit: quitApp,
    })
  } catch (e) {
    // 某些 Linux 桌面没有托盘区域，此时关闭窗口就直接退出
    console.error('[tray] 创建失败：', e.message)
  }
}

// ---------- 在线升级 ----------
// Windows（安装版 / 便携版）、Linux（AppImage 原地替换，deb 交给系统安装器）和 macOS（zip 替换 .app）
// 都支持应用内更新。
const updateSupported = () => ['win32', 'darwin', 'linux'].includes(process.platform)

// macOS 的 .app 包路径：<bundle>/Contents/MacOS/<exe>。运行在 App Translocation 时路径不可写，
// updater 会给出提示要求先移动到“应用程序”。
function macBundlePath() {
  if (process.platform !== 'darwin') return ''
  const exe = app.getPath('exe')
  const bundle = path.dirname(path.dirname(path.dirname(exe)))
  return bundle.endsWith('.app') ? bundle : ''
}

// 只有真正从 AppImage 启动时才启用原地替换；避免用户环境里残留的 APPIMAGE 让 deb 版误判。
function runningAppImage() {
  if (process.platform !== 'linux') return ''
  const file = process.env.APPIMAGE || ''
  try { return file && fs.statSync(file).isFile() ? file : '' } catch { return '' }
}

// GitHub 加速前缀可用 DSM_UPDATE_MIRRORS 覆盖（逗号分隔），便于测试或临时调整。
function updateMirrors() {
  const raw = process.env.DSM_UPDATE_MIRRORS
  if (raw === undefined) return undefined
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((prefix, i) => ({ id: `env-${i}`, label: `镜像 ${i + 1}`, prefix }))
}

function setupUpdater() {
  if (!updateSupported()) {
    updater = null
    return
  }
  const http = createUpdateHttp({ net, shell, app, userAgent: app.userAgentFallback })
  updater = createUpdater({
    currentVersion: app.getVersion(),
    repo: process.env.DSM_UPDATE_REPO || 'HarLin97/dsm-music',
    mirrors: updateMirrors(),
    adapter: http,
    storageDir: path.join(app.getPath('userData'), 'updates'),
    platform: process.platform,
    arch: process.arch,
    portableFile: process.env.PORTABLE_EXECUTABLE_FILE || '',
    appImagePath: runningAppImage(),
    appBundlePath: macBundlePath(),
    appExePath: process.platform === 'darwin' ? app.getPath('exe') : '',
    isPackaged: app.isPackaged,
    apiBase: process.env.DSM_UPDATE_API_BASE || undefined,
    pageBase: process.env.DSM_UPDATE_PAGE_BASE || undefined,
    allowHttp: process.env.DSM_UPDATE_ALLOW_HTTP === '1',
    autoCheck: readPrefs().updateAutoCheck !== false && process.env.DSM_UPDATE_AUTOCHECK !== '0',
    onState: (s) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:state', s)
      tray?.setUpdate?.(s)
    },
    onNotify: ({ type, state }) => {
      if (type === 'available') tray?.balloon?.(`发现新版本 ${state.latestVersion}`, '打开群晖音乐即可下载并安装')
      else if (type === 'downloaded') tray?.balloon?.('新版本已下载', '打开群晖音乐即可安装')
      else if (type === 'error') tray?.balloon?.('更新下载失败', state.error || '请检查网络后重试')
    },
    onInstall: quitApp,
  })
  updater.start()
}

// 主窗口可能是刚创建的，页面还没就绪；发送 update:open 后等渲染进程 ack，
// 未 ack 才重试。这样既不会漏掉加载中的窗口，也不会在用户已经关掉对话框后再次弹开。
let updateOpenSeq = 0
let updateOpenAcked = 0
function openUpdate() {
  showMainWindow()
  if (!mainWindow || mainWindow.isDestroyed()) return
  const id = ++updateOpenSeq
  const send = () => {
    if (id !== updateOpenSeq || updateOpenAcked === id || !mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('update:open', id)
  }
  send()
  const retry = (left) => {
    if (left <= 0 || id !== updateOpenSeq || updateOpenAcked === id || !mainWindow || mainWindow.isDestroyed()) return
    setTimeout(() => { send(); retry(left - 1) }, 500)
  }
  retry(3)
}

// 会话失效时的静默续期，并发请求共享同一次
let reloginInFlight = null
function relogin() {
  if (!reloginInFlight) {
    reloginInFlight = (async () => {
      if (!state.base || !state.account || !state.password) throw new Error('没有可用的登录信息')
      const r = await dsm.login(state.base, {
        account: state.account,
        password: state.password,
        did: state.did,
        rememberDevice: !!state.did,
      }, {
        path: state.qcId ? 'entry.cgi' : 'auth.cgi',
      })
      if (!r.ok) {
        if (state.qcId) qcCached = null
        throw new Error(authErrorText(r.code))
      }
      state.sid = r.sid
      state.synotoken = r.synotoken
      if (r.did) state.did = r.did
      if (state.qcId) await setQcSessionCookie()
      try { await refreshApiPaths() } catch {}
      saveSession()
      return true
    })().finally(() => { reloginInFlight = null })
  }
  return reloginInFlight
}

// ---------- 自定义图片（壁纸） ----------
// 选中的图片复制到 userData/<目录>/，原图被移动或删除也不影响；渲染进程通过 IPC 取回字节生成 blob URL。
const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' }
const IMAGE_MAX = 40 * 1024 * 1024
const imageDir = (name) => path.join(app.getPath('userData'), name)
function imageFile(name, basename) {
  try {
    const dir = imageDir(name)
    const file = fs.readdirSync(dir).find((f) => new RegExp(`^${basename}\\.\\w+$`).test(f))
    return file ? path.join(dir, file) : null
  } catch { return null }
}
async function chooseImage(win, { title, dir, basename }) {
  const r = await dialog.showOpenDialog(win, {
    title,
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: Object.keys(IMAGE_TYPES) }],
  })
  if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true }
  const src = r.filePaths[0]
  const ext = path.extname(src).slice(1).toLowerCase()
  if (!IMAGE_TYPES[ext]) return { ok: false, error: '不支持的图片格式' }
  if (fs.statSync(src).size > IMAGE_MAX) return { ok: false, error: '图片太大（超过 40 MB）' }
  const target = imageDir(dir)
  fs.rmSync(target, { recursive: true, force: true })
  fs.mkdirSync(target, { recursive: true })
  fs.copyFileSync(src, path.join(target, `${basename}.${ext}`))
  return { ok: true }
}
function readImage(name, basename) {
  const f = imageFile(name, basename)
  if (!f) return null
  try { return { data: fs.readFileSync(f), type: IMAGE_TYPES[path.extname(f).slice(1).toLowerCase()] } } catch { return null }
}
const wallpaperDir = () => imageDir('wallpaper')
const chooseWallpaper = (win) => chooseImage(win, { title: '选择壁纸', dir: 'wallpaper', basename: 'wallpaper' })
const lyricsBackgroundDir = () => imageDir('lyrics-background')
const chooseLyricsBackground = (win) => chooseImage(win, { title: '选择悬浮歌词背景图片', dir: 'lyrics-background', basename: 'background' })

// ---------- 封面磁盘缓存 ----------
let covers = null
const signedGet = async (url) => {
  const headers = authHeaders()
  const { signal, clear } = abortAfter(TIMEOUT.cover)
  try {
    const res = await net.fetch(withSession(url, state.sid), { headers, bypassCustomProtocolHandlers: true, signal })
    const body = Buffer.from(await res.arrayBuffer())
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
  } finally { clear() }
}

const proxyError = (e) => new Response(JSON.stringify({ success: false, error: { msg: friendlyError(e) } }), {
  status: 502,
  headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
})

// 群晖的写标签接口是 Audio Station Web UI 的 tag_editor.cgi（基于 TagLib），
// 不是公开的 SYNO.AudioStation.Tag。请求直接带 Audio Station 会话 Cookie。
const TAG_EDITOR_PATH = '/webman/3rdparty/AudioStation/tagEditorUI/tag_editor.cgi'
const TAG_ERRORS = {
  error_noprivilege: '没有修改标签的权限（请在 Audio Station 中为账号开启“编辑音乐标签”）',
  error_fs_ro: '音乐文件夹是只读的，无法写入',
  error_file_not_exist: '歌曲文件不存在',
}
const tagErrorText = (code) => {
  const key = code && typeof code === 'object' ? (code.code || code.message) : code
  return TAG_ERRORS[key] || (key ? `修改标签失败（${key}）` : '修改标签失败')
}
const validTagPath = (p) => typeof p === 'string' && p.startsWith('/') && !p.split('/').includes('..')
const TAG_BATCH_MAX = 100
// TagLib 的 apply 接口要求提交完整字段，所以批量编辑时渲染层会把未修改的字段
// 用每首歌读取到的原值补齐，再走这里统一编码。
function tagItem(path, tags = {}) {
  const text = (v) => (v === undefined || v === null ? '' : String(v))
  const int = (v) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : 0 }
  const item = {
    audioInfos: [{ path }],
    title: text(tags.title),
    artist: text(tags.artist),
    album: text(tags.album),
    album_artist: text(tags.albumArtist),
    composer: text(tags.composer),
    genre: text(tags.genre),
    year: int(tags.year),
    track: int(tags.track),
    disc: int(tags.disc),
  }
  // 批量编辑没有读取每首歌的内嵌歌词；省略该字段让 TagLib 保留原歌词
  if (tags.lyrics !== undefined) item.lyrics = text(tags.lyrics)
  return item
}
async function tagEditorRequest(fields) {
  if (!state.base) throw new Error('尚未登录')
  const res = await net.fetch(state.base + TAG_EDITOR_PATH, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(20000),
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { throw new Error(`标签服务器响应异常（HTTP ${res.status}）`) }
  return json
}

async function serveCover(u, target, prio) {
  try {
    const q = u.searchParams
    const method = q.get('method') || ''
    const kind = method === 'getalbumcover' ? 'album' : method === 'getartistcover' ? 'artist' : 'song'
    const key = coverKey(state.base, `${kind}:${q.get('id') || ''}`, q.get('size') || '')
    const r = await covers.get(key, target, prio)
    const status = coverSessionStatus(r.status, r.type, r.body)
    if (status !== r.status) {
      return new Response(r.body, {
        status,
        headers: { 'content-type': r.type || 'application/json', 'access-control-allow-origin': '*' },
      })
    }
    const headers = { 'content-type': r.type || 'application/octet-stream', 'access-control-allow-origin': '*', 'x-dsm-cache': r.source }
    if (r.status === 200) headers['cache-control'] = 'public, max-age=604800'
    return new Response(r.body, { status: r.status, headers })
  } catch (e) { return proxyError(e) }
}

function registerProxy() {
  protocol.handle('dsm', async (request) => {
    if (!state.base) return new Response('not configured', { status: 503 })
    const u = new URL(request.url)
    const api = u.searchParams.get('api') || ''
    const method = u.searchParams.get('method') || ''
    const apiPath = state.apiPaths[api]
    const targetPath = apiPath ? `/webapi/${apiPath}` : u.pathname
    const target = withSession(state.base + targetPath + u.search, state.sid)

    // 代理只服务于 Audio Station 接口：读请求走 GET，只有歌单写操作和 Song/setrating 允许 POST。
    // 不能让渲染层借它访问 DSM 其它 API 或发任意写请求。
    const isPlaylistWrite = api === 'SYNO.AudioStation.Playlist' && ['create', 'rename', 'delete', 'updatesongs'].includes(method)
    const isSongWrite = api === 'SYNO.AudioStation.Song' && method === 'setrating'
    const isWrite = isPlaylistWrite || isSongWrite
    if (request.method !== 'GET' && request.method !== 'HEAD' && !(request.method === 'POST' && isWrite)) return new Response('method not allowed', { status: 405 })
    if (!api.startsWith('SYNO.AudioStation.')) return new Response('forbidden', { status: 403 })

    if (covers && request.method === 'GET' && api === 'SYNO.AudioStation.Cover') {
      return serveCover(u, target, request.headers.get('x-dsm-prio') === '1')
    }

    const headers = new Headers()
    for (const h of ['range', 'content-type', 'accept', 'if-none-match', 'if-modified-since']) {
      const v = request.headers.get(h)
      if (v) headers.set(h, v)
    }
    for (const [k, v] of Object.entries(authHeaders())) headers.set(k, v)
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    let body = hasBody ? await request.arrayBuffer() : undefined
    // 自定义协议的 POST body 在部分 Electron/Windows 组合下无法可靠透传；
    // 写请求的参数都在 URL 里，直接用 URL 查询串重建表单 body。
    if (isWrite) {
      body = new URLSearchParams(u.searchParams).toString()
      headers.set('content-type', 'application/x-www-form-urlencoded')
    }

    const isStream = api === 'SYNO.AudioStation.Stream' && method === 'stream'
    if (isStream) {
      const controller = new AbortController()
      const headerTimer = setTimeout(() => controller.abort(new Error('音频流响应超时')), TIMEOUT.stream)
      try {
        const upstream = await net.fetch(target, { method: request.method, headers, body, bypassCustomProtocolHandlers: true, signal: controller.signal })
        clearTimeout(headerTimer)
        const out = new Headers(upstream.headers)
        out.set('access-control-allow-origin', '*')
        out.delete('content-encoding')
        out.delete('set-cookie')
        const stream = streamWithIdle(upstream.body, {
          idleMs: TIMEOUT.streamIdle,
          abort: (reason) => controller.abort(reason),
          isPaused: () => state.playing === false,
        })
        return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: out })
      } catch (e) {
        clearTimeout(headerTimer)
        return proxyError(e)
      }
    }

    const { signal, clear } = abortAfter(TIMEOUT.api)
    try {
      const upstream = await net.fetch(target, { method: request.method, headers, body, bypassCustomProtocolHandlers: true, signal })
      const out = new Headers(upstream.headers)
      out.set('access-control-allow-origin', '*')
      out.delete('content-encoding')
      out.delete('set-cookie')
      const buf = Buffer.from(await upstream.arrayBuffer())
      return new Response(buf, { status: upstream.status, statusText: upstream.statusText, headers: out })
    } catch (e) {
      return proxyError(e)
    } finally {
      clear()
    }
  })
}

// ---------- MCP 服务 ----------
// Windows 命名管道 + 独立 dsm-music-mcp.exe；默认关闭，prefs.mcpEnabled 控制。
const mcpSupported = () => process.platform === 'win32'

function mcpCliSource() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'bin', 'dsm-music-mcp.exe')
    : path.join(app.getAppPath(), 'resources', 'bin', 'dsm-music-mcp.exe')
}

// 把 CLI 复制到稳定的用户目录，避免便携版每次解压到不同临时路径导致客户端配置失效。
function ensureMcpCli() {
  if (!mcpSupported()) return ''
  const src = mcpCliSource()
  if (!fs.existsSync(src)) return ''
  const dir = path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'dsm-music', 'bin')
  const dest = path.join(dir, 'dsm-music-mcp.exe')
  try {
    fs.mkdirSync(dir, { recursive: true })
    const a = fs.statSync(src)
    const b = fs.existsSync(dest) ? fs.statSync(dest) : null
    if (!b || a.size !== b.size || a.mtimeMs > b.mtimeMs) fs.copyFileSync(src, dest)
    return dest
  } catch (e) {
    console.error('[mcp] 复制 CLI 失败：', e.message)
    return ''
  }
}

function mcpConfig() {
  const cli = ensureMcpCli()
  if (!cli) {
    return { cliPath: '', json: '', toml: '', error: '未找到 MCP CLI（resources/bin/dsm-music-mcp.exe），请先运行 npm run build:mcp-cli' }
  }
  const json = JSON.stringify({ mcpServers: { dsm_music: { command: cli } } }, null, 2)
  // TOML 单引号字符串保留反斜杠；路径里出现单引号时退回 JSON 转义的双引号字符串。
  const tomlPath = cli.includes("'") ? JSON.stringify(cli) : `'${cli}'`
  const toml = `[mcp_servers.dsm_music]\ncommand = ${tomlPath}\n`
  return { cliPath: cli, json, toml, error: '' }
}

function mcpInfo(status) {
  const s = status || mcp?.status() || { running: false, error: '', clients: 0, pipe: pipeName() }
  return {
    supported: mcpSupported(),
    enabled: readPrefs().mcpEnabled === true,
    tools: MCP_TOOLS,
    ...s,
  }
}

function sendMcpStatus(status) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('mcp:status', mcpInfo(status))
}

async function syncMcp() {
  const enabled = mcpSupported() && readPrefs().mcpEnabled === true
  if (!enabled) {
    mcp?.stop()
    mcp = null
    mcpLibrary = null
    sendMcpStatus()
    return
  }
  if (mcp) {
    mcp.start()
    sendMcpStatus()
    return
  }
  if (!dsm) return
  const dsmForMcp = createMcpDsm({ getState: () => state, getClient: () => dsm, relogin, getHeaders: authHeaders })
  mcpLibrary = createLibrary({ dsm: dsmForMcp })
  mcp = createMcpService({
    createServer: () => createMcpServer({ library: mcpLibrary, player: playerBridge, version: app.getVersion() }),
    onStatus: sendMcpStatus,
  })
  mcp.start()
  sendMcpStatus()
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('auth:restore', async () => {
    if (!loadSession()) return { ok: false }
    if (state.qcId) {
      try {
        await resolveServer(`${state.qcId}.quickconnect.to`)
        await setQcSessionCookie()
      } catch (e) {
        return {
          ok: true,
          account: state.account,
          server: state.serverLabel || `${state.qcId}.quickconnect.to`,
          offline: true,
          error: `QuickConnect 连接失败：${friendlyError(e)}`,
        }
      }
    }
    const ok = { ok: true, account: state.account, server: state.serverLabel || state.base }
    try { await refreshApiPaths() } catch {}
    let probe
    try {
      probe = await dsm.call(state.base, {
        api: 'SYNO.AudioStation.Song',
        method: 'list',
        version: 3,
        path: state.apiPaths['SYNO.AudioStation.Song'] || 'entry.cgi',
        params: { offset: 0, limit: 1, library: 'shared' },
        sid: state.sid,
        synotoken: state.synotoken,
        headers: authHeaders(),
        withCookie: !state.qcId,
      })
    } catch (e) {
      // 传输层失败（DNS / 连接被拒 / 响应体读取失败）→ 视为离线，仍进入应用
      return { ...ok, offline: true, error: friendlyError(e) }
    }
    if (probe.success) return ok
    const code = probe.error && probe.error.code
    if (!isSessionError(code)) return { ...ok, offline: true, error: '无法连接服务器' }
    try {
      await relogin()
      return ok
    } catch {
      return { ok: false, error: '登录已过期，请重新登录' }
    }
  })

  ipcMain.handle('auth:server-info', async (_e, { server }) => {
    try {
      const resolved = await resolveServer(server, { commit: false })
      const info = await dsm.queryInfo(resolved.base, {
        path: resolved.quickConnect ? 'entry.cgi' : 'query.cgi',
      })
      if (!info['SYNO.AudioStation.Song']) throw new Error('该 NAS 未安装 Audio Station')
      return { ok: true, server: resolved.label, audioStation: true, quickConnect: resolved.quickConnect }
    } catch (e) {
      return { ok: false, error: friendlyError(e) }
    }
  })

  ipcMain.handle('auth:login', async (_e, { server, account, password, otp, rememberDevice }) => {
    try {
      const resolved = await resolveServer(server)
      const r = await dsm.login(resolved.base, { account, password, otp, rememberDevice }, {
        path: resolved.quickConnect ? 'entry.cgi' : 'auth.cgi',
      })
      if (!r.ok) {
        if (resolved.quickConnect) qcCached = null
        return { ok: false, needOtp: [403, 406].includes(r.code), error: authErrorText(r.code), code: r.code }
      }
      Object.assign(state, {
        base: resolved.base,
        account,
        password,
        sid: r.sid,
        synotoken: r.synotoken,
        did: r.did || '',
        serverLabel: resolved.label,
      })
      if (resolved.quickConnect) await setQcSessionCookie()
      try { await refreshApiPaths() } catch {}
      saveSession()
      return { ok: true, account: state.account, server: state.serverLabel }
    } catch (e) {
      return { ok: false, error: friendlyError(e) }
    }
  })

  ipcMain.handle('auth:relogin', async () => {
    try { await relogin(); return { ok: true } } catch (e) { return { ok: false, error: e.message } }
  })

  ipcMain.handle('auth:logout', async () => {
    try {
      await dsm.logout(state.base, {
        sid: state.sid,
        headers: authHeaders(),
        path: state.qcId ? 'entry.cgi' : 'auth.cgi',
        withCookie: !state.qcId,
      })
    } catch {}
    await clearSession()
    return true
  })

  // 歌词兜底：NAS 没有歌词时由主进程查询 LRCLIB。渲染进程不直连外网。
  ipcMain.handle('lyrics:external', async (_e, song) => {
    try {
      return await fetchLrclib((url, opts) => net.fetch(url, opts), song || {})
    } catch (e) {
      return { lrc: '', error: friendlyError(e) }
    }
  })

  // 编辑歌曲标签：写回 NAS 上的音乐文件（TagLib），需要账号具备 tag_edit 权限。
  // 一次可以带多首歌，Audio Station 的 tag_editor.cgi 原生支持批量。
  ipcMain.handle('tags:load', async (_e, payload) => {
    const paths = Array.isArray(payload?.paths) ? [...new Set(payload.paths)] : []
    if (!paths.length || !paths.every(validTagPath)) return { ok: false, error: '歌曲路径无效' }
    if (paths.length > TAG_BATCH_MAX) return { ok: false, error: `一次最多编辑 ${TAG_BATCH_MAX} 首歌曲` }
    try {
      const r = await tagEditorRequest({ action: 'load', audioInfos: JSON.stringify(paths.map((path) => ({ path }))) })
      if (r?.error) return { ok: false, error: tagErrorText(r.error) }
      if (!r?.success) return { ok: false, error: '读取标签失败' }
      const files = r.files || []
      const missing = paths.length - files.length
      if (missing > 0 || r.read_fail_count) {
        return { ok: false, error: `有 ${Math.max(missing, r.read_fail_count || 0)} 首歌曲无法读取标签` }
      }
      const byPath = new Map(files.map((f) => [f.path, f]))
      return {
        ok: true,
        tags: paths.map((path, i) => ({
          ...(byPath.get(path) || files[i] || {}),
          path,
          lyrics: paths.length === 1 ? (r.lyrics || '') : '',
        })),
      }
    } catch (e) {
      return { ok: false, error: friendlyError(e) }
    }
  })

  ipcMain.handle('tags:apply', async (_e, payload) => {
    const updates = Array.isArray(payload?.updates) ? payload.updates : payload?.path ? [{ path: payload.path, tags: payload.tags }] : []
    if (!updates.length || !updates.every((u) => validTagPath(u?.path))) return { ok: false, error: '歌曲路径无效' }
    if (updates.length > TAG_BATCH_MAX) return { ok: false, error: `一次最多编辑 ${TAG_BATCH_MAX} 首歌曲` }
    const items = updates.map((u) => tagItem(u.path, u.tags || {}))
    try {
      const r = await tagEditorRequest({ action: 'apply', data: JSON.stringify(items) })
      if (r?.error) return { ok: false, error: tagErrorText(r.error) }
      if (!r?.success) return { ok: false, error: '保存标签失败' }
      const rawFailed = r.write_fail_files || []
      const failed = rawFailed.map((x) => (typeof x === 'string' ? x : x?.path)).filter(Boolean)
      if (rawFailed.length && !failed.length) return { ok: false, error: `文件写入失败（${rawFailed.length} 个）` }
      const byPath = new Map((r.files || []).map((f) => [f.path, f]))
      const tags = items
        .map((item) => {
          const path = item.audioInfos[0].path
          return { ...(byPath.get(path) || item), path, lyrics: item.lyrics }
        })
        .filter((t) => !failed.includes(t.path))
      if (!tags.length) return { ok: false, error: '文件写入失败', failed }
      return { ok: true, tags, failed }
    } catch (e) {
      return { ok: false, error: friendlyError(e) }
    }
  })

  ipcMain.handle('covers:stats', () => covers?.init().then(() => covers.stats()) ?? { count: 0, bytes: 0 })
  ipcMain.handle('covers:clear', async () => { await covers?.clear(); return true })
  ipcMain.handle('wallpaper:choose', (e) => chooseWallpaper(BrowserWindow.fromWebContents(e.sender)).catch((err) => ({ ok: false, error: err.message })))
  ipcMain.handle('wallpaper:get', () => readImage('wallpaper', 'wallpaper'))
  ipcMain.handle('wallpaper:clear', () => { fs.rmSync(wallpaperDir(), { recursive: true, force: true }); return true })
  ipcMain.handle('lyrics:choose-background', async (e) => {
    const r = await chooseLyricsBackground(BrowserWindow.fromWebContents(e.sender)).catch((err) => ({ ok: false, error: err.message }))
    if (r?.ok) lyricsWin?.notifyBackgroundChanged?.()
    return r
  })
  ipcMain.handle('lyrics:get-background', () => readImage('lyrics-background', 'background'))
  ipcMain.handle('lyrics:clear-background', () => { fs.rmSync(lyricsBackgroundDir(), { recursive: true, force: true }); lyricsWin?.notifyBackgroundChanged?.(); return true })
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    packaged: app.isPackaged,
    portable: !!process.env.PORTABLE_EXECUTABLE_FILE,
    updateSupported: updateSupported(),
  }))
  ipcMain.handle('prefs:get', () => readPrefs())
  ipcMain.handle('prefs:set', (_e, p) => {
    writePrefs({ ...readPrefs(), ...p })
    syncBall()
    syncLyrics()
    if (p && p.lyricsStyle) lyricsWin?.setStyle(readPrefs().lyricsStyle)
    if (p && 'updateAutoCheck' in p) updater?.setAutoCheck(p.updateAutoCheck !== false)
    if (p && 'mcpEnabled' in p) syncMcp().catch((e) => console.error('[mcp]', e))
    tray?.refresh()
    return true
  })
  ipcMain.handle('update:state', () => updater?.state() || { status: 'idle', currentVersion: app.getVersion(), updateSupported: updateSupported() })
  ipcMain.handle('update:check', (_e, opts) => updater?.check({ manual: opts?.manual !== false }) || { status: 'error', updateSupported: updateSupported(), error: '当前平台暂不支持应用内更新，请到 Releases 页面手动下载' })
  ipcMain.handle('update:download', () => updater?.download() || { status: 'error', error: '当前平台暂不支持应用内更新' })
  ipcMain.handle('update:cancel', () => { updater?.cancel(); return true })
  ipcMain.handle('update:install', () => updater?.install() || { ok: false, error: '当前平台暂不支持应用内更新，请到 Releases 页面手动下载' })
  ipcMain.handle('update:links', () => updater?.links() || { pageUrl: '', direct: '', mirrors: [], name: '', size: 0, digest: null, filePath: '' })
  ipcMain.handle('update:open-file', async () => {
    const file = updater?.state()?.filePath
    if (!file) return { ok: false, error: '安装包不存在' }
    const error = await shell.openPath(file)
    return error ? { ok: false, error } : { ok: true }
  })
  ipcMain.handle('update:show-folder', () => {
    const file = updater?.state()?.filePath
    if (!file) return { ok: false, error: '安装包不存在' }
    shell.showItemInFolder(file)
    return { ok: true }
  })
  ipcMain.handle('shell:open-external', async (_e, { url } = {}) => {
    let u
    try { u = new URL(String(url || '')) } catch { return { ok: false, error: '链接无效' } }
    if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, error: '不支持的链接' }
    await shell.openExternal(u.toString())
    return { ok: true }
  })
  ipcMain.handle('clipboard:write', (_e, { text } = {}) => {
    clipboard.writeText(String(text || ''))
    return true
  })
  ipcMain.handle('mcp:info', () => ({ ...mcpInfo(), config: mcpConfig() }))
  ipcMain.handle('mcp:set-enabled', async (_e, on) => {
    if (!mcpSupported()) return { ok: false, error: 'MCP 服务目前仅支持 Windows', ...mcpInfo(), config: mcpConfig() }
    writePrefs({ ...readPrefs(), mcpEnabled: !!on })
    await syncMcp()
    tray?.refresh()
    return { ok: true, ...mcpInfo(), config: mcpConfig() }
  })
  ipcMain.handle('mcp:get-config', () => mcpConfig())
  ipcMain.on('player:invoke-result', (e, res) => {
    if (mainWindow && e.sender === mainWindow.webContents) playerBridge.settle(res)
  })
  ipcMain.handle('tray:info', () => ({ available: !!tray, closeToTray: closeToTray(), ballMode: ballMode(), lyricsOn: lyricsOn() }))
  ipcMain.handle('lyrics:get', () => ({ on: lyricsOn(), style: { ...(readPrefs().lyricsStyle || {}) } }))
  ipcMain.handle('lyrics:set-on', (_e, on) => { setLyricsOn(on); return lyricsOn() })
  ipcMain.handle('lyrics:set-style', (_e, patch) => { setLyricsStyle(patch || {}); return readPrefs().lyricsStyle || {} })
  ipcMain.handle('lyrics:reset-style', () => { if (lyricsWin) lyricsWin.resetStyle(); else writePrefs({ ...readPrefs(), lyricsStyle: {} }); return readPrefs().lyricsStyle || {} })
  ipcMain.on('lyrics:reset-position', () => lyricsWin?.resetPosition())
  ipcMain.on('player:state', (_e, s) => {
    state.playing = !!s?.playing
    tray?.setPlayer(s); ball?.setState(s); lyricsWin?.setState(s)
  })

  ipcMain.on('update:open-ack', (_e, id) => {
    if (typeof id === 'number' && id === updateOpenSeq) updateOpenAcked = id
  })
  ipcMain.on('win:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize())
  ipcMain.on('win:toggle-maximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return
    w.isMaximized() ? w.unmaximize() : w.maximize()
  })
  ipcMain.on('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close())
  ipcMain.on('theme:set', (_e, mode) => { nativeTheme.themeSource = ['light', 'dark'].includes(mode) ? mode : 'system' })
  ipcMain.on('overlay:set', (e, o) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (w && process.platform === 'win32') {
      try { w.setTitleBarOverlay({ color: '#00000000', symbolColor: o.symbolColor, height: 52 }) } catch {}
    }
  })
}

// ---------- 窗口 ----------
function createWindow() {
  const prefs = readPrefs()
  const b = prefs.bounds || {}
  const win = new BrowserWindow({
    width: b.width || 1280,
    height: b.height || 820,
    x: b.x,
    y: b.y,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#00000000',
    title: '群晖音乐',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#1d1d1f', height: 52 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  if (prefs.maximized) win.maximize()
  win.once('ready-to-show', () => win.show())

  const persist = () => {
    if (win.isDestroyed()) return
    const p = readPrefs()
    p.maximized = win.isMaximized()
    if (!win.isMaximized() && !win.isMinimized()) p.bounds = win.getBounds()
    writePrefs(p)
  }
  win.on('close', (e) => {
    persist()
    if (quitting || !tray || !closeToTray()) return
    // 最小化到托盘：隐藏窗口，音乐继续播放
    e.preventDefault()
    win.hide()
    const p = readPrefs()
    if (!p.trayHinted) {
      tray.balloon('群晖音乐仍在运行', '音乐会继续播放。单击托盘图标打开窗口，右键菜单可以退出。')
      writePrefs({ ...p, trayHinted: true })
    }
  })
  // Windows 注销 / 关机时直接退出，不能拦着
  win.on('session-end', () => { quitting = true })
  // 主窗口隐藏 / 最小化时按设置显示悬浮球
  for (const [ev, hidden] of [['hide', true], ['minimize', true], ['show', false], ['restore', false]]) {
    win.on(ev, () => { mainHidden = hidden && !quitting; syncBall() })
  }
  // 主窗口真正关闭（未最小化到托盘）时退出应用；悬浮球窗口不应让应用继续留在后台
  win.on('closed', () => { if (mainWindow === win) app.quit() })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // 禁止窗口被导航走（例如把音频/图片文件拖进窗口会被当作页面打开），保留应用自身页面与开发服务器
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('http://localhost:5173') || url.startsWith('file:') && url.includes('/dist/index.html')) return
    e.preventDefault()
  })
  // 渲染进程意外崩溃（显卡驱动、内存不足等）时自动重新载入，而不是留下一个空白窗口
  win.webContents.on('render-process-gone', (_e, d) => {
    console.error('[render-process-gone]', d.reason, d.exitCode)
    if (d.reason !== 'clean-exit' && !win.isDestroyed()) setTimeout(() => !win.isDestroyed() && win.webContents.reload(), 500)
  })
  // 鼠标侧键 / 键盘“浏览器后退/前进”键 → 渲染进程的路由前进后退
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward') win.webContents.send('nav', -1)
    else if (cmd === 'browser-forward') win.webContents.send('nav', 1)
  })

  loadPage(win, 'index.html')
  return win
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  // 再次启动（例如双击桌面图标）时，把已在托盘中运行的窗口调出来
  app.on('second-instance', () => app.isReady() && showMainWindow())
  app.on('before-quit', () => { quitting = true; updater?.dispose(); mcp?.stop(); playerBridge.dispose() })
  app.whenReady().then(() => {
    dsm = createDsmClient({ fetchImpl: (url, opts) => net.fetch(url, opts) })
    session.defaultSession.setCertificateVerifyProc(verifyCert)
    session.defaultSession.setUserAgent(app.userAgentFallback)
    installQuickConnectHeaders()
    covers = createCoverCache({ dir: path.join(app.getPath('userData'), 'covers'), fetchUpstream: signedGet })
    covers.init()
    registerProxy()
    registerIpc()
    mainWindow = createWindow()
    setupTray()
    setupBall()
    setupLyrics()
    setupUpdater()
    syncMcp().catch((e) => console.error('[mcp]', e))
    app.on('activate', showMainWindow)
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
}
