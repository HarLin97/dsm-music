# 群晖音乐（Synology Audio Station 客户端）设计

- 日期：2026-11-24
- 状态：已确认，待实施
- 关联项目：由现有飞牛音乐 Electron 客户端改造而来

## 1. 背景与目标

现有应用是飞牛 fnOS 的第三方 Windows 客户端，直接对接 `/music/api/v1`。本次改造把后端整体替换为群晖 DSM 的 **Audio Station** Web API，保留 Apple Music 风格的界面、播放器和桌面集成。

目标：

- 登录群晖 DSM（DSM 7.x，账号密码 + 两步验证），浏览和播放 Audio Station 音乐库。
- 彻底移除飞牛相关代码，不做双后端。
- 对外全面改名为“群晖音乐”，内部标识一并更换。
- 只保留群晖能稳定支持的能力；没有可靠接口的功能直接移除，不伪造数据。

非目标：

- 不支持 QuickConnect 中转（需填写 IP 或 DDNS）。
- 不做音频转码兜底。
- 不做歌词、收藏、歌单编辑、播放历史上报。
- 不迁移旧飞牛版本的配置、队列或缓存。

## 2. 关键决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 改造范围 | 彻底替换为群晖 | 不维护两套未公开 API |
| 功能边界 | 按群晖能力重新定义 | 群晖没有可靠的歌词/收藏/历史接口 |
| 接入架构 | 主进程代理（`dsm://`） | 凭证不进渲染进程，复用现有缓存、流超时和 CSP |
| 命名 | 全面改名 | 避免继续以“飞牛音乐”名义连接群晖 |
| 歌词 | v1 不做 | 群晖歌词是客户端插件体系，不是稳定 Web API |
| 写操作 | v1 全部只读 | 歌单增删改与 Pins 写入缺乏可靠公开文档 |
| 版本 | `2.0.0` | 后端不兼容旧版本 |

## 3. 功能范围

### 3.1 保留

- **登录**：服务器地址、账号、密码、OTP；可选择记住设备（device token）以在后续登录/续期时免 OTP。
- **资料库**：主页（最近添加、随机推荐、歌单、艺人）、专辑（列表/详情/排序）、艺人（列表/详情）、歌曲（虚拟滚动/排序）、流派（列表/详情）、搜索（歌曲/专辑/艺人）、播放列表（只读浏览与播放）。
- **播放**：队列、随机/循环、进度/音量、重启恢复队列与位置、SMTC/媒体键、音质标识（codec/bitrate/采样率）。
- **桌面集成**：托盘、悬浮球、窗口标题、媒体键。
- **外观**：主题色、深浅模式、壁纸、动画、无障碍。
- **缓存**：封面内存缓存 + 主进程磁盘缓存。

### 3.2 移除

- 歌词面板、全屏歌词、双语歌词、翻译开关、悬浮歌词窗口及相关设置与托盘入口。
- 红心/“喜欢的歌曲”、收藏菜单、拖拽到喜欢。
- 歌单新建/改名/删除/增删歌、拖拽到歌单。
- “最近播放”页面与播放历史上报。
- 飞牛 OAuth 登录、独立账号模式。
- 飞牛 `authx` 签名、`music-token` Cookie、`/music` 路径假设。

### 3.3 保留但降级

- **全屏播放页**：保留封面取色背景、队列、音质信息，不再有歌词。
- **悬浮球**：保留封面、歌名、艺人、播放控制，去掉当前歌词行；面板高度相应调整。
- **主页“为你推荐”**：没有推荐接口，从专辑库随机取样（沿用现有逻辑）。
- **音质标识**：显示 codec、bitrate、sample rate；没有可靠 bit depth 时不显示位深。

## 4. 产品身份

