export const WALL_SCROLL_SPEED = 20 // CSS px/s
// Chromium 把 scrollTop 量化到设备像素（1/dpr CSS px）；最低 25% 缩放时步长可达 4px。
// 余量上限必须覆盖一个量化步长，否则低缩放下目标永远到不了下一格，自动滚动会停住。
export const MAX_SCROLL_RESIDUAL = 4
const MAX_FRAME_SECONDS = 0.1

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

export function nextScrollTarget({ scrollTop, residual = 0, dt, maxScroll, speed = WALL_SCROLL_SPEED }) {
  const safeTop = Number.isFinite(scrollTop) ? scrollTop : 0
  const safeResidual = Number.isFinite(residual) ? residual : 0
  const safeMax = Number.isFinite(maxScroll) ? Math.max(0, maxScroll) : 0
  const elapsed = Number.isFinite(dt) ? clamp(dt, 0, MAX_FRAME_SECONDS) : 0
  return clamp(safeTop + safeResidual + speed * elapsed, 0, safeMax)
}

export function residualForTarget(target, actualScrollTop) {
  const drift = Number.isFinite(target) && Number.isFinite(actualScrollTop)
    ? target - actualScrollTop
    : 0
  return clamp(drift, -MAX_SCROLL_RESIDUAL, MAX_SCROLL_RESIDUAL)
}

export function rebaseResidual({ visual, shift = 0, actualScrollTop, maxScroll = Infinity }) {
  const limit = Number.isFinite(maxScroll) ? Math.max(0, maxScroll) : Infinity
  const target = Math.min(limit, Math.max(0, visual - shift))
  return residualForTarget(target, actualScrollTop)
}
