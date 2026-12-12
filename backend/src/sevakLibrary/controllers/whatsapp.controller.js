import * as whatsapp from '../services/whatsapp.service.js'

export const getConfig = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.getConfig({ fresh: true }) })
  } catch (err) {
    next(err)
  }
}

export const saveConfig = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.saveConfig(req.body || {}) })
  } catch (err) {
    next(err)
  }
}

export const eligible = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.listEligible(req.query) })
  } catch (err) {
    next(err)
  }
}

export const log = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.listLog({ limit: req.query.limit }) })
  } catch (err) {
    next(err)
  }
}

export const run = async (req, res, next) => {
  try {
    const result = await whatsapp.runRenewalScan({
      dryRun: req.body?.dryRun === true || req.body?.dry_run === true,
      force: req.body?.force === true,
    })
    res.json({ success: true, ...result })
  } catch (err) {
    next(err)
  }
}

export const test = async (req, res, next) => {
  try {
    res.json({ success: true, ...(await whatsapp.sendTest(req.body?.phone, req.body?.text)) })
  } catch (err) {
    next(err)
  }
}

export const sendApplication = async (req, res, next) => {
  try {
    const result = await whatsapp.sendManual(req.params.id)
    res.json({ success: true, ...result })
  } catch (err) {
    next(err)
  }
}

// ---- gateway session proxy (kept inside the library router so the library
// admin does not need the wider WhatsApp-admin permission) ------------------

export const sessions = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.listSessions() })
  } catch (err) {
    next(err)
  }
}

export const connect = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.createSession(req.body?.name) })
  } catch (err) {
    next(err)
  }
}

export const start = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.startSession(req.params.id) })
  } catch (err) {
    next(err)
  }
}

export const logout = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.logoutSession(req.params.id) })
  } catch (err) {
    next(err)
  }
}

export const qr = async (req, res, next) => {
  try {
    res.json({ success: true, data: await whatsapp.getSessionQr(req.params.id) })
  } catch (err) {
    next(err)
  }
}
