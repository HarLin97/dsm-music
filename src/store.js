import { create } from 'zustand'
import { api, streamUrl, invalidate } from './api'
import { acquireCover, prefetchCover, setCoverScope } from './covers'
import { clearCoverColors, mapLimit } from './lib'
import { buildRotatedOrder, buildShuffleOrder, resolveOriginalIndex } from './queueOrder'
import { hasNextLyric, hasTranslation, lyricFrame, loadLyrics } from './lyrics'
import { applyMotion } from './motion'
import { DEFAULT_WALLPAPER, applyPalette, isPalette } from './appearance'
import { recordPlay } from './history'

const LS = {
  get(k, d) { try { const v = localStorage.getItem('dsm:' + k); return v === null ? d : JSON.parse(v) } catch { return d } },
  set(k, v) { try { localStorage.setItem('dsm:' + k, JSON.stringify(v)) } catch {} },
}

// ---------- 单例 audio ----------
const audio = new Audio()
audio.preload = 'auto'
let pendingSeek = 0
// 当前这次加载是否已计入最近播放。缓冲恢复会再次触发 playing，不能重复记录。
let reportedPlayId = ''

// 整理菜单项：去掉假值，合并连续分隔线，去掉首尾分隔线（子菜单同理）
function tidyMenu(items) {
  const out = []
  for (const it of items.filter(Boolean)) {
    if (it === '-') { if (out.length && out[out.length - 1] !== '-') out.push('-'); continue }
    out.push(it.children ? { ...it, children: tidyMenu(it.children) } : it)
  }
  while (out[out.length - 1] === '-') out.pop()
  return out
}

