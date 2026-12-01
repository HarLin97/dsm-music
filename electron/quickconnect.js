// Synology QuickConnect（QC）解析：把 QC ID 换成中继 origin，并完成 relay 的 pingpong 预热。
// 协议参考 N4S4/synology-api 与 nullvoidptr/qcon；纯逻辑 + 注入 fetch，便于单测。
// 全球服务使用 global.quickconnect.to，中国区使用 global.quickconnect.cn（中继域名后缀随 control_host）。
const GLOBAL_URL = 'https://global.quickconnect.to/Serv.php'
const GLOBAL_CN_URL = 'https://global.quickconnect.cn/Serv.php'
const GLOBAL_URLS = [GLOBAL_URL, GLOBAL_CN_URL]
const ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

class QuickConnectError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'QuickConnectError'
    this.code = code
  }
}

const isQuickConnectId = (value) => ID_RE.test(String(value || '')) && !String(value).includes('.')

// 输入可以是 QC ID、<id>.quickconnect.to / .cn 或带协议的同域地址。
// 裸的、不含点/端口/路径的单词按 QC ID 处理；IP 和普通域名仍走直连。
function quickConnectIdOf(input) {
  const raw = String(input || '').trim()
  if (!raw) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let u
    try { u = new URL(raw) } catch { return '' }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
    return idFromHost(u.hostname)
  }
  // 无协议但带端口 / 路径的 QuickConnect 域名也识别
  try {
    const u = new URL(`https://${raw}`)
    if (isQuickConnectHost(u.hostname)) return idFromHost(u.hostname)
  } catch {}
  if (/[\s/:]/.test(raw)) return ''
  return idFromHost(raw)
}

const isQuickConnectHost = (hostname) => {
  const host = String(hostname || '').toLowerCase()
  return host.endsWith('.quickconnect.to') || host.endsWith('.quickconnect.cn')
}

function idFromHost(hostname) {
  const host = String(hostname || '').toLowerCase()
  if (isQuickConnectHost(host)) {
    const label = host.replace(/\.quickconnect\.(to|cn)$/i, '')
    return label && !label.includes('.') && isQuickConnectId(label) ? label : ''
  }
  // 裸 ID：没有点；有数字/字母/连字符
  return isQuickConnectId(host) ? host : ''
}

function payload(command, id) {
  return [{
    version: 1,
    command,
    id: 'mainapp_https',
    serverID: id,
    stop_when_error: false,
    stop_when_success: command === 'request_tunnel',
    is_gofile: false,
    path: '',
  }]
}

function safeControlHost(value) {
  const host = String(value || '').trim().toLowerCase()
  if (!/^[a-z0-9.-]+$/.test(host)) return ''
  if (host !== 'quickconnect.to' && !host.endsWith('.quickconnect.to') && host !== 'quickconnect.cn' && !host.endsWith('.quickconnect.cn')) return ''
  return host
}

// 中国区 control_host 是 cnc.quickconnect.cn，中继 origin 也要用 .cn 后缀；
// 全球服务则是 *.quickconnect.to。
const relayDomainOf = (controlHost) => (
  controlHost === 'quickconnect.cn' || controlHost.endsWith('.quickconnect.cn') ? 'quickconnect.cn' : 'quickconnect.to'
)

const safeRelayRegion = (value) => (/^[a-z0-9-]{1,20}$/i.test(String(value || '')) ? String(value).toLowerCase() : '')
const safePingpongPath = (value) => {
  const path = String(value || '')
  if (!path.startsWith('/') || path.includes('..') || path.includes('\\') || path.includes('#')) return ''
  return path
}

function responseItem(json, command) {
  const item = Array.isArray(json) ? json[0] : json
  if (!item || item.errno !== 0) {
    const errno = item?.errno
    const info = String(item?.errinfo || item?.errmsg || '').trim()
    if (errno === 4) {
      // Synology 区分“别名不存在”与“别名存在但查不到设备信息”（NAS 离线 / QC 未连上）。
      if (/alias not found/i.test(info)) throw new QuickConnectError('未找到该 QuickConnect ID，请检查 ID 是否正确', 4)
      throw new QuickConnectError('QuickConnect 未找到该设备。请确认 NAS 在线且已启用 QuickConnect，或检查 ID 是否正确。', 4)
    }
    throw new QuickConnectError(`QuickConnect ${command} 失败${errno ? `（${errno}${info ? `：${info}` : ''}）` : ''}`, errno)
  }
  return item
}

function createQuickConnect({ fetchImpl, globalUrl, globalUrls = GLOBAL_URLS, timeoutMs = 15000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('createQuickConnect 需要 fetchImpl')
  const urls = globalUrl ? [globalUrl] : globalUrls

  async function postJson(url, body) {
    const signal = AbortSignal.timeout(timeoutMs)
    let res
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
    } catch (e) {
      throw new QuickConnectError(`无法连接 QuickConnect 服务：${e?.message || e}`, -1)
    }
    if (!res.ok) throw new QuickConnectError(`QuickConnect 服务返回 HTTP ${res.status}`, res.status)
    try { return await res.json() } catch { throw new QuickConnectError('QuickConnect 返回内容不是有效 JSON', -2) }
  }

  // 先查全球服务，再查中国区服务；任一返回设备信息即采用。
  async function serverInfo(id) {
    let lastError = null
    for (const url of urls) {
      try {
        const item = responseItem(await postJson(url, payload('get_server_info', id)), 'get_server_info')
        const controlHost = safeControlHost(item.env?.control_host)
        if (!controlHost) {
          lastError = new QuickConnectError('QuickConnect 未返回有效的 control_host', -3)
          continue
        }
        return { controlHost }
      } catch (e) {
        lastError = e
      }
    }
    throw lastError || new QuickConnectError('QuickConnect 解析失败', -3)
  }

  async function resolve(idInput) {
    const id = String(idInput || '').toLowerCase()
    if (!isQuickConnectId(id)) throw new QuickConnectError('QuickConnect ID 无效', 400)

    const { controlHost } = await serverInfo(id)
    const tunnel = responseItem(
      await postJson(`https://${controlHost}/Serv.php`, payload('request_tunnel', id)),
      'request_tunnel',
    )
    const relayRegion = safeRelayRegion(tunnel.env?.relay_region)
    const pingpongPath = safePingpongPath(tunnel.server?.pingpong_path)
    if (!relayRegion || !pingpongPath) throw new QuickConnectError('QuickConnect 未返回有效的 relay_region / pingpong_path', -4)

    const origin = `https://${id}.${relayRegion}.${relayDomainOf(controlHost)}`
    try {
      const res = await fetchImpl(`${origin}${pingpongPath}`, {
        method: 'GET',
        headers: { Origin: origin, Referer: origin, Accept: '*/*' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new QuickConnectError(`中继连接失败（HTTP ${res.status}）`, res.status)
    } catch (e) {
      if (e instanceof QuickConnectError) throw e
      throw new QuickConnectError(`无法连接 QuickConnect 中继：${e?.message || e}`, -5)
    }
    return { id, origin, relayRegion, controlHost, pingpongPath }
  }

  return { resolve }
}

module.exports = {
  GLOBAL_URL,
  GLOBAL_CN_URL,
  GLOBAL_URLS,
  QuickConnectError,
  isQuickConnectId,
  quickConnectIdOf,
  isQuickConnectHost,
  payload,
  safeControlHost,
  relayDomainOf,
  safeRelayRegion,
  safePingpongPath,
  createQuickConnect,
}
