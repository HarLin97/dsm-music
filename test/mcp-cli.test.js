import { afterEach, describe, expect, it } from 'vitest'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const exe = join(root, 'resources', 'bin', 'dsm-music-mcp.exe')
const runnable = process.platform === 'win32' && existsSync(exe)
let server = null
let child = null

afterEach(async () => {
  try { child?.kill() } catch {}
  child = null
  if (server) await new Promise((r) => server.close(r))
  server = null
})

const bs = String.fromCharCode(92)
const testPipe = () => `${bs}${bs}.${bs}pipe${bs}dsm-mcp-cli-${process.pid}-${Date.now()}`

describe.skipIf(!runnable)('MCP CLI（独立 exe）', () => {
  it('在 stdin/stdout 与命名管道之间透传字节', async () => {
    const pipe = testPipe()
    server = net.createServer((sock) => {
      sock.on('data', (d) => sock.write(d))
    })
    await new Promise((resolve) => server.listen(pipe, resolve))

    child = spawn(exe, ['--pipe', pipe], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = new Promise((resolve, reject) => {
      let text = ''
      child.stdout.on('data', (d) => {
        text += d.toString()
        if (text.includes('pong')) resolve(text)
      })
      child.on('exit', (code) => reject(new Error(`CLI 提前退出：${code}`)))
      setTimeout(() => reject(new Error('等待 CLI 输出超时')), 4000)
    })
    child.stdin.write('pong\n')
    expect(await out).toContain('pong')
  }, 10_000)

  it('应用未运行时给出中文错误并以 1 退出', async () => {
    const child = spawn(exe, ['--pipe', testPipe()], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => { err += d.toString() })
    const code = await new Promise((resolve) => child.on('exit', resolve))
    expect(code).toBe(1)
    expect(err).toContain('请先启动应用')
  }, 15_000)
})
