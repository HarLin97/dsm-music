import { describe, expect, it } from 'vitest'
import { addRecent, dropRecent, loadRecent, recordPlay, removeRecentSongs, resolveRecent } from '../src/history.js'

const song = (id, title = id) => ({
  id, title, artist: '周杰伦', artistId: 'ar_x', album: '十一月的萧邦', albumId: 'al_x', coverId: `song:${id}`, duration: 226,
})

function fakeStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  }
}

describe('addRecent', () => {
  it('最新的在最前，同一首只保留一条', () => {
    let list = addRecent([], song('m1', 'old'), 100)
    list = addRecent(list, song('m1', 'new'), 200)
    expect(list).toHaveLength(1)
    expect(list[0].song.title).toBe('new')
    expect(list[0].at).toBe(200)
  })
  it('超过上限时丢弃最旧的', () => {
    let list = []
    for (let i = 0; i < 3; i++) list = addRecent(list, song('m' + i), i, 2)
    expect(list.map((e) => e.song.id)).toEqual(['m2', 'm1'])
  })
  it('没有 id 的歌曲不记录', () => {
    expect(addRecent([], { title: 'x' })).toEqual([])
  })
  it('默认上限为 200', () => {
    let list = []
    for (let i = 0; i <= 200; i++) list = addRecent(list, song('s' + i), i)
    expect(list).toHaveLength(200)
    expect(list[0].song.id).toBe('s200')
    expect(list[list.length - 1].song.id).toBe('s1')
  })
})

describe('dropRecent / resolveRecent', () => {
  it('按 id 移除', () => {
    const list = addRecent(addRecent([], song('m1'), 1), song('m2'), 2)
    expect(dropRecent(list, ['m2']).map((e) => e.song.id)).toEqual(['m1'])
  })
  it('优先使用资料库里的最新信息，缺失时保留快照', () => {
    const list = addRecent(addRecent([], song('m1', '旧标题'), 1), song('m2'), 2)
    const out = resolveRecent(list, [{ ...song('m1', '新标题'), favorite: true }])
    // addRecent 把最新的放在最前，因此 out[0] 是后播放的 m2（快照），out[1] 是资料库里的 m1
    expect(out[0]).toMatchObject({ id: 'm2', title: 'm2' })
    expect(out[1]).toMatchObject({ id: 'm1', title: '新标题', favorite: true })
  })
  it('dropRecent 也接受 Set', () => {
    const list = addRecent(addRecent([], song('m1'), 1), song('m2'), 2)
    expect(dropRecent(list, new Set(['m1', 'm2'])).map((e) => e.song.id)).toEqual([])
  })
  it('resolveRecent 丢弃没有歌曲 id 的条目', () => {
    const list = [...addRecent([], song('m1'), 1), { at: 2 }, { at: 3, song: { title: 'x' } }]
    expect(resolveRecent(list, []).map((s) => s.id)).toEqual(['m1'])
  })
})

describe('本地存储', () => {
  it('按服务器隔离，重启后仍在', () => {
    const storage = fakeStorage()
    recordPlay('nas-a', song('m1'), 100, storage)
    expect(loadRecent('nas-a', storage)).toHaveLength(1)
    expect(loadRecent('nas-b', storage)).toEqual([])
  })
  it('移除后写回存储', () => {
    const storage = fakeStorage()
    recordPlay('nas-a', song('m1'), 100, storage)
    removeRecentSongs('nas-a', ['m1'], storage)
    expect(loadRecent('nas-a', storage)).toEqual([])
  })
  it('存储内容损坏时当作空历史', () => {
    const storage = fakeStorage()
    storage.setItem('dsm:recent:nas-a', '{oops')
    expect(loadRecent('nas-a', storage)).toEqual([])
  })
  it('存储抛错时不崩溃', () => {
    const storage = {
      getItem() { throw new Error('blocked') },
      setItem() { throw new Error('blocked') },
    }
    expect(loadRecent('nas-a', storage)).toEqual([])
    expect(() => recordPlay('nas-a', song('m1'), 1, storage)).not.toThrow()
  })
  it('空服务器名使用默认 key', () => {
    const storage = fakeStorage()
    recordPlay('', song('m1'), 1, storage)
    expect(storage.getItem('dsm:recent:default')).toContain('m1')
  })
})
