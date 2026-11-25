import { useCallback, useEffect, useRef, useState } from 'react'
import { invalidate, songPatchFromTag } from '../api'
import { usePlayer, useUI } from '../store'
import * as Icon from '../icons'

const FIELDS = [
  { key: 'title', label: '标题', autoFocus: true },
  { key: 'artist', label: '艺术家' },
  { key: 'albumArtist', label: '专辑艺术家' },
  { key: 'album', label: '专辑' },
  { key: 'composer', label: '作曲' },
  { key: 'genre', label: '流派' },
  { key: 'year', label: '年份', type: 'number', min: 0, max: 9999, numeric: true },
  { key: 'track', label: '音轨', type: 'number', min: 0, max: 999, numeric: true },
  { key: 'disc', label: '碟片', type: 'number', min: 0, max: 99, numeric: true },
]

const emptyForm = (tag = {}) => ({
  title: tag.title || '',
  artist: tag.artist || '',
  albumArtist: tag.album_artist || '',
  album: tag.album || '',
  composer: tag.composer || '',
  genre: tag.genre || '',
  year: tag.year || '',
  track: tag.track || '',
  disc: tag.disc || '',
  lyrics: tag.lyrics || '',
})

/**
 * 编辑 NAS 音乐文件的标签（Audio Station 的 tag_editor.cgi，TagLib 写文件）。
 * 保存后直接修改原文件，所以保存前再加一次确认。
 */
export default function TagEditor() {
  const song = useUI((s) => s.tagEditor)
  const close = useUI((s) => s.closeTagEditor)
  const [form, setForm] = useState(() => emptyForm())
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [leaving, setLeaving] = useState(false)
  const [shown, setShown] = useState(null)
  const boxRef = useRef(null)
  const lastFocus = useRef(null)
  const seq = useRef(0)

  // 关闭时先播放退出动画再卸载，避免内容突然消失
  useEffect(() => {
    if (song) {
      setShown(song)
      setLeaving(false)
      setError('')
      return
    }
    if (!shown) return
    setLeaving(true)
    const t = setTimeout(() => { setShown(null); setLeaving(false) }, 160)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song])

  const load = useCallback(async (target) => {
    const n = ++seq.current
    setLoading(true)
    setError('')
    const r = await window.dsm.tagsLoad(target.path).catch((e) => ({ ok: false, error: e.message }))
    if (n !== seq.current) return
    setLoading(false)
    if (!r?.ok) {
      setError(r?.error || '读取标签失败')
      return
    }
    setForm(emptyForm({ ...r.tag, lyrics: r.tag?.lyrics || '' }))
    setTimeout(() => boxRef.current?.querySelector('[data-autofocus]')?.focus(), 0)
  }, [])

  useEffect(() => {
    if (!song) return
    lastFocus.current = document.activeElement
    setForm(emptyForm())
    load(song)
    return () => {
      if (lastFocus.current instanceof HTMLElement) lastFocus.current.focus?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song])

  if (!shown) return null
  const target = shown
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }))

  const save = async () => {
    setSaving(true)
    try {
      const r = await window.dsm.tagsApply(target.path, form)
      if (!r?.ok) throw new Error(r?.error || '保存失败')
      invalidate()
      if (r.tag) usePlayer.getState().updateSong(target.id, songPatchFromTag(target, r.tag))
      window.dispatchEvent(new CustomEvent('dsm:refresh'))
      useUI.getState().showToast('歌曲信息已保存到 NAS')
      close()
    } finally {
      setSaving(false)
    }
  }

  const confirmSave = () => {
    if (loading || saving || error) return
    useUI.getState().openDialog({
      title: '保存到音乐文件？',
      message: `将直接修改 NAS 上的文件：\n${target.path}\n\n原始标签会被覆盖，此操作无法撤销。`,
      confirmText: '保存',
      onConfirm: save,
    })
  }

  const onKeyDown = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); if (!saving) close() }
    else if (e.key === 'Tab') {
      const els = [...e.currentTarget.querySelectorAll('input, textarea, button:not(:disabled)')]
      if (!els.length) return
      const first = els[0], last = els[els.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
  }

  return (
    <div className={`dialog-mask tag-mask ${leaving ? 'leaving' : ''}`} onMouseDown={(e) => e.target === e.currentTarget && !saving && close()}>
      <div ref={boxRef} className="tag-editor" role="dialog" aria-modal="true" aria-label="编辑歌曲信息" tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="tag-head">
          <div>
            <div className="dialog-title">编辑歌曲信息</div>
            <div className="tag-path" title={target.path}>{target.path}</div>
          </div>
          <button className="icon-btn" aria-label="关闭" title="关闭" disabled={saving} onClick={close}>
            <Icon.Close size={16} />
          </button>
        </div>

        {loading && <div className="tag-state"><span className="tag-spinner" />正在读取标签…</div>}

        {!loading && error && (
          <div className="tag-state error">
            <p>{error}</p>
            <button className="btn" onClick={() => load(target)}>重新读取</button>
          </div>
        )}

        {!loading && !error && (
          <>
            <div className="tag-grid">
              {FIELDS.map((f) => (
                <label key={f.key} className={`tag-field ${f.key === 'title' ? 'wide' : ''}`}>
                  <span>{f.label}</span>
                  <input
                    className="input"
                    type={f.type || 'text'}
                    min={f.min}
                    max={f.max}
                    inputMode={f.numeric ? 'numeric' : undefined}
                    data-autofocus={f.autoFocus ? '' : undefined}
                    value={form[f.key]}
                    maxLength={f.numeric ? undefined : 256}
                    onChange={(e) => set(f.key, e.target.value)}
                  />
                </label>
              ))}
            </div>
            <label className="tag-field lyrics">
              <span>歌词</span>
              <textarea
                className="input tag-lyrics"
                value={form.lyrics}
                spellCheck={false}
                placeholder="支持 LRC 或纯文本歌词，留空会清除内嵌歌词"
                onChange={(e) => set('lyrics', e.target.value)}
              />
            </label>
            <div className="tag-warn">
              <Icon.Edit size={14} />
              保存会直接修改 NAS 上的音乐文件，建议先备份重要歌曲。
            </div>
          </>
        )}

        <div className="dialog-actions">
          <button className="btn" disabled={saving} onClick={close}>取消</button>
          <button className="btn btn-accent" disabled={loading || saving || !!error} onClick={confirmSave}>
            {saving ? '正在保存…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}