// ---------- UI / 提示 / 菜单 ----------
export const useUI = create((set, get) => ({
  toast: null,
  menu: null, // { x, y, items }
  dialog: null, // { title, ... }
  panel: null, // null | 'lyrics' | 'queue'
  fullPlayer: false,
  wallOpen: false,
  wallChromeHidden: false,
  playlists: [],
  theme: LS.get('theme', 'system'),
  palette: isPalette(LS.get('palette', 'red')) ? LS.get('palette', 'red') : 'red',
  wallpaper: { ...DEFAULT_WALLPAPER, ...LS.get('wallpaper', {}) },
  wallpaperUrl: '', // 自选图片的 blob URL（图片本身存在主进程的 userData 里）
  appearanceOpen: false,
  mcpSettingsOpen: false,
  motion: LS.get('motion', 'on'),
  wallAuto: LS.get('wallAuto', null), // null = 跟随“动画效果”设置
  sidebarCollapsed: LS.get('sbCollapsed', false),
  translation: LS.get('translation', true), // 双语歌词是否显示译文
  lyricsSettingsOpen: false,
  floatingLyrics: false, // 悬浮歌词窗口是否开启（真实状态以主进程 prefs 为准）
  lyricsStyle: {}, // 悬浮歌词样式（主进程 prefs.lyricsStyle）
  lyricsStyleSeq: 0, // 丢弃过期样式写入响应，避免快速拖动滑块时旧值覆盖新值
  lyricsBackgroundUrl: '', // 悬浮歌词自定义背景的 blob URL（图片本身存在主进程 userData 里）
  pageTitle: '', // 当前页面标题，滚动后显示在顶部导航条里
  scrolled: false,
  tagEditor: null, // 正在编辑标签的歌曲

  showToast(text) {
    const id = Date.now()
    set({ toast: { id, text } })
    setTimeout(() => get().toast?.id === id && set({ toast: null }), 2200)
  },
  openMenu: (x, y, items) => set({ menu: { x, y, items: tidyMenu(items) } }),
  closeMenu: () => set({ menu: null }),
  openDialog: (dialog) => set({ dialog }),
  closeDialog: () => set({ dialog: null }),
  togglePanel: (p) => set((s) => ({ panel: s.panel === p ? null : p })),
  closePanel: () => set({ panel: null }),
  toggleSidebar: () => set((s) => { LS.set('sbCollapsed', !s.sidebarCollapsed); return { sidebarCollapsed: !s.sidebarCollapsed } }),
  toggleTranslation: () => set((s) => { LS.set('translation', !s.translation); return { translation: !s.translation } }),
  openLyricsSettings: () => set({ lyricsSettingsOpen: true }),
  closeLyricsSettings: () => set({ lyricsSettingsOpen: false }),
  openTagEditor: (songs) => set({ tagEditor: Array.isArray(songs) ? songs : songs ? [songs] : null }),
  closeTagEditor: () => set({ tagEditor: null }),
  async loadLyricsPrefs() {
    const r = await window.dsm.lyricsGet?.().catch(() => null)
    if (!r) return
    set({ floatingLyrics: !!r.on, lyricsStyle: r.style || {} })
    get().loadLyricsBackground()
  },
  async loadLyricsBackground() {
    const r = await window.dsm.getLyricsBackground?.().catch(() => null)
    const old = get().lyricsBackgroundUrl
    if (!r?.data) {
      if (old) URL.revokeObjectURL(old)
      set({ lyricsBackgroundUrl: '' })
      if (get().lyricsStyle?.customImage) get().setLyricsStyle({ customImage: false })
      return
    }
    const next = URL.createObjectURL(new Blob([r.data], { type: r.type }))
    set({ lyricsBackgroundUrl: next })
    if (old) URL.revokeObjectURL(old)
  },
  async chooseLyricsBackground() {
    const r = await window.dsm.chooseLyricsBackground?.()
    if (r?.cancelled) return false
    if (!r?.ok) { get().showToast(r?.error || '无法使用这张图片'); return false }
    await get().loadLyricsBackground()
    return true
  },
  async removeLyricsBackground() {
    await window.dsm.clearLyricsBackground?.()
    const old = get().lyricsBackgroundUrl
    if (old) URL.revokeObjectURL(old)
    set({ lyricsBackgroundUrl: '' })
  },
  async setFloatingLyrics(on) {
    set({ floatingLyrics: !!on })
    const v = await window.dsm.lyricsSetOn?.(!!on).catch(() => !!on)
    set({ floatingLyrics: !!v })
  },
  async setLyricsStyle(patch) {
    const lyricsStyle = { ...get().lyricsStyle, ...patch }
    set({ lyricsStyle })
    const seq = (get().lyricsStyleSeq || 0) + 1
    set({ lyricsStyleSeq: seq })
    const saved = await window.dsm.lyricsSetStyle?.(patch).catch(() => lyricsStyle)
    if (get().lyricsStyleSeq !== seq) return
    set({ lyricsStyle: saved || lyricsStyle })
  },
  async resetLyricsStyle() {
    const seq = (get().lyricsStyleSeq || 0) + 1
    set({ lyricsStyle: {}, lyricsStyleSeq: seq })
    const saved = await window.dsm.lyricsResetStyle?.().catch(() => ({}))
    if (get().lyricsStyleSeq !== seq) return
    set({ lyricsStyle: saved || {} })
  },
  setPageTitle: (pageTitle) => set({ pageTitle }),
  setScrolled: (scrolled) => set((s) => (s.scrolled === scrolled ? s : { scrolled })),
  setFullPlayer: (v) => set({ fullPlayer: v }),
  setMotion(mode) {
    LS.set('motion', mode)
    applyMotion(mode)
    set({ motion: mode })
  },
  setWallAuto(on) {
    LS.set('wallAuto', !!on)
    set({ wallAuto: !!on })
  },
  setWallChromeHidden(hidden) {
    if (get().wallChromeHidden === !!hidden) return
    set({ wallChromeHidden: !!hidden })
  },
  setTheme(mode) {
    LS.set('theme', mode)
    window.dsm.setTheme(mode)
    set({ theme: mode })
  },
  setPalette(id) {
    if (!isPalette(id)) return
    LS.set('palette', id)
    applyPalette(id)
    set({ palette: id })
  },
  setWallpaper(patch) {
    const wallpaper = { ...get().wallpaper, ...patch }
    LS.set('wallpaper', wallpaper)
    set({ wallpaper })
  },
  // 读取自选壁纸（即使当前用的是内置壁纸，也要给设置面板显示缩略图）；
  // 文件不在了（例如换了电脑数据目录）而当前又选着它，就退回无壁纸
  async loadWallpaper() {
    const r = await window.dsm.getWallpaper?.().catch(() => null)
    if (!r?.data) {
      if (get().wallpaper.kind === 'custom') get().setWallpaper({ kind: 'none' })
      return
    }
    const old = get().wallpaperUrl
    set({ wallpaperUrl: URL.createObjectURL(new Blob([r.data], { type: r.type })) })
    if (old) URL.revokeObjectURL(old)
  },
  async chooseWallpaper() {
    const r = await window.dsm.chooseWallpaper()
    if (r.cancelled) return
    if (!r.ok) return get().showToast(r.error || '无法使用这张图片')
    get().setWallpaper({ kind: 'custom' })
    await get().loadWallpaper()
  },
  async removeCustomWallpaper() {
    await window.dsm.clearWallpaper()
    const old = get().wallpaperUrl
    if (old) URL.revokeObjectURL(old)
    set({ wallpaperUrl: '' })
    if (get().wallpaper.kind === 'custom') get().setWallpaper({ kind: 'none' })
  },
  openAppearance: () => set({ appearanceOpen: true }),
  closeAppearance: () => set({ appearanceOpen: false }),
  openMcpSettings: () => set({ mcpSettingsOpen: true }),
  closeMcpSettings: () => set({ mcpSettingsOpen: false }),

  async loadPlaylists() {
    try { set({ playlists: await api.playlists() }) } catch {}
  },
  async createPlaylist(name, songs = []) {
    try {
      const id = await api.createPlaylist(name)
      if (songs.length) await api.addToPlaylist(id, songs.map((s) => s.id))
      await get().loadPlaylists()
      get().showToast(`已创建播放列表“${name}”`)
      return id
    } catch (e) {
      get().showToast('创建失败：' + e.message)
      return ''
    }
  },
  async addToPlaylist(pl, songs) {
    if (!songs?.length) return
    try {
      await api.addToPlaylist(pl.id, songs.map((s) => s.id))
      await get().loadPlaylists()
      window.dispatchEvent(new CustomEvent('dsm:playlist-changed', { detail: pl.id }))
      get().showToast(`已添加到“${pl.name}”`)
    } catch (e) {
      get().showToast('添加失败：' + e.message)
    }
  },
  async favoriteSongs(songs) {
    const seen = new Set()
    const todo = (songs || []).filter((s) => s?.id && !s.favorite && !seen.has(s.id) && seen.add(s.id))
    if (!todo.length) return get().showToast('已在“喜欢的歌曲”中')
    const ids = new Set(todo.map((s) => s.id))
    const before = new Map(todo.map((s) => [s.id, s.rating || 0]))
    const patch = (list) => list.map((s) => (ids.has(s.id) ? { ...s, favorite: true, rating: 5 } : s))
    const p = usePlayer.getState()
    usePlayer.setState({ queue: patch(p.queue), original: patch(p.original) })
    usePlayer.getState()._persist()

    const results = await mapLimit(todo, 4, (s) => api.setFavorite(s.id, true))
    const failed = new Set(todo.filter((_, i) => results[i].status === 'rejected').map((s) => s.id))
    const done = todo.filter((s) => !failed.has(s.id))

    if (failed.size) {
      const undo = (list) => list.map((s) => (failed.has(s.id) ? { ...s, favorite: false, rating: before.get(s.id) || 0 } : s))
      usePlayer.setState({ queue: undo(usePlayer.getState().queue), original: undo(usePlayer.getState().original) })
      usePlayer.getState()._persist()
    }
    const changes = todo.map((s) => (failed.has(s.id)
      ? { id: s.id, favorite: false, rating: before.get(s.id) || 0 }
      : { id: s.id, favorite: true, rating: 5 }))
    window.dispatchEvent(new CustomEvent('dsm:favorites-changed', { detail: { changes } }))
    if (failed.size) {
      get().showToast(`${done.length} 首已添加，${failed.size} 首失败`)
    } else {
      get().showToast(`已将 ${done.length} 首歌曲添加到“喜欢的歌曲”`)
    }
  },
}))

