// 资料库纯逻辑：DTO 映射、合成 ID、聚合、排序与 DSM 错误文案。
// 渲染进程（src/api.js）与主进程 MCP 服务共用，不能引用 window/document/fetch。
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d)
const str = (v, d = '') => (v === undefined || v === null ? d : String(v))
const tagOf = (j) => (j && j.additional && j.additional.song_tag) || (j && j.song_tag) || {}
const audioOf = (j) => (j && j.additional && j.additional.song_audio) || (j && j.song_audio) || {}
const ratingOf = (j) => Math.max(0, Math.min(5, num(j && j.additional && j.additional.song_rating && j.additional.song_rating.rating)))

// 不同群晖版本的 duration 可能是秒或毫秒，bitrate 可能是 bps 或 kbps
const seconds = (v) => { const n = +v; return Number.isFinite(n) && n > 0 ? (n > 10000 ? n / 1000 : n) : 0 }
const kbps = (v) => { const n = +v; return Number.isFinite(n) && n > 0 ? (n > 10000 ? Math.round(n / 1000) : Math.round(n)) : 0 }

// 稳定、URL 安全的合成 ID（base64url）
const encodeId = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(String(s))))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
export const decodeId = (value) => {
  let s = String(value).replace(/-/g, '+').replace(/_/g, '/')
  s += '='.repeat((4 - (s.length % 4)) % 4)
  return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)))
}
export const albumIdOf = (artist, album) => 'al_' + encodeId(`${artist}\u0000${album}`)
export const artistIdOf = (name) => 'ar_' + encodeId(name)
export const genreIdOf = (name) => 'gr_' + encodeId(name)

export function mapSong(j) {
  const tag = tagOf(j), audio = audioOf(j)
  const rating = ratingOf(j)
  const ext = str(j.path).includes('.') ? str(j.path).split('.').pop().toUpperCase() : ''
  const id = str(j.id)
  const artistName = str(tag.artist || tag.album_artist || j.artist, '未知歌手')
  const albumArtist = str(tag.album_artist || tag.artist || j.artist, artistName)
  const albumName = str(tag.album || j.album)
  return {
    id,
    path: str(j.path),
    title: str(j.title, '未知歌曲'),
    artist: artistName,
    artistId: artistIdOf(artistName),
    albumArtist,
    albumArtistId: artistIdOf(albumArtist),
    album: albumName,
    albumId: albumName ? albumIdOf(albumArtist, albumName) : '',
    coverId: id ? `song:${id}` : '',
    duration: seconds(tag.duration ?? j.duration ?? audio.duration),
    codec: (str(audio.codec) || ext).toUpperCase(),
    bitrate: kbps(audio.bitrate),
    sampleRate: num(audio.frequency ?? audio.sample_rate),
    year: num(tag.year),
    trackNo: num(tag.track ?? tag.track_number),
    discNo: num(tag.disc ?? tag.disc_number),
    genre: str(tag.genre || j.genre),
    composer: str(tag.composer),
    rating,
    favorite: rating === 5,
  }
}

// 标签编辑器保存成功后，把 TagLib 返回的标签转换成资料库歌曲字段，
// 避免为了即时刷新再拉一遍 Song.list（NAS 索引也可能稍有延迟）。
export function songPatchFromTag(song, tag = {}) {
  const artist = str(tag.artist || tag.album_artist || song?.artist) || song?.artist || '未知歌手'
  const albumArtist = str(tag.album_artist || tag.artist || artist) || artist
  const album = str(tag.album)
  return {
    title: str(tag.title) || song?.title || '未知歌曲',
    artist,
    artistId: artistIdOf(artist),
    albumArtist,
    albumArtistId: artistIdOf(albumArtist),
    album,
    albumId: album ? albumIdOf(albumArtist, album) : '',
    composer: str(tag.composer),
    genre: str(tag.genre),
    year: num(tag.year),
    trackNo: num(tag.track),
    discNo: num(tag.disc),
  }
}

