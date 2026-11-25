import { describe, expect, it, vi } from 'vitest'
import lyricsSource from '../electron/lyricsSource.js'

const { lrclibSearchUrl, pickLrclibResult, fetchLrclib } = lyricsSource
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 404, json: async () => body })

describe('LRCLIB 歌词兜底', () => {
  it('搜索 URL 正确编码歌曲信息', () => {
    const u = new URL(lrclibSearchUrl({ title: '晴天', artist: '周杰伦' }))
    expect(u.pathname).toBe('/api/search')
    expect(u.searchParams.get('track_name')).toBe('晴天')
    expect(u.searchParams.get('artist_name')).toBe('周杰伦')
  })

  it('优先选择同步歌词、艺人匹配、时长接近的非纯音乐结果', () => {
    const list = [
      { id: 1, trackName: '晴天', artistName: '其他歌手', duration: 200, syncedLyrics: '[00:01.00]a', plainLyrics: 'a', instrumental: false },
      { id: 2, trackName: '晴天', artistName: '周杰伦', duration: 269, syncedLyrics: '[00:01.00]b', plainLyrics: 'b', instrumental: false },
      { id: 3, trackName: '晴天', artistName: '周杰伦', duration: 269, syncedLyrics: '', plainLyrics: 'c', instrumental: true },
    ]
    expect(pickLrclibResult(list, { title: '晴天', artist: '周杰伦', duration: 269 }).id).toBe(2)
  })

  it('搜索结果没有歌词时按 id 再取详情', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('/api/search')) {
        return json([{ id: 42, trackName: '晴天', artistName: '周杰伦', duration: 269, syncedLyrics: '', plainLyrics: 'plain', instrumental: false }])
      }
      return json({ id: 42, syncedLyrics: '[00:01.00]full', plainLyrics: 'plain' })
    })
    await expect(fetchLrclib(fetchImpl, { title: '晴天', artist: '周杰伦', duration: 269 })).resolves.toEqual({ lrc: '[00:01.00]full', source: 'lrclib' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('没有结果或网络错误时返回空歌词', async () => {
    await expect(fetchLrclib(async () => json([]), { title: '不存在' })).resolves.toEqual({ lrc: '' })
    await expect(fetchLrclib(async () => json({}, false), { title: '不存在' })).resolves.toEqual({ lrc: '' })
  })
})
