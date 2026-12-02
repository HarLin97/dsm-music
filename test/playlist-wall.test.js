import { describe, expect, it } from 'vitest'
import { albumWallItems, applyFavoriteChanges, songWallItems } from '../src/wall/items.js'

describe('海报墙来源映射', () => {
  it('每首歌曲映射为独立海报项，不按专辑或封面合并', () => {
    const songs = Array.from({ length: 501 }, (_, i) => ({
      id: i === 0 ? 'missing' : `wall_${i}`,
      title: `歌曲 ${i + 1}`,
      artist: '同一位艺人',
      album: '同一张专辑',
      albumId: 'same-album',
      coverId: i === 0 ? '' : 'same-cover',
    }))
    const items = songWallItems(songs)
    expect(items).toHaveLength(501)
    expect(new Set(items.map((item) => item.id))).toHaveLength(501)
    expect(items[0]).toMatchObject({ kind: 'song', id: 'missing', name: '歌曲 1', coverId: '', sourceIndex: 0 })
    expect(items[1]).toMatchObject({ kind: 'song', id: 'wall_1', name: '歌曲 2', coverId: 'same-cover', sourceIndex: 1 })
    expect(items[0].song).toBe(songs[0])
    expect(items[1].song).toBe(songs[1])
  })

  it('[A,B,A,C] 的每个 occurrence 保留独立来源索引和身份', () => {
    const songs = [
      { id: 'A', title: 'A1', artist: '艺人', coverId: 'ca' },
      { id: 'B', title: 'B', artist: '艺人', coverId: 'cb' },
      { id: 'A', title: 'A2', artist: '艺人', coverId: 'ca' },
      { id: 'C', title: 'C', artist: '艺人', coverId: 'cc' },
    ]
    const items = songWallItems(songs)
    expect(items.map((item) => item.sourceIndex)).toEqual([0, 1, 2, 3])
    expect(new Set(items.map((item) => item.key)).size).toBe(4)
    expect(items[2]).toMatchObject({ id: 'A', sourceIndex: 2 })
  })

  it('单曲与批量喜欢事件按 song.id 同步所有 occurrence 且不修改原项', () => {
    const original = songWallItems([
      { id: 'A', title: 'A1', artist: '艺人', favorite: false, rating: 0 },
      { id: 'B', title: 'B', artist: '艺人', favorite: false, rating: 0 },
      { id: 'A', title: 'A2', artist: '艺人', favorite: false, rating: 0 },
    ])
    const liked = applyFavoriteChanges(original, { id: 'A', favorite: true, rating: 5 })
    expect(liked).not.toBe(original)
    expect(liked[0].song).toMatchObject({ favorite: true, rating: 5 })
    expect(liked[2].song).toMatchObject({ favorite: true, rating: 5 })
    expect(original[0].song.favorite).toBe(false)
    const batched = applyFavoriteChanges(liked, {
      changes: [
        { id: 'A', favorite: false, rating: 0 },
        { id: 'B', favorite: true, rating: 5 },
      ],
    })
    expect(batched[0].song).toMatchObject({ favorite: false, rating: 0 })
    expect(batched[1].song).toMatchObject({ favorite: true, rating: 5 })
    expect(batched[2].song).toMatchObject({ favorite: false, rating: 0 })
  })

  it('全库专辑映射保持原有专辑对象行为', () => {
    const albums = [{ id: 'a1', name: '专辑', artist: '艺人', coverId: 'cover-a1' }]
    const items = albumWallItems(albums)
    expect(items).toEqual([{ kind: 'album', key: 'album:a1', id: 'a1', name: '专辑', artist: '艺人', coverId: 'cover-a1', album: albums[0] }])
  })
})