| 项 | 新值 |
|---|---|
| 对外名称 | 群晖音乐（README 注明第三方客户端，非群晖官方） |
| package name | `dsm-music-desktop` |
| appId | `com.dsmusic.desktop` |
| 自定义协议 | `dsm://srv` |
| preload 全局 | `window.dsm` |
| 数据目录 | `%APPDATA%/DSMusic`（通过 `app.setPath('userData', ...)` 显式设置） |
| 测试用数据目录环境变量 | `DSM_USER_DATA` |
| localStorage 前缀 | `dsm:` |
| DOM 事件 | `dsm:*` |
| 安装包 | `DSM-Music-Setup-*` / `DSM-Music-Portable-*` |
| User-Agent | `DSMusic/<version>` |
| 版本号 | `2.0.0` |

旧数据目录与旧 localStorage 键不读取、不迁移。

## 5. 架构

### 5.1 进程边界

```
渲染进程 src/api.js
  └─ fetch("dsm://srv/webapi/AudioStation/song.cgi?...")
       └─ 主进程 protocol.handle('dsm')
            ├─ 补 _sid、Cookie: id=<sid>、X-SYNO-TOKEN
            ├─ 转发到 <base>/webapi/...
            ├─ 封面请求 → electron/coverCache.js 磁盘缓存
            └─ 音频流 → Range 转发 + 响应头超时 + 数据空闲超时
```

约束：

- 渲染进程永远接触不到 `sid`、`SynoToken`、密码或 OTP。
- 生产 CSP 只允许 `dsm:` 作为 `connect-src`/`img-src`/`media-src` 的来源之一。
- 主进程继续负责自签名证书放行、超时、取消传播与连接池保护。

### 5.2 主进程

**新增 `electron/synology.js`**

- `normalizeBase(input)`：把用户输入规范为服务根地址。
  - `192.168.1.10:5000` → `http://192.168.1.10:5000`
  - 保留 `https://`
  - 去掉尾部 `/` 与可选的 `/webapi`
  - 支持反向代理子路径，如 `https://host/dsm`
- `apiUrl(base, api, method, params)`：按 `SYNO.API.Info` 返回的 `path` 拼请求；缺省用 `entry.cgi`。
- `queryApiInfo(base)`：请求 `SYNO.API.Info`，取得 `SYNO.AudioStation.*` 的 `maxVersion` 与 `path`。
- `login/logout/relogin`：封装 `SYNO.API.Auth`。
- `friendlyAuthError(code)`：群晖认证错误码 → 中文文案。

**改造 `electron/main.js`**

- 注册协议 `dsm`。
- 登录 IPC：`auth:login { server, account, password, otp, rememberDevice }`。
- 会话状态：`{ base, account, password, sid, synotoken, did }`，使用 `safeStorage` 加密写入 `session.bin`。
- 删除 OAuth 窗口、`persist:fnos-oauth` 分区、`authx` 调用。
- `userAgentFallback` 改为纯 ASCII 的 `DSMusic/<version>`，并保持“必须在 `whenReady` 之前设置”的现有约束。
- 封面缓存识别 `cover.cgi`。
- 音频流识别 `api=SYNO.AudioStation.Stream` 且 `method=stream`，同时兼容 `.cgi` 与 `entry.cgi`。
- 请求统一补 `_sid` 和 `X-SYNO-TOKEN`。

**改造 `electron/preload.js`**

- `window.fn` → `window.dsm`。
- 移除歌词相关 IPC。
- 登录参数增加 `otp`、`rememberDevice`。

**改造 `electron/util.js`**

- 删除 `authx`、`signPayload`、`sha256` 中不再使用的部分。
- 保留并复用 `abortAfter`、`streamWithIdle`、`friendlyError`、`truncate`、`trayTooltip`。
- `normalizeBase` 改为群晖语义。

### 5.3 渲染进程

**重写 `src/api.js`**

