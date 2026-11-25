// LRCLIB 歌词兜底：只在 NAS 没有歌词时使用。
// 网络请求由主进程执行，渲染进程不直连外网；歌曲标题/艺人/专辑/时长会发给 LRCLIB。
const LRCLIB = 'https://lrclib.net'
const UA = 'DSMusic/0.1 (https://github.com/HarLin97/dsh-music-apple)'

function lrclibSearchUrl({ title, artist } = {}) {
  const u = new URL(LRCLIB + '/api/search')
  u.searchParams.set('track_name', String(title || ''))
  u.searchParams.set('artist_name', String(artist || ''))
  return u.toString()
}

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim()

function scoreResult(x, { title, artist, duration } = {}) {
  let score = 0
  if (x.instrumental) score -= 100
  if (x.syncedLyrics) score += 20
  else if (x.plainLyrics) score += 5
  const t = norm(title), a = norm(artist)
  if (t && norm(x.trackName).includes(t)) score += 8
  if (a && norm(x.artistName).includes(a)) score += 8
  const d = Number(duration) || 0
  if (d && x.duration && Math.abs(x.duration - d) <= 3) score += 10
  return score
}

function pickLrclibResult(list, song) {
  if (!Array.isArray(list) || !list.length) return null
  return [...list].sort((a, b) => scoreResult(b, song) - scoreResult(a, song))[0]
}

async function fetchLrclib(fetchImpl, song = {}) {
  const headers = { 'User-Agent': UA, Accept: 'application/json' }
  const signal = AbortSignal.timeout(10000)
  const res = await fetchImpl(lrclibSearchUrl(song), { headers, signal })
  if (!res.ok) return { lrc: '' }
  const list = await res.json()
  const best = pickLrclibResult(list, song)
  if (!best) return { lrc: '' }
  let lrc = best.syncedLyrics || ''
  if (!lrc && best.id) {
    try {
      const fullRes = await fetchImpl(`${LRCLIB}/api/get/${encodeURIComponent(best.id)}`, { headers, signal: AbortSignal.timeout(10000) })
      if (fullRes.ok) {
        const full = await fullRes.json()
        lrc = full.syncedLyrics || full.plainLyrics || ''
      }
    } catch {}
  }
  if (!lrc) lrc = best.plainLyrics || ''
  return { lrc, source: 'lrclib' }
}

module.exports = { lrclibSearchUrl, pickLrclibResult, fetchLrclib }