// ---------- 鉴权 ----------
export const useAuth = create((set, get) => ({
  status: 'loading', // loading | out | in
  account: '',
  server: '',
  async restore() {
    try {
      const r = await window.dsm.restore()
      if (r.ok) {
        if (setCoverScope(r.server)) clearCoverColors()
        set({ status: 'in', account: r.account, server: r.server })
        if (r.offline && r.error) useUI.getState().showToast(r.error)
        useUI.getState().loadPlaylists()
      } else set({ status: 'out' })
    } catch {
      set({ status: 'out' })
    }
  },
  async login(form) {
    try {
      const r = await window.dsm.login(form)
      if (r.ok) {
        const prev = get().server
        if (prev && r.server !== prev) usePlayer.getState().stop()
        if (setCoverScope(r.server)) clearCoverColors()
        set({ status: 'in', account: r.account, server: r.server })
        useUI.getState().loadPlaylists()
      }
      return r
    } catch (e) {
      return { ok: false, error: e.message }
    }
  },
  async logout() {
    usePlayer.getState().stop()
    set({ status: 'out', account: '', server: '' })
    setCoverScope('')
    clearCoverColors()
    try { await window.dsm.logout() } catch {}
    invalidate('')
  },
}))

// ---------- 播放器 ----------
const saved = LS.get('queue', { queue: [], index: -1 })