- 继续导出同一套领域对象：`Song / Album / Artist / Playlist / Genre`。
- 列表统一使用 `offset/limit`，返回 `{ list, total }`。
- `fetchAll` 按 offset 翻页，保留 `onPage` 渐进渲染。
- 歌曲请求固定带 `additional=song_tag,song_audio,song_rating`。
- 映射规则：
  - `duration` 归一化为秒（按实机单位判断，必要时除以 1000）。
  - `bitrate` 归一化为 kbps（按实机单位判断）。
  - `codec` 转大写。
  - `sampleRate` 直接取；无 `bitDepth` 时不显示。
  - 封面编码为 `coverId = "<type>:<id>"`，类型为 `album/artist/song`。
- `coverUrl(coverId, size)` 按类型选择 `getalbumcover` / `getartistcover` / `getsongcover`。

**删除**

- `src/lyrics.js`、`src/lyrics/`、`src/components/FloatingLyricsSettings.jsx`、`lyrics.html`。
- 歌词相关状态、事件、按钮、面板、托盘菜单。
- 收藏与歌单写操作的 UI、状态和事件。

**改造**

- `src/store.js`：去掉歌词广播、收藏写队列、播放上报；保留队列、播放位置、SMTC、托盘/悬浮球广播。
- `src/lib.js`：移除 `parseLrc` 与歌词相关工具；保留时间格式化、封面取色、视口、异步数据与随机工具。
- `src/App.jsx`：移除歌词设置入口与相关快捷键（Ctrl+L）。
- `Player.jsx`：移除歌词按钮、歌词面板、翻译开关；全屏页保留封面/队列/音质。
- `SongList.jsx`：移除红心、喜欢、拖拽到歌单；保留多选、键盘导航、右键中仍有效的操作。
- `Sidebar.jsx`：移除“喜欢的歌曲”“最近播放”和歌词开关；保留主页/搜索/专辑/艺人/歌曲/流派/播放列表/最近添加。
- `src/pages/Login.jsx`：重写为服务器地址 + 账号 + 密码 + OTP + 记住设备。
- `src/pages/Library.jsx`：移除 Favorites、RecentlyPlayed；保留 Albums/Artists/Songs/Genres/Playlists。
- `src/pages/Detail.jsx`：移除收藏操作；保留专辑/艺人/歌单详情。
- `src/components/common.jsx`：移除 `useFavoriteSync` 与歌曲拖拽载荷（`SONG_DRAG_TYPE`）；保留封面、状态页、菜单/对话框/Toast。
- `src/App.jsx`：路由移除 `/favorites`、`/recent-played`，快捷键移除 Ctrl+L。
- `Ball.jsx` 与 `electron/ballGeometry.js`：去掉歌词行并校准面板高度。
- `electron/tray.js`：移除悬浮歌词菜单项。

**构建与素材**

- `vite.config.mjs`：入口减为 `main` + `ball`；CSP 中 `fnm:` 全部替换为 `dsm:`。
- `package.json`：名称、appId、产物名、版本 `2.0.0`。
- `index.html`、`ball.html`：页面标题与品牌文案更新。
- `electron/tray.js`、窗口标题、菜单、toast 文案：品牌名统一改为“群晖音乐”。
- GitHub Actions：产物名与环境变量同步改名。
- `scripts/screenshots.mjs` 与 `scripts/promo/*`：移除依赖歌词/收藏的画面，更新展示数据与品牌文案。

## 6. 认证与会话

### 6.1 登录流程

单页两步式，不再区分 NAS 账号与独立账号：

1. 输入服务器地址。
2. 失焦或点击“连接”时请求 `SYNO.API.Info`，确认可连通且存在 `SYNO.AudioStation.Song`；否则提示“该 NAS 未安装 Audio Station”。
3. 输入账号、密码。
4. 服务器要求 OTP 时，就地展开 6 位验证码输入框。
5. 可选“记住此设备”：登录时带 `enable_device_token=yes&device_name=群晖音乐`，保存返回的 `did`。

### 6.2 登录参数

