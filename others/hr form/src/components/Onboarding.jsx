import { useState, useEffect, useRef, useCallback, Fragment } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'

const STEPS = ['Personal Details', 'Address', 'Education', 'Experience', 'Family', 'Profile Photo', 'Digital Signature', 'Terms & Conditions', 'Review & Submit']

// capturedSignature holds either an unsaved canvas snapshot (data:) or the
// stored S3 URL returned by the server. Which one it is decides whether the
// final submit uploads or simply commits.
const isDataUrl = (v) => typeof v === 'string' && v.startsWith('data:')
const sourceLabel = (s) => (s === 'hr_form' ? 'HR Form' : s === 'submitted_form' ? 'Online Form' : s === 'admin' ? 'HR (on behalf)' : null)
const STEP_SUBS = ['Tell us about yourself', 'Your permanent address', 'Your highest qualification', 'Previous work experience', 'Family members', 'Take a clear photo', 'Sign digitally', 'Read and accept', 'Verify and submit']

const INITIAL = {
  personal: { name: '', email: '', phone: '', alternate_phone: '', dob: '', gender: '', father_husband_name: '', marital_status: '', pan_number: '', aadhar_number: '' },
  address: { address: '', city: '', state: '', pincode: '', correspondence: { address: '', city: '', state: '', pincode: '' }, useCorrespondence: false },
  education: { degree: '', institution: '', university: '', from_year: '', to_year: '', year_of_passing: '', percentage: '' },
  experience: { organization_name: '', role: '', from_year: '', to_year: '' },
  family: [{ name: '', relationship: '', occupation: '', phone: '', dob: '' }, { name: '', relationship: '', occupation: '', phone: '', dob: '' }, { name: '', relationship: '', occupation: '', phone: '', dob: '' }],
  bank: { bank_name: '', account_holder_name: '', ifsc_code: '', account_number: '' },
}

const DOC_TYPES = [
  { key: 'aadhar_front', label: 'Aadhaar Card (Front)' },
  { key: 'aadhar_back', label: 'Aadhaar Card (Back)' },
  { key: 'pan_card', label: 'PAN Card' },
  { key: 'bank_proof', label: 'Bank Proof' },
  { key: 'light_bill', label: 'Light Bill' },
]

const readAsBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => { const idx = reader.result.indexOf('base64,'); resolve({ base64: reader.result.slice(idx + 7), mime: file.type || 'image/jpeg' }) }
  reader.onerror = reject
  reader.readAsDataURL(file)
})