export const usePlayer = create((set, get) => ({
  queue: saved.queue || [],
  original: saved.original || saved.queue || [],
  // 随机播放时 queue 每项在 original 中的下标（与 queue 等长）；用于重启后仍能区分重复歌曲的当前位置
  originMap: Array.isArray(saved.originMap) ? saved.originMap : null,
  index: saved.index ?? -1,
  playing: false,
  loading: false,
  currentTime: 0,
  duration: 0,
  volume: LS.get('volume', 0.8),
  muted: false,
  shuffle: LS.get('shuffle', false),
  repeat: LS.get('repeat', 'off'), // off | all | one

  _persist() {
    const { queue, original, index, originMap } = get()
    LS.set('queue', { queue, original, index, originMap })
  },

  _load(song, autoplay = true, start = 0) {
    pendingSeek = 0
    reportedPlayId = ''
    audio.src = streamUrl(song.id)
    audio.currentTime = 0
    if (start > 0) {
      const src = audio.src
      audio.addEventListener('loadedmetadata', () => { if (audio.src === src) audio.currentTime = start }, { once: true })
    }
    set({ currentTime: start, duration: song.duration || 0, loading: true })
    if (autoplay) audio.play().catch(() => {})
    updateMediaSession(song)
    savePosition(song.id, start)
    setTimeout(prefetchUpcoming, 1500) // 让当前歌曲的音频和封面先走
  },

  /** 播放一组歌曲，从 startIndex 开始；shuffleAll 时随机排序；wrap 时顺序模式下从该曲循环排到队首 */
  play(songs, startIndex = 0, { shuffle, wrap } = {}) {
    if (!songs.length) return
    const useShuffle = shuffle ?? get().shuffle
    let queue = songs
    let index = startIndex
    let originMap = null
    if (useShuffle) {
      const order = buildShuffleOrder(songs.length, startIndex)
      queue = order.map((i) => songs[i])
      originMap = order
      index = 0
    } else if (wrap) {
      const order = buildRotatedOrder(songs.length, startIndex)
      queue = order.map((i) => songs[i])
      originMap = order
      index = 0
    }
    set({ queue, original: songs, index, shuffle: useShuffle, originMap })
    LS.set('shuffle', useShuffle)
    get()._load(queue[index])
    get()._persist()
  },

  playShuffled(songs) { get().play(songs, Math.floor(Math.random() * songs.length), { shuffle: true }) },

  playIndex(i) {
    const song = get().queue[i]
    if (!song) return
    set({ index: i })
    get()._load(song)
    get()._persist()
  },

  /** 标签修改后同步播放器里的歌曲信息（包括当前播放条和媒体会话） */
  updateSong(id, patch) {
    const same = (s) => s && s.id === id
    const queue = get().queue.map((s) => (same(s) ? { ...s, ...patch } : s))
    const original = get().original.map((s) => (same(s) ? { ...s, ...patch } : s))
    set({ queue, original })
    get()._persist()
    const cur = queue[get().index]
    if (same(cur)) updateMediaSession(cur)
  },

  playNext(songs) {
    const { queue, index } = get()
    if (!queue.length) return get().play(songs, 0, { shuffle: false })
    const q = [...queue]
    q.splice(index + 1, 0, ...songs)
    set({ queue: q, original: [...get().original, ...songs], originMap: null })
    get()._persist()
    useUI.getState().showToast('将在接下来播放')
  },

  addToQueue(songs) {
    const { queue } = get()
    if (!queue.length) return get().play(songs, 0, { shuffle: false })
    set({ queue: [...queue, ...songs], original: [...get().original, ...songs], originMap: null })
    get()._persist()
    useUI.getState().showToast('已添加到播放队列')
  },

  removeFromQueue(i) {
    const { queue, original, index, originMap } = get()
    if (i === index || !queue[i]) return
    const q = queue.filter((_, k) => k !== i)
    // original 是关闭随机播放时恢复的顺序，也要去掉这一首，否则关闭随机后它又会回来
    let o = -1
    if (Array.isArray(originMap) && originMap.length === queue.length) {
      const mapped = originMap[i]
      if (mapped >= 0 && mapped < original.length && original[mapped]?.id === queue[i].id) o = mapped
    }
    if (o < 0) o = original.findIndex((s) => s.id === queue[i].id)
    set({ queue: q, original: o < 0 ? original : original.filter((_, k) => k !== o), originMap: null, index: i < index ? index - 1 : index })
    get()._persist()
  },

  clearUpcoming() {
    const { queue, original, index } = get()
    const kept = queue.slice(0, index + 1)
    const ids = new Set(kept.map((s) => s.id))
    set({ queue: kept, original: original.filter((s) => ids.has(s.id)), originMap: null })
    get()._persist()
  },

  toggle() {
    const { queue, index } = get()
    if (!queue[index]) return
    if (!audio.src) get()._load(queue[index], true, pendingSeek)
    else if (audio.paused) audio.play().catch(() => {})
    else audio.pause()
  },

  pause() {
    if (!audio.paused) audio.pause()
  },

  resume() {
    const s = get()
    const song = s.queue[s.index]
    if (!song || !audio.paused) return
    if (!audio.src) get()._load(song, true, pendingSeek)
    else audio.play().catch(() => {})
  },

  setShuffle(on) {
    const { shuffle } = get()
    if (!!on !== shuffle) get().toggleShuffle()
  },

  setRepeat(mode) {
    if (!['off', 'all', 'one'].includes(mode)) return
    LS.set('repeat', mode)
    set({ repeat: mode })
  },

  next(auto = false) {
    const { queue, index, repeat } = get()
    if (!queue.length) return
    if (auto && repeat === 'one') { audio.currentTime = 0; audio.play().catch(() => {}); return }
    if (index + 1 < queue.length) get().playIndex(index + 1)
    else if (repeat === 'all' || !auto) get().playIndex(0)
    else { audio.pause(); audio.currentTime = 0; set({ playing: false, currentTime: 0 }) }
  },

  prev() {
    const { queue, index } = get()
    if (!queue.length) return
    if (audio.currentTime > 3 || pendingSeek > 3 || index === 0) { get().seek(0); return }
    get().playIndex(index - 1)
  },

  seek(t) {
    if (!Number.isFinite(t)) return
    t = Math.max(0, t)
    if (!audio.src) { pendingSeek = t; set({ currentTime: t }); return } // 尚未加载：开始播放时再跳转
    audio.currentTime = t
    set({ currentTime: audio.currentTime })
  },

  setVolume(v) {
    v = Math.min(1, Math.max(0, v))
    audio.volume = v
    audio.muted = false
    LS.set('volume', v)
    set({ volume: v, muted: false })
  },

  toggleMute() {
    audio.muted = !audio.muted
    set({ muted: audio.muted })
  },

  toggleShuffle() {
    const { shuffle, queue, original, index, originMap } = get()
    const cur = queue[index]
    const on = !shuffle
    let q = queue, i = index, map = originMap
    if (cur) {
      if (on) {
        // 只移除当前这一处（歌单里可能有同 id 的重复歌曲），不要把该歌曲的所有出现都过滤掉
        const at = resolveOriginalIndex({ original, queue, index, originMap })
        const order = buildShuffleOrder(original.length, at)
        q = order.map((k) => original[k])
        map = order
        i = 0
      } else {
        // 按出现位置恢复原始顺序（含重启恢复后的重复歌曲）
        q = original
        map = null
        i = resolveOriginalIndex({ original, queue, index, originMap })
      }
    }
    LS.set('shuffle', on)
    set({ shuffle: on, queue: q, index: i, originMap: map })
    get()._persist()
  },

  cycleRepeat() {
    const r = { off: 'all', all: 'one', one: 'off' }[get().repeat]
    LS.set('repeat', r)
    set({ repeat: r })
  },

  async toggleFavorite(song) {
    if (!song?.id) return
    const on = !song.favorite
    const prevRating = song.rating || 0
    const patch = (list) => list.map((s) => (s.id === song.id ? { ...s, favorite: on, rating: on ? 5 : 0 } : s))
    set({ queue: patch(get().queue), original: patch(get().original) })
    get()._persist()
    const req = api.setFavorite(song.id, on)
    window.dispatchEvent(new CustomEvent('dsm:favorite-changed', { detail: { id: song.id, favorite: on, rating: on ? 5 : 0 } }))
    try {
      await req
      useUI.getState().showToast(on ? '已添加到“喜欢的歌曲”' : '已从“喜欢的歌曲”移除')
    } catch (e) {
      const undo = (list) => list.map((s) => (s.id === song.id ? { ...s, favorite: !on, rating: prevRating } : s))
      set({ queue: undo(get().queue), original: undo(get().original) })
      get()._persist()
      window.dispatchEvent(new CustomEvent('dsm:favorite-changed', { detail: { id: song.id, favorite: !on, rating: prevRating } }))
      useUI.getState().showToast('操作失败：' + e.message)
    }
  },

  stop() {
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
    pendingSeek = 0
    art?.release()
    art = null
    set({ queue: [], original: [], originMap: null, index: -1, playing: false, currentTime: 0, duration: 0 })
    LS.set('queue', { queue: [], original: [], index: -1, originMap: null })
    LS.set('position', null)
  },
}))

