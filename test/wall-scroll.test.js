import { describe, expect, it } from 'vitest'
import {
  MAX_SCROLL_RESIDUAL,
  nextScrollTarget,
  rebaseResidual,
  residualForTarget,
} from '../src/wall/scroll.js'

const quantize = (value, dpr) => Math.floor(value * dpr + 1e-9) / dpr

describe('海报墙自动滚动控制器', () => {
  it('按 20px/s 计算目标位置', () => {
    expect(nextScrollTarget({ scrollTop: 100, residual: 0, dt: 0.1, maxScroll: 1000 })).toBe(102)
    expect(nextScrollTarget({ scrollTop: 100, residual: 0.4, dt: 0.1, maxScroll: 1000 })).toBe(102.4)
  })

  it('不同系统缩放（含低于 50% 的页面缩放）下用实际 scrollTop 消除量化误差且保持单向', () => {
    for (const dpr of [1, 1.25, 1.5, 2, 0.5, 0.33, 0.25]) {
      const maxScroll = 1000
      let scrollTop = 120
      let residual = 0
      let previousVisual = scrollTop
      for (let i = 0; i < 240; i++) {
        const target = nextScrollTarget({ scrollTop, residual, dt: 1 / 60, maxScroll })
        const actual = quantize(target, dpr)
        residual = residualForTarget(target, actual)
        scrollTop = actual
        const visual = scrollTop + residual
        expect(visual).toBeGreaterThanOrEqual(previousVisual - 1e-9)
        expect(Math.abs(residual)).toBeLessThanOrEqual(MAX_SCROLL_RESIDUAL)
        previousVisual = visual
        expect(visual).toBeCloseTo(target, 9)
      }
      expect(scrollTop + residual - 120).toBeCloseTo(80, 1)
    }
  })

  it('底部夹紧后不继续积累不可达余量', () => {
    const maxScroll = 999.2
    const nativeMax = quantize(maxScroll, 1.25)
    let scrollTop = 960
    let residual = 0
    for (let i = 0; i < 300; i++) {
      const target = nextScrollTarget({ scrollTop, residual, dt: 1 / 60, maxScroll })
      const actual = Math.min(quantize(target, 1.25), nativeMax)
      residual = residualForTarget(target, actual)
      scrollTop = actual
      expect(Math.abs(residual)).toBeLessThan(1)
    }
    expect(nextScrollTarget({ scrollTop, residual, dt: 1, maxScroll })).toBe(maxScroll)
  })

  it('裁剪分带后按实际 scrollTop 重建余量并保持同一元素视觉位置', () => {
    const visual = 3000.6
    const removedDistance = 710
    const actual = quantize(visual - removedDistance, 1.25)
    const residual = rebaseResidual({ visual, shift: removedDistance, actualScrollTop: actual })
    expect(actual + residual).toBeCloseTo(visual - removedDistance, 9)
  })

  it('底部裁剪时余量被 maxScroll 夹紧，不越出界', () => {
    const maxScroll = 2000
    const visual = 2750
    const shift = 710
    const actual = quantize(maxScroll, 1.25)
    const residual = rebaseResidual({ visual, shift, actualScrollTop: actual, maxScroll })
    expect(actual + residual).toBeCloseTo(maxScroll, 9)
  })

  it('手动改变 scrollTop 后从新位置继续，不追回旧位置', () => {
    const manualScrollTop = 800
    const staleResidual = 0.7
    expect(nextScrollTarget({ scrollTop: manualScrollTop, residual: staleResidual, dt: 0.1, maxScroll: 900 })).toBe(802.7)
  })

  it('单帧时间被夹紧，暂停恢复时不追赶', () => {
    expect(nextScrollTarget({ scrollTop: 100, residual: 0, dt: 2, maxScroll: 1000 })).toBe(102)
    expect(nextScrollTarget({ scrollTop: 100, residual: 0, dt: -1, maxScroll: 1000 })).toBe(100)
  })
})