export default function Onboarding() {
  const navigate = useNavigate()
  const [step, setStep] = useState(0)
  const [form, setForm] = useState(INITIAL)
  const [loading, setLoading] = useState(false)
  const [loginLoading, setLoginLoading] = useState(false)
  const [error, setError] = useState('')
  const [photo, setPhoto] = useState(null)
  const [docs, setDocs] = useState({})
  const [policies, setPolicies] = useState([])
  const [policiesLoaded, setPoliciesLoaded] = useState(false)
  const [policiesError, setPoliciesError] = useState('')
  const [accepted, setAccepted] = useState([])
  const [acceptedPolicyIds, setAcceptedPolicyIds] = useState([])
  const [acceptedDeclaration, setAcceptedDeclaration] = useState(false)
  const [submissionId, setSubmissionId] = useState(null)
  const [consentBusy, setConsentBusy] = useState(false)
  // What the success screen needs to send the copy: PDF link, HR address and
  // the pre-written message.
  const [shareInfo, setShareInfo] = useState(null)
  const [capturedPhoto, setCapturedPhoto] = useState(null)
  const [capturedDocs, setCapturedDocs] = useState({})
  const [capturedSignature, setCapturedSignature] = useState(null)
  // Server-side signature metadata. status: null (never signed) | 'draft' | 'signed'
  const [sigState, setSigState] = useState({ status: null, signedAt: null, source: null })
  const [sigSaving, setSigSaving] = useState(false)
  // True while replacing an existing signature via "Update signature".
  const [resigning, setResigning] = useState(false)
  const [cameraMode, setCameraMode] = useState(null)
  const [cameraStream, setCameraStream] = useState(null)
  const [cameraCaptureData, setCameraCaptureData] = useState(null)
  const [showCamera, setShowCamera] = useState(false)
  const [showPhotoPreview, setShowPhotoPreview] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const videoRef = useRef(null)
  const canvasRef = useRef(null)

  useEffect(() => {
    const token = localStorage.getItem('ucs_token')
    if (token) {
      api.policies()
        .then(d => { setPolicies(Array.isArray(d) ? d : d?.policies || []); setPoliciesError('') })
        .catch((e) => setPoliciesError(e.message || 'Could not load terms and conditions'))
        .finally(() => setPoliciesLoaded(true))
      // Auto-fetch the volunteer's already-saved profile so personal details
      // (and the rest) are shown immediately if they filled the form before.
      api.myProfile().then(applyProfile).catch(() => {})
      api.onboardingStatus().then(() => {
        document.getElementById('login-screen').style.display = 'none'
        document.getElementById('wizard-screen').classList.remove('hidden')
        try {
          const profile = localStorage.getItem('ucs_worker')
          if (profile) {
            const u = JSON.parse(profile)
            if (u.photo_url && !capturedPhoto) setCapturedPhoto(u.photo_url)
          }
        } catch {}
      }).catch(() => {
        localStorage.removeItem('ucs_token')
        localStorage.removeItem('ucs_worker')
      })
    }
    const saved = localStorage.getItem('ucs_onboarding')
    if (saved) {
      try {
        const r = JSON.parse(saved)
        if (r.personal) setForm(f => ({ ...f, personal: r.personal }))
        if (r.address) setForm(f => ({ ...f, address: r.address }))
        if (r.education) setForm(f => ({ ...f, education: r.education }))
        if (r.experience) setForm(f => ({ ...f, experience: r.experience }))
        if (r.family) setForm(f => ({ ...f, family: r.family }))
        if (r.bank) setForm(f => ({ ...f, bank: r.bank }))
        if (r.capturedPhoto) setCapturedPhoto(r.capturedPhoto)
        if (r.capturedDocs) setCapturedDocs(r.capturedDocs)
        if (r.capturedSignature) setCapturedSignature(r.capturedSignature)
        if (typeof r.step === 'number') setStep(r.step)
      } catch {}
    }
  }, [])

  // Keep the signature in step with the submitted form without a manual reload.
  // Only the signature fields are refreshed - re-running applyProfile here would
  // overwrite whatever else the volunteer is still typing. Skipped while a
  // re-sign is in progress and after the form is submitted.
  useEffect(() => {
    if (!localStorage.getItem('ucs_token') || submitted) return
    let cancelled = false
    const sync = () => {
      if (cancelled || resigning) return
      api.signature().then((s) => {
        if (cancelled || resigning || !s) return
        if (s.signature_url) {
          setCapturedSignature(s.signature_url)
          setSigState({
            status: s.signature_status || 'signed',
            signedAt: s.signature_signed_at || null,
            source: s.signature_source || null,
          })
        }
      }).catch(() => {})
    }
    const onVisible = () => { if (document.visibilityState === 'visible') sync() }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    const poll = setInterval(() => { if (document.visibilityState === 'visible') sync() }, 20000)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
      clearInterval(poll)
    }
  }, [submitted, resigning])

  const saveState = useCallback(() => {
    try {
      localStorage.setItem('ucs_onboarding', JSON.stringify({
        step, personal: form.personal, address: form.address, education: form.education,
        experience: form.experience, family: form.family, bank: form.bank,
        capturedPhoto, capturedDocs, capturedSignature, policies,
      }))
    } catch {}
  }, [step, form, capturedPhoto, capturedDocs, capturedSignature, policies])

  useEffect(() => { saveState() }, [step, form, capturedPhoto, capturedDocs, capturedSignature])

  const update = (path, val) => {
    const keys = path.split('.')
    setForm(f => {
      const copy = JSON.parse(JSON.stringify(f))
      let obj = copy
      for (let i = 0; i < keys.length - 1; i++) obj = obj[keys[i]]
      obj[keys[keys.length - 1]] = val
      return copy
    })
  }

  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

  const showToast = (msg, type = 'success') => {
    const t = document.createElement('div')
    t.className = `toast toast-${type}`
    t.textContent = msg
    document.getElementById('toast-container')?.appendChild(t)
    setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 300) }, 3000)
  }

  // Every policy carries its own tick box. `allPoliciesAccepted` is the single
  // gate used by the Continue button and the final submit, so a new policy added
  // by HR cannot be skipped just because the page was already open.
  const allPolicyIds = (policies || []).map((p) => String(p.id))
  const allPoliciesAccepted = allPolicyIds.length
    ? allPolicyIds.every((id) => acceptedPolicyIds.includes(id))
    : acceptedDeclaration
  const togglePolicy = (id) => {
    const key = String(id)
    setAcceptedPolicyIds((prev) =>
      prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key],
    )
  }
  const toggleAllPolicies = () => {
    setAcceptedPolicyIds((prev) =>
      allPolicyIds.length && prev.length === allPolicyIds.length ? [] : allPolicyIds,
    )
  }

  const nextStep = async () => {
    if (step === 0) {
      if (!form.personal.name) return showToast('Full Name is required', 'error')
      if (!form.personal.email) return showToast('Email is required', 'error')
      if (!form.personal.phone || form.personal.phone.replace(/\D/g, '').length < 10) return showToast('Valid phone required', 'error')
      if (form.personal.pan_number && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(form.personal.pan_number)) return showToast('Invalid PAN format (e.g. ABCDE1234F)', 'error')
      if (form.personal.aadhar_number && !/^\d{12}$/.test(form.personal.aadhar_number)) return showToast('Invalid Aadhaar number (12 digits required)', 'error')
    }
    if (step === 4) {
      const valid = form.family.filter(f => f.name.trim())
      if (valid.length < 3) return showToast('Please add at least 3 family members', 'error')
      for (const m of form.family) {
        if (m.phone && m.phone.replace(/\D/g, '').length < 10) return showToast('Valid phone required for ' + (m.name || 'family member'), 'error')
      }
    }
    // Leaving the Terms & Conditions step records the acceptance on the server
    // before any signature is locked or the form is submitted. The returned row
    // id is what makes the submission email idempotent.
    if (step === 7) {
      if (!allPoliciesAccepted) return showToast('Please tick every condition to continue', 'error')
      if (policiesError) return showToast('Terms and conditions could not be loaded. Please refresh and try again.', 'error')
      setConsentBusy(true)
      try {
        const res = await api.acceptPolicies(acceptedPolicyIds)
        setSubmissionId(res.submission_id)
      } catch (e) {
        showToast(e.message || 'Could not record your acceptance. Please try again.', 'error')
        return
      } finally {
        setConsentBusy(false)
      }
    }
    setStep(s => s + 1)
  }

  const applyProfile = (p) => {
    if (!p) return
    update('personal.name', p.name)
    update('personal.email', p.email)
    update('personal.phone', p.phone)
    update('personal.alternate_phone', p.alternate_phone)
    update('personal.dob', p.dob)
    update('personal.gender', p.gender)
    update('personal.father_husband_name', p.father_husband_name)
    update('personal.marital_status', p.marital_status)
    update('personal.pan_number', p.pan_number)
    update('personal.aadhar_number', p.aadhar_number)
    update('address.address', p.address)
    update('address.city', p.city)
    update('address.state', p.state)
    update('address.pincode', p.pincode)
    update('bank.bank_name', p.bank_name)
    update('bank.account_holder_name', p.account_holder_name)
    update('bank.ifsc_code', p.ifsc_code)
    update('bank.account_number', p.account_number)
    if (p.photo_url) setCapturedPhoto(p.photo_url)
    // The server copy wins over anything cached in localStorage, so a signature
    // saved in the submitted form shows up here instead of being masked by a
    // stale cached value.
    if (p.signature_url) {
      setCapturedSignature(p.signature_url)
      setSigState({
        status: p.signature_status || 'signed',
        signedAt: p.signature_signed_at || null,
        source: p.signature_source || null,
      })
    } else {
      // Nothing on the server, so a stored URL restored from cache is stale.
      // A freshly drawn data: URL is untouched.
      setCapturedSignature(prev => (prev && !isDataUrl(prev) ? null : prev))
      setSigState({ status: null, signedAt: null, source: null })
    }
    if (p.education_details?.[0]) {
      const e = p.education_details[0]
      update('education.degree', e.degree)
      update('education.institution', e.institution)
      update('education.university', e.university)
      update('education.from_year', e.from_year)
      update('education.to_year', e.to_year)
      update('education.year_of_passing', e.year_of_passing)
      update('education.percentage', e.percentage)
    }
    if (p.previous_organizations?.[0]) {
      const e = p.previous_organizations[0]
      update('experience.organization_name', e.organization_name)
      update('experience.role', e.role)
      update('experience.from_year', e.from_year)
      update('experience.to_year', e.to_year)
    }
    if (p.family_details?.length) {
      update('family', p.family_details.map(f => ({ name: f.name || '', relationship: f.relationship || '', occupation: f.occupation || '', phone: f.phone || '', dob: f.dob || '' })))
    }
  }

  const doLogin = async () => {
    const id = document.getElementById('login-id')?.value?.trim()
    const pw = document.getElementById('login-pass')?.value
    if (!id || !pw) { setError('Please fill in all fields'); return }
    setLoginLoading(true)
    setError('')
    try {
      const d = await api.login(id, pw)
      localStorage.setItem('ucs_token', d.token)
      localStorage.setItem('ucs_worker', JSON.stringify(d.user))
      api.policies()
        .then(p => { setPolicies(Array.isArray(p) ? p : p?.policies || []); setPoliciesError('') })
        .catch((e) => setPoliciesError(e.message || 'Could not load terms and conditions'))
        .finally(() => setPoliciesLoaded(true))
      try {
        applyProfile(await api.myProfile())
      } catch {}
      document.getElementById('login-screen').style.display = 'none'
      document.getElementById('wizard-screen').classList.remove('hidden')
    } catch (e) {
      setError(e.message)
    } finally {
      setLoginLoading(false)
    }
  }

  const doLogout = () => {
    localStorage.removeItem('ucs_token')
    localStorage.removeItem('ucs_worker')
    setForm(INITIAL)
    setCapturedPhoto(null)
    setCapturedDocs({})
    setCapturedSignature(null)
    setSigState({ status: null, signedAt: null, source: null })
    setStep(0)
    setSubmitted(false)
    setError('')
    setAcceptedPolicyIds([])
    setAcceptedDeclaration(false)
    setSubmissionId(null)
    setShareInfo(null)
    setPoliciesError('')
    document.getElementById('wizard-screen').classList.add('hidden')
    document.getElementById('login-screen').style.display = ''
  }

  const handleSubmit = async () => {
    // An onboarding form with no signature is exactly what HR cannot act on, so
    // it is not worth submitting.
    if (!capturedSignature) {
      showToast('Please sign before submitting', 'error')
      setStep(6)
      return
    }
    if (!allPoliciesAccepted) {
      showToast('Please tick every condition before submitting', 'error')
      setStep(7)
      return
    }
    setLoading(true)
    try {
      // Normally recorded when leaving the Terms step; this covers a submit after
      // a reload, when that state is gone.
      let sid = submissionId
      if (!sid) {
        const res = await api.acceptPolicies(acceptedPolicyIds)
        sid = res.submission_id
        setSubmissionId(sid)
      }
      const primaryPolicyId = policies?.[0]?.id || null

      if (capturedPhoto && capturedPhoto.startsWith('data:')) {
        await api.uploadPhoto(capturedPhoto.split(',')[1], 'image/jpeg')
      }
      for (const d of DOC_TYPES) {
        if (docs[d.key]) {
          const { base64, mime } = await readAsBase64(docs[d.key])
          await api.uploadDocument(d.key, base64, mime)
        }
      }
      for (const [t, d] of Object.entries(capturedDocs)) {
        if (d.startsWith('data:')) await api.uploadDocument(t, d.split(',')[1], 'image/jpeg')
      }
      // Lock the signature as part of the final submit. The old code uploaded
      // only when the value was still a data: URL, so a signature already stored
      // on the server was never committed and stayed an unlocked draft forever.
      if (sigState.status === 'signed') {
        // Already locked on a previous submit - leave the signed date alone.
      } else if (isDataUrl(capturedSignature)) {
        await api.uploadSignature(capturedSignature.split(',')[1], 'image/png', { commit: true, policy_id: primaryPolicyId })
        setSigState({ status: 'signed', signedAt: new Date().toISOString(), source: 'hr_form' })
      } else if (capturedSignature) {
        const res = await api.commitSignature({ policy_id: primaryPolicyId })
        setSigState({ status: res.signature_status || 'signed', signedAt: res.signature_signed_at || null, source: 'hr_form' })
      }
      const pd = {
        name: form.personal.name, email: form.personal.email, phone: form.personal.phone,
        ...(form.personal.alternate_phone && { alternate_phone: form.personal.alternate_phone }),
        ...(form.personal.dob && { dob: form.personal.dob }),
        ...(form.personal.gender && { gender: form.personal.gender }),
        ...(form.personal.father_husband_name && { father_husband_name: form.personal.father_husband_name }),
        ...(form.personal.marital_status && { marital_status: form.personal.marital_status }),
        ...(form.personal.pan_number && { pan_number: form.personal.pan_number }),
        ...(form.personal.aadhar_number && { aadhar_number: form.personal.aadhar_number }),
        ...(form.address.address && { address: form.address.address }),
        ...(form.address.city && { city: form.address.city }),
        ...(form.address.state && { state: form.address.state }),
        ...(form.address.pincode && { pincode: form.address.pincode }),
        ...(form.bank.bank_name && { bank_name: form.bank.bank_name }),
        ...(form.bank.account_holder_name && { account_holder_name: form.bank.account_holder_name }),
        ...(form.bank.ifsc_code && { ifsc_code: form.bank.ifsc_code }),
        ...(form.bank.account_number && { account_number: form.bank.account_number }),
      }
      if (form.address.useCorrespondence && form.address.correspondence.address) {
        pd.correspondence = { address: form.address.correspondence.address, city: form.address.correspondence.city, state: form.address.correspondence.state, pincode: form.address.correspondence.pincode }
      }
      const cleanArr = a => a.filter(x => Object.values(x).some(v => v))
      const objToArr = o => Object.values(o).some(v => v) ? [o] : undefined
      const result = await api.submitOnboarding({
        personal_details: pd,
        education: objToArr(form.education),
        family: cleanArr(form.family).length ? cleanArr(form.family) : undefined,
        previous_organizations: objToArr(form.experience),
        submission_id: sid,
      })
      setShareInfo(result)
      if (result.share_error) showToast('Form saved. PDF link could not be prepared.', 'error')
      setSubmitted(true)
    } catch (err) { showToast('Failed: ' + err.message, 'error') } finally { setLoading(false) }
  }

  // Opens the Gmail APP when the device has it, instead of the web inbox.
  //   Android: intent:// targeted at com.google.android.gm, with the web
  //            compose URL as browser fallback.
  //   iOS:     Gmail's compose scheme, falling back to the default mail app if
  //            the Gmail app is not installed (the page goes hidden when an app
  //            opens, which is what the timeout checks).
  //   Desktop: Gmail web compose.
  // Gmail's compose URL cannot attach a file; the signed PDF link stays in the
  // message body.
  const openGmail = () => {
    if (!shareInfo?.hr_mail_to) {
      showToast('HR email is not configured.', 'error')
      return
    }
    const to = shareInfo.hr_mail_to
    const cc = shareInfo.employee_email || ''
    const subject = shareInfo.mail_subject || 'Signed onboarding form'
    const body = shareInfo.mail_body || ''

    const webUrl =
      `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}` +
      `${cc ? `&cc=${encodeURIComponent(cc)}` : ''}` +
      `&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`

    const mailtoUrl =
      `mailto:${encodeURIComponent(to)}?` +
      `${cc ? `cc=${encodeURIComponent(cc)}&` : ''}` +
      `subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`

    const ua = navigator.userAgent || ''

    if (/Android/i.test(ua)) {
      const query =
        `to=${encodeURIComponent(to)}` +
        `${cc ? `&cc=${encodeURIComponent(cc)}` : ''}` +
        `&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
      const intent =
        `intent://send?${query}#Intent;scheme=mailto;package=com.google.android.gm;` +
        `S.browser_fallback_url=${encodeURIComponent(webUrl)};end`
      window.location.href = intent
      return
    }

    if (/iPhone|iPad|iPod/i.test(ua)) {
      // Gmail's iOS compose route. The page becoming hidden means Gmail opened,
      // so the fallback only fires when the app is missing.
      const gmail =
        `googlegmail:///co?to=${encodeURIComponent(to)}` +
        `${cc ? `&cc=${encodeURIComponent(cc)}` : ''}` +
        `&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
      const startedAt = Date.now()
      window.location.href = gmail
      setTimeout(() => {
        const stillHere = document.visibilityState === 'visible'
        if (stillHere && Date.now() - startedAt < 3000) {
          window.location.href = mailtoUrl
        }
      }, 1500)
      return
    }

    window.open(webUrl, '_blank', 'noopener,noreferrer')
  }

  // Non-Gmail fallback: the OS mail app, pre-filled the same way.
  const openMailApp = () => {
    if (!shareInfo?.hr_mail_to) {
      showToast('HR email is not configured.', 'error')
      return
    }
    const to = encodeURIComponent(shareInfo.hr_mail_to)
    const cc = encodeURIComponent(shareInfo.employee_email || '')
    const su = encodeURIComponent(shareInfo.mail_subject || 'Signed onboarding form')
    const body = encodeURIComponent(shareInfo.mail_body || '')
    window.location.href = `mailto:${to}?${cc ? `cc=${cc}&` : ''}subject=${su}&body=${body}`
  }

  // The form is already saved; this just rebuilds the PDF/link if preparation
  // failed the first time.
  const retryShare = async () => {
    if (!submissionId) return
    setLoading(true)
    try {
      const result = await api.submitOnboarding({ submission_id: submissionId })
      setShareInfo(result)
      if (result.share_error) showToast(result.share_error, 'error')
      else showToast('PDF ready')
    } catch (e) {
      showToast(e.message, 'error')
    } finally {
      setLoading(false)
    }
  }

  const openCamera = async (mode) => {
    setCameraMode(mode)
    setCameraCaptureData(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
      setCameraStream(stream)
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        videoRef.current.classList.remove('hidden')
      }
      setShowCamera(true)
    } catch { showToast('Camera permission denied', 'error') }
  }

  const captureFrame = () => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas) return
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    canvas.getContext('2d').drawImage(video, 0, 0)
    setCameraCaptureData(canvas.toDataURL('image/jpeg', 0.85))
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); setCameraStream(null) }
    if (video) video.classList.add('hidden')
  }

  const confirmCapture = () => {
    if (!cameraCaptureData) return
    if (cameraMode === 'photo') setCapturedPhoto(cameraCaptureData)
    else if (cameraMode?.startsWith('doc_')) setCapturedDocs(prev => ({ ...prev, [cameraMode.replace('doc_', '')]: cameraCaptureData }))
    setShowCamera(false)
    saveState()
    showToast('Photo captured!')
  }

  const retakeCamera = () => { setCameraCaptureData(null); if (videoRef.current) videoRef.current.classList.remove('hidden') }

  // Uploads immediately as a draft. Previously this only set local state, so a
  // volunteer who signed and then closed the tab lost the signature entirely and
  // HR saw a blank line. Now the image is durable from the moment they hit Save,
  // and the final submit is what locks it.
  const saveSignature = async () => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const hasContent = imageData.data.some(ch => ch !== 0)
    if (!hasContent) return showToast('Please draw your signature first', 'error')
    const dataUrl = canvas.toDataURL('image/png')
    setSigSaving(true)
    try {
      // From "Update", re_sign replaces the locked record and re-stamps it as
      // signed in one call, instead of the 409 the plain save would get.
      const res = await api.uploadSignature(dataUrl.split(',')[1], 'image/png', resigning ? { re_sign: true } : {})
      setCapturedSignature(res.signature_url)
      setSigState({ status: res.signature_status || 'draft', signedAt: res.signature_signed_at || null, source: 'hr_form' })
      setShowCamera(false)
      setResigning(false)
      showToast(resigning ? 'Signature updated' : 'Signature saved')
    } catch (err) {
      showToast('Could not save signature: ' + err.message, 'error')
    } finally {
      setSigSaving(false)
    }
  }

  // Only reachable for an unsaved or draft signature - a committed one renders
  // read-only and never offers this.
  const clearSignature = () => { setCapturedSignature(null); setSigState({ status: null, signedAt: null, source: null }); setShowCamera(false) }

  // Enter "Update" mode for an already-signed signature: clears the local image
  // so the pad shows empty and the next save is sent as a re-sign.
  const startResign = () => { setResigning(true); setCapturedSignature(null) }

  // Abandon the re-sign and restore the stored image from the server.
  const cancelResign = () => {
    setResigning(false)
    api.signature().then((s) => {
      if (s?.signature_url) {
        setCapturedSignature(s.signature_url)
        setSigState({ status: s.signature_status || 'signed', signedAt: s.signature_signed_at || null, source: s.signature_source || null })
      }
    }).catch(() => {})
  }

  const fi = (label, value, path, type = 'text', placeholder = '', required = false) => (
    <div className="mb-4">
      <label className="form-label block text-sm font-medium text-gray-700 mb-1.5">{label}{required && <span className="text-red-400 ml-0.5">*</span>}</label>
      <input type={type} value={value || ''} placeholder={placeholder} maxLength={type === 'tel' ? 15 : undefined}
        onChange={e => update(path, e.target.value)}
        className="w-full rounded-xl border border-gray-300 bg-white py-2.5 px-3.5 text-sm text-gray-900 placeholder-gray-400 transition-colors focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20" />
    </div>
  )

  const fs = (label, value, path, options, required = false) => (
    <div className="mb-4">
      <label className="form-label block text-sm font-medium text-gray-700 mb-1.5">{label}{required && <span className="text-red-400 ml-0.5">*</span>}</label>
      <select value={value || ''} onChange={e => update(path, e.target.value)}
        className="w-full rounded-xl border border-gray-300 bg-white py-2.5 px-3.5 text-sm text-gray-900 transition-colors">
        <option value="">Select</option>
        {options.map(o => <option key={o} value={o}>{o}</option>)}
      </select>
    </div>
  )

  const card = (children) => (
    <div className="step-card bg-white rounded-2xl border border-gray-200 p-5 mb-4 anim">{children}</div>
  )

  const sec = (t) => (
    <div className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3 mt-1">{t}</div>
  )

  const renderStep = () => {
    saveState()
    const set = (path, val) => update(path, val)

    switch (step) {
      case 0: return card(
        <div>
          <div className="field-grid">
            <div className="full">{fi('Full Name', form.personal.name, 'personal.name', 'text', 'Your full name', true)}</div>
            <div className="full">{fi('Email', form.personal.email, 'personal.email', 'email', 'you@example.com', true)}</div>
            {fi('Phone', form.personal.phone, 'personal.phone', 'tel', 'Mobile number', true)}
            {fi('Alt Phone', form.personal.alternate_phone, 'personal.alternate_phone', 'tel', 'Optional')}
            {fi('Date of Birth', form.personal.dob, 'personal.dob', 'date')}
            {fs('Gender', form.personal.gender, 'personal.gender', ['Male', 'Female', 'Other'])}
            {fi("Father / Husband", form.personal.father_husband_name, 'personal.father_husband_name', 'text', "Father's or husband's name")}
            {fs('Marital Status', form.personal.marital_status, 'personal.marital_status', ['Single', 'Married', 'Divorced', 'Widowed'])}
            {fi('PAN', form.personal.pan_number, 'personal.pan_number', 'text', 'ABCDE1234F', false, { max: 10 })}
            {fi('Aadhaar', form.personal.aadhar_number, 'personal.aadhar_number', 'text', '12-digit Aadhaar', false, { max: 12 })}
          </div>
          {sec('Bank Account')}
          <div className="field-grid">
            <div className="full">{fi('Bank Name', form.bank.bank_name, 'bank.bank_name', 'text', 'e.g. State Bank of India')}</div>
            <div className="full">{fi('Account Holder', form.bank.account_holder_name, 'bank.account_holder_name', 'text', 'Name as per bank records')}</div>
            {fi('IFSC', form.bank.ifsc_code, 'bank.ifsc_code', 'text', 'e.g. SBIN0001234')}
            {fi('Account No', form.bank.account_number, 'bank.account_number', 'text', 'Account number')}
          </div>
        </div>
      )
      case 1: return (
        <div>
          {card(
            <div>
              {sec('Permanent Address')}
              <div className="field-grid">
                <div className="full">{fi('Address', form.address.address, 'address.address', 'text', 'Street address')}</div>
                {fi('City', form.address.city, 'address.city', 'text', 'City')}
                {fi('State', form.address.state, 'address.state', 'text', 'State')}
                {fi('Pincode', form.address.pincode, 'address.pincode', 'text', '6-digit pincode', false, { max: 6 })}
              </div>
            </div>
          )}
          {card(
            <div>
              <div className="flex items-center justify-between cursor-pointer py-1" onClick={() => update('address.useCorrespondence', !form.address.useCorrespondence)}>
                <span className="text-sm font-medium text-gray-700">Correspondence Address?</span>
                <div className={`w-11 h-6 rounded-full ${form.address.useCorrespondence ? 'bg-blue-500' : 'bg-gray-300'} relative transition-colors pointer-events-none`}>
                  <div className={`w-5 h-5 rounded-full bg-white shadow-sm absolute top-0.5 transition-transform ${form.address.useCorrespondence ? 'translate-x-[22px]' : 'left-0.5'}`}></div>
                </div>
              </div>
              {form.address.useCorrespondence && sec('Correspondence Address')}
              {form.address.useCorrespondence && (
                <div className="field-grid">
                  <div className="full">{fi('Address', form.address.correspondence.address, 'address.correspondence.address', 'text', 'Street address')}</div>
                  {fi('City', form.address.correspondence.city, 'address.correspondence.city', 'text', 'City')}
                  {fi('State', form.address.correspondence.state, 'address.correspondence.state', 'text', 'State')}
                  {fi('Pincode', form.address.correspondence.pincode, 'address.correspondence.pincode', 'text', '6-digit pincode', false, { max: 6 })}
                </div>
              )}
            </div>
          )}
        </div>
      )
      case 2: return card(
        <div>
          <div className="field-grid">
            <div className="full">{fi('Degree / Qualification', form.education.degree, 'education.degree', 'text', 'e.g. 10th, BSc, MBA', true)}</div>
            <div className="full">{fi('Institution', form.education.institution, 'education.institution', 'text', 'School or college name', true)}</div>
            {fi('University / Board', form.education.university, 'education.university', 'text', 'University')}
            {fi('Percentage', form.education.percentage, 'education.percentage', 'text', '85% or A+')}
            {fi('From Year', form.education.from_year, 'education.from_year', 'text', '2018')}
            {fi('To Year', form.education.to_year, 'education.to_year', 'text', '2022')}
            {fi('Passing Year', form.education.year_of_passing, 'education.year_of_passing', 'text', '2022')}
          </div>
        </div>
      )
      case 3: return card(
        <div>
          <div className="field-grid">
            <div className="full">{fi('Organization Name', form.experience.organization_name, 'experience.organization_name', 'text', 'Organisation name')}</div>
            {fi('Role / Designation', form.experience.role, 'experience.role', 'text', 'Your role')}
            {fi('From Year', form.experience.from_year, 'experience.from_year', 'text', '2020')}
            {fi('To Year', form.experience.to_year, 'experience.to_year', 'text', '2023')}
          </div>
        </div>
      )
      case 4: return (
        <div>
          {card(<div className="text-sm font-semibold text-gray-800 mb-3">Family Members</div>)}
          {form.family.map((item, i) => card(
            <div key={i}>
              <div className="flex justify-end mb-2" style={{ display: form.family.length > 3 ? 'flex' : 'none' }}>
                <button className="text-xs text-red-400 hover:text-red-500 bg-transparent border-none cursor-pointer" onClick={() => { const f = [...form.family]; f.splice(i, 1); update('family', f) }}>Remove</button>
              </div>
              <div className="field-grid">
                <div className="full">{fi('Name', item.name, `family.${i}.name`, 'text', 'Full name', true)}</div>
                {fi('Relationship', item.relationship, `family.${i}.relationship`, 'text', 'Father, Mother, Spouse')}
                {fi('Occupation', item.occupation, `family.${i}.occupation`, 'text', 'Occupation')}
                {fi('Phone', item.phone, `family.${i}.phone`, 'tel', 'Phone')}
              </div>
            </div>
          ))}
          {form.family.length < 10 && (
            <button className="text-sm font-medium text-blue-500 hover:text-blue-600 bg-transparent border-none cursor-pointer w-full text-center py-2" onClick={() => { const f = [...form.family, { name: '', relationship: '', occupation: '', phone: '', dob: '' }]; update('family', f) }}>+ Add Family Member</button>
          )}
        </div>
      )
      case 5: return card(
        <div>
          {capturedPhoto ? (
            <div className="text-center">
              <div className="w-36 h-36 mx-auto rounded-full overflow-hidden border-2 border-blue-400 mb-4 cursor-pointer" onClick={() => setShowPhotoPreview(true)} title="Tap to view full size">
                <img src={capturedPhoto} className="w-full h-full object-cover" />
              </div>
              <div className="flex gap-3 justify-center">
                <button className="rounded-lg border border-gray-300 bg-white text-gray-700 text-sm px-4 py-2 hover:bg-gray-50 cursor-pointer transition-colors" onClick={() => openCamera('photo')}>Retake</button>
                <button className="rounded-lg border border-red-200 bg-red-50 text-red-500 text-sm px-4 py-2 hover:bg-red-100 cursor-pointer transition-colors" onClick={() => { setCapturedPhoto(null); saveState() }}>Remove</button>
              </div>
            </div>
          ) : (
            <div className="text-center py-8">
              <div className="w-20 h-20 mx-auto mb-4 rounded-full bg-blue-50 flex items-center justify-center">
                <svg className="w-10 h-10 text-blue-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.5"><path d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z"/><path d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0z"/></svg>
              </div>
              <p className="text-sm text-gray-500 mb-4">Take a clear photo for your profile</p>
              <button className="rounded-xl bg-blue-500 text-white font-medium text-sm px-6 py-2.5 hover:bg-blue-600 cursor-pointer transition-colors inline-flex items-center gap-2" onClick={() => openCamera('photo')}>
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2"><path d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z"/><path d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0z"/></svg>
                Open Camera
              </button>
            </div>
          )}
          <div className="mt-4">
            <label className="block text-xs text-gray-400 mb-1">Or upload from file</label>
            <input type="file" accept="image/*" onChange={async e => { const f = e.target.files[0]; if (f) { const { base64, mime } = await readAsBase64(f); setCapturedPhoto(`data:${mime};base64,${base64}`) } }} className="w-full text-sm" />
          </div>
        </div>
      )
      case 6: {
        const locked = sigState.status === 'signed'
        const stamp = sigState.signedAt
          ? new Date(sigState.signedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
          : null
        return card(
          <div>
            {resigning ? (
              // "Update" mode: clean pad, saving replaces the locked record.
              <div>
                <p className="text-sm text-gray-500 mb-4">Draw your new signature below. This replaces the current one and is recorded immediately.</p>
                <canvas ref={canvasRef} width="500" height="150" style={{ width: '100%', maxWidth: 500, height: 150, border: '2px dashed #d1d5db', borderRadius: 12, cursor: 'crosshair', background: '#fafafa', touchAction: 'none', display: 'block', margin: '0 auto' }}
                  onMouseDown={e => { const c = canvasRef.current; const ctx = c.getContext('2d'); const r = c.getBoundingClientRect(); ctx.beginPath(); ctx.moveTo(e.clientX - r.left, e.clientY - r.top); let drawing = true; const move = (ev) => { if (!drawing) return; ctx.lineTo(ev.clientX - r.left, ev.clientY - r.top); ctx.stroke(); ctx.beginPath(); ctx.moveTo(ev.clientX - r.left, ev.clientY - r.top) }; const up = () => { drawing = false }; c.onmousemove = move; c.onmouseup = up; c.onmouseleave = up; }}
                  onTouchStart={e => { e.preventDefault(); const c = canvasRef.current; const ctx = c.getContext('2d'); const r = c.getBoundingClientRect(); const t = e.touches[0]; ctx.beginPath(); ctx.moveTo(t.clientX - r.left, t.clientY - r.top); let drawing = true; const move = (ev) => { if (!drawing) return; ev.preventDefault(); ctx.lineTo(ev.touches[0].clientX - r.left, ev.touches[0].clientY - r.top); ctx.stroke(); ctx.beginPath(); ctx.moveTo(ev.touches[0].clientX - r.left, ev.touches[0].clientY - r.top) }; const up = () => { drawing = false }; c.ontouchmove = move; c.ontouchend = up; }}
                />
                <div className="flex gap-3 justify-center mt-4">
                  <button onClick={cancelResign} className="rounded-lg border border-gray-300 bg-white text-gray-700 text-sm px-4 py-2 hover:bg-gray-50 cursor-pointer transition-colors">Cancel</button>
                  <button disabled={sigSaving} onClick={saveSignature} className="rounded-lg bg-blue-500 text-white font-medium text-sm px-6 py-2.5 hover:bg-blue-600 disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer transition-colors">{sigSaving ? 'Saving...' : 'Save Updated Signature'}</button>
                </div>
              </div>
            ) : locked ? (
              <div className="text-center">
                <div className="max-w-xs mx-auto mb-4"><img src={capturedSignature} className="w-full border border-gray-300 rounded-xl" style={{ maxHeight: 120 }} /></div>
                <p className="text-sm text-green-600 font-medium mb-1">Signature recorded</p>
                <p className="text-xs text-gray-500 mb-4">
                  {stamp ? `Signed on ${stamp}` : 'Signed'}
                  {sourceLabel(sigState.source) ? ` via ${sourceLabel(sigState.source)}` : ''}.
                </p>
                <div className="flex gap-3 justify-center">
                  <button onClick={startResign} className="rounded-lg border border-gray-300 bg-white text-gray-700 text-sm px-4 py-2 hover:bg-gray-50 cursor-pointer transition-colors">Update signature</button>
                </div>
              </div>
            ) : capturedSignature ? (
              <div className="text-center">
                <div className="max-w-xs mx-auto mb-4"><img src={capturedSignature} className="w-full border border-gray-300 rounded-xl" style={{ maxHeight: 120 }} /></div>
                <p className="text-sm text-blue-600 font-medium mb-1">Signature saved</p>
                <p className="text-xs text-gray-500 mb-4">Saved and visible to HR. It becomes locked when you submit the form.</p>
                <div className="flex gap-3 justify-center">
                  <button className="rounded-lg border border-gray-300 bg-white text-gray-700 text-sm px-4 py-2 hover:bg-gray-50 cursor-pointer transition-colors" onClick={clearSignature}>Clear & Redraw</button>
                </div>
              </div>
            ) : (
              <div>
                <p className="text-sm text-gray-500 mb-4">Draw your signature below using your mouse or finger.</p>
                <canvas ref={canvasRef} width="500" height="150" style={{ width: '100%', maxWidth: 500, height: 150, border: '2px dashed #d1d5db', borderRadius: 12, cursor: 'crosshair', background: '#fafafa', touchAction: 'none', display: 'block', margin: '0 auto' }}
                  onMouseDown={e => { const c = canvasRef.current; const ctx = c.getContext('2d'); const r = c.getBoundingClientRect(); ctx.beginPath(); ctx.moveTo(e.clientX - r.left, e.clientY - r.top); let drawing = true; const move = (ev) => { if (!drawing) return; const x = ev.touches ? ev.touches[0].clientX - r.left : ev.clientX - r.left; const y = ev.touches ? ev.touches[0].clientY - r.top : ev.clientY - r.top; ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.strokeStyle = '#000'; ctx.lineTo(x, y); ctx.stroke(); ctx.beginPath(); ctx.moveTo(x, y) }; const up = () => { drawing = false }; c.onmousemove = move; c.onmouseup = up; c.onmouseleave = up; }}
                  onTouchStart={e => { e.preventDefault(); const c = canvasRef.current; const ctx = c.getContext('2d'); const r = c.getBoundingClientRect(); const t = e.touches[0]; ctx.beginPath(); ctx.moveTo(t.clientX - r.left, t.clientY - r.top); let drawing = true; const move = (ev) => { if (!drawing) return; ev.preventDefault(); const x = ev.touches ? ev.touches[0].clientX - r.left : ev.clientX - r.left; const y = ev.touches ? ev.touches[0].clientY - r.top : ev.clientY - r.top; ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.strokeStyle = '#000'; ctx.lineTo(x, y); ctx.stroke(); ctx.beginPath(); ctx.moveTo(x, y) }; const up = () => { drawing = false }; c.ontouchmove = move; c.ontouchend = up; }}
                />
                <div className="flex gap-3 justify-center mt-4">
                  <button disabled={sigSaving} className="rounded-lg bg-blue-500 text-white font-medium text-sm px-6 py-2.5 hover:bg-blue-600 disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer transition-colors" onClick={saveSignature}>{sigSaving ? 'Saving...' : 'Save Signature'}</button>
                </div>
                <p className="text-xs text-gray-400 mt-3 text-center">Saved immediately, so HR can see it before you finish the form.</p>
              </div>
            )}
          </div>
        )
      }
      case 7: {
        const allIds = (policies || []).map(p => String(p.id))
        const acceptedCount = allIds.filter(id => acceptedPolicyIds.includes(id)).length
        return card(
        <div>
          <p className="text-sm text-gray-500 mb-4">Please read each condition below and tick its box to accept it. All conditions must be accepted before you continue.</p>
          {policiesError ? (
            <div className="p-3 rounded-lg bg-red-50 text-red-600 text-sm mb-4">{policiesError}</div>
          ) : !policiesLoaded ? (
            <div className="text-sm text-gray-400 text-center py-6">Loading terms...</div>
          ) : policies.length === 0 ? (
            <label className="flex items-start gap-3 bg-gray-50 border border-gray-200 rounded-xl p-4 cursor-pointer select-none">
              <input type="checkbox" checked={acceptedDeclaration} onChange={e => setAcceptedDeclaration(e.target.checked)} className="mt-0.5 w-4 h-4" />
              <span className="text-sm text-gray-700 leading-relaxed">
                I confirm that I have read, understood and accept the volunteer terms and conditions, code of conduct and policies.
              </span>
            </label>
          ) : (
            <div>
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-semibold text-gray-500 uppercase tracking-wider">{acceptedCount} of {allIds.length} accepted</span>
                <label className="flex items-center gap-2 text-xs font-medium text-blue-600 cursor-pointer select-none">
                  <input type="checkbox" checked={allIds.length > 0 && acceptedCount === allIds.length} onChange={toggleAllPolicies} className="w-4 h-4" />
                  Select all
                </label>
              </div>
              <div className="space-y-3 mb-4">
                {policies.map((p, i) => {
                  const id = String(p.id)
                  const ok = acceptedPolicyIds.includes(id)
                  return (
                    <div key={p.id || i} className={`border rounded-xl p-4 transition-colors ${ok ? 'border-emerald-300 bg-emerald-50/40' : 'border-gray-200 bg-gray-50'}`}>
                      <div className="flex items-start justify-between gap-3 mb-1">
                        <div className="text-sm font-semibold text-gray-900">{i + 1}. {p.title}</div>
                        {ok && <span className="text-[10px] font-bold text-emerald-600 uppercase tracking-wide shrink-0">Accepted</span>}
                      </div>
                      <div className="text-sm text-gray-600 leading-relaxed whitespace-pre-line mb-3">{p.content}</div>
                      <label className="flex items-start gap-2 cursor-pointer select-none">
                        <input type="checkbox" checked={ok} onChange={() => togglePolicy(p.id)} className="mt-0.5 w-4 h-4" />
                        <span className="text-xs text-gray-700">I have read and accept this condition.</span>
                      </label>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
        )
      }
      case 8: {
        const row = (k, v) => (
          <div className="flex justify-between items-center py-2.5 px-3 border-b border-gray-100 last:border-b-0">
            <span className="text-sm text-gray-500">{k}</span>
            <span className={`text-sm font-semibold text-gray-900 text-right max-w-[55%] break-words ${!v ? 'text-gray-400 font-normal italic' : ''}`}>{v || 'Not provided'}</span>
          </div>
        )
        const rsec = (t, rows) => (
          <div className="mb-5">
            <div className="text-xs font-semibold text-blue-500 uppercase tracking-wider mb-2 flex items-center gap-2"><div className="w-1 h-3 rounded-full bg-blue-500"></div>{t}</div>
            <div className="bg-gray-50 rounded-xl border border-gray-200 overflow-hidden">{rows}</div>
          </div>
        )
        const familyMembers = form.family.filter(f => f.name)
        return card(
          <div>
            <p className="text-sm text-gray-500 mb-5">Please verify all information before submitting</p>
            {rsec('Personal',
              <Fragment>
                {row('Name', form.personal.name)}{row('Email', form.personal.email)}{row('Phone', form.personal.phone)}{row('Alt Phone', form.personal.alternate_phone)}{row('DOB', form.personal.dob)}{row('Gender', form.personal.gender)}{row('Father/Husband', form.personal.father_husband_name)}{row('Marital Status', form.personal.marital_status)}{row('PAN', form.personal.pan_number)}{row('Aadhaar', form.personal.aadhar_number)}
              </Fragment>
            )}
            {rsec('Address',
              <Fragment>
                {row('Address', form.address.address)}{row('City', form.address.city)}{row('State', form.address.state)}{row('Pincode', form.address.pincode)}
                {form.address.useCorrespondence && row('Correspondence', `${form.address.correspondence.address}, ${form.address.correspondence.city}`)}
              </Fragment>
            )}
            {rsec('Education', row('Highest', form.education.degree ? `${form.education.degree} - ${form.education.institution}` : null))}
            {rsec('Experience', row('Last Org', form.experience.organization_name ? `${form.experience.organization_name}${form.experience.role ? ` (${form.experience.role})` : ''}` : null))}
            {rsec('Family',
              familyMembers.length
                ? <Fragment>{familyMembers.map((f, i) => <Fragment key={i}>{row(`# ${i + 1}`, f.name + (f.relationship ? ` (${f.relationship})` : ''))}</Fragment>)}</Fragment>
                : <div className="text-sm text-gray-400 text-center py-3">None</div>
            )}
            {rsec('Photo',
              row('Photo', capturedPhoto ? 'Captured' : null)
            )}
            {rsec('Bank',
              <Fragment>
                {row('Bank', form.bank.bank_name)}{row('Holder', form.bank.account_holder_name)}{row('IFSC', form.bank.ifsc_code)}{row('Account No', form.bank.account_number)}
              </Fragment>
            )}
            {rsec('Signature', row('Digital Signature', capturedSignature ? (sigState.status === 'signed' ? 'Signed \u2714 (locked)' : 'Saved - locks on submit') : null))}
            {rsec('Consent & delivery',
              <Fragment>
                {row('Terms & Conditions', allPoliciesAccepted ? (policies.length ? policies.length + ' of ' + policies.length + ' accepted' : 'Accepted') : null)}
                {row('Signed form', 'You will send it to HR from your email after submit')}
              </Fragment>
            )}
          </div>
        )
      }
      default: return null
    }
  }

  return (
    <div className="min-h-screen bg-white">
      <div id="toast-container"></div>

      {/* LOGIN */}
      <div id="login-screen" className="min-h-screen flex items-center justify-center p-5">
        <div className="w-full max-w-sm">
          <div className="text-center mb-8">
            <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-blue-500 text-white flex items-center justify-center text-xl font-bold shadow-sm">U</div>
            <h1 className="text-xl font-bold text-gray-900">Welcome</h1>
            <p className="text-sm text-gray-500 mt-1">Sign in to start your onboarding</p>
          </div>
          {error && <div id="login-error" className="mb-4 p-3 rounded-lg bg-red-50 text-red-600 text-sm">{error}</div>}
          <div className="space-y-4">
            <div><label className="block text-sm font-medium text-gray-700 mb-1.5">Login ID / Email</label><input id="login-id" type="text" placeholder="Enter your login ID or email" autoComplete="username" className="w-full rounded-xl border border-gray-300 bg-white py-2.5 px-3.5 text-sm text-gray-900 placeholder-gray-400 transition-colors" /></div>
            <div><label className="block text-sm font-medium text-gray-700 mb-1.5">Password</label><input id="login-pass" type="password" placeholder="Enter your password" autoComplete="current-password" className="w-full rounded-xl border border-gray-300 bg-white py-2.5 px-3.5 text-sm text-gray-900 placeholder-gray-400 transition-colors" /></div>
            <button onClick={doLogin} id="login-btn" disabled={loginLoading} className="w-full rounded-xl bg-blue-500 text-white font-semibold text-sm py-2.5 hover:bg-blue-600 transition-colors disabled:opacity-50 min-h-[44px] cursor-pointer">
              <span id="login-btn-text">{loginLoading ? 'Signing in...' : 'Sign In'}</span>
              <svg id="login-btn-spinner" className={`w-4 h-4 animate-spin inline ${loginLoading ? '' : 'hidden'}`} viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25"/><path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" strokeLinecap="round" className="opacity-75"/></svg>
            </button>
          </div>
        </div>
      </div>

      {/* WIZARD */}
      <div id="wizard-screen" className="hidden min-h-screen py-6 px-4 max-w-lg mx-auto wizard-wide">
        <div className="mb-6">
          <div className="flex items-center justify-between mb-3">
            <div>
              {capturedPhoto && <img src={capturedPhoto} className="w-7 h-7 rounded-full object-cover border-2 border-blue-400 cursor-pointer" onClick={() => setStep(5)} title="Edit photo" />}
            </div>
            <button onClick={doLogout} title="Logout" className="w-8 h-8 rounded-full border border-gray-200 bg-transparent cursor-pointer flex items-center justify-center text-gray-400 hover:text-red-500 hover:border-red-200 hover:bg-red-50 transition-colors">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/></svg>
            </button>
          </div>
          {submitted ? (
            <div className="flex items-center justify-center gap-1.5 mb-4">
              {STEPS.map((_, i) => (
                <Fragment key={i}>
                  <div className="w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold bg-blue-500 text-white">{'\u2713'}</div>
                  {i < STEPS.length - 1 && <div className="flex-1 h-0.5 rounded bg-blue-500"></div>}
                </Fragment>
              ))}
            </div>
          ) : (
            <div className="flex items-center justify-center gap-1.5 mb-4">
              {STEPS.map((_, i) => (
                <Fragment key={i}>
                  <div className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold transition-colors flex-shrink-0 cursor-pointer border-none ${i <= step ? 'bg-blue-500 text-white' : 'bg-gray-200 text-gray-400 hover:bg-gray-300'}`} onClick={() => { if (i <= step) setStep(i) }}>
                    {i < step ? '\u2713' : i + 1}
                  </div>
                  {i < STEPS.length - 1 && <div className={`flex-1 h-0.5 rounded transition-colors ${i < step ? 'bg-blue-500' : 'bg-gray-200'}`}></div>}
                </Fragment>
              ))}
            </div>
          )}
          {!submitted && (
            <div>
              <h2 className="text-lg font-bold text-gray-900 text-center">{STEPS[step]}</h2>
              <p className="text-sm text-gray-500 text-center mt-0.5">{STEP_SUBS[step]}</p>
            </div>
          )}
        </div>

        {submitted ? (
          <div className="text-center py-10">
            <div className="w-20 h-20 mx-auto mb-5 rounded-full bg-emerald-100 flex items-center justify-center">
              <svg className="w-10 h-10 text-emerald-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><polyline points="20 6 9 17 4 12"/></svg>
            </div>
            <h2 className="text-xl font-bold text-gray-900 mb-2">All Done!</h2>
            <p className="text-sm text-gray-500 max-w-sm mx-auto leading-relaxed">
              Your form is saved. Now send a copy to HR from your own email.
            </p>
            {shareInfo?.share_error && (
              <div className="max-w-sm mx-auto mt-2">
                <p className="text-xs text-amber-600 leading-relaxed">{shareInfo.share_error}</p>
                <button onClick={retryShare} disabled={loading}
                  className="mt-2 rounded-lg border border-amber-300 bg-amber-50 text-amber-700 text-xs font-medium px-4 py-2 hover:bg-amber-100 transition-colors disabled:opacity-50 cursor-pointer">
                  Retry PDF
                </button>
              </div>
            )}
            <div className="mt-6 space-y-3 max-w-sm mx-auto">
              <button onClick={openGmail} disabled={!shareInfo?.hr_mail_to}
                className="w-full rounded-xl bg-red-500 text-white font-semibold text-sm py-2.5 hover:bg-red-600 transition-colors disabled:opacity-50 min-h-[44px] cursor-pointer">
                Send from my Gmail
              </button>
              <button onClick={openMailApp} className="text-xs text-gray-500 underline bg-transparent border-none cursor-pointer">
                Use another email app
              </button>
            </div>
            <p className="text-xs text-gray-400 max-w-sm mx-auto mt-5 leading-relaxed">
              In the Gmail window, check the message and press Send. The signed PDF link is already in the message.
            </p>
          </div>
        ) : (
          <div id="step-content" className="anim">{renderStep()}</div>
        )}

        {!submitted && step < 8 && (
          <button onClick={nextStep} disabled={consentBusy}
            className="w-full rounded-xl bg-blue-500 text-white font-semibold text-sm py-2.5 hover:bg-blue-600 transition-colors disabled:opacity-50 min-h-[44px]">
            {consentBusy ? 'Recording acceptance...' : 'Continue'}
          </button>
        )}
        {!submitted && step === 8 && (
          <button onClick={handleSubmit} disabled={loading}
            className="w-full rounded-xl bg-emerald-500 text-white font-semibold text-sm py-2.5 hover:bg-emerald-600 transition-colors disabled:opacity-50 min-h-[44px]">
            {loading ? (
              <span className="inline-flex items-center gap-2">
                <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25"/><path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" strokeLinecap="round" className="opacity-75"/></svg>
                Submitting...
              </span>
            ) : 'Submit'}
          </button>
        )}
        {submitted && (
          <button onClick={doLogout} className="w-full rounded-xl bg-blue-500 text-white font-semibold text-sm py-2.5 hover:bg-blue-600 transition-colors min-h-[44px]">
            Finish
          </button>
        )}
      </div>

      {/* Camera Modal */}
      <div id="camera-modal" className={`fixed inset-0 z-[200] bg-black ${showCamera ? 'flex' : 'hidden'} flex-col`}>
        <div className="flex items-center justify-between p-4">
          <span className="text-white font-semibold text-sm">{cameraMode === 'photo' ? 'Profile Photo' : 'Document'}</span>
          <button onClick={() => { setShowCamera(false); if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); setCameraStream(null) } }} className="w-9 h-9 rounded-full bg-white/10 border-none text-white cursor-pointer flex items-center justify-center">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center p-4">
          <video ref={videoRef} autoPlay playsInline className={`w-full max-h-[50vh] rounded-2xl object-cover ${cameraCaptureData ? 'hidden' : ''}`} />
          {cameraCaptureData && <img src={cameraCaptureData} className="w-full max-h-[50vh] rounded-2xl object-contain" />}
        </div>
        <div className="flex gap-4 justify-center p-4">
          {cameraCaptureData ? (
            <>
              <button onClick={confirmCapture} className="rounded-xl bg-emerald-500 text-white font-medium text-sm px-8 py-2.5 hover:bg-emerald-600 cursor-pointer transition-colors">Use</button>
              <button onClick={retakeCamera} className="rounded-xl border border-white/30 text-white font-medium text-sm px-8 py-2.5 hover:bg-white/10 cursor-pointer transition-colors">Retake</button>
            </>
          ) : (
            <button onClick={captureFrame} className="w-16 h-16 rounded-full border-4 border-white bg-transparent cursor-pointer relative hover:scale-95 transition-transform" style={{ minWidth: 64 }}>
              <span className="absolute inset-[5px] rounded-full bg-white"></span>
            </button>
          )}
        </div>
      </div>
      <canvas ref={canvasRef} style={{ display: 'none' }} />

      {/* Photo Full-Screen Preview */}
      <div className={`fixed inset-0 z-[200] bg-black ${showPhotoPreview ? 'flex' : 'hidden'} flex-col`}>
        <div className="flex items-center justify-between p-4">
          <span className="text-white font-semibold text-sm">Profile Photo</span>
          <button onClick={() => setShowPhotoPreview(false)} className="w-9 h-9 rounded-full bg-white/10 border-none text-white cursor-pointer flex items-center justify-center">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div className="flex-1 flex items-center justify-center p-4">
          <img src={capturedPhoto} className="max-w-full max-h-[70vh] rounded-2xl object-contain" />
        </div>
        <div className="flex gap-4 justify-center p-4">
          <button onClick={() => { setShowPhotoPreview(false); openCamera('photo') }} className="rounded-xl border border-white/30 text-white font-medium text-sm px-8 py-2.5 hover:bg-white/10 cursor-pointer transition-colors">Retake</button>
          <button onClick={() => setShowPhotoPreview(false)} className="rounded-xl bg-emerald-500 text-white font-medium text-sm px-8 py-2.5 hover:bg-emerald-600 cursor-pointer transition-colors">Close</button>
        </div>
      </div>
    </div>
  )
}