// ---------- 播放位置（重启后从上次的位置继续） ----------
let lastSaved = 0
function savePosition(id, t) {
  lastSaved = performance.now()
  LS.set('position', { id, t: Math.floor(t) })
}
const saveCurrentPosition = () => {
  const song = usePlayer.getState().queue[usePlayer.getState().index]
  if (song && audio.src) savePosition(song.id, audio.currentTime)
}
audio.addEventListener('pause', saveCurrentPosition)
window.addEventListener('beforeunload', saveCurrentPosition)

// ---------- audio 事件 ----------
audio.volume = usePlayer.getState().volume
audio.addEventListener('play', () => usePlayer.setState({ playing: true }))
audio.addEventListener('pause', () => usePlayer.setState({ playing: false }))
audio.addEventListener('playing', () => {
  usePlayer.setState({ loading: false, playing: true })
  const song = usePlayer.getState().queue[usePlayer.getState().index]
  if (song?.id && song.id !== reportedPlayId) {
    reportedPlayId = song.id
    recordPlay(useAuth.getState().server, song)
    window.dispatchEvent(new CustomEvent('dsm:recent-changed'))
  }
})
audio.addEventListener('waiting', () => usePlayer.setState({ loading: true }))
audio.addEventListener('ended', () => usePlayer.getState().next(true))
audio.addEventListener('loadedmetadata', () => {
  if (Number.isFinite(audio.duration)) usePlayer.setState({ duration: audio.duration })
})
let lastTick = 0
audio.addEventListener('timeupdate', () => {
  const now = performance.now()
  if (now - lastTick < 200) return
  lastTick = now
  usePlayer.setState({ currentTime: audio.currentTime })
  if (now - lastSaved > 5000) saveCurrentPosition()
  if ('mediaSession' in navigator && Number.isFinite(audio.duration)) {
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: audio.currentTime, playbackRate: 1 }) } catch {}
  }
})
audio.addEventListener('error', () => {
  const song = usePlayer.getState().queue[usePlayer.getState().index]
  if (!song || !audio.src) return
  usePlayer.setState({ loading: false })
  useUI.getState().showToast(`无法播放“${song.title}”，已跳到下一首`)
  setTimeout(() => {
    const p = usePlayer.getState()
    if (p.queue[p.index]?.id === song.id && p.queue.length > 1) p.next(true)
  }, 800)
})

