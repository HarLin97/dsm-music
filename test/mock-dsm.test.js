import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createMockServer } = require('../dev/mock-dsm.js')

let mock
let base

beforeAll(async () => {
  mock = createMockServer({ requireOtp: true, otp: '123456' })
  const port = await mock.start(0)
  base = `http://127.0.0.1:${port}`
})
afterAll(() => mock.close())

const get = (path) => fetch(base + path).then((r) => r.json())
const AUTH = '/webapi/auth.cgi?api=SYNO.API.Auth&version=6&method=login&account=demo&passwd=demo'
const songListPath = (sid, extra = '') => `/webapi/entry.cgi?api=SYNO.AudioStation.Song&version=3&method=list&_sid=${sid}${extra}`
const idNum = (id) => +/(\d+)$/.exec(id)[1]

async function startMock(options) {
  const m = createMockServer(options)
  const port = await m.start(0)
  const url = `http://127.0.0.1:${port}`
  return { mock: m, port, url, get: (path) => fetch(url + path).then((r) => r.json()) }
}

describe('DSM 模拟服务器', () => {
  it('未带 OTP 返回 406，错误 OTP 返回 404，正确 OTP 返回 sid', async () => {
    expect(await get(AUTH)).toEqual({ success: false, error: { code: 406 } })
    expect(await get(AUTH + '&otp_code=000000')).toEqual({ success: false, error: { code: 404 } })
    const r = await get(AUTH + '&otp_code=123456')
    expect(r.success).toBe(true)
    expect(r.data.sid).toMatch(/^sid_/)
  })

  it('query.cgi 返回 AudioStation API 描述', async () => {
    const r = await get('/webapi/query.cgi?api=SYNO.API.Info&version=1&method=query&query=SYNO.AudioStation.*')
    expect(r.success).toBe(true)
    expect(r.data['SYNO.AudioStation.Song'].path).toBe('entry.cgi')
  })

  it('带 sid 可以列出歌曲、专辑、艺人与流派', async () => {
    const login = await get(AUTH + '&otp_code=123456')
    const sid = login.data.sid
    const songs = await get(songListPath(sid, '&offset=0&limit=5&library=shared&additional=song_tag,song_audio,song_rating'))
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

  it('歌词接口返回 LRC', async () => {
    const login = await get(AUTH + '&otp_code=123456')
    const sid = login.data.sid
    const songs = await get(songListPath(sid, '&offset=0&limit=1&library=shared&additional=song_tag'))
    const id = songs.data.songs[0].id
    const r = await get(`/webapi/entry.cgi?api=SYNO.AudioStation.Lyrics&version=1&method=getlyrics&id=${id}&_sid=${sid}`)
    expect(r.success).toBe(true)
    expect(r.data.lyrics).toContain('[00:01.00]')
  })

  it('setrating 写回评分并在 Song.list 中返回', async () => {
    const login = await get(AUTH + '&otp_code=123456')
    const sid = login.data.sid
    const before = await get(songListPath(sid, '&offset=0&limit=1&library=shared&additional=song_tag,song_audio,song_rating'))
    const id = before.data.songs[0].id
    expect(before.data.songs[0].additional.song_rating.rating).toBe(0)

    const r = await get(`/webapi/entry.cgi?api=SYNO.AudioStation.Song&version=3&method=setrating&id=${id}&rating=5&_sid=${sid}`)
    expect(r.success).toBe(true)

    const after = await get(songListPath(sid, '&offset=0&limit=1000&library=shared&additional=song_rating'))
    expect(after.data.songs.find((s) => s.id === id).additional.song_rating.rating).toBe(5)
  })

  it('无 sid 返回 119', async () => {
    expect(await get('/webapi/entry.cgi?api=SYNO.AudioStation.Song&version=3&method=list&offset=0&limit=1')).toEqual({ success: false, error: { code: 119 } })
  })

  it('封面返回图片，音频支持 Range', async () => {
    const login = await get(AUTH + '&otp_code=123456')
    const sid = login.data.sid
    const cover = await fetch(`${base}/webapi/entry.cgi?api=SYNO.AudioStation.Cover&version=1&method=getalbumcover&id=album_0&size=small&_sid=${sid}`)
    expect(cover.status).toBe(200)
    expect(cover.headers.get('content-type')).toContain('image/')

    const songs = await get(songListPath(sid, '&offset=0&limit=1'))
    const id = songs.data.songs[0].id
    const stream = await fetch(`${base}/webapi/entry.cgi?api=SYNO.AudioStation.Stream&version=1&method=stream&id=${id}&_sid=${sid}`, { headers: { range: 'bytes=0-99' } })
    expect(stream.status).toBe(206)
    expect(stream.headers.get('content-range')).toMatch(/^bytes 0-99\//)
    expect((await stream.arrayBuffer()).byteLength).toBe(100)
  })

  it('设备令牌登录跳过 OTP，登出使会话失效', async () => {
    const first = await get(AUTH + '&otp_code=123456&enable_device_token=yes')
    expect(first.success).toBe(true)
    expect(first.data.did).toMatch(/^did_/)

    const second = await get(AUTH + `&device_id=${first.data.did}`)
    expect(second.success).toBe(true)
    const sid = second.data.sid
    expect(sid).toMatch(/^sid_/)

    expect(await get(`/webapi/auth.cgi?api=SYNO.API.Auth&version=6&method=logout&_sid=${sid}`)).toEqual({ success: true, data: {} })
    expect(await get(songListPath(sid, '&limit=1'))).toEqual({ success: false, error: { code: 119 } })
  })

  it('/__mock/expire 清空所有会话', async () => {
    const login = await get(AUTH + '&otp_code=123456')
    const sid = login.data.sid
    expect(await get(songListPath(sid, '&limit=1'))).toMatchObject({ success: true })
    expect(await get('/__mock/expire')).toEqual({ ok: true })
    expect(await get(songListPath(sid, '&limit=1'))).toEqual({ success: false, error: { code: 119 } })
  })

  it('分页 offset 越界返回空数组，limit 被限制', async () => {
    const login = await get(AUTH + '&otp_code=123456')
    const sid = login.data.sid
    const first = await get(songListPath(sid, '&offset=0&limit=5'))
    expect(first.data.songs).toHaveLength(5)

    const past = await get(songListPath(sid, '&offset=99999&limit=5'))
    expect(past.success).toBe(true)
    expect(past.data.offset).toBe(99999)
    expect(past.data.songs).toEqual([])
    expect(past.data.total).toBe(first.data.total)

    const highLimit = await get(songListPath(sid, '&offset=0&limit=999999'))
    expect(highLimit.data.songs).toHaveLength(first.data.total)

    const zeroLimit = await get(songListPath(sid, '&offset=0&limit=0'))
    expect(zeroLimit.data.songs).toHaveLength(Math.min(500, first.data.total))
  })

  it('支持流派过滤与按时间数值排序', async () => {
    const login = await get(AUTH + '&otp_code=123456')
    const sid = login.data.sid
    const genre = encodeURIComponent('流行')
    const filtered = await get(songListPath(sid, `&genre=${genre}&limit=1000`))
    expect(filtered.data.songs.length).toBeGreaterThan(0)
    expect(filtered.data.songs.every((s) => s.additional.song_tag.genre === '流行')).toBe(true)

    const byTime = await get(songListPath(sid, '&sort_by=time&limit=1000'))
    const ids = byTime.data.songs.map((s) => s.id)
    for (let i = 1; i < ids.length; i++) expect(idNum(ids[i - 1])).toBeGreaterThan(idNum(ids[i]))
    const i10 = ids.indexOf('music_10')
    const i9 = ids.indexOf('music_9')
    expect(i10).toBeGreaterThan(-1)
    expect(i10).toBeLessThan(i9)

    const albums = await get(`/webapi/entry.cgi?api=SYNO.AudioStation.Album&version=1&method=list&_sid=${sid}&sort_by=time&limit=1000`)
    const albumIds = albums.data.albums.map((a) => a.id)
    expect(albumIds.indexOf('album_10')).toBeLessThan(albumIds.indexOf('album_9'))
  })

  it('Range 支持后缀、开放区间，非法区间返回 416', async () => {
    const login = await get(AUTH + '&otp_code=123456')
    const sid = login.data.sid
    const songs = await get(songListPath(sid, '&limit=1'))
    const id = songs.data.songs[0].id
    const streamPath = `/webapi/entry.cgi?api=SYNO.AudioStation.Stream&version=1&method=stream&id=${id}&_sid=${sid}`

    const probe = await fetch(base + streamPath, { headers: { range: 'bytes=0-0' } })
    expect(probe.status).toBe(206)
    const total = +/bytes 0-0\/(\d+)/.exec(probe.headers.get('content-range'))[1]
    expect(total).toBeGreaterThan(100)
    await probe.arrayBuffer()

    const suffix = await fetch(base + streamPath, { headers: { range: 'bytes=-100' } })
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe(`bytes ${total - 100}-${total - 1}/${total}`)
    expect((await suffix.arrayBuffer()).byteLength).toBe(100)

    const open = await fetch(base + streamPath, { headers: { range: 'bytes=0-' } })
    expect(open.status).toBe(206)
    expect(open.headers.get('content-range')).toBe(`bytes 0-${total - 1}/${total}`)
    expect((await open.arrayBuffer()).byteLength).toBe(total)

    for (const range of ['bytes=999999999-', 'bytes=5-2']) {
      const r = await fetch(base + streamPath, { headers: { range } })
      expect(r.status).toBe(416)
      expect(r.headers.get('content-range')).toBe(`bytes */${total}`)
      const len = r.headers.get('content-length')
      expect(len === null || Number(len) >= 0).toBe(true)
      await r.arrayBuffer()
    }
  })

  it('showcase 与默认工厂的数据、会话互相隔离', async () => {
    const showcase = await startMock({ showcase: true })
    const plain = await startMock()
    try {
      const showLogin = await showcase.get(AUTH)
      const plainLogin = await plain.get(AUTH)
      expect(showLogin.success).toBe(true)
      expect(plainLogin.success).toBe(true)
      const showSid = showLogin.data.sid
      const plainSid = plainLogin.data.sid

      const showArtists = await showcase.get(`/webapi/entry.cgi?api=SYNO.AudioStation.Artist&version=1&method=list&_sid=${showSid}&limit=1`)
      expect(showArtists.data.artists[0].name).toBe('北岸')
      const plainArtists = await plain.get(`/webapi/entry.cgi?api=SYNO.AudioStation.Artist&version=1&method=list&_sid=${plainSid}&limit=1`)
      expect(plainArtists.data.artists[0].name).toBe('周杰伦')

      const showSongs = await showcase.get(songListPath(showSid, '&limit=1'))
      expect(showSongs.data.songs[0].additional.song_tag.artist).toBe('北岸')
      const plainSongs = await plain.get(songListPath(plainSid, '&limit=1'))
      expect(plainSongs.data.songs[0].additional.song_tag.artist).toBe('周杰伦')

      const showPlaylists = await showcase.get(`/webapi/entry.cgi?api=SYNO.AudioStation.Playlist&version=1&method=list&_sid=${showSid}`)
      expect(showPlaylists.data.playlists[0].name).toBe('周末的清晨')
      const plainPlaylists = await plain.get(`/webapi/entry.cgi?api=SYNO.AudioStation.Playlist&version=1&method=list&_sid=${plainSid}`)
      expect(plainPlaylists.data.playlists[0].name).toBe('通勤路上')

      expect(await plain.get(songListPath(showSid, '&limit=1'))).toEqual({ success: false, error: { code: 119 } })
    } finally {
      await showcase.mock.close()
      await plain.mock.close()
    }
  })

  it('showcase 工厂的封面走展示样式，与默认工厂不同', async () => {
    const showcase = await startMock({ showcase: true })
    const plain = await startMock()
    try {
      const coverPath = (sid) => `/webapi/entry.cgi?api=SYNO.AudioStation.Cover&version=1&method=getalbumcover&id=album_0&size=small&_sid=${sid}`
      const showSid = (await showcase.get(AUTH)).data.sid
      const plainSid = (await plain.get(AUTH)).data.sid
      const showCover = await fetch(showcase.url + coverPath(showSid))
      const plainCover = await fetch(plain.url + coverPath(plainSid))
      expect(showCover.status).toBe(200)
      expect(plainCover.status).toBe(200)
      expect(showCover.headers.get('content-type')).toContain('image/')
      expect(await showCover.text()).not.toBe(await plainCover.text())
    } finally {
      await showcase.mock.close()
      await plain.mock.close()
    }
  })

  it('标签编辑器可以读取并写回歌曲标签', async () => {
    const sid = (await get(AUTH + '&otp_code=123456')).data.sid
    const songs = await get(songListPath(sid, '&limit=1'))
    const song = songs.data.songs[0]
    const url = `/webman/3rdparty/AudioStation/tagEditorUI/tag_editor.cgi?_sid=${sid}`
    const post = (form) => fetch(base + url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    }).then((r) => r.json())

    const loaded = await post({ action: 'load', audioInfos: JSON.stringify([{ path: song.path }]) })
    expect(loaded.success).toBe(true)
    expect(loaded.files[0]).toMatchObject({ path: song.path, title: song.title, artist: song.additional.song_tag.artist })

    const applied = await post({
      action: 'apply',
      data: JSON.stringify([{
        audioInfos: [{ path: song.path }],
        title: '改写标题', artist: '改写歌手', album_artist: '改写专辑歌手', album: '改写专辑',
        composer: '作曲', genre: '摇滚', year: 2024, track: 2, disc: 1, lyrics: '[00:01.00]测试',
      }]),
    })
    expect(applied.success).toBe(true)
    expect(applied.write_fail_files).toEqual([])

    const after = await get(songListPath(sid, '&limit=500'))
    const changed = after.data.songs.find((x) => x.id === song.id)
    expect(changed.title).toBe('改写标题')
    expect(changed.additional.song_tag).toMatchObject({ artist: '改写歌手', album_artist: '改写专辑歌手', album: '改写专辑', genre: '摇滚', year: 2024, track: 2 })

    const reloaded = await post({ action: 'load', audioInfos: JSON.stringify([{ path: song.path }]) })
    expect(reloaded.lyrics).toBe('[00:01.00]测试')
    expect(reloaded.files[0]).toMatchObject({ title: '改写标题', composer: '作曲' })

    const missing = await post({ action: 'apply', data: JSON.stringify([{ audioInfos: [{ path: '/music/不存在.mp3' }], title: 'x' }]) })
    expect(missing.write_fail_files).toEqual(['/music/不存在.mp3'])
  })

  it('start 在端口被占用时 reject', async () => {
    const first = await startMock()
    const second = createMockServer()
    try {
      await expect(second.start(first.port)).rejects.toThrow(/EADDRINUSE|address already in use/i)
    } finally {
      await first.mock.close()
    }
  })
})
