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
    const msg = json && json.error && json.error.msg
    throw new ApiError(msg || errorText(code), code)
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

const cache = new Map()
function cached(key, ttl, fn) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.t < ttl) return hit.p
  const p = fn().catch((e) => { cache.delete(key); throw e })
  cache.set(key, { t: Date.now(), p })
  return p
}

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

  artists: async () => cached('artists', 60_000, () => fetchAll('SYNO.AudioStation.Artist', 'list', {}, mapArtist, 'artists', undefined, 1)),
  genres: async () => listOf(await call('SYNO.AudioStation.Genre', 'list', { version: 1, query: { offset: 0, limit: 500 } }), 'genres', mapGenre),

  playlists: async () => cached('playlists', 30_000, async () => listOf(await call('SYNO.AudioStation.Playlist', 'list', { version: 2, query: { offset: 0, limit: 200 } }), 'playlists', mapPlaylist)),
  playlistSongs: async (id, size = 500) => listOf(await call('SYNO.AudioStation.Song', 'list', { version: 3, query: { playlist: id, library: 'shared', additional: ADDITIONAL, offset: 0, limit: size } }), 'songs', mapSong),
  playlistCover: (id) => cached('plcover:' + id, 120_000, async () => (await api.playlistSongs(id, 6)).find((x) => x.coverId)?.coverId || ''),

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
export function invalidate(prefix = '') {
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k)
}
export const clearCache = () => cache.clear()
