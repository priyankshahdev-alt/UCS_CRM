import * as planService from '../services/plan.service.js'

// Public: the membership form only ever sees active tariffs.
export const listPublic = async (req, res, next) => {
  try {
    res.json({ success: true, data: await planService.listPlans() })
  } catch (err) {
    next(err)
  }
}

// Admin: includes inactive plans so the panel can toggle them back on.
export const listAdmin = async (req, res, next) => {
  try {
    res.json({ success: true, data: await planService.listPlans({ includeInactive: true }) })
  } catch (err) {
    next(err)
  }
}

export const update = async (req, res, next) => {
  try {
    const body = req.body || {}
    const plans = Array.isArray(body.plans) ? body.plans : body
    res.json({ success: true, data: await planService.updatePlans(plans) })
  } catch (err) {
    next(err)
  }
}
