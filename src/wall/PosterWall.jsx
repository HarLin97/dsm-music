import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { usePlayer, useUI } from '../store'
import { shuffled } from '../lib'
import { useUpdate } from '../update'
import { reduced } from '../motion'
import { openAlbumMenu, playAlbum } from '../components/Cards'
import { Spinner } from '../components/common'
import { WALL_GAP, WALL_ROWS, tileGrid, wallBandHeight, wallCell, wallColumns } from './layout'
import WallTile from './WallTile'
import * as Icon from '../icons'

const SPEED = 20 // px/s
const PAD_MIN = 10
const PAD_MAX = 24
const padOf = (width) => Math.min(PAD_MAX, Math.max(PAD_MIN, width * 0.015))
const bandH = (cell) => wallBandHeight(cell, WALL_ROWS, WALL_GAP)
const minBands = (viewH, bh) => Math.ceil(viewH / bh) + 3

export default function PosterWall() {
  const navigate = useNavigate()
  const rootRef = useRef(null)
  const bandsElRef = useRef(null)
  const scrollRef = useRef(null)
  const allRef = useRef([])
  const poolRef = useRef([])
  const cursorRef = useRef(0)
  const seedRef = useRef((Math.random() * 0xffffffff) >>> 0)
  const seqRef = useRef(0)
  const [status, setStatus] = useState('loading') // loading | ready | empty | error
  const [error, setError] = useState(null)
  const [size, setSize] = useState({ width: 0, columns: 0, cell: 0, pad: PAD_MAX })
  const sizeRef = useRef(size)
  const [bands, setBands] = useState([])
  const bandsRef = useRef(bands)
  // 渲染阶段同步 ref 是有意为之：rAF/滚动回调在提交前也要读到最新值
  sizeRef.current = size
  bandsRef.current = bands
  const pendingEdgeRef = useRef(false)
  const colsRef = useRef(0)
  const restoreRef = useRef(0)
  const adjustRef = useRef(0)
  const holdRef = useRef(0)
  const chromeRef = useRef(false)
  const focusRef = useRef(false)
  const edgeAtRef = useRef(0)
  const wallAuto = useUI((s) => s.wallAuto)
  const motionMode = useUI((s) => s.motion)
  const auto = wallAuto ?? !reduced()
  void motionMode // 订阅动效设置：切换后重新计算 auto
  const currentAlbumId = usePlayer((s) => s.queue[s.index]?.albumId || '')

  // 取下一批专辑；池用完重新洗牌，接缝处避免连续重复
  const takeAlbums = useCallback((n) => {
    const out = []
    while (out.length < n) {
      if (cursorRef.current >= poolRef.current.length) {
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
    const albums = takeAlbums(tiles.length)
    const id = seqRef.current++
    return { id, columns, tiles: tiles.map((t, i) => ({ ...t, album: albums[i] })) }
  }, [takeAlbums])

  const rebuild = useCallback((columns, { keepFrac = false } = {}) => {
    const el = scrollRef.current
    const maxScroll = el ? el.scrollHeight - el.clientHeight : 0
    restoreRef.current = keepFrac && el && maxScroll > 0 ? el.scrollTop / maxScroll : 0
    // 重建后旧的裁剪补偿不再适用
    adjustRef.current = 0
    pendingEdgeRef.current = false
    const bh = bandH(sizeRef.current.cell) + WALL_GAP
    const viewH = el?.clientHeight || window.innerHeight
    const count = Math.max(4, Math.ceil((viewH * 2.5) / bh) + 1)
    const next = []
    for (let i = 0; i < count; i++) next.push(createBand(columns))
    setBands(next)
  }, [createBand])

  const load = useCallback(async () => {
    setStatus('loading')
    setError(null)
    try {
      const all = await api.albums()
      if (!all.length) {
        allRef.current = []
        setStatus('empty')
        return
      }
      allRef.current = all
      poolRef.current = shuffled(all)
      cursorRef.current = 0
      seqRef.current = 0
      colsRef.current = 0
      setBands([])
      setStatus('ready')
    } catch (e) {
      setError(e)
      setStatus('error')
    }
  }, [])
  useEffect(() => { load() }, [load])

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
    if (el && prev.cell !== size.cell) el.scrollTop *= size.cell / prev.cell
  }, [size.columns, size.cell])

  useEffect(() => {
    if (status !== 'ready' || !size.columns) return
    if (colsRef.current === size.columns && bandsRef.current.length) return
    const keepFrac = colsRef.current !== 0 && bandsRef.current.length > 0
    colsRef.current = size.columns
    rebuild(size.columns, { keepFrac })
  }, [status, size.columns, size.cell, rebuild])

  // 裁剪/重建之后统一修正滚动位置，避免画面跳变
  useLayoutEffect(() => {
    pendingEdgeRef.current = false
    const el = scrollRef.current
    if (!el) return
    if (adjustRef.current) {
      el.scrollTop = Math.max(0, el.scrollTop - adjustRef.current)
      adjustRef.current = 0
    }
    if (restoreRef.current > 0) {
      el.scrollTop = restoreRef.current * Math.max(0, el.scrollHeight - el.clientHeight)
      restoreRef.current = 0
    }
  }, [bands])

  const checkEdges = useCallback(() => {
    const el = scrollRef.current
    const s = sizeRef.current
    if (!el || !s.columns || !bandsRef.current.length) return
    if (pendingEdgeRef.current) return // 等上一次追加/裁剪提交，避免叠加
    const bh = bandH(s.cell) + WALL_GAP
    const viewH = el.clientHeight
    const remain = el.scrollHeight - el.scrollTop - viewH
    if (remain < viewH * 1.5) {
      const need = Math.ceil((viewH * 2.5 - remain) / bh)
      const count = Math.max(1, Math.min(4, need))
      const fresh = []
      for (let i = 0; i < count; i++) fresh.push(createBand(s.columns))
      pendingEdgeRef.current = true
      setBands((b) => [...b, ...fresh])
    }
    const keepAbove = viewH * 1.5
    const min = minBands(viewH, bh)
    let k = 0
    while (
      bandsRef.current.length - k > min &&
      el.scrollTop - k * bh > bandH(s.cell) + keepAbove
    ) k++
    if (k > 0) {
      adjustRef.current += k * bh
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

  // 自动滚动：rAF + refs，不把每帧位置写进 React state
  useEffect(() => {
    if (!auto) return
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    let last = performance.now()
    let sub = 0 // scrollTop 只能取整，剩下的亚像素用 transform 补偿
    let edgeAt = 0
    const loop = (now) => {
      const dt = Math.min(0.1, (now - last) / 1000)
      last = now
      const ui = useUI.getState()
      const paused =
        holdRef.current > now ||
        chromeRef.current ||
        focusRef.current ||
        ui.menu || ui.dialog || ui.fullPlayer ||
        useUpdate.getState().open ||
        document.hidden
      if (!paused) {
        sub += SPEED * dt
        const whole = Math.floor(sub)
        if (whole > 0) {
          sub -= whole
          el.scrollTop += whole
        }
        const bands = bandsElRef.current
        if (bands) bands.style.transform = sub ? `translate3d(0, ${sub}px, 0)` : ''
      }
      if (now - edgeAt > 250) {
        edgeAt = now
        checkEdgesRef.current()
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => {
      cancelAnimationFrame(raf)
      if (bandsElRef.current) bandsElRef.current.style.transform = ''
    }
  }, [auto])

  const hold = useCallback(() => { holdRef.current = performance.now() + 2500 }, [])

  const exit = useCallback(() => {
    const idx = window.history.state?.idx ?? 0
    if (idx > 0) navigate(-1)
    else navigate('/')
  }, [navigate])

  useEffect(() => {
    const k = (e) => {
      // 菜单在捕获阶段处理 Esc 并 preventDefault；对话框会 stopPropagation。
      // 这里再加 defaultPrevented 判断，避免关菜单的同时退出海报墙。
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const ui = useUI.getState()
      if (ui.panel) { useUI.getState().closePanel(); return }
      if (ui.menu || ui.dialog || ui.fullPlayer) return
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

  const onPlay = useCallback((album) => {
    const p = usePlayer.getState()
    const at = p.queue.findIndex((s) => s.albumId === album.id)
    // 专辑已在当前歌单里：跳到它在队列中的位置，保留队列和底部的随机/循环设置
    if (at >= 0) return p.playIndex(at)
    // 不在当前歌单里：把这张专辑作为新队列播放，仍沿用底部当前的随机/循环设置
    playAlbum(album.id)
  }, [])
  const onMenu = useCallback((e, album) => { openAlbumMenu(e, album, navigate) }, [navigate])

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
        <button className="wall-pill" onClick={exit} aria-label="退出海报墙">
          <Icon.ChevronLeft size={17} /><span>返回</span>
        </button>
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
            <div key={band.id} className="wall-band" style={{ gridTemplateColumns: `repeat(${band.columns}, ${size.cell}px)` }}>
              {band.tiles.map((t) => (
                <WallTile
                  key={`${t.album.id}:${t.c}:${t.r}`}
                  album={t.album}
                  tile={t}
                  current={t.album.id === currentAlbumId}
                  onPlay={onPlay}
                  onMenu={onMenu}
                />
              ))}
            </div>
          ))}
        </div>
      </div>

      {status === 'loading' && (
        <div className="wall-state"><Spinner size={30} /><span>正在铺开封面…</span></div>
      )}
      {status === 'empty' && (
        <div className="wall-state">
          <Icon.Note size={40} />
          <div className="wall-state-title">资料库里还没有专辑</div>
          <span className="wall-state-sub">先在 DSM Audio Station 中添加音乐，再回来看看。</span>
        </div>
      )}
      {status === 'error' && (
        <div className="wall-state" role="alert">
          <Icon.Close size={36} />
          <div className="wall-state-title">无法载入资料库</div>
          <div className="wall-state-sub selectable">{error?.message || String(error)}</div>
          <button className="wall-btn" onClick={load}>重试</button>
        </div>
      )}
    </section>
  )
}
