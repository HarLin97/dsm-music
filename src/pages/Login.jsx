import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../store'
import { Spinner } from '../components/common'
import * as Icon from '../icons'

export default function Login() {
  const login = useAuth((s) => s.login)
  const [server, setServer] = useState('')
  const [form, setForm] = useState({ account: '', password: '', otp: '' })
  const [remember, setRemember] = useState(true)
  const [needOtp, setNeedOtp] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState(null) // { ok } | { error }
  const probeSeq = useRef(0)
  const cardRef = useRef(null)

  useEffect(() => {
    window.dsm.getPrefs().then((p) => {
      if (p.lastServer) setServer(p.lastServer)
      if (p.lastAccount) setForm((f) => ({ ...f, account: p.lastAccount }))
      if (typeof p.rememberDevice === 'boolean') setRemember(p.rememberDevice)
    })
  }, [])

  // 地址稳定 500ms 后探测；只采用最后一次探测结果
  useEffect(() => {
    setInfo(null)
    if (!server.trim()) return
    const id = ++probeSeq.current
    const t = setTimeout(async () => {
      const r = await window.dsm.serverInfo(server)
      if (id === probeSeq.current) setInfo(r.ok ? r : { error: r.error })
    }, 500)
    return () => clearTimeout(t)
  }, [server])

  const submit = async (e) => {
    e?.preventDefault()
    if (busy) return
    if (!server.trim() || !form.account.trim() || !form.password) return
    setBusy(true)
    setError('')
    const r = await login({ server, account: form.account, password: form.password, otp: form.otp, rememberDevice: remember })
    if (r.ok) {
      window.dsm.setPrefs({ lastServer: server, lastAccount: form.account, rememberDevice: remember })
    } else {
      if (r.needOtp) setNeedOtp(true)
      setError(r.error || '登录失败')
      cardRef.current?.animate(
        [{ transform: 'translateX(0)' }, { transform: 'translateX(-9px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(-5px)' }, { transform: 'translateX(3px)' }, { transform: 'translateX(0)' }],
        { duration: 480, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
    }
    setBusy(false)
  }
  const set = (k) => (e) => { const v = e.target.value; setForm((f) => ({ ...f, [k]: v })) }
  const canSubmit = server.trim() && form.account.trim() && form.password && !busy

  return (
    <div className="login">
      <div className="login-drag" />
      <div className="login-blobs"><i /><i /><i /></div>
      <form ref={cardRef} className="login-card" onSubmit={submit}>
        <div className="login-logo"><Icon.Note size={34} /></div>
        <h1>群晖音乐</h1>
        <p className="login-sub">登录群晖 Audio Station 以收听你的资料库</p>

        <label className="field">
          <span>服务器地址 / QuickConnect</span>
          <input className="input" placeholder="192.168.1.10:5000、nas.example.com 或 QuickConnect ID" value={server} onChange={(e) => setServer(e.target.value)} autoFocus />
        </label>
        <div className={`server-status ${info?.error ? 'bad' : info ? 'good' : ''}`}>
          {info && !info.error && <><Icon.Check size={13} /> {info.quickConnect ? '已通过 QuickConnect 连接到 Audio Station' : '已连接到群晖 Audio Station'}</>}
          {info?.error && info.error}
        </div>

        <label className="field">
          <span>账号</span>
          <input className="input" placeholder="群晖账号" value={form.account} onChange={set('account')} autoComplete="username" />
        </label>
        <label className="field">
          <span>密码</span>
          <input className="input" type="password" placeholder="密码" value={form.password} onChange={set('password')} autoComplete="current-password" />
        </label>
        {needOtp && (
          <label className="field">
            <span>两步验证码</span>
            <input className="input" inputMode="numeric" maxLength={6} placeholder="6 位验证码" value={form.otp} onChange={set('otp')} autoComplete="one-time-code" />
          </label>
        )}

        <label className="check-line">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>记住此设备（下次免验证码）</span>
        </label>

        {error && <div className="login-error">{error}</div>}

        <button className="btn btn-accent login-btn" disabled={!canSubmit}>
          {busy ? <Spinner size={18} /> : '登录'}
        </button>

        <p className="login-hint">
          支持 NAS 地址、域名或 QuickConnect ID；QuickConnect 需要应用能访问 Synology 的 QuickConnect 服务。群晖不提供歌词接口；本应用是第三方客户端，与群晖科技无隶属关系。建议使用 HTTPS。
        </p>
      </form>
    </div>
  )
}
