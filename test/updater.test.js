import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import updater from '../electron/updater.js'

const {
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
  DEFAULT_MIRRORS,
} = updater

const dirs = []
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-updater-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

// 2 KB 的假 PE 文件（前两个字节必须是 MZ，下载逻辑会检查）
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(2046, 1)])
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function releaseRaw({ version = '0.3.0', digest = sha256(EXE), setupUrl, size = EXE.length } = {}) {
  const base = `https://github.com/HarLin97/dsm-music/releases/download/v${version}`
  return {
    tag_name: `v${version}`,
    body: '### 新功能\n\n- 在线升级。\n- 修复若干问题。',
    published_at: '2026-11-30T08:00:00Z',
    html_url: `https://github.com/HarLin97/dsm-music/releases/tag/v${version}`,
    assets: [
      {
        name: `DSM-Music-Setup-${version}.exe`,
        size,
        browser_download_url: setupUrl || `${base}/DSM-Music-Setup-${version}.exe`,
        digest: digest ? `sha256:${digest}` : undefined,
        content_type: 'application/octet-stream',
      },
      {
        name: `DSM-Music-Portable-${version}.exe`,
        size,
        browser_download_url: `${base}/DSM-Music-Portable-${version}.exe`,
        digest: digest ? `sha256:${digest}` : undefined,
      },
    ],
  }
}

function makeAdapter({ json, redirect, download } = {}) {
  return {
    fetchJson: vi.fn(json || (async () => { throw new Error('no json') })),
    fetchRedirect: vi.fn(redirect || (async () => { throw new Error('no redirect') })),
    download: vi.fn(download || (async () => { throw new Error('no download') })),
    copyFile: vi.fn(async (src, dest) => fs.promises.copyFile(src, dest)),
    chmod: vi.fn(async (file, mode) => fs.promises.chmod(file, mode)),
    extractZip: vi.fn(async () => { throw new Error('no extractZip') }),
    copyDir: vi.fn(async (src, dest) => fs.cpSync(src, dest, { recursive: true })),
    clearQuarantine: vi.fn(async () => true),
    relaunch: vi.fn(async () => true),
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
  }
}

const DIRECT_SOURCE = [{ id: 'direct', label: '直连', kind: 'api', url: 'https://api.github.com/repos/HarLin97/dsm-music/releases/latest', delayMs: 0, trusted: true }]

function makeUpdater({ adapter, dir = tmpDir(), currentVersion = '0.2.0', sources = DIRECT_SOURCE, ...opts } = {}) {
  const states = []
  const notes = []
  const onInstall = vi.fn()
  const u = createUpdater({
    currentVersion,
    adapter,
    storageDir: dir,
    isPackaged: true,
    autoCheck: false,
    sources,
    platform: 'win32',
    arch: 'x64',
    onState: (s) => states.push(s),
    onNotify: (n) => notes.push(n),
    onInstall,
    ...opts,
  })
  u.restore()
  return { u, states, notes, onInstall, dir }
}

function seedDownloaded(dir, { kind = 'setup', version = '0.3.0' } = {}) {
  const release = normalizeRelease(releaseRaw({ version }))
  const asset = release.assets[kind]
  const file = path.join(dir, asset.name)
  fs.writeFileSync(file, EXE)
  fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({
    version,
    filePath: file,
    asset,
    release: { version, notes: 'x', pageUrl: release.pageUrl, publishedAt: '' },
    downloadedAt: 1,
    digestVerified: true,
  }))
  return { release, asset, file }
}

async function until(fn, ms = 1500) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('等待超时')
}

describe('版本比较', () => {
  it('按数字段比较并忽略 v 前缀 / build 元数据', () => {
    expect(compareVersions('0.2.0', '0.3.0')).toBe(-1)
    expect(compareVersions('v0.3.0', '0.3.0')).toBe(0)
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
    expect(compareVersions('0.3.0+abc', '0.3.0')).toBe(0)
    expect(compareVersions('1.0.0', '0.9.9')).toBe(1)
  })

  it('预发布版本低于同号正式版', () => {
    expect(isNewer('0.3.0', '0.3.0-beta.2')).toBe(true)
    expect(isNewer('0.3.0-beta.2', '0.3.0-beta.1')).toBe(true)
    expect(isNewer('0.3.0-beta.1', '0.3.0')).toBe(false)
    expect(compareVersions('0.3.0-alpha', '0.3.0-beta')).toBe(-1)
    expect(compareVersions('0.3.0-beta.2', '0.3.0-beta.10')).toBe(-1)
  })

  it('无效版本号不会被当成更新', () => {
    expect(isNewer('latest', '0.2.0')).toBe(false)
    expect(isNewer('0.3.0', '')).toBe(false)
  })
})

