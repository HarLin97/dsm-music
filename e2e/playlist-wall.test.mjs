import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { _electron } from 'playwright-core'

const require = createRequire(import.meta.url)
const root = join(import.meta.dirname, '..')
const screenshots = join(root, 'test-results', 'playlist-wall')
const { createMockServer } = require(join(root, 'dev/mock-dsm.js'))
const userDirs = []
let mock
let port

before(async () => {
  mkdirSync(screenshots, { recursive: true })
  mock = createMockServer({ requireOtp: false, playlistSongCount: 501, favoriteFailureIds: ['wall_500'] })
  port = await mock.start(0)
})

after(async () => {
  await mock?.close()
  for (const dir of userDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
  }
})

async function launch() {
  const userData = mkdtempSync(join(tmpdir(), 'dsm-playlist-wall-'))
  userDirs.push(userData)
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [root, ...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--force-device-scale-factor=1.25'],
    env: { ...process.env, NODE_ENV: 'production', DSM_USER_DATA: userData, DSM_UPDATE_AUTOCHECK: '0' },
  })
  const win = await app.firstWindow()
  win.setDefaultTimeout(20000)
  await app.evaluate(({ BrowserWindow }) => {
    for (const item of BrowserWindow.getAllWindows()) item.webContents.setBackgroundThrottling(false)
  })
  return { app, win }
}

async function login(win) {
  await win.getByPlaceholder(/192\.168/).fill(`127.0.0.1:${port}`)
  await win.getByText('已连接到群晖 Audio Station').waitFor()
  await win.getByPlaceholder('群晖账号').fill('demo')
  await win.getByPlaceholder('密码').fill('demo')
  await win.getByRole('button', { name: '登录', exact: true }).click()
  await win.getByRole('heading', { name: '主页', exact: true }).waitFor()
}

async function go(win, hash) {
  await win.evaluate((next) => { location.hash = next }, hash)
}

async function waitSource(win, name, count) {
  await win.locator('.poster-wall').waitFor()
  await win.locator('.wall-source-name').getByText(name, { exact: true }).waitFor()
  await win.locator('.wall-source-count').getByText(`${count} 首`, { exact: true }).waitFor()
}

async function addPlaylistSongs(win, songIds) {
  return win.evaluate(async (ids) => {
    const q = new URLSearchParams({
      api: 'SYNO.AudioStation.Playlist',
      version: '3',
      method: 'updatesongs',
      id: 'playlist_1',
      offset: '-1',
      limit: '0',
      songs: ids.join(','),
    })
    const res = await fetch(`dsm://srv/webapi/entry.cgi?${q}`, { method: 'POST' })
    return res.json()
  }, songIds)
}

