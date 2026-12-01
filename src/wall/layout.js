// 海报墙的分带排版：把 columns × rows 的方格切成不重叠的矩形。
// 纯函数，不依赖 DOM；种子随机保证同一条带重渲染时布局稳定。

export const WALL_ROWS = 4
export const WALL_GAP = 10
export const WALL_MIN_COLUMNS = 3
export const WALL_MAX_COLUMNS = 10
export const WALL_TARGET_CELL = 165

export function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function wallColumns(width, pad = 24, gap = WALL_GAP) {
  const usable = Math.max(0, width - pad * 2)
  return Math.max(WALL_MIN_COLUMNS, Math.min(WALL_MAX_COLUMNS, Math.round(usable / WALL_TARGET_CELL)))
}

export function wallCell(width, columns, pad = 24, gap = WALL_GAP) {
  const usable = Math.max(0, width - pad * 2)
  return Math.max(48, (usable - (columns - 1) * gap) / columns)
}

export function wallBandHeight(cell, rows = WALL_ROWS, gap = WALL_GAP) {
  return rows * cell + (rows - 1) * gap
}

/**
 * 把 columns × rows 的网格切成不重叠的矩形。
 * 阅读顺序扫描，优先尝试大图，放不下就退回 1×1。
 * 返回 [{ c, r, w, h }]，保证每格恰好覆盖一次。
 */
export function tileGrid({ columns, rows = WALL_ROWS, seed = 1, featureRate = 0.16 } = {}) {
  const rnd = mulberry32(seed)
  const used = Array.from({ length: rows }, () => Array(columns).fill(false))
  const free = (r, c, w, h) => {
    if (c + w > columns || r + h > rows) return false
    for (let y = r; y < r + h; y++) {
      for (let x = c; x < c + w; x++) if (used[y][x]) return false
    }
    return true
  }
  const mark = (r, c, w, h) => {
    for (let y = r; y < r + h; y++) {
      for (let x = c; x < c + w; x++) used[y][x] = true
    }
  }
  const out = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      if (used[r][c]) continue
      const canBig = columns >= 5 && rows >= 2
      const canWide = columns >= 4
      let w = 1
      let h = 1
      const x = rnd()
      if (canBig && x < featureRate * 0.55 && free(r, c, 2, 2)) {
        w = 2
        h = 2
      } else if (canWide && x < featureRate && free(r, c, 2, 1)) {
        w = 2
      } else if (canWide && x < featureRate * 1.35 && free(r, c, 1, 2)) {
        h = 2
      }
      mark(r, c, w, h)
      out.push({ c, r, w, h })
    }
  }
  return out
}
