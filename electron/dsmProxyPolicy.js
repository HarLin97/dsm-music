// dsm:// 代理的读写白名单：只有 Audio Station 的少数写接口允许 POST。
// 纯函数便于单元测试，main.js 只负责把结果映射成 HTTP 响应。
const PLAYLIST_WRITES = new Set(['create', 'rename', 'delete', 'updatesongs'])
const SONG_WRITES = new Set(['setrating'])

function isAudioStationWrite(api, method) {
  if (api === 'SYNO.AudioStation.Playlist') return PLAYLIST_WRITES.has(method)
  if (api === 'SYNO.AudioStation.Song') return SONG_WRITES.has(method)
  return false
}

function isProxyMethodAllowed(api, method, httpMethod) {
  return isAudioStationWrite(api, method)
    ? httpMethod === 'POST'
    : httpMethod === 'GET' || httpMethod === 'HEAD'
}

module.exports = { isAudioStationWrite, isProxyMethodAllowed }
