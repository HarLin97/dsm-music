// MCP 播放器桥：主进程 → 渲染层 player:invoke 请求 / 响应。
function createPlayerBridge({ getWindow, timeoutMs = 3000 } = {}) {
  const pending = new Map()
  let seq = 0

  function invoke(command, payload = {}) {
    return new Promise((resolve, reject) => {
      const win = getWindow()
      if (!win || win.isDestroyed()) return reject(new Error('播放器窗口不可用'))
      const id = `pi_${++seq}`
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('播放器响应超时'))
      }, timeoutMs)
      timer.unref?.()
      pending.set(id, { resolve, reject, timer })
      win.webContents.send('player:invoke', { id, command, payload })
    })
  }

  function settle({ id, ok, result, error } = {}) {
    const p = pending.get(id)
    if (!p) return
    clearTimeout(p.timer)
    pending.delete(id)
    if (ok) p.resolve(result)
    else p.reject(new Error(error || '播放器操作失败'))
  }

  function dispose() {
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('播放器连接已关闭'))
    }
    pending.clear()
  }

  return { invoke, settle, dispose }
}

module.exports = { createPlayerBridge }
