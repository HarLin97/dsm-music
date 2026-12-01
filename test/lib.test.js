import { describe, expect, it } from 'vitest'
import { fmtTime, fmtTotal, parseLrc, pickRandom, mapLimit, reorderSongs, shuffled } from '../src/lib.js'

describe('fmtTime', () => {
  it.each([[0, '0:00'], [5.9, '0:05'], [65, '1:05'], [3600, '60:00'], [-3, '0:00'], [NaN, '0:00'], [Infinity, '0:00']])('%s → %s', (s, out) => expect(fmtTime(s)).toBe(out))
})

describe('fmtTotal', () => {
  it('不足一小时', () => expect(fmtTotal(42 * 60)).toBe('42 分钟'))
  it('超过一小时', () => expect(fmtTotal(125 * 60)).toBe('2 小时 5 分钟'))
})

describe('parseLrc', () => {
  it('空文本', () => expect(parseLrc('')).toEqual([]))
  it('解析时间戳与歌词，忽略元数据行', () => {
    const lines = parseLrc('[ti:标题]\n[00:01.50]第一行\r\n[00:03.123]第二行\n无时间戳')
    expect(lines).toEqual([{ time: 1.5, text: '第一行' }, { time: 3.123, text: '第二行' }])
  })
  it('一行多个时间戳会展开并按时间排序', () => {
    const lines = parseLrc('[00:10.00][00:02.00]副歌\n[00:05.00]主歌')
    expect(lines.map((l) => [l.time, l.text])).toEqual([[2, '副歌'], [5, '主歌'], [10, '副歌']])
  })
  it('支持 [mm:ss] 与 [mm:ss:xx] 写法', () => {
    expect(parseLrc('[01:02]a\n[01:03:50]b').map((l) => l.time)).toEqual([62, 63.5])
  })
  it('应用 offset（毫秒，正值表示歌词提前）', () => {
    expect(parseLrc('[offset:500]\n[00:02.00]a')[0].time).toBeCloseTo(1.5)
  })
  it('去掉行内的逐字时间标签', () => {
    expect(parseLrc('[00:01.00]你<00:01.20>好')[0].text).toBe('你<00:01.20>好')
    expect(parseLrc('[00:01.00]你[00:01.20]好')[0].text).toBe('你好')
  })
})

describe('shuffled / pickRandom', () => {
  it('不修改原数组且元素不变', () => {
    const a = Array.from({ length: 50 }, (_, i) => i)
    const b = shuffled(a)
    expect(a).toEqual(Array.from({ length: 50 }, (_, i) => i))
    expect([...b].sort((x, y) => x - y)).toEqual(a)
  })
  it('pickRandom 取指定数量且不重复', () => {
    const r = pickRandom([1, 2, 3, 4, 5], 3)
    expect(r).toHaveLength(3)
    expect(new Set(r).size).toBe(3)
  })
})

describe('mapLimit', () => {
  it('限制并发且结果保持输入顺序', async () => {
    let active = 0
    let peak = 0
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active--
      return n * 2
    })
    expect(peak).toBeLessThanOrEqual(3)
    expect(out.map((r) => r.value)).toEqual([2, 4, 6, 8, 10, 12, 14])
    expect(out.every((r) => r.status === 'fulfilled')).toBe(true)
  })
  it('个别任务失败不影响其他任务', async () => {
    const out = await mapLimit([1, 2, 3, 4], 2, async (n) => {
      await new Promise((r) => setTimeout(r, 5))
      if (n === 2) throw new Error('boom')
      return n
    })
    expect(out[0]).toEqual({ status: 'fulfilled', value: 1 })
    expect(out[1].status).toBe('rejected')
    expect(out[1].reason.message).toBe('boom')
    expect(out[2]).toEqual({ status: 'fulfilled', value: 3 })
    expect(out[3]).toEqual({ status: 'fulfilled', value: 4 })
  })
})

describe('reorderSongs', () => {
  const list = ['a', 'b', 'c', 'd'].map((id) => ({ id }))
  const ids = (songs) => songs.map((s) => s.id)
  it('把单曲移动到目标之前/之后', () => {
    expect(ids(reorderSongs(list, ['d'], 'a', false))).toEqual(['d', 'a', 'b', 'c'])
    expect(ids(reorderSongs(list, ['a'], 'c', false))).toEqual(['b', 'a', 'c', 'd'])
    expect(ids(reorderSongs(list, ['a'], 'c', true))).toEqual(['b', 'c', 'a', 'd'])
  })
  it('多选保持原有相对顺序', () => {
    expect(ids(reorderSongs(list, ['d', 'b'], 'a', false))).toEqual(['b', 'd', 'a', 'c'])
  })
  it('目标是移动项或不存在时保持原数组', () => {
    expect(reorderSongs(list, ['b'], 'b')).toBe(list)
    expect(reorderSongs(list, ['x'], 'a')).toBe(list)
    expect(reorderSongs(list, ['a'], 'x')).toBe(list)
  })
  it('移动到末尾', () => {
    expect(ids(reorderSongs(list, ['a'], 'd', true))).toEqual(['b', 'c', 'd', 'a'])
  })
})
