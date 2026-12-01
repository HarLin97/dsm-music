import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { isAudioStationWrite, isProxyMethodAllowed } = require('../electron/dsmProxyPolicy.js')

describe('dsm:// 代理读写白名单', () => {
  it('歌单写方法识别为写操作且只允许 POST', () => {
    for (const method of ['create', 'rename', 'delete', 'updatesongs']) {
      expect(isAudioStationWrite('SYNO.AudioStation.Playlist', method)).toBe(true)
      expect(isProxyMethodAllowed('SYNO.AudioStation.Playlist', method, 'POST')).toBe(true)
      expect(isProxyMethodAllowed('SYNO.AudioStation.Playlist', method, 'GET')).toBe(false)
      expect(isProxyMethodAllowed('SYNO.AudioStation.Playlist', method, 'HEAD')).toBe(false)
    }
  })

  it('Song setrating 只允许 POST', () => {
    expect(isAudioStationWrite('SYNO.AudioStation.Song', 'setrating')).toBe(true)
    expect(isProxyMethodAllowed('SYNO.AudioStation.Song', 'setrating', 'POST')).toBe(true)
    expect(isProxyMethodAllowed('SYNO.AudioStation.Song', 'setrating', 'GET')).toBe(false)
    expect(isProxyMethodAllowed('SYNO.AudioStation.Song', 'setrating', 'HEAD')).toBe(false)
  })

  it('Song 读方法允许 GET / HEAD，拒绝 POST', () => {
    for (const method of ['list', 'getinfo']) {
      expect(isAudioStationWrite('SYNO.AudioStation.Song', method)).toBe(false)
      expect(isProxyMethodAllowed('SYNO.AudioStation.Song', method, 'GET')).toBe(true)
      expect(isProxyMethodAllowed('SYNO.AudioStation.Song', method, 'HEAD')).toBe(true)
      expect(isProxyMethodAllowed('SYNO.AudioStation.Song', method, 'POST')).toBe(false)
    }
  })

  it('未知 API 与未知写方法都被拒绝', () => {
    expect(isAudioStationWrite('SYNO.FileStation.Upload', 'upload')).toBe(false)
    expect(isProxyMethodAllowed('SYNO.FileStation.Upload', 'upload', 'POST')).toBe(false)
    expect(isAudioStationWrite('SYNO.AudioStation.Playlist', 'list')).toBe(false)
    expect(isAudioStationWrite('SYNO.AudioStation.Cover', 'upload')).toBe(false)
    expect(isAudioStationWrite('SYNO.AudioStation.Song', 'delete')).toBe(false)
  })

  it('读接口收到 POST 一律拒绝', () => {
    expect(isProxyMethodAllowed('SYNO.AudioStation.Album', 'list', 'POST')).toBe(false)
    expect(isProxyMethodAllowed('SYNO.AudioStation.Cover', 'getalbumcover', 'POST')).toBe(false)
    expect(isProxyMethodAllowed('SYNO.AudioStation.Lyrics', 'getlyrics', 'POST')).toBe(false)
  })
})
