// 真实 DSM 联调：登录后打印 SYNO.API.Info 与各接口的样例响应。
// 用法：
// DSM_SERVER=192.168.1.10:5000 DSM_ACCOUNT=demo DSM_PASSWORD=secret DSM_OTP=123456 node scripts/dsm-probe.mjs
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { normalizeBase, apiUrl, loginParams } = require('../electron/synology.js')

const base = normalizeBase(process.env.DSM_SERVER || '')
const account = process.env.DSM_ACCOUNT || ''
const password = process.env.DSM_PASSWORD || ''
const otp = process.env.DSM_OTP || ''
if (!base || !account || !password) {
  console.error('需要 DSM_SERVER、DSM_ACCOUNT、DSM_PASSWORD；两步验证时再加 DSM_OTP')
  process.exit(1)
}

const call = async (api, method, version, params, sid, synotoken, path = 'entry.cgi') => {
  const url = apiUrl(base, api, method, params, version, path)
  const res = await fetch(url, { headers: { Cookie: `id=${sid}`, 'X-SYNO-TOKEN': synotoken || '' } })
  return res.text()
}

const p = loginParams({ account, password, otp, rememberDevice: !!otp })
const { api, method, version, ...loginBody } = p
const login = await fetch(apiUrl(base, api, method, {}, version, 'auth.cgi'), {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(loginBody).toString(),
}).then((r) => r.json())
if (!login.success) {
  console.error('登录失败：', JSON.stringify(login.error))
  process.exit(1)
}
const { sid, synotoken, did } = login.data
console.log('登录成功', { did: did || '(无)', synotoken: synotoken ? '有' : '无' })

const info = await fetch(apiUrl(base, 'SYNO.API.Info', 'query', { query: 'all' }, 1, 'query.cgi')).then((r) => r.json())
const apis = info.data || {}
const paths = {}
for (const [name, meta] of Object.entries(apis)) {
  if (name.startsWith('SYNO.AudioStation.') && meta && meta.path) paths[name] = meta.path
}
console.log('Audio Station API:', JSON.stringify(Object.fromEntries(Object.entries(apis).filter(([k]) => k.startsWith('SYNO.AudioStation.'))), null, 2))

const pathOf = (name) => paths[name] || 'entry.cgi'
console.log('\nSong.list:', await call('SYNO.AudioStation.Song', 'list', 3, { offset: 0, limit: 2, library: 'shared', additional: 'song_tag,song_audio,song_rating' }, sid, synotoken, pathOf('SYNO.AudioStation.Song')))
console.log('\nAlbum.list:', await call('SYNO.AudioStation.Album', 'list', 1, { offset: 0, limit: 2, library: 'shared' }, sid, synotoken, pathOf('SYNO.AudioStation.Album')))
console.log('\nArtist.list:', await call('SYNO.AudioStation.Artist', 'list', 1, { offset: 0, limit: 2 }, sid, synotoken, pathOf('SYNO.AudioStation.Artist')))
console.log('\nGenre.list:', await call('SYNO.AudioStation.Genre', 'list', 1, { offset: 0, limit: 5 }, sid, synotoken, pathOf('SYNO.AudioStation.Genre')))
console.log('\nPlaylist.list:', await call('SYNO.AudioStation.Playlist', 'list', 2, { offset: 0, limit: 5 }, sid, synotoken, pathOf('SYNO.AudioStation.Playlist')))
