// 群晖 Audio Station API 封装。所有 JSON 请求发往 dsm://srv，主进程负责 sid/SynoToken。
//
// 真实 DSM 的 Album/Artist 列表只返回名字，不返回稳定 ID，也没有 Album.getinfo；
// 因此资料库以 Song.list 为唯一数据源，在客户端聚合专辑 / 艺人 / 流派。
// ID 使用 base64url 编码的名字组合，保证路由和跨页面链接稳定。

import {
  mapSong,
  songPatchFromTag,
  mapAlbum,
  mapArtist,
  mapPlaylist,
  mapGenre,
  decodeId,
  deriveAlbums,
  deriveArtists,
  deriveGenres,
  sortAlbums,
  collator as coll,
  dsmErrorText,
} from '../shared/library.mjs'

// 纯映射 / 聚合逻辑放在 shared/library.mjs，渲染层与主进程 MCP 共用。
export { mapSong, songPatchFromTag, mapAlbum, mapArtist, mapPlaylist, mapGenre }
const BASE = 'dsm://srv'
const SESSION_CODES = new Set([106, 107, 119])
const LIMIT = 500
const REQUEST_TIMEOUT = 20000
const CACHE_TTL = 60_000

export class ApiError extends Error {
  constructor(msg, code) { super(msg); this.code = code }
}

const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d)
const str = (v, d = '') => (v === undefined || v === null ? d : String(v))

// ---------- 请求 ----------
async function raw(api, method, { version = 1, query, httpMethod = 'GET', timeout = REQUEST_TIMEOUT } = {}) {
  const url = new URL(BASE + '/webapi/entry.cgi')
  url.searchParams.set('api', api)
  url.searchParams.set('version', String(version))
  url.searchParams.set('method', method)
  const params = query || {}
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && (v !== '' || k === 'songs')) url.searchParams.set(k, String(v))
  }
  const body = httpMethod === 'POST'
    ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString()
    : undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  let json
  try {
    const res = await fetch(url, {
      method: httpMethod,
      headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
      body,
      signal: controller.signal,
    })
    try { json = await res.json() } catch { throw new ApiError(`服务器响应异常（HTTP ${res.status}）`, res.status) }
  } catch (e) {
    if (e.name === 'AbortError') throw new ApiError('请求超时，请检查网络', -1)
    throw e
  } finally {
    clearTimeout(timer)
  }
  if (!json || json.success === false) {
    const code = json && json.error && json.error.code
    const msg = json && json.error && json.error.msg
    throw new ApiError(msg || dsmErrorText(code), code)
  }
  return json.data || {}
}

let reloginPromise = null
// token 失效时静默重登一次，并发请求共享同一次重登。封面等非 JSON 请求也走这里。
export function reloginOnce() {
  reloginPromise ||= window.dsm.relogin().finally(() => { reloginPromise = null })
  return reloginPromise
}
async function call(api, method, opts) {
  try {
    return await raw(api, method, opts)
  } catch (e) {
    if (!SESSION_CODES.has(Number(e.code))) throw e
    const r = await reloginOnce()
    if (!r.ok) {
      window.dispatchEvent(new CustomEvent('dsm:auth-lost'))
      throw new ApiError('登录已失效，请重新登录', e.code)
    }
    return raw(api, method, opts)
  }
}


const ADDITIONAL = 'song_tag,song_audio,song_rating'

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

// ---------- 资料库缓存（以歌曲为唯一数据源） ----------
let songsCache = null
let songsAt = 0
let songsPromise = null

async function fetchSongs(onPage) {
  return fetchAll('SYNO.AudioStation.Song', 'list', { library: 'shared', additional: ADDITIONAL }, mapSong, 'songs', onPage, 3)
}

async function allSongs() {
  if (songsCache && Date.now() - songsAt < CACHE_TTL) return songsCache
  if (!songsPromise) {
    songsPromise = fetchSongs().then((list) => {
      songsCache = list
      songsAt = Date.now()
      return list
    }).finally(() => { songsPromise = null })
  }
  return songsPromise
}

// ---------- 小缓存（歌单） ----------
const cache = new Map()
function cached(key, ttl, fn) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.t < ttl) return hit.p
  const p = fn().catch((e) => { cache.delete(key); throw e })
  cache.set(key, { t: Date.now(), p })
  return p
}

