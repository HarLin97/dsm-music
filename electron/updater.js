// 在线升级：检查 GitHub Releases、按“直连 → 国内镜像”的顺序下载安装包，并启动安装程序。
// 网络 / 文件 / 进程操作通过 adapter 注入（生产实现见 electron/updateHttp.js），
// 本模块只保留可单元测试的编排逻辑：版本比较、发布信息解析、镜像回退、断点状态机。
const fs = require('fs')
const path = require('path')

const DEFAULT_REPO = 'HarLin97/dsm-music'
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const FIRST_CHECK_DELAY_MS = 12 * 1000
const CHECK_TIMEOUT_MS = 9000
const NOTES_MAX = 8000
const RETRY_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000]

// 国内常用的 GitHub 加速前缀。顺序即回退顺序；某个镜像失败会自动换下一个。
// 这些服务只做反向代理，地址形如 https://gh-proxy.com/https://github.com/...
const DEFAULT_MIRRORS = [
  { id: 'gh-proxy', label: 'gh-proxy.com', prefix: 'https://gh-proxy.com/' },
  { id: 'ghproxy-net', label: 'ghproxy.net', prefix: 'https://ghproxy.net/' },
  { id: 'ghfast', label: 'ghfast.top', prefix: 'https://ghfast.top/' },
  { id: 'moeyy', label: 'moeyy', prefix: 'https://github.moeyy.xyz/' },
  { id: 'ghproxy-cc', label: 'ghproxy.cc', prefix: 'https://ghproxy.cc/' },
]

// GitHub 发布资产会重定向到这些主机；下载地址只允许这些主机和镜像主机，
// 避免发布接口被篡改后把安装包指向任意地址。
const GITHUB_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
])

// ---------- 平台与安装包 ----------
// electron-builder 的 ${arch} 在不同目标上名字不同：Linux AppImage 用 x86_64，deb 用 amd64，
// macOS 用 x64；arm64 各平台一致。产物名与 package.json 的 artifactName 保持一致。
const ARTIFACT_EXT = { setup: 'exe', portable: 'exe', appimage: 'AppImage', deb: 'deb', dmg: 'dmg', zip: 'zip' }
const KIND_RE = {
  setup: /^DSM-Music-Setup-.*\.exe$/i,
  portable: /^DSM-Music-Portable-.*\.exe$/i,
  appimage: /^DSM-Music-.*\.AppImage$/i,
  deb: /^DSM-Music-.*\.deb$/i,
  dmg: /^DSM-Music-.*\.dmg$/i,
  zip: /^DSM-Music-.*\.zip$/i,
}
const ARTIFACT_RE = /^DSM-Music-(Setup|Portable)-.+\.exe$|^DSM-Music-.+\.(AppImage|deb|dmg|zip)$/i
const ARCH_TOKENS = ['x64', 'arm64', 'x86_64', 'amd64', 'aarch64', 'ia32', 'armv7l', 'i386']
const KIND_LABEL = { setup: 'Windows 安装包', portable: 'Windows 便携版', appimage: 'AppImage', deb: 'deb 安装包', zip: 'macOS 应用压缩包' }

function artifactArchName(platform, arch, kind) {
  if (platform === 'linux') {
    if (kind === 'appimage') return arch === 'x64' ? 'x86_64' : arch
    if (kind === 'deb') return arch === 'x64' ? 'amd64' : arch
  }
  if (platform === 'darwin') return arch
  return ''
}

function artifactName(kind, version, platform, arch) {
  if (kind === 'setup') return `DSM-Music-Setup-${version}.exe`
  if (kind === 'portable') return `DSM-Music-Portable-${version}.exe`
  const a = artifactArchName(platform, arch, kind)
  return `DSM-Music-${version}${a ? `-${a}` : ''}.${ARTIFACT_EXT[kind]}`
}

const isArtifactName = (name) => ARTIFACT_RE.test(String(name || ''))

// 当前运行形态决定下载哪种安装包：
// - Windows：安装版 / 便携版（PORTABLE_EXECUTABLE_FILE）
// - Linux：AppImage 可原地替换；其余（deb/系统包）交给系统安装器
// - macOS：zip 解包后替换 .app；dmg 只作为手动下载备选
function expectedTarget({ platform = process.platform, portableFile = '', appImagePath = '' } = {}) {
  if (platform === 'win32') return portableFile ? 'portable' : 'setup'
  if (platform === 'linux') return appImagePath ? 'appimage' : 'deb'
  if (platform === 'darwin') return 'zip'
  return null
}

// 下载后按安装包类型检查文件头，避免镜像 / 代理返回 200 + HTML 时被当成安装包。
function verifyPackageHead(kind, head) {
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head || [])
  if (kind === 'setup' || kind === 'portable') return b.length >= 2 && b[0] === 0x4d && b[1] === 0x5a // MZ
  if (kind === 'appimage') {
    // AppImage 是 ELF，偏移 8 的魔数为 "AI"。
    return b.length >= 10 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46 && b[8] === 0x41 && b[9] === 0x49
  }
  if (kind === 'deb') return b.subarray(0, 8).toString('latin1') === '!<arch>\n'
  if (kind === 'zip') return b.length >= 2 && b[0] === 0x50 && b[1] === 0x4b // PK
  return false
}


// ---------- 版本号 ----------
// 支持 1.2.3、v1.2.3、1.2.3-beta.1、1.2.3+build。DSM 的版本号只用于显示，
// 这里按 semver 规则比较，预发布版本低于同号正式版。
function parseVersion(input) {
  const raw = String(input == null ? '' : input).trim().replace(/^v/i, '').split('+')[0]
  const m = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?$/.exec(raw)
  if (!m) return null
  return {
    nums: m[1].split('.').map((n) => Number(n)),
    pre: m[2] ? m[2].split('.') : [],
  }
}

function compareVersions(a, b) {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const x = pa.nums[i] || 0
    const y = pb.nums[i] || 0
    if (x !== y) return x < y ? -1 : 1
  }
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1 // 正式版 > 预发布
  if (!pb.pre.length) return -1
  const n = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1 // 更短的预发布版本更低
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
    } else if (xn) return -1 // 数字标识低于字母标识
    else if (yn) return 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

const isNewer = (latest, current) => compareVersions(latest, current) > 0
const stripV = (tag) => String(tag || '').trim().replace(/^v/i, '')

