import { describe, expect, it } from 'vitest'
import { buildRotatedOrder, buildShuffleOrder, resolveOriginalIndex } from '../src/queueOrder.js'

const song = (id, n = 0) => ({ id, title: `${id}#${n}` })

describe('播放队列顺序映射', () => {
  it('随机顺序是完整排列，且当前曲目固定在首位', () => {
    for (const start of [0, 2, 4]) {
      const order = buildShuffleOrder(5, start)
      expect(order).toHaveLength(5)
      expect(order[0]).toBe(start)
      expect([...order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4])
    }
    expect(buildShuffleOrder(0, 0)).toEqual([])
    const fallback = buildShuffleOrder(3, 99)
    expect(fallback[0]).toBe(0)
    expect([...fallback].sort((a, b) => a - b)).toEqual([0, 1, 2])
  })

  it('顺序循环排列从选中曲目开始，末尾回到列表开头', () => {
    expect(buildRotatedOrder(5, 2)).toEqual([2, 3, 4, 0, 1])
    expect(buildRotatedOrder(5, 0)).toEqual([0, 1, 2, 3, 4])
    expect(buildRotatedOrder(4, 3)).toEqual([3, 0, 1, 2])
    expect(buildRotatedOrder(0, 0)).toEqual([])
    expect(buildRotatedOrder(3, 99)).toEqual([0, 1, 2])
  })

  it('同一批对象按引用区分重复歌曲的出现位置', () => {
    const a1 = song('a', 1), a2 = song('a', 2), b = song('b'), c = song('c')
    const original = [a1, b, a2, c]
    const queue = [a2, c, a1, b]
    expect(resolveOriginalIndex({ original, queue, index: 0 })).toBe(2)
    expect(resolveOriginalIndex({ original, queue, index: 2 })).toBe(0)
    expect(resolveOriginalIndex({ original, queue, index: 1 })).toBe(3)
  })

  it('重启后队列与原始列表是两批对象，仍按 originMap 对应到正确的重复项', () => {
    const original = [song('a', 1), song('b'), song('a', 2), song('c')]
    const queue = [song('a', 2), song('c'), song('a', 1), song('b')]
    const originMap = [2, 3, 0, 1]
    expect(resolveOriginalIndex({ original, queue, index: 0, originMap })).toBe(2)
    expect(resolveOriginalIndex({ original, queue, index: 2, originMap })).toBe(0)
    // 当前播放位置在队列中间时同样成立
    expect(resolveOriginalIndex({ original, queue, index: 1, originMap })).toBe(3)
  })

  it('没有 originMap 的旧数据退回按 id 查找；关闭随机的同序队列按 index 对齐', () => {
    const original = [song('a', 1), song('b'), song('a', 2), song('c')]
    const shuffledQueue = [song('a', 2), song('c'), song('a', 1), song('b')]
    expect(resolveOriginalIndex({ original, queue: shuffledQueue, index: 0 })).toBe(0)
    const orderedQueue = [song('a', 1), song('b'), song('a', 2), song('c')]
    expect(resolveOriginalIndex({ original, queue: orderedQueue, index: 2 })).toBe(2)
  })
})