describe('发布信息解析', () => {
  it('解析标签、说明、安装版与便携版资产，并识别 SHA-256', () => {
    const r = normalizeRelease(releaseRaw({ digest: sha256(EXE) }))
    expect(r.version).toBe('0.3.0')
    expect(r.tag).toBe('v0.3.0')
    expect(r.notes).toContain('在线升级')
    expect(r.assets.setup.name).toBe('DSM-Music-Setup-0.3.0.exe')
    expect(r.assets.portable.name).toBe('DSM-Music-Portable-0.3.0.exe')
    expect(r.assets.setup.digest).toEqual({ algo: 'sha256', value: sha256(EXE) })
  })

  it('没有资产列表时按固定命名规则构造下载地址', () => {
    const r = normalizeRelease({ tag_name: 'v0.3.0', body: 'x' })
    expect(r.assets.setup.url).toBe('https://github.com/HarLin97/dsm-music/releases/download/v0.3.0/DSM-Music-Setup-0.3.0.exe')
    expect(r.assets.setup.digest).toBeNull()
  })

  it('拒绝指向非 GitHub / 非镜像主机的资产地址', () => {
    const raw = releaseRaw({ setupUrl: 'https://evil.example/DSM-Music-Setup-0.3.0.exe' })
    const r = normalizeRelease(raw)
    expect(r.assets.setup.url).not.toContain('evil.example')
    expect(r.assets.setup.url).toContain('github.com/HarLin97/dsm-music/releases/download')
  })

  it('从重定向地址中取版本标签', () => {
    expect(tagFromLocation('https://github.com/o/r/releases/tag/v0.3.0')).toBe('v0.3.0')
    expect(tagFromLocation('https://gh-proxy.com/https://github.com/o/r/releases/tag/0.3.0')).toBe('0.3.0')
    expect(tagFromLocation('https://example.com/')).toBe('')
  })

  it('校验摘要格式', () => {
    expect(parseDigest({ digest: 'sha256:abcd' })).toEqual({ algo: 'sha256', value: 'abcd' })
    expect(parseDigest({ sha256: 'a'.repeat(64) })).toEqual({ algo: 'sha256', value: 'a'.repeat(64) })
    expect(parseDigest({ digest: 'md5:abcd' })).toBeNull()
  })

  it('资产地址必须锚定在配置的仓库下', () => {
    expect(isRepoAssetUrl('https://github.com/HarLin97/dsm-music/releases/download/v0.3.0/DSM-Music-Setup-0.3.0.exe')).toBe(true)
    expect(isRepoAssetUrl('https://github.com/attacker/repo/releases/download/v0.3.0/evil.exe')).toBe(false)
    expect(isRepoAssetUrl('https://github.com/HarLin97/dsm-music/../../attacker/repo/releases/download/x/evil.exe')).toBe(false)
    expect(isRepoAssetUrl('https://objects.githubusercontent.com/x.exe')).toBe(false)
  })

  it('镜像来源忽略资产地址和摘要，只按配置仓库构造下载地址', () => {
    const raw = releaseRaw({ digest: sha256(EXE) })
    raw.assets[0].browser_download_url = 'https://github.com/attacker/repo/releases/download/v0.3.0/DSM-Music-Setup-0.3.0.exe'
    raw.assets[1].browser_download_url = 'https://github.com/attacker/repo/releases/download/v0.3.0/DSM-Music-Portable-0.3.0.exe'
    const r = normalizeRelease(raw, { trustAssets: false })
    expect(r.assets.setup.url).toBe('https://github.com/HarLin97/dsm-music/releases/download/v0.3.0/DSM-Music-Setup-0.3.0.exe')
    expect(r.assets.portable.url).toBe('https://github.com/HarLin97/dsm-music/releases/download/v0.3.0/DSM-Music-Portable-0.3.0.exe')
    expect(r.assets.setup.digest).toBeNull()
    expect(r.assets.portable.digest).toBeNull()
  })

  it('直连来源也拒绝指向其他仓库的资产地址', () => {
    const raw = releaseRaw()
    raw.assets[0].browser_download_url = 'https://github.com/attacker/repo/releases/download/v0.3.0/DSM-Music-Setup-0.3.0.exe'
    const r = normalizeRelease(raw, { trustAssets: true })
    expect(r.assets.setup.url).toContain('/HarLin97/dsm-music/releases/download/')
    expect(r.assets.setup.url).not.toContain('attacker')
  })

  it('发布页地址只由配置的仓库构造，忽略 html_url', () => {
    const r = normalizeRelease({ ...releaseRaw(), html_url: 'https://evil-phishing.example/releases' })
    expect(r.pageUrl).toBe('https://github.com/HarLin97/dsm-music/releases/tag/v0.3.0')
    expect(pageUrlFor({ repo: 'o/r', pageBase: 'https://github.com', tag: 'v1.0.0' })).toBe('https://github.com/o/r/releases/tag/v1.0.0')
  })

  it('过长的发布说明带截断提示，且不切断代理对', () => {
    const r = normalizeRelease({ tag_name: 'v0.3.0', body: 'x'.repeat(9000) })
    expect(r.notes.length).toBeLessThan(9000)
    expect(r.notes).toContain('已截断')
    const emoji = normalizeRelease({ tag_name: 'v0.3.0', body: `${'x'.repeat(7999)}😀tail` })
    expect(emoji.notes).not.toContain('�')
  })
})

describe('下载地址与镜像', () => {
  it('直连在前，镜像按配置顺序追加', () => {
    const url = 'https://github.com/o/r/releases/download/v1/x.exe'
    const list = mirrorUrls(url, [{ id: 'a', label: 'A', prefix: 'https://a.example' }, { id: 'b', label: 'B', prefix: 'https://b.example/' }])
    expect(list.map((x) => x.label)).toEqual(['直连', 'A', 'B'])
    expect(list[1].url).toBe(`https://a.example/${url}`)
    expect(list[2].url).toBe(`https://b.example/${url}`)
  })

  it('过滤非 http(s) 镜像，避免把安装包指向奇怪协议', () => {
    const list = mirrorUrls('https://github.com/o/r/releases/download/v1/x.exe', [
      { id: 'bad', label: '坏镜像', prefix: 'ftp://bad.example/' },
      { id: 'good', label: '好镜像', prefix: 'https://good.example/' },
    ])
    expect(list.some((x) => x.label === '坏镜像')).toBe(false)
    expect(list.some((x) => x.label === '好镜像')).toBe(true)
  })

  it('只允许 GitHub、GitHub 资产主机和配置的镜像主机', () => {
    expect(isAllowedDownloadUrl('https://github.com/o/r/releases/download/v1/x.exe')).toBe(true)
    expect(isAllowedDownloadUrl('https://objects.githubusercontent.com/x')).toBe(true)
    expect(isAllowedDownloadUrl('https://evil.example/x.exe')).toBe(false)
    expect(isAllowedDownloadUrl('http://127.0.0.1:1234/x.exe', { allowHttp: true })).toBe(true)
    expect(isAllowedDownloadUrl('http://example.com/x.exe', { allowHttp: true })).toBe(false)
    expect(isAllowedDownloadUrl('https://mirror.example/https://github.com/x', { mirrors: [{ label: 'M', prefix: 'https://mirror.example/' }] })).toBe(true)
  })

  it('检查源包含直连 API、镜像 API 与重定向兜底', () => {
    const sources = checkSources({ mirrors: DEFAULT_MIRRORS })
    expect(sources[0].url).toContain('api.github.com/repos/HarLin97/dsm-music/releases/latest')
    expect(sources[0].delayMs).toBe(0)
    expect(sources.some((s) => s.kind === 'redirect' && s.url.includes('/releases/latest'))).toBe(true)
    expect(sources.some((s) => s.label === DEFAULT_MIRRORS[0].label)).toBe(true)
  })
})

