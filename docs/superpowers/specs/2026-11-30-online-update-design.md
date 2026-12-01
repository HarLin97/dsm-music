# 在线升级设计（2026-11-30）

## 目标

GitHub Releases 发布新安装包后，客户端能自动发现并提醒；用户可从应用内直接下载、校验并安装，同时始终能看到直连与国内镜像的下载地址。下载优先直连 GitHub，失败时自动回退到国内常用加速服务。

## 非目标

- 不做增量 / 差分更新（每次下载完整安装包）。
- 不做签名校验（项目暂未购买代码签名证书）；依赖 GitHub TLS、发布资产 SHA-256 摘要与各平台安装包文件头校验（PE / ELF+AppImage / ar / zip）。
- 不订阅预发布版本：使用 `/releases/latest`，预发布版本不会提醒。
- 不内置 GitHub Token；自动检查限制为每 6 小时一次，避免 60 次/小时的无登录限流。

## 用户体验

1. 启动约 12 秒后检查一次，之后每 6 小时检查一次。
2. 发现新版本：
   - 主窗口顶部出现更新横幅（版本、大小、下载/详情/稍后提醒）。
   - 系统托盘弹出气泡，托盘菜单出现“发现新版本 x.y.z，点击下载”。
   - 账户菜单出现“检查更新…”“自动检查更新”和当前更新状态入口。
3. 点“下载并安装”：
   - 按“直连 → gh-proxy.com → ghproxy.net → ghfast.top → moeyy → ghproxy.cc”顺序尝试。
   - 显示当前来源、第几个源、速度、百分比；可取消。
   - 下载完成后校验大小、SHA-256（发布方提供时）和当前平台安装包的文件头。
4. 安装（按 `target` 分流）：
   - Windows 安装版：`app.relaunch` 在退出后启动安装包，参数 `/S --updated --force-run`，静默安装并由 NSIS 的 `--force-run` 拉起新版本。
   - Windows 便携版：新 exe 复制到旧 exe 所在目录，退出后 `app.relaunch` 启动新文件。
   - Linux AppImage：复制到当前 AppImage 同目录、`chmod +x`，原子替换后 `app.relaunch`；deb：`shell.openPath` 交给系统安装器（需要管理员权限），应用不退出。
   - macOS：用 `ditto` 解压 zip，备份并替换当前 `.app`（失败回滚），再启动新包内的可执行文件。
5. 重启后如果安装包已经下载但尚未安装，从 `pending-<kind>.json`（旧版单文件 `pending.json` 会自动迁移）恢复“已下载待安装”状态。

## 模块划分

| 文件 | 职责 |
| --- | --- |
| `electron/updater.js` | 纯编排：semver 比较、发布/资产解析、检查源并行竞速、镜像回退、状态机、`pending-<kind>.json`、安装决策。网络/文件/进程通过 `adapter` 注入，可在 Vitest 中用假 adapter 覆盖失败路径。 |
| `electron/updateHttp.js` | Electron `net` 适配：JSON 请求、302 兜底、流式下载（连接/空闲/总超时、进度、SHA-256、半成品清理）、`app.relaunch`。`net` 自动使用系统代理。 |
| `electron/main.js` | 创建更新器、定时检查、IPC、托盘菜单、`update:state` / `update:open` 广播、安装后退出。 |
| `electron/preload.js` | `window.dsm.update*` / `onUpdateState` / `onUpdateOpen` / `openExternal` / `copyText`。 |
| `src/update.js` | 渲染进程 zustand store：最新快照、对话框开关、忽略版本、下载/安装动作。 |
| `src/components/Update.jsx` | 顶部横幅与详情对话框（发布说明、下载地址、进度、安装按钮）。 |

## 状态机

```text
idle ──check──> checking ──> available ──download──> downloading ──> downloaded ──install──> installing
                    │              ▲                        │
                    ├──> latest    └────────cancel──────────┘
                    └──> error
```

状态字段：`status / currentVersion / latestVersion / asset / filePath / notes / pageUrl / error / checkedAt / manual / checking / target / portable / digestVerified / download`。

`checking` 是独立标志：当已有 `available` / `downloaded` 状态时，检查只把 `checking` 设为 true，不替换 `status`，因此横幅、安装按钮和托盘/账户菜单入口不会在每次检查时消失。只有 idle/latest/error 状态才显示 `checking`。

## 检查策略

检查源（`checkSources`）：

1. `https://api.github.com/repos/HarLin97/dsm-music/releases/latest`（直连，0 ms）。
2. 各镜像前缀 + 同一个 API URL（错开 1.2~4.8 秒，避免直连可用时白白请求镜像）。
3. `https://github.com/HarLin97/dsm-music/releases/latest` 的 302 `Location`（直连 2.5 秒后启动）。Electron 44 的 `net.fetch` 在 manual 重定向下会抛 “Redirect was cancelled” 且 `Response.url` 为空，因此该兜底改用 `net.request({ redirect: 'manual' })` 的 `redirect` 事件；如果加速服务直接返回 200 发布页 HTML，则扫描前 512 KB 找 `/releases/tag/<tag>`。
4. 镜像前缀 + releases 页面（错开 4~6 秒）。

