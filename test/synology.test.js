import { describe, expect, it } from 'vitest'
import syno from '../electron/synology.js'

const {
  normalizeBase,
  apiUrl,
  loginParams,
  parseLogin,
  authErrorText,
  isSessionError,
  coverSessionStatus,
  withSession,
  sessionHeaders,
  coverUrl,
} = syno

describe('normalizeBase', () => {
  it('补全协议、去掉尾部斜杠', () => {
    expect(normalizeBase('192.168.1.10:5000')).toBe('http://192.168.1.10:5000')
    expect(normalizeBase('https://nas.example.com/')).toBe('https://nas.example.com')
  })
  it('保留反向代理子路径，去掉 /webapi 后缀', () => {
    expect(normalizeBase('https://host/dsm/')).toBe('https://host/dsm')
    expect(normalizeBase('https://host/dsm/webapi')).toBe('https://host/dsm')
  })
  it('空值和非法地址返回空串', () => {
    expect(normalizeBase('')).toBe('')
    expect(normalizeBase('http://')).toBe('')
    expect(normalizeBase('ftp://nas')).toBe('')
    expect(normalizeBase('file:///etc/passwd')).toBe('')
  })
})

describe('apiUrl', () => {
  it('拼 entry.cgi 并编码参数', () => {
    const u = new URL(apiUrl('http://nas:5000', 'SYNO.AudioStation.Song', 'list', { offset: 0, limit: 10, keyword: 'a b' }))
    expect(u.pathname).toBe('/webapi/entry.cgi')
    expect(u.searchParams.get('api')).toBe('SYNO.AudioStation.Song')
    expect(u.searchParams.get('version')).toBe('1')
    expect(u.searchParams.get('method')).toBe('list')
    expect(u.searchParams.get('keyword')).toBe('a b')
  })
  it('支持 auth.cgi 路径', () => {
    expect(apiUrl('http://nas:5000', 'SYNO.API.Auth', 'login', {}, 6, 'auth.cgi')).toContain('/webapi/auth.cgi')
  })
  it('保留反向代理子路径', () => {
    const u = new URL(apiUrl('https://host/dsm', 'SYNO.AudioStation.Song', 'list'))
    expect(u.pathname).toBe('/dsm/webapi/entry.cgi')
  })
  it('跳过 undefined/null/空参数', () => {
    const u = new URL(apiUrl('http://nas', 'X', 'm', { a: 1, b: undefined, c: null, d: '' }))
    expect(u.searchParams.get('a')).toBe('1')
    expect(u.searchParams.has('b')).toBe(false)
    expect(u.searchParams.has('c')).toBe(false)
    expect(u.searchParams.has('d')).toBe(false)
  })
})

describe('loginParams', () => {
  it('OTP 与 device token', () => {
    expect(loginParams({ account: 'u', password: 'p', otp: '123456' })).toMatchObject({
      api: 'SYNO.API.Auth',
      version: 6,
      method: 'login',
      session: 'AudioStation',
      format: 'sid',
      enable_syno_token: 'yes',
      account: 'u',
      passwd: 'p',
      otp_code: '123456',
    })
    expect(loginParams({ account: 'u', password: 'p', rememberDevice: true })).toMatchObject({
      enable_device_token: 'yes',
      device_name: 'DSMusic',
    })
    expect(loginParams({ account: 'u', password: 'p', did: 'did_1', rememberDevice: true })).toMatchObject({ device_id: 'did_1' })
    expect(loginParams({ account: 'u', password: 'p', did: 'did_1' }).enable_device_token).toBeUndefined()
  })
})

describe('parseLogin / 错误码', () => {
  it('成功响应', () => {
    expect(parseLogin({ success: true, data: { sid: 's', did: 'd', synotoken: 't' } })).toEqual({ ok: true, sid: 's', did: 'd', synotoken: 't' })
  })
  it('失败响应', () => {
    expect(parseLogin({ success: false, error: { code: 406 } })).toEqual({ ok: false, code: 406 })
  })
  it('成功但缺少 sid 视为失败', () => {
    expect(parseLogin({ success: true })).toEqual({ ok: false, code: undefined })
    expect(parseLogin({ success: true, data: { sid: '' } })).toEqual({ ok: false, code: undefined })
  })
  it('OTP 与会话错误', () => {
    expect(authErrorText(406)).toBe('需要两步验证码')
    expect(authErrorText(404)).toBe('两步验证码错误')
    expect(isSessionError(119)).toBe(true)
    expect(isSessionError(106)).toBe(true)
    expect(isSessionError(105)).toBe(false)
    expect(isSessionError(400)).toBe(false)
  })
})

describe('会话与封面 URL', () => {
  it('withSession 只加 _sid，不改原 URL', () => {
    const u = new URL(withSession('http://nas/webapi/entry.cgi?api=x', 's1'))
    expect(u.searchParams.get('_sid')).toBe('s1')
    expect(u.searchParams.get('api')).toBe('x')
  })
  it('sessionHeaders', () => {
    expect(sessionHeaders('s1', 't1')).toEqual({ Cookie: 'id=s1', 'X-SYNO-TOKEN': 't1' })
  })
  it('coverUrl 只支持歌曲封面并映射尺寸', () => {
    const song = (px) => new URL(coverUrl('http://nas', 'song:m1', px))
    expect(song(160).searchParams.get('method')).toBe('getsongcover')
    expect(song(160).searchParams.get('id')).toBe('m1')
    expect(song(160).searchParams.get('size')).toBe('small')
    expect(song(600).searchParams.get('size')).toBe('medium')
    expect(song(1024).searchParams.get('size')).toBe('large')
    expect(song(1600).searchParams.get('size')).toBe('original')
    expect(coverUrl('http://nas', 'album:a1', 160)).toBe('')
    expect(coverUrl('http://nas', 'artist:ar1', 160)).toBe('')
    expect(coverUrl('http://nas', '', 160)).toBe('')
  })
})

describe('coverSessionStatus', () => {
  const body = (code) => Buffer.from(JSON.stringify({ success: false, error: { code } }))

  it('200 + JSON 会话错误映射成 401', () => {
    expect(coverSessionStatus(200, 'application/json', body(119))).toBe(401)
  })
  it('200 + text/plain 的会话错误同样映射成 401', () => {
    expect(coverSessionStatus(200, 'text/plain', body(106))).toBe(401)
  })
  it('200 + JSON 的非会话错误保持 200', () => {
    expect(coverSessionStatus(200, 'application/json', body(500))).toBe(200)
  })
  it('200 + 图片原样返回', () => {
    expect(coverSessionStatus(200, 'image/png', Buffer.from([0x89, 0x50]))).toBe(200)
  })
  it('非 200 原样返回', () => {
    expect(coverSessionStatus(404, 'application/json', body(119))).toBe(404)
  })
})