```
api=SYNO.API.Auth
version=6
method=login
session=AudioStation
format=sid
enable_syno_token=yes
account=<account>
passwd=<password>
otp_code=<otp>            # 需要时
enable_device_token=yes   # 勾选记住设备时
device_name=DSMusic       # 勾选记住设备时；保持 ASCII
device_id=<did>           # 后续登录免 OTP 时
```

后续请求由主进程附带：

- `_sid=<sid>`
- `X-SYNO-TOKEN: <synotoken>`

### 6.3 会话续期

收到 `105/106/107/119` 时：

1. **有 `did`**：用账号密码 + `device_id` 静默重登；并发请求共享同一次重登；成功后重放原请求。
2. **无 `did`**：无法免 OTP，广播 `dsm:auth-lost`，回登录页并预填账号，提示重新输入验证码。

退出登录调用 `SYNO.API.Auth logout`，清除 `session.bin`、`sid`、`synotoken`，停止播放。

### 6.4 错误码

| 情况 | 行为 |
|---|---|
| 400 账号或密码错误 | 提示账号或密码错误，不区分具体哪一项 |
| 401 账号停用 / 402 权限不足 | 显示对应友好文案 |
| 403 / 406 需要 OTP | 展开验证码输入框 |
| 404 OTP 错误 | 提示验证码错误，保留已填账号密码 |
| 105/106/107/119 | 按 6.3 续期 |
| 证书不受信任 | 仅对用户填写的 NAS 主机放行自签名证书 |
| 网络不可达 | 启动恢复允许离线进入；播放时再报错 |

### 6.5 安全约束

- 密码、OTP、`sid`、`SynoToken` 不进入渲染进程，不写日志。
- 默认 `http://`（DSM 5000），检测到 HTTP 时提示建议使用 HTTPS，但不强制。
- 不支持 QuickConnect；README 写明需使用 IP 或 DDNS。
- 密码以 DPAPI 加密保存，用于静默续期；未勾选“记住此设备”时会话过期必须重新输入 OTP。

## 7. API 映射

以下方法名与字段来自社区实现，实施时需通过 `SYNO.API.Info` 与真实 NAS 响应核对。

| 能力 | API / 方法 | 备注 |
|---|---|---|
| API 探测 | `SYNO.API.Info` `method=query` | 登录后调用，获取版本与路径 |
| 登录/登出 | `SYNO.API.Auth` `login/logout` | 主进程专用 |
| 歌曲列表 | `SYNO.AudioStation.Song` `list` | `offset/limit`、`sort_by` |
| 歌曲搜索 | `SYNO.AudioStation.Song` `search` | `keyword` |
| 歌曲详情 | `SYNO.AudioStation.Song` `getinfo` | 可选 |
| 专辑列表/详情 | `SYNO.AudioStation.Album` `list/getinfo` | 按艺人筛选可用 `artist` |
| 艺人列表 | `SYNO.AudioStation.Artist` `list` | |
| 流派列表 | `SYNO.AudioStation.Genre` `list` | |
| 歌单列表/详情 | `SYNO.AudioStation.Playlist` `list/getinfo` | 只读 |
| 歌单内歌曲 | `SYNO.AudioStation.Song` `search` + `playlist` | 参数名待实机确认 |
| 按专辑/艺人/流派筛选歌曲 | `SYNO.AudioStation.Song` `list/search` + `album/artist/genre` | 参数名待实机确认 |
| 艺人专辑 | `SYNO.AudioStation.Album` `list` + `artist` | |
| 封面 | `SYNO.AudioStation.Cover` `getsongcover/getalbumcover/getartistcover` | `size=small/medium/large/original` |
| 音频流 | `SYNO.AudioStation.Stream` `stream` | `id`；默认不转码；不可用时尝试 `SYNO.AudioPlayer.Stream` |

歌曲请求固定附加 `additional=song_tag,song_audio,song_rating`，否则只返回 `id/path/title/type` 等最小字段。

