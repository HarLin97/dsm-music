// 群晖 DSM / Audio Station 模拟服务器（开发与 e2e）
// 启动：npm run mock  →  地址填 127.0.0.1:5666，账号 demo，密码 demo，OTP 123456（设置 MOCK_REQUIRE_OTP=1 时）
// 调试接口：GET /__mock/covers 返回封面请求日志（DELETE 清空）；GET /__mock/expire 清空所有 sid，模拟会话过期
// MOCK_SHOWCASE=1 使用虚构的展示数据
const http = require('http')
const crypto = require('crypto')

const DEFAULT_PORT = +process.env.PORT || 5666
const DEFAULT_OTP = process.env.MOCK_OTP || '123456'

const GENRES = ['流行', '摇滚', '民谣', 'R&B', '电子', '古典']
const hash = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7)
const idSuffix = (id) => {
  const m = /(\d+)$/.exec(String(id))
  return m ? +m[1] : 0
}

function buildData(showcase, playlistSongCount = 0) {
  const artistNames = showcase
    ? ['北岸', '白昼航线', '苏木', '鲸落', '南风知意', '纸月亮']
    : ['周杰伦', '林俊杰', '陈奕迅', '邓紫棋', '五月天', '李荣浩']
  const words = showcase
    ? ['晚风邮差', '海边的信', '夏夜漫游', '一万光年', '旧城往事', '山间来信', '慢一点', '月光航线', '落日飞行', '人海', '晴朗', '城市边缘']
    : ['夜曲', '晴天', '稻香', '七里香', '星空', '海阔天空', '光年之外', '浮夸', '十年', '后来', '告白气球', '最长的电影']
  const artists = artistNames.map((name, i) => ({ id: `artist_${i}`, name, cover: `artist_${i}` }))
  const albums = []
  const tracks = []
  let n = 0
  artists.forEach((ar, ai) => {
    const count = 2 + (ai % 3)
    for (let k = 0; k < count; k++) {
      const album = {
        id: `album_${albums.length}`,
        name: words[(ai * 3 + k * 5) % words.length] + (k ? ' ' + (k + 1) : ''),
        artist: ar.name,
        artist_id: ar.id,
        year: 2005 + ((ai + k * 3) % 19),
        cover: `album_${albums.length}`,
      }
      albums.push(album)
      const tc = 8 + ((ai + k) % 5)
      for (let t = 0; t < tc; t++) {
        const title = words[(ai * 7 + k * 3 + t * 11) % words.length] + (t >= 6 ? ' (Live)' : '')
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
          rating: 0,
        })
      }
      album.song_count = tc
      ar.album_count = (ar.album_count || 0) + 1
    }
    ar.song_count = tracks.filter((t) => t.artist_id === ar.id).length
  })
  const wallSongIds = []
  if (playlistSongCount > 0) {
    const artist = { id: 'artist_wall', name: '海报墙测试艺人', cover: 'artist_wall', album_count: 1, song_count: playlistSongCount + 4 }
    const album = { id: 'album_wall', name: '海报墙测试专辑', artist: artist.name, artist_id: artist.id, year: 2026, cover: 'album_wall', song_count: playlistSongCount + 4 }
    artists.push(artist)
    albums.push(album)
    for (let i = 0; i < playlistSongCount + 4; i++) {
      const id = i === 0 ? 'wall_missing_0' : `wall_${i}`
      const title = `海报墙歌曲 ${String(i + 1).padStart(3, '0')}`
      tracks.push({
        id,
        title,
        path: `/music/${artist.name}/${album.name}/${i + 1} ${title}.flac`,
        album: album.name,
        album_id: album.id,
        artist: artist.name,
        artist_id: artist.id,
        genre: GENRES[i % GENRES.length],
        year: album.year,
        track: i + 1,
        disc: 1,
        duration: 180,
        codec: i % 2 ? 'mp3' : 'flac',
        bitrate: i % 2 ? 320 : 920,
        frequency: i % 2 ? 44100 : 96000,
        rating: 0,
      })
      if (i < playlistSongCount) wallSongIds.push(id)
    }
  }
  const genres = GENRES.map((name, i) => ({ id: `genre_${i}`, name, song_count: tracks.filter((t) => t.genre === name).length }))
  const pickSong = (i) => wallSongIds[Math.min(i, wallSongIds.length - 1)]
  const playlists = playlistSongCount > 0
    ? [
        { id: 'playlist_1', name: '长列表海报墙', song_ids: wallSongIds, library: 'shared' },
        { id: 'playlist_fallback', name: '无封面海报墙', song_ids: [pickSong(0), pickSong(1), pickSong(2)], library: 'shared' },
        { id: 'playlist_repeat', name: '重复歌曲海报墙', song_ids: [pickSong(1), pickSong(2), pickSong(1), pickSong(500)], library: 'shared' },
        { id: 'playlist_empty', name: '空海报墙', song_ids: [], library: 'shared' },
      ]
    : [
        { id: 'playlist_1', name: showcase ? '周末的清晨' : '通勤路上', song_ids: tracks.slice(0, 12).map((t) => t.id), library: 'shared' },
        { id: 'playlist_2', name: showcase ? '深夜的公路' : '深夜单曲循环', song_ids: tracks.slice(30, 40).map((t) => t.id), library: 'shared' },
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

function cover(id, showcase) {
  if (showcase) return showcaseCover(id)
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

function createMockServer({ requireOtp = false, otp = DEFAULT_OTP, showcase = false, playlistSongCount = 0, favoriteFailureIds = [] } = {}) {
  const data = buildData(showcase, Math.max(0, Number(playlistSongCount) || 0))
  const favoriteFailures = new Set(favoriteFailureIds)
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
  // 登录凭据走 POST 表单体，这里读完整个请求体再解析
  const readForm = (req) => new Promise((resolve) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => resolve(new URLSearchParams(b)))
  })
  function authOk(req, q) { return sessions.has(sidOf(req, q)) }

  function page(q, list, key, map) {
    const offset = Math.max(0, +q.get('offset') || 0)
    const limit = Math.max(1, Math.min(1000, +q.get('limit') || 500))
    return ok({ offset, total: list.length, [key]: list.slice(offset, offset + limit).map(map) })
  }

  function sendRangeError(res, length) {
    res.writeHead(416, { 'content-range': `bytes */${length}`, 'accept-ranges': 'bytes' })
    res.end()
  }

  const songJson = (t) => ({
    id: t.id,
    title: t.title,
    path: t.path,
    type: 'file',
    additional: {
      song_tag: { album: t.album, album_id: t.album_id, artist: t.artist, artist_id: t.artist_id, album_artist: t.album_artist || t.artist, composer: t.composer || '', genre: t.genre, year: t.year, track: t.track, disc: t.disc, duration: t.duration },
      song_audio: { codec: t.codec, bitrate: t.bitrate, frequency: t.frequency },
      song_rating: { rating: t.rating || 0 },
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
    if (sortBy === 'time') out = [...out].sort((a, b) => idSuffix(b.id) - idSuffix(a.id))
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
        'SYNO.AudioStation.Lyrics': { path: 'entry.cgi', minVersion: 1, maxVersion: 2 },
        'SYNO.AudioStation.LyricsSearch': { path: 'entry.cgi', minVersion: 1, maxVersion: 2 },
      }))
    }

    if (u.pathname === '/webapi/auth.cgi') {
      if (api !== 'SYNO.API.Auth') return json(res, fail(101))
      const form = req.method === 'POST' ? await readForm(req) : q
      const get = (k) => form.get(k)
      if (method === 'logout') { sessions.delete(sidOf(req, q) || get('_sid') || ''); return json(res, ok({})) }
      if (method !== 'login') return json(res, fail(101))
      if (get('account') !== 'demo' || get('passwd') !== 'demo') return json(res, fail(400))
      const did = get('device_id')
      const trusted = did && devices.has(did)
      if (requireOtp && !trusted) {
        const code = get('otp_code')
        if (!code) return json(res, fail(406))
        if (code !== otp) return json(res, fail(404))
      }
      const sid = 'sid_' + crypto.randomBytes(8).toString('hex')
      sessions.add(sid)
      const out = { sid, synotoken: 'synotoken_' + sid }
      if (get('enable_device_token') === 'yes') {
        const d = 'did_' + crypto.randomBytes(8).toString('hex')
        devices.add(d)
        out.did = d
      }
      return json(res, ok(out))
    }

    if (u.pathname === '/webman/3rdparty/AudioStation/tagEditorUI/tag_editor.cgi') {
      if (!authOk(req, q)) return json(res, fail(119))
      const form = await readForm(req)
      const action = form.get('action')
      const tagFile = (t) => ({
        path: t.path, title: t.title, artist: t.artist, album: t.album, album_artist: t.album_artist || t.artist,
        composer: t.composer || '', genre: t.genre || '', year: t.year || 0, track: t.track || 0, disc: t.disc || 0,
      })
      if (action === 'load') {
        let infos = []
        try { infos = JSON.parse(form.get('audioInfos') || '[]') } catch {}
        const files = infos.map((x) => data.tracks.find((t) => t.path === x.path)).filter(Boolean)
        return json(res, {
          success: true,
          files: files.map(tagFile),
          lyrics: files[0]?.lyrics || '',
          read_fail_count: infos.length - files.length,
        })
      }
      if (action === 'apply') {
        let items = []
        try { items = JSON.parse(form.get('data') || '[]') } catch {}
        const files = []
        const write_fail_files = []
        for (const item of items) {
          const path = item.audioInfos?.[0]?.path
          const t = data.tracks.find((x) => x.path === path)
          if (!t) { write_fail_files.push(path); continue }
          for (const k of ['title', 'artist', 'album', 'composer', 'genre', 'lyrics']) {
            if (item[k] !== undefined) t[k] = String(item[k])
          }
          if (item.album_artist !== undefined) t.album_artist = String(item.album_artist)
          for (const k of ['year', 'track', 'disc']) if (item[k] !== undefined) t[k] = Number(item[k]) || 0
          files.push(tagFile(t))
        }
        return json(res, { success: true, files, write_fail_files, read_fail_count: 0 })
      }
      return json(res, { success: false, error: 'error_invalid_action' })
    }

    if (!authOk(req, q)) return json(res, fail(119))

    if (api === 'SYNO.AudioStation.Cover') {
      const id = q.get('id') || ''
      coverLog.push(`${method}:${id}@${q.get('size') || ''}`)
      if (id === 'wall_missing_0') {
        res.writeHead(404, { 'cache-control': 'no-store' })
        return res.end()
      }
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' })
      return res.end(cover(id, showcase))
    }

    if (api === 'SYNO.AudioStation.Stream' && method === 'stream') {
      const t = data.tracks.find((x) => x.id === q.get('id'))
      if (!t) return json(res, fail(404), 404)
      if (!wavCache.has(t.id)) wavCache.set(t.id, wav(t))
      const buf = wavCache.get(t.id)
      const range = /^bytes=(\d*)-(\d*)$/.exec((req.headers.range || '').trim())
      if (range) {
        const rawStart = range[1], rawEnd = range[2]
        if (rawStart === '' && rawEnd === '') return sendRangeError(res, buf.length)
        if (rawStart === '') {
          const suffix = +rawEnd
          if (suffix <= 0) return sendRangeError(res, buf.length)
          const s = Math.max(0, buf.length - suffix)
          res.writeHead(206, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-range': `bytes ${s}-${buf.length - 1}/${buf.length}`, 'content-length': buf.length - s })
          return res.end(buf.subarray(s))
        }
        const s = Math.min(+rawStart, buf.length)
        const e = rawEnd === '' ? buf.length - 1 : Math.min(+rawEnd, buf.length - 1)
        if (s > e) return sendRangeError(res, buf.length)
        res.writeHead(206, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-range': `bytes ${s}-${e}/${buf.length}`, 'content-length': e - s + 1 })
        return res.end(buf.subarray(s, e + 1))
      }
      res.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': buf.length })
      return res.end(buf)
    }

    if (api === 'SYNO.AudioStation.Lyrics') {
      const t = data.tracks.find((x) => x.id === q.get('id')) || data.tracks[0]
      const lyrics = t
        ? [0, 1, 2, 3, 4].map((i) => `[00:0${i + 1}.00]${t.title} · 第 ${i + 1} 句测试歌词`).join('\n')
        : ''
      return json(res, ok({ lyrics }))
    }
    if (api === 'SYNO.AudioStation.LyricsSearch') return json(res, ok({ lyrics: [] }))

    if (api === 'SYNO.AudioStation.Song') {
      if (method === 'setrating') {
        const t = data.tracks.find((x) => x.id === q.get('id'))
        if (!t) return json(res, fail(404))
        if (favoriteFailures.has(t.id)) return json(res, { success: false, error: { code: 599, msg: 'forced favorite failure' } })
        t.rating = Math.max(0, Math.min(5, +q.get('rating') || 0))
        return json(res, ok({}))
      }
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
      if (sortBy === 'time') list = [...list].sort((a, b) => idSuffix(b.id) - idSuffix(a.id))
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
      if (method === 'create') {
        const p = {
          id: 'playlist_' + Date.now(),
          name: q.get('name') || '未命名歌单',
          library: q.get('library') || 'shared',
          song_ids: String(q.get('songs') || '').split(',').filter(Boolean),
        }
        data.playlists.push(p)
        return json(res, ok({ id: p.id }))
      }
      if (method === 'delete') {
        const i = data.playlists.findIndex((x) => x.id === q.get('id'))
        if (i >= 0) data.playlists.splice(i, 1)
        return json(res, ok({ errors: [] }))
      }
      if (method === 'rename') {
        const p = data.playlists.find((x) => x.id === q.get('id'))
        if (p) p.name = q.get('new_name') || q.get('name') || p.name
        return json(res, ok({}))
      }
      if (method === 'updatesongs') {
        const p = data.playlists.find((x) => x.id === q.get('id'))
        if (!p) return json(res, fail(412))
        const ids = String(q.get('songs') || '').split(',').filter(Boolean)
        const offset = +q.get('offset')
        const limit = +q.get('limit')
        if (offset === -1) p.song_ids.push(...ids)
        else p.song_ids = [...p.song_ids.slice(0, offset), ...ids, ...p.song_ids.slice(offset + (Number.isFinite(limit) ? limit : 0))]
        return json(res, ok({}))
      }
      if (method === 'getinfo') {
        const p = data.playlists.find((x) => x.id === q.get('id'))
        if (!p) return json(res, fail(412))
        const songs = p.song_ids.map((id) => data.tracks.find((t) => t.id === id)).filter(Boolean).map(songJson)
        return json(res, ok({ playlists: [{ ...playlistJson(p), additional: { songs, songs_total: songs.length } }] }))
      }
      return json(res, page(q, data.playlists, 'playlists', playlistJson))
    }

    json(res, fail(101))
  })

  return {
    server,
    start(port = DEFAULT_PORT) {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err)
        server.once('error', onError)
        try {
          server.listen(port, () => {
            server.off('error', onError)
            resolve(server.address().port)
          })
        } catch (err) {
          server.off('error', onError)
          reject(err)
        }
      })
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

if (require.main === module) {
  const singleton = createMockServer({
    requireOtp: process.env.MOCK_REQUIRE_OTP === '1',
    showcase: process.env.MOCK_SHOWCASE === '1',
    playlistSongCount: +(process.env.MOCK_PLAYLIST_SONGS || 0),
  })
  singleton.start(DEFAULT_PORT).then(() => {
    console.log(`群晖音乐 mock 服务已启动  http://127.0.0.1:${DEFAULT_PORT}   账号 demo / 密码 demo${process.env.MOCK_REQUIRE_OTP === '1' ? ' / OTP 123456' : ''}`)
  }).catch((err) => {
    console.error('群晖音乐 mock 服务启动失败：', err.message)
    process.exitCode = 1
  })
}

module.exports = { createMockServer }
