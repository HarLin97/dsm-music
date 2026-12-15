# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

群晖音乐 (DSM Music) is an Electron + React 19 desktop client (Windows, Linux, macOS) for Synology DSM Audio Station, styled after Apple Music. It talks to the DSM Web API (`/webapi/entry.cgi`, `SYNO.AudioStation.*`). No TypeScript, no bundler aliases; UI copy and code comments are Chinese.

## Commands

Node.js >= 22 required.

```bash
npm install          # 国内网络可设 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm run dev          # Vite (port 5173, strict) + Electron with hot reload
npm start            # production build, then run Electron
npm run build        # vite build → dist/ (main, ball entries)
npm run lint         # ESLint over everything
npm test             # Vitest unit tests (test/**/*.test.js)
npm run test:e2e     # vite build + node:test e2e against dev/mock-dsm.js
npm run check        # lint + unit tests + build
npm run dist         # electron-builder → release/ (Windows x64 nsis + portable)
npm run build:mcp-cli # Go 1.22+ → resources/bin/dsm-music-mcp.exe（Windows MCP CLI）
npm run dist:linux   # Linux AppImage + deb, x64 + arm64 (build on Linux/CI)
npm run dist:mac     # macOS dmg + zip, x64 + arm64 (build on macOS/CI)
npm run mock         # DSM Audio Station mock on :5666 (127.0.0.1:5666, demo/demo)
npm run probe        # real-NAS probe, needs DSM_SERVER/DSM_ACCOUNT/DSM_PASSWORD
```

Single test file / single test:

```bash
npx vitest run test/synology.test.js
npx vitest run -t "normalizeBase"
node --test --test-concurrency=1 e2e/smoke.test.mjs   # after npm run build
```

Linux CI runs e2e under `xvfb-run -a`. The e2e test starts its own mock server and a throwaway userData dir (`DSM_USER_DATA`); useful mock env vars: `PORT`, `MOCK_REQUIRE_OTP=1` (require the two-step code `123456`), `MOCK_SHOWCASE=1` (fictional demo data for screenshots/promo). Screenshots/promo need ffmpeg/Chromium, see README.

## Architecture

### Process split and the credential boundary

- `electron/main.js` — main process. Owns authentication, all HTTP access to the NAS, the custom windows (main, ball), tray, prefs, and the `dsm://` protocol.
- `electron/preload.js` — the entire renderer↔main IPC surface (`window.dsm.*`). Add new privileged capabilities here and an `ipcMain` handler in main; do not widen `nodeIntegration`.
- `src/` — renderer (ESM + JSX). It has **no direct access** to the NAS or to tokens.

Every renderer request (JSON API, cover images, audio stream) goes to `dsm://srv/...`. The main process appends the `SYNO.API.Auth` session (`sid` cookie + `SynoToken` header) and forwards to `state.base` (`<server>/webapi`). This keeps credentials out of the renderer and is why the production CSP only allows `dsm:` for `connect-src`/`img-src`/`media-src` (`vite.config.mjs`). Adding a new remote origin requires touching that CSP.

The proxy is read-only for everything except playlist writes and `SYNO.AudioStation.Song.setrating` (the like action), which must be POST. The allowlist lives in the pure, unit-tested `electron/dsmProxyPolicy.js`.

Auth is a Synology account + password plus an optional two-step verification code; “remember this device” stores a device token (`did`) so later logins skip the code. Sessions are encrypted with `safeStorage` (DPAPI) into `userData/session.bin`; prefs live in `userData/prefs.json`. Expiry is silently renewed in the main process (`relogin`, using the saved password or device token), deduplicated across concurrent requests; renderer-side `api.js` also retries once on session error codes and emits `dsm:auth-lost` if renewal fails.

