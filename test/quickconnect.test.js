import { describe, expect, it, vi } from 'vitest'
import qcModule from '../electron/quickconnect.js'

const {
  QuickConnectError,
  isQuickConnectId,
  quickConnectIdOf,
  payload,
  safeControlHost,
  safeRelayRegion,
  safePingpongPath,
  createQuickConnect,
} = qcModule

const ok = (json) => ({ ok: true, status: 200, json: async () => json })

describe('QuickConnect 输入解析', () => {
  it('识别裸 ID 与 *.quickconnect.to', () => {
    expect(quickConnectIdOf('mynas')).toBe('mynas')
    expect(quickConnectIdOf('MyNAS')).toBe('mynas')
    expect(quickConnectIdOf('mynas.quickconnect.to')).toBe('mynas')
    expect(quickConnectIdOf('https://mynas.quickconnect.to')).toBe('mynas')
    expect(quickConnectIdOf('https://mynas.quickconnect.to:443/webapi')).toBe('mynas')
    expect(quickConnectIdOf('mynas.quickconnect.to:443')).toBe('mynas')
    expect(quickConnectIdOf('mynas.quickconnect.to/webapi')).toBe('mynas')
    expect(quickConnectIdOf('mynas.quickconnect.cn')).toBe('mynas')
    expect(quickConnectIdOf('https://mynas.quickconnect.cn')).toBe('mynas')
  })

  it('普通地址不当作 QuickConnect', () => {
    expect(quickConnectIdOf('192.168.1.10')).toBe('')
    expect(quickConnectIdOf('192.168.1.10:5000')).toBe('')
    expect(quickConnectIdOf('mynas:5000')).toBe('')
    expect(quickConnectIdOf('nas.local')).toBe('')
    expect(quickConnectIdOf('https://nas.example.com')).toBe('')
    expect(quickConnectIdOf('ftp://mynas.quickconnect.to')).toBe('')
    expect(quickConnectIdOf('foo.bar.quickconnect.to')).toBe('')
    expect(quickConnectIdOf('')).toBe('')
  })

  it('QuickConnect ID 只接受字母数字与连字符', () => {
    expect(isQuickConnectId('a')).toBe(true)
    expect(isQuickConnectId('my-nas')).toBe(true)
    expect(isQuickConnectId('-bad')).toBe(false)
    expect(isQuickConnectId('bad-')).toBe(false)
    expect(isQuickConnectId('bad_name')).toBe(false)
    expect(isQuickConnectId('bad.dot')).toBe(false)
  })
})