// ---------- 系统媒体控制（SMTC / 媒体键） ----------
// MediaSession 只接受 http/https/data/blob 封面，用封面缓存里的 blob URL（600 尺寸足够，原图可能有几 MB）。
// 占用当前歌曲的封面直到切歌，避免被回收
let art = null
function updateMediaSession(song) {
  if (!('mediaSession' in navigator)) return
  const meta = { title: song.title, artist: song.artist, album: song.album }
  navigator.mediaSession.metadata = new MediaMetadata(meta)
  art?.release()
  art = song.coverId ? acquireCover(song.coverId, 600, true) : null
  art?.promise.then((url) => {
    if (!url || usePlayer.getState().queue[usePlayer.getState().index]?.id !== song.id) return
    navigator.mediaSession.metadata = new MediaMetadata({ ...meta, artwork: [{ src: url, sizes: '600x600' }] })
  })
}

// 预加载下一首的封面，切歌时播放栏 / 全屏页能立刻显示
function prefetchUpcoming() {
  const { queue, index } = usePlayer.getState()
  const next = queue[index + 1]
  if (!next?.coverId) return
  prefetchCover(next.coverId, 160)
  if (useUI.getState().fullPlayer) prefetchCover(next.coverId, 1024)
}
if ('mediaSession' in navigator) {
  const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f) } catch {} }
  h('play', () => { if (audio.paused) usePlayer.getState().toggle() })
  h('pause', () => audio.pause())
  h('previoustrack', () => usePlayer.getState().prev())
  h('nexttrack', () => usePlayer.getState().next())
  h('seekto', (d) => usePlayer.getState().seek(d.seekTime))
}
// ---------- 托盘与悬浮球：同步播放状态，并接收它们发来的播放控制 ----------
// 歌曲、播放状态、歌词行等变化时立即发送；进度只在跳转或每秒同步一次，悬浮球自己按时间推算进度
let lyricFor = ''
let lyricLines = []
let lyricsReady = true
let lastKey = ''
let lastSync = { at: 0, time: 0, playing: false }
function broadcast() {
  const s = usePlayer.getState()
  const song = s.queue[s.index]
  if ((song?.id || '') !== lyricFor) {
    lyricFor = song?.id || ''
    lyricLines = []
    lyricsReady = !song
    if (song) {
      const id = song.id
      loadLyrics(song).then((lines) => {
        if (lyricFor === id) {
          lyricLines = lines
          lyricsReady = true
          broadcast()
        }
      })
    }
  }
  const frame = lyricFrame(lyricLines, s.currentTime + 0.25)
  // 悬浮歌词窗口只显示当前句，这里把当前句的起止时间一起下发，供行内进度（卡拉 OK）本地推算。
  const curLine = frame.index >= 0 ? lyricLines[frame.index] : null
  const nextLine = frame.index >= 0 ? lyricLines[frame.index + 1] : null
  const songDuration = s.duration || song?.duration || 0
  const lyricStart = curLine && curLine.time >= 0 ? curLine.time : -1
  const lyricEnd = curLine
    ? (nextLine && nextLine.time > curLine.time ? nextLine.time : Math.max(songDuration, curLine.time + 2))
    : -1
  const state = {
    title: song?.title || '',
    artist: song?.artist || '',
    album: song?.album || '',
    coverId: song?.coverId || '',
    favorite: !!song?.favorite,
    server: useAuth.getState().server,
    playing: s.playing,
    loading: s.loading,
    duration: s.duration || song?.duration || 0,
    volume: s.muted ? 0 : s.volume,
    lyric: frame.lyric,
    lyricsReady,
    hasLyrics: lyricLines.length > 0,
    hasTranslation: hasTranslation(lyricLines),
    hasNext: hasNextLyric(lyricLines),
    lyricIndex: frame.index,
    lyricStart,
    lyricEnd,
    lyricTrans: frame.lyricTrans,
    nextLyric: frame.nextLyric,
    nextLyricTrans: frame.nextLyricTrans,
    nextNextLyric: frame.nextNextLyric,
    nextNextLyricTrans: frame.nextNextLyricTrans,
    motion: useUI.getState().motion,
    palette: useUI.getState().palette,
  }
  const key = JSON.stringify(state)
  const now = Date.now()
  const expected = lastSync.time + (lastSync.playing ? (now - lastSync.at) / 1000 : 0)
  const jumped = Math.abs(s.currentTime - expected) > 1.2
  if (key === lastKey && !jumped && now - lastSync.at < 1000) return
  lastKey = key
  lastSync = { at: now, time: s.currentTime, playing: s.playing }
  window.dsm?.setPlayerState?.({ ...state, currentTime: s.currentTime, at: now })
}
usePlayer.subscribe(broadcast)
useUI.subscribe((s, prev) => { if (s.motion !== prev.motion || s.palette !== prev.palette) broadcast() })

