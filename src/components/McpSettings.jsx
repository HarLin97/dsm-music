// MCP 服务设置：启用本机命名管道，并生成可复制的 Codex / Claude 配置。
import { useEffect, useRef, useState } from 'react'
import { useUI } from '../store'
import * as Icon from '../icons'

const copy = async (text, label) => {
  if (!text) return
  await window.dsm.copyText?.(text)
  useUI.getState().showToast(`已复制${label}`)
}

export function McpSettings() {
  const open = useUI((s) => s.mcpSettingsOpen)
  const close = useUI((s) => s.closeMcpSettings)
  const [info, setInfo] = useState(null)
  const [busy, setBusy] = useState(false)
  const panelRef = useRef(null)
  const lastFocus = useRef(null)

  useEffect(() => {
    if (!open) return
    lastFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    let dead = false
    window.dsm.mcpInfo?.().then((s) => { if (!dead && s) setInfo(s) }).catch(() => {})
    const off = window.dsm.onMcpStatus?.((s) => setInfo((old) => ({ ...(old || {}), ...s })))
    const onKey = (e) => { if (e.key === 'Escape' && !useUI.getState().menu) { e.stopPropagation(); close() } }
    window.addEventListener('keydown', onKey, true)
    setTimeout(() => panelRef.current?.querySelector('button')?.focus(), 30)
    return () => {
      dead = true
      off?.()
      window.removeEventListener('keydown', onKey, true)
      if (lastFocus.current?.isConnected) lastFocus.current.focus()
    }
  }, [open, close])

  if (!open) return null

  const config = info?.config || {}
  const toggle = async () => {
    if (busy) return
    setBusy(true)
    try {
      const s = await window.dsm.mcpSetEnabled?.(!info?.enabled)
      if (s) setInfo(s)
    } finally {
      setBusy(false)
    }
  }

  const stateText = info?.error
    ? `错误：${info.error}`
    : info?.running
      ? `运行中 · ${info.clients || 0} 个客户端`
      : '已停止'

  const trap = (e) => {
    if (e.key !== 'Tab') return
    const els = [...panelRef.current.querySelectorAll('button:not(:disabled)')]
    const first = els[0], last = els[els.length - 1]
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
  }

  return (
    <div className="dialog-mask ap-mask" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div ref={panelRef} className="dialog ap mcp" role="dialog" aria-modal="true" aria-labelledby="mcp-title" onKeyDown={trap}>
        <header className="ap-head">
          <h2 id="mcp-title">MCP 服务</h2>
          <button className="icon-btn" onClick={close} aria-label="关闭" title="关闭 (Esc)"><Icon.Close size={16} /></button>
        </header>

        <section className="ap-sec">
          {info?.supported === false ? (
            <p className="ap-hint">MCP 服务目前仅支持 Windows。</p>
          ) : (
            <>
              <div className="ap-label">本机服务</div>
              <div className="mcp-row">
                <button className={`btn ${info?.enabled ? 'btn-accent' : ''}`} onClick={toggle} disabled={busy || !info}>
                  {info?.enabled ? '已启用，点击关闭' : '启用 MCP 服务'}
                </button>
                <span className={`mcp-status ${info?.error ? 'error' : info?.running ? 'on' : ''}`}>{stateText}</span>
              </div>
              <p className="ap-hint">保持应用运行；服务只监听本机命名管道，不开放端口。同一 Windows 用户下的程序可以控制播放器。</p>
              {info?.pipe && <p className="ap-hint">管道：<code>{info.pipe}</code></p>}
            </>
          )}
        </section>

        {info?.supported !== false && (
          <section className="ap-sec">
            <div className="ap-label">客户端配置</div>
            {config.error ? (
              <p className="ap-hint">{config.error}</p>
            ) : (
              <>
                <div className="mcp-actions">
                  <button className="btn" onClick={() => copy(config.toml, ' Codex 配置')}>复制 Codex (TOML)</button>
                  <button className="btn" onClick={() => copy(config.json, ' JSON 配置')}>复制 JSON</button>
                  <button className="btn" onClick={() => copy(config.cliPath, ' CLI 路径')}>复制 CLI 路径</button>
                </div>
                <pre className="mcp-code">{config.toml}</pre>
                <p className="ap-hint">Codex 把 TOML 写入 ~/.codex/config.toml；Claude Desktop 把 JSON 里的 mcpServers 合并到配置文件。应用未运行时，CLI 会重试约 3 秒后退出并提示。</p>
              </>
            )}
          </section>
        )}

        <section className="ap-sec">
          <div className="ap-label">工具</div>
          <p className="ap-hint">{info?.tools?.length || 0} 个：{info?.tools?.join(' / ') || '加载中…'}</p>
        </section>

        <footer className="ap-foot">
          <button className="btn btn-accent" onClick={close}>完成</button>
        </footer>
      </div>
    </div>
  )
}
