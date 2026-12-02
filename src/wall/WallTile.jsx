import { memo } from 'react'
import { Cover } from '../components/common'
import * as Icon from '../icons'

const coverPx = (w, h) => (w >= 2 && h >= 2 ? 1024 : w > 1 || h > 1 ? 600 : 400)

function WallTile({ item, sourceIndex, tile, current, onPlay, onMenu }) {
  const { c, r, w, h } = tile
  return (
    <button
      className={`wall-tile ${current ? 'current' : ''}`}
      data-item-id={item.id}
      data-source-index={sourceIndex}
      style={{ gridColumn: `${c + 1} / span ${w}`, gridRow: `${r + 1} / span ${h}` }}
      aria-label={`${item.name}，${item.artist}`}
      aria-current={current ? 'true' : undefined}
      title={`${item.name} — ${item.artist}`}
      onClick={() => onPlay(item)}
      onContextMenu={(e) => onMenu(e, item)}
      onKeyDown={(e) => {
        if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return
        e.preventDefault()
        const rc = e.currentTarget.getBoundingClientRect()
        onMenu({ preventDefault() {}, stopPropagation() {}, clientX: rc.left + rc.width / 2, clientY: rc.top + rc.height / 2 }, item)
      }}
    >
      <Cover coverId={item.coverId} px={coverPx(w, h)} alt="" skeleton={false} />
      <span className="wall-tile-hover" aria-hidden="true">
        <span className="wall-tile-text">
          <span className="wall-tile-name">{item.name}</span>
          <span className="wall-tile-artist">{item.artist}</span>
        </span>
        <span className="wall-tile-play"><Icon.Play size={15} /></span>
      </span>
      {current && <span className="wall-tile-eq" aria-hidden="true"><Icon.Bars playing /></span>}
    </button>
  )
}

export default memo(WallTile)