所有源并行竞速，第一个有效结果胜出并中止其他请求。API 返回 403/429 时提示“GitHub 请求过于频繁”；全部失败且为手动检查时显示可读错误。

只有直连 `api.github.com` 的响应才信任 `assets` / `digest`；镜像 API 和 302 兜底只取版本标签，下载地址由配置的仓库重新构造，摘要保持为空。这样即使镜像返回伪造 JSON，也无法把安装包指向其他 GitHub 仓库。

结果缓存到 `updates/last-check.json`；6 小时内自动检查直接复用。手动检查始终绕过缓存。自动检查失败时按 5/15/30 分钟退避重试（最多 3 次，403/429 不重试），成功、关闭自动检查或退出时清除重试定时器。

## 下载与校验

- 直接使用 API 返回的 `browser_download_url`，再依次加镜像前缀。
- 每个源写入 `<安装包>.part`；成功后：
  1. 校验大小（API 提供 `size` 时）。
  2. 校验 SHA-256（API `digest` 为 `sha256:` 时）。
  3. 按 `target` 校验文件头（Windows `MZ`、AppImage `ELF` + `AI`、deb `!<arch>`、zip `PK`），且无 `size` 时不小于 1 MB（防止镜像返回 HTML 错误页）。
  4. `rename` 为最终文件，写入 `updates/pending-<kind>.json`。
- 失败会删除 `.part`（等待 WriteStream `close` 释放文件句柄后再删，避免 Windows 文件占用），然后换下一个源。
- `net.request` 使用手动重定向，每一跳都重新校验主机白名单；安装包请求最多 10 跳。
- 下载和检查用操作代际（generation）隔离：检查进行中开始下载会先等检查结束，旧下载/旧检查的异步回调不会覆盖新状态；pending.json 写入的是下载开始时捕获的版本与资产，不会出现“版本 0.4.0 + 文件 0.3.0”。
- 直连和所有镜像都失败时保留发布信息与下载地址，UI 可显示全部链接供手动下载。
- 启动时和每次下载成功后清理 `updates/` 里不再被 pending 引用的旧安装包；安装完成后再次启动会同时删除 pending 元数据和安装包。

## 安全边界

- 下载地址只允许：`github.com`、`api.github.com`、`*.githubusercontent.com`、配置的镜像主机（测试时允许 `127.0.0.1/localhost` 的 HTTP）。资产 URL 还必须锚定在 `<pageBase>/<repo>/releases/download/` 下，仅主机白名单不够。
- 发布说明、资产名、URL 都按不可信数据处理：资产名取 `basename` 并按平台与架构改名为固定的 `DSM-Music-*` 产物名，URL 必须通过仓库锚定检查；`html_url` 不再直接展示，发布页地址由配置仓库和标签构造。
- 镜像来源不提供摘要；镜像链路仍可能被镜像服务替换字节，因此 UI 会明确显示“发布方未提供校验值”，安装由用户主动点击触发。
- `shell:open-external` 只接受 `http/https`；DSP 之外没有新增渲染进程网络权限，CSP 不变。
- 下载的安装包未签名；摘要（直连来源）与平台文件头/大小只用于降低误下载风险，不能替代代码签名。

## 持久化

`<userData>/updates/`：

- `last-check.json`：最近一次发布信息 + 检查时间。
- `pending-<kind>.json`：按安装形态分开的已下载安装包（版本、资产、路径、校验状态）。
- `<安装包>`（exe / AppImage / deb / zip）与 `*.part`：安装包与半成品（启动时清理超过 24 小时的 `.part`）。

## 测试

- `test/updater.test.js`：版本比较（含预发布）、发布解析、仓库锚定与镜像信任、URL 白名单、镜像顺序、API/重定向回退、6 小时缓存、下载回退、摘要/大小失败、取消、重启恢复、重启后摘要保留、检查/下载竞态、已下载状态在失败检查/远端回退后保留、旧安装包清理、安装版/便携版安装参数、AppImage / deb / macOS zip 的产物选择、文件头校验与安装分流、架构不匹配、开发模式拒绝安装、退避重试。
- `test/updateHttp.test.js`：下载重定向白名单、允许的跳转、相对重定向、HTTP 错误、取消（ABORT_ERR）、302 兜底与 200 发布页 HTML 解析。
- `e2e/smoke.test.mjs`：本地假 GitHub API + 按当前平台生成的假安装包，走“账户菜单 → 检查更新 → 下载地址 → 下载 → 校验落盘 → 对话框关闭”全流程。
- 环境变量：`DSM_UPDATE_REPO`、`DSM_UPDATE_API_BASE`、`DSM_UPDATE_PAGE_BASE`、`DSM_UPDATE_MIRRORS`（空字符串表示禁用镜像）、`DSM_UPDATE_ALLOW_HTTP`、`DSM_UPDATE_AUTOCHECK=0`。

## 发布注意事项

Windows 0.3.0、Linux / macOS 0.5.0 及之后的版本内置更新器；更早版本需要手动下载一次最新版。发布流程继续使用 `.github/workflows/release.yml` 产出的 setup/portable、AppImage/deb、dmg/zip 与 `package.json` 版本号即可；GitHub API 会自动提供资产 `digest`。
