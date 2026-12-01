// 群晖 DSM Web API 的纯函数：地址、参数、会话头、错误码。
// 不依赖 Electron，便于单元测试。
const AUTH_API = 'SYNO.API.Auth'
const AUTH_VERSION = 6
const SESSION_NAME = 'AudioStation'
const DEVICE_NAME = 'DSMusic'

function normalizeBase(input) {
  let raw = String(input || '').trim()
  if (!raw) return ''
  const isHttp = /^https?:\/\//i.test(raw)
  // 显式写了非 HTTP(S) 协议（ftp://、file:/// 等）直接拒绝，不能当成主机名补 http://
  if (!isHttp && /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return ''
  if (!isHttp) raw = 'http://' + raw
  let u
  try { u = new URL(raw) } catch { return '' }
  let p = u.pathname.replace(/\/+$/, '')
  if (/\/webapi$/i.test(p)) p = p.replace(/\/webapi$/i, '')
  return `${u.origin}${p}`
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1') } catch { return '' }
}

function apiUrl(base, api, method, params = {}, version = 1, path = 'entry.cgi') {
  const u = new URL(base + '/webapi/' + path)
  u.searchParams.set('api', api)
  u.searchParams.set('version', String(version))
  u.searchParams.set('method', method)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v))
  }
  return u.toString()
}

function loginParams({ account, password, otp, did, rememberDevice, deviceName = DEVICE_NAME } = {}) {
  const p = {
    api: AUTH_API,
    version: AUTH_VERSION,
    method: 'login',
    session: SESSION_NAME,
    format: 'sid',
    enable_syno_token: 'yes',
    account: String(account || ''),
    passwd: String(password || ''),
  }
  if (otp) p.otp_code = String(otp)
  if (did) p.device_id = String(did)
  else if (rememberDevice) {
    p.enable_device_token = 'yes'
    p.device_name = deviceName
  }
  return p
}

function parseLogin(json) {
  if (json && json.success === true) {
    const d = json.data || {}
    const sid = String(d.sid || '')
    // 成功标志但缺 sid 无法建立会话，按失败处理
    if (!sid) return { ok: false, code: json.error?.code }
    return { ok: true, sid, did: String(d.did || ''), synotoken: String(d.synotoken || '') }
  }
  return { ok: false, code: json && json.error && json.error.code }
}

const AUTH_ERRORS = {
  400: '账号或密码错误',
  401: '账号已被停用',
  402: '没有访问权限',
  403: '需要两步验证码',
  404: '两步验证码错误',
  406: '需要两步验证码',
  407: '账号已被封锁',
}
const authErrorText = (code) => AUTH_ERRORS[code] || `登录失败（${code || '未知错误'}）`

const SESSION_CODES = new Set([106, 107, 119])
const isSessionError = (code) => SESSION_CODES.has(Number(code))

// 封面代理可能收到 HTTP 200 的 DSM 会话错误（success:false, code 106/107/119）。
// 把这种响应映射成 401，渲染层才会走重登分支；图片和其它错误原样返回。
function coverSessionStatus(status, type, body) {
  if (status !== 200) return status
  const t = String(type || '').toLowerCase()
  if (t.startsWith('image/')) return status
  let parsed = null
  try { parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body)) } catch {}
  if (!parsed || parsed.success !== false) return status
  return isSessionError(parsed.error && parsed.error.code) ? 401 : status
}

function withSession(url, sid) {
  const u = new URL(url)
  if (sid) u.searchParams.set('_sid', sid)
  return u.toString()
}

function sessionHeaders(sid, synotoken) {
  const h = {}
  if (sid) h.Cookie = `id=${sid}`
  if (synotoken) h['X-SYNO-TOKEN'] = synotoken
  return h
}

// 渲染层传像素尺寸（160/600/1024/…），群晖封面接口只认 small/medium/large/original
function coverSize(size) {
  if (size === 'small' || size === 'medium' || size === 'large' || size === 'original') return size
  const px = Number(size)
  if (!Number.isFinite(px)) return 'small'
  return px <= 160 ? 'small' : px <= 600 ? 'medium' : px <= 1024 ? 'large' : 'original'
}

// 把渲染层的 coverId（album:<id> / artist:<id> / song:<id>）变成封面接口 URL
function coverUrl(base, coverId, size = 'small') {
  const s = String(coverId || '')
  if (!s.startsWith('song:')) return ''
  const id = s.slice(5)
  if (!id) return ''
  return apiUrl(base, 'SYNO.AudioStation.Cover', 'getsongcover', { id, size: coverSize(size) }, 1)
}

module.exports = {
  AUTH_API,
  AUTH_VERSION,
  SESSION_NAME,
  DEVICE_NAME,
  normalizeBase,
  hostOf,
  apiUrl,
  loginParams,
  parseLogin,
  authErrorText,
  isSessionError,
  coverSessionStatus,
  withSession,
  sessionHeaders,
  coverUrl,
}