test('播放列表可进入 501 首歌曲海报墙并播放完整列表', { timeout: 90000 }, async () => {
  const { app, win } = await launch()
  try {
    await login(win)
    await go(win, '#/playlist/playlist_1')
    await win.getByRole('heading', { name: '长列表海报墙', exact: true }).waitFor()
    await win.getByText('501 首歌曲').waitFor()

    const actions = win.locator('.detail-actions')
    const entry = actions.getByRole('button', { name: '海报墙', exact: true })
    await entry.waitFor()
    assert.equal(await entry.isDisabled(), false, '非空播放列表的海报墙入口应可点击')
    assert.match(await entry.getAttribute('title'), /长列表海报墙/)
    await win.screenshot({ path: join(screenshots, 'playlist-detail.png') })
    await entry.click()

    await waitSource(win, '长列表海报墙', 501)
    assert.match(await win.evaluate(() => decodeURIComponent(location.hash)), /^#\/wall\?playlist=playlist_1$/)
    assert.equal(await win.evaluate(() => localStorage.getItem('dsm:queue')), null, '进入海报墙不应自动开始播放')
    const tiles = win.locator('.wall-tile')
    await tiles.first().waitFor()

    const initialTiles = await tiles.evaluateAll((list) => list.slice(0, 20).map((tile) => ({
      id: tile.dataset.itemId,
      label: tile.getAttribute('aria-label'),
    })))
    assert.ok(initialTiles.length >= 12)
    assert.equal(new Set(initialTiles.map((item) => item.label)).size, initialTiles.length, '同专辑歌曲必须保留独立标题')
    assert.ok(initialTiles.every((item) => item.label.startsWith('海报墙歌曲 ')))

    await win.screenshot({ path: join(screenshots, 'playlist-wall.png') })

    await go(win, '#/wall?playlist=playlist_fallback')
    await waitSource(win, '无封面海报墙', 3)
    await win.locator('.wall-tile .cover-fallback').first().waitFor({ state: 'visible' })

    await go(win, '#/wall')
    await win.locator('.poster-wall').waitFor()
    await win.locator('.wall-source-info').waitFor({ state: 'detached' })
    await win.waitForFunction(() => {
      const tile = document.querySelector('.wall-tile')
      return tile && !tile.getAttribute('aria-label').startsWith('海报墙歌曲 ')
    })
    assert.equal(await win.locator('.wall-source-name').count(), 0, '全库墙不应显示播放列表标题')
    assert.doesNotMatch(await win.locator('.wall-tile').first().getAttribute('aria-label'), /^海报墙歌曲 /, '来源切换后不能残留播放列表池')
    await go(win, '#/wall?playlist=playlist_1')
    await waitSource(win, '长列表海报墙', 501)

    const reshuffle = win.getByRole('button', { name: '换一批', exact: true })
    for (let i = 0; i < 5; i++) {
      await reshuffle.evaluate((el) => el.click())
      await win.waitForTimeout(100)
      const labels = await win.locator('.wall-tile').evaluateAll((list) => list.map((tile) => tile.getAttribute('aria-label')))
      assert.ok(labels.length > 0 && labels.every((label) => label.startsWith('海报墙歌曲 ')), '换一批不能混入全库内容')
    }
    await waitSource(win, '长列表海报墙', 501)
    await win.getByRole('button', { name: '暂停自动滚动', exact: true }).evaluate((el) => el.click())

    const first = win.locator('.wall-tile').first()
    await first.click({ button: 'right' })
    const menu = win.getByRole('menu')
    await menu.waitFor()
    const mouseMenu = await menu.innerText()
    assert.match(mouseMenu, /喜欢/)
    assert.match(mouseMenu, /编辑歌曲信息/)
    assert.doesNotMatch(mouseMenu, /随机播放/)
    assert.doesNotMatch(mouseMenu, /^播放$/m)
    await win.keyboard.press('Escape')

    await first.focus()
    await win.keyboard.press('Shift+F10')
    await menu.waitFor()
    assert.match(await menu.innerText(), /喜欢/)
    await win.keyboard.press('Escape')

    const shuffle = win.getByRole('button', { name: '随机播放', exact: true })
    if (await shuffle.getAttribute('aria-pressed') !== 'true') await shuffle.evaluate((el) => el.click())
    await win.getByRole('button', { name: '重复：关闭', exact: true }).evaluate((el) => el.click())

    const chosen = win.locator('.wall-tile').nth(2)
    const chosenInfo = await chosen.evaluate((el) => ({ id: el.dataset.itemId, label: el.getAttribute('aria-label') }))
    await chosen.evaluate((el) => el.click())
    await win.locator('.pb-title').getByText(chosenInfo.label.split('，')[0], { exact: true }).waitFor()
    await win.waitForTimeout(150)
    const saved = await win.evaluate(() => JSON.parse(localStorage.getItem('dsm:queue')))
    assert.equal(saved.queue.length, 501, '点击歌曲后队列应包含整个播放列表')
    assert.equal(saved.original.length, 501)
    assert.equal(saved.queue[saved.index].id, chosenInfo.id, '应从点击歌曲开始播放')
    assert.equal(saved.queue[0].id, chosenInfo.id, '随机模式下点击歌曲仍应排在队首')
    assert.equal(saved.index, 0)
    assert.equal(await win.evaluate(() => JSON.parse(localStorage.getItem('dsm:shuffle'))), true)
    assert.equal(await win.evaluate(() => JSON.parse(localStorage.getItem('dsm:repeat'))), 'all')
    assert.ok(saved.original.every((song) => song.id.startsWith('wall_')), '播放队列不能混入全库歌曲')
    const outside = saved.original.map((song) => song.id).filter((id) => id !== 'wall_missing_0' && Number(id.slice(5)) > 500)
    assert.deepEqual(outside, [], '播放队列不能包含列表外歌曲')

    await win.waitForFunction((id) => {
      const current = [...document.querySelectorAll('.wall-tile.current')]
      return current.length === 1 && current[0].dataset.itemId === id
    }, chosenInfo.id)
    const currentLabel = await win.locator('.wall-tile.current').getAttribute('aria-label')
    assert.equal(currentLabel, chosenInfo.label, '当前播放标记必须按歌曲 id 命中唯一歌曲')

    await win.keyboard.press('Escape')
    await win.locator('.poster-wall').waitFor({ state: 'detached' })
    assert.match(await win.evaluate(() => location.hash), /^#\/playlist\/playlist_1$/)
    await win.getByRole('heading', { name: '长列表海报墙', exact: true }).waitFor()
  } finally {
    await app.close().catch(() => {})
  }
})

async function playlistRating(win, songId) {
  return win.evaluate(async (id) => {
    const q = new URLSearchParams({
      api: 'SYNO.AudioStation.Playlist',
      version: '3',
      method: 'getinfo',
      id: 'playlist_repeat',
      additional: 'songs_song_tag,songs_song_audio,songs_song_rating',
    })
    const res = await fetch(`dsm://srv/webapi/entry.cgi?${q}`)
    const json = await res.json()
    const song = json.data?.playlists?.[0]?.additional?.songs?.find((item) => item.id === id)
    return song?.additional?.song_rating?.rating
  }, songId)
}

async function waitPlaylistRating(win, songId, expected) {
  for (let i = 0; i < 40; i++) {
    if (await playlistRating(win, songId) === expected) return
    await win.waitForTimeout(100)
  }
  assert.equal(await playlistRating(win, songId), expected, `歌曲 ${songId} 的服务端 rating 未更新`)
}

test('歌曲墙同步喜欢状态并保留重复歌曲来源索引', { timeout: 90000 }, async () => {
  const { app, win } = await launch()
  try {
    await login(win)
    await go(win, '#/playlist/playlist_repeat')
    await win.getByRole('heading', { name: '重复歌曲海报墙', exact: true }).waitFor()
    await win.locator('.detail-actions').getByRole('button', { name: '海报墙', exact: true }).click()
    await waitSource(win, '重复歌曲海报墙', 4)
    await win.getByRole('button', { name: '暂停自动滚动', exact: true }).evaluate((el) => el.click())

    const firstA = win.locator('.wall-tile[data-item-id="wall_1"][data-source-index="0"]').first()
    await firstA.waitFor()
    const menu = win.getByRole('menu')
    await firstA.click({ button: 'right' })
    const beforeFavorite = await win.locator('.wall-scroll').evaluate((scroll) => ({
      top: scroll.scrollTop,
      order: [...scroll.querySelectorAll('.wall-tile')].slice(0, 20).map((tile) => `${tile.dataset.itemId}:${tile.dataset.sourceIndex}`),
    }))
    await menu.getByRole('menuitem', { name: '喜欢', exact: true }).click()
    await waitPlaylistRating(win, 'wall_1', 5)
    const afterFavorite = await win.locator('.wall-scroll').evaluate((scroll) => ({
      top: scroll.scrollTop,
      order: [...scroll.querySelectorAll('.wall-tile')].slice(0, 20).map((tile) => `${tile.dataset.itemId}:${tile.dataset.sourceIndex}`),
    }))
    assert.ok(Math.abs(afterFavorite.top - beforeFavorite.top) <= 0.02, '喜欢状态刷新不应重置滚动位置')
    assert.deepEqual(afterFavorite.order, beforeFavorite.order, '喜欢状态刷新不应重排墙面')
    await firstA.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '取消喜欢', exact: true }).waitFor({ timeout: 3000 })
    await menu.getByRole('menuitem', { name: '取消喜欢', exact: true }).click()
    await waitPlaylistRating(win, 'wall_1', 0)
    await firstA.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '喜欢', exact: true }).waitFor({ timeout: 3000 })
    await menu.getByRole('menuitem', { name: '喜欢', exact: true }).click()
    await waitPlaylistRating(win, 'wall_1', 5)
    await firstA.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '取消喜欢', exact: true }).waitFor({ timeout: 3000 })
    await win.keyboard.press('Escape')

    const shuffle = win.getByRole('button', { name: '随机播放', exact: true })
    if (await shuffle.getAttribute('aria-pressed') === 'true') await shuffle.evaluate((el) => el.click())
    const secondA = win.locator('.wall-tile[data-item-id="wall_1"][data-source-index="2"]').first()
    await secondA.evaluate((el) => el.click())
    await win.waitForTimeout(150)
    const saved = await win.evaluate(() => JSON.parse(localStorage.getItem('dsm:queue')))
    assert.deepEqual(saved.original.map((song) => song.id), ['wall_1', 'wall_2', 'wall_1', 'wall_500'])
    assert.equal(saved.index, 0, '顺序模式下点击歌曲应把它排在队首')
    assert.deepEqual(saved.originMap, [2, 3, 0, 1], '顺序队列应记录每首歌在原始列表中的出现位置')
    assert.equal(saved.queue[0].id, 'wall_1')
    assert.equal(saved.queue[1].id, 'wall_500', '第二个 A 之后应播放 C，而不是 B')
    assert.equal(saved.queue[3].id, 'wall_2', '播完列表尾部后应回到列表开头继续播放')
    for (const song of [...saved.original, ...saved.queue]) {
      if (song.id === 'wall_1') assert.equal(song.favorite, true)
      if (song.id === 'wall_1') assert.equal(song.rating, 5)
    }
    const currentIds = await win.locator('.wall-tile.current').evaluateAll((tiles) => tiles.map((tile) => tile.dataset.itemId))
    assert.ok(currentIds.length >= 2)
    assert.deepEqual([...new Set(currentIds)], ['wall_1'], '当前播放描边仍应按 song.id 命中所有 A occurrence')

    const failing = win.locator('.wall-tile[data-item-id="wall_500"][data-source-index="3"]').first()
    await failing.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '喜欢', exact: true }).click()
    await win.getByText(/操作失败/).waitFor({ timeout: 5000 })
    await waitPlaylistRating(win, 'wall_500', 0)
    await failing.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '喜欢', exact: true }).waitFor({ timeout: 3000 })
    assert.equal(await menu.getByRole('menuitem', { name: '取消喜欢', exact: true }).count(), 0, '失败回滚后不能残留乐观喜欢状态')
    await win.keyboard.press('Escape')

    await win.evaluate(() => window.dispatchEvent(new CustomEvent('dsm:favorites-changed', {
      detail: { changes: [{ id: 'wall_2', favorite: true, rating: 5 }] },
    })))
    // 等 React 提交 setBands 后再打开菜单，避免菜单拿到旧的 favorite 状态
    await win.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const secondB = win.locator('.wall-tile[data-item-id="wall_2"][data-source-index="1"]').first()
    await secondB.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '取消喜欢', exact: true }).waitFor({ timeout: 3000 })
  } finally {
    await app.close().catch(() => {})
  }
})

