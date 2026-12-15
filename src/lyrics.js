// 歌词加载与缓存：歌词面板、全屏播放页和悬浮球共用
import { api } from './api'
import { parseLrc } from './lib'

const MAX = 200
const done = new Map() // id -> lines（已加载）
const pending = new Map() // id -> Promise<lines>

// NAS 内嵌歌词通常几十毫秒内返回。超过宽限仍没有结果时不再等 NAS，
// 让 LRCLIB 接管；LRCLIB 会提前并发发起，避免等 NAS 插件搜索超时后才开始。
const NAS_GRACE = 600
const EXTERNAL_DELAY = 250
const EXTERNAL_TIMEOUT = 7000
const SEARCH_TIMEOUT = 6000

/**
 * 带超时的 Promise。超时或失败时返回兜底值。
 * 返回的 Promise 带 cancel()，供 firstNonEmpty 在已经拿到结果后清掉计时器。
 */
export function withTimeout(promise, ms, fallback = '') {
  let timer = 0
  let settled = false
  const wrapped = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(fallback)
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(fallback)
      },
    )
  })
  wrapped.cancel = () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
  }
  return wrapped
}

/** 等待第一个非空结果；全部为空时返回空字符串。 */
export function firstNonEmpty(promises) {
  return new Promise((resolve) => {
    const list = Array.isArray(promises) ? promises : []
    let left = list.length
    let finished = false
    const finish = (value) => {
      if (finished) return
      finished = true
      for (const p of list) p?.cancel?.()
      resolve(value)
    }
    if (!left) return finish('')
    for (const p of list) {
      Promise.resolve(p).then(
        (value) => {
          if (String(value || '').trim()) finish(value)
          else if (--left === 0) finish('')
        },
        () => { if (--left === 0) finish('') },
      )
    }
  })
}

function externalLyrics(meta) {
  try {
    const p = globalThis.window?.dsm?.lyricsExternal?.({
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      duration: meta.duration,
    })
    if (!p) return Promise.resolve('')
    return Promise.resolve(p).then((r) => r?.lrc || '').catch(() => '')
  } catch {
    return Promise.resolve('')
  }
}

async function fetchLyricsText(meta) {
  let external = null
  const startExternal = () => (external ||= externalLyrics(meta))

  const timer = setTimeout(startExternal, EXTERNAL_DELAY)
  let embedded
  try {
    embedded = await withTimeout(api.lyricsEmbedded(meta), NAS_GRACE)
  } finally {
    clearTimeout(timer)
  }
  if (String(embedded || '').trim()) return embedded

  startExternal()
  return firstNonEmpty([
    withTimeout(external, EXTERNAL_TIMEOUT),
    withTimeout(api.lyricsSearch(meta), SEARCH_TIMEOUT),
  ])
}

// LRC 解析；没有时间戳的纯文本歌词也保留（time = -1，不滚动）
export function toLines(text) {
  const lines = parseLrc(text)
  if (!lines.length) {
    if (!text) return []
    return text.split(/\r?\n/).map((t) => t.replace(/\[[^\]]*\]/g, '').trim()).filter(Boolean).map((t) => ({ time: -1, text: t }))
  }
  return mergeTranslations(lines)
}

// 双语歌词的常见写法：原文与译文使用相同的时间戳（连续两行）。
// 只有至少 3 个不同时间点都出现同时间歌词组时，才按该格式合并；
// 避免普通重复歌词被误判成双语。
const SAME_TIME = 0.005
const hasText = (line) => !!String(line?.text || '').trim()
function sameTimeGroups(lines) {
  const groups = []
  for (const l of lines) {
    const prev = groups[groups.length - 1]
    if (prev && Math.abs(prev.time - l.time) < SAME_TIME) prev.lines.push(l)
    else groups.push({ time: l.time, lines: [l] })
  }
  return groups
}
function mergeTranslations(lines) {
  const groups = sameTimeGroups(lines)
  const translationGroups = groups.filter((g) => g.lines.filter(hasText).length >= 2)
  if (translationGroups.length < 3) return lines.map((l) => ({ ...l }))
  const out = []
  for (const g of groups) {
    const [first, ...rest] = g.lines
    const translation = rest.map((l) => l.text).filter((t) => String(t || '').trim()).join('\n')
    out.push(translation ? { ...first, translation } : { ...first })
  }
  return out
}

const hasLyricText = (line) => !!String(line?.text || '').trim()

/** 歌词里是否含译文（用于决定要不要显示翻译开关） */
export const hasTranslation = (lines) => lines.some((l) => l.translation)

/** 是否存在“下一句”（用于让胶囊尺寸在一首歌内保持恒定，避免伴奏句跳变） */
export function hasNextLyric(lines) {
  let found = false
  for (const line of lines) {
    if (!hasLyricText(line)) continue
    if (found) return true
    found = true
  }
  return false
}

