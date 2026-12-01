import { create } from 'zustand'
import { useUI } from './store'

// 在线更新的渲染进程状态。真正的检查/下载/安装都在主进程（electron/updater.js），
// 这里只保存最新快照并驱动横幅与对话框，避免把网络和文件操作放进 React。
const DISMISS_KEY = 'dsm:updateDismissed'

function readDismissed() {
  try { return localStorage.getItem(DISMISS_KEY) || '' } catch { return '' }
}

let inited = false

export const useUpdate = create((set, get) => ({
  state: null,
  open: false,
  checking: false,
  links: null,
  dismissed: readDismissed(),

  apply(s) {
    if (!s) return
    const prev = get().state?.status
    set({ state: s })
    // 检查失败时可能保留 downloaded 状态并带 error，这时不要再提示“已下载”。
    if (prev !== 'downloaded' && s.status === 'downloaded' && !s.error) {
      useUI.getState().showToast('新版本已下载，可以立即安装')
    }
  },
  showDialog() {
    set({ open: true })
    get().loadLinks()
  },
  hideDialog: () => set({ open: false }),
  dismiss() {
    const s = get().state
    if (s?.status === 'downloading' || s?.status === 'installing') return
    const version = s?.latestVersion || ''
    try { if (version) localStorage.setItem(DISMISS_KEY, version) } catch {}
    set({ dismissed: version })
  },
  async refresh() {
    const s = await window.dsm.updateState?.().catch(() => null)
    if (s) get().apply(s)
    return s
  },
  async check() {
    // 先打开对话框：即使已经有一次手动检查在跑，再点“检查更新…”也应该有反馈。
    set({ open: true })
    if (get().checking) return get().state
    set({ checking: true })
    const s = await window.dsm.updateCheck?.({ manual: true }).catch((e) => ({ status: 'error', error: e?.message || '检查更新失败' }))
    set({ checking: false })
    if (s) {
      get().apply(s)
      if (s.status === 'latest') useUI.getState().showToast('已是最新版本')
      else if (s.status === 'error') useUI.getState().showToast(s.error || '检查更新失败')
    }
    return s
  },
  async download() {
    set({ open: true })
    const s = await window.dsm.updateDownload?.().catch((e) => ({ status: 'error', error: e?.message || '下载失败' }))
    if (s) {
      get().apply(s)
      // 用户可能已经关掉对话框；此时横幅对 error 状态不显示，需要主动提示。
      if (s.status === 'error' && s.error && !get().open) useUI.getState().showToast(s.error)
    }
    return s
  },
  async cancel() {
    await window.dsm.updateCancel?.().catch(() => {})
    await get().refresh()
  },
  async install() {
    const r = await window.dsm.updateInstall?.().catch((e) => ({ ok: false, error: e?.message || '无法安装' }))
    if (r && r.ok === true && r.manual) useUI.getState().showToast('已打开系统安装器，请完成安装后重新启动应用')
    if (r && r.ok === false && r.error) useUI.getState().showToast(r.error)
    return r
  },
  async openFile() {
    const r = await window.dsm.updateOpenFile?.().catch(() => null)
    if (r && r.ok === false) useUI.getState().showToast(r.error || '无法打开安装包')
    return r
  },
  async showFolder() {
    const r = await window.dsm.updateShowFolder?.().catch(() => null)
    if (r && r.ok === false) useUI.getState().showToast(r.error || '找不到安装包')
    return r
  },
  async loadLinks() {
    const links = await window.dsm.updateLinks?.().catch(() => null)
    if (links) set({ links })
    return links
  },
}))

// 只订阅一次：App 挂载时调用，返回取消订阅函数。
export function initUpdate() {
  if (inited) return () => {}
  inited = true
  const offState = window.dsm.onUpdateState?.((s) => useUpdate.getState().apply(s))
  const offOpen = window.dsm.onUpdateOpen?.(() => useUpdate.getState().showDialog())
  useUpdate.getState().refresh()
  return () => {
    offState?.()
    offOpen?.()
    inited = false
  }
}