test('空列表、来源切换和播放列表变更会刷新歌曲墙', { timeout: 90000 }, async () => {
  const { app, win } = await launch()
  try {
    await login(win)
    await go(win, '#/playlist/playlist_empty')
    await win.getByRole('heading', { name: '空海报墙', exact: true }).waitFor()
    const emptyEntry = win.locator('.detail-actions').getByRole('button', { name: '海报墙', exact: true })
    await emptyEntry.waitFor()
    assert.equal(await emptyEntry.isDisabled(), true, '空播放列表入口应禁用')

    await go(win, '#/wall?playlist=playlist_empty')
    await waitSource(win, '空海报墙', 0)
    await win.getByText('这个播放列表是空的').waitFor()

    await go(win, '#/wall?playlist=playlist_1')
    await waitSource(win, '长列表海报墙', 501)
    await go(win, '#/wall?playlist=missing_playlist')
    await win.getByRole('alert').waitFor()
    assert.equal(await win.locator('.wall-tile').count(), 0, '加载失败时不能保留旧歌曲')

    await go(win, '#/wall?playlist=playlist_1')
    await waitSource(win, '长列表海报墙', 501)
    await addPlaylistSongs(win, ['wall_501'])
    await win.evaluate(() => window.dispatchEvent(new CustomEvent('dsm:playlist-changed', { detail: 'playlist_1' })))
    await waitSource(win, '长列表海报墙', 502)

    await addPlaylistSongs(win, ['wall_502'])
    await win.evaluate(() => window.dispatchEvent(new CustomEvent('dsm:playlist-changed', { detail: 'playlist_1' })))
    await waitSource(win, '长列表海报墙', 503)

    await win.keyboard.press('Escape')
    await win.getByRole('heading', { name: '长列表海报墙', exact: true }).waitFor()
    await win.locator('.detail-actions').getByRole('button', { name: '海报墙', exact: true }).click()
    await waitSource(win, '长列表海报墙', 503)
  } finally {
    await app.close().catch(() => {})
  }
})
