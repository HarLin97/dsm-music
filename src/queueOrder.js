// 播放队列的顺序映射（纯函数）。
// 歌单里可能有同一首歌出现多次（相同 id）；随机播放开关与重启恢复都必须按“出现位置”
// 而不是歌曲 id 往返定位，否则会跳到另一处重复歌曲，导致下一首不对。
import { shuffled } from './lib'

/** 生成随机播放顺序（original 下标数组）：第一项固定为当前曲目，其余随机 */
export function buildShuffleOrder(length, startIndex) {
  if (!(length > 0)) return []
  const first = Number.isInteger(startIndex) && startIndex >= 0 && startIndex < length ? startIndex : 0
  const rest = Array.from({ length }, (_, i) => i).filter((i) => i !== first)
  return [first, ...shuffled(rest)]
}

/**
 * 顺序模式下从选中曲目开始循环排列（original 下标数组）：选中项在队首，随后按原顺序接
 * 列表其余歌曲，末尾回到列表开头。海报墙点击任意封面时，即使选中曲目在列表靠后位置，
 * 播完它也能继续把整个当前列表放完（重复关闭时放完一轮即停，重复全部时继续循环）。
 */
export function buildRotatedOrder(length, startIndex) {
  if (!(length > 0)) return []
  const first = Number.isInteger(startIndex) && startIndex >= 0 && startIndex < length ? startIndex : 0
  return Array.from({ length }, (_, k) => (first + k) % length)
}

/**
 * 找到 queue[index] 在 original 中对应的出现位置。
 * - originMap（随机队列持久化的下标映射）存在且有效时最准确（重启后也成立）
 * - 否则同一批对象可直接按引用匹配
 * - 关闭随机后 queue 与 original 同序，可按 index 对齐；最后才退回按 id 找第一处
 */
export function resolveOriginalIndex({ original, queue, index, originMap }) {
  if (!Array.isArray(original) || !original.length) return 0
  const cur = Array.isArray(queue) ? queue[index] : undefined
  if (!cur) return 0
  const mapped = Array.isArray(originMap) && originMap.length === queue.length ? originMap[index] : -1
  if (Number.isInteger(mapped) && mapped >= 0 && mapped < original.length && original[mapped]?.id === cur.id) return mapped
  const byRef = original.indexOf(cur)
  if (byRef >= 0) return byRef
  if (original[index]?.id === cur.id) return index
  const byId = original.findIndex((song) => song?.id === cur.id)
  return byId >= 0 ? byId : 0
}
