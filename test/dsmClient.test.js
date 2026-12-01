import { describe, expect, it, vi } from 'vitest'
import dsmModule from '../electron/dsmClient.js'

const { createDsmClient } = dsmModule

const response = (json) => ({ status: 200, text: async () => JSON.stringify(json) })

describe('createDsmClient', () => {
  it('login 解析 sid/did/synotoken，凭据走 POST body', async () => {
    const fetchImpl = vi.fn(async () => response({ success: true, data: { sid: 's1', did: 'd1', synotoken: 't1' } }))
    const client = createDsmClient({ fetchImpl })
    const r = await client.login('http://nas:5000', { account: 'demo', password: 'demo', otp: '123456' })
    expect(r).toEqual({ ok: true, sid: 's1', did: 'd1', synotoken: 't1' })
    const url = fetchImpl.mock.calls[0][0]
    const opts = fetchImpl.mock.calls[0][1]
    expect(url).toContain('/webapi/auth.cgi')
    expect(url).not.toContain('passwd=')
    expect(opts.method).toBe('POST')
    expect(opts.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    expect(opts.body).toContain('otp_code=123456')
    expect(opts.body).toContain('passwd=demo')
  })

  it('login 失败返回错误码', async () => {
    const client = createDsmClient({ fetchImpl: async () => response({ success: false, error: { code: 406 } }) })
    await expect(client.login('http://nas', { account: 'demo', password: 'demo' })).resolves.toEqual({ ok: false, code: 406 })
  })

  it('login 支持 QuickConnect 的 entry.cgi 与中继 Cookie', async () => {
    const fetchImpl = vi.fn(async () => response({ success: true, data: { sid: 's1' } }))
    const client = createDsmClient({ fetchImpl })
    const r = await client.login('https://mynas.us.quickconnect.to', { account: 'demo', password: 'demo' }, {
      path: 'entry.cgi',
      headers: { Cookie: 'relay=1', Origin: 'https://mynas.us.quickconnect.to' },
    })
    expect(r.ok).toBe(true)
    const [url, opts] = fetchImpl.mock.calls[0]
    expect(url).toContain('/webapi/entry.cgi')
    expect(url).toContain('api=SYNO.API.Auth')
    expect(opts.headers.Cookie).toBe('relay=1')
    expect(opts.headers.Origin).toBe('https://mynas.us.quickconnect.to')
  })

  it('queryInfo 支持 entry.cgi 与额外头', async () => {
    let seen
    const client = createDsmClient({
      fetchImpl: async (url, opts) => { seen = { url, opts }; return response({ success: true, data: {} }) },
    })
    await client.queryInfo('https://mynas.us.quickconnect.to', { path: 'entry.cgi', headers: { Cookie: 'relay=1' } })
    expect(seen.url).toContain('/webapi/entry.cgi')
    expect(seen.opts.headers.Cookie).toBe('relay=1')
  })

  it('call 的额外 Cookie 覆盖默认 sid Cookie', async () => {
    let seen
    const client = createDsmClient({
      fetchImpl: async (url, opts) => { seen = { url, opts }; return response({ success: true, data: {} }) },
    })
    await client.call('https://mynas.us.quickconnect.to', {
      api: 'SYNO.AudioStation.Song',
      method: 'list',
      sid: 's1',
      synotoken: 't1',
      headers: { Cookie: 'relay=1; id=s1' },
    })
    expect(seen.opts.headers.Cookie).toBe('relay=1; id=s1')
    expect(seen.opts.headers['X-SYNO-TOKEN']).toBe('t1')
  })

  it('QuickConnect 调用不手动带 Cookie（交给会话 jar）', async () => {
    let seen
    const client = createDsmClient({
      fetchImpl: async (url, opts) => { seen = { url, opts }; return response({ success: true, data: {} }) },
    })
    await client.call('https://mynas.us.quickconnect.to', {
      api: 'SYNO.AudioStation.Song',
      method: 'list',
      sid: 's1',
      synotoken: 't1',
      withCookie: false,
      headers: { 'X-SYNO-TOKEN': 't1' },
    })
    expect(seen.opts.headers).toEqual({ 'X-SYNO-TOKEN': 't1' })
  })

  it('login 非 JSON 500 返回状态码', async () => {
    const client = createDsmClient({ fetchImpl: async () => ({ status: 500, text: async () => 'oops' }) })
    await expect(client.login('http://nas', { account: 'demo', password: 'demo' })).resolves.toEqual({ ok: false, code: 500 })
  })

  it('login 成功但缺少 sid 且 HTTP 失败时退回状态码', async () => {
    const client = createDsmClient({ fetchImpl: async () => ({ status: 502, text: async () => JSON.stringify({ success: true, data: {} }) }) })
    await expect(client.login('http://nas', { account: 'demo', password: 'demo' })).resolves.toEqual({ ok: false, code: 502 })
  })

  it('queryInfo 返回 API 描述，并使用 query=all', async () => {
    let seen
    const client = createDsmClient({ fetchImpl: async (url) => { seen = url; return response({ success: true, data: { 'SYNO.AudioStation.Song': { path: 'entry.cgi' } } }) } })
    await expect(client.queryInfo('http://nas')).resolves.toEqual({ 'SYNO.AudioStation.Song': { path: 'entry.cgi' } })
    expect(seen).toContain('query=all')
  })

  it('call 使用 API 信息里的 path', async () => {
    let seen
    const client = createDsmClient({ fetchImpl: async (url) => { seen = url; return response({ success: true, data: {} }) } })
    await client.call('http://nas', { api: 'SYNO.AudioStation.Song', method: 'list', path: 'AudioStation/song.cgi', sid: 's1' })
    expect(seen).toContain('/webapi/AudioStation/song.cgi')
  })

  it('queryInfo 在 success 非 true 时返回空对象', async () => {
    const client = createDsmClient({ fetchImpl: async () => response({ success: false, error: { code: 105 } }) })
    await expect(client.queryInfo('http://nas')).resolves.toEqual({})
  })

  it('queryInfo 非 JSON 响应返回空对象', async () => {
    const client = createDsmClient({ fetchImpl: async () => ({ status: 200, text: async () => '<html>oops</html>' }) })
    await expect(client.queryInfo('http://nas')).resolves.toEqual({})
  })

  it('queryInfo 网络失败向上抛错', async () => {
    const client = createDsmClient({ fetchImpl: async () => { throw new Error('network down') } })
    await expect(client.queryInfo('http://nas')).rejects.toThrow('network down')
  })

  it('call 附带 sid 与 SynoToken', async () => {
    const seen = []
    const client = createDsmClient({ fetchImpl: async (url, opts) => { seen.push({ url, opts }); return response({ success: true, data: { total: 0, songs: [] } }) } })
    const r = await client.call('http://nas', { api: 'SYNO.AudioStation.Song', method: 'list', version: 3, params: { offset: 0, limit: 5 }, sid: 's1', synotoken: 't1' })
    expect(r.success).toBe(true)
    expect(seen[0].opts.headers).toEqual({ Cookie: 'id=s1', 'X-SYNO-TOKEN': 't1' })
    expect(seen[0].url).toContain('_sid=s1')
    expect(seen[0].url).toContain('limit=5')
  })

  it('call 默认使用 entry.cgi 且无 sid 时也可调用', async () => {
    const seen = []
    const client = createDsmClient({ fetchImpl: async (url, opts) => { seen.push({ url, opts }); return response({ success: true, data: { songs: [] } }) } })
    await expect(client.call('http://nas', { api: 'SYNO.AudioStation.Song', method: 'list' })).resolves.toEqual({ success: true, data: { songs: [] } })
    expect(seen[0].url).toContain('/webapi/entry.cgi')
    expect(seen[0].url).not.toContain('_sid=')
    expect(seen[0].opts.headers).toEqual({})
  })

  it('非 JSON 响应不会抛解析异常', async () => {
    const client = createDsmClient({ fetchImpl: async () => ({ status: 500, text: async () => 'oops' }) })
    await expect(client.call('http://nas', { api: 'X', method: 'y' })).resolves.toEqual({ success: false, error: { code: 500 } })
  })

  it('logout 携带会话参数与 Cookie', async () => {
    const seen = []
    const client = createDsmClient({ fetchImpl: async (url, opts) => { seen.push({ url, opts }); return response({ success: true }) } })
    await expect(client.logout('http://nas', { sid: 's1' })).resolves.toEqual({ ok: true })
    expect(seen[0].url).toContain('method=logout')
    expect(seen[0].url).toContain('session=AudioStation')
    expect(seen[0].url).toContain('_sid=s1')
    expect(seen[0].opts.headers).toEqual({ Cookie: 'id=s1' })
  })

  it('logout 吞掉非法 base 与网络错误', async () => {
    const badBase = createDsmClient({ fetchImpl: async () => response({ success: true }) })
    await expect(badBase.logout('not a url', { sid: 's1' })).resolves.toEqual({ ok: true })
    const badFetch = createDsmClient({ fetchImpl: async () => { throw new Error('network down') } })
    await expect(badFetch.logout('http://nas', { sid: 's1' })).resolves.toEqual({ ok: true })
  })

  it('createDsmClient 缺少 fetchImpl 时抛错', () => {
    expect(() => createDsmClient({})).toThrow('createDsmClient requires fetchImpl')
  })
})