// ---------- 喜欢（映射到 Audio Station 五星评分） ----------
function patchSongRating(id, rating) {
  if (!songsCache) return
  const song = songsCache.find((s) => s.id === id)
  if (song) {
    song.rating = rating
    song.favorite = rating === 5
    songsAt = Date.now() // 乐观更新后延长缓存有效期，避免事件触发的 reload 在 POST 完成前重新拉取旧数据
  }
}

// ---------- 公开接口 ----------
export const api = {
  albums: async (sort = 'name,asc', onPage) => {
    const list = sortAlbums(deriveAlbums(await allSongs()), sort)
    onPage?.(list, list.length)
    return list
  },
  albumsPage: async (size, sort = 'name,asc') => sortAlbums(deriveAlbums(await allSongs()), sort).slice(0, size),
  album: async (id) => deriveAlbums(await allSongs()).find((a) => a.id === id) || null,
  albumSongs: async (id) => (await allSongs())
    .filter((s) => s.albumId === id)
    .sort((a, b) => (a.discNo - b.discNo) || (a.trackNo - b.trackNo)),
  artistAlbums: async (id) => sortAlbums(deriveAlbums((await allSongs()).filter((s) => s.artistId === id)), 'name,asc'),

  songs: async (onPage) => {
    if (songsCache && Date.now() - songsAt < CACHE_TTL) {
      onPage?.(songsCache, songsCache.length)
      return songsCache
    }
    if (!songsPromise) {
      songsPromise = fetchSongs((list, total) => onPage?.(list, total)).then((list) => {
        songsCache = list
        songsAt = Date.now()
        return list
      }).finally(() => { songsPromise = null })
    }
    return songsPromise
  },
  artistSongs: async (id, size = 300) => (await allSongs()).filter((s) => s.artistId === id).slice(0, size),
  genreSongs: async (id, name) => {
    const genre = String(id).startsWith('gr_') ? decodeId(String(id).slice(3)) : (name || id)
    return (await allSongs()).filter((s) => s.genre === genre)
  },

  favorites: async () => (await allSongs()).filter((s) => s.favorite),

  setFavorite: async (id, on) => {
    const prev = songsCache?.find((s) => s.id === id)?.rating ?? 0
    const rating = on ? 5 : 0
    patchSongRating(id, rating)
    try {
      await call('SYNO.AudioStation.Song', 'setrating', {
        version: 3,
        httpMethod: 'POST',
        query: { id, rating },
      })
    } catch (e) {
      patchSongRating(id, prev)
      throw e
    }
  },

  artists: async () => deriveArtists(await allSongs()).sort((a, b) => coll.compare(a.name, b.name)),
  genres: async () => deriveGenres(await allSongs()).sort((a, b) => coll.compare(a.name, b.name)),

  // NAS 歌词：getlyrics 读内嵌/已保存歌词；searchlyrics 走 NAS 歌词插件。
  // 两者分开暴露，src/lyrics.js 才能并发请求并给慢接口设置更短的上限。
  lyricsEmbedded: async (song) => {
    const id = str(song?.id)
    if (!id) return ''
    const d = await call('SYNO.AudioStation.Lyrics', 'getlyrics', {
      version: 1,
      query: { id },
      timeout: 4000,
    })
    return str(d.lyrics)
  },
  lyricsSearch: async (song) => {
    const d = await call('SYNO.AudioStation.LyricsSearch', 'searchlyrics', {
      version: 1,
      query: { title: str(song?.title), artist: str(song?.artist), limit: 1, additional: 'full_lyrics' },
      timeout: 5000,
    })
    return str(d.lyrics?.[0]?.additional?.full_lyrics)
  },
  // 兼容旧调用：按“内嵌 → 插件搜索”顺序取 NAS 歌词。
  lyrics: async (song) => {
    try {
      const text = await api.lyricsEmbedded(song)
      if (text.trim()) return text
    } catch {}
    try { return await api.lyricsSearch(song) } catch { return '' }
  },

  playlists: async () => cached('playlists', 30_000, async () =>
    listOf(await call('SYNO.AudioStation.Playlist', 'list', { version: 3, query: { offset: 0, limit: 200 } }), 'playlists', mapPlaylist)),
  // getinfo 同时返回歌单名与歌曲；海报墙直接取名字，不必再查只返回前 200 个的 Playlist.list
  playlistData: async (id, size = Infinity) => {
    const d = await call('SYNO.AudioStation.Playlist', 'getinfo', {
      version: 3,
      query: { id, additional: 'songs_song_tag,songs_song_audio,songs_song_rating' },
    })
    const pl = d.playlists?.[0]
    return {
      name: str(pl?.name),
      songs: (pl?.additional?.songs || []).slice(0, size).map(mapSong),
    }
  },
  playlistSongs: async (id, size = 500) => (await api.playlistData(id, size)).songs,
  playlistCover: (id) => cached('plcover:' + id, 120_000, async () =>
    (await api.playlistSongs(id, 6)).find((x) => x.coverId)?.coverId || ''),

  createPlaylist: async (name) => {
    const d = await call('SYNO.AudioStation.Playlist', 'create', { version: 3, httpMethod: 'POST', query: { name, library: 'shared' } })
    invalidate('playlists')
    return str(d.id)
  },
  renamePlaylist: async (id, name) => {
    await call('SYNO.AudioStation.Playlist', 'rename', { version: 3, httpMethod: 'POST', query: { id, new_name: name } })
    invalidate('playlists')
  },
  deletePlaylist: async (id) => {
    await call('SYNO.AudioStation.Playlist', 'delete', { version: 3, httpMethod: 'POST', query: { id } })
    invalidate('playlists')
    invalidate('plcover:' + id)
  },
  addToPlaylist: async (id, songIds) => {
    await call('SYNO.AudioStation.Playlist', 'updatesongs', {
      version: 3,
      httpMethod: 'POST',
      query: { id, offset: -1, limit: 0, songs: songIds.join(',') },
    })
    invalidate('playlists')
    invalidate('plcover:' + id)
  },
  removeFromPlaylist: async (id, songIds) => {
    const songs = await api.playlistSongs(id, Infinity)
    const drop = new Set(songIds)
    const keep = songs.filter((s) => !drop.has(s.id)).map((s) => s.id)
    await call('SYNO.AudioStation.Playlist', 'updatesongs', {
      version: 3,
      httpMethod: 'POST',
      query: { id, offset: 0, limit: songs.length, songs: keep.join(',') },
    })
    invalidate('playlists')
    invalidate('plcover:' + id)
  },
  reorderPlaylist: async (id, songIds) => {
    await call('SYNO.AudioStation.Playlist', 'updatesongs', {
      version: 3,
      httpMethod: 'POST',
      query: { id, offset: 0, limit: songIds.length, songs: songIds.join(',') },
    })
    invalidate('playlists')
    invalidate('plcover:' + id)
  },

  search: async (q) => {
    const k = String(q || '').toLowerCase().trim()
    if (!k) return { songs: [], albums: [], artists: [] }
    const songs = await allSongs()
    const hit = (...vals) => vals.some((v) => String(v || '').toLowerCase().includes(k))
    return {
      songs: songs.filter((s) => hit(s.title, s.artist, s.album)).slice(0, 30),
      albums: sortAlbums(deriveAlbums(songs), 'name,asc').filter((a) => hit(a.name, a.artist)).slice(0, 20),
      artists: deriveArtists(songs).filter((a) => hit(a.name)).slice(0, 20).sort((a, b) => coll.compare(a.name, b.name)),
    }
  },
}

// ---------- 资源地址 ----------
const SIZE = (px) => (px <= 160 ? 'small' : px <= 600 ? 'medium' : px <= 1024 ? 'large' : 'original')

// 真实 Audio Station 只有 getsongcover/getfoldercover/getcover；
// 我们的 album/artist 封面都取所属歌曲的 coverId（song:<id>）。
export const coverUrl = (coverId, size) => {
  const s = String(coverId || '')
  if (!s.startsWith('song:')) return ''
  const id = s.slice(5)
  if (!id) return ''
  const u = new URL(BASE + '/webapi/entry.cgi')
  u.searchParams.set('api', 'SYNO.AudioStation.Cover')
  u.searchParams.set('version', '1')
  u.searchParams.set('method', 'getsongcover')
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

// ---------- 缓存失效 ----------
export function invalidate(prefix = '') {
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k)
  if (!prefix) {
    songsCache = null
    songsAt = 0
    songsPromise = null
  }
}
export const clearCache = () => {
  cache.clear()
  songsCache = null
  songsAt = 0
  songsPromise = null
}
