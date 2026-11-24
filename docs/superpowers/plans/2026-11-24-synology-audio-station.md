# 群晖 Audio Station 客户端改造 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把现有飞牛音乐 Electron 客户端彻底改造成对接群晖 DSM 7 Audio Station 的“群晖音乐”客户端，保留 UI/播放器，移除群晖没有可靠接口的歌词、收藏与写操作。

**Architecture:** 渲染进程仍只访问自定义协议 `dsm://srv`；主进程负责 `SYNO.API.Auth` 登录、`sid`/`SynoToken` 注入、请求转发、封面磁盘缓存和音频流超时。群晖字段在 `src/api.js` 统一映射成现有领域对象，页面组件不做后端适配。

**Tech Stack:** Electron 44, React 19, Zustand 5, Vite 8, Vitest 5, node:test + playwright-core, Electron safeStorage/DPAPI。

**Spec:** `docs/superpowers/specs/2026-11-24-synology-audio-station-design.md`

---

## 开始前

- 当前分支应为 `design/synology-audio-station`，spec 已提交。
- 基线检查：`npm run check` 应通过（如果失败，先记录失败项，不要在本计划中修无关问题）。
- 本计划中的“群晖字段”来自社区实现；mock server 的响应形状就是客户端契约。真实 NAS 联调时若字段不同，只改 `src/api.js` 的映射和 `electron/synology.js`，不要改页面。
- 每个 Task 结束都提交一次，提交前至少跑该 Task 指定的测试。

## 文件地图

| 文件 | 责任 |
|---|---|
| `electron/synology.js` | 群晖地址、URL、登录参数、错误码、会话头、封面 URL 的纯函数 |
| `electron/dsmClient.js` | 基于注入 fetch 的登录/登出/API 探测/请求客户端 |
| `electron/main.js` | 会话、`dsm://` 代理、窗口、托盘、封面缓存接线 |
| `electron/preload.js` | `window.dsm` 的唯一 IPC 表面 |
| `src/api.js` | 群晖 API 调用、分页、DTO 映射、封面/流 URL |
| `src/store.js` | 认证、播放器、UI 状态；不再有歌词/收藏 |
| `src/pages/Login.jsx` | 服务器地址 + 账号 + 密码 + OTP + 记住设备 |
| `src/pages/{Library,Detail,Search}.jsx` | 资料库页面；移除收藏/最近播放/歌单编辑 |
| `src/components/{Player,SongList,Sidebar,common,Cards}.jsx` | 移除歌词/收藏/写操作入口 |
| `src/ball/Ball.jsx` | 悬浮球；移除歌词行与喜欢按钮 |
| `electron/tray.js` | 托盘；移除歌词与喜欢 |
| `dev/mock-dsm.js` | DSM/Audio Station 模拟服务器（开发 + e2e） |
| `e2e/smoke.test.mjs` | 端到端测试；OTP 登录、浏览、播放、重启、托盘/悬浮球 |
| `test/synology.test.js` | 纯函数测试 |
| `test/dsmClient.test.js` | 客户端测试（假 fetch） |
| `test/mock-dsm.test.js` | 模拟服务器集成测试 |
| `test/api.test.js` | 群晖 DTO 映射与 URL 测试 |

## 群晖 API 契约（mock 与客户端共用）

所有 API 调用走 `GET <base>/webapi/entry.cgi`（认证走 `auth.cgi`，探测走 `query.cgi`）。

- 认证：
  `auth.cgi?api=SYNO.API.Auth&version=6&method=login&session=AudioStation&format=sid&enable_syno_token=yes&account=...&passwd=...&otp_code=...&enable_device_token=yes&device_name=DSMusic&device_id=...`
  成功：`{ success: true, data: { sid, did?, synotoken? } }`
  失败：`{ success: false, error: { code } }`
- 探测：
  `query.cgi?api=SYNO.API.Info&version=1&method=query&query=SYNO.AudioStation.*`
  成功：`{ success: true, data: { "SYNO.AudioStation.Song": { path, minVersion, maxVersion }, ... } }`
- 列表统一返回：`{ success: true, data: { offset, total, songs|albums|artists|genres|playlists: [...] } }`
- 请求参数统一：`offset`、`limit`、`library=shared`、`additional=song_tag,song_audio,song_rating`。
- 歌曲对象：
  ```json
  {
    "id": "music_1",
    "title": "夜曲",
    "path": "/music/...",
    "additional": {
      "song_tag": { "album": "十一月的萧邦", "album_id": "album_1", "artist": "周杰伦", "artist_id": "artist_1", "genre": "流行", "year": 2005, "track": 1, "disc": 1, "duration": 226 },
      "song_audio": { "codec": "flac", "bitrate": 920, "frequency": 96000 },
      "song_rating": { "rating": 0 }
    }
  }
  ```
- 专辑：`{ id, name, artist, artist_id, year, song_count, cover }`
- 艺人：`{ id, name, cover, album_count, song_count }`
- 流派：`{ id, name, song_count }`
- 歌单：`{ id, name, song_count, library }`
- 封面：`entry.cgi?api=SYNO.AudioStation.Cover&version=1&method=getalbumcover|getartistcover|getsongcover&id=...&size=small|medium|large|original`
- 音频流：`entry.cgi?api=SYNO.AudioStation.Stream&version=1&method=stream&id=...`
- 会话错误码：`105/106/107/119`。

---

### Task 1: 群晖纯函数与单元测试

**Files:**
- Create: `electron/synology.js`
- Test: `test/synology.test.js`

- [ ] **Step 1: 写失败测试**

创建 `test/synology.test.js`：

```js
import { describe, expect, it } from 'vitest'
import syno from '../electron/synology.js'

const {
  normalizeBase,
  apiUrl,
  loginParams,
  parseLogin,
  authErrorText,
  isSessionError,
  withSession,
  sessionHeaders,
  coverUrl,
} = syno

describe('normalizeBase', () => {
  it('补全协议、去掉尾部斜杠', () => {
    expect(normalizeBase('192.168.1.10:5000')).toBe('http://192.168.1.10:5000')
    expect(normalizeBase('https://nas.example.com/')).toBe('https://nas.example.com')
  })
  it('保留反向代理子路径，去掉 /webapi 后缀', () => {
    expect(normalizeBase('https://host/dsm/')).toBe('https://host/dsm')
    expect(normalizeBase('https://host/dsm/webapi')).toBe('https://host/dsm')
  })
  it('空值和非法地址返回空串', () => {
    expect(normalizeBase('')).toBe('')
    expect(normalizeBase('http://')).toBe('')
  })
})

describe('apiUrl', () => {
  it('拼 entry.cgi 并编码参数', () => {
    const u = new URL(apiUrl('http://nas:5000', 'SYNO.AudioStation.Song', 'list', { offset: 0, limit: 10, keyword: 'a b' }))
    expect(u.pathname).toBe('/webapi/entry.cgi')
    expect(u.searchParams.get('api')).toBe('SYNO.AudioStation.Song')
    expect(u.searchParams.get('version')).toBe('1')
    expect(u.searchParams.get('method')).toBe('list')
    expect(u.searchParams.get('keyword')).toBe('a b')
  })
  it('支持 auth.cgi 路径', () => {
    expect(apiUrl('http://nas:5000', 'SYNO.API.Auth', 'login', {}, 6, 'auth.cgi')).toContain('/webapi/auth.cgi')
  })
})

describe('loginParams', () => {
  it('OTP 与 device token', () => {
    expect(loginParams({ account: 'u', password: 'p', otp: '123456' })).toMatchObject({
      api: 'SYNO.API.Auth',
      version: 6,
      method: 'login',
      session: 'AudioStation',
      format: 'sid',
      enable_syno_token: 'yes',
      account: 'u',
      passwd: 'p',
      otp_code: '123456',
    })
    expect(loginParams({ account: 'u', password: 'p', rememberDevice: true })).toMatchObject({
      enable_device_token: 'yes',
      device_name: 'DSMusic',
    })
    expect(loginParams({ account: 'u', password: 'p', did: 'did_1', rememberDevice: true })).toMatchObject({ device_id: 'did_1' })
    expect(loginParams({ account: 'u', password: 'p', did: 'did_1' }).enable_device_token).toBeUndefined()
  })
})

describe('parseLogin / 错误码', () => {
  it('成功响应', () => {
    expect(parseLogin({ success: true, data: { sid: 's', did: 'd', synotoken: 't' } })).toEqual({ ok: true, sid: 's', did: 'd', synotoken: 't' })
  })
  it('失败响应', () => {
    expect(parseLogin({ success: false, error: { code: 406 } })).toEqual({ ok: false, code: 406 })
  })
  it('OTP 与会话错误', () => {
    expect(authErrorText(406)).toBe('需要两步验证码')
    expect(authErrorText(404)).toBe('两步验证码错误')
    expect(isSessionError(119)).toBe(true)
    expect(isSessionError(400)).toBe(false)
  })
})

describe('会话与封面 URL', () => {
  it('withSession 只加 _sid，不改原 URL', () => {
    const u = new URL(withSession('http://nas/webapi/entry.cgi?api=x', 's1'))
    expect(u.searchParams.get('_sid')).toBe('s1')
    expect(u.searchParams.get('api')).toBe('x')
  })
  it('sessionHeaders', () => {
    expect(sessionHeaders('s1', 't1')).toEqual({ Cookie: 'id=s1', 'X-SYNO-TOKEN': 't1' })
  })
  it('coverUrl 按类型选方法并映射尺寸', () => {
    expect(coverUrl('http://nas', 'album:a1', 160)).toContain('method=getalbumcover')
    expect(coverUrl('http://nas', 'artist:ar1', 600)).toContain('method=getartistcover')
    expect(coverUrl('http://nas', 'song:m1', 1024)).toContain('method=getsongcover')
    const u = new URL(coverUrl('http://nas', 'album:a1', 160))
    expect(u.searchParams.get('size')).toBe('small')
    expect(coverUrl('http://nas', '', 160)).toBe('')
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run test/synology.test.js`
Expected: FAIL，提示 `Cannot find module '../electron/synology.js'`。

- [ ] **Step 3: 实现纯函数**

创建 `electron/synology.js`：

```js
// 群晖 DSM Web API 的纯函数：地址、参数、会话头、错误码。
// 不依赖 Electron，便于单元测试。
const AUTH_API = 'SYNO.API.Auth'
const AUTH_VERSION = 6
const SESSION_NAME = 'AudioStation'
const DEVICE_NAME = 'DSMusic'

function normalizeBase(input) {
  let raw = String(input || '').trim()
  if (!raw) return ''
  if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw
  let u
  try { u = new URL(raw) } catch { return '' }
  let p = u.pathname.replace(/\/+$/, '')
  if (/\/webapi$/i.test(p)) p = p.replace(/\/webapi$/i, '')
  return `${u.origin}${p}`
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1') } catch { return '' }
}

function apiUrl(base, api, method, params = {}, version = 1, path = 'entry.cgi') {
  const u = new URL(base + '/webapi/' + path)
  u.searchParams.set('api', api)
  u.searchParams.set('version', String(version))
  u.searchParams.set('method', method)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v))
  }
  return u.toString()
}

function loginParams({ account, password, otp, did, rememberDevice, deviceName = DEVICE_NAME } = {}) {
  const p = {
    api: AUTH_API,
    version: AUTH_VERSION,
    method: 'login',
    session: SESSION_NAME,
    format: 'sid',
    enable_syno_token: 'yes',
    account: String(account || ''),
    passwd: String(password || ''),
  }
  if (otp) p.otp_code = String(otp)
  if (did) p.device_id = String(did)
  else if (rememberDevice) {
    p.enable_device_token = 'yes'
    p.device_name = deviceName
  }
  return p
}

function parseLogin(json) {
  if (json && json.success === true) {
    const d = json.data || {}
    return { ok: true, sid: String(d.sid || ''), did: String(d.did || ''), synotoken: String(d.synotoken || '') }
  }
  return { ok: false, code: json && json.error && json.error.code }
}

const AUTH_ERRORS = {
  400: '账号或密码错误',
  401: '账号已被停用',
  402: '没有访问权限',
  403: '需要两步验证码',
  404: '两步验证码错误',
  406: '需要两步验证码',
  407: '账号已被封锁',
}
const authErrorText = (code) => AUTH_ERRORS[code] || `登录失败（${code || '未知错误'}）`

const SESSION_CODES = new Set([105, 106, 107, 119])
const isSessionError = (code) => SESSION_CODES.has(Number(code))

function withSession(url, sid) {
  const u = new URL(url)
  if (sid) u.searchParams.set('_sid', sid)
  return u.toString()
}

function sessionHeaders(sid, synotoken) {
  const h = {}
  if (sid) h.Cookie = `id=${sid}`
  if (synotoken) h['X-SYNO-TOKEN'] = synotoken
  return h
}

// 把渲染层的 coverId（album:<id> / artist:<id> / song:<id>）变成封面接口 URL
function coverUrl(base, coverId, size = 'small') {
  const i = String(coverId || '').indexOf(':')
  if (i < 0) return ''
  const kind = coverId.slice(0, i)
  const id = coverId.slice(i + 1)
  const method = { album: 'getalbumcover', artist: 'getartistcover', song: 'getsongcover' }[kind]
  if (!method || !id) return ''
  return apiUrl(base, 'SYNO.AudioStation.Cover', method, { id, size }, 1)
}

module.exports = {
  AUTH_API,
  AUTH_VERSION,
  SESSION_NAME,
  DEVICE_NAME,
  normalizeBase,
  hostOf,
  apiUrl,
  loginParams,
  parseLogin,
  authErrorText,
  isSessionError,
  withSession,
  sessionHeaders,
  coverUrl,
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run test/synology.test.js`
Expected: PASS，所有用例通过。

- [ ] **Step 5: 提交**

```bash
git add electron/synology.js test/synology.test.js
git commit -m "feat: add Synology API pure helpers"
```

---

### Task 2: DSM 模拟服务器

**Files:**
- Create: `dev/mock-dsm.js`
- Create: `test/mock-dsm.test.js`
- Modify: `package.json`（增加 `mock:dsm` 脚本）

- [ ] **Step 1: 写失败的集成测试**

创建 `test/mock-dsm.test.js`：

```js
import { after, before, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createMockServer } = require('../dev/mock-dsm.js')

let mock
let base

before(async () => {
  mock = createMockServer({ requireOtp: true, otp: '123456' })
  const port = await mock.start(0)
  base = `http://127.0.0.1:${port}`
})
after(() => mock.close())

const get = (path) => fetch(base + path).then((r) => r.json())

