import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import http from '../electron/updateHttp.js'

const { createUpdateHttp } = http
const dirs = []
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-update-http-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function fakeResponse(body, statusCode = 200) {
  const res = new EventEmitter()
  res.statusCode = statusCode
  res.headers = { 'content-length': String(body.length) }
  res.pause = () => {}
  res.resume = () => {}
  return res
}

function fakeRequest({ redirectUrl, body = Buffer.alloc(0), statusCode = 200 }) {
  const req = new EventEmitter()
  req.followed = 0
  req.setHeader = () => {}
  req.abort = () => { if (!req.aborted) { req.aborted = true; req.emit('abort') } }
  req.followRedirect = () => {
    req.followed++
    const res = fakeResponse(body, statusCode)
    queueMicrotask(() => {
      req.emit('response', res)
      if (body.length) res.emit('data', body)
      res.emit('end')
    })
  }
  req.end = () => {
    if (redirectUrl) queueMicrotask(() => req.emit('redirect', 302, 'GET', redirectUrl, {}))
    else req.followRedirect()
  }
  return req
}

function makeHttp(req) {
  const net = { request: () => req }
  const shell = { openPath: async () => '', showItemInFolder: () => {} }
  return createUpdateHttp({ net, shell, app: { relaunch: () => {} } })
}

describe('updateHttp 下载重定向校验', () => {
  it('拒绝不在白名单里的重定向目标，且不调用 followRedirect', async () => {
    const req = fakeRequest({ redirectUrl: 'http://attacker.example/x.exe' })
    const client = makeHttp(req)
    await expect(client.download('https://github.com/x', {
      file: path.join(tmpDir(), 'x.part'),
      isAllowedUrl: () => false,
    })).rejects.toThrow(/不在允许的主机/)
    expect(req.followed).toBe(0)
  })

  it('允许的白名单重定向会继续下载并返回大小与 SHA-256', async () => {
    const body = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100, 1)])
    const req = fakeRequest({ redirectUrl: 'https://objects.githubusercontent.com/x', body })
    const client = makeHttp(req)
    const file = path.join(tmpDir(), 'x.part')
    const r = await client.download('https://github.com/x', {
      file,
      isAllowedUrl: () => true,
    })
    expect(req.followed).toBe(1)
    expect(r.size).toBe(body.length)
    expect(r.sha256).toBe(crypto.createHash('sha256').update(body).digest('hex'))
    expect(fs.readFileSync(file)).toEqual(body)
  })

  it('相对重定向先按当前 URL 解析再校验', async () => {
    const body = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(10, 1)])
    const req = fakeRequest({ redirectUrl: '/next', body })
    const client = makeHttp(req)
    let seen = ''
    await client.download('https://github.com/x/y', {
      file: path.join(tmpDir(), 'x.part'),
      isAllowedUrl: (u) => { seen = u; return true },
    })
    expect(seen).toBe('https://github.com/next')
    expect(req.followed).toBe(1)
  })

  it('HTTP 错误状态码会被当成该下载源失败', async () => {
    const req = fakeRequest({ body: Buffer.from('not found'), statusCode: 404 })
    const client = makeHttp(req)
    await expect(client.download('https://github.com/x', {
      file: path.join(tmpDir(), 'x.part'),
      isAllowedUrl: () => true,
    })).rejects.toMatchObject({ status: 404 })
  })

  it('取消下载返回 ABORT_ERR，便于上层区分用户取消和镜像失败', async () => {
    const req = new EventEmitter()
    req.setHeader = () => {}
    req.followRedirect = () => {}
    req.abort = () => { req.aborted = true; req.emit('abort') }
    req.end = () => {}
    const client = makeHttp(req)
    const controller = new AbortController()
    const pending = client.download('https://github.com/x', {
      file: path.join(tmpDir(), 'x.part'),
      signal: controller.signal,
      isAllowedUrl: () => true,
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'ABORT_ERR' })
  })
})

describe('updateHttp 302 兜底', () => {
  it('通过 net.request 的 redirect 事件取得版本地址', async () => {
    const req = new EventEmitter()
    req.setHeader = () => {}
    req.abort = () => { req.aborted = true; req.emit('abort') }
    req.end = () => queueMicrotask(() => req.emit('redirect', 302, 'GET', 'https://github.com/o/r/releases/tag/v1.2.3', {}))
    const client = makeHttp(req)
    await expect(client.fetchRedirect('https://github.com/o/r/releases/latest'))
      .resolves.toBe('https://github.com/o/r/releases/tag/v1.2.3')
  })

  it('200 发布页 HTML 也能解析出版本标签', async () => {
    const res = new EventEmitter()
    res.statusCode = 200
    res.headers = {}
    res.resume = () => {}
    const req = new EventEmitter()
    req.setHeader = () => {}
    req.abort = () => { req.aborted = true; req.emit('abort') }
    req.end = () => queueMicrotask(() => {
      req.emit('response', res)
      res.emit('data', Buffer.from('<a href="/o/r/releases/tag/v2.0.0">v2</a>'))
      res.emit('end')
    })
    const client = makeHttp(req)
    await expect(client.fetchRedirect('https://gh-proxy.com/https://github.com/o/r/releases/latest'))
      .resolves.toContain('/releases/tag/v2.0.0')
  })

  it('没有重定向也没有版本链接时失败，而不是返回空串', async () => {
    const res = new EventEmitter()
    res.statusCode = 200
    res.headers = {}
    res.resume = () => {}
    const req = new EventEmitter()
    req.setHeader = () => {}
    req.abort = () => {}
    req.end = () => queueMicrotask(() => {
      req.emit('response', res)
      res.emit('data', Buffer.from('nothing here'))
      res.emit('end')
    })
    const client = makeHttp(req)
    await expect(client.fetchRedirect('https://example.com/')).rejects.toThrow(/没有版本号/)
  })
})
