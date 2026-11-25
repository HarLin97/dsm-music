import { describe, expect, it, vi } from 'vitest'
import dsmModule from '../electron/dsmClient.js'

const { createDsmClient } = dsmModule

const response = (json) => ({ status: 200, text: async () => JSON.stringify(json) })

describe('createDsmClient', () => {
  it('login 解析 sid/did/synotoken', async () => {
    const fetchImpl = vi.fn(async () => response({ success: true, data: { sid: 's1', did: 'd1', synotoken: 't1' } }))
    const client = createDsmClient({ fetchImpl })
    const r = await client.login('http://nas:5000', { account: 'demo', password: 'demo', otp: '123456' })
    expect(r).toEqual({ ok: true, sid: 's1', did: 'd1', synotoken: 't1' })
    const url = fetchImpl.mock.calls[0][0]
    expect(url).toContain('/webapi/auth.cgi')
    expect(url).toContain('otp_code=123456')
  })

  it('login 失败返回错误码', async () => {
    const client = createDsmClient({ fetchImpl: async () => response({ success: false, error: { code: 406 } }) })
    await expect(client.login('http://nas', { account: 'demo', password: 'demo' })).resolves.toEqual({ ok: false, code: 406 })
  })

  it('queryInfo 返回 API 描述', async () => {
    const client = createDsmClient({ fetchImpl: async () => response({ success: true, data: { 'SYNO.AudioStation.Song': { path: 'entry.cgi' } } }) })
    await expect(client.queryInfo('http://nas')).resolves.toEqual({ 'SYNO.AudioStation.Song': { path: 'entry.cgi' } })
  })

  it('call 附带 sid 与 SynoToken', async () => {
    const seen = []
    const client = createDsmClient({ fetchImpl: async (url, opts) => { seen.push({ url, opts }); return response({ success: true, data: { total: 0, songs: [] } }) } })
    const r = await client.call('http://nas', { api: 'SYNO.AudioStation.Song', method: 'list', version: 3, params: { offset: 0, limit: 5 }, sid: 's1', synotoken: 't1' })
    expect(r.success).toBe(true)
    expect(seen[0].opts.headers).toEqual({ Cookie: 'id=s1', 'X-SYNO-TOKEN': 't1' })
    expect(seen[0].url).toContain('limit=5')
  })

  it('非 JSON 响应不会抛解析异常', async () => {
    const client = createDsmClient({ fetchImpl: async () => ({ status: 500, text: async () => 'oops' }) })
    await expect(client.call('http://nas', { api: 'X', method: 'y' })).resolves.toEqual({ success: false, error: { code: 500 } })
  })
})
