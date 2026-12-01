// 构建 MCP CLI（Windows x64 独立 exe）。没有安装 Go 时给出明确提示。
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const outDir = join(root, 'resources', 'bin')
const out = join(outDir, 'dsm-music-mcp.exe')
mkdirSync(outDir, { recursive: true })

const r = spawnSync('go', ['build', '-trimpath', '-ldflags', '-s -w', '-o', out, '.'], {
  cwd: join(root, 'mcp-cli'),
  stdio: 'inherit',
  env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' },
})
if (r.error) {
  console.error('构建 MCP CLI 需要 Go 1.22+（go 未找到）：', r.error.message)
  process.exit(1)
}
if (r.status !== 0) process.exit(r.status ?? 1)
console.log(`MCP CLI → ${out}`)