describe('检查更新', () => {
  it('直连发现新版本，选中安装包并通知', async () => {
    const adapter = makeAdapter({ json: async () => releaseRaw() })
    const { u, notes, states } = makeUpdater({ adapter })
    const s = await u.check({ manual: true })
    expect(s.status).toBe('available')
    expect(s.latestVersion).toBe('0.3.0')
    expect(s.asset.name).toBe('DSM-Music-Setup-0.3.0.exe')
    expect(s.notes).toContain('在线升级')
    expect(notes[0].type).toBe('available')
    expect(states.some((x) => x.status === 'checking')).toBe(true)
  })

  it('已是最新版本时返回 latest', async () => {
    const adapter = makeAdapter({ json: async () => releaseRaw({ version: '0.2.0' }) })
    const { u } = makeUpdater({ adapter })
    const s = await u.check({ manual: true })
    expect(s.status).toBe('latest')
    expect(s.latestVersion).toBe('0.2.0')
  })

  it('直连失败后自动换镜像', async () => {
    const adapter = makeAdapter({
      json: async (url) => {
        if (new URL(url).hostname === 'api.github.com') throw new Error('offline')
        return releaseRaw()
      },
    })
    const { u } = makeUpdater({
      adapter,
      sources: [
        DIRECT_SOURCE[0],
        { id: 'mirror', label: '镜像', kind: 'api', url: 'https://mirror.example/https://api.github.com/repos/HarLin97/dsm-music/releases/latest', delayMs: 0 },
      ],
      mirrors: [{ id: 'm', label: '镜像', prefix: 'https://mirror.example/' }],
    })
    const s = await u.check({ manual: true })
    expect(s.status).toBe('available')
    expect(adapter.fetchJson).toHaveBeenCalledTimes(2)
  })

  it('API 全部失败时用 releases/latest 重定向兜底', async () => {
    const adapter = makeAdapter({
      json: async () => { throw new Error('blocked') },
      redirect: async () => 'https://github.com/HarLin97/dsm-music/releases/tag/v0.3.0',
    })
    const { u } = makeUpdater({
      adapter,
      sources: [
        DIRECT_SOURCE[0],
        { id: 'redirect', label: '直连', kind: 'redirect', url: 'https://github.com/HarLin97/dsm-music/releases/latest', delayMs: 0 },
      ],
    })
    const s = await u.check({ manual: true })
    expect(s.status).toBe('available')
    expect(s.asset.url).toContain('/releases/download/v0.3.0/DSM-Music-Setup-0.3.0.exe')
    expect(s.asset.digest).toBeNull()
  })

  it('全部源失败时给出可读错误；403 提示限流', async () => {
    const adapter = makeAdapter({
      json: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }) },
      redirect: async () => { throw new Error('blocked') },
    })
    const { u } = makeUpdater({
      adapter,
      sources: [
        DIRECT_SOURCE[0],
        { id: 'redirect', label: '直连', kind: 'redirect', url: 'https://github.com/HarLin97/dsm-music/releases/latest', delayMs: 0 },
      ],
    })
    const s = await u.check({ manual: true })
    expect(s.status).toBe('error')
    expect(s.error).toContain('频繁')
    expect(checkErrorText([{ status: 403 }])).toContain('频繁')
  })

  it('自动检查在 6 小时内复用结果，不再打接口', async () => {
    const adapter = makeAdapter({ json: async () => releaseRaw() })
    const { u } = makeUpdater({ adapter })
    await u.check({ manual: false })
    expect(adapter.fetchJson).toHaveBeenCalledTimes(1)
    await u.check({ manual: false })
    expect(adapter.fetchJson).toHaveBeenCalledTimes(1)
    await u.check({ manual: true })
    expect(adapter.fetchJson).toHaveBeenCalledTimes(2)
  })

  it('已下载的版本再次检查时保持 downloaded，不重新提示 available', async () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir)
    const adapter = makeAdapter({ json: async () => releaseRaw() })
    const { u, notes, states } = makeUpdater({ adapter, dir })
    expect(u.state().status).toBe('downloaded')
    const s = await u.check({ manual: true })
    expect(s.status).toBe('downloaded')
    expect(s.checking).toBe(false)
    expect(s.filePath).toBe(file)
    expect(notes.filter((n) => n.type === 'available')).toHaveLength(0)
    // 检查期间保留 downloaded 状态，只把 checking 作为独立标志，横幅/安装按钮不会消失。
    expect(states.some((x) => x.status === 'downloaded' && x.checking === true)).toBe(true)
  })

  it('远端 latest 回退到比已下载版本旧时保留下载', async () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir, { version: '0.4.0' })
    const adapter = makeAdapter({ json: async () => releaseRaw({ version: '0.3.9' }) })
    const { u } = makeUpdater({ adapter, dir })
    const s = await u.check({ manual: true })
    expect(s.status).toBe('downloaded')
    expect(s.latestVersion).toBe('0.4.0')
    expect(fs.existsSync(file)).toBe(true)
    expect(fs.existsSync(path.join(dir, 'pending-setup.json'))).toBe(true)
  })

  it('重启后保留直连 API 提供的 SHA-256 摘要', async () => {
    const dir = tmpDir()
    const digest = sha256(EXE)
    const adapter = makeAdapter({ json: async () => releaseRaw({ digest }) })
    const { u } = makeUpdater({ adapter, dir })
    await u.check({ manual: true })
    expect(u.state().asset.digest).toEqual({ algo: 'sha256', value: digest })

    const restored = makeUpdater({ adapter: makeAdapter(), dir }).u
    expect(restored.state().status).toBe('available')
    expect(restored.state().asset.digest).toEqual({ algo: 'sha256', value: digest })
  })

  it('发现更新的版本时清掉旧安装包和 pending', async () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir)
    const adapter = makeAdapter({ json: async () => releaseRaw({ version: '0.4.0' }) })
    const { u } = makeUpdater({ adapter, dir })
    const s = await u.check({ manual: true })
    expect(s.status).toBe('available')
    expect(s.latestVersion).toBe('0.4.0')
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.existsSync(path.join(dir, 'pending.json'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'pending-setup.json'))).toBe(false)
  })

  it('手动检查失败时保留已下载状态，仍可安装', async () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir)
    const adapter = makeAdapter({ json: async () => { throw new Error('offline') } })
    const { u } = makeUpdater({ adapter, dir })
    const s = await u.check({ manual: true })
    expect(s.status).toBe('downloaded')
    expect(s.error).toContain('无法连接')
    const r = await u.install()
    expect(r.ok).toBe(true)
    expect(adapter.relaunch).toHaveBeenCalledWith(file, ['/S', '--updated', '--force-run'])
  })

  it('安装包被删除后检查回到 available', async () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir)
    fs.unlinkSync(file)
    const adapter = makeAdapter({ json: async () => releaseRaw() })
    const { u } = makeUpdater({ adapter, dir })
    expect(u.state().status).not.toBe('downloaded')
    const s = await u.check({ manual: true })
    expect(s.status).toBe('available')
  })

  it('检查进行中开始下载会等检查完成，并用新版本信息写 pending', async () => {
    let resolveJson
    const jsonPromise = new Promise((r) => { resolveJson = r })
    const digest = sha256(EXE)
    const adapter = makeAdapter({
      json: () => jsonPromise,
      download: async (url, { file }) => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, EXE)
        return { size: EXE.length, sha256: digest }
      },
    })
    const { u, dir } = makeUpdater({ adapter })
    const checking = u.check({ manual: true })
    const downloading = u.download()
    resolveJson(releaseRaw({ version: '0.4.0', digest }))
    await checking
    const s = await downloading
    expect(s.status).toBe('downloaded')
    expect(s.latestVersion).toBe('0.4.0')
    expect(s.filePath).toBe(path.join(dir, 'DSM-Music-Setup-0.4.0.exe'))
    const pending = JSON.parse(fs.readFileSync(path.join(dir, 'pending-setup.json'), 'utf8'))
    expect(pending.version).toBe('0.4.0')
    expect(pending.asset.name).toBe('DSM-Music-Setup-0.4.0.exe')
  })

  it('自动检查失败后按退避重试，成功即恢复', async () => {
    let calls = 0
    const adapter = makeAdapter({
      json: async () => {
        calls++
        if (calls === 1) throw new Error('offline')
        return releaseRaw()
      },
    })
    const { u } = makeUpdater({ adapter, autoCheck: true, retryDelays: [20] })
    const s = await u.check({ manual: false, force: true })
    expect(s.status).not.toBe('available')
    await until(() => adapter.fetchJson.mock.calls.length >= 2)
    await until(() => u.state().status === 'available')
  })

  it('限流失败不触发短间隔重试', async () => {
    const adapter = makeAdapter({
      json: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }) },
    })
    const { u } = makeUpdater({ adapter, autoCheck: true, retryDelays: [20] })
    await u.check({ manual: false, force: true })
    await new Promise((r) => setTimeout(r, 80))
    expect(adapter.fetchJson).toHaveBeenCalledTimes(1)
  })
})