describe('DSM 模拟服务器', () => {
  it('未带 OTP 返回 406，错误 OTP 返回 404，正确 OTP 返回 sid', async () => {
    expect(await get('/webapi/auth.cgi?api=SYNO.API.Auth&version=6&method=login&account=demo&passwd=demo')).toEqual({ success: false, error: { code: 406 } })
    expect(await get('/webapi/auth.cgi?api=SYNO.API.Auth&version=6&method=login&account=demo&passwd=demo&otp_code=000000')).toEqual({ success: false, error: { code: 404 } })
    const r = await get('/webapi/auth.cgi?api=SYNO.API.Auth&version=6&method=login&account=demo&passwd=demo&otp_code=123456')
    expect(r.success).toBe(true)
    expect(r.data.sid).toMatch(/^sid_/)
  })

  it('query.cgi 返回 AudioStation API 描述', async () => {
    const r = await get('/webapi/query.cgi?api=SYNO.API.Info&version=1&method=query&query=SYNO.AudioStation.*')
    expect(r.success).toBe(true)
    expect(r.data['SYNO.AudioStation.Song'].path).toBe('entry.cgi')
  })

  it('带 sid 可以列出歌曲、专辑、艺人与流派', async () => {
    const login = await get('/webapi/auth.cgi?api=SYNO.API.Auth&version=6&method=login&account=demo&passwd=demo&otp_code=123456')
    const sid = login.data.sid
    const songs = await get(`/webapi/entry.cgi?api=SYNO.AudioStation.Song&version=3&method=list&offset=0&limit=5&library=shared&additional=song_tag,song_audio,song_rating&_sid=${sid}`)
    expect(songs.success).toBe(true)
    expect(songs.data.songs).toHaveLength(5)
    expect(songs.data.songs[0].additional.song_tag.artist).toBeTruthy()
    expect(songs.data.total).toBeGreaterThan(5)

    const albums = await get(`/webapi/entry.cgi?api=SYNO.AudioStation.Album&version=1&method=list&offset=0&limit=5&_sid=${sid}`)
    expect(albums.data.albums[0].cover).toBeTruthy()
    const artists = await get(`/webapi/entry.cgi?api=SYNO.AudioStation.Artist&version=1&method=list&offset=0&limit=5&_sid=${sid}`)
    expect(artists.data.artists[0].name).toBeTruthy()
    const genres = await get(`/webapi/entry.cgi?api=SYNO.AudioStation.Genre&version=1&method=list&_sid=${sid}`)
    expect(genres.data.genres.length).toBeGreaterThan(0)
  })

  it('无 sid 返回 119', async () => {
    expect(await get('/webapi/entry.cgi?api=SYNO.AudioStation.Song&version=3&method=list&offset=0&limit=1')).toEqual({ success: false, error: { code: 119 } })
  })

  it('封面返回图片，音频支持 Range', async () => {
    const login = await get('/webapi/auth.cgi?api=SYNO.API.Auth&version=6&method=login&account=demo&passwd=demo&otp_code=123456')
    const sid = login.data.sid
    const cover = await fetch(`${base}/webapi/entry.cgi?api=SYNO.AudioStation.Cover&version=1&method=getalbumcover&id=album_0&size=small&_sid=${sid}`)
    expect(cover.status).toBe(200)
    expect(cover.headers.get('content-type')).toContain('image/')

    const songs = await get(`/webapi/entry.cgi?api=SYNO.AudioStation.Song&version=3&method=list&offset=0&limit=1&_sid=${sid}`)
    const id = songs.data.songs[0].id
    const stream = await fetch(`${base}/webapi/entry.cgi?api=SYNO.AudioStation.Stream&version=1&method=stream&id=${id}&_sid=${sid}`, { headers: { range: 'bytes=0-99' } })
    expect(stream.status).toBe(206)
    expect(stream.headers.get('content-range')).toMatch(/^bytes 0-99\//)
    expect((await stream.arrayBuffer()).byteLength).toBe(100)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run test/mock-dsm.test.js`
Expected: FAIL，`Cannot find module '../dev/mock-dsm.js'`。

- [ ] **Step 3: 实现模拟服务器**

创建 `dev/mock-dsm.js`：

```js
// 群晖 DSM / Audio Station 模拟服务器（开发与 e2e）
// 启动：npm run mock  →  地址填 127.0.0.1:5666，账号 demo，密码 demo，OTP 123456（设置 MOCK_REQUIRE_OTP=1 时）
const http = require('http')
const crypto = require('crypto')

const DEFAULT_PORT = +process.env.PORT || 5666
const DEFAULT_OTP = process.env.MOCK_OTP || '123456'
const SHOWCASE = process.env.MOCK_SHOWCASE === '1'
const WRITE_DELAY = +process.env.MOCK_WRITE_DELAY || 0

const ARTIST_NAMES = SHOWCASE
  ? ['北岸', '白昼航线', '苏木', '鲸落', '南风知意', '纸月亮']
  : ['周杰伦', '林俊杰', '陈奕迅', '邓紫棋', '五月天', '李荣浩']
const WORDS = SHOWCASE
  ? ['晚风邮差', '海边的信', '夏夜漫游', '一万光年', '旧城往事', '山间来信', '慢一点', '月光航线', '落日飞行', '人海', '晴朗', '城市边缘']
  : ['夜曲', '晴天', '稻香', '七里香', '星空', '海阔天空', '光年之外', '浮夸', '十年', '后来', '告白气球', '最长的电影']
const GENRES = ['流行', '摇滚', '民谣', 'R&B', '电子', '古典']
const hash = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7)

function buildData() {
  const artists = ARTIST_NAMES.map((name, i) => ({ id: `artist_${i}`, name, cover: `artist_${i}` }))
  const albums = []
  const tracks = []
  let n = 0
  artists.forEach((ar, ai) => {
    const count = 2 + (ai % 3)
    for (let k = 0; k < count; k++) {
      const album = {
        id: `album_${albums.length}`,
        name: WORDS[(ai * 3 + k * 5) % WORDS.length] + (k ? ' ' + (k + 1) : ''),
        artist: ar.name,
        artist_id: ar.id,
        year: 2005 + ((ai + k * 3) % 19),
        cover: `album_${albums.length}`,
      }
      albums.push(album)
      const tc = 8 + ((ai + k) % 5)
      for (let t = 0; t < tc; t++) {
        const title = WORDS[(ai * 7 + k * 3 + t * 11) % WORDS.length] + (t >= 6 ? ' (Live)' : '')
        tracks.push({
          id: `music_${n++}`,
          title,
          path: `/music/${ar.name}/${album.name}/${t + 1} ${title}.flac`,
          album: album.name,
          album_id: album.id,
          artist: ar.name,
          artist_id: ar.id,
          genre: GENRES[(ai + t) % GENRES.length],
          year: album.year,
          track: t + 1,
          disc: 1,
          duration: 150 + ((hash(title) + t * 13) % 120),
          codec: t % 3 === 0 ? 'flac' : 'mp3',
          bitrate: t % 3 === 0 ? 920 : 320,
          frequency: t % 3 === 0 ? 96000 : 44100,
        })
      }
      album.song_count = tc
      ar.album_count = (ar.album_count || 0) + 1
    }
    ar.song_count = tracks.filter((t) => t.artist_id === ar.id).length
  })
  const genres = GENRES.map((name, i) => ({ id: `genre_${i}`, name, song_count: tracks.filter((t) => t.genre === name).length }))
  const playlists = [
    { id: 'playlist_1', name: SHOWCASE ? '周末的清晨' : '通勤路上', song_ids: tracks.slice(0, 12).map((t) => t.id), library: 'shared' },
    { id: 'playlist_2', name: SHOWCASE ? '深夜的公路' : '深夜单曲循环', song_ids: tracks.slice(30, 40).map((t) => t.id), library: 'shared' },
  ]
  return { artists, albums, tracks, genres, playlists }
}

function showcaseCover(id) {
  const r = (k) => (hash(id + k) % 1000) / 1000
  const h = Math.floor(r('h') * 360), h2 = (h + 30 + Math.floor(r('h2') * 80)) % 360
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
<defs><linearGradient id="g" x1="0" y1="0" x2="0.3" y2="1"><stop offset="0" stop-color="hsl(${h},65%,62%)"/><stop offset="1" stop-color="hsl(${h2},70%,30%)"/></linearGradient></defs>
<rect width="600" height="600" fill="url(#g)"/><circle cx="${150 + r('x') * 300}" cy="${180 + r('y') * 240}" r="${90 + r('s') * 90}" fill="hsl(${(h + 180) % 360},90%,70%)" opacity=".55"/></svg>`
}

function cover(id) {
  if (SHOWCASE) return showcaseCover(id)
  const h = hash(id) % 360
  const label = String(id).startsWith('artist_') ? '♪' : String(id).split('_').pop()
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h},70%,58%)"/><stop offset="1" stop-color="hsl(${(h + 60) % 360},75%,38%)"/></linearGradient></defs>
<rect width="600" height="600" fill="url(#g)"/><text x="300" y="360" font-family="Segoe UI,sans-serif" font-size="200" font-weight="700" fill="rgba(255,255,255,.85)" text-anchor="middle">${label}</text></svg>`
}

function wav(track) {
  const rate = 8000, secs = Math.min(90, Math.round(track.duration))
  const total = rate * secs
  const buf = Buffer.alloc(44 + total * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + total * 2, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(total * 2, 40)
  const scale = [0, 2, 4, 7, 9, 12, 9, 7], base = 220 * Math.pow(2, (hash(track.id) % 7) / 12)
  for (let i = 0; i < total; i++) {
    const t = i / rate, step = Math.floor(t * 2.5), f = base * Math.pow(2, scale[(step + hash(track.id)) % 8] / 12)
    const env = Math.max(0, 1 - ((t * 2.5) % 1) * 0.9)
    buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * f * t) * 9000 * env), 44 + i * 2)
  }
  return buf
}

function createMockServer({ requireOtp = false, otp = DEFAULT_OTP, showcase = SHOWCASE, writeDelay = WRITE_DELAY } = {}) {
  const data = buildData()
  const sessions = new Set()
  const devices = new Set()
  const coverLog = []
  const wavCache = new Map()

  const ok = (d) => ({ success: true, data: d })
  const fail = (code) => ({ success: false, error: { code } })
  const json = (res, o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)) }

  function sidOf(req, q) {
    if (q.get('_sid')) return q.get('_sid')
    const m = /(?:^|;\s*)id=([^;]+)/.exec(req.headers.cookie || '')
    return m ? m[1] : ''
  }
  function authOk(req, q) { return sessions.has(sidOf(req, q)) }

  function page(q, list, key, map) {
    const offset = Math.max(0, +q.get('offset') || 0)
    const limit = Math.max(1, Math.min(1000, +q.get('limit') || 500))
    return ok({ offset, total: list.length, [key]: list.slice(offset, offset + limit).map(map) })
  }

  const songJson = (t) => ({
    id: t.id,
    title: t.title,
    path: t.path,
    type: 'file',
    additional: {
      song_tag: { album: t.album, album_id: t.album_id, artist: t.artist, artist_id: t.artist_id, genre: t.genre, year: t.year, track: t.track, disc: t.disc, duration: t.duration },
      song_audio: { codec: t.codec, bitrate: t.bitrate, frequency: t.frequency },
      song_rating: { rating: 0 },
    },
  })
  const albumJson = (a) => ({ id: a.id, name: a.name, artist: a.artist, artist_id: a.artist_id, year: a.year, song_count: a.song_count, cover: a.cover })
  const artistJson = (a) => ({ id: a.id, name: a.name, cover: a.cover, album_count: a.album_count, song_count: a.song_count })
  const genreJson = (g) => ({ id: g.id, name: g.name, song_count: g.song_count })
  const playlistJson = (p) => ({ id: p.id, name: p.name, song_count: p.song_ids.length, library: p.library })

  function filterSongs(q) {
    const album = q.get('album')
    const artist = q.get('artist')
    const genre = q.get('genre')
    const playlist = q.get('playlist')
    const keyword = (q.get('keyword') || '').toLowerCase()
    let out = data.tracks
    if (album) out = out.filter((t) => t.album === album || t.album_id === album)
    if (artist) out = out.filter((t) => t.artist === artist || t.artist_id === artist)
    if (genre) out = out.filter((t) => t.genre === genre || data.genres.find((g) => g.id === genre)?.name === t.genre)
    if (playlist) {
      const pl = data.playlists.find((p) => p.id === playlist)
      out = pl ? pl.song_ids.map((id) => data.tracks.find((t) => t.id === id)).filter(Boolean) : []
    }
    if (keyword) out = out.filter((t) => (t.title + t.artist + t.album).toLowerCase().includes(keyword))
    const sortBy = q.get('sort_by')
    if (sortBy === 'name' || sortBy === 'title') out = [...out].sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
    if (sortBy === 'time') out = [...out].sort((a, b) => b.id.localeCompare(a.id))
    if (q.get('sort_direction') === 'DESC') out = [...out].reverse()
    return out
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x')
    const q = u.searchParams
    const api = q.get('api') || ''
    const method = q.get('method') || ''

    if (u.pathname === '/__mock/covers') {
      if (req.method === 'DELETE') coverLog.length = 0
      return json(res, coverLog)
    }
    if (u.pathname === '/__mock/expire') {
      sessions.clear()
      return json(res, { ok: true })
    }

    if (u.pathname === '/webapi/query.cgi') {
      if (api !== 'SYNO.API.Info') return json(res, fail(101))
      return json(res, ok({
        'SYNO.AudioStation.Song': { path: 'entry.cgi', minVersion: 1, maxVersion: 3 },
        'SYNO.AudioStation.Album': { path: 'entry.cgi', minVersion: 1, maxVersion: 1 },
        'SYNO.AudioStation.Artist': { path: 'entry.cgi', minVersion: 1, maxVersion: 1 },
        'SYNO.AudioStation.Genre': { path: 'entry.cgi', minVersion: 1, maxVersion: 1 },
        'SYNO.AudioStation.Playlist': { path: 'entry.cgi', minVersion: 1, maxVersion: 2 },
        'SYNO.AudioStation.Cover': { path: 'entry.cgi', minVersion: 1, maxVersion: 1 },
        'SYNO.AudioStation.Stream': { path: 'entry.cgi', minVersion: 1, maxVersion: 1 },
      }))
    }

    if (u.pathname === '/webapi/auth.cgi') {
      if (api !== 'SYNO.API.Auth') return json(res, fail(101))
      if (method === 'logout') { sessions.delete(sidOf(req, q)); return json(res, ok({})) }
      if (method !== 'login') return json(res, fail(101))
      if (q.get('account') !== 'demo' || q.get('passwd') !== 'demo') return json(res, fail(400))
      const did = q.get('device_id')
      const trusted = did && devices.has(did)
      if (requireOtp && !trusted) {
        const code = q.get('otp_code')
        if (!code) return json(res, fail(406))
        if (code !== otp) return json(res, fail(404))
      }
      const sid = 'sid_' + crypto.randomBytes(8).toString('hex')
      sessions.add(sid)
      const out = { sid, synotoken: 'synotoken_' + sid }
      if (q.get('enable_device_token') === 'yes') {
        const d = 'did_' + crypto.randomBytes(8).toString('hex')
        devices.add(d)
        out.did = d
      }
      return json(res, ok(out))
    }

    if (!authOk(req, q)) return json(res, fail(119))
    if (req.method === 'POST' && writeDelay) await new Promise((r) => setTimeout(r, writeDelay))

    if (api === 'SYNO.AudioStation.Cover') {
      const id = q.get('id') || ''
      coverLog.push(`${method}:${id}@${q.get('size') || ''}`)
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' })
      return res.end(cover(id))
    }

    if (api === 'SYNO.AudioStation.Stream' && method === 'stream') {
      const t = data.tracks.find((x) => x.id === q.get('id'))
      if (!t) return json(res, fail(404), 404)
      if (!wavCache.has(t.id)) wavCache.set(t.id, wav(t))
      const buf = wavCache.get(t.id)
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '')
      if (m) {
        const s = m[1] ? +m[1] : 0, e = m[2] ? Math.min(+m[2], buf.length - 1) : buf.length - 1
        res.writeHead(206, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-range': `bytes ${s}-${e}/${buf.length}`, 'content-length': e - s + 1 })
        return res.end(buf.subarray(s, e + 1))
      }
      res.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': buf.length })
      return res.end(buf)
    }

    if (api === 'SYNO.AudioStation.Song') {
      if (method === 'getinfo') {
        const t = data.tracks.find((x) => x.id === q.get('id'))
        return json(res, t ? ok({ song: songJson(t) }) : fail(404))
      }
      return json(res, page(q, filterSongs(q), 'songs', songJson))
    }
    if (api === 'SYNO.AudioStation.Album') {
      if (method === 'getinfo') {
        const a = data.albums.find((x) => x.id === q.get('id'))
        return json(res, a ? ok({ album: albumJson(a) }) : fail(404))
      }
      let list = data.albums
      if (q.get('artist')) list = list.filter((a) => a.artist_id === q.get('artist') || a.artist === q.get('artist'))
      if (q.get('keyword')) { const k = q.get('keyword').toLowerCase(); list = list.filter((a) => (a.name + a.artist).toLowerCase().includes(k)) }
      const sortBy = q.get('sort_by')
      if (sortBy === 'name') list = [...list].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      if (sortBy === 'time') list = [...list].sort((a, b) => b.id.localeCompare(a.id))
      if (q.get('sort_direction') === 'DESC') list = [...list].reverse()
      return json(res, page(q, list, 'albums', albumJson))
    }
    if (api === 'SYNO.AudioStation.Artist') {
      let list = data.artists
      if (q.get('keyword')) { const k = q.get('keyword').toLowerCase(); list = list.filter((a) => a.name.toLowerCase().includes(k)) }
      return json(res, page(q, list, 'artists', artistJson))
    }
    if (api === 'SYNO.AudioStation.Genre') return json(res, page(q, data.genres, 'genres', genreJson))
    if (api === 'SYNO.AudioStation.Playlist') {
      if (method === 'getinfo') {
        const p = data.playlists.find((x) => x.id === q.get('id'))
        return json(res, p ? ok({ playlist: playlistJson(p) }) : fail(404))
      }
      return json(res, page(q, data.playlists, 'playlists', playlistJson))
    }

    json(res, fail(101))
  })

  return {
    server,
    start(port = DEFAULT_PORT) {
      return new Promise((resolve) => server.listen(port, () => resolve(server.address().port)))
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

const singleton = createMockServer({ requireOtp: process.env.MOCK_REQUIRE_OTP === '1' })
if (require.main === module) {
  singleton.start(DEFAULT_PORT).then(() => {
    console.log(`群晖音乐 mock 服务已启动  http://127.0.0.1:${DEFAULT_PORT}   账号 demo / 密码 demo${process.env.MOCK_REQUIRE_OTP === '1' ? ' / OTP 123456' : ''}`)
  })
}

module.exports = { createMockServer }
```

- [ ] **Step 4: 增加 npm 脚本**

在 `package.json` 的 `scripts` 中增加：

```json
"mock:dsm": "node dev/mock-dsm.js"
```

- [ ] **Step 5: 运行测试确认通过**

Run: `npx vitest run test/mock-dsm.test.js`
Expected: PASS，5 个用例通过。

- [ ] **Step 6: 提交**

```bash
git add dev/mock-dsm.js test/mock-dsm.test.js package.json
git commit -m "test: add DSM Audio Station mock server"
```

---

### Task 3: 群晖客户端（注入 fetch）

**Files:**
- Create: `electron/dsmClient.js`
- Test: `test/dsmClient.test.js`

- [ ] **Step 1: 写失败测试**

创建 `test/dsmClient.test.js`：

```js
import { describe, expect, it, vi } from 'vitest'
import dsmModule from '../electron/dsmClient.js'

const { createDsmClient } = dsmModule

const response = (json) => ({ status: 200, text: async () => JSON.stringify(json) })

describe('createDsmClient', () => {
  it('login 解析 sid/did/synotoken', async () => {
    const fetchImpl = vi.fn(async () => response({ success: true, data: { sid: 's1', did: 'd1', synotoken: 't1' } }))
    const client = createDsmClient({ fetchImpl })
    const r = await client.login('http://nas:5000', { account: 'demo', password: 'demo', otp: '123456' })
    expect(r).toEqual({ ok: true, sid: 's1', did: 'd1', synotoken: 't1' })
    const url = fetchImpl.mock.calls[0][0]
    expect(url).toContain('/webapi/auth.cgi')
    expect(url).toContain('otp_code=123456')
  })

  it('login 失败返回错误码', async () => {
    const client = createDsmClient({ fetchImpl: async () => response({ success: false, error: { code: 406 } }) })
    await expect(client.login('http://nas', { account: 'demo', password: 'demo' })).resolves.toEqual({ ok: false, code: 406 })
  })

  it('queryInfo 返回 API 描述', async () => {
    const client = createDsmClient({ fetchImpl: async () => response({ success: true, data: { 'SYNO.AudioStation.Song': { path: 'entry.cgi' } } }) })
    await expect(client.queryInfo('http://nas')).resolves.toEqual({ 'SYNO.AudioStation.Song': { path: 'entry.cgi' } })
  })

  it('call 附带 sid 与 SynoToken', async () => {
    const seen = []
    const client = createDsmClient({ fetchImpl: async (url, opts) => { seen.push({ url, opts }); return response({ success: true, data: { total: 0, songs: [] } }) } })
    const r = await client.call('http://nas', { api: 'SYNO.AudioStation.Song', method: 'list', version: 3, params: { offset: 0, limit: 5 }, sid: 's1', synotoken: 't1' })
    expect(r.success).toBe(true)
    expect(seen[0].opts.headers).toEqual({ Cookie: 'id=s1', 'X-SYNO-TOKEN': 't1' })
    expect(seen[0].url).toContain('limit=5')
  })

  it('非 JSON 响应不会抛解析异常', async () => {
    const client = createDsmClient({ fetchImpl: async () => ({ status: 500, text: async () => 'oops' }) })
    await expect(client.call('http://nas', { api: 'X', method: 'y' })).resolves.toEqual({ success: false, error: { code: 500 } })
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run test/dsmClient.test.js`
Expected: FAIL，`Cannot find module '../electron/dsmClient.js'`。

- [ ] **Step 3: 实现客户端**

创建 `electron/dsmClient.js`：

```js
// 群晖 Web API 客户端。fetchImpl 由主进程注入 net.fetch，测试注入假 fetch。
const { apiUrl, loginParams, parseLogin, sessionHeaders, withSession } = require('./synology')

function createDsmClient({ fetchImpl }) {
  if (typeof fetchImpl !== 'function') throw new Error('createDsmClient requires fetchImpl')

  async function json(url, opts) {
    const res = await fetchImpl(url, opts)
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch {}
    return { status: res.status, data }
  }

  return {
    async login(base, creds) {
      const url = apiUrl(base, 'SYNO.API.Auth', 'login', loginParams(creds), 6, 'auth.cgi')
      const { data, status } = await json(url)
      if (!data) return { ok: false, code: status }
      return parseLogin(data)
    },

    async logout(base, { sid } = {}) {
      const url = withSession(apiUrl(base, 'SYNO.API.Auth', 'logout', { session: 'AudioStation' }, 6, 'auth.cgi'), sid)
      try { await json(url, { headers: sessionHeaders(sid, '') }) } catch {}
      return { ok: true }
    },

    async queryInfo(base) {
      const url = apiUrl(base, 'SYNO.API.Info', 'query', { query: 'SYNO.AudioStation.*' }, 1, 'query.cgi')
      const { data } = await json(url)
      if (!data || data.success !== true) return {}
      return data.data || {}
    },

    async call(base, { api, method, version = 1, params = {}, sid, synotoken }) {
      const url = withSession(apiUrl(base, api, method, params, version), sid)
      const { data, status } = await json(url, { headers: sessionHeaders(sid, synotoken) })
      if (!data) return { success: false, error: { code: status } }
      return data
    },
  }
}

module.exports = { createDsmClient }
```

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run test/dsmClient.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/dsmClient.js test/dsmClient.test.js
git commit -m "feat: add Synology API client"
```

---

### Task 4: 全面改名（内部标识）

**Files:**
- Modify: 所有被 `git ls-files` 跟踪的 `.js/.jsx/.mjs/.json/.yml/.html/.css/.md`（排除 `docs/` 与 `CHANGELOG.md`）
- Create then delete: `scripts/rename-to-dsm.mjs`
- Modify: `package-lock.json`（由 npm 重新生成）

- [ ] **Step 1: 写一次性改名脚本**

创建 `scripts/rename-to-dsm.mjs`：

```js
import { readFileSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

const files = execSync('git ls-files', { encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter((f) => /\.(js|jsx|mjs|json|yml|html|css|md)$/.test(f))
  .filter((f) => !f.startsWith('docs/') && f !== 'CHANGELOG.md')

const rules = [
  [/FNM_USER_DATA/g, 'DSM_USER_DATA'],
  [/fnm:\/\//g, 'dsm://'],
  [/window\.fn/g, 'window.dsm'],
  [/'fnm'/g, "'dsm'"],
  [/\bfn:/g, 'dsm:'],
  [/FNMusic\//g, 'DSMusic/'],
  [/fn-music-apple/g, 'dsm-music-desktop'],
  [/com\.fnmusic\.apple/g, 'com.dsmusic.desktop'],
  [/FN-Music-Setup/g, 'DSM-Music-Setup'],
  [/FN-Music-Portable/g, 'DSM-Music-Portable'],
]

let changed = 0
for (const file of files) {
  const before = readFileSync(file, 'utf8')
  let after = before
  for (const [re, to] of rules) after = after.replace(re, to)
  if (after !== before) {
    writeFileSync(file, after)
    changed++
    console.log('changed', file)
  }
}
console.log(`done: ${changed} files`)
```

- [ ] **Step 2: 运行改名脚本**

Run: `node scripts/rename-to-dsm.mjs`
Expected: 打印 `done: N files`，N > 0。

- [ ] **Step 3: 检查旧标识已消失**

Run:

```bash
git grep -n "window\.fn\|FNM_USER_DATA\|fnm://\|'fnm'\|fn:" -- ':!docs/superpowers' ':!CHANGELOG.md' || true
```

Expected: 无输出。

Run:

```bash
git grep -n "fnm" -- ':!docs/superpowers' ':!CHANGELOG.md' || true
```

Expected: 无输出。

- [ ] **Step 4: 更新 package.json 品牌字段并同步 lockfile**

在 `package.json` 中更新：

```json
"description": "群晖音乐 Windows 桌面客户端 · Apple Music 风格",
"productName": "群晖音乐",
"build": {
  "productName": "群晖音乐",
  "nsis": {
    "shortcutName": "群晖音乐",
    "uninstallDisplayName": "群晖音乐"
  }
}
```

（只改这些字段，保留其余 build 配置。）

Run:

```bash
npm install --package-lock-only
npm run lint
npm test
```

Expected: lint 通过；Vitest 全部通过（旧测试里的 `fnm://` 期望已被脚本改写成 `dsm://`）。

- [ ] **Step 5: 删除一次性脚本并提交**

```bash
rm scripts/rename-to-dsm.mjs
git add -A
git commit -m "refactor: rename fnOS identifiers to DSM"
```

---

### Task 5: 主进程切换到群晖认证与代理

**Files:**
- Modify: `electron/main.js`
- Modify: `electron/preload.js`
- Modify: `electron/util.js`

> 本 Task 完成后，主进程只认群晖；渲染层 `src/api.js` 仍是旧飞牛实现，应用暂时不可用。Task 6 立即接上。

- [ ] **Step 1: 替换顶部 import、数据目录与协议**

把 `electron/main.js` 顶部到 `protocol.registerSchemesAsPrivileged` 的部分替换为：

```js
const { app, BrowserWindow, ipcMain, protocol, net, session, safeStorage, nativeTheme, shell, nativeImage, dialog } = require('electron')
const path = require('path')
const fs = require('fs')
const { friendlyError, abortAfter, streamWithIdle } = require('./util')
const { normalizeBase, hostOf, coverUrl, authErrorText, isSessionError, sessionHeaders, withSession } = require('./synology')
const { createDsmClient } = require('./dsmClient')
const { createTray, BALL_MODES } = require('./tray')
const { createBall } = require('./ball')
const { createCoverCache, coverKey } = require('./coverCache')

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
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, bypassCSP: true },
  },
])
```

- [ ] **Step 2: 替换会话状态与认证函数**

把从 `// ---------- 会话状态 ----------` 到 `function writePrefs` 之前的内容替换为：

```js
// ---------- 会话状态 ----------
// 群晖登录后拿到 sid + synotoken；did 是“记住此设备”的设备令牌。
const state = { base: '', account: '', password: '', sid: '', synotoken: '', did: '' }
let dsm = null // app.whenReady 后创建（依赖 net.fetch）

const storeFile = () => path.join(app.getPath('userData'), 'session.bin')
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json')

const trustedHosts = new Set()
const trustHost = (url) => { const h = hostOf(url); if (h) trustedHosts.add(h) }
const verifyCert = (req, cb) => cb(trustedHosts.has(String(req.hostname).toLowerCase().replace(/^\[(.*)\]$/, '$1')) ? 0 : -3)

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
    trustHost(state.base)
    return !!(state.base && state.sid)
  } catch { return false }
}

async function clearSession() {
  state.base = ''; state.account = ''; state.password = ''; state.sid = ''; state.synotoken = ''; state.did = ''
  try { fs.unlinkSync(storeFile()) } catch {}
}

function readPrefs() {
  try { return JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) } catch { return {} }
}
```

删除旧的 `apiFetch`、`passwordLogin`、`getOAuthUrl`、`runOAuthWindow`、`exchangeCode`、`nasLogin`、旧 `relogin`。在原来的 `relogin` 位置写入：

```js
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
      })
      if (!r.ok) throw new Error(authErrorText(r.code))
      state.sid = r.sid
      state.synotoken = r.synotoken
      if (r.did) state.did = r.did
      saveSession()
      return true
    })().finally(() => { reloginInFlight = null })
  }
  return reloginInFlight
}
```

- [ ] **Step 3: 替换封面读取与代理**

把 `coverImage` 中的 URL/key 部分改成：

```js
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
```

把 `signedGet`、`serveCover`、`registerProxy` 整段替换为：

```js
const signedGet = async (url) => {
  const headers = sessionHeaders(state.sid, state.synotoken)
  const { signal, clear } = abortAfter(TIMEOUT.cover)
  try {
    const res = await net.fetch(withSession(url, state.sid), { headers, bypassCustomProtocolHandlers: true, signal })
    const body = Buffer.from(await res.arrayBuffer())
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
  } finally { clear() }
}

const proxyError = (e) => new Response(JSON.stringify({ success: false, error: { msg: '无法连接服务器：' + e.message } }), {
  status: 502,
  headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
})

async function serveCover(u, target) {
  try {
    const q = u.searchParams
    const method = q.get('method') || ''
    const kind = method === 'getalbumcover' ? 'album' : method === 'getartistcover' ? 'artist' : 'song'
    const key = coverKey(state.base, `${kind}:${q.get('id') || ''}`, q.get('size') || '')
    const r = await covers.get(key, target)
    const headers = { 'content-type': r.type || 'application/octet-stream', 'access-control-allow-origin': '*', 'x-dsm-cache': r.source }
    if (r.status === 200) headers['cache-control'] = 'public, max-age=604800'
    return new Response(r.body, { status: r.status, headers })
  } catch (e) { return proxyError(e) }
}

function registerProxy() {
  protocol.handle('dsm', async (request) => {
    if (!state.base) return new Response('not configured', { status: 503 })
    const u = new URL(request.url)
    const target = withSession(state.base + u.pathname + u.search, state.sid)
    const api = u.searchParams.get('api') || ''
    const method = u.searchParams.get('method') || ''

    if (covers && request.method === 'GET' && api === 'SYNO.AudioStation.Cover') return serveCover(u, target)

    const headers = new Headers()
    for (const h of ['range', 'content-type', 'accept', 'if-none-match', 'if-modified-since']) {
      const v = request.headers.get(h)
      if (v) headers.set(h, v)
    }
    for (const [k, v] of Object.entries(sessionHeaders(state.sid, state.synotoken))) headers.set(k, v)
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    const body = hasBody ? await request.arrayBuffer() : undefined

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
        const stream = streamWithIdle(upstream.body, { idleMs: TIMEOUT.streamIdle, abort: (reason) => controller.abort(reason) })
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
      const buf = Buffer.from(await upstream.arrayBuffer())
      return new Response(buf, { status: upstream.status, statusText: upstream.statusText, headers: out })
    } catch (e) {
      return proxyError(e)
    } finally {
      clear()
    }
  })
}
```

- [ ] **Step 4: 替换认证 IPC**

把 `registerIpc` 中 `auth:restore`、`auth:server-info`、`auth:login`、`auth:relogin`、`auth:logout` 五个 handler 替换为：

```js
ipcMain.handle('auth:restore', async () => {
  if (!loadSession()) return { ok: false }
  const ok = { ok: true, account: state.account, server: state.base }
  const probe = await dsm.call(state.base, {
    api: 'SYNO.AudioStation.Song',
    method: 'list',
    version: 3,
    params: { offset: 0, limit: 1, library: 'shared' },
    sid: state.sid,
    synotoken: state.synotoken,
  })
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
    const base = normalizeBase(server)
    if (!base) throw new Error('请输入服务器地址')
    trustHost(base)
    const info = await dsm.queryInfo(base)
    if (!info['SYNO.AudioStation.Song']) throw new Error('该 NAS 未安装 Audio Station')
    return { ok: true, server: base, audioStation: true }
  } catch (e) {
    return { ok: false, error: friendlyError(e) }
  }
})

ipcMain.handle('auth:login', async (_e, { server, account, password, otp, rememberDevice }) => {
  try {
    const base = normalizeBase(server)
    if (!base) throw new Error('请输入服务器地址')
    trustHost(base)
    const r = await dsm.login(base, { account, password, otp, rememberDevice })
    if (!r.ok) return { ok: false, needOtp: [403, 406].includes(r.code), error: authErrorText(r.code), code: r.code }
    Object.assign(state, { base, account, password, sid: r.sid, synotoken: r.synotoken, did: r.did || '' })
    saveSession()
    return { ok: true, account: state.account, server: state.base }
  } catch (e) {
    return { ok: false, error: friendlyError(e) }
  }
})

ipcMain.handle('auth:relogin', async () => {
  try { await relogin(); return { ok: true } } catch (e) { return { ok: false, error: e.message } }
})

ipcMain.handle('auth:logout', async () => {
  try { await dsm.logout(state.base, { sid: state.sid }) } catch {}
  await clearSession()
  return true
})
```

- [ ] **Step 5: 删除歌词 IPC 与歌词窗口接线**

从 `registerIpc` 中删除所有 `lyrics:*` handler、`openLyricsSettings`、`lyricsOn`、`setLyricsOn`、`syncLyrics`、`setLyricsStyle`、`setupLyrics`、`lyricsWin` 变量与调用。

改 `prefs:set`：

```js
ipcMain.handle('prefs:set', (_e, p) => { writePrefs({ ...readPrefs(), ...p }); syncBall(); tray?.refresh(); return true })
```

改 `tray:info`：

```js
ipcMain.handle('tray:info', () => ({ available: !!tray, closeToTray: closeToTray(), ballMode: ballMode() }))
```

改 `player:state`：

```js
ipcMain.on('player:state', (_e, s) => { tray?.setPlayer(s); ball?.setState(s) })
```

`setupTray` 调用改为：

```js
tray = createTray({
  show: showMainWindow,
  command: playerCommand,
  getCloseToTray: closeToTray,
  setCloseToTray: (on) => writePrefs({ ...readPrefs(), closeToTray: on }),
  getBallMode: ballMode,
  setBallMode,
  coverImage,
  quit: quitApp,
})
```

`setupBall` 保持，但不再传任何歌词参数（旧实现本来就没有）。

- [ ] **Step 6: 替换启动流程**

把 `app.whenReady()` 内替换为：

```js
app.whenReady().then(() => {
  dsm = createDsmClient({ fetchImpl: (url, opts) => net.fetch(url, opts) })
  session.defaultSession.setCertificateVerifyProc(verifyCert)
  session.defaultSession.setUserAgent(app.userAgentFallback)
  covers = createCoverCache({ dir: path.join(app.getPath('userData'), 'covers'), fetchUpstream: signedGet })
  covers.init()
  registerProxy()
  registerIpc()
  mainWindow = createWindow()
  setupTray()
  setupBall()
  app.on('activate', showMainWindow)
})
```

删除 `session.fromPartition(OAUTH_PARTITION)` 相关代码与 `OAUTH_PARTITION` 常量。

把 `createWindow` 中的 `title: '飞牛音乐'` 改为 `title: '群晖音乐'`。

在 `electron/util.js` 中把 `trayTooltip` 的默认返回值 `'飞牛音乐'` 改为 `'群晖音乐'`。

- [ ] **Step 7: 替换 preload**

用以下内容替换 `electron/preload.js`：

```js
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dsm', {
  platform: process.platform,
  restore: () => ipcRenderer.invoke('auth:restore'),
  serverInfo: (server) => ipcRenderer.invoke('auth:server-info', { server }),
  login: (payload) => ipcRenderer.invoke('auth:login', payload),
  relogin: () => ipcRenderer.invoke('auth:relogin'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  chooseWallpaper: () => ipcRenderer.invoke('wallpaper:choose'),
  getWallpaper: () => ipcRenderer.invoke('wallpaper:get'),
  clearWallpaper: () => ipcRenderer.invoke('wallpaper:clear'),
  coverCacheStats: () => ipcRenderer.invoke('covers:stats'),
  clearCoverCache: () => ipcRenderer.invoke('covers:clear'),
  getPrefs: () => ipcRenderer.invoke('prefs:get'),
  setPrefs: (p) => ipcRenderer.invoke('prefs:set', p),
  setTheme: (mode) => ipcRenderer.send('theme:set', mode),
  setOverlay: (o) => ipcRenderer.send('overlay:set', o),
  trayInfo: () => ipcRenderer.invoke('tray:info'),
  setPlayerState: (s) => ipcRenderer.send('player:state', s),
  onPlayerCommand: (cb) => { const h = (_e, cmd, arg) => cb(cmd, arg); ipcRenderer.on('player:command', h); return () => ipcRenderer.removeListener('player:command', h) },
  onNav: (cb) => { const h = (_e, d) => cb(d); ipcRenderer.on('nav', h); return () => ipcRenderer.removeListener('nav', h) },
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  close: () => ipcRenderer.send('win:close'),
})
```

- [ ] **Step 8: 语法检查与提交**

Run:

```bash
npm run lint
npm run build
```

Expected: lint 与 build 通过（应用此时还无法登录，原因是 `src/api.js` 仍是旧实现）。

```bash
git add electron/main.js electron/preload.js
git commit -m "feat: switch main process to Synology Audio Station"
```

---

### Task 6: 渲染层 API 重写

**Files:**
- Modify: `src/api.js`
- Modify: `test/api.test.js`

- [ ] **Step 1: 写新的映射测试**

用以下内容替换 `test/api.test.js`：

```js
import { describe, expect, it } from 'vitest'
import { api, coverUrl, mapSong, mapAlbum, mapArtist, mapPlaylist, streamUrl } from '../src/api.js'

const songRaw = {
  id: 'music_1',
  title: '夜曲',
  path: '/music/周杰伦/十一月的萧邦/01 夜曲.flac',
  additional: {
    song_tag: { album: '十一月的萧邦', album_id: 'album_1', artist: '周杰伦', artist_id: 'artist_1', year: 2005, track: 1, disc: 1, duration: 226 },
    song_audio: { codec: 'flac', bitrate: 920, frequency: 96000 },
    song_rating: { rating: 0 },
  },
}

describe('mapSong', () => {
  const s = mapSong(songRaw)
  it('基础字段', () => {
    expect(s).toMatchObject({ id: 'music_1', title: '夜曲', artist: '周杰伦', artistId: 'artist_1', album: '十一月的萧邦', albumId: 'album_1', duration: 226, trackNo: 1, discNo: 1, year: 2005 })
  })
  it('音频标签', () => {
    expect(s).toMatchObject({ codec: 'FLAC', bitrate: 920, sampleRate: 96000 })
  })
  it('封面回退到专辑', () => expect(s.coverId).toBe('album:album_1'))
  it('时长/码率单位兜底', () => {
    const x = mapSong({ ...songRaw, additional: { song_tag: { duration: 226000 }, song_audio: { bitrate: 920000, codec: 'mp3' } } })
    expect(x).toMatchObject({ duration: 226, bitrate: 920, codec: 'MP3' })
  })
})

describe('其他映射', () => {
  it('album / artist / playlist', () => {
    expect(mapAlbum({ id: 'album_1', name: '专辑', artist: '周杰伦', artist_id: 'artist_1', year: 2005, song_count: 10 })).toMatchObject({ id: 'album_1', name: '专辑', artist: '周杰伦', artistId: 'artist_1', year: 2005, trackCount: 10, coverId: 'album:album_1' })
    expect(mapArtist({ id: 'artist_1', name: '周杰伦', album_count: 3, song_count: 30 })).toMatchObject({ id: 'artist_1', name: '周杰伦', albumCount: 3, trackCount: 30, coverId: 'artist:artist_1' })
    expect(mapPlaylist({ id: 'playlist_1', name: '通勤', song_count: 12 })).toMatchObject({ id: 'playlist_1', name: '通勤', trackCount: 12 })
  })
})

describe('资源地址', () => {
  it('coverUrl 按类型与尺寸', () => {
    const small = new URL(coverUrl('album:album_1', 160))
    expect(small.pathname).toBe('/webapi/entry.cgi')
    expect(small.searchParams.get('method')).toBe('getalbumcover')
    expect(small.searchParams.get('size')).toBe('small')
    expect(new URL(coverUrl('artist:artist_1', 600)).searchParams.get('size')).toBe('medium')
    expect(new URL(coverUrl('song:music_1', 1024)).searchParams.get('method')).toBe('getsongcover')
    expect(coverUrl('', 160)).toBe('')
  })
  it('streamUrl 编码 id', () => {
    const u = new URL(streamUrl('a b'))
    expect(u.searchParams.get('api')).toBe('SYNO.AudioStation.Stream')
    expect(u.searchParams.get('method')).toBe('stream')
    expect(u.searchParams.get('id')).toBe('a b')
  })
})

describe('分页', () => {
  it('songs 按 offset/limit 翻页并在 total 处停止', async () => {
    const calls = []
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      calls.push(u)
      const offset = +u.searchParams.get('offset')
      const total = 1200
      const limit = +u.searchParams.get('limit')
      const songs = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({ id: 'm' + (offset + i), title: 't' }))
      return { status: 200, json: async () => ({ success: true, data: { offset, total, songs } }) }
    }
    const out = await api.songs()
    expect(out).toHaveLength(1200)
    expect(calls.map((u) => u.searchParams.get('offset'))).toEqual(['0', '500', '1000'])
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run test/api.test.js`
Expected: FAIL，旧 `src/api.js` 没有群晖映射。

- [ ] **Step 3: 重写 `src/api.js`**

用以下内容替换整个文件：

```js
// 群晖 Audio Station API 封装。所有 JSON 请求发往 dsm://srv，主进程负责 sid/SynoToken。
const BASE = 'dsm://srv'
const SESSION_CODES = new Set([105, 106, 107, 119])
const LIMIT = 500
const REQUEST_TIMEOUT = 20000

export class ApiError extends Error {
  constructor(msg, code) { super(msg); this.code = code }
}

const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d)
const str = (v, d = '') => (v === undefined || v === null ? d : String(v))
const tagOf = (j) => (j && j.additional && j.additional.song_tag) || (j && j.song_tag) || {}
const audioOf = (j) => (j && j.additional && j.additional.song_audio) || (j && j.song_audio) || {}

// 不同群晖版本的 duration 可能是秒或毫秒，bitrate 可能是 bps 或 kbps
const seconds = (v) => { const n = +v; return Number.isFinite(n) && n > 0 ? (n > 10000 ? n / 1000 : n) : 0 }
const kbps = (v) => { const n = +v; return Number.isFinite(n) && n > 0 ? (n > 10000 ? Math.round(n / 1000) : Math.round(n)) : 0 }
const coverOf = (kind, id) => (id ? `${kind}:${id}` : '')

export function mapSong(j) {
  const tag = tagOf(j), audio = audioOf(j)
  const ext = str(j.path).includes('.') ? str(j.path).split('.').pop().toUpperCase() : ''
  const albumId = str(tag.album_id || j.album_id)
  return {
    id: str(j.id),
    title: str(j.title, '未知歌曲'),
    artist: str(tag.artist || tag.album_artist || j.artist, '未知歌手'),
    artistId: str(tag.artist_id || j.artist_id),
    album: str(tag.album || j.album),
    albumId,
    coverId: albumId ? coverOf('album', albumId) : coverOf('song', str(j.id)),
    duration: seconds(tag.duration ?? j.duration ?? audio.duration),
    codec: (str(audio.codec) || ext).toUpperCase(),
    bitrate: kbps(audio.bitrate),
    sampleRate: num(audio.frequency ?? audio.sample_rate),
    year: num(tag.year),
    trackNo: num(tag.track ?? tag.track_number),
    discNo: num(tag.disc ?? tag.disc_number),
  }
}

export const mapAlbum = (j) => ({
  id: str(j.id),
  name: str(j.name, '未知专辑'),
  artist: str(j.artist, '未知歌手'),
  artistId: str(j.artist_id),
  coverId: coverOf('album', str(j.id)),
  year: num(j.year),
  trackCount: num(j.song_count ?? j.track_count),
})

export const mapArtist = (j) => ({
  id: str(j.id),
  name: str(j.name, '未知歌手'),
  coverId: coverOf('artist', str(j.id)),
  albumCount: num(j.album_count),
  trackCount: num(j.song_count ?? j.track_count),
})

export const mapPlaylist = (j) => ({
  id: str(j.id),
  name: str(j.name, '未命名歌单'),
  trackCount: num(j.song_count ?? j.track_count),
  coverId: '',
})

export const mapGenre = (j) => ({ id: str(j.id || j.name), name: str(j.name), trackCount: num(j.song_count ?? j.track_count) })

// ---------- 请求 ----------
async function raw(api, method, { version = 1, query, timeout = REQUEST_TIMEOUT } = {}) {
  const url = new URL(BASE + '/webapi/entry.cgi')
  url.searchParams.set('api', api)
  url.searchParams.set('version', String(version))
  url.searchParams.set('method', method)
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  let json
  try {
    const res = await fetch(url, { signal: controller.signal })
    try { json = await res.json() } catch { throw new ApiError(`服务器响应异常（HTTP ${res.status}）`, res.status) }
  } catch (e) {
    if (e.name === 'AbortError') throw new ApiError('请求超时，请检查网络', -1)
    throw e
  } finally {
    clearTimeout(timer)
  }
  if (!json || json.success === false) {
    const code = json && json.error && json.error.code
    throw new ApiError(errorText(code), code)
  }
  return json.data || {}
}

let reloginPromise = null
async function call(api, method, opts) {
  try {
    return await raw(api, method, opts)
  } catch (e) {
    if (!SESSION_CODES.has(Number(e.code))) throw e
    reloginPromise ||= window.dsm.relogin().finally(() => { reloginPromise = null })
    const r = await reloginPromise
    if (!r.ok) {
      window.dispatchEvent(new CustomEvent('dsm:auth-lost'))
      throw new ApiError('登录已失效，请重新登录', e.code)
    }
    return raw(api, method, opts)
  }
}

function errorText(code) {
  return { 400: '账号或密码错误', 401: '账号已被停用', 402: '没有访问权限', 403: '需要两步验证码', 404: '两步验证码错误', 406: '需要两步验证码', 105: '会话已过期', 106: '会话已过期', 107: '会话已在别处登录', 119: '会话已失效' }[code] || `请求失败（${code || '未知错误'}）`
}

const ADDITIONAL = 'song_tag,song_audio,song_rating'
const sortParams = (sort) => {
  const [field, dir] = String(sort || '').split(',')
  if (!field) return {}
  return { sort_by: field === 'newTrackAddedAt' ? 'time' : field, sort_direction: (dir || 'asc').toUpperCase() }
}

async function fetchAll(api, method, query, mapper, key, onPage, version = 1) {
  const out = []
  let offset = 0
  for (;;) {
    const data = await call(api, method, { version, query: { ...query, offset, limit: LIMIT } })
    const list = (data[key] || []).map(mapper)
    out.push(...list)
    onPage?.([...out], num(data.total))
    if (!list.length || out.length >= num(data.total) || offset > 40000) break
    offset += LIMIT
  }
  return out
}

const listOf = (data, key, mapper) => (data[key] || []).map(mapper)

// ---------- 公开接口 ----------
export const api = {
  albums: (sort = 'name,asc', onPage) => fetchAll('SYNO.AudioStation.Album', 'list', { ...sortParams(sort), library: 'shared' }, mapAlbum, 'albums', onPage, 1),
  albumsPage: async (size, sort = 'name,asc') => listOf(await call('SYNO.AudioStation.Album', 'list', { version: 1, query: { ...sortParams(sort), library: 'shared', offset: 0, limit: size } }), 'albums', mapAlbum),
  album: async (id) => {
    const d = await call('SYNO.AudioStation.Album', 'getinfo', { version: 1, query: { id } })
    return mapAlbum(d.album || d)
  },
  albumSongs: async (id) => {
    const d = await call('SYNO.AudioStation.Song', 'list', { version: 3, query: { album: id, library: 'shared', additional: ADDITIONAL, offset: 0, limit: 500 } })
    return listOf(d, 'songs', mapSong).sort((a, b) => (a.discNo - b.discNo) || (a.trackNo - b.trackNo))
  },
  artistAlbums: async (id) => listOf(await call('SYNO.AudioStation.Album', 'list', { version: 1, query: { artist: id, library: 'shared', offset: 0, limit: 500 } }), 'albums', mapAlbum),

  songs: (onPage) => fetchAll('SYNO.AudioStation.Song', 'list', { library: 'shared', additional: ADDITIONAL }, mapSong, 'songs', onPage, 3),
  artistSongs: async (id, size = 300) => listOf(await call('SYNO.AudioStation.Song', 'list', { version: 3, query: { artist: id, library: 'shared', additional: ADDITIONAL, offset: 0, limit: size } }), 'songs', mapSong),
  genreSongs: async (id, name) => {
    const d = await call('SYNO.AudioStation.Song', 'list', { version: 3, query: { genre: id, library: 'shared', additional: ADDITIONAL, offset: 0, limit: 500 } })
    const list = listOf(d, 'songs', mapSong)
    if (list.length || !name || name === id) return list
    const fallback = await call('SYNO.AudioStation.Song', 'list', { version: 3, query: { genre: name, library: 'shared', additional: ADDITIONAL, offset: 0, limit: 500 } })
    return listOf(fallback, 'songs', mapSong)
  },

  artists: async () => fetchAll('SYNO.AudioStation.Artist', 'list', {}, mapArtist, 'artists', undefined, 1),
  genres: async () => listOf(await call('SYNO.AudioStation.Genre', 'list', { version: 1, query: { offset: 0, limit: 500 } }), 'genres', mapGenre),

  playlists: async () => listOf(await call('SYNO.AudioStation.Playlist', 'list', { version: 2, query: { offset: 0, limit: 200 } }), 'playlists', mapPlaylist),
  playlistSongs: async (id, size = 500) => listOf(await call('SYNO.AudioStation.Song', 'list', { version: 3, query: { playlist: id, library: 'shared', additional: ADDITIONAL, offset: 0, limit: size } }), 'songs', mapSong),
  playlistCover: async (id) => (await api.playlistSongs(id, 6)).find((x) => x.coverId)?.coverId || '',

  search: async (q) => {
    const [songs, albums, artists] = await Promise.all([
      call('SYNO.AudioStation.Song', 'list', { version: 3, query: { keyword: q, library: 'shared', additional: ADDITIONAL, offset: 0, limit: 30 } }),
      call('SYNO.AudioStation.Album', 'list', { version: 1, query: { keyword: q, library: 'shared', offset: 0, limit: 20 } }),
      call('SYNO.AudioStation.Artist', 'list', { version: 1, query: { keyword: q, offset: 0, limit: 20 } }),
    ])
    return { songs: listOf(songs, 'songs', mapSong), albums: listOf(albums, 'albums', mapAlbum), artists: listOf(artists, 'artists', mapArtist) }
  },
}

// ---------- 资源地址 ----------
const SIZE = (px) => (px <= 160 ? 'small' : px <= 600 ? 'medium' : px <= 1024 ? 'large' : 'original')

export const coverUrl = (coverId, size) => {
  if (!coverId) return ''
  const i = String(coverId).indexOf(':')
  if (i < 0) return ''
  const kind = coverId.slice(0, i)
  const id = coverId.slice(i + 1)
  const method = { album: 'getalbumcover', artist: 'getartistcover', song: 'getsongcover' }[kind]
  if (!method || !id) return ''
  const u = new URL(BASE + '/webapi/entry.cgi')
  u.searchParams.set('api', 'SYNO.AudioStation.Cover')
  u.searchParams.set('version', '1')
  u.searchParams.set('method', method)
  u.searchParams.set('id', id)
  u.searchParams.set('size', SIZE(size || 160))
  return u.toString()
}

export const streamUrl = (songId) => {
  const u = new URL(BASE + '/webapi/entry.cgi')
  u.searchParams.set('api', 'SYNO.AudioStation.Stream')
  u.searchParams.set('version', '1')
  u.searchParams.set('method', 'stream')
  u.searchParams.set('id', str(songId))
  return u.toString()
}

// ---------- 缓存 ----------
const cache = new Map()
export function invalidate(prefix = '') {
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k)
}
export const clearCache = () => cache.clear()
```

> `cache` 仅保留给现有调用点；v1 没有写操作，`invalidate` 基本不会被触发。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run test/api.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/api.js test/api.test.js
git commit -m "feat: map Synology Audio Station data to app models"
```

---

### Task 7: 清理 store（认证、歌词、收藏、上报）

**Files:**
- Modify: `src/store.js`

- [ ] **Step 1: 替换 import 与删除收藏写队列**

把文件顶部改为：

```js
import { create } from 'zustand'
import { api, streamUrl, invalidate } from './api'
import { acquireCover, prefetchCover } from './covers'
import { shuffled } from './lib'
import { applyMotion } from './motion'
import { DEFAULT_WALLPAPER, applyPalette, isPalette } from './appearance'

const LS = {
  get(k, d) { try { const v = localStorage.getItem('dsm:' + k); return v === null ? d : JSON.parse(v) } catch { return d } },
  set(k, v) { try { localStorage.setItem('dsm:' + k, JSON.stringify(v)) } catch {} },
}

// ---------- 单例 audio ----------
const audio = new Audio()
audio.preload = 'auto'
let pendingSeek = 0
```

删除 `favoriteWrites`、`trackFavorite`、`favoritesSettled`、`reportedPlayId` 及所有引用。

- [ ] **Step 2: 清理 UI store 的歌词/收藏字段与动作**

从 `useUI` 的初始状态中删除：

```js
floatingLyrics: false,
lyricsStyle: {},
lyricsStyleSeq: 0,
lyricsBackgroundUrl: '',
translation: LS.get('translation', true),
```

从 `useUI` 的动作中删除：

```js
toggleTranslation,
openLyricsSettings,
closeLyricsSettings,
loadLyricsPrefs,
loadLyricsBackground,
chooseLyricsBackground,
removeLyricsBackground,
setFloatingLyrics,
setLyricsStyle,
resetLyricsStyle,
favoriteSongs,
addToPlaylist,
createPlaylist,
```

保留 `loadPlaylists`：

```js
async loadPlaylists() {
  try { set({ playlists: await api.playlists() }) } catch {}
},
```

删除 `useUI` 中 `window.dsm.getLyricsBackground` / `window.dsm.lyricsGet` / `window.dsm.lyricsSetOn` / `window.dsm.lyricsSetStyle` / `window.dsm.lyricsResetStyle` 的所有调用。

- [ ] **Step 3: 更新认证 store**

把 `useAuth` 替换为：

```js
export const useAuth = create((set) => ({
  status: 'loading', // loading | out | in
  account: '',
  server: '',
  async restore() {
    const r = await window.dsm.restore()
    if (r.ok) {
      set({ status: 'in', account: r.account, server: r.server })
      useUI.getState().loadPlaylists()
    } else set({ status: 'out' })
  },
  async login(form) {
    const r = await window.dsm.login(form)
    if (r.ok) {
      set({ status: 'in', account: r.account, server: r.server })
      useUI.getState().loadPlaylists()
    }
    return r
  },
  async logout() {
    usePlayer.getState().stop()
    await window.dsm.logout()
    invalidate('')
    set({ status: 'out', account: '' })
  },
}))
```

- [ ] **Step 4: 删除播放器里的收藏与上报**

从 `usePlayer` 删除 `toggleFavorite` 整个函数，以及 `_load` 中的：

```js
reportedPlayId = ''
```

把 `audio.addEventListener('playing', ...)` 改为：

```js
audio.addEventListener('playing', () => {
  usePlayer.setState({ loading: false, playing: true })
})
```

删除 `window.dsm.onPlayerCommand` 中的 `favorite` 分支：

```js
window.dsm?.onPlayerCommand?.((cmd, arg) => {
  const p = usePlayer.getState()
  if (cmd === 'toggle') p.toggle()
  else if (cmd === 'next') p.next()
  else if (cmd === 'prev') p.prev()
  else if (cmd === 'volume' && Number.isFinite(arg)) p.setVolume((p.muted ? 0 : p.volume) + arg)
})
```

删除 `window.dsm?.onLyricsOnChanged?.(...)` 整行。

- [ ] **Step 5: 简化广播**

把从 `// ---------- 托盘与悬浮球` 到 `useUI.subscribe` 的整段替换为：

```js
// ---------- 托盘与悬浮球：同步播放状态，并接收它们发来的播放控制 ----------
let lastKey = ''
let lastSync = { at: 0, time: 0, playing: false }
function broadcast() {
  const s = usePlayer.getState()
  const song = s.queue[s.index]
  const state = {
    title: song?.title || '',
    artist: song?.artist || '',
    album: song?.album || '',
    coverId: song?.coverId || '',
    playing: s.playing,
    loading: s.loading,
    duration: s.duration || song?.duration || 0,
    volume: s.muted ? 0 : s.volume,
    motion: useUI.getState().motion,
    palette: useUI.getState().palette,
  }
  const key = JSON.stringify(state)
  const now = Date.now()
  const expected = lastSync.time + (lastSync.playing ? (now - lastSync.at) / 1000 : 0)
  const jumped = Math.abs(s.currentTime - expected) > 1.2
  if (key === lastKey && !jumped && now - lastSync.at < 1000) return
  lastKey = key
  lastSync = { at: now, time: s.currentTime, playing: s.playing }
  window.dsm?.setPlayerState?.({ ...state, currentTime: s.currentTime, at: now })
}
usePlayer.subscribe(broadcast)
useUI.subscribe((s, prev) => { if (s.motion !== prev.motion || s.palette !== prev.palette) broadcast() })
```

- [ ] **Step 6: 跑检查并提交**

Run:

```bash
npm run lint
npx vitest run test/lib.test.js test/api.test.js
```

Expected: lint 通过；测试通过。`store.js` 没有独立单测，构建由 Task 9 的页面改造一起验证。

```bash
git add src/store.js
git commit -m "refactor: remove lyrics and favorites from renderer state"
```

---

### Task 8: 登录页改为群晖

**Files:**
- Modify: `src/pages/Login.jsx`
- Modify: `src/styles.css`

- [ ] **Step 1: 替换 `src/pages/Login.jsx`**

```jsx
import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../store'
import { Spinner } from '../components/common'
import * as Icon from '../icons'

export default function Login() {
  const login = useAuth((s) => s.login)
  const [server, setServer] = useState('')
  const [form, setForm] = useState({ account: '', password: '', otp: '' })
  const [remember, setRemember] = useState(true)
  const [needOtp, setNeedOtp] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState(null) // { ok } | { error }
  const probeSeq = useRef(0)
  const cardRef = useRef(null)

  useEffect(() => {
    window.dsm.getPrefs().then((p) => {
      if (p.lastServer) setServer(p.lastServer)
      if (p.lastAccount) setForm((f) => ({ ...f, account: p.lastAccount }))
      if (typeof p.rememberDevice === 'boolean') setRemember(p.rememberDevice)
    })
  }, [])

  // 地址稳定 500ms 后探测；只采用最后一次探测结果
  useEffect(() => {
    setInfo(null)
    if (!server.trim()) return
    const id = ++probeSeq.current
    const t = setTimeout(async () => {
      const r = await window.dsm.serverInfo(server)
      if (id === probeSeq.current) setInfo(r.ok ? r : { error: r.error })
    }, 500)
    return () => clearTimeout(t)
  }, [server])

  const submit = async (e) => {
    e?.preventDefault()
    if (!server.trim() || !form.account.trim() || !form.password) return
    setBusy(true)
    setError('')
    const r = await login({ server, account: form.account, password: form.password, otp: form.otp, rememberDevice: remember })
    if (r.ok) {
      window.dsm.setPrefs({ lastServer: server, lastAccount: form.account, rememberDevice: remember })
    } else {
      if (r.needOtp) setNeedOtp(true)
      setError(r.error || '登录失败')
      cardRef.current?.animate(
        [{ transform: 'translateX(0)' }, { transform: 'translateX(-9px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(-5px)' }, { transform: 'translateX(3px)' }, { transform: 'translateX(0)' }],
        { duration: 480, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
    }
    setBusy(false)
  }
  const set = (k) => (e) => { const v = e.target.value; setForm((f) => ({ ...f, [k]: v })) }
  const canSubmit = server.trim() && form.account.trim() && form.password && !busy

  return (
    <div className="login">
      <div className="login-drag" />
      <div className="login-blobs"><i /><i /><i /></div>
      <form ref={cardRef} className="login-card" onSubmit={submit}>
        <div className="login-logo"><Icon.Note size={34} /></div>
        <h1>群晖音乐</h1>
        <p className="login-sub">登录群晖 Audio Station 以收听你的资料库</p>

        <label className="field">
          <span>服务器地址</span>
          <input className="input" placeholder="192.168.1.10:5000 或 https://nas.example.com" value={server} onChange={(e) => setServer(e.target.value)} autoFocus />
        </label>
        <div className={`server-status ${info?.error ? 'bad' : info ? 'good' : ''}`}>
          {info && !info.error && <><Icon.Check size={13} /> 已连接到群晖 Audio Station</>}
          {info?.error && info.error}
        </div>

        <label className="field">
          <span>账号</span>
          <input className="input" placeholder="群晖账号" value={form.account} onChange={set('account')} autoComplete="username" />
        </label>
        <label className="field">
          <span>密码</span>
          <input className="input" type="password" placeholder="密码" value={form.password} onChange={set('password')} autoComplete="current-password" />
        </label>
        {needOtp && (
          <label className="field">
            <span>两步验证码</span>
            <input className="input" inputMode="numeric" maxLength={6} placeholder="6 位验证码" value={form.otp} onChange={set('otp')} autoComplete="one-time-code" />
          </label>
        )}

        <label className="check-line">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>记住此设备（下次免验证码）</span>
        </label>

        {error && <div className="login-error">{error}</div>}

        <button className="btn btn-accent login-btn" disabled={!canSubmit}>
          {busy ? <Spinner size={18} /> : '登录'}
        </button>

        <p className="login-hint">
          群晖不提供歌词接口；本应用是第三方客户端，与群晖科技无隶属关系。建议使用 HTTPS。
        </p>
      </form>
    </div>
  )
}
```

- [ ] **Step 2: 增加复选框样式**

在 `src/styles.css` 末尾追加：

```css
.check-line {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px 0 8px;
  font-size: 13px;
  color: var(--text2);
  user-select: none;
}
.check-line input { accent-color: var(--accent); }
```

- [ ] **Step 3: 构建检查**

Run: `npm run lint && npm run build`
Expected: 通过。

- [ ] **Step 4: 提交**

```bash
git add src/pages/Login.jsx src/styles.css
git commit -m "feat: add Synology login form with OTP"
```

---

### Task 9: 应用外壳与侧栏移除歌词/收藏/歌单编辑

**Files:**
- Modify: `src/App.jsx`
- Modify: `src/components/Sidebar.jsx`

- [ ] **Step 1: 修改 `src/App.jsx`**

删除 import：

```js
import { FloatingLyricsSettings } from './components/FloatingLyricsSettings'
import { Albums, Artists, Favorites, GenreDetail, Genres, Playlists, RecentlyPlayed, Songs } from './pages/Library'
```

改为：

```js
import { Albums, Artists, GenreDetail, Genres, Playlists, Songs } from './pages/Library'
```

在 `useShortcuts` 中删除：

```js
if (mod && e.key.toLowerCase() === 'l') { e.preventDefault(); return ui.togglePanel('lyrics') }
```

删除两条路由：

```jsx
<Route path="/recent-played" element={<RecentlyPlayed />} />
<Route path="/favorites" element={<Favorites />} />
```

从 `Shell` 的返回中删除：

```jsx
<FloatingLyricsSettings />
```

把 `App` 的 `useEffect` 改为：

```jsx
useEffect(() => {
  restore()
  const lost = () => useAuth.setState({ status: 'out' })
  window.addEventListener('dsm:auth-lost', lost)
  return () => window.removeEventListener('dsm:auth-lost', lost)
}, [restore])
```

把 `useDocumentTitle` 中没有歌曲时的标题：

```js
document.title = title ? `${playing ? '' : '⏸ '}${title} — ${artist}` : '飞牛音乐'
```

改为：

```js
document.title = title ? `${playing ? '' : '⏸ '}${title} — ${artist}` : '群晖音乐'
```

- [ ] **Step 2: 替换 `src/components/Sidebar.jsx`**

```jsx
import { useEffect, useRef, useState } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { clearCache } from '../api'
import { useAuth, useUI } from '../store'
import { resetCovers } from '../covers'
import * as Icon from '../icons'

export default function Sidebar({ rail }) {
  const navigate = useNavigate()
  const location = useLocation()
  const playlists = useUI((s) => s.playlists)
  const { account, server, logout } = useAuth()
  const [q, setQ] = useState(() => new URLSearchParams(location.search).get('q') || '')
  const inputRef = useRef(null)
  const timer = useRef(0)

  const onSearch = (v) => {
    setQ(v)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      if (v.trim()) navigate(`/search?q=${encodeURIComponent(v.trim())}`, { replace: location.pathname === '/search' })
    }, 280)
  }

  useEffect(() => () => clearTimeout(timer.current), [])
  const prevLoc = useRef(location)
  useEffect(() => {
    const was = prevLoc.current
    prevLoc.current = location
    if (was.pathname !== '/search' || location.pathname === '/search') return
    const searched = (new URLSearchParams(was.search).get('q') || '').trim()
    setQ((cur) => (cur.trim() === searched ? '' : cur))
  }, [location])

  const userMenu = async (e) => {
    const r = e.currentTarget.getBoundingClientRect()
    const ui = useUI.getState()
    const motion = ui.motion
    const [tray, coverCache] = await Promise.all([window.dsm.trayInfo?.().catch(() => null), window.dsm.coverCacheStats?.().catch(() => null)])
    const setBallMode = (mode) => window.dsm.setPrefs({ ballMode: mode }).then(() => ui.showToast({ always: '悬浮球将始终显示', hidden: '主窗口隐藏或最小化时显示悬浮球', off: '已关闭悬浮球' }[mode]))
    const setCloseToTray = (on) => window.dsm.setPrefs({ closeToTray: on }).then(() => ui.showToast(on ? '关闭窗口后将停留在系统托盘' : '关闭窗口将退出应用'))
    useUI.getState().openMenu(rail ? r.right + 8 : r.left, rail ? r.bottom : r.top - 8, [
      { label: `${account} @ ${server.replace(/^https?:\/\//, '')}`, disabled: true },
      '-',
      { label: '外观、主题色与壁纸…', onClick: () => ui.openAppearance() },
      {
        label: '动画效果',
        children: [
          { label: '开启', checked: motion === 'on', onClick: () => ui.setMotion('on') },
          { label: '跟随系统', checked: motion === 'system', onClick: () => ui.setMotion('system') },
          { label: '关闭', checked: motion === 'off', onClick: () => ui.setMotion('off') },
        ],
      },
      tray?.ballMode && {
        label: '悬浮球',
        children: [
          { label: '始终显示', checked: tray.ballMode === 'always', onClick: () => setBallMode('always') },
          { label: '主窗口隐藏时显示', checked: tray.ballMode === 'hidden', onClick: () => setBallMode('hidden') },
          { label: '关闭', checked: tray.ballMode === 'off', onClick: () => setBallMode('off') },
        ],
      },
      tray?.available && {
        label: '关闭窗口时',
        children: [
          { label: '最小化到托盘', checked: tray.closeToTray, onClick: () => setCloseToTray(true) },
          { label: '退出应用', checked: !tray.closeToTray, onClick: () => setCloseToTray(false) },
        ],
      },
      { label: '刷新资料库', onClick: () => { clearCache(); ui.loadPlaylists(); window.dispatchEvent(new CustomEvent('dsm:refresh')) } },
      coverCache && { label: `清除封面缓存（${fmtBytes(coverCache.bytes)}）`, disabled: !coverCache.count, onClick: clearCovers },
      { label: '关于群晖音乐', onClick: showAbout },
      '-',
      { label: '退出登录', icon: Icon.Logout, danger: true, onClick: () => ui.openDialog({ title: '退出登录？', message: '将清除本机保存的登录信息。', confirmText: '退出', danger: true, onConfirm: logout }) },
    ])
  }

  return (
    <nav className="sidebar" aria-label="主导航">
      <div className="sb-drag" />
      {rail ? (
        <button className="sb-rail-search" title="搜索 (Ctrl+F)" aria-label="搜索" onClick={() => navigate('/search', { state: { focus: true } })}>
          <Icon.Search size={17} />
        </button>
      ) : (
        <div className="sb-search">
          <Icon.Search size={15} />
          <input
            ref={inputRef}
            data-search-input
            aria-label="搜索资料库"
            placeholder="搜索"
            value={q}
            spellCheck={false}
            onChange={(e) => onSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && q.trim()) navigate(`/search?q=${encodeURIComponent(q.trim())}`)
              if (e.key === 'Escape') { setQ(''); e.currentTarget.blur() }
            }}
          />
          {q && <button className="sb-clear" onClick={() => { setQ(''); inputRef.current?.focus() }} aria-label="清除搜索"><Icon.Close size={11} /></button>}
        </div>
      )}

      <div className="sb-scroll">
        <Item to="/" icon={Icon.Home} end rail={rail}>主页</Item>

        {rail ? <div className="sb-divider" /> : <div className="sb-section">资料库</div>}
        <Item to="/recent" icon={Icon.Disc} rail={rail}>最近添加</Item>
        <Item to="/artists" icon={Icon.Mic} rail={rail}>艺人</Item>
        <Item to="/albums" icon={Icon.AlbumIcon} rail={rail}>专辑</Item>
        <Item to="/songs" icon={Icon.Note} rail={rail}>歌曲</Item>
        <Item to="/genres" icon={Icon.Guitar} rail={rail}>流派</Item>

        {rail ? (
          <div className="sb-divider" />
        ) : (
          <div className="sb-section"><span>播放列表</span></div>
        )}
        {rail ? (
          <Item to="/playlists" icon={Icon.ListIcon} rail>全部播放列表</Item>
        ) : (
          playlists.map((pl) => (
            <Item key={pl.id} to={`/playlist/${pl.id}`} icon={Icon.ListIcon}>
              {pl.name}
            </Item>
          ))
        )}
        {!rail && !playlists.length && <div className="sb-empty">暂无播放列表</div>}
      </div>

      <button className="sb-user" onClick={userMenu} title={rail ? account : undefined} aria-label="账户菜单" aria-haspopup="menu">
        <span className="sb-avatar">{(account || '?').slice(0, 1).toUpperCase()}</span>
        {!rail && <span className="sb-user-name">{account}</span>}
        {!rail && <Icon.More size={16} />}
      </button>
    </nav>
  )
}

function Item({ to, icon: Ic, children, end, rail }) {
  return (
    <NavLink
      to={to}
      end={end}
      draggable={false}
      title={rail ? children : undefined}
      aria-label={rail ? children : undefined}
      className={({ isActive }) => `sb-item ${isActive ? 'active' : ''}`}
    >
      <Ic size={18} className="sb-icon" />
      {!rail && <span className="sb-label">{children}</span>}
    </NavLink>
  )
}

const fmtBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`)

async function clearCovers() {
  await window.dsm.clearCoverCache()
  resetCovers()
  window.dispatchEvent(new CustomEvent('dsm:refresh'))
  useUI.getState().showToast('已清除封面缓存')
}

async function showAbout() {
  const info = await window.dsm.appInfo().catch(() => ({}))
  useUI.getState().openDialog({
    title: '群晖音乐',
    message: `版本 ${info.version || '未知'}\nElectron ${info.electron || '-'} · Chromium ${info.chrome || '-'}\n\n适用于群晖 Audio Station 的第三方桌面客户端。`,
    confirmText: '好',
    alert: true,
  })
}
```

- [ ] **Step 3: 只跑 lint（构建在 Task 11 统一验证）**

Run: `npm run lint`
Expected: 通过。`npm run build` 会因 Detail 仍引用已删除的 `renamePlaylist/deletePlaylist` 而失败，Task 11 修复后统一验证。

- [ ] **Step 4: 提交**

```bash
git add src/App.jsx src/components/Sidebar.jsx
git commit -m "refactor: remove lyrics/favorites/write entries from shell"
```

---

### Task 10: 播放器移除歌词与收藏

**Files:**
- Modify: `src/components/Player.jsx`
- Modify: `src/styles.css`

- [ ] **Step 1: 替换 import 与音质函数**

把顶部 import 替换为：

```jsx
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useShallow } from 'zustand/react/shallow'
import { usePlayer, useUI, useCurrent } from '../store'
import { fmtTime, useCoverColor, useViewport } from '../lib'
import { Cover, Spinner, useSongMenu } from './common'
import { closeFullPlayer, openFullPlayer } from '../motion'
import * as Icon from '../icons'
```

把 `qualityLabel` 与 `QualityBadge` 替换为：

```jsx
const LOSSLESS = ['FLAC', 'ALAC', 'WAV', 'APE', 'AIFF', 'DSD', 'DSF', 'DFF']
function qualityLabel(song) {
  if (!song) return ''
  const lossless = LOSSLESS.includes(song.codec)
  if (lossless && song.sampleRate) {
    const hi = song.sampleRate > 48000
    return `${hi ? '高解析度无损' : '无损'} · ${(song.sampleRate / 1000).toFixed(song.sampleRate % 1000 ? 1 : 0)} kHz`
  }
  if (lossless) return '无损'
  return [song.codec, song.bitrate ? song.bitrate + ' kbps' : ''].filter(Boolean).join(' · ')
}

function QualityBadge({ song }) {
  if (!song) return null
  const hi = song.sampleRate > 48000
  const lossless = LOSSLESS.includes(song.codec)
  if (!lossless && !(song.codec === 'MP3' && song.bitrate >= 256)) return null
  return (
    <span className={`quality-badge ${lossless ? (hi ? 'hires' : 'lossless') : ''}`} title={qualityLabel(song)}>
      {lossless ? (hi ? 'Hi-Res' : '无损') : `${song.bitrate}k`}
    </span>
  )
}
```

- [ ] **Step 2: 替换 PlayerBar**

```jsx
export function PlayerBar() {
  const song = useCurrent()
  const panel = useUI((s) => s.panel)
  const togglePanel = useUI((s) => s.togglePanel)
  const scrub = useScrub()
  const songMenu = useSongMenu()

  return (
    <footer className="playerbar" aria-label="播放器">
      <div className="pb-left">
        {song ? (
          <>
            <button key={'c' + song.id} className="pb-cover swap" onClick={openFullPlayer} title="展开正在播放" aria-label="展开正在播放">
              <Cover coverId={song.coverId} size={52} px={160} />
              <span className="pb-expand"><Icon.Expand size={16} /></span>
            </button>
            <div key={'m' + song.id} className="pb-meta swap">
              <div className="pb-title" title={song.title}>{song.title}</div>
              <div className="pb-sub">
                {song.artistId ? <Link to={`/artist/${song.artistId}`}>{song.artist}</Link> : <span>{song.artist}</span>}
                {song.album && <><span className="pb-dot">·</span>{song.albumId ? <Link to={`/album/${song.albumId}`}>{song.album}</Link> : <span>{song.album}</span>}</>}
              </div>
            </div>
            <div className="pb-actions">
              <button
                className="icon-btn"
                aria-label="更多"
                title="更多"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect()
                  useUI.getState().openMenu(r.left, r.top - 6, songMenu([song]))
                }}
              >
                <Icon.More size={17} />
              </button>
            </div>
          </>
        ) : (
          <div className="pb-idle"><Icon.Note size={20} /><span>未在播放</span></div>
        )}
      </div>

      <div className="pb-center">
        <Transport />
        <div className="pb-progress">
          <span className="pb-time">{fmtTime(scrub.shown)}</span>
          <Slider
            className="pb-slider"
            label="播放进度"
            disabled={!song}
            value={scrub.shown}
            max={scrub.duration || 1}
            step={5}
            onChange={scrub.onChange}
            onCommit={scrub.onCommit}
            valueText={(x) => `${fmtTime(x)} / ${fmtTime(scrub.duration)}`}
            tip={fmtTime}
          />
          <span className="pb-time right">-{fmtTime(Math.max(0, scrub.duration - scrub.shown))}</span>
        </div>
      </div>

      <div className="pb-right">
        <QualityBadge song={song} />
        <VolumeControl />
        <button className={`icon-btn ${panel === 'queue' ? 'on' : ''}`} onClick={() => togglePanel('queue')} title="播放队列" aria-label="播放队列" aria-pressed={panel === 'queue'}>
          <Icon.QueueIcon size={18} />
        </button>
      </div>
    </footer>
  )
}
```

- [ ] **Step 3: 删除歌词组件**

删除从 `// ---------- 歌词 ----------` 到 `// ---------- 播放队列 ----------` 之间的整段（`useLyrics` 与 `LyricsView`）。

- [ ] **Step 4: 替换 SidePanel**

```jsx
export const PANEL_OVERLAY_MAX = 1239
export function SidePanel() {
  const panel = useUI((s) => s.panel)
  const closePanel = useUI((s) => s.closePanel)
  const { w } = useViewport()
  const overlay = w <= PANEL_OVERLAY_MAX
  const ref = useRef(null)

  useEffect(() => {
    if (!panel || !overlay) return
    const onDown = (e) => {
      if (ref.current?.contains(e.target) || e.target.closest?.('.playerbar, .menu, .dialog-mask')) return
      closePanel()
    }
    const onKey = (e) => e.key === 'Escape' && !useUI.getState().menu && !useUI.getState().dialog && closePanel()
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('pointerdown', onDown, true); window.removeEventListener('keydown', onKey) }
  }, [panel, overlay, closePanel])

  return (
    <aside ref={ref} className={`sidepanel ${panel ? 'open' : ''} ${overlay ? 'overlay' : ''}`} aria-label="播放队列面板" inert={!panel}>
      <div className="sp-tabs">
        <span className="sp-label">播放队列</span>
        <button className="icon-btn" onClick={closePanel} title="关闭" aria-label="关闭面板"><Icon.Close size={16} /></button>
      </div>
      <div className="sp-body">{panel === 'queue' && <QueueView />}</div>
    </aside>
  )
}
```

在 `src/styles.css` 末尾追加：

```css
.sp-label { font-size: 13px; font-weight: 700; color: var(--text2); padding: 0 4px; }
```

- [ ] **Step 5: 替换 FullPlayer 的收藏与歌词页签**

把 `FullPlayer` 中：

```jsx
const toggleFavorite = usePlayer((s) => s.toggleFavorite)
const [tab, setTab] = useState('lyrics')
```

改为：

```jsx
const [tab, setTab] = useState(null)
```

删除喜欢按钮：

```jsx
<button className={`fp-round ${song.favorite ? 'fav' : ''}`} onClick={() => toggleFavorite(song)} title={song.favorite ? '取消喜欢' : '喜欢'} aria-label={song.favorite ? '取消喜欢' : '喜欢'} aria-pressed={song.favorite}>
  <HeartIcon on={song.favorite} size={18} />
</button>
```

把 `fp-tabs` 改为只有一个队列按钮：

```jsx
<div className="fp-tabs">
  <button className={`fp-round ${tab === 'queue' ? 'on' : ''}`} onClick={() => setTab(tab === 'queue' ? null : 'queue')} title="播放队列" aria-label="播放队列" aria-pressed={tab === 'queue'}><Icon.QueueIcon size={18} /></button>
</div>
```

把右侧内容：

```jsx
{tab && (
  <div className="fp-side">
    {tab === 'lyrics' ? <LyricsView song={song} big /> : <QueueView dark />}
  </div>
)}
```

改为：

```jsx
{tab === 'queue' && (
  <div className="fp-side">
    <QueueView dark />
  </div>
)}
```

- [ ] **Step 6: 构建检查**

Run: `npm run lint`
Expected: 通过。`npm run build` 在 Task 11 统一验证（页面里还引用了已删除的导出）。

- [ ] **Step 7: 提交**

```bash
git add src/components/Player.jsx src/styles.css
git commit -m "refactor: remove lyrics and favorites from player"
```

---

### Task 11: 列表、菜单与页面移除收藏/歌单写操作

**Files:**
- Modify: `src/components/SongList.jsx`
- Modify: `src/components/common.jsx`
- Modify: `src/components/Cards.jsx`
- Modify: `src/pages/Search.jsx`
- Modify: `src/pages/Library.jsx`
- Modify: `src/pages/Detail.jsx`

- [ ] **Step 1: 修改 `SongList.jsx`**

import 改为：

```jsx
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Link } from 'react-router-dom'
import { usePlayer, useUI } from '../store'
import { fmtTime } from '../lib'
import { Cover, useScrollEl, useSongMenu } from './common'
import * as Icon from '../icons'
```

删除表头里的：

```jsx
<div className="c-fav" aria-hidden="true" />
```

删除 `onDragStart` 回调（从 `const onDragStart = useCallback(...)` 到它的 `}, [])`），并从 `<Row ... onDragStart={onDragStart} />` 中删除该 prop。

Row 改为（关键差异：去掉 `toggleFavorite`、`draggable`、`onDragStart`、`c-fav` 单元格）：

```jsx
const Row = memo(function Row({ song, index, top, variant, albumArtist, isCurrent, playing, selected, onSelect, onPlay, onMenu }) {
  const toggle = usePlayer((s) => s.toggle)
  const showArtist = variant === 'album' && albumArtist && song.artist !== albumArtist

  const playBtn = (
    <button
      className="row-play"
      tabIndex={-1}
      onClick={(e) => { e.stopPropagation(); isCurrent ? toggle() : onPlay(index) }}
      onDoubleClick={(e) => e.stopPropagation()}
      title={isCurrent && playing ? '暂停' : '播放'}
      aria-label={isCurrent && playing ? `暂停 ${song.title}` : `播放 ${song.title}`}
    >
      {isCurrent && playing ? <Icon.Pause size={14} /> : <Icon.Play size={14} />}
    </button>
  )

  return (
    <div
      role="row"
      aria-rowindex={index + 1}
      aria-selected={selected}
      data-i={index}
      className={`song-row ${index % 2 ? 'odd' : ''} ${isCurrent ? 'current' : ''} ${selected ? 'selected' : ''} ${index < 18 ? 'enter' : ''}`}
      style={{ transform: `translateY(${top}px)`, '--i': index }}
      onClick={(e) => onSelect(index, e)}
      onDoubleClick={() => onPlay(index)}
      onContextMenu={(e) => onMenu(e, index)}
    >
      {variant === 'album' ? (
        <div className="c-num" role="gridcell">
          <span className="num-text">{isCurrent ? <Icon.Bars playing={playing} /> : song.trackNo || index + 1}</span>
          {playBtn}
        </div>
      ) : null}
      <div className="c-title" role="gridcell">
        {variant !== 'album' && (
          <div className="row-cover">
            <Cover coverId={song.coverId} size={38} px={160} />
            <div className={`row-cover-overlay ${isCurrent ? 'show' : ''}`}>
              {isCurrent && <span className="eq-wrap"><Icon.Bars playing={playing} /></span>}
              {playBtn}
            </div>
          </div>
        )}
        <div className="title-text">
          <div className="t1" title={song.title}>{song.title}</div>
          {variant === 'default' && <div className="t2 narrow-only">{song.artist}</div>}
          {showArtist && <div className="t2">{song.artist}</div>}
        </div>
      </div>
      {variant === 'default' && (
        <div className="c-artist" role="gridcell" title={song.artist}>{song.artistId ? <Link to={`/artist/${song.artistId}`} draggable={false} onClick={(e) => e.stopPropagation()}>{song.artist}</Link> : song.artist}</div>
      )}
      {variant === 'default' && (
        <div className="c-album" role="gridcell" title={song.album}>{song.albumId ? <Link to={`/album/${song.albumId}`} draggable={false} onClick={(e) => e.stopPropagation()}>{song.album}</Link> : song.album}</div>
      )}
      <div className="c-time" role="gridcell">{fmtTime(song.duration)}</div>
      <div className="c-more" role="gridcell">
        <button
          className="icon-btn more"
          tabIndex={-1}
          onClick={(e) => { e.stopPropagation(); onMenu(e, index) }}
          onDoubleClick={(e) => e.stopPropagation()}
          title="更多"
          aria-label="更多"
        >
          <Icon.More size={16} />
        </button>
      </div>
    </div>
  )
})
```

- [ ] **Step 2: 调整歌曲列表网格列（去掉收藏列）**

在 `src/styles.css` 中：

```css
.song-row { --cols: minmax(0, 2.4fr) minmax(0, 1.3fr) minmax(0, 1.3fr) 52px 34px; }
.v-album .song-row { --cols: 44px minmax(0, 1fr) 52px 34px; }
.c-more { display: grid; place-items: center; }
```

并删除 `.icon-btn.fav` 相关规则：

```css
.icon-btn.fav, .icon-btn.more { ... }
.icon-btn.fav.on { ... }
.song-row:hover .icon-btn.fav, ... { ... }
```

在 `@container sl (max-width: 780px)` 中改为：

```css
.v-default .song-row { --cols: minmax(0, 2.2fr) minmax(0, 1.3fr) 52px 34px; }
```

在 `@container sl (max-width: 520px)` 中改为：

```css
.v-default .song-row { --cols: minmax(0, 1fr) 52px 34px; }
```

并删除：

```css
.icon-btn.fav { opacity: 1; }
```

删除 `.fav-art` 规则。

- [ ] **Step 3: 修改 `common.jsx`**

删除 `songDrag`、`SONG_DRAG_TYPE`、`HeartIcon`、`useFavoriteSync` 四个导出。

`useSongMenu` 替换为：

```jsx
export function useSongMenu() {
  const navigate = useNavigate()
  return (songs, { extra = [] } = {}) => {
    const p = usePlayer.getState()
    const one = songs.length === 1 ? songs[0] : null
    const many = songs.length > 1
    return [
      many && { label: `已选择 ${songs.length} 首歌曲`, disabled: true },
      many && '-',
      { label: '播放下一首', icon: Icon.PlayNext, onClick: () => p.playNext(songs) },
      { label: '稍后播放', icon: Icon.PlayLater, onClick: () => p.addToQueue(songs) },
      '-',
      one?.albumId && { label: '前往专辑', icon: Icon.AlbumIcon, onClick: () => navigate(`/album/${one.albumId}`) },
      one?.artistId && { label: '前往艺人', icon: Icon.Mic, onClick: () => navigate(`/artist/${one.artistId}`) },
      ...(extra.length ? ['-', ...extra] : []),
    ]
  }
}
```

- [ ] **Step 4: 修改 `Cards.jsx`**

把 `AlbumCard` 的 `onMenu` 替换为：

```jsx
const onMenu = (e) => {
  e.preventDefault()
  e.stopPropagation()
  const { clientX: x, clientY: y } = e
  const ui = useUI.getState()
  const lazy = async (fn) => {
    try { fn(await api.albumSongs(album.id)) } catch (err) { ui.showToast('操作失败：' + err.message) }
  }
  ui.openMenu(x, y, [
    { label: '播放', icon: Icon.Play, onClick: () => playAlbum(album.id) },
    { label: '随机播放', icon: Icon.Shuffle, onClick: () => playAlbum(album.id, true) },
    '-',
    { label: '播放下一首', icon: Icon.PlayNext, onClick: () => lazy((s) => usePlayer.getState().playNext(s)) },
    { label: '稍后播放', icon: Icon.PlayLater, onClick: () => lazy((s) => usePlayer.getState().addToQueue(s)) },
    album.artistId && '-',
    album.artistId && { label: '前往艺人', icon: Icon.Mic, onClick: () => navigate(`/artist/${album.artistId}`) },
  ])
}
```

- [ ] **Step 5: 修改 `Search.jsx`**

删除 import 里的 `useFavoriteSync`，并删除 `useFavoriteSync(setSongs)` 这一行。

- [ ] **Step 6: 修改 `Library.jsx`**

import 改为：

```jsx
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { useUI } from '../store'
import { useAsync } from '../lib'
import { AlbumCard, ArtistCard, PlaylistCard } from '../components/Cards'
import SongList from '../components/SongList'
import { Empty, ErrorBox, Loading, PageHeader, PlayButtons, Seg, usePageTitle } from '../components/common'
import * as Icon from '../icons'
```

删除整个 `RecentlyPlayed` 与 `Favorites` 函数。

`Songs` 中删除 `useFavoriteSync(update)`。

`GenreDetail` 中删除 `useFavoriteSync(setSongs)`。

`Playlists` 替换为：

```jsx
export function Playlists() {
  const playlists = useUI((s) => s.playlists)
  return (
    <div className="page">
      <PageHeader title="播放列表" />
      {!playlists.length ? (
        <Empty title="还没有播放列表" sub="请在群晖 Audio Station 中创建播放列表。" icon={Icon.ListIcon} />
      ) : (
        <div className="grid">{playlists.map((p, i) => <PlaylistCard key={p.id} index={i} playlist={p} />)}</div>
      )}
    </div>
  )
}
```

- [ ] **Step 7: 修改 `Detail.jsx`**

import 改为：

```jsx
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api } from '../api'
import { useUI } from '../store'
import { fmtTotal, useAsync } from '../lib'
import { AlbumCard, Shelf } from '../components/Cards'
import SongList from '../components/SongList'
import { Cover, Empty, ErrorBox, Loading, PlayButtons, usePageTitle, useSongMenu } from '../components/common'
import * as Icon from '../icons'
```

删除三个 `useFavoriteSync(...)` 调用。

`PlaylistDetail` 替换为：

```jsx
export function PlaylistDetail() {
  const { id } = useParams()
  const playlists = useUI((s) => s.playlists)
  const pl = playlists.find((p) => p.id === id)
  const [songs, setSongs] = useState(null)
  const [error, setError] = useState(null)
  const seq = useRef(0)
  const load = useCallback(() => {
    const n = ++seq.current
    return api.playlistSongs(id)
      .then((s) => { if (n === seq.current) { setSongs(s); setError(null) } })
      .catch((e) => { if (n === seq.current) setError(e) })
  }, [id])

  useEffect(() => { setSongs(null); setError(null); load() }, [load])
  usePageTitle(pl?.name)

  const coverId = songs?.find((x) => x.coverId)?.coverId
  const covers = [...new Set((songs || []).map((s) => s.coverId).filter(Boolean))].slice(0, 4)

  return (
    <div className="page">
      <div className="detail-head">
        {covers.length >= 4 ? (
          <div className="detail-art mosaic">{covers.map((c) => <Cover key={c} coverId={c} />)}</div>
        ) : (
          <Cover coverId={coverId} className="detail-art" />
        )}
        <div className="detail-info">
          <div className="detail-kind">播放列表</div>
          <h1 className="detail-title">{pl?.name || '播放列表'}</h1>
          <div className="detail-meta">{songs ? `${songs.length} 首歌曲${songs.length ? ` · ${fmtTotal(totalSec(songs))}` : ''}` : ' '}</div>
          <div className="detail-actions"><PlayButtons songs={songs} /></div>
        </div>
      </div>
      {!songs && !error && <Loading />}
      {error && <ErrorBox error={error} onRetry={load} />}
      {songs && !songs.length && <Empty title="这个播放列表是空的" sub="请在群晖 Audio Station 中添加歌曲。" icon={Icon.ListIcon} />}
      {songs && songs.length > 0 && <SongList songs={songs} />}
    </div>
  )
}
```

- [ ] **Step 8: 构建检查**

Run: `npm run lint && npm run build`
Expected: 通过。

- [ ] **Step 9: 提交**

```bash
git add src/components/SongList.jsx src/components/common.jsx src/components/Cards.jsx src/pages/Search.jsx src/pages/Library.jsx src/pages/Detail.jsx
git commit -m "refactor: remove favorites and playlist editing from pages"
```

---

### Task 12: 悬浮球与托盘移除歌词/喜欢

**Files:**
- Modify: `src/ball/Ball.jsx`
- Modify: `electron/tray.js`

- [ ] **Step 1: 修改 `Ball.jsx` 状态与文案**

把 `EMPTY` 改为：

```jsx
const EMPTY = { title: '', artist: '', coverId: '', playing: false, loading: false, duration: 0, currentTime: 0, at: 0, volume: 1, motion: 'on' }
```

把 `DEMO_STATE` 改为：

```jsx
const DEMO_STATE = demo && {
  ...EMPTY,
  title: demo.get('title') ?? '晴天',
  artist: demo.get('artist') ?? '周杰伦',
  playing: demo.get('playing') !== '0',
  loading: demo.get('loading') === '1',
  duration: 269,
  currentTime: 96,
  at: Date.now(),
  volume: 0.6,
}
```

把：

```jsx
const sub = hud ? null : state.lyric || state.artist
```

改为：

```jsx
const sub = hud ? null : state.artist
```

把标题里的“飞牛音乐”改为“群晖音乐”：

```jsx
<button className="orb" title={has ? '打开群晖音乐' : '群晖音乐'} aria-label="打开群晖音乐">
```

把 `<span ref={titleRef}>{has ? state.title : '飞牛音乐'}</span>` 改为 `<span ref={titleRef}>{has ? state.title : '群晖音乐'}</span>`。

把副标题：

```jsx
<span key={sub} className={has && state.lyric ? 'lyric' : ''}>{has ? sub : '未在播放 · 点击圆球打开'}</span>
```

改为：

```jsx
<span key={sub}>{has ? sub : '未在播放 · 点击圆球打开'}</span>
```

删除控制区里的喜欢按钮：

```jsx
<button className={`ctrl fav ${state.favorite ? 'on' : ''}`} onClick={cmd('favorite')} title={state.favorite ? '取消喜欢' : '喜欢'} aria-label={state.favorite ? '取消喜欢' : '喜欢'} aria-pressed={state.favorite}>
  {state.favorite ? <Icon.HeartFill size={15} /> : <Icon.Heart size={15} />}
</button>
```

- [ ] **Step 2: 修改 `electron/tray.js`**

把 `createTray` 签名改为：

```js
function createTray({ show, command, getCloseToTray, setCloseToTray, getBallMode, setBallMode, coverImage, quit }) {
```

把 `player` 初始值改为：

```js
let player = { title: '', artist: '', coverId: '', playing: false }
```

菜单模板删除“喜欢”项与整个“悬浮歌词”子菜单：

```js
{ label: player.playing ? '暂停' : '播放', enabled: has, click: () => command('toggle') },
{ label: '上一首', enabled: has, click: () => command('prev') },
{ label: '下一首', enabled: has, click: () => command('next') },
{ type: 'separator' },
{ label: '显示群晖音乐', click: show },
{
  label: '悬浮球',
  submenu: BALL_MODES.map(([mode, label]) => ({ label, type: 'radio', checked: getBallMode() === mode, click: () => setBallMode(mode) })),
},
{ label: '关闭窗口时最小化到托盘', type: 'checkbox', checked: getCloseToTray(), click: (item) => setCloseToTray(item.checked) },
{ type: 'separator' },
{ label: '退出', click: quit },
```

把 `setPlayer` 中的：

```js
const next = { title: String(p?.title || ''), artist: String(p?.artist || ''), coverId: String(p?.coverId || ''), playing: !!p?.playing, favorite: !!p?.favorite }
```

改为：

```js
const next = { title: String(p?.title || ''), artist: String(p?.artist || ''), coverId: String(p?.coverId || ''), playing: !!p?.playing }
```

把文档注释中的 `toggle / next / prev / favorite` 改为 `toggle / next / prev`。

- [ ] **Step 3: 构建检查**

Run: `npm run lint && npm run build`
Expected: 通过（如果 `Ball.jsx` 里 `Icon.Heart/HeartFill` 变成未使用，不会报错，因为 `Icon` 整体仍在使用）。

- [ ] **Step 4: 提交**

```bash
git add src/ball/Ball.jsx electron/tray.js
git commit -m "refactor: remove lyrics and favorite from ball and tray"
```

---

### Task 13: 删除歌词实现与构建入口

**Files:**
- Modify: `vite.config.mjs`
- Modify: `src/lib.js`
- Modify: `test/lib.test.js`
- Modify: `src/styles.css`
- Delete: 歌词相关文件与测试

- [ ] **Step 1: 修改 Vite 入口**

在 `vite.config.mjs` 中把：

```js
rollupOptions: { input: { main: 'index.html', ball: 'ball.html', lyrics: 'lyrics.html' } },
```

改为：

```js
rollupOptions: { input: { main: 'index.html', ball: 'ball.html' } },
```

- [ ] **Step 2: 删除歌词文件**

Run:

```bash
git rm lyrics.html \
  src/lyrics.js \
  src/lyrics/main.jsx src/lyrics/FloatingLyrics.jsx src/lyrics/lyrics.css \
  src/components/FloatingLyricsSettings.jsx \
  electron/lyricsWindow.js electron/lyricsGeometry.js electron/lyricsInteraction.js \
  electron/lyricsMenu.html electron/lyricsMenuPreload.js electron/lyricsPreload.js \
  electron/lyricsVisualSpec.json \
  test/lyrics.test.js test/lyricsGeometry.test.js
```

Expected: 以上文件全部被删除；`src/lyrics/` 目录随之为空。

- [ ] **Step 3: 删除 `parseLrc`**

在 `src/lib.js` 删除从 `// ---------- LRC 解析 ----------` 到该函数结束的整段 `parseLrc`。

在 `test/lib.test.js` 删除 import 中的 `parseLrc`：

```js
import { fmtTime, fmtTotal, pickRandom, shuffled } from '../src/lib.js'
```

并删除整个 `describe('parseLrc', ...)` 块。

- [ ] **Step 4: 删除歌词/收藏/拖拽 CSS 与图标**

在 `src/styles.css` 删除：

- `.drag-ghost { ... }` 整条规则。
- `.fav-art { ... }` 整条规则。
- 从 `.lyrics-wrap { ... }` 到 `.fp-side .lyrics-empty { ... }` 的整段歌词规则。
- 已经不再使用的 `.c-fav` 相关规则（若 Task 11 未删干净）。

在 `src/ball/ball.css` 删除 `.sub .lyric`、`.ctrl.fav` 相关规则与 `@keyframes heart-pop`。

在 `src/motion.css` 删除 `.heart` 相关规则与歌词段落；把 `.sidepanel .lyrics, .sidepanel .queue` 改为 `.sidepanel .queue`。

在 `src/themes.css` 删除“悬浮歌词设置面板”整段；把“喜欢的歌曲封面”注释改为“登录页标志等”。

在 `src/icons.jsx` 删除 `Lyrics`、`LyricBox`、`Heart`、`HeartFill`、`Translate` 导出（若已无引用）。

- [ ] **Step 5: 运行检查**

Run:

```bash
npm run lint
npm test
npm run build
```

Expected: 全部通过；`dist/` 中不再有 `lyrics.html`。

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "chore: remove lyrics implementation"
```

---

### Task 14: 重写端到端测试并移除旧模拟服务器

**Files:**
- Modify: `e2e/smoke.test.mjs`
- Modify: `package.json`
- Delete: `dev/mock-server.js`

- [ ] **Step 1: 替换 `e2e/smoke.test.mjs`**

```js
// 端到端冒烟测试：启动 DSM 模拟服务器与打包后的 Electron 应用，
// 走一遍 OTP 登录、浏览、播放、搜索、重启恢复、封面缓存、外观、悬浮球与托盘。
// 运行：npm run build && npm run test:e2e（Linux 无显示器时用 xvfb-run）
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { _electron } from 'playwright-core'

const require = createRequire(import.meta.url)
const root = join(import.meta.dirname, '..')
const PORT = String(15000 + Math.floor(Math.random() * 5000))
const SERVER = `127.0.0.1:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'dsm-e2e-'))
let mock, app, win

const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ kind: w.webContents.getURL().includes('ball.html') ? 'ball' : 'main', visible: w.isVisible() })))
const mainVisible = async () => (await windows()).find((w) => w.kind === 'main')?.visible
const ballVisible = async () => !!(await windows()).find((w) => w.kind === 'ball')?.visible
const closeMain = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('ball.html')).close())
const until = async (fn, msg) => {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)) }
  assert.fail(msg)
}
const poll = { polling: 250 }

async function ballPage() {
  for (let i = 0; i < 100; i++) {
    const p = app.windows().find((w) => !w.isClosed() && w.url().includes('ball.html'))
    if (p) return p
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('悬浮球窗口没有出现')
}

async function launch() {
  app = await _electron.launch({
    executablePath: require('electron'),
    args: [root, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: { ...process.env, NODE_ENV: 'production', DSM_USER_DATA: userData },
  })
  await app.firstWindow()
  for (let i = 0; i < 100 && !(win = app.windows().find((w) => !w.url().includes('ball.html'))); i++) await new Promise((r) => setTimeout(r, 100))
  win.setDefaultTimeout(15000)
}

before(async () => {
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
  rmSync(userData, { recursive: true, force: true })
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

test('浏览歌曲并播放', async () => {
  await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()
  const first = win.getByRole('row').nth(1)
  const title = await first.locator('.t1').innerText()
  await first.dblclick()
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.locator('.pb-title').getByText(title, { exact: true }).waitFor()
  await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
  await win.waitForFunction(() => !document.title.startsWith('⏸') && document.title !== '群晖音乐')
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
  assert.equal(await ball.locator('.sub').innerText(), (await bar.locator('.pb-sub').innerText()).split('·')[0].trim())

  await ball.locator('.orb').hover()
  await ball.locator('.stage[data-expanded]').waitFor()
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

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('ball.html')).webContents.send('player:command', 'toggle'))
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
    await ball.locator('.orb').click()
    await until(mainVisible, '点击圆球应打开主窗口')
    await until(async () => !(await windows()).some((w) => w.ball), '悬浮球隐藏时应销毁窗口')
    if (round) assert.deepEqual(lastBounds, before, '重新创建后应留在原位置')
    lastBounds = before
  }
  await closeMain()
  await until(ballVisible, '再次隐藏主窗口后应显示悬浮球')
  await nextOnBall()
  await app.evaluate(({ app }) => app.emit('second-instance'))
  await until(async () => !(await ballVisible()), '主窗口显示后应隐藏悬浮球')
})

test('关闭“最小化到托盘”后，关闭窗口即退出', async () => {
  await win.evaluate(() => window.dsm.setPrefs({ closeToTray: false }))
  const exited = new Promise((resolve) => app.process().once('exit', resolve))
  await closeMain()
  await exited
})
```

- [ ] **Step 2: 移除旧模拟服务器并统一脚本**

Run:

```bash
git rm dev/mock-server.js
```

在 `package.json` 中把：

```json
"mock": "node dev/mock-server.js",
```

改为：

```json
"mock": "node dev/mock-dsm.js",
```

删除 Task 2 临时加入的 `"mock:dsm"` 脚本，避免重复。

- [ ] **Step 3: 运行端到端测试**

Run:

```bash
npm run test:e2e
```

Expected: 所有 test 通过。Linux 无显示器时用 `xvfb-run -a npm run test:e2e`。

- [ ] **Step 4: 提交**

```bash
git add -A
git commit -m "test: rewrite e2e for Synology Audio Station"
```

---

### Task 15: 联调脚本、文档与最终验证

**Files:**
- Create: `scripts/dsm-probe.mjs`
- Modify: `package.json`（`probe` 脚本）
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Modify: `CLAUDE.md`
- Modify: `scripts/screenshots.mjs`
- Modify: `scripts/promo/capture.mjs`
- Modify: `scripts/promo/render.mjs`
- Modify: `scripts/promo/compose.js`
- Modify: `scripts/promo/compose.html`

- [ ] **Step 1: 增加真实 NAS 探测脚本**

创建 `scripts/dsm-probe.mjs`：

```js
// 真实 DSM 联调：登录后打印 SYNO.API.Info 与各接口的样例响应。
// 用法：
// DSM_SERVER=192.168.1.10:5000 DSM_ACCOUNT=demo DSM_PASSWORD=secret DSM_OTP=123456 node scripts/dsm-probe.mjs
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { normalizeBase, apiUrl, loginParams } = require('../electron/synology.js')

const base = normalizeBase(process.env.DSM_SERVER || '')
const account = process.env.DSM_ACCOUNT || ''
const password = process.env.DSM_PASSWORD || ''
const otp = process.env.DSM_OTP || ''
if (!base || !account || !password) {
  console.error('需要 DSM_SERVER、DSM_ACCOUNT、DSM_PASSWORD；两步验证时再加 DSM_OTP')
  process.exit(1)
}

const call = async (api, method, version, params, sid, synotoken) => {
  const url = apiUrl(base, api, method, params, version)
  const res = await fetch(url, { headers: { Cookie: `id=${sid}`, 'X-SYNO-TOKEN': synotoken || '' } })
  return res.text()
}

const login = await fetch(apiUrl(base, 'SYNO.API.Auth', 'login', loginParams({ account, password, otp, rememberDevice: !!otp }), 6, 'auth.cgi')).then((r) => r.json())
if (!login.success) {
  console.error('登录失败：', JSON.stringify(login.error))
  process.exit(1)
}
const { sid, synotoken, did } = login.data
console.log('登录成功', { did: did || '(无)', synotoken: synotoken ? '有' : '无' })

const info = await fetch(apiUrl(base, 'SYNO.API.Info', 'query', { query: 'SYNO.AudioStation.*' }, 1, 'query.cgi')).then((r) => r.json())
console.log('API Info:', JSON.stringify(info.data, null, 2))

console.log('\nSong.list:', await call('SYNO.AudioStation.Song', 'list', 3, { offset: 0, limit: 2, library: 'shared', additional: 'song_tag,song_audio,song_rating' }, sid, synotoken))
console.log('\nAlbum.list:', await call('SYNO.AudioStation.Album', 'list', 1, { offset: 0, limit: 2, library: 'shared' }, sid, synotoken))
console.log('\nArtist.list:', await call('SYNO.AudioStation.Artist', 'list', 1, { offset: 0, limit: 2 }, sid, synotoken))
console.log('\nGenre.list:', await call('SYNO.AudioStation.Genre', 'list', 1, { offset: 0, limit: 5 }, sid, synotoken))
console.log('\nPlaylist.list:', await call('SYNO.AudioStation.Playlist', 'list', 2, { offset: 0, limit: 5 }, sid, synotoken))
```

在 `package.json` 的 `scripts` 增加：

```json
"probe": "node scripts/dsm-probe.mjs"
```

- [ ] **Step 2: 更新截图与宣传片脚本的登录流程**

在 `scripts/screenshots.mjs` 中：

```js
const mock = spawn(process.execPath, [join(root, 'dev/mock-dsm.js')], { env: { ...process.env, PORT, MOCK_SHOWCASE: '1' }, stdio: 'ignore' })
```

登录段改为：

```js
await win.getByPlaceholder(/192\.168/).fill(`127.0.0.1:${PORT}`)
await win.getByText('已连接到群晖 Audio Station').waitFor()
await win.getByPlaceholder('群晖账号').fill('demo')
await win.getByPlaceholder('密码').fill('demo')
await win.getByRole('button', { name: '登录', exact: true }).click()
await win.getByRole('heading', { name: '主页' }).waitFor()
```

把 `window.fn.setPrefs` 改为 `window.dsm.setPrefs`（若 codemod 未覆盖）。

在 `scripts/promo/capture.mjs` 中做同样的 mock 路径与登录修改。

在 `scripts/promo/render.mjs` 中把 `spawn(..., 'dev/mock-server.js', ...)` 改为 `'dev/mock-dsm.js'`。

在 `scripts/promo/compose.js` 中：

```js
{ at: [T.play[0] + 0.25, T.play[0] + 4.3], h: '<em>沉浸</em>，从封面开始。', p: '封面取色背景 · 播放队列 · 无损音质标识', grad: GRADS.warm },
```

把“看一会儿歌词再拉回”的注释改为“看一会儿播放页再拉回”。

在 `scripts/promo/compose.html` 中：

```html
<title>群晖音乐 · 宣传片</title>
```

```html
<div class="brand" id="titleBrand"><em>群晖音乐</em></div>
<div class="lede" id="titleLede">群晖 Audio Station 的第三方 Windows 客户端</div>
```

```html
<div class="cap" id="ballCap"><h2>桌面<em style="--grad: linear-gradient(100deg, #5eead4, #60a5fa 60%, #a78bfa)">悬浮球。</em></h2><p>不打开窗口，也能切歌、调音量。随手拖到屏幕任意位置。</p></div>
```

```html
<div class="brand" id="outroBrand">群晖音乐</div>
<div class="lede" id="outroLede">群晖 Audio Station 的第三方 Windows 客户端</div>
```

```html
<div class="legal" id="legal">本应用是由独立开发者开发的群晖 Audio Station 第三方 Windows 客户端，并非群晖科技官方出品，与群晖科技及 Apple Inc. 均无隶属、授权或合作关系。<br>群晖、Synology、Audio Station 等名称与商标归其各自所有者所有。片中出现的曲目、专辑、艺人与封面均为演示用的虚构内容。</div>
```

同时把 `index.html` 与 `ball.html` 的 `<title>` 改为“群晖音乐”。

- [ ] **Step 3: 重写 README**

用以下内容替换 `README.md`：

```md
# 群晖音乐 · Apple Music 风格 Windows 客户端

为群晖 DSM 的 **Audio Station** 打造的 Windows 桌面播放器，界面仿照 Apple Music。Electron + React 实现，直接对接 DSM Web API。

> [!NOTE]
> 本项目是由独立开发者开发的**第三方** Windows 客户端，并非群晖科技官方产品，与群晖科技及 Apple Inc. 均无隶属、授权或合作关系。截图与宣传片中的曲目、专辑、艺人与封面均为演示用的虚构内容。

## 功能

- **布局**：整列通高的侧边栏，右侧为导航条、内容区和底部播放栏。窗口宽度 < 980 时侧栏自动收成图标栏（Ctrl+B），< 1240 时队列面板改为浮层。
- **资料库**：主页（最近添加 / 随机推荐 / 播放列表 / 艺人）、专辑、艺人、歌曲（虚拟滚动，列头可排序）、流派、播放列表。
- **详情页**：专辑、艺人、播放列表。
- **搜索**：侧边栏输入即搜，按艺人 / 专辑 / 歌曲分组显示结果。
- **歌曲列表**：单击 / Ctrl 多选 / Shift 连选，↑↓ 键盘导航，右键菜单对多首歌曲操作。
- **播放栏**：随机、循环、上一首 / 下一首、可键盘操作的进度和音量滑块、音质标识、队列管理，重启后恢复上次的队列和播放位置。
- **全屏播放页**：封面取色动态模糊背景、播放队列、音质信息。
- **系统集成**：Windows 媒体控制（SMTC）、键盘媒体键、窗口标题显示当前歌曲。
- **外观**：浅色 / 深色 / 跟随系统；主题色经典红、墨绿、海蓝；壁纸、模糊与界面浓度。
- **悬浮球**：桌面迷你播放器，显示封面、歌名、艺人，支持播放控制、滚轮调音量、自由拖动与位置记忆。
- **系统托盘**：关闭窗口后停留在托盘，音乐继续播放。
- **登录**：群晖账号密码 + 两步验证码；可记住设备，下次免验证码。
- **安全**：凭证经 Windows DPAPI（`safeStorage`）加密保存；`sid`/`SynoToken` 只在主进程；生产构建带 CSP；兼容 NAS 自签名证书（只对填写的 NAS 地址放行）。
- **封面缓存**：本地磁盘缓存，默认上限 400 MB；屏幕内封面优先，同时访问 NAS 的封面请求不超过 3 个。
- **稳定性**：页面出错只影响内容区；渲染进程崩溃后自动重新载入。

### 不包含

群晖没有可靠的歌词 Web API，也没有收藏/歌单写入接口，因此本客户端 **不提供** 歌词、红心/喜欢的歌曲、播放历史、歌单新建/编辑。播放列表为只读浏览与播放。

## 快捷键

| 按键 | 作用 |
| --- | --- |
| 空格 | 播放 / 暂停 |
| Ctrl + ← / → | 上一首 / 下一首 |
| Ctrl + ↑ / ↓ | 音量 |
| Ctrl + F | 搜索 |
| Ctrl + B | 收起 / 展开侧边栏 |
| Alt + ← / → | 后退 / 前进 |
| ↑ ↓ Home End Enter | 歌曲列表中移动 / 播放 |
| Ctrl + A | 歌曲列表全选 |
| Esc | 关闭菜单 / 面板 / 全屏播放页 |

## 下载

在 Releases 页面下载 `DSM-Music-Setup-*.exe`（安装版）或 `DSM-Music-Portable-*.exe`（便携版）。

## 开发

需要 Node.js 22 或更高版本。

```bash
npm install
npm run dev          # Vite 热更新 + Electron
npm start            # 构建后以生产模式运行
npm run dist         # 打包 release/ 下的安装版与便携版 exe
```

### 检查与测试

```bash
npm run lint         # ESLint
npm test             # 单元测试（Vitest）
npm run test:e2e     # 启动 DSM 模拟服务器和 Electron，走登录/播放/重启流程
npm run check        # lint + 单元测试 + 构建
```

Linux 上没有显示器时，端到端测试用 `xvfb-run -a npm run test:e2e`。

### 没有群晖 NAS 时调试

```bash
npm run mock
```

登录时服务器地址填 `127.0.0.1:5666`，账号 `demo`，密码 `demo`。需要两步验证时用 `MOCK_REQUIRE_OTP=1 npm run mock`，验证码 `123456`。演示数据可加 `MOCK_SHOWCASE=1`。

### 真实 NAS 联调

```bash
DSM_SERVER=192.168.1.10:5000 DSM_ACCOUNT=demo DSM_PASSWORD=secret DSM_OTP=123456 npm run probe
```

该脚本只在本地打印 API 描述与样例响应，不保存凭证。

## 结构

```text
electron/main.js      主进程：登录、dsm:// 协议代理、窗口、托盘、封面缓存接线
electron/synology.js  群晖纯函数：地址、URL、登录参数、错误码、会话头
electron/dsmClient.js 群晖 API 客户端（注入 fetch）
electron/preload.js   向渲染进程暴露的 window.dsm IPC
src/api.js            群晖 API 封装、分页与 DTO 映射
src/store.js          播放器 / 界面 / 登录状态（zustand）
src/components/       播放栏、侧边栏、歌曲列表、卡片、菜单、全屏播放页
src/pages/            各页面
dev/mock-dsm.js       Audio Station 模拟服务器
test/                 单元测试
e2e/                  端到端测试
```

渲染进程的所有请求（接口、封面、音频流）都发往 `dsm://srv/...`，由主进程补充 `sid`/`SynoToken` 后转发到 `<服务器>/webapi/...`，渲染进程接触不到凭证。

## 说明

群晖没有公开完整的 Audio Station API 文档。本项目使用的接口来自社区实现（见设计文档），并在 DSM 7 上验证。如果群晖更新后接口有变化，请调整 `electron/synology.js`、`src/api.js` 与 `dev/mock-dsm.js`。

不支持 QuickConnect 中转，请填写 IP 或 DDNS 地址。

## 许可

[MIT](LICENSE)
```

- [ ] **Step 4: 更新 CHANGELOG**

在 `CHANGELOG.md` 顶部、旧版本段落之前加入：

```md
## 2.0.0

### 破坏性变更

- 后端由飞牛 fnOS 音乐整体替换为群晖 DSM Audio Station。
- 应用更名为“群晖音乐”，协议改为 `dsm://`，数据目录改为 `%APPDATA%/DSMusic`，旧版本配置不迁移。

### 新功能

- 群晖账号密码 + 两步验证登录，支持“记住此设备”免验证码。
- 会话过期使用 device token 静默续期。
- 资料库：专辑 / 艺人 / 歌曲 / 流派 / 播放列表 / 搜索 / 最近添加。
- 群晖封面接口与磁盘缓存、音频流 Range 拖动。

### 移除

- 歌词面板、全屏歌词、双语歌词、悬浮歌词窗口。
- 红心 / 喜欢的歌曲、歌单编辑、最近播放与播放历史上报。
```

- [ ] **Step 5: 更新 CLAUDE.md**

把 `CLAUDE.md` 的 Project 段改为：

```md
## Project

群晖音乐 (DSM Music) is an Electron + React 19 Windows desktop client for Synology DSM Audio Station, styled after Apple Music. It talks to the DSM Web API (`/webapi/entry.cgi`, `SYNO.AudioStation.*`). No TypeScript, no bundler aliases; UI copy and code comments are Chinese.
```

把架构段中所有 `fnm://` 改为 `dsm://`、`window.fn` 改为 `window.dsm`、`authx`/`music-token` 改为 `SYNO.API.Auth`/`sid`/`SynoToken`。

删除或改写这些过时段落：

- 歌词管线（`src/lyrics.js`）整段删除。
- 收藏写队列（`favoritesSettled`）整段删除。
- 悬浮歌词窗口、`lyricsGeometry.js`、`lyricsVisualSpec.json` 的引用删除。
- 测试结构中的 `lyrics.test.js`、`lyricsGeometry.test.js` 删除，加入 `synology.test.js`、`dsmClient.test.js`、`mock-dsm.test.js`。
- “Releases: bump package.json and CHANGELOG” 保留。

- [ ] **Step 6: 最终验证**

Run:

```bash
npm run check
npm run test:e2e
```

Expected: 两条命令都通过。

如果本机有 Chromium，运行 `npm run screenshots` 更新 `docs/screenshots/`；`player.jpg` 不应再出现歌词。该步骤失败时不要阻塞代码提交，在 PR 中注明截图未更新。

Run:

```bash
git grep -n "window\.fn\|FNM_USER_DATA\|fnm://\|authx\|music-token" -- src electron dev e2e test || true
git grep -n "lyrics\|Lyrics\|歌词" -- src electron dev e2e test || true
git grep -n "\bsid\b" -- src || true
```

Expected: 前两条无输出；第三条无输出（`sid` 只能在主进程）。

- [ ] **Step 7: 真实 NAS 手工验收**

按 spec 第 13 节逐项验证：

1. 2FA 登录与“记住设备”免 OTP。
2. 会话过期自动续期。
3. FLAC/MP3 播放、暂停、切歌、拖动进度。
4. 专辑 / 艺人 / 歌曲 / 流派 / 播放列表 / 搜索 / 封面正确。
5. 分页与排序正常。
6. 自签名 HTTPS 可用。

- [ ] **Step 8: 提交**

```bash
git add -A
git commit -m "docs: update product docs for Synology Audio Station"
```

---

## 计划自检

- **Spec 覆盖**：功能范围（Task 7-13）、改名（Task 4）、主进程代理（Task 5）、认证/OTP/续期（Task 5、8）、API 映射（Task 6）、封面与音频流（Task 5、6）、Mock/测试（Task 2、3、14）、文档与真实 NAS 验收（Task 15）。
- **无占位符**：每个代码步骤都有完整内容；删除类步骤给出精确文件与命令。
- **类型一致**：`coverId` 统一为 `album:<id>` / `artist:<id>` / `song:<id>`；`Song` 不再有 `favorite`/`bitDepth`；`state.sid/synotoken/did` 在 Task 3、5、6 中命名一致。
- **已知中途状态**：Task 5 完成时应用暂时不能登录，Task 6 接上；Task 9/10 完成时构建可能因页面引用未清理而失败，Task 11 统一修复并验证。
