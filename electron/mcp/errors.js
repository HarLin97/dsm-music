// MCP 工具错误：业务失败以 isError 结果返回，避免把可纠正的参数问题升级成 JSON-RPC 错误。
class McpToolError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'McpToolError'
    this.code = code
  }
}

const textResult = (payload) => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }],
})

const errorResult = (error) => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({ error: String(error?.message || error || '操作失败') }) }],
})

// 包住工具处理器：成功返回 JSON 文本，失败返回 isError，不让异常冒泡成协议错误。
const guard = (fn) => async (args, extra) => {
  try {
    return textResult(await fn(args || {}, extra))
  } catch (error) {
    return errorResult(error)
  }
}

module.exports = { McpToolError, textResult, errorResult, guard }
