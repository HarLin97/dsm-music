// MCP 资料库：以 Song.list 为唯一数据源，复用 shared/library.mjs 的映射、聚合与排序。
const { McpToolError } = require('./errors')

const PAGE = 500
const MAX_SONGS = 40000
const CACHE_TTL = 60_000
const LYRICS_MAX = 20000
const ADDITIONAL = 'song_tag,song_audio,song_rating'

let sharedPromise = null
function shared() {
  sharedPromise ||= import('../../shared/library.mjs')
  return sharedPromise
}

const stripSong = (song) => {
  const rest = { ...song }
  delete rest.path
  return rest
}

const pageOf = (list, { limit = 20, offset = 0 } = {}) => {
  const total = list.length
  const start = Math.max(0, Number(offset) || 0)
  const size = Math.max(1, Math.min(100, Number(limit) || 20))
  const items = list.slice(start, start + size)
  return { total, offset: start, limit: size, items, has_more: start + items.length < total }
}

function createLibrary({ dsm, now = Date.now }) {
  let cache = null
  let cacheAt = 0
  let inflight = null

  async function allSongs() {
    if (cache && now() - cacheAt < CACHE_TTL) return cache
    if (!inflight) {
      inflight = (async () => {
        const { mapSong } = await shared()
        const out = []
        for (let offset = 0; ; ) {
          const data = await dsm.call('SYNO.AudioStation.Song', 'list', {
            version: 3,
            params: { library: 'shared', additional: ADDITIONAL, offset, limit: PAGE },
          })
          const list = (data.songs || []).map(mapSong)
          out.push(...list)
          const total = Number(data.total) || 0
          if (!list.length || out.length >= total || offset >= MAX_SONGS) break
          offset += PAGE
        }
        cache = out.map(stripSong)
        cacheAt = now()
        return cache
      })().finally(() => { inflight = null })
    }
    return inflight
  }

  async function derived() {
    const { deriveAlbums, deriveArtists, deriveGenres, sortAlbums, collator } = await shared()
    const songs = await allSongs()
    return {
      songs,
      albums: sortAlbums(deriveAlbums(songs), 'name,asc'),
      artists: deriveArtists(songs).sort((a, b) => collator.compare(a.name, b.name)),
      genres: deriveGenres(songs).sort((a, b) => collator.compare(a.name, b.name)),
    }
  }

  async function listAlbums({ sort = 'name,asc', limit = 20, offset = 0 } = {}) {
    const { sortAlbums } = await shared()
    const list = sortAlbums((await derived()).albums, sort)
    const page = pageOf(list, { limit, offset })
    return { ...page, items: page.items }
  }

  async function listArtists({ limit = 20, offset = 0 } = {}) {
    return pageOf((await derived()).artists, { limit, offset })
  }

  async function listPlaylists() {
    const { mapPlaylist } = await shared()
    const data = await dsm.call('SYNO.AudioStation.Playlist', 'list', {
      version: 3,
      params: { offset: 0, limit: 200 },
    })
    return { items: (data.playlists || []).slice(0, 200).map(mapPlaylist) }
  }

  async function getAlbum(albumId) {
    const { songs, albums } = await derived()
    const album = albums.find((a) => a.id === albumId)
    if (!album) throw new McpToolError('专辑不存在')
    const tracks = songs
      .filter((s) => s.albumId === albumId)
      .sort((a, b) => (a.discNo - b.discNo) || (a.trackNo - b.trackNo))
      .slice(0, 500)
    return { ...album, songs: tracks }
  }

  async function getArtist(artistId) {
    const { deriveAlbums, sortAlbums } = await shared()
    const { songs, artists } = await derived()
    const artist = artists.find((a) => a.id === artistId)
    if (!artist) throw new McpToolError('艺人不存在')
    const albums = sortAlbums(deriveAlbums(songs.filter((s) => s.artistId === artistId)), 'name,asc')
    return { ...artist, albums }
  }

  async function getPlaylist(playlistId) {
    const { mapPlaylist, mapSong } = await shared()
    const data = await dsm.call('SYNO.AudioStation.Playlist', 'getinfo', {
      version: 3,
      params: { id: playlistId, additional: 'songs_song_tag,songs_song_audio,songs_song_rating' },
    })
    const pl = data.playlists?.[0]
    if (!pl) throw new McpToolError('歌单不存在')
    const songs = (pl.additional?.songs || []).slice(0, 500).map((s) => stripSong(mapSong(s)))
    return { ...mapPlaylist(pl), songs }
  }

  async function getSong(songId) {
    const song = (await allSongs()).find((s) => s.id === songId)
    if (!song) throw new McpToolError('歌曲不存在')
    return song
  }

  async function getSongs(songIds) {
    const byId = new Map((await allSongs()).map((s) => [s.id, s]))
    return songIds.map((id) => byId.get(id)).filter(Boolean)
  }

  async function getArtistSongs(artistId, size = 500) {
    return (await allSongs()).filter((s) => s.artistId === artistId).slice(0, size)
  }

  async function search(query, { type = 'all', limit = 20, offset = 0 } = {}) {
    const q = String(query || '').trim()
    if (!q) throw new McpToolError('查询不能为空')
    if (q.length > 200) throw new McpToolError('查询过长（最多 200 字符）')
    const lower = q.toLocaleLowerCase('zh-CN')
    const hit = (...values) => values.some((v) => String(v || '').toLocaleLowerCase('zh-CN').includes(lower))
    const { songs, albums, artists } = await derived()
    const out = {}
    if (type === 'all' || type === 'songs') {
      out.songs = pageOf(songs.filter((s) => hit(s.title, s.artist, s.album, s.genre)), { limit, offset })
    }
    if (type === 'all' || type === 'albums') {
      out.albums = pageOf(albums.filter((a) => hit(a.name, a.artist)), { limit, offset })
    }
    if (type === 'all' || type === 'artists') {
      out.artists = pageOf(artists.filter((a) => hit(a.name)), { limit, offset })
    }
    return out
  }

  async function getLyrics(songId) {
    const song = await getSong(songId)
    let text = ''
    try {
      const data = await dsm.call('SYNO.AudioStation.Lyrics', 'getlyrics', { version: 1, params: { id: song.id } })
      text = String(data.lyrics || '')
    } catch {}
    if (text.trim()) return { found: true, source: 'embedded', text: text.slice(0, LYRICS_MAX) }
    try {
      const data = await dsm.call('SYNO.AudioStation.LyricsSearch', 'searchlyrics', {
        version: 1,
        params: { title: song.title, artist: song.artist, limit: 1, additional: 'full_lyrics' },
      })
      text = String(data.lyrics?.[0]?.additional?.full_lyrics || '')
    } catch {}
    if (text.trim()) return { found: true, source: 'search', text: text.slice(0, LYRICS_MAX) }
    return { found: false, source: 'none', text: '' }
  }

  return {
    allSongs,
    derived,
    listAlbums,
    listArtists,
    listPlaylists,
    getAlbum,
    getArtist,
    getPlaylist,
    getSong,
    getSongs,
    getArtistSongs,
    search,
    getLyrics,
    clearCache: () => { cache = null; cacheAt = 0; inflight = null },
  }
}

module.exports = { createLibrary }