// ---------- 发布信息 ----------
function parseDigest(asset) {
  const raw = String(asset?.digest || asset?.sha256 || '').trim()
  if (!raw) return null
  const m = /^(sha256|sha512):([0-9a-f]+)$/i.exec(raw)
  if (m) return { algo: m[1].toLowerCase(), value: m[2].toLowerCase() }
  if (/^[0-9a-f]{64}$/i.test(raw)) return { algo: 'sha256', value: raw.toLowerCase() }
  return null
}

function isLocalHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

function isAllowedDownloadUrl(raw, { mirrors = DEFAULT_MIRRORS, allowHttp = false } = {}) {
  let u
  try { u = new URL(raw) } catch { return false }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:' && isLocalHost(u.hostname))) return false
  const host = u.hostname.toLowerCase()
  if (allowHttp && isLocalHost(host)) return true
  if (GITHUB_HOSTS.has(host) || host.endsWith('.githubusercontent.com')) return true
  return mirrors.some((m) => {
    try {
      const h = new URL(m.prefix).hostname.toLowerCase()
      return host === h || host.endsWith(`.${h}`)
    } catch { return false }
  })
}

function canonicalBase(base) {
  return String(base || '').replace(/\/$/, '')
}

// 发布资产必须锚定在配置的仓库下：只允许 <pageBase>/<repo>/releases/download/...。
// 仅校验主机是不够的——被镜像篡改的 JSON 可以把 browser_download_url 指向
// github.com/attacker/repo 并配上同一个响应里的假摘要，因此还要校验路径。
function isRepoAssetUrl(raw, { repo = DEFAULT_REPO, pageBase = 'https://github.com', allowHttp = false } = {}) {
  let u
  let base
  try {
    u = new URL(raw)
    base = new URL(canonicalBase(pageBase))
  } catch { return false }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:' && isLocalHost(u.hostname))) return false
  if (u.hostname.toLowerCase() !== base.hostname.toLowerCase()) return false
  if (u.port !== base.port) return false
  const prefix = `/${repo}/releases/download/`.toLowerCase()
  const pathname = u.pathname.toLowerCase()
  return pathname.startsWith(prefix) && !pathname.includes('/../')
}

function pageUrlFor({ pageBase = 'https://github.com', repo = DEFAULT_REPO, tag }) {
  return `${canonicalBase(pageBase)}/${repo}/releases/tag/${encodeURIComponent(tag)}`
}

function truncateNotes(text) {
  const raw = String(text || '')
  if (raw.length <= NOTES_MAX) return raw
  let cut = NOTES_MAX
  const code = raw.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1 // 不要切断代理对
  return `${raw.slice(0, cut)}\n\n…（发布说明已截断，请点“打开发布页”查看完整内容）`
}

function normalizeAsset(asset, { kind, version, platform, arch, repo, pageBase, allowHttp }) {
  if (!asset || typeof asset !== 'object') return null
  const url = String(asset.browser_download_url || asset.url || '')
  const name = artifactName(kind, version, platform, arch)
  if (!isRepoAssetUrl(url, { repo, pageBase, allowHttp })) return null
  return {
    kind,
    name,
    url,
    size: Number(asset.size) > 0 ? Number(asset.size) : 0,
    digest: parseDigest(asset),
    contentType: String(asset.content_type || ''),
  }
}

function normalizeRelease(raw, {
  repo = DEFAULT_REPO,
  pageBase = 'https://github.com',
  allowHttp = false,
  trustAssets = true,
  platform = 'win32',
  arch = 'x64',
} = {}) {
  if (!raw || typeof raw !== 'object') return null
  const tag = String(raw.tag_name || raw.tag || (raw.version ? `v${stripV(raw.version)}` : '')).trim()
  const version = stripV(raw.version || tag)
  if (!version || !parseVersion(version)) return null
  // 标签会参与路径构造；只接受 GitHub 常见字符，避免 ../ 或额外路径段。
  if (!tag || !/^[0-9A-Za-z._-]+$/.test(tag) || tag.includes('..')) return null
  if (stripV(tag) !== version) return null

  const notes = truncateNotes(raw.body || raw.notes)
  const downloadBase = `${canonicalBase(pageBase)}/${repo}/releases/download/${encodeURIComponent(tag)}`
  const pageUrl = pageUrlFor({ pageBase, repo, tag })
  // 只有直连 api.github.com 的响应才信任 assets/digest；镜像和重定向来源只取版本号，
  // 下载地址由配置的仓库重新构造，摘要保持为空。
  const assets = trustAssets === true && Array.isArray(raw.assets) ? raw.assets : []
  const synthetic = (kind, name) => {
    const url = `${downloadBase}/${name}`
    return isRepoAssetUrl(url, { repo, pageBase, allowHttp })
      ? { kind, name, url, size: 0, digest: null, contentType: 'application/octet-stream' }
      : null
  }
  const kinds = platform === 'win32' ? ['setup', 'portable']
    : platform === 'linux' ? ['appimage', 'deb']
      : platform === 'darwin' ? ['dmg', 'zip']
        : []
  // 同一发布里 Linux / macOS 会同时提供 x64 与 arm64 的包；文件名带架构标识，
  // 按当前进程架构挑选。文件名不带架构标识（通用包）时可以直接使用。
  const byKind = (kind) => {
    const candidates = assets.filter((a) => KIND_RE[kind].test(String(a?.name || '')))
    if (!candidates.length) return { asset: null, mismatch: false }
    if (platform === 'win32') return { asset: candidates[0], mismatch: false }
    const token = artifactArchName(platform, arch, kind)
    const nameOf = (a) => String(a.name)
    const exact = token
      ? candidates.find((a) => {
        const n = nameOf(a)
        return n.includes(`-${token}.`) || n.includes(`_${token}.`) || n.includes(`-${token}-`)
      })
      : null
    if (exact) return { asset: exact, mismatch: false }
    const universal = candidates.find((a) => !ARCH_TOKENS.some((t) => nameOf(a).includes(`-${t}.`) || nameOf(a).includes(`_${t}.`)))
    if (universal) return { asset: universal, mismatch: false }
    return { asset: null, mismatch: true }
  }
  // 直连 API 明确列出了一批资产、却没有任何当前平台的产物时，不要合成一个必然 404 的地址。
  if (trustAssets === true && assets.length > 0 && !kinds.some((kind) => assets.some((a) => KIND_RE[kind].test(String(a?.name || ''))))) {
    return null
  }
  const assetsOut = {}
  for (const kind of kinds) {
    const { asset, mismatch } = byKind(kind)
    const normalized = normalizeAsset(asset, { kind, version, platform, arch, repo, pageBase, allowHttp })
    if (normalized) assetsOut[kind] = normalized
    else if (mismatch) assetsOut[kind] = null
    else assetsOut[kind] = synthetic(kind, artifactName(kind, version, platform, arch))
  }

  if (!Object.values(assetsOut).some(Boolean)) return null
  return {
    version,
    tag,
    notes,
    publishedAt: String(raw.published_at || ''),
    pageUrl,
    assets: assetsOut,
  }
}

