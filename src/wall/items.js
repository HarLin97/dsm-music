export function albumWallItems(albums) {
  return albums.map((album) => ({
    kind: 'album',
    key: `album:${album.id}`,
    id: album.id,
    name: album.name,
    artist: album.artist,
    coverId: album.coverId,
    album,
  }))
}

export function songWallItems(songs) {
  return songs.map((song, sourceIndex) => ({
    kind: 'song',
    key: `song:${sourceIndex}:${song.id}`,
    id: song.id,
    sourceIndex,
    name: song.title,
    artist: song.artist,
    coverId: song.coverId,
    song,
  }))
}

export function applyFavoriteChanges(items, detail) {
  const changes = detail?.changes?.length ? detail.changes : [detail]
  const byId = new Map(changes.filter((change) => change?.id).map((change) => [change.id, change]))
  let changed = false
  const next = items.map((item) => {
    if (item.kind !== 'song') return item
    const change = byId.get(item.id)
    if (!change) return item
    const favorite = !!change.favorite
    const rating = change.rating ?? item.song.rating ?? 0
    if (item.song.favorite === favorite && item.song.rating === rating) return item
    changed = true
    return { ...item, song: { ...item.song, favorite, rating } }
  })
  return changed ? next : items
}
