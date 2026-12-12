import * as youpi from '../services/youpi.service.js'

export const createOrder = async (req, res, next) => {
  try {
    const result = await youpi.createOrder(req.body?.ref)
    res.json({ success: true, ...result })
  } catch (err) {
    next(err)
  }
}

export const status = async (req, res, next) => {
  try {
    res.json({ success: true, ...(await youpi.getStatus(req.params.paymentId)) })
  } catch (err) {
    next(err)
  }
}

export const checkout = async (req, res, next) => {
  try {
    res.json({ success: true, data: await youpi.getCheckoutState(req.params.paymentId) })
  } catch (err) {
    next(err)
  }
}

export const cancel = async (req, res, next) => {
  try {
    res.json({ success: true, ...(await youpi.cancelPayment(req.params.paymentId)) })
  } catch (err) {
    next(err)
  }
}

export const confirm = async (req, res, next) => {
  try {
    res.json({ success: true, ...(await youpi.confirmPayment(req.body || {})) })
  } catch (err) {
    next(err)
  }
}

export const webhook = async (req, res, next) => {
  try {
    const raw = req.rawBody || JSON.stringify(req.body || {})
    const result = await youpi.handleWebhook(raw, req.headers['x-gateway-signature'])
    res.json(result)
  } catch (err) {
    next(err)
  }
}

export const list = async (req, res, next) => {
  try {
    res.json({ success: true, data: await youpi.listPayments({ limit: req.query.limit }) })
  } catch (err) {
    next(err)
  }
}
