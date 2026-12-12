import db, { sql } from '../../config/db.js'
import { AppError } from '../middleware/errorHandler.js'

// Fallback tariffs used only when the sevak_plans table has not been created
// yet (e.g. a database restored from an older dump). Kept in sync with the
// bootstrap seed so payments never break.
export const DEFAULT_PLAN_FEES = {
  Daily: 250,
  'Half Monthly': 500,
  Monthly: 1650,
  Quarterly: 4950,
  'Half-Yearly': 9900,
  Annual: 19800,
  Yearly: 19800,
}

function fallbackPlans() {
  return Object.entries(DEFAULT_PLAN_FEES).map(([name, fee], index) => ({
    id: null,
    name,
    fee,
    active: true,
    sort_order: (index + 1) * 10,
  }))
}

export async function listPlans({ includeInactive = false } = {}) {
  try {
    return await sql(
      `SELECT id, name, fee::float8 AS fee, active, sort_order
         FROM public.sevak_plans
        ${includeInactive ? '' : 'WHERE active'}
        ORDER BY sort_order, name`,
    )
  } catch (err) {
    // Table missing on an older database: the public page must still render.
    if (!includeInactive) return fallbackPlans()
    throw err
  }
}

export async function planFeeMap() {
  const plans = await listPlans()
  const map = {}
  for (const plan of plans) {
    const fee = Number(plan.fee)
    if (Number.isFinite(fee) && fee >= 0) map[plan.name] = fee
  }
  return map
}

export async function updatePlans(updates) {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new AppError('No plans to update', 400)
  }

  const client = await db._pool.connect()
  try {
    await client.query('BEGIN')
    for (const item of updates) {
      const id = Number(item?.id)
      if (!Number.isFinite(id) || id <= 0) throw new AppError('Invalid plan id', 400)

      const fee = Number(item?.fee)
      if (!Number.isFinite(fee) || fee < 0) {
        throw new AppError('Plan fee must be a non-negative number', 400)
      }

      const active = item?.active !== false
      const result = await client.query(
        `UPDATE public.sevak_plans
            SET fee = $1, active = $2, updated_at = now()
          WHERE id = $3
          RETURNING id`,
        [fee, active, id],
      )
      if (result.rowCount === 0) throw new AppError('Plan not found', 404)
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  return listPlans({ includeInactive: true })
}
