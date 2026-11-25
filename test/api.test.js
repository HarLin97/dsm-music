import { describe, expect, it } from 'vitest'
import { api, clearCache, coverUrl, mapSong, mapAlbum, mapArtist, mapPlaylist, streamUrl } from '../src/api.js'

const songRaw = {
  id: 'music_1',
  title: '夜曲',
  path: '/music/周杰伦/十一月的萧邦/01 夜曲.flac',
  additional: {
    song_tag: { album: '十一月的萧邦', album_artist: '周杰伦', artist: '周杰伦', genre: '流行', year: 2005, track: 1, disc: 1, duration: 226 },
    song_audio: { codec: 'flac', bitrate: 920, frequency: 96000 },
    song_rating: { rating: 0 },
  },
}

describe('mapSong', () => {
  const s = mapSong(songRaw)
  it('基础字段', () => {
    expect(s).toMatchObject({ id: 'music_1', title: '夜曲', artist: '周杰伦', album: '十一月的萧邦', albumArtist: '周杰伦', duration: 226, trackNo: 1, discNo: 1, year: 2005, genre: '流行' })
  })
  it('合成 ID 与歌曲封面', () => {
    expect(s.artistId).toMatch(/^ar_/)
    expect(s.albumId).toMatch(/^al_/)
    expect(s.coverId).toBe('song:music_1')
    expect(mapSong({ ...songRaw, id: 'music_2', title: '晴天' }).albumId).toBe(s.albumId)
    expect(mapSong({ ...songRaw, id: 'music_3', title: '稻香' }).artistId).toBe(s.artistId)
  })
  it('音频标签', () => {
    expect(s).toMatchObject({ codec: 'FLAC', bitrate: 920, sampleRate: 96000 })
  })
  it('时长/码率单位兜底', () => {
    const x = mapSong({ ...songRaw, additional: { song_tag: { duration: 226000 }, song_audio: { bitrate: 920000, codec: 'mp3' } } })
    expect(x).toMatchObject({ duration: 226, bitrate: 920, codec: 'MP3' })
  })
})

describe('其他映射', () => {
  it('album / artist / playlist', () => {
    const album = mapAlbum({ name: '专辑', album_artist: '周杰伦', year: 2005, song_count: 10 })
    expect(album).toMatchObject({ name: '专辑', artist: '周杰伦', year: 2005, trackCount: 10, coverId: '' })
    expect(album.id).toMatch(/^al_/)
    expect(album.artistId).toMatch(/^ar_/)
    const artist = mapArtist({ name: '周杰伦', album_count: 3, song_count: 30 })
    expect(artist).toMatchObject({ name: '周杰伦', albumCount: 3, trackCount: 30, coverId: '' })
    expect(artist.id).toMatch(/^ar_/)
    expect(mapPlaylist({ id: 'playlist_1', name: '通勤', song_count: 12 })).toMatchObject({ id: 'playlist_1', name: '通勤', trackCount: 12 })
  })
})

describe('资源地址', () => {
  it('coverUrl 只使用 getsongcover 并映射尺寸', () => {
    const small = new URL(coverUrl('song:music_1', 160))
    expect(small.pathname).toBe('/webapi/entry.cgi')
    expect(small.searchParams.get('method')).toBe('getsongcover')
    expect(small.searchParams.get('id')).toBe('music_1')
    expect(small.searchParams.get('size')).toBe('small')
    expect(new URL(coverUrl('song:music_1', 600)).searchParams.get('size')).toBe('medium')
    expect(new URL(coverUrl('song:music_1', 1024)).searchParams.get('size')).toBe('large')
    expect(new URL(coverUrl('song:music_1', 1600)).searchParams.get('size')).toBe('original')
    expect(coverUrl('album:album_1', 160)).toBe('')
    expect(coverUrl('artist:artist_1', 160)).toBe('')
    expect(coverUrl('', 160)).toBe('')
  })
  it('streamUrl 编码 id', () => {
    const u = new URL(streamUrl('a b'))
    expect(u.searchParams.get('api')).toBe('SYNO.AudioStation.Stream')
    expect(u.searchParams.get('method')).toBe('stream')
    expect(u.searchParams.get('id')).toBe('a b')
  })
})

describe('歌词来源', () => {
  it('优先使用 NAS getlyrics', async () => {
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.searchParams.get('method') === 'getlyrics') return { status: 200, json: async () => ({ success: true, data: { lyrics: '[00:01.00]hi' } }) }
      return { status: 200, json: async () => ({ success: true, data: {} }) }
    }
    await expect(api.lyrics({ id: 'm1', title: 'x', artist: 'y' })).resolves.toBe('[00:01.00]hi')
  })

  it('getlyrics 为空时使用 NAS searchlyrics', async () => {
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.searchParams.get('method') === 'getlyrics') return { status: 200, json: async () => ({ success: true, data: { lyrics: '' } }) }
      return { status: 200, json: async () => ({ success: true, data: { lyrics: [{ additional: { full_lyrics: '[00:02.00]yo' } }] } }) }
    }
    await expect(api.lyrics({ id: 'm1', title: 'x', artist: 'y' })).resolves.toBe('[00:02.00]yo')
  })
})

describe('资料库聚合', () => {
  it('从歌曲聚合专辑 / 艺人 / 流派并支持客户端搜索', async () => {
    clearCache()
    const songs = [
      songRaw,
      { ...songRaw, id: 'music_2', title: '晴天', path: '/music/周杰伦/十一月的萧邦/02 晴天.flac', additional: { song_tag: { ...songRaw.additional.song_tag, track: 2 }, song_audio: { ...songRaw.additional.song_audio } } },
      { ...songRaw, id: 'music_3', title: '稻香', path: '/music/周杰伦/魔杰座/01 稻香.flac', additional: { song_tag: { ...songRaw.additional.song_tag, album: '魔杰座', track: 1, year: 2008 }, song_audio: { ...songRaw.additional.song_audio } } },
    ]
    globalThis.fetch = async () => ({ status: 200, json: async () => ({ success: true, data: { offset: 0, total: songs.length, songs } }) })

    const albums = await api.albums()
    expect(albums).toHaveLength(2)
    expect(albums.find((a) => a.name === '十一月的萧邦')).toMatchObject({ artist: '周杰伦', trackCount: 2, coverId: 'song:music_1' })
    expect(albums.find((a) => a.name === '魔杰座')).toMatchObject({ trackCount: 1, coverId: 'song:music_3' })

    const artists = await api.artists()
    expect(artists).toHaveLength(1)
    expect(artists[0]).toMatchObject({ name: '周杰伦', albumCount: 2, trackCount: 3, coverId: 'song:music_1' })

    const genres = await api.genres()
    expect(genres).toEqual([expect.objectContaining({ name: '流行', trackCount: 3 })])

    const bySong = await api.search('晴天')
    expect(bySong.songs.map((s) => s.title)).toEqual(['晴天'])
    const byAlbum = await api.search('萧邦')
    expect(byAlbum.albums[0].name).toBe('十一月的萧邦')
    const byArtist = await api.search('周杰伦')
    expect(byArtist.artists[0].name).toBe('周杰伦')
  })
})

describe('分页', () => {
  it('songs 按 offset/limit 翻页并在 total 处停止', async () => {
    clearCache()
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
