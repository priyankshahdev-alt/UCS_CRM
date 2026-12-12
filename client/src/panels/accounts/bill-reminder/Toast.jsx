import { useState, useCallback } from 'react'

let toastId = 0
let addToastFn = null

export function toast(message, type = 'info', duration = 3000) {
  if (addToastFn) addToastFn({ id: ++toastId, message, type, duration })
}

export default function ToastContainer() {
  const [toasts, setToasts] = useState([])

  addToastFn = useCallback((t) => {
    setToasts(prev => [...prev, t])
    setTimeout(() => {
      setToasts(prev => prev.filter(x => x.id !== t.id))
    }, t.duration)
  }, [])

  return (
    <div className="rem-toasts">
      {toasts.map(t => (
        <div key={t.id} style={{
          padding: '10px 16px', borderRadius: 10, fontSize: 12.5, fontWeight: 500,
          background: t.type === 'success' ? '#15803d' : t.type === 'error' ? '#b91c1c' : '#101828',
          color: '#fff', boxShadow: '0 10px 30px -12px rgba(16,24,40,.5)',
          whiteSpace: 'normal', pointerEvents: 'auto', maxWidth: '100%',
          display: 'flex', alignItems: 'center', gap: 8,
        }}>
          {t.type === 'success' && <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><polyline points="20 6 9 17 4 12"/></svg>}
          {t.type === 'error' && <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>}
          <span>{t.message}</span>
        </div>
      ))}
    </div>
  )
}