describe('下载安装包', () => {
  it('直连失败后换镜像下载，校验大小与 SHA-256 后落盘', async () => {
    const digest = sha256(EXE)
    const adapter = makeAdapter({
      json: async () => releaseRaw({ digest }),
      download: async (url, { file, onProgress }) => {
        if (new URL(url).hostname === 'github.com') throw new Error('direct failed')
        onProgress({ received: 512, total: EXE.length, speed: 1024 })
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, EXE)
        onProgress({ received: EXE.length, total: EXE.length, speed: 2048 })
        return { size: EXE.length, sha256: digest }
      },
    })
    const { u, notes, dir } = makeUpdater({
      adapter,
      mirrors: [{ id: 'm', label: 'Mirror', prefix: 'https://mirror.example/' }],
    })
    await u.check({ manual: true })
    const s = await u.download()
    expect(s.status).toBe('downloaded')
    expect(s.digestVerified).toBe(true)
    expect(s.filePath).toBe(path.join(dir, 'DSM-Music-Setup-0.3.0.exe'))
    expect(fs.readFileSync(s.filePath).subarray(0, 2).toString()).toBe('MZ')
    expect(notes.some((n) => n.type === 'downloaded')).toBe(true)
    expect(fs.existsSync(path.join(dir, 'pending-setup.json'))).toBe(true)
    expect(adapter.download).toHaveBeenCalledTimes(2)
  })

  it('摘要不匹配时拒绝安装包，不会留下半成品', async () => {
    const digest = sha256(EXE)
    const adapter = makeAdapter({
      json: async () => releaseRaw({ digest }),
      download: async (url, { file }) => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, EXE)
        return { size: EXE.length, sha256: '0'.repeat(64) }
      },
    })
    const { u, dir, notes } = makeUpdater({ adapter })
    await u.check({ manual: true })
    const s = await u.download()
    expect(s.status).toBe('error')
    expect(s.error).toContain('下载失败')
    expect(notes.some((n) => n.type === 'error')).toBe(true)
    expect(fs.existsSync(path.join(dir, 'DSM-Music-Setup-0.3.0.exe'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'DSM-Music-Setup-0.3.0.exe.part'))).toBe(false)
  })

  it('取消下载会回到可再次下载的状态', async () => {
    let started = false
    const adapter = makeAdapter({
      json: async () => releaseRaw(),
      download: (url, { signal }) => new Promise((resolve, reject) => {
        started = true
        signal.addEventListener('abort', () => {
          const e = new Error('已取消')
          e.code = 'ABORT_ERR'
          reject(e)
        })
      }),
    })
    const { u } = makeUpdater({ adapter })
    await u.check({ manual: true })
    const pending = u.download()
    await until(() => started)
    u.cancel()
    const s = await pending
    expect(s.status).toBe('available')
    expect(s.download).toBeNull()
  })

  it('没有资产时下载给出错误', async () => {
    const { u } = makeUpdater({ adapter: makeAdapter() })
    const s = await u.download()
    expect(s.status).toBe('error')
    expect(s.error).toContain('请先检查更新')
  })

  it('下载新版本后清理旧的安装包', async () => {
    const dir = tmpDir()
    const old = path.join(dir, 'DSM-Music-Setup-0.2.9.exe')
    fs.writeFileSync(old, EXE)
    const digest = sha256(EXE)
    const adapter = makeAdapter({
      json: async () => releaseRaw({ digest }),
      download: async (url, { file }) => {
        fs.writeFileSync(file, EXE)
        return { size: EXE.length, sha256: digest }
      },
    })
    const { u } = makeUpdater({ adapter, dir })
    await u.check({ manual: true })
    const s = await u.download()
    expect(s.status).toBe('downloaded')
    expect(fs.existsSync(old)).toBe(false)
  })
})

