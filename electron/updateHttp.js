// electron/updater.js 的网络/文件/进程适配层。
// 放在单独文件里是为了让 updater 的编排逻辑可以在 Node 里用假 adapter 测试；
// 这里使用 Electron 的 net 模块，自动跟随系统的代理设置（对国内网络更友好）。
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { execFile } = require('child_process')
const { promisify } = require('util')

const execFileP = promisify(execFile)

const JSON_TIMEOUT_MS = 9000
const DOWNLOAD_IDLE_MS = 30000
const DOWNLOAD_CONNECT_MS = 20000
const DOWNLOAD_TOTAL_MS = 45 * 60 * 1000

function abortError() {
  const e = new Error('已取消')
  e.code = 'ABORT_ERR'
  return e
}

function timeoutError() {
  const e = new Error('请求超时')
  e.code = 'ETIMEDOUT'
  return e
}

function headerValue(headers, name) {
  const v = headers?.[name] ?? headers?.[name.toLowerCase()]
  if (Array.isArray(v)) return v[0]
  return v == null ? '' : String(v)
}

function createUpdateHttp({ net, shell, app, userAgent = 'DSM-Music' } = {}) {
  if (!net) throw new Error('createUpdateHttp 需要 Electron net 模块')
  const baseHeaders = {
    'User-Agent': userAgent,
    Accept: 'application/vnd.github+json, application/octet-stream, */*',
  }

  async function fetchJson(url, { timeoutMs = JSON_TIMEOUT_MS, signal } = {}) {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const res = await net.fetch(url, { headers: baseHeaders, signal: controller.signal, redirect: 'follow' })
      const text = await res.text()
      if (!res.ok) {
        const e = new Error(`HTTP ${res.status}`)
        e.status = res.status
        e.body = text.slice(0, 300)
        throw e
      }
      try { return JSON.parse(text) } catch {
        const e = new Error('返回内容不是有效的 JSON')
        e.status = res.status
        throw e
      }
    } catch (e) {
      if (signal?.aborted) throw abortError()
      if (timedOut) throw timeoutError()
      throw e
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  // 通过 /releases/latest 的 302 取版本标签，作为 API 全部失败时的兜底。
  // Electron 44 的 net.fetch 在 manual 模式下会抛 "Redirect was cancelled"，且 Response.url 恒为空，
  // 所以这里和 download() 一样改用 net.request 的 redirect 事件。
  function fetchRedirect(url, { timeoutMs = JSON_TIMEOUT_MS, signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortError())
    return new Promise((resolve, reject) => {
      const req = net.request({ method: 'GET', url, redirect: 'manual' })
      let settled = false
      let timedOut = false
      let timer = null
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const finish = (value) => {
        if (settled) return
        settled = true
        cleanup()
        try { req.abort() } catch {}
        resolve(value)
      }
      const fail = (err) => {
        if (settled) return
        settled = true
        cleanup()
        try { req.abort() } catch {}
        reject(signal?.aborted ? abortError() : timedOut ? timeoutError() : err)
      }
      const onAbort = () => fail(abortError())
      timer = setTimeout(() => { timedOut = true; fail(timeoutError()) }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })

      req.on('redirect', (_statusCode, _method, redirectUrl) => {
        let target = redirectUrl
        try { target = new URL(redirectUrl, url).toString() } catch {}
        finish(target)
      })
      req.on('response', (res) => {
        if (settled) return
        if (res.statusCode < 200 || res.statusCode >= 300) {
          try { res.resume?.() } catch {}
          return fail(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }))
        }
        // 有的加速服务不返回 302，而是直接返回 200 + 发布页 HTML；只扫描前 512 KB 找版本链接。
        let text = ''
        let bytes = 0
        res.on('data', (chunk) => {
          if (settled) return
          bytes += chunk.length
          text += chunk.toString('utf8')
          const m = /\/releases\/tag\/([^/?#"'\\\s<>]+)/i.exec(text)
          if (m) return finish(`/releases/tag/${decodeURIComponent(m[1])}`)
          if (bytes > 512 * 1024) fail(new Error('重定向中没有版本号'))
        })
        res.on('end', () => { if (!settled) fail(new Error('重定向中没有版本号')) })
        res.on('error', () => fail(new Error('读取发布页失败')))
      })
      req.on('error', fail)
      req.on('abort', () => { if (!settled) fail(abortError()) })
      req.end()
    })
  }

  function download(url, { file, expectedSize = 0, signal, onProgress, isAllowedUrl } = {}) {
    if (signal?.aborted) return Promise.reject(abortError())
    fs.mkdirSync(path.dirname(file), { recursive: true })

    return new Promise((resolve, reject) => {
      // 手动跟随重定向，每一跳都重新校验主机，避免镜像把下载引到任意地址。
      const req = net.request({ method: 'GET', url, redirect: 'manual' })
      let settled = false
      let failing = false // req.abort() 会再次触发 error/abort，避免递归进入 fail
      let hops = 0
      let received = 0
      let total = expectedSize || 0
      let out = null
      let connectTimer = null
      let idleTimer = null
      let totalTimer = null
      let lastEmit = 0
      const started = Date.now()
      const hash = crypto.createHash('sha256')

      const cleanTimers = () => {
        clearTimeout(connectTimer)
        clearTimeout(idleTimer)
        clearTimeout(totalTimer)
      }
      const removePart = () => { try { fs.unlinkSync(file) } catch {} }
      // 失败时先等 WriteStream 的 close（文件句柄真正释放）再删除半成品，
      // 否则 Windows 上紧接着的下一个镜像可能因为文件仍被占用而写入失败。
      const fail = (err) => {
        if (settled || failing) return
        failing = true
        const error = signal?.aborted ? abortError() : err
        cleanTimers()
        signal?.removeEventListener('abort', onAbort)
        try { req.abort() } catch {}
        const done = () => {
          if (settled) return
          settled = true
          removePart()
          reject(error)
        }
        if (!out || out.closed) return done()
        let closed = false
        const onceClosed = () => { if (closed) return; closed = true; done() }
        out.once('close', onceClosed)
        try { out.destroy() } catch { onceClosed() }
      }
      const resetIdle = () => {
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => fail(timeoutError()), DOWNLOAD_IDLE_MS)
      }
      const onAbort = () => fail(abortError())

      req.setHeader('User-Agent', baseHeaders['User-Agent'])
      req.setHeader('Accept', baseHeaders.Accept)
      connectTimer = setTimeout(() => fail(timeoutError()), DOWNLOAD_CONNECT_MS)
      totalTimer = setTimeout(() => fail(timeoutError()), DOWNLOAD_TOTAL_MS)
      signal?.addEventListener('abort', onAbort, { once: true })

      req.on('response', (res) => {
        clearTimeout(connectTimer)
        if (settled) return
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return fail(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }))
        }
        const length = Number(headerValue(res.headers, 'content-length'))
        if (length > 0) total = length
        out = fs.createWriteStream(file)
        out.on('error', fail)
        resetIdle()
        res.on('data', (chunk) => {
          if (settled) return
          received += chunk.length
          hash.update(chunk)
          if (!out.write(chunk)) {
            res.pause()
            out.once('drain', () => { if (!settled) res.resume() })
          }
          resetIdle()
          const t = Date.now()
          if (onProgress && (t - lastEmit > 100 || received === total)) {
            lastEmit = t
            const seconds = Math.max(0.25, (t - started) / 1000)
            try { onProgress({ received, total, speed: Math.round(received / seconds) }) } catch {}
          }
        })
        res.on('end', () => {
          if (settled) return
          const done = () => {
            if (settled) return
            settled = true
            cleanTimers()
            signal?.removeEventListener('abort', onAbort)
            resolve({ size: received, sha256: hash.digest('hex') })
          }
          // close 表示文件描述符已经释放；在这之前不要让调用方去 rename。
          if (out.closed) return done()
          out.once('close', done)
          out.end()
        })
        res.on('error', fail)
        res.on('aborted', () => fail(new Error('下载连接中断')))
      })
      req.on('redirect', (statusCode, method, redirectUrl) => {
        if (settled) return
        hops++
        if (hops > 10) return fail(new Error('重定向次数过多'))
        let target = redirectUrl
        try { target = new URL(redirectUrl, url).toString() } catch {}
        if (typeof isAllowedUrl === 'function' && !isAllowedUrl(target)) {
          return fail(new Error('重定向地址不在允许的主机'))
        }
        clearTimeout(connectTimer)
        connectTimer = setTimeout(() => fail(timeoutError()), DOWNLOAD_CONNECT_MS)
        try { req.followRedirect() } catch (e) { fail(e) }
      })
      req.on('error', fail)
      req.on('abort', () => { if (!settled) fail(abortError()) })
      req.end()
    })
  }

  // 退出当前进程后由 Electron 启动指定的可执行文件（安装程序或新版本 portable）。
  function relaunch(execPath, args) {
    if (!app) return Promise.reject(new Error('缺少 app 实例'))
    app.relaunch({ execPath, args: Array.isArray(args) ? args : [] })
    return Promise.resolve(true)
  }

  return {
    fetchJson,
    fetchRedirect,
    download,
    relaunch,
    copyFile: (src, dest) => fs.promises.copyFile(src, dest),
    chmod: (file, mode) => fs.promises.chmod(file, mode),
    // macOS 自带 ditto 能完整保留 .app 内的符号链接与扩展属性；普通 unzip 会破坏包结构。
    extractZip: (zip, dest) => execFileP('/usr/bin/ditto', ['-x', '-k', zip, dest]),
    copyDir: (src, dest) => execFileP('/usr/bin/ditto', [src, dest]),
    // 浏览器/下载器给 zip 打的隔离标记会被 ditto 带到新 .app 上；未公证的构建带隔离启动会被
    // Gatekeeper 判为“已损坏”。替换完成后清掉，应用内更新才能直接重启。
    clearQuarantine: (target) => execFileP('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', target]),
    openPath: (file) => shell.openPath(file),
    showItemInFolder: (file) => shell.showItemInFolder(file),
  }
}

module.exports = { createUpdateHttp }