window.dsm?.onPlayerCommand?.((cmd, arg) => {
  const p = usePlayer.getState()
  const song = p.queue[p.index]
  if (cmd === 'toggle') p.toggle()
  else if (cmd === 'next') p.next()
  else if (cmd === 'prev') p.prev()
  else if (cmd === 'favorite' && song) p.toggleFavorite(song)
  else if (cmd === 'volume' && Number.isFinite(arg)) p.setVolume((p.muted ? 0 : p.volume) + arg)
})

// ---------- MCP 播放器桥（player:invoke 请求 / 响应） ----------
const publicSong = ({ path, ...song }) => song

function playerSnapshot() {
  const s = usePlayer.getState()
  const song = s.queue[s.index]
  return {
    song: song ? { id: song.id, title: song.title, artist: song.artist, album: song.album, coverId: song.coverId, duration: song.duration } : null,
    playing: s.playing,
    loading: s.loading,
    positionSeconds: s.currentTime,
    durationSeconds: s.duration,
    volume: Math.round(s.volume * 100),
    muted: s.muted,
    shuffle: s.shuffle,
    repeat: s.repeat,
    index: s.index,
    queueLength: s.queue.length,
  }
}

function queuePage({ limit = 50, offset = 0 } = {}) {
  const s = usePlayer.getState()
  const total = s.queue.length
  const start = Math.max(0, Number(offset) || 0)
  const size = Math.max(1, Math.min(100, Number(limit) || 50))
  const items = s.queue.slice(start, start + size).map(publicSong)
  return { total, offset: start, limit: size, items, has_more: start + items.length < total, index: s.index }
}

