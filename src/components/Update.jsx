// 在线更新横幅与详情对话框。更新状态来自主进程，组件只负责展示和触发下载/安装。
import { useEffect, useRef } from 'react'
import { useUI } from '../store'
import { useUpdate } from '../update'
import { Spinner } from './common'
import * as Icon from '../icons'

const fmtBytes = (n) => {
  if (!n) return ''
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${Math.ceil(n / 1024)} KB`
}
const fmtSpeed = (n) => (n ? `${fmtBytes(n)}/s` : '')
const dateText = (s) => {
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('zh-CN')
}
// 不同平台的安装形态：Windows 安装版/便携版、Linux AppImage/deb、macOS zip。
const targetTag = (target) => {
  if (target === 'portable') return '便携版'
  if (target === 'appimage') return 'AppImage'
  if (target === 'deb') return 'deb'
  if (target === 'zip') return 'macOS'
  return ''
}
const installLabel = (target) => {
  if (target === 'portable') return '运行新版本'
  if (target === 'setup') return '立即安装并重启'
  if (target === 'deb') return '打开安装包'
  return '替换并重启'
}
const downloadedHint = (target) => {
  if (target === 'portable') return '便携版：安装完成后会启动新版本'
  if (target === 'deb') return 'deb 安装包已下载，将打开系统安装器完成安装'
  if (target === 'appimage') return '安装后会替换当前 AppImage 并重启'
  if (target === 'zip') return '安装后会替换当前应用并重启'
  return '安装包已下载，可以立即安装并重启'
}
const installingHint = (target) => {
  if (target === 'appimage' || target === 'zip') return '正在替换应用，界面即将重启…'
  if (target === 'deb') return '正在打开系统安装器…'
  return '正在启动安装程序，应用即将退出…'
}
const openExternal = (url) => { if (url) window.dsm.openExternal?.(url) }
const copyText = async (text) => {
  await window.dsm.copyText?.(text)
  useUI.getState().showToast('已复制下载地址')
}

export function UpdateBanner() {
  const state = useUpdate((s) => s.state)
  const dismissed = useUpdate((s) => s.dismissed)
  const download = useUpdate((s) => s.download)
  const cancel = useUpdate((s) => s.cancel)
  const install = useUpdate((s) => s.install)
  const showDialog = useUpdate((s) => s.showDialog)
  const dismiss = useUpdate((s) => s.dismiss)

  if (!state) return null
  if (!['available', 'downloading', 'downloaded', 'installing'].includes(state.status)) return null
  if (dismissed === state.latestVersion && !['downloading', 'installing'].includes(state.status)) return null

  const p = state.download
  const target = state.target || (state.portable ? 'portable' : 'setup')
  const sub = {
    available: [fmtBytes(state.asset?.size), '直连不可用时会自动尝试国内镜像'].filter(Boolean).join(' · '),
    downloading: [p?.source ? `来源：${p.source}` : '', fmtSpeed(p?.speed)].filter(Boolean).join(' · '),
    downloaded: downloadedHint(target),
    installing: installingHint(target),
  }[state.status]

  return (
    <div className={`update-banner ${state.status}`} role="status" aria-live="polite">
      <span className="ub-icon"><Icon.Download size={18} /></span>
      <div className="ub-text">
        <div className="ub-title">
          {state.status === 'available' && `发现新版本 ${state.latestVersion}`}
          {state.status === 'downloading' && `正在下载新版本 ${state.latestVersion}${p?.percent ? ` · ${p.percent}%` : ''}`}
          {state.status === 'downloaded' && `新版本 ${state.latestVersion} 已下载`}
          {state.status === 'installing' && `正在安装 ${state.latestVersion}…`}
        </div>
        {sub && <div className="ub-sub">{sub}</div>}
        {state.status === 'downloading' && (
          <div className="update-progress" aria-hidden="true"><i style={{ width: `${p?.percent || 0}%` }} /></div>
        )}
      </div>
      {state.status === 'available' && <button className="btn btn-accent" onClick={download}>下载并安装</button>}
      {state.status === 'downloading' && <button className="btn" onClick={cancel}>取消下载</button>}
      {state.status === 'downloaded' && <button className="btn btn-accent" onClick={install}>{installLabel(target)}</button>}
      {state.status !== 'installing' && <button className="btn" onClick={showDialog}>详情</button>}
      {state.status !== 'installing' && ['available', 'downloaded'].includes(state.status) && (
        <button className="icon-btn" aria-label="稍后提醒" title="稍后提醒" onClick={dismiss}><Icon.Close size={15} /></button>
      )}
    </div>
  )
}

function LinkRow({ label, url, note }) {
  return (
    <div className="update-link">
      <span className="name" title={label}>{label}</span>
      <span className="url" title={url}>{url}</span>
      <button className="link-btn" onClick={() => openExternal(url)}>打开</button>
      <button className="link-btn" onClick={() => copyText(url)}>复制</button>
      {note && <span className="note">{note}</span>}
    </div>
  )
}

export function UpdateDialog() {
  const open = useUpdate((s) => s.open)
  const state = useUpdate((s) => s.state)
  const links = useUpdate((s) => s.links)
  const checking = useUpdate((s) => s.checking)
  const hide = useUpdate((s) => s.hideDialog)
  const check = useUpdate((s) => s.check)
  const download = useUpdate((s) => s.download)
  const cancel = useUpdate((s) => s.cancel)
  const install = useUpdate((s) => s.install)
  const openFile = useUpdate((s) => s.openFile)
  const showFolder = useUpdate((s) => s.showFolder)
  const dialogRef = useRef(null)
  const lastFocus = useRef(null)
  const target = state?.target || (state?.portable ? 'portable' : 'setup')

  useEffect(() => {
    if (open) useUpdate.getState().loadLinks()
  }, [open, state?.status, state?.latestVersion, state?.filePath])

  useEffect(() => {
    if (!open) return
    lastFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const t = setTimeout(() => {
      const root = dialogRef.current
      // 打开时把焦点移进对话框，避免 Tab 继续在背景应用里移动。
      if (root && !root.contains(document.activeElement)) root.focus()
    }, 30)
    return () => {
      clearTimeout(t)
      const el = lastFocus.current
      if (el instanceof HTMLElement && el.isConnected) el.focus?.()
      lastFocus.current = null
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (state?.status !== 'installing') { e.stopPropagation(); hide() }
        return
      }
      if (e.key !== 'Tab') return
      const root = dialogRef.current
      if (!root) return
      const els = [...root.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
        .filter((el) => el.offsetParent !== null || el === document.activeElement)
      if (!els.length) { e.preventDefault(); root.focus(); return }
      const first = els[0]
      const last = els[els.length - 1]
      if (!root.contains(document.activeElement)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
        return
      }
      if (e.shiftKey && (document.activeElement === first || document.activeElement === root)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, hide, state?.status])

  if (!open) return null
  const status = state?.status || 'idle'
  const busyChecking = checking || state?.checking || status === 'checking'
  const p = state?.download
  const pageUrl = state?.pageUrl || links?.pageUrl || ''
  const direct = links?.direct || state?.asset?.url || ''
  const mirrors = links?.mirrors || []
  const notes = state?.notes || ''
  const error = state?.error || ''
  const published = dateText(state?.publishedAt)

  const close = () => { if (status !== 'installing') hide() }

  return (
    <div className="dialog-mask" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div ref={dialogRef} tabIndex={-1} className="dialog update-dialog" role="dialog" aria-modal="true" aria-label="软件更新" onKeyDown={(e) => e.key === 'Escape' && close()}>
        <div className="update-head">
          <div>
            <div className="dialog-title">软件更新</div>
            <div className="update-versions">
              当前版本 {state?.currentVersion || '-'}
              {state?.latestVersion && state.latestVersion !== state.currentVersion ? ` · 最新版本 ${state.latestVersion}` : ''}
              {published ? ` · ${published}` : ''}
            </div>
          </div>
          {targetTag(target) && <span className="update-tag">{targetTag(target)}</span>}
        </div>

        <div className="update-body">
          {busyChecking && (
            <div className="update-checking"><Spinner size={20} /><span>正在检查更新…</span></div>
          )}

          {!state && !busyChecking && <div className="update-muted">暂时拿不到更新状态。</div>}

          {status === 'latest' && !busyChecking && (
            <div className="update-latest"><Icon.Check size={18} /><span>已是最新版本</span></div>
          )}

          {error && <div className="update-error" role="alert">{error}</div>}

          {notes && (
            <div className="update-notes" tabIndex={0}>{notes}</div>
          )}

          {(status === 'downloading' || status === 'downloaded') && (
            <div className="update-download">
              <div className="update-download-top">
                <span>{state.asset?.name || '安装包'}{state.asset?.size ? ` · ${fmtBytes(state.asset.size)}` : ''}</span>
                <span>{status === 'downloaded' ? '已下载' : p?.percent ? `${p.percent}%` : '准备中'}</span>
              </div>
              <div className="update-progress" aria-hidden="true"><i style={{ width: `${status === 'downloaded' ? 100 : p?.percent || 0}%` }} /></div>
              <div className="update-download-sub">
                {status === 'downloading'
                  ? [p?.source ? `来源：${p.source}` : '', p?.attempt ? `第 ${p.attempt}/${p.totalAttempts} 个源` : '', fmtSpeed(p?.speed)].filter(Boolean).join(' · ')
                  : state.digestVerified ? 'SHA-256 校验通过' : '发布方未提供校验值，请确认下载来源'}
              </div>
            </div>
          )}

          {(direct || mirrors.length > 0) && (
            <div className="update-links-box">
              <div className="update-section-title">下载地址</div>
              <div className="update-links">
                {direct && <LinkRow label="直连" url={direct} />}
                {mirrors.map((m) => <LinkRow key={m.url} label={m.label} url={m.url} />)}
              </div>
              <div className="update-hint">应用内下载会按“直连 → 国内镜像”的顺序自动回退；也可以用浏览器或下载工具打开上面的地址。</div>
            </div>
          )}

          {status === 'downloaded' && target === 'deb' && (
            <div className="update-hint">deb 安装需要管理员权限，会打开系统安装器；完成安装后重新打开应用即可。</div>
          )}

          {status === 'installing' && (
            <div className="update-checking"><Spinner size={20} /><span>{installingHint(target)}</span></div>
          )}
        </div>

        <div className="dialog-actions update-actions">
          {pageUrl && <button className="btn" onClick={() => openExternal(pageUrl)}>打开发布页</button>}
          {status === 'available' && <button className="btn btn-accent" onClick={download}>下载并安装</button>}
          {status === 'downloading' && <button className="btn" onClick={cancel}>取消下载</button>}
          {status === 'downloaded' && (
            <>
              {target !== 'deb' && (
                <button className="btn" onClick={target === 'setup' ? openFile : showFolder}>
                  {target === 'setup' ? '打开安装包' : '打开所在文件夹'}
                </button>
              )}
              <button className="btn btn-accent" onClick={install}>{installLabel(target)}</button>
            </>
          )}
          {status === 'error' && !busyChecking && (
            <button className="btn btn-accent" onClick={state?.asset ? download : check}>{state?.asset ? '重试下载' : '重新检查'}</button>
          )}
          {(status === 'latest' || status === 'idle') && !busyChecking && (
            <button className="btn" onClick={check}>重新检查</button>
          )}
          {status !== 'installing' && <button className="btn" onClick={close}>关闭</button>}
        </div>
      </div>
    </div>
  )
}