describe('恢复与安装', () => {
  it('重启后能从 pending.json 恢复已下载状态', () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir)
    const { u } = makeUpdater({ adapter: makeAdapter(), dir })
    const s = u.state()
    expect(s.status).toBe('downloaded')
    expect(s.filePath).toBe(file)
  })

  it('安装版通过 app.relaunch 启动静默安装程序，随后退出应用', async () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir)
    const adapter = makeAdapter()
    const { u, onInstall } = makeUpdater({ adapter, dir })
    const r = await u.install()
    expect(r.ok).toBe(true)
    expect(r.portable).toBe(false)
    expect(adapter.relaunch).toHaveBeenCalledWith(file, ['/S', '--updated', '--force-run'])
    await until(() => onInstall.mock.calls.length > 0)
  })

  it('便携版复制到原 exe 所在目录，并用 app.relaunch 启动新文件', async () => {
    const root = tmpDir()
    const updates = path.join(root, 'updates')
    const apps = path.join(root, 'apps')
    fs.mkdirSync(updates, { recursive: true })
    fs.mkdirSync(apps, { recursive: true })
    const { file } = seedDownloaded(updates, { kind: 'portable' })
    const adapter = makeAdapter()
    const { u, onInstall } = makeUpdater({
      adapter,
      dir: updates,
      portableFile: path.join(apps, 'DSM-Music-Portable-0.2.0.exe'),
    })
    const r = await u.install()
    expect(r.ok).toBe(true)
    expect(r.portable).toBe(true)
    const dest = path.join(apps, 'DSM-Music-Portable-0.3.0.exe')
    expect(adapter.copyFile).toHaveBeenCalledWith(file, dest)
    expect(adapter.relaunch).toHaveBeenCalledWith(dest, [])
    await until(() => onInstall.mock.calls.length > 0)
  })

  it('开发模式下不执行安装', async () => {
    const dir = tmpDir()
    seedDownloaded(dir)
    const { u } = makeUpdater({ adapter: makeAdapter(), dir, isPackaged: false })
    const r = await u.install()
    expect(r.ok).toBe(false)
    expect(r.error).toContain('开发模式')
  })

  it('无法自动启动时退回打开安装程序，并保留已下载状态', async () => {
    const dir = tmpDir()
    seedDownloaded(dir)
    const adapter = makeAdapter()
    adapter.relaunch.mockRejectedValueOnce(new Error('relaunch failed'))
    const { u } = makeUpdater({ adapter, dir })
    const r = await u.install()
    expect(r.ok).toBe(false)
    expect(adapter.openPath).toHaveBeenCalled()
    expect(u.state().status).toBe('downloaded')
  })

  it('安装包在下载后被删除时，install 回到可重新下载的状态', async () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir)
    const { u } = makeUpdater({ adapter: makeAdapter(), dir })
    expect(u.state().status).toBe('downloaded')
    fs.unlinkSync(file)
    const r = await u.install()
    expect(r.ok).toBe(false)
    expect(r.error).toContain('不存在')
    expect(u.state().status).toBe('available')
    expect(fs.existsSync(path.join(dir, 'pending.json'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'pending-setup.json'))).toBe(false)
  })

  it('便携版不会恢复安装版留下的 pending，也不会删除它的安装包', () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir, { kind: 'setup' })
    const { u } = makeUpdater({
      adapter: makeAdapter(),
      dir,
      portableFile: path.join(dir, 'apps', 'DSM-Music-Portable-0.2.0.exe'),
    })
    expect(u.state().status).not.toBe('downloaded')
    expect(fs.existsSync(file)).toBe(true)
  })

  it('安装版和便携版的 pending 互不覆盖', () => {
    const dir = tmpDir()
    seedDownloaded(dir, { kind: 'setup', version: '0.3.0' })
    const release = normalizeRelease(releaseRaw({ version: '0.4.0' }))
    const portableFile = path.join(dir, release.assets.portable.name)
    fs.writeFileSync(portableFile, EXE)
    fs.writeFileSync(path.join(dir, 'pending-portable.json'), JSON.stringify({
      version: '0.4.0',
      filePath: portableFile,
      asset: release.assets.portable,
      release: { version: '0.4.0', tag: 'v0.4.0', notes: '', publishedAt: '' },
    }))

    const setup = makeUpdater({ adapter: makeAdapter(), dir }).u
    expect(setup.state().status).toBe('downloaded')
    expect(setup.state().latestVersion).toBe('0.3.0')

    const portable = makeUpdater({
      adapter: makeAdapter(),
      dir,
      portableFile: path.join(dir, 'apps', 'DSM-Music-Portable-0.2.0.exe'),
    }).u
    expect(portable.state().status).toBe('downloaded')
    expect(portable.state().latestVersion).toBe('0.4.0')
    expect(fs.existsSync(portableFile)).toBe(true)
    expect(fs.existsSync(path.join(dir, 'DSM-Music-Setup-0.3.0.exe'))).toBe(true)
  })

  it('安装完成后再次启动会清掉 pending 和安装包', () => {
    const dir = tmpDir()
    const { file } = seedDownloaded(dir, { version: '0.3.0' })
    const { u } = makeUpdater({ adapter: makeAdapter(), dir, currentVersion: '0.3.0' })
    expect(u.state().status).not.toBe('downloaded')
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.existsSync(path.join(dir, 'pending.json'))).toBe(false)
  })

  it('pending 指向 updates 目录外的文件时拒绝恢复', () => {
    const dir = tmpDir()
    const outside = path.join(tmpDir(), 'DSM-Music-Setup-0.3.0.exe')
    fs.writeFileSync(outside, EXE)
    const release = normalizeRelease(releaseRaw())
    fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({
      version: '0.3.0',
      filePath: outside,
      asset: release.assets.setup,
      release: { version: '0.3.0', tag: 'v0.3.0', notes: '', publishedAt: '' },
    }))
    const { u } = makeUpdater({ adapter: makeAdapter(), dir })
    expect(u.state().status).not.toBe('downloaded')
    expect(fs.existsSync(path.join(dir, 'pending.json'))).toBe(false)
  })

  it('安装包类型与当前版本不匹配时拒绝安装', async () => {
    const dir = tmpDir()
    seedDownloaded(dir, { kind: 'setup' })
    const { u } = makeUpdater({
      adapter: makeAdapter(),
      dir,
      portableFile: path.join(dir, 'apps', 'DSM-Music-Portable-0.2.0.exe'),
    })
    // 手动构造一个错误的 downloaded 状态：直接调用 install 应拒绝，而不是用错参数启动。
    const r = await u.install()
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/类型|不存在/)
  })
})

