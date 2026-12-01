import { describe, expect, it, vi } from 'vitest'
import libraryMod from '../electron/mcp/library.js'

const { createLibrary } = libraryMod

const RAW = [
  {
    id: '1',
    title: '晴天',
    path: '/music/晴天.flac',
    additional: {
      song_tag: { artist: '周杰伦', album: '叶惠美', genre: 'Pop', year: 2003, track: 1, disc: 1, duration: 269000 },
      song_audio: { codec: 'flac', bitrate: 920000, frequency: 96000 },
    },
  },
  {
    id: '2',
    title: '十年',
    path: '/music/十年.mp3',
    additional: {
      song_tag: { artist: '陈奕迅', album: '黑白灰', genre: 'Pop', duration: 210 },
      song_audio: { codec: 'mp3', bitrate: 320, frequency: 44100 },
    },
  },
]

function fakeDsm() {
  const call = vi.fn(async (api, method, opts = {}) => {
    if (api === 'SYNO.AudioStation.Song' && method === 'list') {
      const offset = Number(opts.params?.offset) || 0
      const limit = Number(opts.params?.limit) || 500
      return { songs: RAW.slice(offset, offset + limit), total: RAW.length }
    }
    if (api === 'SYNO.AudioStation.Playlist' && method === 'list') {
      return { playlists: [{ id: 'pl1', name: '测试歌单', song_count: 2 }] }
    }
    if (api === 'SYNO.AudioStation.Playlist' && method === 'getinfo') {
      return { playlists: [{ id: opts.params.id, name: '测试歌单', additional: { songs: RAW } }] }
    }
    if (api === 'SYNO.AudioStation.Lyrics' && method === 'getlyrics') return { lyrics: '[00:01.00]故事的小黄花' }
    if (api === 'SYNO.AudioStation.LyricsSearch') return { lyrics: [] }
    return {}
  })
  return { call }
}

describe('MCP 资料库', () => {
  it('Song.list 分页聚合并剔除文件路径', async () => {
    const dsm = fakeDsm()
    const lib = createLibrary({ dsm })
    const songs = await lib.allSongs()
    expect(songs).toHaveLength(2)
    expect(songs[0]).toMatchObject({ id: '1', title: '晴天', artist: '周杰伦', album: '叶惠美', duration: 269, codec: 'FLAC', bitrate: 920 })
    expect(songs[0].path).toBeUndefined()
    expect(dsm.call).toHaveBeenCalledTimes(1)
  })

  it('60 秒缓存与过期重取', async () => {
    const dsm = fakeDsm()
    let clock = 1000
    const lib = createLibrary({ dsm, now: () => clock })
    await lib.allSongs()
    await lib.allSongs()
    expect(dsm.call).toHaveBeenCalledTimes(1)
    clock += 61_000
    await lib.allSongs()
    expect(dsm.call).toHaveBeenCalledTimes(2)
  })

  it('搜索歌曲 / 专辑 / 艺人', async () => {
    const lib = createLibrary({ dsm: fakeDsm() })
    const r = await lib.search('周杰伦')
    expect(r.songs.items.map((s) => s.title)).toEqual(['晴天'])
    expect(r.albums.items.map((a) => a.name)).toEqual(['叶惠美'])
    expect(r.artists.items.map((a) => a.name)).toEqual(['周杰伦'])
  })

  it('专辑与歌单详情包含曲目', async () => {
    const lib = createLibrary({ dsm: fakeDsm() })
    const albums = await lib.listAlbums({ limit: 10 })
    const album = await lib.getAlbum(albums.items[0].id)
    expect(album.songs).toHaveLength(1)
    expect(album.songs[0].path).toBeUndefined()

    const playlists = await lib.listPlaylists()
    expect(playlists.items[0].name).toBe('测试歌单')
    const pl = await lib.getPlaylist(playlists.items[0].id)
    expect(pl.songs).toHaveLength(2)
    expect(pl.songs[0].path).toBeUndefined()
  })

  it('按 ID 取歌曲与歌词', async () => {
    const lib = createLibrary({ dsm: fakeDsm() })
    const song = await lib.getSong('1')
    expect(song.title).toBe('晴天')
    const many = await lib.getSongs(['2', 'nope', '1'])
    expect(many.map((s) => s.id)).toEqual(['2', '1'])
    const lyrics = await lib.getLyrics('1')
    expect(lyrics).toEqual({ found: true, source: 'embedded', text: '[00:01.00]故事的小黄花' })
  })

  it('空查询返回工具错误', async () => {
    const lib = createLibrary({ dsm: fakeDsm() })
    await expect(lib.search('   ')).rejects.toThrow('查询不能为空')
  })
})