### 7.1 领域模型

```js
Song    = { id, title, artist, artistId, album, albumId, coverId,
            duration, codec, bitrate, sampleRate, year, trackNo, discNo }
Album   = { id, name, artist, artistId, coverId, year, trackCount }
Artist  = { id, name, coverId, albumCount, trackCount }
Playlist= { id, name, trackCount, coverId }
Genre   = { id, name, trackCount }
```

不包含：`favorite`、`bitDepth`（除非实机确认）、歌词字段。

### 7.2 封面

- 编码：`coverId = "album:<id>" | "artist:<id>" | "song:<id>"`。
- 渲染层按用途请求尺寸，并映射到群晖尺寸：列表 160 → `small`，播放栏 600 → `medium`，全屏 1024 → `large`，更大尺寸 → `original`。
- 磁盘缓存 key：`base | coverId | size`。
- 歌曲无封面时回退到专辑封面。

## 8. 音频流

- 默认请求原始文件，不转码。
- 转发 `Range` 头，保证拖动进度可用。
- 响应头超时 30 s，响应体数据空闲超时 15 s；切歌/换源时取消传播到上游，释放连接。
- Chromium 不支持的编码（ALAC/APE/WMA 等）由现有 `audio.onerror` 提示并跳下一首。
- 不发送播放历史上报。

## 9. 数据目录与迁移

- `app.setPath('userData', path.join(app.getPath('appData'), 'DSMusic'))`。
- 测试通过 `DSM_USER_DATA` 覆盖。
- 不读取旧飞牛目录、不迁移队列/设置/缓存。
- `prefs.json` 保留外观、壁纸、托盘、悬浮球、窗口位置等本地偏好。

## 10. Mock 服务器与测试

### 10.1 `dev/mock-server.js`

重写为 DSM 模拟器，覆盖：

- `auth.cgi`：账号密码、OTP 缺失返回 406、错误 OTP 返回 404、device token 登录、logout、会话失效注入（环境变量）。
- `query.cgi`：返回 AudioStation API 版本与路径。
- `AudioStation/{song,album,artist,genre,playlist,cover,stream}.cgi`：
  - 分页、搜索、排序、additional 字段。
  - 封面返回真实图片字节。
  - 音频流返回可播放的测试音频并支持 Range。
- 保留 `MOCK_SHOWCASE=1` 展示数据；移除写延迟逻辑（v1 无写入）。

### 10.2 单元测试

- 新增 `test/synology.test.js`：地址规范化、URL 构造、登录参数、错误码映射、领域映射、封面 URL。
- 重写 `test/api.test.js`：群晖 DTO 映射与分页。
- 更新 `test/coverCache.test.js`、`test/util.test.js`。
- 更新 `test/lib.test.js`：移除 LRC 解析用例。
- 删除 `test/lyrics.test.js`、`test/lyricsGeometry.test.js`。
- `test/ballGeometry.test.js` 按新高度调整。

### 10.3 端到端测试

重写 `e2e/smoke.test.mjs`：

- OTP 登录（先触发 406，再提交验证码）。
- 浏览专辑、艺人、歌曲、流派、歌单。
- 搜索。
- 播放、暂停、切歌、拖动进度。
- 重启后恢复队列与位置。
- 托盘与悬浮球可见性与控制。
- 断言不存在歌词、红心、喜欢的歌曲、歌单编辑入口。

命令保持：`npm run test:e2e`（先构建）；Linux 用 `xvfb-run -a`。

## 11. 实施阶段

1. **改名与减法**
   - 协议、preload 全局、数据目录、appId、产物名、localStorage/事件前缀。
   - 删除歌词、收藏、歌单编辑及相关页面入口。
   - 此阶段结束时应用可启动，但登录与资料库不可用。
2. **认证与代理**
   - `electron/synology.js`、登录页、session 加密、`dsm://` 转发。
   - OTP、device token、续期、错误文案。
   - Mock 服务器支持 `auth.cgi` 与 `query.cgi`。
