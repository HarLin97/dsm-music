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
      const url = withSession(apiUrl(base, 'SYNO.API.Auth', 'logout', { session: 'AudioStation' }, 6, 'auth.cgi'), sid)
      try { await json(url, { headers: sessionHeaders(sid, '') }) } catch {}
      return { ok: true }
    },

    async queryInfo(base) {
      const url = apiUrl(base, 'SYNO.API.Info', 'query', { query: 'SYNO.AudioStation.*' }, 1, 'query.cgi')
      const { data } = await json(url)
      if (!data || data.success !== true) return {}
      return data.data || {}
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
