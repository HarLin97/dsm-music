import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { usePlayer, useUI } from '../store'
import { shuffled } from '../lib'
import { useUpdate } from '../update'
import { reduced } from '../motion'
import { openAlbumMenu, playAlbum } from '../components/Cards'
import { Spinner, useSongMenu } from '../components/common'
import { WALL_GAP, WALL_ROWS, tileGrid, wallBandHeight, wallCell, wallColumns } from './layout'
import { albumWallItems, applyFavoriteChanges, songWallItems } from './items'
import { nextScrollTarget, rebaseResidual, residualForTarget } from './scroll'
import WallTile from './WallTile'
import * as Icon from '../icons'

const PAD_MIN = 10
const PAD_MAX = 24
const padOf = (width) => Math.min(PAD_MAX, Math.max(PAD_MIN, width * 0.015))
const bandH = (cell) => wallBandHeight(cell, WALL_ROWS, WALL_GAP)
const minBands = (viewH, bh) => Math.ceil(viewH / bh) + 3

export default function PosterWall() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const playlistId = searchParams.get('playlist') || ''
  const allWall = searchParams.get('all') === '1'
  const songWall = !!playlistId || allWall
  const songMenu = useSongMenu()
  const songMenuRef = useRef(songMenu)
  songMenuRef.current = songMenu
  const rootRef = useRef(null)
  const bandsElRef = useRef(null)
  const scrollRef = useRef(null)
  const allRef = useRef([])
  const poolRef = useRef([])
  const cursorRef = useRef(0)
  const seedRef = useRef((Math.random() * 0xffffffff) >>> 0)
  const seqRef = useRef(0)
  const loadSeqRef = useRef(0)
  const [status, setStatus] = useState('loading') // loading | ready | empty | error
  const [loadVersion, setLoadVersion] = useState(0)
  const [error, setError] = useState(null)
  const [sourceName, setSourceName] = useState('')
  const [sourceCount, setSourceCount] = useState(0)
  const [size, setSize] = useState({ width: 0, columns: 0, cell: 0, pad: PAD_MAX })
  const sizeRef = useRef(size)
  const [bands, setBands] = useState([])
  const bandsRef = useRef(bands)
  // 渲染阶段同步 ref 是有意为之：rAF/滚动回调在提交前也要读到最新值
  sizeRef.current = size
  bandsRef.current = bands
  const pendingEdgeRef = useRef(false)
  const colsRef = useRef(0)
  const residualRef = useRef(0)
  const scrollRebaseRef = useRef(null)
  const restoreRef = useRef(null)
  const holdRef = useRef(0)
  const chromeRef = useRef(false)
  const focusRef = useRef(false)
  const edgeAtRef = useRef(0)
  const wallAuto = useUI((s) => s.wallAuto)
  const motionMode = useUI((s) => s.motion)
  const auto = wallAuto ?? !reduced()
  void motionMode // 订阅动效设置：切换后重新计算 auto
  const currentAlbumId = usePlayer((s) => s.queue[s.index]?.albumId || '')
  const currentSongId = usePlayer((s) => s.queue[s.index]?.id || '')

  const appliedResidualRef = useRef(null)
  const applyBandTransforms = useCallback((residual = residualRef.current) => {
    const bandsEl = bandsElRef.current
    if (!bandsEl) return
    const offset = Math.abs(residual) < 1e-6 ? 0 : residual
    // 余量没变时不重写样式：CSSOM 会把 translate3d 规范化（0 → 0px），直接比较字符串永远不等
    if (appliedResidualRef.current === offset) return
    appliedResidualRef.current = offset
    const transform = `translate3d(0, ${-offset}px, 0)`
    for (const band of bandsEl.children) band.style.transform = transform
  }, [])

  // 取下一批海报项；池用完重新洗牌，接缝处避免连续重复
  const takeItems = useCallback((n) => {
    const out = []
    while (out.length < n) {
      if (cursorRef.current >= poolRef.current.length) {
        if (!allRef.current.length) break // 数据已清空（正在重新加载），不要造出 undefined 卡片
        const prev = poolRef.current[poolRef.current.length - 1]
        const next = shuffled(allRef.current)
        if (next.length > 1 && prev && next[0]?.id === prev.id) next.push(next.shift())
        poolRef.current = next
        cursorRef.current = 0
      }
      out.push(poolRef.current[cursorRef.current++])
    }
    return out
  }, [])

  const createBand = useCallback((columns) => {
    const seed = (seedRef.current + seqRef.current * 2654435761) >>> 0
    const tiles = tileGrid({ columns, rows: WALL_ROWS, seed })
    const items = takeItems(tiles.length)
    if (items.length < tiles.length) return null
    const id = seqRef.current++
    return { id, columns, tiles: tiles.map((t, i) => ({ ...t, item: items[i] })) }
  }, [takeItems])

  const rebuild = useCallback((columns, { keepFrac = false } = {}) => {
    const el = scrollRef.current
    const maxScroll = el ? el.scrollHeight - el.clientHeight : 0
    restoreRef.current = {
      fraction: keepFrac && el && maxScroll > 0 ? el.scrollTop / maxScroll : 0,
    }
    scrollRebaseRef.current = null
    pendingEdgeRef.current = true
    const bh = bandH(sizeRef.current.cell) + WALL_GAP
    const viewH = el?.clientHeight || window.innerHeight
    const count = Math.max(4, Math.ceil((viewH * 2.5) / bh) + 1)
    const next = []
    for (let i = 0; i < count; i++) {
      const band = createBand(columns)
      if (band) next.push(band)
    }
    setBands(next)
  }, [createBand])

  const load = useCallback(async () => {
    const generation = ++loadSeqRef.current
    setStatus('loading')
    setError(null)
    setSourceName(allWall ? '全部歌曲' : '')
    setSourceCount(0)
    allRef.current = []
    poolRef.current = []
    cursorRef.current = 0
    pendingEdgeRef.current = true // 等空分带提交后再允许边缘追加，避免读到已清空的池
    setBands([])
    try {
      let all
      let name = ''
      if (playlistId) {
        // 歌单名只是标题装饰，不阻塞歌曲墙渲染；列表慢或失败时先显示“播放列表”
        api.playlists().then((playlists) => {
          if (generation !== loadSeqRef.current) return
          const found = playlists.find((playlist) => playlist.id === playlistId)?.name
          if (found) setSourceName(found)
        }).catch(() => {})
        const songs = await api.playlistSongs(playlistId, Infinity)
        if (generation !== loadSeqRef.current) return
        all = songWallItems(songs)
      } else if (allWall) {
        const songs = await api.songs()
        if (generation !== loadSeqRef.current) return
        all = songWallItems(songs)
        name = '全部歌曲'
      } else {
        const albums = await api.albums()
        if (generation !== loadSeqRef.current) return
        all = albumWallItems(albums)
      }
      if (name) setSourceName(name)
      setSourceCount(all.length)
      if (!all.length) {
        setStatus('empty')
        return
      }
      allRef.current = all
      poolRef.current = shuffled(all)
      cursorRef.current = 0
      seqRef.current = 0
      colsRef.current = 0
      residualRef.current = 0
      scrollRebaseRef.current = null
      setLoadVersion((v) => v + 1)
      setStatus('ready')
    } catch (e) {
      if (generation !== loadSeqRef.current) return
      setError(e)
      setStatus('error')
    }
  }, [playlistId, allWall])
  useEffect(() => {
    const sequence = loadSeqRef
    load()
    return () => { sequence.current++ }
  }, [load])
  useEffect(() => {
    if (!playlistId) return
    const changed = (event) => { if (event.detail === playlistId) load() }
    window.addEventListener('dsm:playlist-changed', changed)
    return () => window.removeEventListener('dsm:playlist-changed', changed)
  }, [playlistId, load])
  useEffect(() => {
    if (!songWall) return
    const changed = (event) => {
      const next = applyFavoriteChanges(allRef.current, event.detail)
      if (next === allRef.current) return
      allRef.current = next
      const byKey = new Map(next.map((item) => [item.key, item]))
      poolRef.current = poolRef.current.map((item) => byKey.get(item.key) || item)
      setBands((current) => {
        let changedBands = false
        const updated = current.map((band) => {
          let changedTiles = false
          const tiles = band.tiles.map((tile) => {
            const replacement = byKey.get(tile.item.key)
            if (!replacement || replacement === tile.item) return tile
            changedTiles = true
            changedBands = true
            return { ...tile, item: replacement }
          })
          return changedTiles ? { ...band, tiles } : band
        })
        return changedBands ? updated : current
      })
    }
    window.addEventListener('dsm:favorite-changed', changed)
    window.addEventListener('dsm:favorites-changed', changed)
    return () => {
      window.removeEventListener('dsm:favorite-changed', changed)
      window.removeEventListener('dsm:favorites-changed', changed)
    }
  }, [songWall])

  // 挂载后让海报墙自身获得焦点，Esc 等按键无需先点击
  useEffect(() => { rootRef.current?.focus() }, [])

  // 沉浸模式：鼠标移动/点击/滚动时显示顶部工具条与底部播放栏，静止约 2.5 秒后一起隐藏；
  // 指针停在工具条或播放栏上时保持显示，方便连续操作。
  useEffect(() => {
    let timer = 0
    const hide = () => {
      const hovering = document.querySelector('.playerbar')?.matches(':hover') ||
        document.querySelector('.wall-top')?.matches(':hover')
      if (hovering) {
        timer = setTimeout(hide, 1200)
        return
      }
      const ui = useUI.getState()
      if (!ui.wallChromeHidden) ui.setWallChromeHidden(true)
    }
    const show = () => {
      const ui = useUI.getState()
      if (ui.wallChromeHidden) ui.setWallChromeHidden(false)
      clearTimeout(timer)
      timer = setTimeout(hide, 2500)
    }
    window.addEventListener('pointermove', show)
    window.addEventListener('pointerdown', show)
    window.addEventListener('wheel', show, { passive: true })
    show()
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pointermove', show)
      window.removeEventListener('pointerdown', show)
      window.removeEventListener('wheel', show)
      useUI.getState().setWallChromeHidden(false)
    }
  }, [])

  // 宽度测量：列数变化时重建，列数不变时按格子比例缩放滚动位置
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    const measure = () => {
      const width = el.clientWidth
      if (!width) return
      setSize((s) => {
        if (s.width === width) return s
        const pad = padOf(width)
        const columns = wallColumns(width, pad, WALL_GAP)
        const cell = wallCell(width, columns, pad, WALL_GAP)
        return { width, columns, cell, pad }
      })
    }
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(measure)
    })
    ro.observe(el)
    measure()
    return () => {
      ro.disconnect()
      cancelAnimationFrame(raf)
    }
  }, [])

  const prevSizeRef = useRef({ columns: 0, cell: 0 })
  useLayoutEffect(() => {
    const prev = prevSizeRef.current
    prevSizeRef.current = { columns: size.columns, cell: size.cell }
    if (!prev.cell || !size.cell || prev.columns !== size.columns) return
    const el = scrollRef.current
    if (el && prev.cell !== size.cell) {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
      const visual = el.scrollTop + residualRef.current
      const target = Math.min(maxScroll, Math.max(0, visual * size.cell / prev.cell))
      el.scrollTop = target
      residualRef.current = residualForTarget(target, el.scrollTop)
      applyBandTransforms()
    }
  }, [size.columns, size.cell, applyBandTransforms])

  useEffect(() => {
    if (status !== 'ready' || !size.columns) return
    if (colsRef.current === size.columns && bandsRef.current.length) return
    const keepFrac = colsRef.current !== 0 && bandsRef.current.length > 0
    colsRef.current = size.columns
    rebuild(size.columns, { keepFrac })
  }, [status, size.columns, size.cell, rebuild, loadVersion])

  // 分带提交在绘制前完成：重建/裁剪后按实际 scrollTop 重算余量，并同步到所有新带。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    if (restoreRef.current) {
      const target = Math.min(maxScroll, Math.max(0, restoreRef.current.fraction * maxScroll))
      el.scrollTop = target
      residualRef.current = residualForTarget(target, el.scrollTop)
      restoreRef.current = null
    } else if (scrollRebaseRef.current) {
      const { visual, shift } = scrollRebaseRef.current
      const target = Math.min(maxScroll, Math.max(0, visual - shift))
      el.scrollTop = target
      residualRef.current = rebaseResidual({ visual, shift, actualScrollTop: el.scrollTop, maxScroll })
      scrollRebaseRef.current = null
    }
    appliedResidualRef.current = null
    applyBandTransforms()
    pendingEdgeRef.current = false
  }, [bands, applyBandTransforms])

  const checkEdges = useCallback(() => {
    const el = scrollRef.current
    const s = sizeRef.current
    if (!el || !s.columns || !bandsRef.current.length) return
    if (pendingEdgeRef.current) return // 等上一次追加/裁剪提交，避免叠加
    const bh = bandH(s.cell) + WALL_GAP
    const viewH = el.clientHeight
    const visual = el.scrollTop + residualRef.current
    const remain = el.scrollHeight - visual - viewH
    if (remain < viewH * 1.5) {
      const need = Math.ceil((viewH * 2.5 - remain) / bh)
      const count = Math.max(1, Math.min(4, need))
      const fresh = []
      for (let i = 0; i < count; i++) {
        const band = createBand(s.columns)
        if (band) fresh.push(band)
      }
      if (fresh.length) {
        pendingEdgeRef.current = true
        setBands((b) => [...b, ...fresh])
      }
    }
    const keepAbove = viewH * 1.5
    const min = minBands(viewH, bh)
    let k = 0
    while (
      bandsRef.current.length - k > min &&
      visual - k * bh > bandH(s.cell) + keepAbove
    ) k++
    if (k > 0) {
      scrollRebaseRef.current = { visual, shift: k * bh }
      pendingEdgeRef.current = true
      setBands((b) => b.slice(k))
    }
  }, [createBand])
  const checkEdgesRef = useRef(checkEdges)
  checkEdgesRef.current = checkEdges

  const onScroll = useCallback(() => {
    const now = performance.now()
    if (now - edgeAtRef.current < 200) return
    edgeAtRef.current = now
    checkEdgesRef.current()
  }, [])

  // 自动滚动：rAF + refs，不把每帧位置写进 React state；直接平移各分带，不继承父级变量。
  useEffect(() => {
    if (!auto) return
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    let last = performance.now()
    let edgeAt = 0
    const loop = (now) => {
      const dt = (now - last) / 1000
      last = now
      const ui = useUI.getState()
      const paused =
        holdRef.current > now ||
        chromeRef.current ||
        focusRef.current ||
        ui.menu || ui.dialog || ui.fullPlayer || ui.tagEditor ||
        useUpdate.getState().open ||
        document.hidden
      if (!paused && !pendingEdgeRef.current) {
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
        const target = nextScrollTarget({
          scrollTop: el.scrollTop,
          residual: residualRef.current,
          dt,
          maxScroll,
        })
        el.scrollTop = target
        residualRef.current = residualForTarget(target, el.scrollTop)
        applyBandTransforms()
      }
      if (now - edgeAt > 250) {
        edgeAt = now
        checkEdgesRef.current()
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [auto, applyBandTransforms])

  const hold = useCallback(() => { holdRef.current = performance.now() + 2500 }, [])

  const exit = useCallback(() => {
    if (playlistId) return navigate(`/playlist/${encodeURIComponent(playlistId)}`)
    const idx = window.history.state?.idx ?? 0
    if (idx > 0) navigate(-1)
    else navigate('/')
  }, [navigate, playlistId])

  useEffect(() => {
    const k = (e) => {
      // 菜单在捕获阶段处理 Esc 并 preventDefault；对话框会 stopPropagation。
      // 这里再加 defaultPrevented 判断，避免关菜单的同时退出海报墙。
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const ui = useUI.getState()
      if (ui.panel) { useUI.getState().closePanel(); return }
      if (ui.menu || ui.dialog || ui.fullPlayer || ui.tagEditor) return
      e.preventDefault()
      exit()
    }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [exit])

  const reshuffle = useCallback(() => {
    if (!allRef.current.length || !sizeRef.current.columns) return
    poolRef.current = shuffled(allRef.current)
    cursorRef.current = 0
    seqRef.current = 0
    colsRef.current = sizeRef.current.columns
    rebuild(sizeRef.current.columns)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [rebuild])

  const onPlay = useCallback((item) => {
    const p = usePlayer.getState()
    if (item.kind === 'song') {
      const items = allRef.current
      if (item.sourceIndex >= 0 && item.sourceIndex < items.length) {
        p.play(items.map((entry) => entry.song), item.sourceIndex)
      }
      return
    }
    const album = item.album
    const at = p.queue.findIndex((s) => s.albumId === album.id)
    // 专辑已在当前歌单里：跳到它在队列里的位置，保留队列和底部的随机/循环设置
    if (at >= 0) return p.playIndex(at)
    // 不在当前歌单里：把这张专辑作为新队列播放，仍沿用底部当前的随机/循环设置
    playAlbum(album.id)
  }, [])
  const onMenu = useCallback((e, item) => {
    e.preventDefault?.()
    e.stopPropagation?.()
    if (item.kind === 'song') {
      useUI.getState().openMenu(e.clientX, e.clientY, songMenuRef.current([item.song]))
      return
    }
    openAlbumMenu(e, item.album, navigate)
  }, [navigate])

  return (
    <section
      ref={rootRef}
      tabIndex={-1}
      className="poster-wall"
      aria-label="海报墙"
      onFocusCapture={(e) => { if (e.target.matches?.(':focus-visible')) focusRef.current = true }}
      onBlurCapture={() => { focusRef.current = false }}
    >
      <div
        className="wall-top"
        onPointerEnter={() => { chromeRef.current = true }}
        onPointerLeave={() => { chromeRef.current = false }}
      >
        <div className="wall-top-left">
          <button className="wall-pill" onClick={exit} aria-label="退出海报墙">
            <Icon.ChevronLeft size={17} /><span>返回</span>
          </button>
          {songWall && (
            <div className="wall-source-info">
              <span className="wall-source-name" title={sourceName || (allWall ? '全部歌曲' : '播放列表')}>{sourceName || (allWall ? '全部歌曲' : '播放列表')}</span>
              <span className="wall-source-count">{sourceCount} 首</span>
            </div>
          )}
        </div>
        <div className="wall-top-right">
          <button
            className={`wall-round ${auto ? 'on' : ''}`}
            onClick={() => useUI.getState().setWallAuto(!auto)}
            title={auto ? '暂停自动滚动' : '开启自动滚动'}
            aria-label={auto ? '暂停自动滚动' : '开启自动滚动'}
            aria-pressed={auto}
          >
            <Icon.Wave size={18} />
          </button>
          <button className="wall-round" onClick={reshuffle} title="换一批" aria-label="换一批">
            <Icon.Shuffle size={18} />
          </button>
        </div>
      </div>

      <div
        className="wall-scroll"
        ref={scrollRef}
        onScroll={onScroll}
        onWheel={hold}
        onPointerDown={hold}
        onTouchMove={hold}
      >
        <div
          className="wall-bands"
          ref={bandsElRef}
          style={{ '--wall-cell': `${size.cell}px`, '--wall-gap': `${WALL_GAP}px`, '--wall-pad': `${size.pad}px` }}
        >
          {bands.map((band) => (
            <div key={band.id} className="wall-band" data-band-id={band.id} style={{ gridTemplateColumns: `repeat(${band.columns}, ${size.cell}px)` }}>
              {band.tiles.map((t) => (
                <WallTile
                  key={`${t.item.key}:${t.c}:${t.r}`}
                  item={t.item}
                  sourceIndex={t.item.sourceIndex}
                  tile={t}
                  current={t.item.kind === 'song' ? t.item.id === currentSongId : t.item.album.id === currentAlbumId}
                  onPlay={onPlay}
                  onMenu={onMenu}
                />
              ))}
            </div>
          ))}
        </div>
      </div>

      {status === 'loading' && (
        <div className="wall-state">
          <Spinner size={30} />
          <span>{allWall ? '正在铺开全部歌曲封面…' : songWall ? '正在铺开歌单封面…' : '正在铺开封面…'}</span>
        </div>
      )}
      {status === 'empty' && (
        <div className="wall-state">
          <Icon.Note size={40} />
          <div className="wall-state-title">
            {allWall ? '资料库里还没有歌曲' : songWall ? '这个播放列表是空的' : '资料库里还没有专辑'}
          </div>
          <span className="wall-state-sub">
            {playlistId ? '返回播放列表添加歌曲后再试。' : '先在 DSM Audio Station 中添加音乐，再回来看看。'}
          </span>
          {songWall && <button className="wall-btn" onClick={exit}>{playlistId ? '返回播放列表' : '返回'}</button>}
        </div>
      )}
      {status === 'error' && (
        <div className="wall-state" role="alert">
          <Icon.Close size={36} />
          <div className="wall-state-title">{playlistId ? '无法载入播放列表' : '无法载入资料库'}</div>
          <div className="wall-state-sub selectable">{error?.message || String(error)}</div>
          <button className="wall-btn" onClick={load}>重试</button>
        </div>
      )}
    </section>
  )
}
