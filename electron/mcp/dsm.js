// MCP 侧对 DSM Web API 的调用包装：复用主进程的 state / dsm 客户端与静默续期。
const { McpToolError } = require('./errors')

const SESSION_CODES = new Set([106, 107, 119])

// dsmErrorText 是纯函数，放在 shared 里；这里动态 import 一次，供错误文案使用。
let sharedPromise = null
function shared() {
  sharedPromise ||= import('../../shared/library.mjs')
  return sharedPromise
}

function createMcpDsm({ getState, getClient, relogin, getHeaders = () => ({}) }) {
  async function call(api, method, { version = 1, params = {}, path } = {}) {
    const state = getState()
    if (!state.base || !state.sid) throw new McpToolError('尚未登录群晖账号')
    const { dsmErrorText } = await shared()
    const run = () => getClient().call(state.base, {
      api,
      method,
      version,
      path: path || state.apiPaths[api] || 'entry.cgi',
      params,
      sid: state.sid,
      synotoken: state.synotoken,
      headers: getHeaders(),
      withCookie: !state.qcId,
    })
    let res
    try {
      res = await run()
    } catch (e) {
      throw new McpToolError(`无法连接群晖服务器：${e?.message || e}`)
    }
    if (!res || res.success !== true) {
      const code = res?.error?.code
      if (SESSION_CODES.has(Number(code))) {
        try { await relogin() } catch { throw new McpToolError('登录已失效，请重新登录') }
        try { res = await run() } catch (e) { throw new McpToolError(`无法连接群晖服务器：${e?.message || e}`) }
      }
    }
    if (!res || res.success !== true) throw new McpToolError(dsmErrorText(res?.error?.code), res?.error?.code)
    return res.data || {}
  }

  return { call }
}

module.exports = { createMcpDsm }
