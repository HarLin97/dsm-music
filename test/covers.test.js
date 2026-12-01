import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let mod

beforeEach(async () => {
  vi.resetModules()
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:' + Math.random().toString(16).slice(2))
  globalThis.URL.revokeObjectURL = vi.fn()
  mod = await import('../src/covers.js')
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('封面错误分类', () => {
  it('401 不当作封面不存在：重登一次，凭证恢复后重新请求就能显示', async () => {
    vi.useFakeTimers()
    let status = 401
    const relogin = vi.fn(() => Promise.resolve({ ok: true }))
    vi.stubGlobal('window', { dsm: { relogin } })
    vi.stubGlobal('fetch', () => Promise.resolve(status === 401
      ? new Response('{"success":false,"error":{"code":119}}', { status: 401, headers: { 'content-type': 'application/json' } })
      : new Response(new Blob(['img'], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png' } })))

    const a = mod.acquireCover('auth401', 160)
    await vi.advanceTimersByTimeAsync(5000)
    expect(relogin).toHaveBeenCalledTimes(1) // 每次加载只重登一次
    expect(await a.promise).toBe('')
    a.release()

    status = 200
    const b = mod.acquireCover('auth401', 160)
    expect(await b.promise).toMatch(/^blob:/) // 没有被记成 missing
    b.release()
    vi.useRealTimers()
  })

  it('401 重登成功后立即重试并显示', async () => {
    vi.useFakeTimers()
    let first = true
    const relogin = vi.fn(() => Promise.resolve({ ok: true }))
    vi.stubGlobal('window', { dsm: { relogin } })
    const f = vi.fn(() => {
      if (first) {
        first = false
        return Promise.resolve(new Response('{"success":false,"error":{"code":119}}', { status: 401, headers: { 'content-type': 'application/json' } }))
      }
      return Promise.resolve(new Response(new Blob(['img'], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png' } }))
    })
    vi.stubGlobal('fetch', f)
    const a = mod.acquireCover('reauth-ok', 160)
    await vi.advanceTimersByTimeAsync(0) // 只排空微任务，不推进 700ms 的循环重试
    expect(f).toHaveBeenCalledTimes(2)   // 去掉立即重试后这里会是 1
    expect(await a.promise).toMatch(/^blob:/)
    expect(relogin).toHaveBeenCalledTimes(1)
    a.release()
  })

  it('404 记为不存在，同一张封面不再请求', async () => {
    const f = vi.fn(() => Promise.resolve(new Response('', { status: 404 })))
    vi.stubGlobal('fetch', f)
    const a = mod.acquireCover('gone404', 160)
    expect(await a.promise).toBe('')
    a.release()
    const b = mod.acquireCover('gone404', 160)
    expect(await b.promise).toBe('')
    b.release()
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('429 按可重试处理：初次 3 次，之后定时重试', async () => {
    vi.useFakeTimers()
    const f = vi.fn(() => Promise.resolve(new Response('', { status: 429 })))
    vi.stubGlobal('fetch', f)
    const a = mod.acquireCover('rate429', 160)
    await vi.advanceTimersByTimeAsync(3000)
    expect(f).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(7000)
    expect(f.mock.calls.length).toBeGreaterThan(3)
    a.release()
  })
})

function fakeFetch() {
  const calls = []
  let gate = null
  const impl = (url) => {
    calls.push(String(url))
    const p = gate ? gate.promise : Promise.resolve()
    return p.then(() => new Response(new Blob([new Uint8Array([1])], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png' } }))
  }
  impl.calls = calls
  impl.hold = () => { let release; gate = { promise: new Promise((r) => (release = r)) }; return () => { gate = null; release() } }
  return impl
}
function query(url) {
  return new URL('http:' + String(url).slice(4)).searchParams
}

describe('封面排队优先级', () => {
  it('当前歌曲（prio）排到屏幕内封面之前', async () => {
    const f = fakeFetch()
    vi.stubGlobal('fetch', f)
    const release = f.hold()
    const held = []
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
      const { promise, release: rel } = mod.acquireCover('song:' + id, 160)
      held.push({ promise, rel })
    }
    const hot = mod.acquireCover('song:cur', 160, true)
    await vi.waitFor(() => expect(f.calls).toHaveLength(6))
    release()
    await Promise.all([...held.map((x) => x.promise), hot.promise])
    expect(f.calls.map((u) => query(u).get('id'))).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'cur', 'g', 'h'])
    held.forEach((x) => x.rel())
    hot.release()
  })

  it('prio 请求带上给主进程的排队标记', async () => {
    const seen = []
    const impl = (url, opt) => {
      seen.push({ prio: opt?.headers?.['x-dsm-prio'], size: query(url).get('size') })
      return Promise.resolve(new Response(new Blob(['x'], { type: 'image/png' }), { status: 200 }))
    }
    vi.stubGlobal('fetch', impl)
    mod.prefetchCover('song:p1', 600)
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toEqual({ prio: undefined, size: 'medium' })
    const hot = mod.acquireCover('song:p2', 160, true)
    await hot.promise
    expect(seen[1]).toEqual({ prio: '1', size: 'small' })
    hot.release()
  })
})