QuickConnect: a bare single-label server input (or `<id>.quickconnect.to` / `.cn`) is treated as a QC ID and resolved in `electron/quickconnect.js`. It tries `global.quickconnect.to/Serv.php` first, then `global.quickconnect.cn/Serv.php` (China); the successful `get_server_info` gives `control_host` (`*.quickconnect.to` or `*.quickconnect.cn`), then `request_tunnel` on the control host gives `relay_region`/`pingpong_path`, and the relay origin is `https://<id>.<region>.<domain>` where the domain follows the control host (`.to` or `.cn`). QC requests use the default session cookie jar instead of the manual `Cookie` header (dsmClient `withCookie: false`), send `entry.cgi` for login/API info, and a `webRequest.onBeforeSendHeaders` hook adds `Origin`/`Referer` for relay origins. After login the DSM `id=<sid>` cookie is written into the jar; restore re-resolves the relay and re-primes cookies. Direct connections keep the previous manual-cookie path.

### Renderer

- `src/App.jsx` — HashRouter shell, global shortcuts, nav strip, page transitions/scroll restoration, auth gate. Routes map to `src/pages/*`; every page should call `usePageTitle` so the title appears in the nav strip after scrolling, and is wrapped by `ErrorBoundary` so a page crash cannot take down the shell.
- `src/store.js` — three zustand stores:
  - `useUI`: toasts, context menus, dialogs, panels, theme/palette/wallpaper, motion, page title.
  - `useAuth`: `loading | out | in`.
  - `usePlayer`: single module-level `Audio`, queue/index, shuffle/repeat, volume, queue persistence (localStorage key prefix `dsm:`), play-position restore, MediaSession/SMTC, and broadcasting state to tray/ball windows.
- `src/history.js` — local recent-played history (DSM has no play-history API): server-scoped `localStorage`, written by the player's `playing` event via `recordPlay`, capped at 200 entries; `resolveRecent` overlays fresh library metadata on snapshots. History changes refresh the page via `dsm:recent-changed`.
- `src/api.js` — API wrapper + DTO mappers (`mapSong`, `mapAlbum`, …). Real DSM Album/Artist lists lack stable IDs, so the library is derived from `Song.list`: songs are grouped by album/artist/genre client-side, with base64url synthetic IDs (`al_…` / `ar_…` / `gr_…`) for routes. Mappers normalize DSM's shapes (duration seconds-or-ms, bitrate bps-or-kbps, uppercase codec, cover IDs only as `song:<id>`). Also owns NAS lyrics (`getlyrics` / `searchlyrics`) and playlist CRUD (`create` / `rename` / `delete` / `updatesongs`). Favorites map to Audio Station's 5-star rating (`SYNO.AudioStation.Song.setrating`; 5 = liked); `mapSong` exposes `rating`/`favorite` from `song_rating`, and `api.setFavorite` optimistically patches `songsCache` and rolls back on failure. Unliking writes 0, so a previous 1–4 star rating is overwritten (known trade-off). `Song/setrating` is the only new POST in the `dsm://` write allowlist.
- `src/lib.js` — `useAsync`, LRC parsing, cover color extraction (server-scoped cache), viewport hook, shuffling, formatting.
- `src/lyrics.js` — lyrics cache/load pipeline, bilingual merging, `lineAt`/`lyricFrame` for panel/full player/ball/floating window, and `lyricScrollTarget` for auto-scroll positioning.
- `src/components/TagEditor.jsx` — tag editor for one or many songs (title, artist, album, album artist, composer, genre, year, track, disc, embedded lyrics; up to 100 files per batch). In batch mode only checked fields are written and lyrics are omitted so TagLib preserves them; per-song originals are loaded first so untouched fields survive. Saving calls main-process `tags:apply`; the IPC talks to Audio Station's internal `tag_editor.cgi` (TagLib) and therefore writes the NAS file directly, requiring the account's `tag_edit` permission. `songPatchFromTag` in `src/api.js` keeps the player queue in sync without refetching `Song.list`.
- `src/lyrics/` + `electron/lyricsWindow.js` — independent transparent floating-lyrics window and its style settings.
- `src/wall/` — poster wall (`/wall`): `layout.js` is pure band tiling (seeded randomness, exact coverage); `PosterWall.jsx` owns the album pool, band append/prune, and rAF auto-scroll; `WallTile.jsx` renders the mosaic. The wall is a pure full-window cover collage with no central overlay; playback, likes, lyrics and queue use the existing player bar and full player. Sources: the sidebar opens the album wall (`/wall`); the player-bar wall button opens the all-songs song wall (`/wall?all=1`); a playlist detail opens that playlist's song wall (`/wall?playlist=<id>`). Clicking a song tile queues its source playlist (all songs or the playlist) with the selected song first: in sequential mode the rest follows in list order, wrapping to the beginning (repeat-off plays the whole list once; repeat-all loops), in shuffle mode the rest is randomized, and repeat-one loops the selected song; clicking an album tile jumps to the album in the current queue or starts the album. `playAlbum` only forces shuffle when explicitly asked (the 随机播放 menu item); plain play follows the current bottom-bar shuffle. On the wall the top toolbar and bottom player bar are floating overlays that auto-hide together after ~2.5 s of pointer inactivity and slide back on pointer move/click/wheel (hovering either keeps them visible; `useUI.wallChromeHidden` drives the `wall-chrome-hidden` class). `useUI.wallAuto` persists the auto-scroll toggle (null = follow the motion setting).
- `src/components/common.jsx` — shared `Cover`, loaders/empty/error states, `PageHeader`, `Seg`, context-menu/dialog/toast primitives.

