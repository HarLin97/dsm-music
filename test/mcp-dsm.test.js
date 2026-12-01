import { describe, expect, it, vi } from 'vitest'
import dsmMod from '../electron/mcp/dsm.js'

const { createMcpDsm } = dsmMod

describe('MCP DSM 包装', () => {
  it('未登录时返回工具错误', async () => {
    const dsm = createMcpDsm({
      getState: () => ({ base: '', sid: '', synotoken: '', apiPaths: {} }),
      getClient: () => ({ call: vi.fn() }),
      relogin: vi.fn(),
    })
    await expect(dsm.call('X', 'y')).rejects.toThrow('尚未登录群晖账号')
  })

  it('使用主进程会话与 API 路径调用', async () => {
    const call = vi.fn(async () => ({ success: true, data: { value: 1 } }))
    const dsm = createMcpDsm({
      getState: () => ({ base: 'http://nas', sid: 'sid', synotoken: 'tok', apiPaths: { 'SYNO.AudioStation.Song': 'entry.cgi' } }),
      getClient: () => ({ call }),
      relogin: vi.fn(),
    })
    const data = await dsm.call('SYNO.AudioStation.Song', 'list', { version: 3, params: { offset: 0 } })
    expect(data).toEqual({ value: 1 })
    expect(call).toHaveBeenCalledWith('http://nas', expect.objectContaining({
      api: 'SYNO.AudioStation.Song',
      method: 'list',
      version: 3,
      path: 'entry.cgi',
      sid: 'sid',
      synotoken: 'tok',
      params: { offset: 0 },
    }))
  })

  it('会话失效时续期并重试一次', async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({ success: false, error: { code: 106 } })
      .mockResolvedValueOnce({ success: true, data: { ok: true } })
    const relogin = vi.fn(async () => true)
    const dsm = createMcpDsm({
      getState: () => ({ base: 'http://nas', sid: 'sid', synotoken: '', apiPaths: {} }),
      getClient: () => ({ call }),
      relogin,
    })
    expect(await dsm.call('X', 'y')).toEqual({ ok: true })
    expect(relogin).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('业务错误转换为可读文案', async () => {
    const dsm = createMcpDsm({
      getState: () => ({ base: 'http://nas', sid: 'sid', synotoken: '', apiPaths: {} }),
      getClient: () => ({ call: vi.fn(async () => ({ success: false, error: { code: 105 } })) }),
      relogin: vi.fn(),
    })
    await expect(dsm.call('X', 'y')).rejects.toThrow('没有权限')
  })
})
