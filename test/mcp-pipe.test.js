import { afterEach, describe, expect, it } from 'vitest'
import net from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import serviceMod from '../electron/mcp/index.js'

const { pipeName, createMcpService } = serviceMod
const isWin = process.platform === 'win32'
let seq = 0
const testPipe = () => `\\\\.\\pipe\\dsm-mcp-test-${process.pid}-${++seq}`

function makeServer() {
  const server = new McpServer({ name: 'test-pipe', version: '1.0.0' })
  server.registerTool('ping', { description: 'ping', inputSchema: z.object({}) }, async () => ({
    content: [{ type: 'text', text: 'pong' }],
  }))
  return server
}

function connectPipe(pipe, tries = 40) {
  return new Promise((resolve, reject) => {
    let attempt = 0
    const tryOnce = () => {
      const socket = net.connect(pipe)
      socket.once('connect', () => resolve(socket))
      socket.once('error', (e) => {
        socket.destroy()
        if (++attempt >= tries) reject(e)
        else setTimeout(tryOnce, 50)
      })
    }
    tryOnce()
  })
}

function lineReader(socket) {
  let buf = ''
  const queue = []
  const waiters = []
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    for (;;) {
      const i = buf.indexOf('\n')
      if (i < 0) break
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      const w = waiters.shift()
      if (w) w(msg)
      else queue.push(msg)
    }
  })
  return () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)))
}

let service = null
let socket = null
afterEach(() => {
  try { socket?.destroy() } catch {}
  try { service?.stop() } catch {}
  service = null
  socket = null
})

describe.skipIf(!isWin)('MCP 命名管道', () => {
  it('pipeName 按用户名生成稳定的管道名', () => {
    expect(pipeName('alice')).toMatch(/^\\\\.\\pipe\\dsm-music-mcp-[0-9a-f]{12}$/)
    expect(pipeName('alice')).toBe(pipeName('alice'))
    expect(pipeName('alice')).not.toBe(pipeName('bob'))
  })

  it('can start and stop the service', () => {
    service = createMcpService({ createServer: makeServer, pipe: testPipe() })
    service.start()
    expect(service.status().running).toBe(true)
    service.stop()
    expect(service.status().running).toBe(false)
    service = null
  })

  it('serves MCP JSON-RPC over the pipe', async () => {
    const pipe = testPipe()
    service = createMcpService({ createServer: makeServer, pipe })
    service.start()
    socket = await connectPipe(pipe)
    const read = lineReader(socket)
    const send = (msg) => socket.write(`${JSON.stringify(msg)}\n`)

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    const init = await read()
    expect(init.id).toBe(1)
    expect(init.result.serverInfo.name).toBe('test-pipe')

    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const list = await read()
    expect(list.result.tools.map((t) => t.name)).toEqual(['ping'])

    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ping', arguments: {} } })
    const call = await read()
    expect(call.result.content[0].text).toBe('pong')
  })
})
