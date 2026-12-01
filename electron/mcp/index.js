// 应用侧 MCP 管道服务：每个连接一个独立 McpServer，共用主进程依赖。
const net = require('node:net')
const os = require('node:os')
const crypto = require('node:crypto')
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js')

// 必须与 mcp-cli/main.go 的 pipeName() 完全一致：sha256(username) 的前 12 位。
function pipeName(username = os.userInfo().username) {
  const hash = crypto.createHash('sha256').update(String(username || '')).digest('hex').slice(0, 12)
  return `\\\\.\\pipe\\dsm-music-mcp-${hash}`
}

function createMcpService({ createServer, onStatus, pipe = pipeName() } = {}) {
  if (typeof createServer !== 'function') throw new Error('createMcpService 需要 createServer')
  let server = null
  const sockets = new Set()
  let error = ''

  const status = () => ({ running: !!server && !error, error, clients: sockets.size, pipe })

  const notify = () => { try { onStatus?.(status()) } catch {} }

  function start() {
    if (server) return status()
    error = ''
    server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => { sockets.delete(socket); notify() })
      socket.on('error', () => socket.destroy())

      let mcp
      try {
        mcp = createServer()
      } catch (e) {
        error = e?.message || String(e)
        socket.destroy()
        return
      }
      const transport = new StdioServerTransport(socket, socket, { maxBufferSize: 1024 * 1024 })
      socket.once('close', () => { mcp.close().catch(() => {}) })
      mcp.connect(transport).catch(() => socket.destroy())
      notify()
    })
    server.maxConnections = 8
    server.on('error', (e) => {
      error = e.message
      try { server?.close() } catch {}
      server = null
      notify()
    })
    server.listen(pipe, () => notify())
    return status()
  }

  function stop() {
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    if (server) server.close()
    server = null
    error = ''
    notify()
    return status()
  }

  return { start, stop, status }
}

module.exports = { pipeName, createMcpService }