// ---------- 跨平台 ----------
const APPIMAGE = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x41, 0x49, 0x02]), Buffer.alloc(2048, 1)])
const APPIMAGE_OLD = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x41, 0x49, 0x02]), Buffer.alloc(1024, 9)])
const DEB = Buffer.concat([Buffer.from('!<arch>\n'), Buffer.alloc(2048, 2)])
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(2048, 3)])

function platformReleaseRaw({ version = '0.3.0', platform = 'linux', arch = 'x64', kind = 'appimage', bytes = APPIMAGE } = {}) {
  const name = artifactName(kind, version, platform, arch)
  const base = `https://github.com/HarLin97/dsm-music/releases/download/v${version}`
  return {
    tag_name: `v${version}`,
    body: 'x',
    assets: [{
      name,
      size: bytes.length,
      browser_download_url: `${base}/${name}`,
      digest: `sha256:${sha256(bytes)}`,
      content_type: 'application/octet-stream',
    }],
  }
}

function seedCrossDownloaded(dir, { platform, arch = 'x64', kind, version = '0.3.0', bytes }) {
  const release = normalizeRelease(platformReleaseRaw({ platform, arch, kind, bytes, version }), { platform, arch })
  const asset = release.assets[kind]
  const file = path.join(dir, asset.name)
  fs.writeFileSync(file, bytes)
  fs.writeFileSync(path.join(dir, `pending-${kind}.json`), JSON.stringify({
    version,
    filePath: file,
    asset,
    release: { version, tag: `v${version}`, notes: '', publishedAt: '' },
    downloadedAt: 1,
    digestVerified: true,
  }))
  return { release, asset, file }
}