Cross-component data changes are broadcast as DOM events rather than being centralized: `dsm:refresh`, `dsm:playlist-changed`, `dsm:favorite-changed`, `dsm:favorites-changed`, `dsm:recent-changed`, `dsm:auth-lost`.

### Covers

Two layers, both worth understanding before changing image loading:

- `src/covers.js` — renderer queue: one request per cover at a given size, IntersectionObserver-based near/visible priority, retries, in-memory blob URLs, smaller-size placeholders, prefetch. Main-process disk cache means most requests are local.
- `electron/coverCache.js` — `userData/covers/`, ~400 MB LRU, 30-day revalidation, 3 concurrent NAS cover fetches, negative caching for 400/404/410.

Cover loading treats `400/404/410` as missing for the rest of the session (no retry); `401/403` and DSM's `200 + JSON` session errors (mapped to 401 by the main process) trigger one relogin+retry, while other failures retry after 5/10/15 s. The main window's current-track covers (player bar, full player/background/color) and MediaSession artwork carry `x-dsm-prio`, which puts them ahead of list cards in both the renderer queue and the main-process `coverCache` hot queue.

Cover IDs are `song:<id>` (real Audio Station only supports `getsongcover`; album/artist covers use their first song's cover). `coverSize()` maps requested pixels to DSM's `small / medium / large / original`.

### Media and auxiliary windows

- Audio streaming is proxied at `dsm://srv/webapi/entry.cgi` with `SYNO.AudioStation.Stream` + `method=stream`. It has a header timeout plus an **idle** body timeout (`streamWithIdle` in `electron/util.js`) so a dead track releases the Chromium connection pool; downstream cancel (track change) propagates upstream. `streamWithIdle` re-arms its idle timer instead of aborting while the user has paused; the main process mirrors `state.playing` from `player:state`, so pausing does not tear down the stream by itself.
- The ball (`electron/ball.js`, `src/ball/`) is a separate transparent always-on-top window. It never calls the API itself: the main window's `usePlayer.subscribe(broadcast)` sends state via `player:state` (including current lyric line), and main forwards UI commands back as `player:command`. Geometry math (screen anchoring, clamping, multi-monitor layout, capsule sizing) lives in the pure CJS module `electron/ballGeometry.js` with unit tests — extend that rather than embedding calculations in the window code.
- Lyrics: `src/lyrics.js` requests NAS `getlyrics` immediately but only waits 600 ms for it, while kicking off LRCLIB (`window.dsm.lyricsExternal`, main-process proxy in `electron/lyricsSource.js`) after 250 ms in parallel. If embedded lyrics miss, NAS `searchlyrics` and LRCLIB race; the first non-empty result wins. All stages have short timeouts (NAS 4–5 s, LRCLIB 6 s) so a slow NAS cannot block the fallback. The floating lyrics window (`electron/lyricsWindow.js`, `src/lyrics/`) receives the same `player:state`; geometry/layout is testable in `electron/lyricsGeometry.js`.
- Tray (`electron/tray.js`) mirrors playback controls and preferences (`closeToTray`, `ballMode`, `lyricsOn`), and shows an update item when a new release is available.
- Online updates: `electron/updater.js` is the testable state machine (semver compare, GitHub release/asset parsing, direct → mirror fallback, SHA-256/size/platform file-header verification, persisted `pending-<kind>.json`, installer cleanup, bounded retry, install decisions). It is cross-platform: the target is `setup`/`portable` on Windows, `appimage`/`deb` on Linux (AppImage detected via `APPIMAGE`), and `zip` on macOS. Assets are chosen by `process.arch` using electron-builder's arch names (`x86_64` for AppImage, `amd64` for deb, `x64` for macOS); Linux/macOS arch tokens come from `artifactName` in `package.json`. `setupUpdater` skips only unsupported platforms; the renderer hides update entries via `appInfo.updateSupported`. `checking` is a separate flag so `available`/`downloaded` is not replaced during a check. `electron/updateHttp.js` is the injected adapter built on Electron `net` so downloads follow the system proxy; it has connect/idle/total timeouts, validates every redirect hop, and uses `net.request` (not `net.fetch`) for the `releases/latest` 302 fallback because Electron 44's `net.fetch` gives an empty `Response.url` in manual redirect mode. The main process checks `api.github.com/repos/HarLin97/dsm-music/releases/latest` on startup (~12 s) and every 6 h, with `releases/latest` redirect and mirror-prefixed API as fallbacks; `DSM_UPDATE_REPO`, `DSM_UPDATE_API_BASE`, `DSM_UPDATE_PAGE_BASE`, `DSM_UPDATE_MIRRORS`, `DSM_UPDATE_ALLOW_HTTP` and `DSM_UPDATE_AUTOCHECK` exist for tests/overrides. Renderer state lives in `src/update.js`; `src/components/Update.jsx` renders the banner/dialog and platform-specific install labels. Main broadcasts `update:state` and `update:open`. Install uses `app.relaunch`: Windows starts the NSIS installer with `/S --updated --force-run` or copies the portable exe beside the old one; Linux copies the new AppImage over `APPIMAGE` (atomic rename + chmod + relaunch) and hands deb packages to the system installer via `shell.openPath`; macOS extracts the zip with `ditto`, renames the old `.app` to a backup, copies the new bundle into place (rolling back on failure), clears `com.apple.quarantine` (otherwise the ad-hoc-signed build is reported as “damaged”), and relaunches its executable. Windows uses `app.relaunch` to avoid temp batch files and their Chinese-path encoding problems.
- MCP service (Windows-only): `mcp-cli/main.go` is a small Go stdio↔named-pipe byte proxy built with `go-winio` (a synchronous `syscall.CreateFile` handle cannot read and write concurrently). It derives the pipe from `USERNAME`, retries for ~3s, and is shipped as `resources/bin/dsm-music-mcp.exe` via `win.extraResources`; `npm run build:mcp-cli` builds it and both `dist` scripts call it. `electron/mcp/index.js` creates the named pipe (`sha256(username)` first 12 hex) and one `McpServer` per connection using the SDK's `StdioServerTransport(socket, socket)`; `electron/mcp/handlers.js` registers the read-only + playback tools, `library.js` fetches/pages `Song.list` with a 60s cache, `dsm.js` wraps `dsm.call` with session renewal, and `player.js` is the `player:invoke` request/response bridge to the renderer (preload `onPlayerInvoke`/`sendPlayerInvokeResult`; `src/store.js` handles the commands). `shared/library.mjs` holds the pure DTO/aggregation logic shared with `src/api.js`. The service is off by default (`prefs.mcpEnabled`), only starts on `win32`, and copies the CLI to `%LOCALAPPDATA%\dsm-music\bin` so portable builds keep a stable path. `src/components/McpSettings.jsx` is the settings panel; it generates a one-line Codex TOML / Claude JSON config. Tools never expose file paths or write tags/credentials.

### Testing structure

`test/*.test.js` are Vitest tests that import pure CJS modules (`electron/util.js`, `electron/synology.js`, `electron/dsmClient.js`, `electron/dsmProxyPolicy.js`, `electron/quickconnect.js`, `electron/lyricsSource.js`, `electron/updater.js`, `electron/updateHttp.js`, `electron/mcp/*`, `ballGeometry.js`, `lyricsGeometry.js`, `coverCache.js`, `dev/mock-dsm.js`) and pure renderer modules (`src/lib.js`, `src/api.js`, `src/history.js`, `src/lyrics.js`, `src/queueOrder.js`, `src/wall/layout.js`). Keep new logic in such testable modules instead of burying it in React components or Electron window setup. `api.test.js`, `dsmClient.test.js`, `lyricsSource.test.js` stub global `fetch`; `quickconnect.test.js` stubs `Serv.php` responses and covers ID parsing, relay origin construction, validation, and errors; `updater.test.js` injects a fake adapter (release JSON, redirect, download) and uses temp dirs; `updateHttp.test.js` injects a fake Electron `net` to test redirect validation and the 302 fallback; `mcp-tools.test.js` connects the SDK's `InMemoryTransport`, `mcp-library.test.js`/`mcp-dsm.test.js` inject fake DSM calls, `mcp-pipe.test.js` starts a real Windows named pipe, and `mcp-cli.test.js` spawns the built Go exe (skips when it is absent); `mock-dsm.test.js` boots the mock server on an ephemeral port. `wall-layout.test.js` covers the wall tiling invariants; `dsmProxyPolicy.test.js` covers the `dsm://` proxy read/write allowlist.

`e2e/smoke.test.mjs` launches the built app with `playwright-core`'s `_electron`, its own mock server, and `DSM_USER_DATA`, then exercises login, browsing, playback, search, the poster wall (collage, auto-scroll, album playback), tray/ball window visibility, restart restore, online update (against a local fake GitHub server), and, on Windows, the MCP service through both a raw named pipe and the standalone CLI. New user-visible flows should get coverage there, and new API endpoints should be added to `dev/mock-dsm.js` in the same shape as the real service.

## Conventions and gotchas

- Module systems are split by directory and enforced by ESLint: `src/` is ESM/JSX, `electron/` and `dev/` are CommonJS, tests/scripts are ESM. Do not `import` in `electron/` or use `require` in `src/`.
- Comments explain non-obvious *why* (protocol quirks, Windows/Electron behaviors). Maintain that style; user-facing strings are Chinese.
- `electron/main.js` sets an ASCII-only `userAgentFallback` before `app.whenReady()` — some NAS gateways error on non-ASCII request headers. Do not remove.
- `npm run dev` relies on Vite on exactly `localhost:5173`; production `loadFile`s from `dist/` with `base: './'`.
- Closing the main window hides to tray on Windows by default (pref `closeToTray`); `quitting` distinguishes real exit. Single-instance lock focuses the existing window.
- The app is Windows-first but ships Linux/macOS packages: title-bar overlay, DPAPI, NSIS/portable and the in-app updater are Windows-specific; guard platform-specific APIs. On macOS the native traffic lights overlay the top-left web content, so the sidebar reserves 40px top padding and the full-player / wall top bars reserve 84px left padding (`.platform-darwin` rules in `styles.css` / `wall.css`). The release workflow builds Windows x64, Linux x64/arm64 (AppImage/deb) and macOS x64/arm64 (dmg/zip, ad-hoc signed with `mac.identity: "-"`, not notarized; first launch needs the `xattr` workaround documented in README).
- Packaging Windows requires Go 1.22+ because `npm run dist` builds the MCP CLI; the release workflow installs Go for the Windows build job.
- Version releases are automated: bump `package.json` **and** add a matching `## x.y.z` section to `CHANGELOG.md`. The Release workflow extracts that section, so a missing heading fails the release; `-` in the version means prerelease.
