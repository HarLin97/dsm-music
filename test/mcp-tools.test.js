import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import handlersMod from '../electron/mcp/handlers.js'
import errorsMod from '../electron/mcp/errors.js'

const { createMcpServer, MCP_TOOLS } = handlersMod
const { McpToolError } = errorsMod

const page = (items = []) => ({ total: items.length, offset: 0, limit: 20, items, has_more: false })

function fakeLibrary(overrides = {}) {
  return {
    search: vi.fn(async () => ({ songs: page([{ id: 's1', title: '晴天' }]) })),
    listAlbums: vi.fn(async () => page([{ id: 'al_1', name: '叶惠美' }])),
    listArtists: vi.fn(async () => page([{ id: 'ar_1', name: '周杰伦' }])),
    listPlaylists: vi.fn(async () => ({ items: [{ id: 'pl1', name: '测试歌单' }] })),
    getAlbum: vi.fn(async () => ({ id: 'al_1', name: '叶惠美', songs: [{ id: 's1', title: '晴天' }] })),
    getArtist: vi.fn(async () => ({ id: 'ar_1', name: '周杰伦', albums: [] })),
    getPlaylist: vi.fn(async () => ({ id: 'pl1', name: '测试歌单', songs: [{ id: 's1', title: '晴天' }] })),
    getSong: vi.fn(async (id) => ({ id, title: '晴天' })),
    getSongs: vi.fn(async (ids) => ids.map((id) => ({ id, title: '晴天' }))),
    getArtistSongs: vi.fn(async () => [{ id: 's1', title: '晴天' }]),
    getLyrics: vi.fn(async () => ({ found: true, source: 'embedded', text: '[00:01.00]故事的小黄花' })),
    ...overrides,
  }
}

const fakePlayer = () => ({ invoke: vi.fn(async (command, payload) => ({ command, payload })) })

async function connect(library = fakeLibrary(), player = fakePlayer()) {
  const server = createMcpServer({ library, player, version: '0.5.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'vitest', version: '1' })
  await client.connect(clientTransport)
  return { server, client, library, player }
}

const payloadOf = (result) => JSON.parse(result.content[0].text)

const clients = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})))
})

describe('MCP 工具', () => {
  it('注册全部工具并带中文描述', async () => {
    const { client } = await connect()
    clients.push(client)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOLS].sort())
    expect(tools.find((t) => t.name === 'search_library').description).toContain('搜索')
  })

  it('search_library 返回分页 JSON', async () => {
    const { client, library } = await connect()
    clients.push(client)
    const res = await client.callTool({ name: 'search_library', arguments: { query: '晴天' } })
    expect(res.isError).toBeFalsy()
    expect(payloadOf(res).songs.items[0].title).toBe('晴天')
    expect(library.search).toHaveBeenCalledWith('晴天', expect.objectContaining({ type: 'all', limit: 20, offset: 0 }))
  })

  it('业务错误返回 isError，不抛协议错误', async () => {
    const library = fakeLibrary({ search: vi.fn(async () => { throw new McpToolError('查询不能为空') }) })
    const { client } = await connect(library)
    clients.push(client)
    const res = await client.callTool({ name: 'search_library', arguments: { query: ' ' } })
    expect(res.isError).toBe(true)
    expect(payloadOf(res).error).toBe('查询不能为空')
  })

  it('get_now_playing / get_queue 走播放器桥', async () => {
    const { client, player } = await connect()
    clients.push(client)
    await client.callTool({ name: 'get_now_playing', arguments: {} })
    expect(player.invoke).toHaveBeenCalledWith('snapshot')
    await client.callTool({ name: 'get_queue', arguments: { limit: 10, offset: 5 } })
    expect(player.invoke).toHaveBeenCalledWith('getQueue', { limit: 10, offset: 5 })
  })

  it('play_songs 解析歌曲后交给渲染层', async () => {
    const { client, library, player } = await connect()
    clients.push(client)
    const res = await client.callTool({ name: 'play_songs', arguments: { song_ids: ['s1', 's2'], start_index: 1, shuffle: true } })
    expect(res.isError).toBeFalsy()
    expect(library.getSongs).toHaveBeenCalledWith(['s1', 's2'])
    expect(player.invoke).toHaveBeenCalledWith('play', {
      songs: [{ id: 's1', title: '晴天' }, { id: 's2', title: '晴天' }],
      startIndex: 1,
      shuffle: true,
    })
  })

  it('专辑 / 艺人 / 歌单播放使用正确曲目', async () => {
    const { client, player } = await connect()
    clients.push(client)
    await client.callTool({ name: 'play_album', arguments: { album_id: 'al_1' } })
    expect(player.invoke).toHaveBeenCalledWith('play', { songs: [{ id: 's1', title: '晴天' }], startIndex: 0, shuffle: false })
    await client.callTool({ name: 'play_artist', arguments: { artist_id: 'ar_1' } })
    await client.callTool({ name: 'play_playlist', arguments: { playlist_id: 'pl1' } })
    expect(player.invoke).toHaveBeenCalledTimes(3)
  })

  it('播放控制工具映射到 player 命令', async () => {
    const { client, player } = await connect()
    clients.push(client)
    const cases = [
      ['pause', {}, 'pause'],
      ['resume', {}, 'resume'],
      ['toggle_playback', {}, 'toggle'],
      ['next_track', {}, 'next'],
      ['previous_track', {}, 'prev'],
      ['seek', { position_seconds: 12.5 }, 'seek'],
      ['set_volume', { volume: 66 }, 'setVolume'],
      ['set_shuffle', { enabled: true }, 'setShuffle'],
      ['set_repeat', { mode: 'one' }, 'setRepeat'],
      ['toggle_mute', {}, 'toggleMute'],
      ['remove_from_queue', { index: 2 }, 'removeFromQueue'],
      ['clear_upcoming', {}, 'clearUpcoming'],
      ['stop', {}, 'stop'],
    ]
    for (const [name, args] of cases) {
      const res = await client.callTool({ name, arguments: args })
      expect(res.isError, name).toBeFalsy()
    }
    expect(player.invoke.mock.calls.map(([c]) => c)).toEqual(cases.map(([, , c]) => c))
  })

  it('获取歌词与资料库详情', async () => {
    const { client, library } = await connect()
    clients.push(client)
    const lyrics = payloadOf(await client.callTool({ name: 'get_lyrics', arguments: { song_id: 's1' } }))
    expect(lyrics.found).toBe(true)
    expect(lyrics.source).toBe('embedded')
    const album = payloadOf(await client.callTool({ name: 'get_album', arguments: { album_id: 'al_1' } }))
    expect(album.songs).toHaveLength(1)
    expect(library.getAlbum).toHaveBeenCalledWith('al_1')
  })
})
