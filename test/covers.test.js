import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let mod

beforeEach(async () => {
  vi.resetModules()
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:' + Math.random().toString(16).slice(2))
  globalThis.URL.revokeObjectURL = vi.fn()
  mod = await import('../src/covers.js')
})
afterEach(() => { vi.unstubAllGlobals() })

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
})