// 从 302 Location 或最终 URL 里取版本标签：.../releases/tag/v0.3.0
function tagFromLocation(location) {
  const m = /\/releases\/tag\/([^/?#]+)/i.exec(String(location || ''))
  return m ? decodeURIComponent(m[1]) : ''
}

// ---------- 镜像 ----------
function withSlash(prefix) {
  return String(prefix || '').endsWith('/') ? String(prefix) : `${prefix}/`
}

function isHttpUrl(raw, allowLocalhost = false) {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || (allowLocalhost && u.protocol === 'http:' && isLocalHost(u.hostname))
  } catch { return false }
}

function normalizeMirrors(mirrors) {
  if (!Array.isArray(mirrors)) return DEFAULT_MIRRORS
  return mirrors
    .filter((m) => m && m.prefix && isHttpUrl(m.prefix, true))
    .map((m, i) => ({
      id: String(m.id || `mirror-${i}`),
      label: String(m.label || m.id || `镜像 ${i + 1}`),
      prefix: withSlash(m.prefix),
    }))
}

function mirrorUrls(url, mirrors = DEFAULT_MIRRORS, { allowHttp = false } = {}) {
  const out = []
  const seen = new Set()
  const add = (label, u) => {
    if (!u || seen.has(u) || !isAllowedDownloadUrl(u, { mirrors, allowHttp })) return
    seen.add(u)
    out.push({ label, url: u })
  }
  add('直连', url)
  for (const m of normalizeMirrors(mirrors)) add(m.label, withSlash(m.prefix) + url)
  return out
}

// ---------- 检查源 ----------
function checkSources({ apiBase = 'https://api.github.com', pageBase = 'https://github.com', repo = DEFAULT_REPO, mirrors = DEFAULT_MIRRORS } = {}) {
  const api = `${String(apiBase).replace(/\/$/, '')}/repos/${repo}/releases/latest`
  const page = `${String(pageBase).replace(/\/$/, '')}/${repo}/releases/latest`
  const list = [{ id: 'direct-api', label: '直连', kind: 'api', url: api, delayMs: 0, trusted: true }]
  normalizeMirrors(mirrors).forEach((m, i) => {
    list.push({ id: `${m.id}-api`, label: m.label, kind: 'api', url: m.prefix + api, delayMs: 1200 + i * 900 })
  })
  list.push({ id: 'direct-redirect', label: '直连', kind: 'redirect', url: page, delayMs: 2500 })
  normalizeMirrors(mirrors).slice(0, 3).forEach((m, i) => {
    list.push({ id: `${m.id}-redirect`, label: m.label, kind: 'redirect', url: m.prefix + page, delayMs: 4000 + i * 1000 })
  })
  return list
}

function checkErrorText(errors) {
  const list = Array.isArray(errors) ? errors : [errors]
  if (list.some((e) => e && (e.status === 403 || e.status === 429 || /rate limit/i.test(String(e.message || ''))))) {
    return 'GitHub 请求过于频繁（可能触发限流），请稍后再试'
  }
  return '无法连接 GitHub，请检查网络后重试'
}

function abortError() {
  const e = new Error('已取消')
  e.code = 'ABORT_ERR'
  return e
}

// 同时尝试直连和几个镜像：直连先发，镜像错开 1~4 秒；第一个有效结果胜出，
// 其余请求立即中止，既避免慢镜像拖住界面，也不会在直连可用时白等。
function raceSources(sources, run, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const local = new AbortController()
    let done = false
    let pending = sources.length
    let lastErr = null
    const errors = []
    const timers = []
    const finish = (fn, value) => {
      if (done) return
      done = true
      timers.forEach(clearTimeout)
      signal?.removeEventListener('abort', onAbort)
      try { local.abort() } catch {} // 第一个有效结果出现后，中止其余请求
      fn(value)
    }
    const onAbort = () => finish(reject, abortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    const fail = (err) => {
      errors.push(err)
      lastErr = err
      if (--pending === 0) {
        const e = lastErr || new Error('没有可用的更新源')
        e.errors = errors
        finish(reject, e)
      }
    }
    for (const src of sources) {
      const start = () => {
        if (done) return
        Promise.resolve()
          .then(() => run(src, local.signal))
          .then((value) => finish(resolve, value))
          .catch(fail)
      }
      if (src.delayMs) timers.push(setTimeout(start, src.delayMs))
      else start()
    }
  })
}

// ---------- 安装 ----------
// 安装程序需要先让当前进程退出才能覆盖文件。用 Electron 的 app.relaunch 指定下次启动的
// 可执行文件：安装版直接以静默参数启动 NSIS 安装程序，安装完成后由 --force-run 拉起应用；
// 便携版则直接启动复制到原目录的新 exe。这样不用临时批处理，中文路径也不会有编码问题。

