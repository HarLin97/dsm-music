// 群晖 Web API 客户端。fetchImpl 由主进程注入 net.fetch，测试注入假 fetch。
const { apiUrl, loginParams, parseLogin, sessionHeaders, withSession } = require('./synology')

function createDsmClient({ fetchImpl }) {
  if (typeof fetchImpl !== 'function') throw new Error('createDsmClient requires fetchImpl')

  async function json(url, opts) {
    const res = await fetchImpl(url, opts)
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch {}
    return { status: res.status, data }
  }

  return {
    async login(base, creds) {
      const url = apiUrl(base, 'SYNO.API.Auth', 'login', loginParams(creds), 6, 'auth.cgi')
      const { data, status } = await json(url)
      if (!data) return { ok: false, code: status }
      return parseLogin(data)
    },

    async logout(base, { sid } = {}) {
      try {
        // URL 构造也可能抛错（非法 base），一并吞掉：登出失败不应阻塞本地退出流程
        const url = withSession(apiUrl(base, 'SYNO.API.Auth', 'logout', { session: 'AudioStation' }, 6, 'auth.cgi'), sid)
        await json(url, { headers: sessionHeaders(sid, '') })
      } catch {}
      return { ok: true }
    },

    async queryInfo(base) {
      try {
        const url = apiUrl(base, 'SYNO.API.Info', 'query', { query: 'SYNO.AudioStation.*' }, 1, 'query.cgi')
        const { data } = await json(url)
        if (!data || data.success !== true) return {}
        return data.data || {}
      } catch {
        // 探测失败等同于“无 API 描述”，由调用方决定是否降级
        return {}
      }
    },

    async call(base, { api, method, version = 1, params = {}, sid, synotoken }) {
      const url = withSession(apiUrl(base, api, method, params, version), sid)
      const { data, status } = await json(url, { headers: sessionHeaders(sid, synotoken) })
      if (!data) return { success: false, error: { code: status } }
      return data
    },
  }
}

module.exports = { createDsmClient }
