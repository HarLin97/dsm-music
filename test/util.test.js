import { describe, expect, it } from 'vitest'
import util from '../electron/util.js'

const { abortAfter, streamWithIdle, friendlyError, truncate, trayTooltip } = util

describe('abortAfter（请求超时）', () => {
  it('到时间后中止 signal', async () => {
    const { signal } = abortAfter(20, '超时')
    expect(signal.aborted).toBe(false)
    await new Promise((r) => setTimeout(r, 60))
    expect(signal.aborted).toBe(true)
    expect(signal.reason.message).toBe('超时')
  })
  it('clear() 之后不再中止（长连接放行）', async () => {
    const { signal, clear } = abortAfter(20)
    clear()
    await new Promise((r) => setTimeout(r, 60))
    expect(signal.aborted).toBe(false)
  })
})

describe('streamWithIdle（音频流保护）', () => {
  function stuckStream() {
    return new ReadableStream({
      start(ctrl) { ctrl.enqueue(new Uint8Array([1, 2, 3])) },
      pull() { return new Promise(() => {}) },
    })
  }

  it('消费者索取数据却拿不到时，超过空闲上限则中止上游', async () => {
    let aborted = null
    const wrapped = streamWithIdle(stuckStream(), { idleMs: 30, abort: (e) => { aborted = e } })
    const reader = wrapped.getReader()
    await reader.read()
    await reader.read().catch(() => {})
    expect(aborted).toBeTruthy()
  })

  it('下游取消时把取消传播给上游', async () => {
    let cancelled = null
    const wrapped = streamWithIdle(stuckStream(), { idleMs: 5000, abort: (e) => { cancelled = e } })
    const reader = wrapped.getReader()
    await reader.read()
    await reader.cancel('换歌')
    expect(cancelled).toBe('换歌')
  })

  it('用户暂停态下空闲超时不掐断流，而是重新计时', async () => {
    let aborted = null
    const wrapped = streamWithIdle(stuckStream(), {
      idleMs: 20,
      abort: (e) => { aborted = e },
      isPaused: () => true,
    })
    const reader = wrapped.getReader()
    await reader.read()
    const hanging = reader.read()
    await new Promise((r) => setTimeout(r, 65))
    expect(aborted).toBe(null)
    reader.cancel('测试结束').catch(() => {})
    await hanging.catch(() => {})
  })

  it('解除暂停后空闲超时恢复掐断', async () => {
    let aborted = null
    let paused = true
    const wrapped = streamWithIdle(stuckStream(), {
      idleMs: 20,
      abort: (e) => { aborted = e },
      isPaused: () => paused,
    })
    const reader = wrapped.getReader()
    await reader.read()
    const hanging = reader.read()
    await new Promise((r) => setTimeout(r, 65))
    expect(aborted).toBe(null)
    paused = false
    await hanging.catch(() => {})
    expect(aborted).toBeTruthy()
  })

  it('没有 body 时原样返回', () => {
    expect(streamWithIdle(null, { idleMs: 1, abort: () => {} })).toBe(null)
  })
})

describe('其他', () => {
  it('网络错误转换为中文提示', () => {
    expect(friendlyError(new Error('net::ERR_CONNECTION_REFUSED'))).toBe('无法连接到服务器，请检查地址与网络')
    expect(friendlyError(new Error('net::ERR_CERT_AUTHORITY_INVALID'))).toBe('HTTPS 证书不受信任')
    expect(friendlyError(new Error('其他错误'))).toBe('其他错误')
  })
  it('超时错误转换为中文提示', () => {
    expect(friendlyError(new Error('Error: 服务器响应超时'))).toBe('服务器响应超时，请检查网络或降级服务器负载')
    expect(friendlyError(new Error('The operation was aborted'))).toBe('服务器响应超时，请检查网络或降级服务器负载')
    expect(friendlyError(new Error('net::ERR_TIMED_OUT'))).toBe('服务器响应超时，请检查网络或降级服务器负载')
  })
})

describe('托盘文字', () => {
  it('truncate 按字符截断并加省略号', () => {
    expect(truncate('abc', 5)).toBe('abc')
    expect(truncate('abcdef', 5)).toBe('abcd…')
    expect(truncate('😀😀😀', 2)).toBe('😀…')
  })
  it('未在播放时只显示应用名', () => expect(trayTooltip({})).toBe('群晖音乐'))
  it('播放中 / 已暂停', () => {
    expect(trayTooltip({ title: '晴天', artist: '周杰伦', playing: true })).toBe('群晖音乐\n晴天 — 周杰伦')
    expect(trayTooltip({ title: '晴天', artist: '', playing: false })).toBe('群晖音乐\n已暂停：晴天')
  })
  it('不超过 Windows 的 127 字符限制', () => {
    expect(Array.from(trayTooltip({ title: '长'.repeat(300), artist: 'x', playing: true }))).toHaveLength(127)
  })
})
