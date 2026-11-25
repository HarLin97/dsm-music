// 群晖 Web API 客户端。fetchImpl 由主进程注入 net.fetch，测试注入假 fetch。
const {
  AUTH_API,
  AUTH_VERSION,
  SESSION_NAME,
  apiUrl,
  loginParams,
  parseLogin,
  sessionHeaders,
  withSession,
} = require('./synology')

// 错误策略：login/queryInfo/call 的网络、URL、响应体读取错误向上抛，由主进程调用方兜底；
// logout 是唯一例外，任何错误都吞掉并返回成功。
// 账号密码、sid、synotoken 都是凭据，绝不能写入日志。
function createDsmClient({ fetchImpl, timeout = 20000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('createDsmClient requires fetchImpl')

  async function json(url, opts = {}) {
    const res = await fetchImpl(url, { ...opts, signal: opts.signal || AbortSignal.timeout(timeout) })
    const text = await res.text()
    let data = null
    // 非 JSON 响应（门户页、网关错误页）只记为 null，不在此处抛解析异常
    try { data = JSON.parse(text) } catch {}
    return { status: res.status, data }
  }

  return {
    async login(base, creds) {
      // 账号密码走 POST 表单体，不能出现在 URL（会进日志、代理和浏览器历史）
      const p = loginParams(creds)
      const { api, method, version, ...body } = p
      const url = apiUrl(base, api, method, {}, version, 'auth.cgi')
      const { data, status } = await json(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body).toString(),
      })
      if (!data) return { ok: false, code: status }
      const result = parseLogin(data)
      // 响应成功但缺 sid 时 parseLogin 拿不到错误码，退回到 HTTP 状态
      if (!result.ok && result.code == null && status >= 400) return { ok: false, code: status }
      return result
    },

    async logout(base, { sid } = {}) {
      try {
        // URL 构造也可能抛错（非法 base），一并吞掉：登出失败不阻塞本地退出流程
        const url = withSession(apiUrl(base, AUTH_API, 'logout', { session: SESSION_NAME }, AUTH_VERSION, 'auth.cgi'), sid)
        await json(url, { headers: sessionHeaders(sid, '') })
      } catch {}
      return { ok: true }
    },

    async queryInfo(base) {
      const url = apiUrl(base, 'SYNO.API.Info', 'query', { query: 'all' }, 1, 'query.cgi')
      const { data } = await json(url)
      // 只有“响应体可读但不可用”才降级为空描述；网络/读取错误继续向上抛
      if (!data || data.success !== true) return {}
      return data.data || {}
    },

    async call(base, { api, method, version = 1, params = {}, path = 'entry.cgi', sid, synotoken }) {
      const url = withSession(apiUrl(base, api, method, params, version, path), sid)
      const { data, status } = await json(url, { headers: sessionHeaders(sid, synotoken) })
      if (!data) return { success: false, error: { code: status } }
      return data
    },
  }
}

module.exports = { createDsmClient }