const mcpCommands = {
  snapshot: () => playerSnapshot(),
  getQueue: (p) => queuePage(p),
  play: (p) => {
    const songs = (p.songs || []).map(publicSong)
    if (songs.length) usePlayer.getState().play(songs, Math.min(p.startIndex || 0, songs.length - 1), { shuffle: !!p.shuffle })
    return playerSnapshot()
  },
  pause: () => { usePlayer.getState().pause(); return playerSnapshot() },
  resume: () => { usePlayer.getState().resume(); return playerSnapshot() },
  toggle: () => { usePlayer.getState().toggle(); return playerSnapshot() },
  next: () => { usePlayer.getState().next(); return playerSnapshot() },
  prev: () => { usePlayer.getState().prev(); return playerSnapshot() },
  seek: (p) => { usePlayer.getState().seek(Number(p.positionSeconds) || 0); return playerSnapshot() },
  setVolume: (p) => { usePlayer.getState().setVolume((Number(p.volume) || 0) / 100); return playerSnapshot() },
  setShuffle: (p) => { usePlayer.getState().setShuffle(!!p.enabled); return playerSnapshot() },
  setRepeat: (p) => { usePlayer.getState().setRepeat(p.mode); return playerSnapshot() },
  toggleMute: () => { usePlayer.getState().toggleMute(); return playerSnapshot() },
  addToQueue: (p) => {
    const songs = (p.songs || []).map(publicSong)
    if (songs.length) usePlayer.getState().addToQueue(songs)
    return playerSnapshot()
  },
  removeFromQueue: (p) => { usePlayer.getState().removeFromQueue(Number(p.index)); return playerSnapshot() },
  clearUpcoming: () => { usePlayer.getState().clearUpcoming(); return playerSnapshot() },
  stop: () => { usePlayer.getState().stop(); return playerSnapshot() },
}

window.dsm?.onPlayerInvoke?.(({ id, command, payload }) => {
  try {
    const fn = mcpCommands[command]
    if (!fn) throw new Error(`不支持的播放命令：${command}`)
    window.dsm.sendPlayerInvokeResult({ id, ok: true, result: fn(payload || {}) })
  } catch (e) {
    window.dsm.sendPlayerInvokeResult({ id, ok: false, error: e?.message || String(e) })
  }
})

window.dsm?.onLyricsOnChanged?.((on) => useUI.setState({ floatingLyrics: !!on }))

audio.addEventListener('play', () => { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing' })
audio.addEventListener('pause', () => { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused' })

// 启动恢复上次队列和播放位置（不自动播放，也不预先请求音频流，点击播放时才加载）
export function restorePlayer() {
  const { queue, index } = usePlayer.getState()
  const song = queue[index]
  if (!song || audio.src) return
  const pos = LS.get('position', null)
  const t = pos && pos.id === song.id && pos.t > 0 && (!song.duration || pos.t < song.duration - 2) ? pos.t : 0
  pendingSeek = t
  usePlayer.setState({ duration: song.duration || 0, currentTime: t })
  updateMediaSession(song)
}
export const getAudio = () => audio
export const useCurrent = () => usePlayer((s) => s.queue[s.index] || null)
