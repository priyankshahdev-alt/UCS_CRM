import cron from 'node-cron'
import { runScheduledScan } from './whatsapp.service.js'

// Checks every 15 minutes and sends only once per IST day after the configured
// send time (Library -> WhatsApp -> Send time). The service owns the guard, so
// a restart mid-day cannot double-send.
let job = null

export function startSevakWhatsAppScheduler() {
  if (job) return job
  job = cron.schedule('*/15 * * * *', async () => {
    try {
      const result = await runScheduledScan()
      if (result && !result.skipped) {
        console.log(
          `[sevak whatsapp] sent ${result.sent || 0}, skipped ${result.skipped || 0}, failed ${result.failed || 0}`,
        )
      }
    } catch (err) {
      console.error('[sevak whatsapp] scheduled scan failed:', err?.message || String(err))
    }
  })
  return job
}
