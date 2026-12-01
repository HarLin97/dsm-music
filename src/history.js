// 最近播放：群晖 Audio Station 没有播放历史接口，历史只保存在本机。
// 按服务器隔离，避免切换 NAS 后记录混在一起；上限 200 条。
export const RECENT_LIMIT = 200
export const recentKey = (server) => 'dsm:recent:' + (server || 'default')

// localStorage 的 getter 本身也可能抛错（隐私模式/禁用存储），统一吞掉
const defaultStorage = () => {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

const snapshot = (song) => ({
  id: song.id,
  title: song.title || '未知歌曲',
  artist: song.artist || '',
  artistId: song.artistId || '',
  album: song.album || '',
  albumId: song.albumId || '',
  coverId: song.coverId || '',
  duration: song.duration || 0,
})

// 纯函数：把歌曲放到最前；同一首只留最新一条，并截断到上限
export function addRecent(entries, song, at = Date.now(), limit = RECENT_LIMIT) {
  if (!song?.id) return entries
  const time = Number(at)
  return [{ at: Number.isFinite(time) ? time : Date.now(), song: snapshot(song) }, ...entries.filter((e) => e?.song?.id !== song.id)].slice(0, limit)
}

export function dropRecent(entries, ids) {
  const drop = ids instanceof Set ? ids : new Set(ids)
  return entries.filter((e) => e?.song?.id && !drop.has(e.song.id))
}

// 资料库里有就用最新元数据（改名、换封面后仍然正确），没有就保留快照
export function resolveRecent(entries, library = []) {
  const byId = new Map(library.map((s) => [s.id, s]))
  return entries.map((e) => byId.get(e?.song?.id) || e?.song).filter((s) => s && s.id)
}

function read(server, storage = defaultStorage()) {
  try {
    const raw = storage?.getItem(recentKey(server))
    const value = raw ? JSON.parse(raw) : []
    return Array.isArray(value) ? value.filter((e) => e && e.song && e.song.id && Number.isFinite(e.at)) : []
  } catch { return [] }
}

function write(server, entries, storage = defaultStorage()) {
  try { storage?.setItem(recentKey(server), JSON.stringify(entries)) } catch {}
}

export function loadRecent(server, storage) { return read(server, storage) }

export function recordPlay(server, song, at = Date.now(), storage) {
  const next = addRecent(read(server, storage), song, at)
  write(server, next, storage)
  return next
}

export function removeRecentSongs(server, ids, storage) {
  const next = dropRecent(read(server, storage), ids)
  write(server, next, storage)
  return next
}
