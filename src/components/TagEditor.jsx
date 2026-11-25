import { useCallback, useEffect, useRef, useState } from 'react'
import { invalidate, songPatchFromTag } from '../api'
import { usePlayer, useUI } from '../store'
import * as Icon from '../icons'

const FIELD_KEYS = ['title', 'artist', 'albumArtist', 'album', 'composer', 'genre', 'year', 'track', 'disc']
const FIELDS = [
  { key: 'title', label: '标题' },
  { key: 'artist', label: '艺术家' },
  { key: 'albumArtist', label: '专辑艺术家' },
  { key: 'album', label: '专辑' },
  { key: 'composer', label: '作曲' },
  { key: 'genre', label: '流派' },
  { key: 'year', label: '年份', type: 'number', min: 0, max: 9999, numeric: true },
  { key: 'track', label: '音轨', type: 'number', min: 0, max: 999, numeric: true },
  { key: 'disc', label: '碟片', type: 'number', min: 0, max: 99, numeric: true },
]

const emptyForm = () => ({
  title: '', artist: '', albumArtist: '', album: '', composer: '', genre: '',
  year: '', track: '', disc: '', lyrics: '',
})

// tag_editor.cgi 返回的是 TagLib 的下划线字段名，UI 统一用驼峰
const toForm = (tag = {}) => ({
  title: tag.title || '',
  artist: tag.artist || '',
  albumArtist: tag.album_artist ?? tag.albumArtist ?? '',
  album: tag.album || '',
  composer: tag.composer || '',
  genre: tag.genre || '',
  year: tag.year || '',
  track: tag.track ?? tag.trackNo ?? '',
  disc: tag.disc ?? tag.discNo ?? '',
  lyrics: tag.lyrics || '',
})

const commonForm = (forms) => {
  const form = emptyForm()
  const mixed = {}
  for (const key of FIELD_KEYS) {
    const values = forms.map((f) => String(f[key] ?? ''))
    if (values.every((v) => v === values[0])) form[key] = values[0]
    else { form[key] = ''; mixed[key] = true }
  }
  form.lyrics = forms[0]?.lyrics || ''
  return { form, mixed }
}

// 播放列表里可能有重复歌曲，按文件路径去重后再读写
const uniqueByPath = (songs) => [...new Map(songs.map((s) => [s.path, s])).values()]

/**
 * 编辑 NAS 音乐文件的标签（Audio Station 的 tag_editor.cgi，TagLib 写文件）。
 * 多选时支持批量修改，只写勾选的字段，其余字段保留每首歌的原值。
 * 保存后直接修改原文件，所以保存前再加一次确认。
 */
