import { describe, expect, it } from 'vitest'
import { fmtTime, fmtTotal, pickRandom, shuffled } from '../src/lib.js'

describe('fmtTime', () => {
  it.each([[0, '0:00'], [5.9, '0:05'], [65, '1:05'], [3600, '60:00'], [-3, '0:00'], [NaN, '0:00'], [Infinity, '0:00']])('%s → %s', (s, out) => expect(fmtTime(s)).toBe(out))
})

describe('fmtTotal', () => {
  it('不足一小时', () => expect(fmtTotal(42 * 60)).toBe('42 分钟'))
  it('超过一小时', () => expect(fmtTotal(125 * 60)).toBe('2 小时 5 分钟'))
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
