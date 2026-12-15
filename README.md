# 群晖音乐 · Apple Music 风格桌面客户端

[![Release](https://img.shields.io/github/v/release/HarLin97/dsm-music?style=flat-square)](https://github.com/HarLin97/dsm-music/releases)

为群晖 DSM 的 **Audio Station** 打造的桌面播放器，界面仿照 Apple Music。Electron + React 实现，直接对接 DSM Web API；提供 Windows、Linux 与 macOS 版本。

> [!NOTE]
> 本项目是由独立开发者开发的**第三方**桌面客户端，并非群晖科技官方产品，与群晖科技及 Apple Inc. 均无隶属、授权或合作关系。截图与宣传片中的曲目、专辑、艺人与封面均为演示用的虚构内容。

## 来源与致谢

本项目是 [Raduap/FN-Music-Apple](https://github.com/Raduap/FN-Music-Apple)（飞牛音乐 fnOS 的 Windows 桌面客户端）的 fork 修改版：保留了原项目 Apple Music 风格的界面与交互，将后端从飞牛 fnOS 音乐 API 替换为群晖 DSM Audio Station，并围绕群晖的能力重做了登录、资料库、歌词、播放列表与歌曲标签编辑等功能。

感谢原作者 [Raduap](https://github.com/Raduap) 以及 FN-Music-Apple 的所有贡献者。原项目与本项目均以 MIT 许可发布，详见 [LICENSE](LICENSE)。

## 界面

<p align="center">
  <img src="docs/screenshots/player.jpg" alt="全屏播放页：同步歌词与当前行的卡拉 OK 进度" width="100%">
</p>

<p align="center">
  <img src="docs/screenshots/poster-wall.jpg" alt="海报墙：全窗专辑封面拼贴、缓慢自动滚动与悬浮播放栏" width="100%">
</p>

| 资料库 | 专辑与播放 |
| :---: | :---: |
| ![资料库主页](docs/screenshots/home.jpg) | ![专辑详情](docs/screenshots/album.jpg) |

| 主题与壁纸 | MCP 服务 |
| :---: | :---: |
| ![墨绿主题与林间壁纸](docs/screenshots/theme-green.jpg) | ![MCP 服务设置](docs/screenshots/mcp.jpg) |

<p align="center">
  <img src="docs/screenshots/ball.png" alt="桌面悬浮球" width="300">
  &nbsp;&nbsp;
  <img src="docs/screenshots/lyrics.png" alt="悬浮歌词窗口" width="440">
</p>

## 功能

- **布局**：整列通高的侧边栏，右侧为导航条、内容区和底部播放栏。窗口宽度 < 980 时侧栏自动收成图标栏（Ctrl+B），< 1240 时队列面板改为浮层。
- **资料库**：主页（最近添加 / 随机推荐 / 播放列表 / 艺人）、最近播放、喜欢的歌曲、专辑、艺人、歌曲（虚拟滚动，列头可排序）、流派、播放列表。
- **最近播放**：记录本机的播放历史，可一键重播或从历史中移除（群晖 Audio Station 没有播放历史接口，因此不跨设备同步）。
- **喜欢的歌曲**：点按歌曲红心加入「喜欢的歌曲」，写入 Audio Station 五星评分；播放栏、全屏播放页、悬浮球与托盘均可操作。
- **详情页**：专辑、艺人、播放列表。
- **搜索**：侧边栏输入即搜，按艺人 / 专辑 / 歌曲分组显示结果。
- **歌曲列表**：单击 / Ctrl 多选 / Shift 连选，↑↓ 键盘导航，右键菜单对多首歌曲操作。
- **播放栏**：随机、循环、上一首 / 下一首、可键盘操作的进度和音量滑块、音质标识、队列管理，重启后恢复上次的队列和播放位置。
- **播放列表**：新建、重命名、删除、添加歌曲、移除歌曲、拖拽调整歌曲顺序；支持把歌曲拖到侧边栏歌单，或在歌曲右键菜单里添加。编辑歌单需要该账号在 Audio Station 中拥有 `playlist_edit` 权限。
- **歌曲信息编辑**：歌曲右键菜单的“编辑歌曲信息…”可修改标题、艺术家、专辑、专辑艺术家、作曲、流派、年份、音轨、碟片和内嵌歌词；多选后可以批量修改勾选的字段（一次最多 100 首）。保存会直接写回 NAS 上的音乐文件（TagLib），需要 `tag_edit` 权限；保存前会再次确认。
- **歌词**：播放栏歌词按钮 / Ctrl+L 打开歌词面板，全屏播放页显示同步歌词，支持双语译文；独立桌面悬浮歌词窗口、样式设置和托盘入口；悬浮球显示当前歌词行。歌词优先取 NAS（`getlyrics` / NAS 歌词插件 `searchlyrics`），为空时用 LRCLIB 兜底。
- **全屏播放页**：封面取色动态模糊背景、歌词、播放队列、音质信息。
- **海报墙**：侧栏「海报墙」打开专辑封面墙；播放栏右侧的「海报墙」按钮打开全部歌曲的歌曲封面墙；播放列表详情页的「海报墙」打开该歌单的歌曲墙。墙面铺满窗口并缓慢自动滚动，顶部工具条与底部播放栏悬浮、静止约 2.5 秒后自动隐藏，移动鼠标 / 点击 / 滚轮时滑出。歌曲墙点击一首歌会把该来源歌单（全部歌曲或当前播放列表）整体入队：选中的歌排在最前，顺序模式下播完接着按列表顺序播其余歌曲（重复关闭时整个列表播完一轮即停，重复全部时继续循环），随机模式则随机其余歌曲，单曲循环时循环该曲；专辑墙点击专辑会在当前队列中定位或播放该专辑。右键使用歌曲 / 专辑菜单。播放、红心、歌词和队列使用底部播放栏与全屏播放页。
- **系统集成**：Windows 媒体控制（SMTC）、键盘媒体键、窗口标题显示当前歌曲。
- **在线升级**：自动检查 GitHub Releases，发现新版本后在主窗口横幅和系统托盘提醒；下载优先直连 GitHub，失败后自动切换国内常用镜像（gh-proxy.com、ghproxy.net、ghfast.top 等），并校验 SHA-256。Windows 安装版静默安装、便携版复制后启动；Linux AppImage 原地替换、deb 打开系统安装器；macOS 替换 `.app` 后重启。
- **MCP 服务**：账户菜单启用后，Codex / Claude 等 MCP 客户端可通过独立的 `dsm-music-mcp.exe` 搜索资料库、查看正在播放并控制播放器；仅 Windows，只监听本机命名管道，不开放端口。
- **外观**：浅色 / 深色 / 跟随系统；主题色经典红、墨绿、海蓝；壁纸、模糊与界面浓度。
- **悬浮球**：桌面迷你播放器，显示封面、歌名、当前歌词行，支持播放控制、滚轮调音量、自由拖动与位置记忆。
- **系统托盘**：关闭窗口后停留在托盘，音乐继续播放。
- **登录**：群晖账号密码 + 两步验证码；可记住设备，下次免验证码。
- **连接**：支持 NAS 地址、HTTPS 域名与群晖 QuickConnect ID（全球 `quickconnect.to` / 中国区 `quickconnect.cn`）；QuickConnect 通过 Synology 中继，无需端口映射或 DDNS。
- **安全**：凭证经 Windows DPAPI（`safeStorage`）加密保存；`sid`/`SynoToken` 只在主进程；生产构建带 CSP；兼容 NAS 自签名证书（只对填写的 NAS 地址放行）。
- **封面缓存**：本地磁盘缓存，默认上限 400 MB；屏幕内封面优先，同时访问 NAS 的封面请求不超过 3 个。
- **稳定性**：页面出错只影响内容区；渲染进程崩溃后自动重新载入。

### 不包含

最近播放只保存在本机。歌词在 NAS 没有插件或歌曲没有歌词时，会查询 LRCLIB（会把歌名/艺人/专辑/时长发送给 LRCLIB）。

## 快捷键

| 按键 | 作用 |
| --- | --- |
| 空格 | 播放 / 暂停 |
| Ctrl + ← / → | 上一首 / 下一首 |
| Ctrl + ↑ / ↓ | 音量 |
| Ctrl + F | 搜索 |
| Ctrl + L | 歌词面板 |
| Ctrl + B | 收起 / 展开侧边栏 |
| Alt + ← / → | 后退 / 前进 |
| ↑ ↓ Home End Enter | 歌曲列表中移动 / 播放 |
| Ctrl + A | 歌曲列表全选 |
| Esc | 关闭菜单 / 面板 / 全屏播放页 / 海报墙 |

## 下载

在 Releases 页面下载对应平台的文件：

- **Windows x64**：`DSM-Music-Setup-*.exe`（安装版）或 `DSM-Music-Portable-*.exe`（便携版）。
- **Linux x64 / arm64**：`DSM-Music-*-x86_64.AppImage` / `DSM-Music-*-arm64.AppImage`，或对应的 `-amd64.deb` / `-arm64.deb`。
- **macOS Intel / Apple Silicon**：`DSM-Music-*-x64.dmg`、`DSM-Music-*-arm64.dmg`，或 `.zip`。

macOS 包使用 ad-hoc 签名，未使用 Apple Developer ID 签名与公证。从浏览器下载后首次打开若提示“已损坏，无法打开”，这是 Gatekeeper 给下载文件加的隔离标记，并非文件损坏，执行一次：

```bash
sudo xattr -cr "/Applications/群晖音乐.app"
```

然后在“系统设置 → 隐私与安全性”中允许打开（或在 Finder 中右键“打开”）。Linux AppImage 需先 `chmod +x`；deb 可用 `sudo apt install ./DSM-Music-*.deb` 安装。

### 在线升级

Windows、Linux 与 macOS 都支持应用内在线升级：启动后约 12 秒检查一次 GitHub Releases，之后每 6 小时检查一次；也可以在账户菜单或托盘菜单里手动“检查更新”。发现新版本后：

1. 主窗口顶部显示更新横幅，托盘弹出气泡提醒；点“下载并安装”开始下载。
2. 下载先尝试 GitHub 直连，失败后按顺序切换 `gh-proxy.com`、`ghproxy.net`、`ghfast.top`、`moeyy`、`ghproxy.cc` 等国内镜像；对话框里同时列出全部直连/镜像地址，可以复制到浏览器或下载工具。
3. 下载完成后按发布方提供的 SHA-256 校验，并按平台检查安装包文件头（Windows PE、Linux ELF/ar、macOS zip）。
4. 安装方式：
   - **Windows 安装版**：NSIS 静默安装并自动重启；**便携版**：复制到当前 exe 所在目录后启动新版本。
   - **Linux AppImage**：下载后原地替换当前 AppImage 并重启；**deb**：下载后打开系统安装器（安装需要管理员权限），安装完成后重新打开应用。
   - **macOS**：下载 zip 后替换当前 `.app` 并重启；dmg 仍可从发布页手动下载。应用内更新会清除新包的隔离标记；首次手动安装仍需按上面的 `xattr` 步骤允许一次。

GitHub API 未登录时每小时最多 60 次请求，因此自动检查限制为每 6 小时一次。Windows 0.3.0、Linux / macOS 0.5.0 及之后的版本内置更新器；更早的版本需要手动下载一次最新版，之后即可在线升级。下载地址、镜像列表和状态机设计见 `electron/updater.js`。

## MCP 服务（Windows）

启用后，Codex / Claude 等支持 MCP 的客户端可以通过独立 CLI 调用资料库与播放器；不需要安装 Node，也不需要端口或 token。

1. 保持应用运行，打开「账户菜单 → MCP 服务…」并启用。
2. 点「复制 Codex (TOML)」或「复制 JSON」，粘贴到客户端配置并重新加载客户端。
3. 应用退出后 CLI 会退出；再次使用时由客户端重新拉起。应用未运行时 CLI 会重试约 3 秒后给出中文错误。

Codex（`~/.codex/config.toml`），与 dbx 等 MCP 服务的配置方式一致：

```toml
[mcp_servers.dsm_music]
command = 'C:\Users\<用户名>\AppData\Local\dsm-music\bin\dsm-music-mcp.exe'
```

Claude Desktop：

```json
{"mcpServers":{"dsm_music":{"command":"C:\\Users\\<用户名>\\AppData\\Local\\dsm-music\\bin\\dsm-music-mcp.exe"}}}
```

设置面板会把 CLI 复制到上面这个稳定路径并生成准确配置。工具包括资料库搜索、专辑 / 艺人 / 歌单 / 歌词、正在播放 / 队列，以及播放、暂停、切歌、seek、音量、随机 / 循环和队列管理；不提供标签编辑、文件写入或凭据读取。服务只通过当前 Windows 用户的命名管道与本机应用通信，不开放网络端口。

## 开发

需要 Node.js 22 或更高版本；打包 Windows 版还需要 Go 1.22+（用于构建 MCP CLI）。

```bash
npm install
npm run dev          # Vite 热更新 + Electron
npm start            # 构建后以生产模式运行
npm run build:mcp-cli # 单独构建 resources/bin/dsm-music-mcp.exe（需要 Go）
npm run dist         # 打包 Windows x64 安装版 + 便携版（自动构建 MCP CLI）
npm run dist:linux   # 打包 Linux AppImage + deb（x64 / arm64）
npm run dist:mac     # 打包 macOS dmg + zip（x64 / arm64）
```

Linux / macOS 包建议在对应系统或 GitHub Actions 上构建；Windows 上只保证 Windows 打包可用。

### 检查与测试

```bash
npm run lint         # ESLint
npm test             # 单元测试（Vitest）
npm run test:e2e     # 启动 DSM 模拟服务器和 Electron，走登录/播放/重启流程
npm run check        # lint + 单元测试 + 构建
```

Linux 上没有显示器时，端到端测试用 `xvfb-run -a npm run test:e2e`。

### 没有群晖 NAS 时调试

```bash
npm run mock
```

登录时服务器地址填 `127.0.0.1:5666`，账号 `demo`，密码 `demo`。需要两步验证时用 `MOCK_REQUIRE_OTP=1 npm run mock`，验证码 `123456`。演示数据可加 `MOCK_SHOWCASE=1`。

### 真实 NAS 联调

```bash
DSM_SERVER=192.168.1.10:5000 DSM_ACCOUNT=demo DSM_PASSWORD=secret DSM_OTP=123456 npm run probe
```

该脚本只在本地打印 API 描述与样例响应，不保存凭证。

## 结构

```text
electron/main.js      主进程：登录、dsm:// 协议代理、窗口、托盘、封面缓存接线
electron/dsmProxyPolicy.js dsm:// 代理允许的 Audio Station 读写方法白名单
electron/synology.js  群晖纯函数：地址、URL、登录参数、错误码、会话头
electron/dsmClient.js 群晖 API 客户端（注入 fetch）
electron/lyricsSource.js LRCLIB 歌词兜底
electron/lyricsWindow.js 悬浮歌词窗口
electron/updater.js   在线升级：版本比较、发布解析、镜像回退、下载/安装状态机
electron/updateHttp.js 在线升级的网络/文件/进程适配（Electron net，自动走系统代理）
electron/preload.js   向渲染进程暴露的 window.dsm IPC
src/api.js            群晖 API 封装、资料库聚合、歌词、播放列表与 DTO 映射
src/lyrics.js         歌词加载/缓存、LRC 解析与双语合并
src/components/TagEditor.jsx 歌曲标签编辑对话框
src/store.js          播放器 / 界面 / 登录状态（zustand）
src/components/       播放栏、侧边栏、歌曲列表、卡片、菜单、全屏播放页
src/pages/            各页面
src/wall/             海报墙：分带排版与无限滚动
dev/mock-dsm.js       Audio Station 模拟服务器
test/                 单元测试
e2e/                  端到端测试
```

渲染进程的所有请求（接口、封面、音频流）都发往 `dsm://srv/...`，由主进程补充 `sid`/`SynoToken` 后转发到 `<服务器>/webapi/...`，渲染进程接触不到凭证。

## 说明

群晖没有公开完整的 Audio Station API 文档。本项目使用的接口来自社区实现（见设计文档），按 DSM 7 的 Web API 实现；首次连接真实 NAS 时建议先运行 `npm run probe` 核对返回结构。如果群晖更新后接口有变化，请调整 `electron/synology.js`、`src/api.js` 与 `dev/mock-dsm.js`。

歌单写操作使用 `SYNO.AudioStation.Playlist` 的 `create` / `rename` / `delete` / `updatesongs`。如果账号没有 `playlist_edit` 权限，创建或编辑会失败；请在 Audio Station 的用户权限中开启。歌曲标签编辑使用 Audio Station 内部的 `tag_editor.cgi`（TagLib 写文件），需要 `tag_edit` 权限，并会直接覆盖原文件的标签。歌词兜底 LRCLIB 是可选的外部服务，不需要 API Key。

应用内的登录页支持 QuickConnect（全球 `quickconnect.to` 与中国区 `quickconnect.cn`）；`npm run probe` 命令行工具仍只接受直连地址，联调 QuickConnect 请在应用登录页输入 QuickConnect ID。

## 许可

[MIT](LICENSE)
