import { describe, expect, it } from 'vitest'
import { api, clearCache, coverUrl, mapSong, mapAlbum, mapArtist, mapPlaylist, songPatchFromTag, streamUrl } from '../src/api.js'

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

describe('标签编辑后的歌曲字段', () => {
  const s = mapSong(songRaw)
  it('按新标签更新合成 ID 与文字字段', () => {
    const p = songPatchFromTag(s, { title: '新标题', artist: '新歌手', album_artist: '新专辑歌手', album: '新专辑', genre: '摇滚', year: 2020, track: 3, disc: 1 })
    expect(p).toMatchObject({ title: '新标题', artist: '新歌手', albumArtist: '新专辑歌手', album: '新专辑', genre: '摇滚', year: 2020, trackNo: 3, discNo: 1 })
    expect(p.artistId).toBe(mapSong({ ...songRaw, additional: { song_tag: { artist: '新歌手', album: '新专辑', album_artist: '新专辑歌手' } } }).artistId)
    expect(p.albumId).toMatch(/^al_/)
  })
  it('空标签回退到原歌曲信息', () => {
    const p = songPatchFromTag(s, { title: '', artist: '', album: '', year: 0 })
    expect(p).toMatchObject({ title: '夜曲', artist: '周杰伦', album: '', albumId: '', year: 0 })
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

describe('播放列表写操作', () => {
  it('create / rename / add / delete 使用正确方法', async () => {
    const calls = []
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      calls.push(u)
      if (u.searchParams.get('method') === 'create') return { status: 200, json: async () => ({ success: true, data: { id: 'p1' } }) }
      return { status: 200, json: async () => ({ success: true, data: {} }) }
    }
    await expect(api.createPlaylist('测试')).resolves.toBe('p1')
    await api.renamePlaylist('p1', '新名')
    await api.addToPlaylist('p1', ['m1', 'm2'])
    await api.deletePlaylist('p1')
    const byMethod = Object.fromEntries(calls.map((u) => [u.searchParams.get('method'), u]))
    expect(byMethod.create.searchParams.get('name')).toBe('测试')
    expect(byMethod.rename.searchParams.get('new_name')).toBe('新名')
    expect(byMethod.updatesongs.searchParams.get('songs')).toBe('m1,m2')
    expect(byMethod.updatesongs.searchParams.get('offset')).toBe('-1')
    expect(byMethod.delete.searchParams.get('id')).toBe('p1')
  })

  it('removeFromPlaylist 用剩余歌曲替换原列表', async () => {
    const calls = []
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      calls.push(u)
      if (u.searchParams.get('method') === 'getinfo') return { status: 200, json: async () => ({ success: true, data: { playlists: [{ additional: { songs: [{ id: 'm1', title: 'a' }, { id: 'm2', title: 'b' }] } }] } }) }
      return { status: 200, json: async () => ({ success: true, data: {} }) }
    }
    await api.removeFromPlaylist('p1', ['m1'])
    const up = calls.find((u) => u.searchParams.get('method') === 'updatesongs')
    expect(up.searchParams.get('songs')).toBe('m2')
    expect(up.searchParams.get('offset')).toBe('0')
    expect(up.searchParams.get('limit')).toBe('2')
  })

  it('playlistSongs 默认保留 500 上限，Infinity 返回全部 501 首', async () => {
    const songs = Array.from({ length: 501 }, (_, i) => ({
      id: `m${i}`,
      title: `歌曲 ${i}`,
      path: `/music/${i}.flac`,
      additional: {
        song_tag: { album: '长列表', artist: '测试', duration: 180, track: i + 1 },
        song_audio: { codec: 'flac', bitrate: 920, frequency: 96000 },
      },
    }))
    globalThis.fetch = async () => ({
      status: 200,
      json: async () => ({ success: true, data: { playlists: [{ additional: { songs } }] } }),
    })
    expect(await api.playlistSongs('p1')).toHaveLength(500)
    const all = await api.playlistSongs('p1', Infinity)
    expect(all).toHaveLength(501)
    expect(all.at(-1)).toMatchObject({ id: 'm500', title: '歌曲 500' })
  })

  it('playlistData 从 getinfo 同时返回歌单名与完整歌曲（不依赖 Playlist.list 的 200 条上限）', async () => {
    const songs = Array.from({ length: 3 }, (_, i) => ({
      id: `n${i}`,
      title: `歌曲 ${i}`,
      path: `/music/${i}.flac`,
      additional: {
        song_tag: { album: '长列表', artist: '测试', duration: 180, track: i + 1 },
        song_audio: { codec: 'flac', bitrate: 920, frequency: 96000 },
      },
    }))
    globalThis.fetch = async () => ({
      status: 200,
      json: async () => ({ success: true, data: { playlists: [{ name: '第 201 个歌单', additional: { songs } }] } }),
    })
    const data = await api.playlistData('p201', Infinity)
    expect(data.name).toBe('第 201 个歌单')
    expect(data.songs.map((s) => s.id)).toEqual(['n0', 'n1', 'n2'])
  })

  it('reorderPlaylist 用完整新顺序替换列表', async () => {
    const calls = []
    globalThis.fetch = async (url) => {
      calls.push(new URL(url))
      return { status: 200, json: async () => ({ success: true, data: {} }) }
    }
    await api.reorderPlaylist('p1', ['m3', 'm1', 'm2'])
    const up = calls.find((u) => u.searchParams.get('method') === 'updatesongs')
    expect(up.searchParams.get('id')).toBe('p1')
    expect(up.searchParams.get('songs')).toBe('m3,m1,m2')
    expect(up.searchParams.get('offset')).toBe('0')
    expect(up.searchParams.get('limit')).toBe('3')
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

describe('喜欢的歌曲（五星评分）', () => {
  it('mapSong 解析评分，五星视为喜欢', () => {
    const liked = mapSong({ ...songRaw, additional: { ...songRaw.additional, song_rating: { rating: 5 } } })
    expect(liked).toMatchObject({ rating: 5, favorite: true })
    const three = mapSong({ ...songRaw, additional: { ...songRaw.additional, song_rating: { rating: 3 } } })
    expect(three).toMatchObject({ rating: 3, favorite: false })
    const missing = mapSong({ ...songRaw, additional: { song_tag: songRaw.additional.song_tag, song_audio: songRaw.additional.song_audio } })
    expect(missing).toMatchObject({ rating: 0, favorite: false })
    expect(mapSong({ ...songRaw, additional: { ...songRaw.additional, song_rating: { rating: -1 } } })).toMatchObject({ rating: 0 })
    expect(mapSong({ ...songRaw, additional: { ...songRaw.additional, song_rating: { rating: 9 } } })).toMatchObject({ rating: 5, favorite: true })
    expect(mapSong({ ...songRaw, additional: { ...songRaw.additional, song_rating: { rating: '5' } } })).toMatchObject({ rating: 5, favorite: true })
  })

  it('setFavorite 写入 setrating；favorites 从缓存挑出五星', async () => {
    clearCache()
    const calls = []
    const songs = [
      songRaw,
      { ...songRaw, id: 'music_2', title: '晴天', additional: { ...songRaw.additional, song_rating: { rating: 5 } } },
    ]
    globalThis.fetch = async (url, opts) => {
      const u = new URL(url)
      calls.push({ u, opts })
      if (u.searchParams.get('method') === 'list') {
        return { status: 200, json: async () => ({ success: true, data: { offset: 0, total: songs.length, songs } }) }
      }
      return { status: 200, json: async () => ({ success: true, data: {} }) }
    }

    expect((await api.favorites()).map((s) => s.id)).toEqual(['music_2'])

    await api.setFavorite('music_1', true)
    expect((await api.favorites()).map((s) => s.id).sort()).toEqual(['music_1', 'music_2'])

    await api.setFavorite('music_1', false)
    expect((await api.favorites()).map((s) => s.id)).toEqual(['music_2'])

    const sets = calls.filter((c) => c.u.searchParams.get('method') === 'setrating')
    expect(sets[0].u.searchParams.get('id')).toBe('music_1')
    expect(sets[0].u.searchParams.get('rating')).toBe('5')
    expect(sets[0].u.searchParams.get('version')).toBe('3')
    expect(sets[0].opts.method).toBe('POST')
    expect(String(sets[0].opts.body)).toContain('rating=5')
    expect(sets[1].u.searchParams.get('rating')).toBe('0')
    expect(sets[1].opts.method).toBe('POST')
    expect(String(sets[1].opts.body)).toContain('rating=0')
  })

  it('写入失败时回滚缓存', async () => {
    clearCache()
    const songs = [{ ...songRaw, additional: { ...songRaw.additional, song_rating: { rating: 5 } } }]
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.searchParams.get('method') === 'list') {
        return { status: 200, json: async () => ({ success: true, data: { offset: 0, total: 1, songs } }) }
      }
      return { status: 200, json: async () => ({ success: false, error: { code: 500 } }) }
    }

    expect(await api.favorites()).toHaveLength(1)
    await expect(api.setFavorite('music_1', false)).rejects.toThrow()
    expect(await api.favorites()).toHaveLength(1)
  })

  it('写入失败回滚时保留原有 1–4 星评分', async () => {
    clearCache()
    const songs = [{ ...songRaw, additional: { ...songRaw.additional, song_rating: { rating: 3 } } }]
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.searchParams.get('method') === 'list') {
        return { status: 200, json: async () => ({ success: true, data: { offset: 0, total: 1, songs } }) }
      }
      return { status: 200, json: async () => ({ success: false, error: { code: 500 } }) }
    }

    await api.songs() // 先填充缓存（rating: 3），后续失败回滚才真正发生在缓存上
    await expect(api.setFavorite('music_1', true)).rejects.toThrow()
    const cached = (await api.songs()).find((s) => s.id === 'music_1')
    expect(cached).toMatchObject({ rating: 3, favorite: false })
  })
})