3. **资料库与播放**
   - 列表/详情/搜索/封面/音频流/分页与映射。
   - 补全 mock 接口。
4. **收尾**
   - 单元测试、e2e、README、CHANGELOG、截图与宣传材料。
   - 真实 DSM 7 NAS 联调。

## 12. 已知风险与验证方式

1. **接口方法名/字段未经真实设备确认**
   - 验证：`SYNO.API.Info` 探测 + `scripts/dsm-probe.mjs` 打印真实响应。
   - 缓解：群晖细节集中在 `electron/synology.js` 与 `src/api.js`。
2. **个人音乐库 vs 共享音乐库**
   - v1 先按 `library=shared` 实现；联调时若曲库在个人库，补 `library` 选项。
3. **音频格式兼容**
   - FLAC/MP3/AAC 预期正常；不支持的格式不转码，直接跳下一首。
4. **会话被顶掉（107）**
   - 静默重登可能使对方会话失效；按群晖单会话语义处理并提示。
5. **分页/排序/筛选字段差异**
   - 不同 DSM 版本的 `sort_by`、`album/artist/genre/playlist` 筛选参数可能不同；映射层兜底，实机校准。
6. **封面接口与尺寸值**
   - `small/medium/large/original` 需实机确认；缓存层不依赖具体值。

## 13. 验收标准

- `npm run check` 通过（lint、单元测试、构建）。
- `npm run test:e2e` 通过。
- 真实 DSM 7 NAS 手工验证：
  - 2FA 登录与“记住设备”免 OTP。
  - 会话过期自动续期。
  - FLAC/MP3 播放、暂停、切歌、拖动进度。
  - 专辑/艺人/歌曲/流派/歌单/搜索/封面正确。
  - 分页与排序正常。
  - 自签名 HTTPS 可用。
- 渲染进程代码中不出现 `sid`、`SynoToken`、密码。
- CSP 的网络来源只允许 `dsm:`（图片仍允许 `self/blob/data`）。
- 界面上不再出现歌词、红心、喜欢的歌曲、最近播放、歌单编辑入口。

## 14. 参考资料

群晖没有完整的 Audio Station 官方 API 文档，以下资料用于确定能力边界，实施时仍需以真实 NAS 响应为准：

- [DSM Login Web API Guide](https://kb.synology.com/en-global/DG/DSM_Login_Web_API_Guide/3) — `SYNO.API.Auth`、OTP、device token
- [n4s4/synology-api AudioStation 文档](https://n4s4.github.io/synology-api/docs/apis/classes/audiostation) — Playlist、Pin、RemotePlayer、Stream
- [Synology Community: HTTP request for Song information](https://community.synology.com/enu/forum/17/post/71505) — Song list 与 `additional` 字段
- [n8n Synology Audio Station 节点](https://ncnodes.com/package/n8n-nodes-synology-suite/synologyAudioStation) — Song list/search 返回结构
- [Home Assistant: Audio Station Media Player](https://community.home-assistant.io/t/synology-audio-station-media-player/30423/2) — Playlist list
- [SynologyDotNet.AudioStation](https://www.nuget.org/packages/SynologyDotNet.AudioStation/0.4.2) — 反向工程得到的接口清单
- [kwent/syno](https://github.com/kwent/syno) / [mikespub/synology](https://packagist.org/packages/mikespub/synology) — 早期 API 封装
- [hc2-addons dsaudio.lua](https://raw.githubusercontent.com/ErwanAliasr1/hc2-addons/30aed8b24eff9482825cd145d94e1a40fa5739c9/multimedia/Synology/dsaudio/dsaudio.lua) — 实际请求字符串
- [Audio Station 技术规格](https://www.synology.com/en-global/dsm/7.4/software_spec/audio_station) — 功能范围（艺人/专辑/流派等）

