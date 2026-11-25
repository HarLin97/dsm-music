import { useEffect, useRef, useState } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { clearCache } from '../api'
import { useAuth, useUI } from '../store'
import { resetCovers } from '../covers'
import * as Icon from '../icons'

export default function Sidebar({ rail }) {
  const navigate = useNavigate()
  const location = useLocation()
  const playlists = useUI((s) => s.playlists)
  const { account, server, logout } = useAuth()
  const [q, setQ] = useState(() => new URLSearchParams(location.search).get('q') || '')
  const inputRef = useRef(null)
  const timer = useRef(0)

  const onSearch = (v) => {
    setQ(v)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      if (v.trim()) navigate(`/search?q=${encodeURIComponent(v.trim())}`, { replace: location.pathname === '/search' })
    }, 280)
  }

  useEffect(() => () => clearTimeout(timer.current), [])
  const prevLoc = useRef(location)
  useEffect(() => {
    const was = prevLoc.current
    prevLoc.current = location
    if (was.pathname !== '/search' || location.pathname === '/search') return
    const searched = (new URLSearchParams(was.search).get('q') || '').trim()
    setQ((cur) => (cur.trim() === searched ? '' : cur))
  }, [location])

  const userMenu = async (e) => {
    const r = e.currentTarget.getBoundingClientRect()
    const ui = useUI.getState()
    const motion = ui.motion
    const [tray, coverCache] = await Promise.all([window.dsm.trayInfo?.().catch(() => null), window.dsm.coverCacheStats?.().catch(() => null)])
    const setBallMode = (mode) => window.dsm.setPrefs({ ballMode: mode }).then(() => ui.showToast({ always: '悬浮球将始终显示', hidden: '主窗口隐藏或最小化时显示悬浮球', off: '已关闭悬浮球' }[mode]))
    const setCloseToTray = (on) => window.dsm.setPrefs({ closeToTray: on }).then(() => ui.showToast(on ? '关闭窗口后将停留在系统托盘' : '关闭窗口将退出应用'))
    useUI.getState().openMenu(rail ? r.right + 8 : r.left, rail ? r.bottom : r.top - 8, [
      { label: `${account} @ ${server.replace(/^https?:\/\//, '')}`, disabled: true },
      '-',
      { label: '外观、主题色与壁纸…', onClick: () => ui.openAppearance() },
      { label: '歌词样式', onClick: () => ui.openLyricsSettings() },
      {
        label: '动画效果',
        children: [
          { label: '开启', checked: motion === 'on', onClick: () => ui.setMotion('on') },
          { label: '跟随系统', checked: motion === 'system', onClick: () => ui.setMotion('system') },
          { label: '关闭', checked: motion === 'off', onClick: () => ui.setMotion('off') },
        ],
      },
      tray?.ballMode && {
        label: '悬浮球',
        children: [
          { label: '始终显示', checked: tray.ballMode === 'always', onClick: () => setBallMode('always') },
          { label: '主窗口隐藏时显示', checked: tray.ballMode === 'hidden', onClick: () => setBallMode('hidden') },
          { label: '关闭', checked: tray.ballMode === 'off', onClick: () => setBallMode('off') },
        ],
      },
      tray?.available && {
        label: '关闭窗口时',
        children: [
          { label: '最小化到托盘', checked: tray.closeToTray, onClick: () => setCloseToTray(true) },
          { label: '退出应用', checked: !tray.closeToTray, onClick: () => setCloseToTray(false) },
        ],
      },
      { label: '刷新资料库', onClick: () => { clearCache(); ui.loadPlaylists(); window.dispatchEvent(new CustomEvent('dsm:refresh')) } },
      coverCache && { label: `清除封面缓存（${fmtBytes(coverCache.bytes)}）`, disabled: !coverCache.count, onClick: clearCovers },
      { label: '关于群晖音乐', onClick: showAbout },
      '-',
      { label: '退出登录', icon: Icon.Logout, danger: true, onClick: () => ui.openDialog({ title: '退出登录？', message: '将清除本机保存的登录信息。', confirmText: '退出', danger: true, onConfirm: logout }) },
    ])
  }

  return (
    <nav className="sidebar" aria-label="主导航">
      <div className="sb-drag" />
      {rail ? (
        <button className="sb-rail-search" title="搜索 (Ctrl+F)" aria-label="搜索" onClick={() => navigate('/search', { state: { focus: true } })}>
          <Icon.Search size={17} />
        </button>
      ) : (
        <div className="sb-search">
          <Icon.Search size={15} />
          <input
            ref={inputRef}
            data-search-input
            aria-label="搜索资料库"
            placeholder="搜索"
            value={q}
            spellCheck={false}
            onChange={(e) => onSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && q.trim()) navigate(`/search?q=${encodeURIComponent(q.trim())}`)
              if (e.key === 'Escape') { setQ(''); e.currentTarget.blur() }
            }}
          />
          {q && <button className="sb-clear" onClick={() => { setQ(''); inputRef.current?.focus() }} aria-label="清除搜索"><Icon.Close size={11} /></button>}
        </div>
      )}

      <div className="sb-scroll">
        <Item to="/" icon={Icon.Home} end rail={rail}>主页</Item>

        {rail ? <div className="sb-divider" /> : <div className="sb-section">资料库</div>}
        <Item to="/recent" icon={Icon.Disc} rail={rail}>最近添加</Item>
        <Item to="/artists" icon={Icon.Mic} rail={rail}>艺人</Item>
        <Item to="/albums" icon={Icon.AlbumIcon} rail={rail}>专辑</Item>
        <Item to="/songs" icon={Icon.Note} rail={rail}>歌曲</Item>
        <Item to="/genres" icon={Icon.Guitar} rail={rail}>流派</Item>

        {rail ? (
          <div className="sb-divider" />
        ) : (
          <div className="sb-section"><span>播放列表</span></div>
        )}
        {rail ? (
          <Item to="/playlists" icon={Icon.ListIcon} rail>全部播放列表</Item>
        ) : (
          playlists.map((pl) => (
            <Item key={pl.id} to={`/playlist/${pl.id}`} icon={Icon.ListIcon}>
              {pl.name}
            </Item>
          ))
        )}
        {!rail && !playlists.length && <div className="sb-empty">暂无播放列表</div>}
      </div>

      <button className="sb-user" onClick={userMenu} title={rail ? account : undefined} aria-label="账户菜单" aria-haspopup="menu">
        <span className="sb-avatar">{(account || '?').slice(0, 1).toUpperCase()}</span>
        {!rail && <span className="sb-user-name">{account}</span>}
        {!rail && <Icon.More size={16} />}
      </button>
    </nav>
  )
}

function Item({ to, icon: Ic, children, end, rail }) {
  return (
    <NavLink
      to={to}
      end={end}
      draggable={false}
      title={rail ? children : undefined}
      aria-label={rail ? children : undefined}
      className={({ isActive }) => `sb-item ${isActive ? 'active' : ''}`}
    >
      <Ic size={18} className="sb-icon" />
      {!rail && <span className="sb-label">{children}</span>}
    </NavLink>
  )
}

const fmtBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`)

async function clearCovers() {
  await window.dsm.clearCoverCache()
  resetCovers()
  window.dispatchEvent(new CustomEvent('dsm:refresh'))
  useUI.getState().showToast('已清除封面缓存')
}

async function showAbout() {
  const info = await window.dsm.appInfo().catch(() => ({}))
  useUI.getState().openDialog({
    title: '群晖音乐',
    message: `版本 ${info.version || '未知'}\nElectron ${info.electron || '-'} · Chromium ${info.chrome || '-'}\n\n适用于群晖 Audio Station 的第三方桌面客户端。`,
    confirmText: '好',
    alert: true,
  })
}
