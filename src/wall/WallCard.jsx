import { useEffect, useMemo, useState } from 'react'
import { useCurrent, usePlayer, useUI } from '../store'
import { useCoverColor } from '../lib'
import { Cover, HeartIcon, Spinner } from '../components/common'
import { hasTranslation, lineAt, lineProgress, loadLyrics, peekLyrics } from '../lyrics'
import { openFullPlayer } from '../motion'
import * as Icon from '../icons'

function useLyrics(song) {
  const id = song?.id
  const [state, setState] = useState({ id: '', lines: [], loading: false })
  useEffect(() => {
    if (!id) return setState({ id: '', lines: [], loading: false })
    const cached = peekLyrics(id)
    if (cached) return setState({ id, lines: cached, loading: false })
    let dead = false
    setState({ id, lines: [], loading: true })
    loadLyrics(song).then((lines) => {
      if (!dead) setState({ id, lines, loading: false })
    })
    return () => { dead = true }
    // 只在歌曲 id 变化时重新加载；收藏等字段变化不重新请求歌词
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])
  return state.id === id ? { lines: state.lines, loading: state.loading } : { lines: [], loading: !!id }
}

export default function WallCard({ onHoverChange, onRandom }) {
  const song = useCurrent()
  const playing = usePlayer((s) => s.playing)
  const loading = usePlayer((s) => s.loading)
  const time = usePlayer((s) => s.currentTime)
  const toggle = usePlayer((s) => s.toggle)
  const toggleFavorite = usePlayer((s) => s.toggleFavorite)
  const translation = useUI((s) => s.translation)
  const { lines, loading: lyricsLoading } = useLyrics(song)
  const [r, g, b] = useCoverColor(song?.coverId)

  const active = useMemo(() => lineAt(lines, time + 0.25), [lines, time])
  const synced = lines.length > 0 && lines[0].time >= 0
  const progress = synced && active >= 0 ? lineProgress(lines, active, time, song?.duration || 0) : 0
  const hasTrans = useMemo(() => hasTranslation(lines), [lines])
  const showTrans = translation && hasTrans
  const prev = synced && active > 0 ? lines[active - 1] : null
  const cur = synced && active >= 0 ? lines[active] : null
  const next = synced && active >= 0 ? lines[active + 1] : null
  const plain = !synced && lines.length ? lines.slice(0, 3) : []
  const meta = song?.composer
    ? `作曲：${song.composer}`
    : [song?.album, song?.year].filter(Boolean).join(' · ') || '正在播放'

  return (
    <div
      className={`wall-card ${song ? '' : 'empty'}`}
      style={{ '--wc-r': r, '--wc-g': g, '--wc-b': b }}
      role="region"
      aria-label="正在播放"
      onPointerEnter={() => onHoverChange?.(true)}
      onPointerLeave={() => onHoverChange?.(false)}
    >
      {song && (
        <div className="wall-card-bg" aria-hidden="true">
          <Cover coverId={song.coverId} px={400} />
        </div>
      )}
      <div className="wall-card-inner">
        {song ? (
          <>
            <div className="wall-card-top">
              <span className="wall-card-meta">{meta}</span>
              <button className="wall-detail" onClick={() => openFullPlayer()} aria-label="查看详情" title="打开全屏播放页">
                <span>详情</span><Icon.Expand size={13} />
              </button>
            </div>
            <div className="wall-lyrics">
              {lyricsLoading && !lines.length ? (
                <div className="wall-lyric-empty"><Spinner size={22} /></div>
              ) : !lines.length ? (
                <div className="wall-lyric-empty"><Icon.Lyrics size={30} /><span>暂无歌词</span></div>
              ) : synced ? (
                <>
                  <div className="wall-lyric prev" aria-hidden="true">{prev?.text || '\u00A0'}</div>
                  <div className="wall-lyric cur">
                    <span className="lt-main" style={active >= 0 ? { '--lp': progress } : undefined}>{cur?.text || '♪'}</span>
                    {showTrans && <div className="wall-lyric-trans">{cur?.translation || '\u00A0'}</div>}
                  </div>
                  <div className="wall-lyric next" aria-hidden="true">{next?.text || '\u00A0'}</div>
                </>
              ) : (
                <div className="wall-lyrics-plain">
                  {plain.map((l, i) => (
                    <div key={i} className={`wall-lyric plain ${i === 0 ? 'lead' : ''}`}>{l.text}</div>
                  ))}
                </div>
              )}
            </div>
            <div className="wall-card-bottom">
              <div className="wall-card-meta-text">
                <div className="wall-card-title" title={song.title}>{song.title}</div>
                <div className="wall-card-artist" title={song.artist}>{song.artist}</div>
              </div>
              <div className="wall-card-actions">
                <button
                  className={`wall-icon ${song.favorite ? 'on' : ''}`}
                  onClick={() => toggleFavorite(song)}
                  aria-label={song.favorite ? '取消喜欢' : '喜欢'}
                  aria-pressed={!!song.favorite}
                  title={song.favorite ? '取消喜欢' : '喜欢'}
                >
                  <HeartIcon on={song.favorite} size={20} />
                </button>
                <button className="wall-play" onClick={toggle} aria-label={playing ? '暂停' : '播放'} title={playing ? '暂停 (空格)' : '播放 (空格)'}>
                  {loading && playing ? <Spinner size={20} /> : (
                    <span key={playing ? 'pause' : 'play'} className="icon-swap">
                      {playing ? <Icon.Pause size={22} /> : <Icon.Play size={22} />}
                    </span>
                  )}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="wall-card-empty">
            <Icon.Note size={38} />
            <div className="wall-card-empty-title">点击任意封面开始播放</div>
            {onRandom && <button className="wall-btn" onClick={onRandom}>随机播放一张专辑</button>}
          </div>
        )}
      </div>
    </div>
  )
}