export const mapAlbum = (j) => {
  const name = str(j.name || j.album, '未知专辑')
  const artist = str(j.album_artist || j.display_artist || j.artist, '未知歌手')
  return {
    id: albumIdOf(artist, name),
    name,
    artist,
    artistId: artistIdOf(artist),
    coverId: str(j.coverId),
    year: num(j.year),
    trackCount: num(j.song_count ?? j.track_count),
  }
}

export const mapArtist = (j) => {
  const name = str(j.name, '未知歌手')
  return {
    id: artistIdOf(name),
    name,
    coverId: str(j.coverId),
    albumCount: num(j.album_count),
    trackCount: num(j.song_count ?? j.track_count),
  }
}

export const mapPlaylist = (j) => ({
  id: str(j.id),
  name: str(j.name, '未命名歌单'),
  trackCount: num(j.song_count ?? j.track_count),
  coverId: '',
})

export const mapGenre = (j) => {
  const name = str(j.name)
  return { id: genreIdOf(name), name, trackCount: num(j.song_count ?? j.track_count) }
}

export const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export function deriveAlbums(songs) {
  const map = new Map()
  for (const s of songs) {
    if (!s.albumId) continue
    let a = map.get(s.albumId)
    if (!a) {
      a = {
        id: s.albumId,
        name: s.album,
        artist: s.albumArtist || s.artist,
        artistId: s.albumArtistId || s.artistId,
        coverId: s.coverId,
        year: s.year,
        trackCount: 0,
      }
      map.set(s.albumId, a)
    }
    a.trackCount++
    if (!a.coverId) a.coverId = s.coverId
  }
  return [...map.values()]
}

export function deriveArtists(songs) {
  const map = new Map()
  for (const s of songs) {
    if (!s.artistId) continue
    let a = map.get(s.artistId)
    if (!a) {
      a = { id: s.artistId, name: s.artist, coverId: s.coverId, albumCount: 0, trackCount: 0, _albums: new Set() }
      map.set(s.artistId, a)
    }
    a.trackCount++
    if (s.albumId) a._albums.add(s.albumId)
    if (!a.coverId) a.coverId = s.coverId
  }
  for (const a of map.values()) {
    a.albumCount = a._albums.size
    delete a._albums
  }
  return [...map.values()]
}

export function deriveGenres(songs) {
  const map = new Map()
  for (const s of songs) {
    if (!s.genre) continue
    let g = map.get(s.genre)
    if (!g) {
      g = { id: genreIdOf(s.genre), name: s.genre, trackCount: 0 }
      map.set(s.genre, g)
    }
    g.trackCount++
  }
  return [...map.values()]
}

export function sortAlbums(list, sort = 'name,asc') {
  const [field, dir] = String(sort || '').split(',')
  const out = [...list]
  if (field === 'newTrackAddedAt' || field === 'time') {
    out.sort((a, b) => (b.year || 0) - (a.year || 0) || collator.compare(a.name, b.name))
  } else if (field === 'artist') {
    out.sort((a, b) => collator.compare(a.artist, b.artist) || collator.compare(a.name, b.name))
  } else {
    out.sort((a, b) => collator.compare(a.name, b.name))
  }
  if (dir === 'desc' && field !== 'newTrackAddedAt' && field !== 'time') out.reverse()
  return out
}

export function dsmErrorText(code) {
  return {
    400: '账号或密码错误',
    401: '账号已被停用',
    402: '没有访问权限',
    403: '需要两步验证码',
    404: '两步验证码错误',
    405: '操作不被允许',
    406: '需要两步验证码',
    105: '没有权限（请检查 Audio Station 权限）',
    106: '会话已过期',
    107: '会话已在别处登录',
    119: '会话已失效',
  }[code] || `请求失败（${code || '未知错误'}）`
}