// ---------- 更新器 ----------
function createUpdater({
  currentVersion,
  repo = DEFAULT_REPO,
  mirrors = DEFAULT_MIRRORS,
  adapter,
  storageDir,
  platform = process.platform,
  arch = process.arch,
  portableFile = '',
  appImagePath = '',
  appBundlePath = '',
  appExePath = '',
  isPackaged = false,
  autoCheck = true,
  checkIntervalMs = CHECK_INTERVAL_MS,
  firstCheckDelayMs = FIRST_CHECK_DELAY_MS,
  retryDelays = RETRY_DELAYS,
  apiBase = 'https://api.github.com',
  pageBase = 'https://github.com',
  allowHttp = false,
  sources,
  onState = () => {},
  onNotify = () => {},
  onInstall = () => {},
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (!adapter) throw new Error('createUpdater 需要 adapter')
  const dir = storageDir || path.join(process.cwd(), 'updates')
  const expectedKind = expectedTarget({ platform, portableFile, appImagePath })
  if (!expectedKind) throw new Error(`当前平台 ${platform} 不支持应用内更新`)
  // 各类安装包共用 userData；pending 按类型分开，避免不同平台 / 安装形态的下载互相覆盖。
  const pendingPathFor = (kind) => path.join(dir, `pending-${kind}.json`)
  const pendingPath = pendingPathFor(expectedKind)
  const legacyPendingPath = path.join(dir, 'pending.json')
  const lastCheckPath = path.join(dir, 'last-check.json')
  const effectiveMirrors = normalizeMirrors(mirrors)
  const effectiveSources = sources || checkSources({ apiBase, pageBase, repo, mirrors: effectiveMirrors })
  const expectedName = (version) => artifactName(expectedKind, version, platform, arch)

  let timer = null
  let interval = null
  let retryTimer = null
  let retryAttempt = 0
  let controller = null
  let inFlight = null
  let disposed = false
  let installing = false
  let cachedCheck = null
  let opGen = 0 // 每次检查/下载/安装递增；旧操作的异步回调据此丢弃过期结果

  const snapshot = () => {
    const copy = { ...state }
    copy.asset = state.asset ? { ...state.asset, digest: state.asset.digest ? { ...state.asset.digest } : null } : null
    copy.download = state.download ? { ...state.download } : null
    copy.release = state.release ? { ...state.release } : null
    return copy
  }

  const state = {
    status: 'idle', // idle | checking | available | downloading | downloaded | installing | latest | error
    currentVersion: String(currentVersion || '0.0.0'),
    latestVersion: '',
    release: null,
    asset: null,
    filePath: '',
    notes: '',
    pageUrl: '',
    publishedAt: '',
    error: '',
    checkedAt: 0,
    manual: false,
    checking: false,
    target: expectedKind, // setup | portable | appimage | deb | zip
    portable: expectedKind === 'portable',
    digestVerified: null,
    download: null,
  }

  const emit = (patch) => {
    if (disposed) return
    Object.assign(state, patch)
    try { onState(snapshot()) } catch (e) { logger.error?.('[updater] onState failed', e) }
  }

  const ensureDir = () => {
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { logger.error?.('[updater] mkdir failed', e) }
  }

  const readJson = (file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  }

  const writeJson = (file, value) => {
    try {
      ensureDir()
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
      try { fs.unlinkSync(file) } catch {}
      fs.renameSync(tmp, file)
    } catch (e) { logger.error?.('[updater] write failed', file, e) }
  }

  const removeFile = (file) => { try { fs.unlinkSync(file) } catch {} }

  const clearPending = () => {
    removeFile(pendingPath)
    const legacy = readJson(legacyPendingPath)
    if (legacy && (!legacy.asset || legacy.asset.kind === expectedKind)) removeFile(legacyPendingPath)
  }

  const cleanupPartials = () => {
    try {
      const cutoff = now() - 24 * 60 * 60 * 1000
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.part')) continue
        const file = path.join(dir, name)
        try { if (fs.statSync(file).mtimeMs < cutoff) removeFile(file) } catch {}
      }
    } catch {}
  }

  const inUpdatesDir = (file) => {
    try { return !!file && path.resolve(path.dirname(file)) === path.resolve(dir) } catch { return false }
  }
  const removeInstaller = (file) => {
    if (!inUpdatesDir(file) || !isArtifactName(path.basename(file))) return
    removeFile(file)
  }
  // 只清理本目录下、符合命名规则的安装包；保护所有 pending 仍指向的文件。
  const pruneInstallers = (keep) => {
    const protect = new Set()
    if (keep) protect.add(path.resolve(keep))
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name !== 'pending.json' && !/^pending-.*\.json$/.test(name)) continue
        const meta = readJson(path.join(dir, name))
        if (meta?.filePath && inUpdatesDir(meta.filePath)) protect.add(path.resolve(meta.filePath))
      }
    } catch {}
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!isArtifactName(name)) continue
        const file = path.join(dir, name)
        if (protect.has(path.resolve(file))) continue
        removeFile(file)
      }
    } catch {}
  }

  const pickAsset = (release) => {
    if (!release?.assets) return null
    return release.assets[expectedKind] || null
  }

  const releaseSummary = (release) => ({
    version: release.version,
    tag: release.tag,
    notes: release.notes,
    publishedAt: release.publishedAt,
    pageUrl: release.pageUrl,
  })

  // 磁盘上的发布信息一律按不可信数据重新解析：下载地址始终由配置仓库构造；
  // 但直连 API 写入的摘要（URL 已锚定、文件名匹配）可以恢复，否则重启后就丢失校验值。
  const storedRelease = (rel) => {
    if (!rel || !rel.version) return null
    const base = normalizeRelease({
      tag_name: rel.tag || `v${rel.version}`,
      version: rel.version,
      body: rel.notes || '',
      published_at: rel.publishedAt || '',
    }, { repo, pageBase, allowHttp, trustAssets: false, platform, arch })
    if (!base) return null
    const saved = rel.assets || {}
    const merge = (asset, old) => {
      if (!asset || !old || !old.digest) return asset
      if (!isRepoAssetUrl(old.url, { repo, pageBase, allowHttp })) return asset
      if (path.basename(String(old.name || '')) !== asset.name) return asset
      const digest = (old.digest && typeof old.digest === 'object' && old.digest.algo && old.digest.value)
        ? old.digest
        : parseDigest({ digest: typeof old.digest === 'string' ? old.digest : '', sha256: old.sha256 })
      if (!digest) return asset
      return {
        ...asset,
        size: Number(old.size) > 0 ? Number(old.size) : asset.size,
        digest,
      }
    }
    const assets = {}
    for (const kind of Object.keys(base.assets)) assets[kind] = merge(base.assets[kind], saved[kind])
    return { ...base, assets }
  }

  const validPending = (p) => {
    if (!p || !p.version || !isNewer(p.version, state.currentVersion)) return false
    if (!p.filePath || !fs.existsSync(p.filePath) || !inUpdatesDir(p.filePath)) return false
    if (!p.asset || p.asset.kind !== expectedKind) return false
    if (path.basename(p.filePath) !== expectedName(p.version)) return false
    if (p.asset.name !== path.basename(p.filePath)) return false
    if (!isRepoAssetUrl(p.asset.url, { repo, pageBase, allowHttp })) return false
    return true
  }

  function restore() {
    ensureDir()
    cleanupPartials()
    let pending = readJson(pendingPath)
    let pendingFrom = pendingPath
    if (!pending) {
      const legacy = readJson(legacyPendingPath)
      if (legacy && (!legacy.asset || legacy.asset.kind === expectedKind)) {
        pending = legacy
        pendingFrom = legacyPendingPath
      }
    }
    const kindMismatch = !!(pending?.asset && pending.asset.kind !== expectedKind)
    if (validPending(pending)) {
      // 旧版单文件 pending.json 迁移成按版本类型分开的文件。
      if (pendingFrom === legacyPendingPath) {
        writeJson(pendingPath, pending)
        removeFile(legacyPendingPath)
      }
      const tag = pending.release?.tag || `v${pending.version}`
      const release = {
        version: pending.version,
        tag,
        notes: pending.release?.notes || pending.notes || '',
        publishedAt: pending.release?.publishedAt || '',
        pageUrl: pageUrlFor({ pageBase, repo, tag }),
      }
      emit({
        status: 'downloaded',
        latestVersion: pending.version,
        release,
        asset: pending.asset,
        notes: release.notes,
        pageUrl: release.pageUrl,
        publishedAt: release.publishedAt,
        filePath: pending.filePath,
        digestVerified: pending.digestVerified ?? null,
        checkedAt: pending.downloadedAt || 0,
        error: '',
      })
      pruneInstallers(pending.filePath)
      return
    }
    // 安装包已安装完、被删除或路径不合法：清掉过期元数据；类型不符的 pending 留给另一种版本。
    if (pending && !kindMismatch) {
      removeFile(pendingFrom)
      removeInstaller(pending.filePath)
    }
    pruneInstallers(kindMismatch ? pending.filePath : '')

    const last = readJson(lastCheckPath)
    if (last && last.release) {
      const release = storedRelease(last.release)
      if (!release) return
      cachedCheck = { checkedAt: last.checkedAt || 0, release }
      if (!isNewer(release.version, state.currentVersion)) return
      const asset = pickAsset(release)
      if (!asset) {
        emit({
          status: 'error',
          latestVersion: release.version,
          release: releaseSummary(release),
          asset: null,
          notes: release.notes,
          pageUrl: release.pageUrl,
          publishedAt: release.publishedAt,
          checkedAt: last.checkedAt || 0,
          error: '发布中没有适用于当前平台与架构的安装包',
        })
        return
      }
      emit({
        status: 'available',
        latestVersion: release.version,
        release: releaseSummary(release),
        asset,
        notes: release.notes,
        pageUrl: release.pageUrl,
        publishedAt: release.publishedAt,
        checkedAt: last.checkedAt || 0,
      })
    }
  }

  async function runSource(src, signal) {
    if (src.kind === 'redirect') {
      const location = await adapter.fetchRedirect(src.url, { timeoutMs: CHECK_TIMEOUT_MS, signal })
      const tag = tagFromLocation(location)
      if (!tag) throw new Error('重定向中没有版本号')
      const release = normalizeRelease({ tag_name: tag }, { repo, pageBase, allowHttp, trustAssets: false, platform, arch })
      if (!release) throw new Error('发布信息无效')
      return release
    }
    const raw = await adapter.fetchJson(src.url, { timeoutMs: CHECK_TIMEOUT_MS, signal })
    // 只有直连 api.github.com 的响应才信任资产 URL 与摘要。
    const release = normalizeRelease(raw, { repo, pageBase, allowHttp, trustAssets: src.trusted === true, platform, arch })
    if (!release) throw new Error('发布信息中没有可用版本')
    return release
  }

  function clearRetry() {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
  }

  function scheduleRetry(text) {
    if (!autoCheck || disposed || text.includes('频繁')) return
    const delay = retryDelays[retryAttempt]
    if (!delay) return
    retryAttempt++
    clearRetry()
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!disposed && autoCheck) check({ manual: false, force: true }).catch(() => {})
    }, delay)
    retryTimer.unref?.()
  }

  async function check({ manual = false, force = false } = {}) {
    if (disposed) return snapshot()
    if (inFlight) return inFlight
    if (state.status === 'downloading' || installing) return snapshot()
    if (!manual && !force && cachedCheck && now() - cachedCheck.checkedAt < checkIntervalMs) {
      return snapshot()
    }
    const prev = snapshot()
    const myGen = ++opGen
    // 已经可下载/可安装时不要把状态改成 checking，否则横幅和操作按钮会在每次检查时消失。
    const keepActionable = ['available', 'downloaded'].includes(prev.status)
    emit({ status: keepActionable ? prev.status : 'checking', checking: true, manual, error: '' })
    const abort = new AbortController()
    controller = abort
    inFlight = (async () => {
      try {
        const release = await raceSources(
          effectiveSources,
          (src, sourceSignal) => runSource(src, sourceSignal),
          { signal: abort.signal },
        )
        if (disposed) return snapshot()
        if (myGen !== opGen) { emit({ checking: false }); return snapshot() }
        const checkedAt = now()
        cachedCheck = { checkedAt, release }
        writeJson(lastCheckPath, { checkedAt, release })
        // 下载/安装可能在这段时间开始：只更新检查缓存，不再改状态。
        if (state.status === 'downloading' || installing) { emit({ checking: false }); return snapshot() }

        retryAttempt = 0
        clearRetry()
        const newer = isNewer(release.version, state.currentVersion)
        const prevWasDownloaded = prev.status === 'downloaded'
        const downloadedFileOk = prevWasDownloaded && !!prev.filePath && fs.existsSync(prev.filePath)
        // 远端不比已下载版本新（同版本、latest 被撤回或发布回退）时保留下载的安装包。
        const keepDownloaded = downloadedFileOk && !isNewer(release.version, prev.latestVersion)

        if (keepDownloaded) {
          emit({ checkedAt, checking: false, error: '', manual, status: 'downloaded' })
          return snapshot()
        }
        if (prevWasDownloaded) {
          // 安装包文件丢失，或远端确实比已下载版本新：旧下载不再需要。
          clearPending()
          removeInstaller(prev.filePath)
        }

        if (newer) {
          const asset = pickAsset(release)
          if (!asset) {
            emit({
              status: 'error',
              latestVersion: release.version,
              release: releaseSummary(release),
              asset: null,
              notes: release.notes,
              pageUrl: release.pageUrl,
              publishedAt: release.publishedAt,
              checkedAt,
              checking: false,
              filePath: '',
              download: null,
              digestVerified: null,
              error: '发布中没有适用于当前平台与架构的安装包',
              manual,
            })
            return snapshot()
          }
          emit({
            status: 'available',
            latestVersion: release.version,
            release: releaseSummary(release),
            asset,
            notes: release.notes,
            pageUrl: release.pageUrl,
            publishedAt: release.publishedAt,
            checkedAt,
            checking: false,
            filePath: '',
            download: null,
            digestVerified: null,
            error: '',
            manual,
          })
          if (prev.status !== 'available' || prev.latestVersion !== release.version) {
            try { onNotify({ type: 'available', state: snapshot() }) } catch (e) { logger.error?.('[updater] onNotify failed', e) }
          }
        } else {
          emit({
            status: 'latest',
            latestVersion: release.version,
            release: releaseSummary(release),
            asset: null,
            notes: release.notes,
            pageUrl: release.pageUrl,
            publishedAt: release.publishedAt,
            checkedAt,
            checking: false,
            filePath: '',
            download: null,
            digestVerified: null,
            error: '',
            manual,
          })
        }
        return snapshot()
      } catch (e) {
        if (disposed) return snapshot()
        if (myGen !== opGen) { emit({ checking: false }); return snapshot() }
        if (e?.code === 'ABORT_ERR') {
          if (!disposed) emit({ status: prev.status === 'checking' ? 'idle' : prev.status, checking: false, error: '' })
          return snapshot()
        }
        const text = checkErrorText(e?.errors || [e])
        // 检查失败不要丢掉仍可操作的状态：已下载的安装包可以继续安装，已发现的版本可以继续下载。
        let keepStatus
        if (prev.status === 'available') keepStatus = 'available'
        else if (prev.status === 'downloaded') {
          keepStatus = prev.filePath && fs.existsSync(prev.filePath)
            ? 'downloaded'
            : (prev.asset ? 'available' : (manual ? 'error' : 'idle'))
        } else keepStatus = manual ? 'error' : prev.status === 'latest' ? 'latest' : 'idle'
        const patch = { status: keepStatus, checking: false, error: text, checkedAt: now(), manual }
        if (keepStatus === 'available' && prev.status === 'downloaded') {
          Object.assign(patch, { filePath: '', download: null, digestVerified: null })
        }
        emit(patch)
        if (!manual) scheduleRetry(text)
        logger.warn?.('[updater] 检查更新失败：', e?.message || e)
        return snapshot()
      } finally {
        if (controller === abort) controller = null
        inFlight = null
      }
    })()
    return inFlight
  }

  async function download() {
    if (disposed) return snapshot()
    // 检查还在进行时等它结束，避免用旧的 asset/version 下载，也避免检查结果覆盖下载状态。
    if (inFlight) { try { await inFlight } catch {} }
    if (disposed) return snapshot()
    if (state.status === 'downloading' || installing) return snapshot()
    if (!state.asset) {
      emit({ status: 'error', checking: false, error: '没有可下载的安装包，请先检查更新' })
      return snapshot()
    }
    if (state.asset.kind !== expectedKind) {
      emit({ status: 'error', checking: false, error: '安装包类型与当前版本不匹配，请重新检查更新' })
      return snapshot()
    }
    if (state.status === 'downloaded' && state.filePath && fs.existsSync(state.filePath)) return snapshot()

    // 捕获本次下载的元数据：即使期间状态被别的操作改动，pending.json 也不会出现版本与文件不匹配。
    const asset = state.asset
    const version = state.latestVersion
    const release = state.release || {}
    const notes = state.notes
    const pageUrl = state.pageUrl
    const file = path.join(dir, path.basename(asset.name))
    if (!inUpdatesDir(file)) {
      emit({ status: 'error', checking: false, error: '安装包保存路径无效' })
      return snapshot()
    }
    const urls = mirrorUrls(asset.url, effectiveMirrors, { allowHttp })
    if (!urls.length) {
      emit({ status: 'error', checking: false, error: '安装包地址无效' })
      return snapshot()
    }
    const isAllowedUrl = (candidate) => isAllowedDownloadUrl(candidate, { mirrors: effectiveMirrors, allowHttp })
    const myGen = ++opGen
    ensureDir()
    const abort = new AbortController()
    controller = abort
    const base = {
      received: 0,
      total: asset.size || 0,
      percent: 0,
      speed: 0,
      source: '',
      attempt: 0,
      totalAttempts: urls.length,
    }
    emit({ status: 'downloading', checking: false, error: '', filePath: '', download: base, digestVerified: null })
    const errors = []
    try {
      for (let i = 0; i < urls.length; i++) {
        if (abort.signal.aborted || myGen !== opGen) break
        const { label, url } = urls[i]
        const part = `${file}.${myGen}.part`
        removeFile(part)
        emit({
          download: { ...base, source: label, attempt: i + 1, totalAttempts: urls.length },
        })
        try {
          const result = await adapter.download(url, {
            file: part,
            expectedSize: asset.size || 0,
            expectedDigest: asset.digest || null,
            signal: abort.signal,
            isAllowedUrl,
            onProgress: (p) => {
              if (disposed || abort.signal.aborted || myGen !== opGen) return
              const received = Number(p?.received) || 0
              const total = Number(p?.total) || asset.size || 0
              emit({
                download: {
                  received,
                  total,
                  percent: total ? Math.min(100, Math.round((received / total) * 100)) : 0,
                  speed: Number(p?.speed) || 0,
                  source: label,
                  attempt: i + 1,
                  totalAttempts: urls.length,
                },
              })
            },
          })
          if (abort.signal.aborted) throw abortError()
          if (myGen !== opGen) return snapshot()
          const size = Number(result?.size) || 0
          if (asset.size && size !== asset.size) throw new Error(`安装包大小不完整（${size}/${asset.size}）`)
          if (asset.digest && asset.digest.algo === 'sha256') {
            const got = String(result?.sha256 || '').toLowerCase()
            if (got !== asset.digest.value) throw new Error('安装包 SHA-256 校验失败')
          }
          // 代理出错时可能返回 200 + HTML；按安装包类型检查文件头，且大小不会小到离谱。
          const stat = fs.statSync(part)
          if (stat.size < (asset.size || 1024 * 1024)) throw new Error('安装包大小异常')
          const fd = fs.openSync(part, 'r')
          const head = Buffer.alloc(16)
          let read = 0
          try { read = fs.readSync(fd, head, 0, head.length, 0) } finally { fs.closeSync(fd) }
          if (!verifyPackageHead(expectedKind, head.subarray(0, read))) {
            throw new Error(`下载内容不是有效的 ${KIND_LABEL[expectedKind] || '安装包'}`)
          }
          if (myGen !== opGen) return snapshot()

          removeFile(file)
          fs.renameSync(part, file)
          const digestVerified = asset.digest && asset.digest.algo === 'sha256' ? true : null
          writeJson(pendingPath, {
            version,
            asset,
            filePath: file,
            release,
            notes,
            pageUrl,
            downloadedAt: now(),
            digestVerified,
          })
          pruneInstallers(file)
          emit({
            status: 'downloaded',
            checking: false,
            latestVersion: version,
            release,
            notes,
            pageUrl,
            filePath: file,
            digestVerified,
            error: '',
            download: {
              received: size,
              total: size,
              percent: 100,
              speed: 0,
              source: label,
              attempt: i + 1,
              totalAttempts: urls.length,
            },
          })
          try { onNotify({ type: 'downloaded', state: snapshot() }) } catch (e) { logger.error?.('[updater] onNotify failed', e) }
          return snapshot()
        } catch (e) {
          if (myGen !== opGen) return snapshot()
          removeFile(part)
          if (e?.code === 'ABORT_ERR' || abort.signal.aborted) break
          errors.push(e)
          logger.warn?.(`[updater] 从 ${label} 下载失败：`, e?.message || e)
        }
      }
      if (myGen !== opGen) return snapshot()
      if (abort.signal.aborted) {
        emit({ status: 'available', download: null, error: '' })
        return snapshot()
      }
      const failedAll = errors.length === urls.length
      const text = failedAll
        ? `下载失败：直连和所有镜像均不可用${errors[0] ? `（${errors[0].message}）` : ''}`
        : '下载已取消'
      emit({ status: 'error', checking: false, download: null, error: text })
      if (failedAll) {
        try { onNotify({ type: 'error', state: snapshot() }) } catch (e) { logger.error?.('[updater] onNotify failed', e) }
      }
      return snapshot()
    } finally {
      if (controller === abort) controller = null
    }
  }

  function cancel() {
    if (state.status !== 'downloading') {
      // 检查中取消：让 check 的 ABORT_ERR 分支恢复之前的状态。
      if (controller) controller.abort()
      return
    }
    opGen++ // 让已中止下载的后续回调失效，避免它再覆盖状态
    if (controller) controller.abort()
    emit({ status: 'available', download: null, error: '' })
  }

  const quitAfterRelaunch = () => setTimeout(() => { try { onInstall() } catch (e) { logger.error?.('[updater] onInstall failed', e) } }, 250)

  function findAppBundle(root, depth = 0) {
    if (depth > 2) return null
    let entries
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return null }
    const dirs = entries.filter((e) => e.isDirectory())
    for (const e of dirs) if (e.name.endsWith('.app')) return path.join(root, e.name)
    for (const e of dirs) {
      const found = findAppBundle(path.join(root, e.name), depth + 1)
      if (found) return found
    }
    return null
  }

  async function installPortable() {
    const destDir = path.dirname(portableFile)
    const dest = path.join(destDir, path.basename(state.filePath))
    if (path.resolve(dest) !== path.resolve(state.filePath)) await adapter.copyFile(state.filePath, dest)
    await adapter.relaunch(dest, [])
    quitAfterRelaunch()
    return { ok: true, target: 'portable', portable: true, path: dest }
  }

  async function installSetup() {
    await adapter.relaunch(state.filePath, ['/S', '--updated', '--force-run'])
    quitAfterRelaunch()
    return { ok: true, target: 'setup', portable: false, path: state.filePath }
  }

  // AppImage 本体就是一个可执行文件：把新文件复制到同目录再原子替换，无需 root。
  async function installAppImage() {
    if (!appImagePath) throw new Error('未检测到当前 AppImage 路径')
    let targetPath
    try { targetPath = fs.realpathSync(appImagePath) } catch { targetPath = path.resolve(appImagePath) }
    const base = path.basename(targetPath)
    const destDir = path.dirname(targetPath)
    const tmp = path.join(destDir, `.${base}.new-${process.pid}`)
    const backup = path.join(destDir, `.${base}.old-${process.pid}`)
    removeFile(tmp)
    removeFile(backup)
    await adapter.copyFile(state.filePath, tmp)
    if (adapter.chmod) await adapter.chmod(tmp, 0o755)
    fs.renameSync(targetPath, backup)
    try {
      fs.renameSync(tmp, targetPath)
    } catch (e) {
      try { fs.renameSync(backup, targetPath) } catch {}
      throw e
    }
    removeFile(backup)
    await adapter.relaunch(targetPath, ['--updated'])
    quitAfterRelaunch()
    return { ok: true, target: 'appimage', path: targetPath }
  }

  // deb 需要管理员权限；不在应用内静默提权，交给系统包管理器，安装完由用户重新打开应用。
  async function installDeb() {
    const error = await adapter.openPath(state.filePath)
    if (error) throw new Error(error)
    installing = false
    emit({ status: 'downloaded', checking: false, error: '' })
    return { ok: true, target: 'deb', manual: true, path: state.filePath }
  }

  // macOS：解压 zip 后替换当前 .app；先改名备份，复制失败时恢复，避免应用被留在半坏状态。
  async function installMac() {
    if (!appBundlePath || !appBundlePath.endsWith('.app')) throw new Error('未找到当前应用包路径')
    if (appBundlePath.includes('/AppTranslocation/')) {
      throw new Error('应用正在隔离位置运行，请先移动到“应用程序”文件夹后重试')
    }
    if (appBundlePath.startsWith('/Volumes/')) {
      throw new Error('应用正在磁盘映像中运行，请先拖到“应用程序”文件夹后重试')
    }
    if (typeof adapter.extractZip !== 'function' || typeof adapter.copyDir !== 'function') {
      throw new Error('当前版本缺少解压组件')
    }
    const tmpDir = path.join(dir, 'mac-extract')
    fs.rmSync(tmpDir, { recursive: true, force: true })
    fs.mkdirSync(tmpDir, { recursive: true })
    try {
      await adapter.extractZip(state.filePath, tmpDir)
      const newBundle = findAppBundle(tmpDir)
      if (!newBundle) throw new Error('压缩包中没有 .app')
      const exeName = path.basename(appExePath || path.join(appBundlePath, 'Contents', 'MacOS', path.basename(appBundlePath, '.app')))
      let newExe = path.join(newBundle, 'Contents', 'MacOS', exeName)
      if (!fs.existsSync(newExe)) {
        const macosDir = path.join(newBundle, 'Contents', 'MacOS')
        let entries = []
        try { entries = fs.readdirSync(macosDir, { withFileTypes: true }) } catch {}
        const main = entries.find((e) => e.isFile())
        if (!main) throw new Error('压缩包中的应用不完整')
        newExe = path.join(macosDir, main.name)
      }
      const backup = `${appBundlePath}.old`
      fs.rmSync(backup, { recursive: true, force: true })
      fs.renameSync(appBundlePath, backup)
      try {
        await adapter.copyDir(newBundle, appBundlePath)
      } catch (e) {
        fs.rmSync(appBundlePath, { recursive: true, force: true })
        try { fs.renameSync(backup, appBundlePath) } catch {}
        throw e
      }
      fs.rmSync(backup, { recursive: true, force: true })
      // zip 的 com.apple.quarantine 会被 ditto 带到新 .app；未公证构建带隔离启动会提示“已损坏”。
      // 清理失败不阻止更新，用户仍可按 README 手动执行 xattr。
      if (typeof adapter.clearQuarantine === 'function') {
        try { await adapter.clearQuarantine(appBundlePath) } catch {}
      }
      await adapter.relaunch(path.join(appBundlePath, 'Contents', 'MacOS', path.basename(newExe)), ['--updated'])
      quitAfterRelaunch()
      return { ok: true, target: 'zip', path: appBundlePath }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  async function install() {
    if (installing) return { ok: false, error: '正在启动安装程序' }
    if (!state.asset || state.asset.kind !== expectedKind) {
      return { ok: false, error: '安装包类型与当前版本不匹配，请重新检查更新' }
    }
    if (state.status !== 'downloaded' || !state.filePath) {
      return { ok: false, error: '安装包不存在，请重新下载' }
    }
    if (!fs.existsSync(state.filePath)) {
      // 安装包被杀毒软件隔离或被清理：清掉 pending 元数据并回到可再次下载的状态。
      clearPending()
      emit({
        status: 'available',
        filePath: '',
        download: null,
        digestVerified: null,
        error: '安装包已不存在，请重新下载',
      })
      return { ok: false, error: '安装包已不存在，请重新下载' }
    }
    if (!isPackaged) return { ok: false, error: '开发模式下不会运行安装程序，请在打包后的版本中使用' }

    opGen++
    installing = true
    emit({ status: 'installing', checking: false, error: '' })
    try {
      if (expectedKind === 'portable') return await installPortable()
      if (expectedKind === 'setup') return await installSetup()
      if (expectedKind === 'appimage') return await installAppImage()
      if (expectedKind === 'deb') return await installDeb()
      if (expectedKind === 'zip') return await installMac()
      throw new Error('不支持的安装包类型')
    } catch (e) {
      installing = false
      // 自动安装失败时退回“打开安装程序 / 打开下载位置”，让用户手动完成。
      try {
        if (expectedKind === 'setup') await adapter.openPath(state.filePath)
        else adapter.showItemInFolder(state.filePath)
        const hint = expectedKind === 'portable'
          ? '无法自动替换便携版，已打开安装包所在文件夹'
          : expectedKind === 'setup'
            ? '无法自动安装，已打开安装程序'
            : expectedKind === 'deb'
              ? '无法打开系统安装器，已打开下载位置'
              : '无法自动替换，已打开下载位置'
        const detail = e?.message ? `（${e.message}）` : ''
        emit({ status: 'downloaded', checking: false, error: `${hint}${detail}` })
        return { ok: false, target: expectedKind, error: `无法自动安装${detail}` }
      } catch {
        const text = `无法启动安装程序：${e?.message || e}`
        emit({ status: 'error', checking: false, error: text })
        return { ok: false, target: expectedKind, error: text }
      }
    }
  }

  function links() {
    const asset = state.asset
    const all = asset ? mirrorUrls(asset.url, effectiveMirrors, { allowHttp }) : []
    const direct = all.find((x) => x.label === '直连')?.url || ''
    return {
      pageUrl: state.pageUrl || `${pageBase}/${repo}/releases`,
      direct,
      mirrors: all.filter((x) => x.label !== '直连'),
      name: asset?.name || '',
      size: asset?.size || 0,
      digest: asset?.digest || null,
      filePath: state.filePath || '',
    }
  }

  function startAuto() {
    if (timer || interval || disposed || !autoCheck) return
    timer = setTimeout(() => { timer = null; check({ manual: false }).catch(() => {}) }, firstCheckDelayMs)
    interval = setInterval(() => check({ manual: false, force: true }).catch(() => {}), checkIntervalMs)
    timer.unref?.()
    interval.unref?.()
  }

  function stopAuto() {
    if (timer) clearTimeout(timer)
    if (interval) clearInterval(interval)
    timer = null
    interval = null
    clearRetry()
    retryAttempt = 0
  }

  function setAutoCheck(on) {
    autoCheck = !!on
    if (autoCheck) {
      retryAttempt = 0
      startAuto()
    } else stopAuto()
  }

  function start() {
    restore()
    if (autoCheck) startAuto()
  }

  function dispose() {
    disposed = true
    stopAuto()
    clearRetry()
    if (controller) { controller.abort(); controller = null }
  }

  return {
    start,
    dispose,
    check,
    download,
    cancel,
    install,
    links,
    restore,
    setAutoCheck,
    state: snapshot,
  }
}

module.exports = {
  DEFAULT_REPO,
  DEFAULT_MIRRORS,
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  RETRY_DELAYS,
  parseVersion,
  compareVersions,
  isNewer,
  parseDigest,
  artifactName,
  expectedTarget,
  verifyPackageHead,
  isAllowedDownloadUrl,
  isRepoAssetUrl,
  pageUrlFor,
  normalizeRelease,
  tagFromLocation,
  mirrorUrls,
  checkSources,
  checkErrorText,
  createUpdater,
}
