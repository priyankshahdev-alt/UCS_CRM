import { Router } from 'express'
import { authenticate } from '../../middleware/authMiddleware.js'
import { applicationPhotos } from '../middleware/upload.js'
import * as c from '../controllers/application.controller.js'
import * as emailC from '../controllers/email.controller.js'
import * as couponC from '../controllers/coupon.controller.js'
import * as waC from '../controllers/whatsapp.controller.js'
import * as payC from '../controllers/payment.controller.js'
import * as planC from '../controllers/plan.controller.js'

const router = Router()

// ── Public (no auth) ───────────────────────────────────────────────────
// Matches the original Supabase surface: anyone can submit, look up their own
// reference, record a payment and receive a payment reminder. The membership
// email (which exposes Membership IDs) requires the CRM session below.

router.get('/health', (req, res) => {
  res.json({ success: true, message: 'Sevak Library backend is running' })
})

router.post('/applications', applicationPhotos.fields([{ name: 'passport', maxCount: 1 }, { name: 'identity', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), c.submit)
router.get('/applications/by-ref/:ref', c.getByRef)
router.post('/applications/record-payment', c.recordPayment)
router.post('/applications/:id/emails/payment-reminder', emailC.sendPaymentReminder)

// ── Public online renewal payments (YouPI) ─────────────────────────────
// The public renew page and the you-backend webhook call these without a CRM
// session. The webhook is authenticated by its HMAC signature.
router.post('/payments/youpi/order', payC.createOrder)
router.get('/payments/youpi/status/:paymentId', payC.status)
router.get('/payments/youpi/checkout/:paymentId', payC.checkout)
router.post('/payments/youpi/cancel/:paymentId', payC.cancel)
router.post('/payments/youpi/confirm', payC.confirm)
router.post('/payments/youpi/webhook', payC.webhook)

// Public membership tariffs — the admission form fills the fee from these.
router.get('/plans', planC.listPublic)

// ── Admin (CRM session) ────────────────────────────────────────────────
router.use(authenticate)

router.get('/plans/admin', planC.listAdmin)
router.put('/plans', planC.update)

router.get('/payments', payC.list)

router.get('/dashboard', c.dashboard)
router.get('/applications', c.list)
router.get('/applications/export', c.exportCsv)
router.get('/applications/mail-log', c.mailLog)
router.get('/applications/:id', c.getById)
router.get('/applications/:id/photo-url', c.photoUrl)
router.put('/applications/:id', applicationPhotos.fields([{ name: 'passport', maxCount: 1 }, { name: 'identity', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), c.update)
router.delete('/applications/:id', c.remove)
router.post('/applications/:id/verify', c.verify)
router.post('/applications/:id/approve', c.approve)
router.post('/applications/:id/reject', c.reject)
router.post('/applications/:id/renew', c.renew)
router.post('/applications/:id/emails/membership', emailC.sendMembershipEmail)
router.post('/applications/:id/whatsapp', waC.sendApplication)
router.post('/applications/import', c.importMembers)

// ── WhatsApp renewal alerts (dedicated library number) ─────────────────
router.get('/whatsapp/config', waC.getConfig)
router.put('/whatsapp/config', waC.saveConfig)
router.get('/whatsapp/eligible', waC.eligible)
router.get('/whatsapp/log', waC.log)
router.post('/whatsapp/run', waC.run)
router.post('/whatsapp/test', waC.test)
router.get('/whatsapp/sessions', waC.sessions)
router.post('/whatsapp/sessions', waC.connect)
router.post('/whatsapp/sessions/:id/start', waC.start)
router.post('/whatsapp/sessions/:id/logout', waC.logout)
router.get('/whatsapp/sessions/:id/qr', waC.qr)

router.get('/coupons', couponC.list)
router.post('/coupons', couponC.create)
router.put('/coupons/:id', couponC.update)
router.delete('/coupons/:id', couponC.remove)
router.post('/coupons/:id/email', emailC.sendCouponEmail)

export default router