describe('QuickConnect 协议', () => {
  it('payload 与官方客户端一致', () => {
    expect(payload('get_server_info', 'mynas')).toEqual([{
      version: 1,
      command: 'get_server_info',
      id: 'mainapp_https',
      serverID: 'mynas',
      stop_when_error: false,
      stop_when_success: false,
      is_gofile: false,
      path: '',
    }])
    expect(payload('request_tunnel', 'mynas')[0].stop_when_success).toBe(true)
  })

  it('控制字段校验', () => {
    expect(safeControlHost('usc.quickconnect.to')).toBe('usc.quickconnect.to')
    expect(safeControlHost('quickconnect.to')).toBe('quickconnect.to')
    expect(safeControlHost('cnc.quickconnect.cn')).toBe('cnc.quickconnect.cn')
    expect(safeControlHost('quickconnect.cn')).toBe('quickconnect.cn')
    expect(safeControlHost('evil.example')).toBe('')
    expect(safeControlHost('usc.quickconnect.to/path')).toBe('')
    expect(safeRelayRegion('us')).toBe('us')
    expect(safeRelayRegion('../x')).toBe('')
    expect(safePingpongPath('/pingpong')).toBe('/pingpong')
    expect(safePingpongPath('pingpong')).toBe('')
    expect(safePingpongPath('/../x')).toBe('')
  })

  it('get_server_info → request_tunnel → 中继 pingpong', async () => {
    const calls = []
    const fetchImpl = vi.fn(async (url, opts) => {
      calls.push({ url, opts })
      if (url === 'https://global.test/Serv.php') return ok([{ errno: 0, env: { control_host: 'usc.quickconnect.to' } }])
      if (url === 'https://usc.quickconnect.to/Serv.php') return ok([{ errno: 0, env: { relay_region: 'us' }, server: { pingpong_path: '/pp' } }])
      if (url === 'https://mynas.us.quickconnect.to/pp') return ok('ok')
      throw new Error(`unexpected ${url}`)
    })
    const qc = createQuickConnect({ fetchImpl, globalUrl: 'https://global.test/Serv.php' })
    await expect(qc.resolve('MyNAS')).resolves.toEqual({
      id: 'mynas',
      origin: 'https://mynas.us.quickconnect.to',
      relayRegion: 'us',
      controlHost: 'usc.quickconnect.to',
      pingpongPath: '/pp',
    })
    expect(calls).toHaveLength(3)
    expect(JSON.parse(calls[0].opts.body)[0]).toMatchObject({ command: 'get_server_info', serverID: 'mynas' })
    expect(JSON.parse(calls[1].opts.body)[0]).toMatchObject({ command: 'request_tunnel', serverID: 'mynas', stop_when_success: true })
    expect(calls[2].opts.headers).toMatchObject({
      Origin: 'https://mynas.us.quickconnect.to',
      Referer: 'https://mynas.us.quickconnect.to',
    })
  })

  it('中国区服务使用 .cn 中继域名', async () => {
    const calls = []
    const fetchImpl = vi.fn(async (url, opts) => {
      calls.push({ url, opts })
      if (url === 'https://global.cn.test/Serv.php') return ok([{ errno: 0, env: { control_host: 'cnc.quickconnect.cn' } }])
      if (url === 'https://cnc.quickconnect.cn/Serv.php') return ok([{ errno: 0, env: { relay_region: 'cn4' }, server: { pingpong_path: '/pp' } }])
      if (url === 'https://mynas.cn4.quickconnect.cn/pp') return ok({ success: true })
      throw new Error(`unexpected ${url}`)
    })
    const qc = createQuickConnect({ fetchImpl, globalUrl: 'https://global.cn.test/Serv.php' })
    await expect(qc.resolve('mynas')).resolves.toMatchObject({
      origin: 'https://mynas.cn4.quickconnect.cn',
      relayRegion: 'cn4',
      controlHost: 'cnc.quickconnect.cn',
    })
    expect(calls[2].url).toBe('https://mynas.cn4.quickconnect.cn/pp')
  })

  it('全球服务查不到时回退到中国区服务', async () => {
    const urls = ['https://global.to.test/Serv.php', 'https://global.cn.test/Serv.php']
    const fetched = []
    const fetchImpl = async (url) => {
      fetched.push(url)
      if (url === urls[0]) return ok([{ errno: 4, errinfo: 'Ds info not found' }])
      if (url === urls[1]) return ok([{ errno: 0, env: { control_host: 'cnc.quickconnect.cn' } }])
      if (url === 'https://cnc.quickconnect.cn/Serv.php') return ok([{ errno: 0, env: { relay_region: 'cn4' }, server: { pingpong_path: '/pp' } }])
      if (url === 'https://mynas.cn4.quickconnect.cn/pp') return ok('ok')
      throw new Error(`unexpected ${url}`)
    }
    const qc = createQuickConnect({ fetchImpl, globalUrls: urls })
    await expect(qc.resolve('mynas')).resolves.toMatchObject({ origin: 'https://mynas.cn4.quickconnect.cn' })
    expect(fetched.slice(0, 2)).toEqual(urls)
  })

  it('Alias 不存在时给出明确错误', async () => {
    const fetchImpl = async () => ok([{ errno: 4, errinfo: 'Alias not found' }])
    const qc = createQuickConnect({ fetchImpl })
    await expect(qc.resolve('nosuchid')).rejects.toThrow('未找到该 QuickConnect ID')
  })

  it('设备信息不存在时提示 NAS 离线/未启用 QuickConnect', async () => {
    const fetchImpl = async () => ok([{ errno: 4, errinfo: 'get_server_info.go:119[Ds info not found]' }])
    const qc = createQuickConnect({ fetchImpl })
    await expect(qc.resolve('mynas')).rejects.toThrow('未找到该设备')
  })

  it('无效 control_host / relay_region / pingpong 路径被拒绝', async () => {
    let step = 0
    const fetchImpl = async (url) => {
      step++
      if (step === 1) return ok([{ errno: 0, env: { control_host: 'evil.example' } }])
      if (step === 2) return ok([{ errno: 0, env: { relay_region: '../evil' }, server: { pingpong_path: '/pp' } }])
      if (step === 3) return ok([{ errno: 0, env: { relay_region: 'us' }, server: { pingpong_path: '../pp' } }])
      return ok('ok')
    }
    const qc = createQuickConnect({ fetchImpl, globalUrl: 'https://global.test/Serv.php' })
    await expect(qc.resolve('mynas')).rejects.toBeInstanceOf(QuickConnectError)
    await expect(qc.resolve('mynas')).rejects.toThrow()
  })

  it('中继 pingpong HTTP 失败时报错', async () => {
    const fetchImpl = async (url) => {
      if (url === 'https://global.test/Serv.php') return ok([{ errno: 0, env: { control_host: 'usc.quickconnect.to' } }])
      if (url === 'https://usc.quickconnect.to/Serv.php') return ok([{ errno: 0, env: { relay_region: 'us' }, server: { pingpong_path: '/pp' } }])
      return { ok: false, status: 502, json: async () => ({}) }
    }
    const qc = createQuickConnect({ fetchImpl, globalUrl: 'https://global.test/Serv.php' })
    await expect(qc.resolve('mynas')).rejects.toThrow('中继连接失败')
  })
})
