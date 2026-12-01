import { describe, expect, it } from 'vitest'
import { WALL_ROWS, tileGrid, wallBandHeight, wallCell, wallColumns } from '../src/wall/layout.js'

const coverMap = (columns, tiles, rows = WALL_ROWS) => {
  const cells = Array.from({ length: rows }, () => Array(columns).fill(0))
  for (const t of tiles) {
    for (let r = t.r; r < t.r + t.h; r++) {
      for (let c = t.c; c < t.c + t.w; c++) cells[r][c]++
    }
  }
  return cells
}

describe('tileGrid', () => {
  it('每个格子恰好覆盖一次', () => {
    for (const columns of [3, 4, 5, 6, 8, 10]) {
      const tiles = tileGrid({ columns, rows: WALL_ROWS, seed: 42 })
      expect(coverMap(columns, tiles).flat().every((n) => n === 1)).toBe(true)
    }
  })

  it('矩形都在边界内', () => {
    for (const seed of [1, 2, 3, 99]) {
      const tiles = tileGrid({ columns: 8, rows: 4, seed })
      for (const t of tiles) {
        expect(t.c).toBeGreaterThanOrEqual(0)
        expect(t.r).toBeGreaterThanOrEqual(0)
        expect(t.c + t.w).toBeLessThanOrEqual(8)
        expect(t.r + t.h).toBeLessThanOrEqual(4)
        expect(t.w).toBeGreaterThanOrEqual(1)
        expect(t.h).toBeGreaterThanOrEqual(1)
      }
    }
  })

  it('同一种子结果固定，不同种子不同', () => {
    expect(tileGrid({ columns: 8, rows: 4, seed: 9 })).toEqual(tileGrid({ columns: 8, rows: 4, seed: 9 }))
    expect(tileGrid({ columns: 8, rows: 4, seed: 9 })).not.toEqual(tileGrid({ columns: 8, rows: 4, seed: 10 }))
  })

  it('宽屏偶尔出现大图，窄屏不出现', () => {
    const wide = tileGrid({ columns: 10, rows: 4, seed: 7 })
    expect(wide.some((t) => t.w * t.h > 1)).toBe(true)
    const narrow = tileGrid({ columns: 3, rows: 4, seed: 7 })
    expect(narrow.every((t) => t.w === 1 && t.h === 1)).toBe(true)
  })
})

describe('尺寸计算', () => {
  it('列数与格子宽度', () => {
    expect(wallColumns(1440)).toBe(8)
    expect(wallColumns(600)).toBe(3)
    expect(wallColumns(3840)).toBe(10)
    expect(wallColumns(300)).toBe(3)
    expect(wallCell(1440, 8)).toBeGreaterThan(140)
    expect(wallBandHeight(160, 4)).toBe(4 * 160 + 3 * 10)
  })
})