describe('跨平台产物选择', () => {
  it('artifactName 与 electron-builder 的 ${arch} 规则一致', () => {
    expect(artifactName('setup', '0.4.0', 'win32', 'x64')).toBe('DSM-Music-Setup-0.4.0.exe')
    expect(artifactName('portable', '0.4.0', 'win32', 'x64')).toBe('DSM-Music-Portable-0.4.0.exe')
    expect(artifactName('appimage', '0.4.0', 'linux', 'x64')).toBe('DSM-Music-0.4.0-x86_64.AppImage')
    expect(artifactName('appimage', '0.4.0', 'linux', 'arm64')).toBe('DSM-Music-0.4.0-arm64.AppImage')
    expect(artifactName('deb', '0.4.0', 'linux', 'x64')).toBe('DSM-Music-0.4.0-amd64.deb')
    expect(artifactName('deb', '0.4.0', 'linux', 'arm64')).toBe('DSM-Music-0.4.0-arm64.deb')
    expect(artifactName('zip', '0.4.0', 'darwin', 'x64')).toBe('DSM-Music-0.4.0-x64.zip')
    expect(artifactName('zip', '0.4.0', 'darwin', 'arm64')).toBe('DSM-Music-0.4.0-arm64.zip')
  })

  it('expectedTarget 按运行形态选择安装包', () => {
    expect(expectedTarget({ platform: 'win32' })).toBe('setup')
    expect(expectedTarget({ platform: 'win32', portableFile: 'C:\\x.exe' })).toBe('portable')
    expect(expectedTarget({ platform: 'linux' })).toBe('deb')
    expect(expectedTarget({ platform: 'linux', appImagePath: '/tmp/x.AppImage' })).toBe('appimage')
    expect(expectedTarget({ platform: 'darwin' })).toBe('zip')
    expect(expectedTarget({ platform: 'freebsd' })).toBeNull()
  })

  it('verifyPackageHead 识别各平台安装包魔数', () => {
    expect(verifyPackageHead('setup', EXE)).toBe(true)
    expect(verifyPackageHead('appimage', APPIMAGE)).toBe(true)
    expect(verifyPackageHead('deb', DEB)).toBe(true)
    expect(verifyPackageHead('zip', ZIP)).toBe(true)
    expect(verifyPackageHead('appimage', EXE)).toBe(false)
    expect(verifyPackageHead('deb', Buffer.from('MZxxxxxx'))).toBe(false)
    expect(verifyPackageHead('zip', Buffer.from('<!doctype html>'))).toBe(false)
  })

  it('Linux 发布按架构选择 AppImage / deb，macOS 选择对应架构的 zip', () => {
    const version = '0.4.0'
    const base = `https://github.com/HarLin97/dsm-music/releases/download/v${version}`
    const names = [
      'DSM-Music-0.4.0-x86_64.AppImage',
      'DSM-Music-0.4.0-arm64.AppImage',
      'DSM-Music-0.4.0-amd64.deb',
      'DSM-Music-0.4.0-arm64.deb',
      'DSM-Music-0.4.0-x64.dmg',
      'DSM-Music-0.4.0-arm64.dmg',
      'DSM-Music-0.4.0-x64.zip',
      'DSM-Music-0.4.0-arm64.zip',
    ]
    const raw = {
      tag_name: `v${version}`,
      body: 'x',
      assets: names.map((name) => ({ name, size: 10, browser_download_url: `${base}/${name}` })),
    }
    const lx = normalizeRelease(raw, { platform: 'linux', arch: 'x64' })
    expect(lx.assets.appimage.name).toBe('DSM-Music-0.4.0-x86_64.AppImage')
    expect(lx.assets.deb.name).toBe('DSM-Music-0.4.0-amd64.deb')
    expect(lx.assets.zip).toBeUndefined()

    const la = normalizeRelease(raw, { platform: 'linux', arch: 'arm64' })
    expect(la.assets.appimage.name).toBe('DSM-Music-0.4.0-arm64.AppImage')
    expect(la.assets.deb.name).toBe('DSM-Music-0.4.0-arm64.deb')

    const ma = normalizeRelease(raw, { platform: 'darwin', arch: 'arm64' })
    expect(ma.assets.zip.name).toBe('DSM-Music-0.4.0-arm64.zip')
    expect(ma.assets.dmg.name).toBe('DSM-Music-0.4.0-arm64.dmg')
    expect(ma.assets.appimage).toBeUndefined()
  })

  it('缺少当前架构时不会误用其它架构的包', () => {
    const base = 'https://github.com/HarLin97/dsm-music/releases/download/v0.4.0'
    const raw = {
      tag_name: 'v0.4.0',
      body: 'x',
      assets: [
        { name: 'DSM-Music-0.4.0-arm64.zip', size: 10, browser_download_url: `${base}/DSM-Music-0.4.0-arm64.zip` },
        { name: 'DSM-Music-0.4.0-arm64.dmg', size: 10, browser_download_url: `${base}/DSM-Music-0.4.0-arm64.dmg` },
      ],
    }
    expect(normalizeRelease(raw, { platform: 'darwin', arch: 'x64' })).toBeNull()
  })

  it('发布里没有任何本平台产物时返回 null', () => {
    const raw = {
      tag_name: 'v0.4.0',
      body: 'x',
      assets: [{ name: 'source.zip', size: 10, browser_download_url: 'https://github.com/HarLin97/dsm-music/releases/download/v0.4.0/source.zip' }],
    }
    expect(normalizeRelease(raw, { platform: 'win32' })).toBeNull()
  })
})