export const peekLyrics = (id) => done.get(id)

export function loadLyrics(song) {
  const id = typeof song === 'string' ? song : song?.id
  if (!id) return Promise.resolve([])
  if (done.has(id)) return Promise.resolve(done.get(id))
  if (!pending.has(id)) {
    const meta = typeof song === 'string' ? { id } : song
    pending.set(id, (async () => {
      const text = await fetchLyricsText(meta)
      const lines = toLines(text)
      done.set(id, lines)
      if (done.size > MAX) done.delete(done.keys().next().value)
      return lines
    })().catch(() => []).finally(() => pending.delete(id)))
  }
  return pending.get(id)
}

/** 时间 t（秒）对应的歌词行下标；没有同步歌词时返回 -1 */
export function lineAt(lines, t) {
  if (!lines.length || lines[0].time < 0) return -1
  let lo = 0, hi = lines.length - 1, ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].time <= t) { ans = mid; lo = mid + 1 } else hi = mid - 1
  }
  return ans
}

/**
 * 两段歌词时间之间的线性进度（0~1）；没有有效区间时返回 0。
 * 悬浮歌词窗口只拿得到当前句的起止时间，直接用这个函数。
 */
export function progressBetween(start, end, t) {
  if (!(start >= 0) || !(end > start)) return 0
  if (!(t > start)) return 0
  return Math.min(1, (t - start) / (end - start))
}

/**
 * 当前句在“本句开始 → 下一句开始”之间的播放进度（0~1），用于行内卡拉 OK 式点亮。
 * LRC 只有逐句时间戳、没有逐字时间，所以按两句之间的时长线性推进；
 * 最后一句没有下一句时用歌曲总时长兜底，再不行就假设持续 2 秒。
 */
export function lineProgress(lines, index, t, fallbackEnd = 0) {
  const line = lines[index]
  if (!line || line.time < 0) return 0
  const start = line.time
  const nextTime = lines[index + 1]?.time
  const end = nextTime > start ? nextTime : (fallbackEnd > start ? fallbackEnd : start + 2)
  return progressBetween(start, end, t)
}

/** 从 from 之后找下一句真正有文本的歌词，跳过纯伴奏 / 间隔空行 */
function nextLyricLine(lines, from) {
  for (let i = from + 1; i < lines.length; i++) {
    if (hasLyricText(lines[i])) return { line: lines[i], index: i }
  }
  return { line: null, index: -1 }
}

/**
 * 悬浮歌词没有当前句 / 下一句时的兜底文案。
 * 关键点：歌词未加载完不能当作“纯音乐”；只有确实加载完且没有歌词时才显示纯音乐。
 */
export function lyricPlaceholder({ lyric, nextLyric, lyricsReady, hasLyrics, title } = {}) {
  if (lyric || nextLyric) return ''
  if (lyricsReady === true && !hasLyrics && title) return '纯音乐，请欣赏'
  return title || '未在播放'
}

/**
 * 悬浮歌词用的“一帧”：当前句原文 + 译文 + 下一句原文。
 * “下一句”会跳过伴奏 / 间隔空行；前奏时把首句作为“待播放”预告返回。
 * 同时带下一句的再下一句，方便伴奏期间仍显示真正的后续歌词而不是空行。
 * 纯函数，便于单测；当前句下标沿用 lineAt 的语义。
 */
export function lyricFrame(lines, t) {
  const i = lineAt(lines, t)
  const cur = i >= 0 ? lines[i] : null
  const next = nextLyricLine(lines, i)
  const afterNext = next.index >= 0 ? nextLyricLine(lines, next.index) : { line: null }
  return {
    index: i,
    lyric: cur?.text || '',
    lyricTrans: cur?.translation || '',
    nextLyric: next.line?.text || '',
    nextLyricTrans: next.line?.translation || '',
    nextNextLyric: afterNext.line?.text || '',
    nextNextLyricTrans: afterNext.line?.translation || '',
  }
}

/**
 * 自动滚动到当前句的目标位置：让当前句停在视口 anchor 比例处，并夹紧在 [0, maxScroll]。
 * lineTop 必须是当前句相对滚动容器内容顶部的位置（不能用 line.offsetTop：滚动容器
 * 未定位时 offsetTop 相对外层定位祖先，会把面板标题 / 翻译工具条高度算进去）。
 */
export function lyricScrollTarget({ lineTop, viewportHeight, scrollHeight, anchor = 0.32 }) {
  if (!Number.isFinite(lineTop) || !Number.isFinite(viewportHeight) || viewportHeight <= 0) return 0
  const total = Number.isFinite(scrollHeight) ? Math.max(0, scrollHeight) : 0
  const max = Math.max(0, total - viewportHeight)
  return Math.min(max, Math.max(0, lineTop - viewportHeight * anchor))
}
