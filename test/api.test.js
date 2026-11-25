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
