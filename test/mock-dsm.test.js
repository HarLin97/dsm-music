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