export default function TagEditor() {
  const selection = useUI((s) => s.tagEditor)
  const close = useUI((s) => s.closeTagEditor)
  const [form, setForm] = useState(emptyForm)
  const [originals, setOriginals] = useState([])
  const [mixed, setMixed] = useState({})
  const [checked, setChecked] = useState({})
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
    if (selection) {
      setShown(selection)
      setLeaving(false)
      setError('')
      return
    }
    if (!shown) return
    setLeaving(true)
    const t = setTimeout(() => { setShown(null); setLeaving(false) }, 160)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection])

  const load = useCallback(async (targets) => {
    const n = ++seq.current
    setLoading(true)
    setError('')
    const r = await window.dsm.tagsLoad(targets.map((s) => s.path)).catch((e) => ({ ok: false, error: e.message }))
    if (n !== seq.current) return
    setLoading(false)
    if (!r?.ok) {
      setError(r?.error || '读取标签失败')
      return
    }
    const forms = (r.tags || []).map((t) => ({ path: t.path, ...toForm(t) }))
    if (forms.length !== targets.length) {
      setError('读取标签失败')
      return
    }
    setOriginals(forms)
    const c = commonForm(forms)
    setForm(c.form)
    setMixed(c.mixed)
    setChecked({})
    if (targets.length === 1) setTimeout(() => boxRef.current?.querySelector('[data-autofocus]')?.focus(), 0)
  }, [])

  useEffect(() => {
    if (!selection) return
    lastFocus.current = document.activeElement
    setForm(emptyForm())
    setOriginals([])
    setMixed({})
    setChecked({})
    load(uniqueByPath(selection))
    return () => {
      if (lastFocus.current instanceof HTMLElement) lastFocus.current.focus?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection])

  if (!shown) return null
  const targets = uniqueByPath(shown)
  const batch = targets.length > 1
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }))
  const selectedKeys = FIELD_KEYS.filter((k) => checked[k])
  const canSave = !loading && !saving && !error && (!batch || selectedKeys.length > 0)

  const save = async () => {
    setSaving(true)
    try {
      let updates
      if (batch) {
        if (!selectedKeys.length) throw new Error('请选择要修改的字段')
        updates = targets.map((t) => {
          const orig = originals.find((o) => o.path === t.path) || emptyForm()
          const tags = {}
          for (const k of FIELD_KEYS) tags[k] = orig[k]
          for (const k of selectedKeys) tags[k] = form[k]
          return { path: t.path, tags }
        })
      } else {
        updates = [{ path: targets[0].path, tags: { ...form } }]
      }
      const r = await window.dsm.tagsApply(updates)
      if (!r?.ok) throw new Error(r?.error || '保存失败')
      invalidate()
      for (const tag of r.tags || []) {
        const target = targets.find((t) => t.path === tag.path)
        if (target) usePlayer.getState().updateSong(target.id, songPatchFromTag(target, tag))
      }
      window.dispatchEvent(new CustomEvent('dsm:refresh'))
      const failed = r.failed?.length || 0
      useUI.getState().showToast(failed
        ? `已保存 ${r.tags.length} 首，${failed} 首写入失败`
        : batch ? `已保存 ${r.tags.length} 首歌曲的信息` : '歌曲信息已保存到 NAS')
      close()
    } finally {
      setSaving(false)
    }
  }

  const confirmSave = () => {
    if (!canSave) return
    const filesText = batch
      ? `共 ${targets.length} 首歌曲：\n${targets.slice(0, 3).map((t) => t.title).join('、')}${targets.length > 3 ? ' 等' : ''}`
      : targets[0].path
    useUI.getState().openDialog({
      title: batch ? '保存到这些音乐文件？' : '保存到音乐文件？',
      message: `将直接修改 NAS 上的文件：\n${filesText}\n\n原始标签会被覆盖，此操作无法撤销。`,
      confirmText: '保存',
      onConfirm: save,
    })
  }

  const onKeyDown = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); if (!saving) close() }
    else if (e.key === 'Tab') {
      const els = [...e.currentTarget.querySelectorAll('input:not(:disabled), textarea, button:not(:disabled)')]
      if (!els.length) return
      const first = els[0], last = els[els.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
  }

  return (
    <div className={`dialog-mask tag-mask ${leaving ? 'leaving' : ''}`} onMouseDown={(e) => e.target === e.currentTarget && !saving && close()}>
      <div ref={boxRef} className="tag-editor" role="dialog" aria-modal="true" aria-label={batch ? '批量编辑歌曲信息' : '编辑歌曲信息'} tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="tag-head">
          <div>
            <div className="dialog-title">{batch ? '批量编辑歌曲信息' : '编辑歌曲信息'}</div>
            <div className="tag-path" title={batch ? undefined : targets[0].path}>
              {batch ? `已选择 ${targets.length} 首歌曲` : targets[0].path}
            </div>
          </div>
          <button className="icon-btn" aria-label="关闭" title="关闭" disabled={saving} onClick={close}>
            <Icon.Close size={16} />
          </button>
        </div>

        {loading && <div className="tag-state"><span className="tag-spinner" />{batch ? `正在读取 ${targets.length} 首歌曲的标签…` : '正在读取标签…'}</div>}

        {!loading && error && (
          <div className="tag-state error">
            <p>{error}</p>
            <button className="btn" onClick={() => load(targets)}>重新读取</button>
          </div>
        )}

        {!loading && !error && (
          <>
            <div className="tag-grid">
              {FIELDS.map((f) => (
                <div key={f.key} className={`tag-field ${f.key === 'title' ? 'wide' : ''}`}>
                  <div className="tag-label">
                    {batch ? (
                      <label className="tag-check">
                        <input
                          type="checkbox"
                          checked={!!checked[f.key]}
                          aria-label={`修改${f.label}`}
                          onChange={(e) => setChecked((c) => ({ ...c, [f.key]: e.target.checked }))}
                        />
                        <span>{f.label}</span>
                      </label>
                    ) : (
                      <span>{f.label}</span>
                    )}
                  </div>
                  <input
                    className="input"
                    type={f.type || 'text'}
                    min={f.min}
                    max={f.max}
                    inputMode={f.numeric ? 'numeric' : undefined}
                    data-field={f.key}
                    data-autofocus={f.key === 'title' && !batch ? '' : undefined}
                    aria-label={f.label}
                    disabled={saving || (batch && !checked[f.key])}
                    placeholder={mixed[f.key] && !form[f.key] ? '多个值' : undefined}
                    value={form[f.key]}
                    maxLength={f.numeric ? undefined : 256}
                    onChange={(e) => set(f.key, e.target.value)}
                  />
                </div>
              ))}
            </div>
            {batch ? (
              <div className="tag-warn">
                <Icon.Edit size={14} />
                只写入勾选的字段，其余字段保留每首歌原来的值；批量编辑不会修改内嵌歌词。
              </div>
            ) : (
              <>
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
          </>
        )}

        <div className="dialog-actions">
          <button className="btn" disabled={saving} onClick={close}>取消</button>
          <button className="btn btn-accent" disabled={!canSave} onClick={confirmSave}>
            {saving ? '正在保存…' : batch ? `保存 ${targets.length} 首` : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}