describe('跨平台下载与安装', () => {
  it('Linux AppImage 下载后校验 ELF 头', async () => {
    const dir = tmpDir()
    const adapter = makeAdapter({
      json: async () => platformReleaseRaw({ kind: 'appimage', bytes: APPIMAGE }),
      download: async (url, { file }) => {
        fs.writeFileSync(file, APPIMAGE)
        return { size: APPIMAGE.length, sha256: sha256(APPIMAGE) }
      },
    })
    const { u } = makeUpdater({ adapter, dir, platform: 'linux', arch: 'x64', appImagePath: path.join(dir, 'App.AppImage') })
    await u.check({ manual: true })
    const s = await u.download()
    expect(s.status).toBe('downloaded')
    expect(s.target).toBe('appimage')
    expect(s.filePath).toBe(path.join(dir, 'DSM-Music-0.3.0-x86_64.AppImage'))
  })

  it('下载内容不是对应平台安装包时拒绝保存', async () => {
    const dir = tmpDir()
    const html = Buffer.concat([Buffer.from('<!doctype html>'), Buffer.alloc(APPIMAGE.length - 15, 1)])
    const adapter = makeAdapter({
      json: async () => platformReleaseRaw({ kind: 'appimage', bytes: html }),
      download: async (url, { file }) => {
        fs.writeFileSync(file, html)
        return { size: html.length, sha256: sha256(html) }
      },
    })
    const { u } = makeUpdater({ adapter, dir, platform: 'linux', arch: 'x64', appImagePath: path.join(dir, 'App.AppImage') })
    await u.check({ manual: true })
    const s = await u.download()
    expect(s.status).toBe('error')
    expect(s.error).toContain('AppImage')
    expect(fs.existsSync(path.join(dir, 'DSM-Music-0.3.0-x86_64.AppImage'))).toBe(false)
  })

  it('AppImage 原地替换为下载的新文件并重启', async () => {
    const root = tmpDir()
    const updates = path.join(root, 'updates')
    const apps = path.join(root, 'apps')
    fs.mkdirSync(updates, { recursive: true })
    fs.mkdirSync(apps, { recursive: true })
    const current = path.join(apps, 'App.AppImage')
    fs.writeFileSync(current, APPIMAGE_OLD)
    const { file } = seedCrossDownloaded(updates, { platform: 'linux', kind: 'appimage', bytes: APPIMAGE })
    const adapter = makeAdapter()
    const { u, onInstall } = makeUpdater({
      adapter,
      dir: updates,
      platform: 'linux',
      arch: 'x64',
      appImagePath: current,
    })
    const r = await u.install()
    expect(r.ok).toBe(true)
    expect(r.target).toBe('appimage')
    expect(fs.readFileSync(current)).toEqual(APPIMAGE)
    expect(adapter.chmod).toHaveBeenCalled()
    expect(adapter.relaunch).toHaveBeenCalledWith(current, ['--updated'])
    await until(() => onInstall.mock.calls.length > 0)
    expect(fs.existsSync(file)).toBe(true)
  })

  it('Linux deb 交给系统安装器，应用不退出', async () => {
    const root = tmpDir()
    const updates = path.join(root, 'updates')
    fs.mkdirSync(updates, { recursive: true })
    const { file } = seedCrossDownloaded(updates, { platform: 'linux', kind: 'deb', bytes: DEB })
    const adapter = makeAdapter()
    const { u, onInstall } = makeUpdater({ adapter, dir: updates, platform: 'linux', arch: 'x64' })
    const r = await u.install()
    expect(r).toMatchObject({ ok: true, target: 'deb', manual: true })
    expect(adapter.openPath).toHaveBeenCalledWith(file)
    expect(adapter.relaunch).not.toHaveBeenCalled()
    expect(u.state().status).toBe('downloaded')
    expect(onInstall).not.toHaveBeenCalled()
  })

  it('macOS zip 解压后替换 .app 并重启新版本', async () => {
    const root = tmpDir()
    const updates = path.join(root, 'updates')
    fs.mkdirSync(updates, { recursive: true })
    const bundle = path.join(root, 'App.app')
    const exe = path.join(bundle, 'Contents', 'MacOS', 'App')
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    fs.writeFileSync(exe, 'old')
    seedCrossDownloaded(updates, { platform: 'darwin', kind: 'zip', bytes: ZIP })
    const adapter = makeAdapter()
    adapter.extractZip.mockImplementation(async (zip, dest) => {
      const dir = path.join(dest, 'App.app', 'Contents', 'MacOS')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'App'), 'new')
    })
    const { u, onInstall } = makeUpdater({
      adapter,
      dir: updates,
      platform: 'darwin',
      arch: 'x64',
      appBundlePath: bundle,
      appExePath: exe,
    })
    const r = await u.install()
    expect(r.ok).toBe(true)
    expect(r.target).toBe('zip')
    expect(fs.readFileSync(exe, 'utf8')).toBe('new')
    expect(fs.existsSync(`${bundle}.old`)).toBe(false)
    expect(adapter.clearQuarantine).toHaveBeenCalledWith(bundle)
    expect(adapter.clearQuarantine.mock.invocationCallOrder[0])
      .toBeLessThan(adapter.relaunch.mock.invocationCallOrder[0])
    expect(adapter.relaunch).toHaveBeenCalledWith(exe, ['--updated'])
    await until(() => onInstall.mock.calls.length > 0)
  })

  it('macOS 清除隔离标记失败时仍继续重启', async () => {
    const root = tmpDir()
    const updates = path.join(root, 'updates')
    fs.mkdirSync(updates, { recursive: true })
    const bundle = path.join(root, 'App.app')
    const exe = path.join(bundle, 'Contents', 'MacOS', 'App')
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    fs.writeFileSync(exe, 'old')
    seedCrossDownloaded(updates, { platform: 'darwin', kind: 'zip', bytes: ZIP })
    const adapter = makeAdapter()
    adapter.clearQuarantine.mockRejectedValue(new Error('xattr failed'))
    adapter.extractZip.mockImplementation(async (zip, dest) => {
      const dir = path.join(dest, 'App.app', 'Contents', 'MacOS')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'App'), 'new')
    })
    const { u } = makeUpdater({
      adapter,
      dir: updates,
      platform: 'darwin',
      arch: 'x64',
      appBundlePath: bundle,
      appExePath: exe,
    })
    const r = await u.install()
    expect(r.ok).toBe(true)
    expect(adapter.relaunch).toHaveBeenCalledWith(exe, ['--updated'])
  })
})
