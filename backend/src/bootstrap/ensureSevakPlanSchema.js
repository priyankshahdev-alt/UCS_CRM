import db from '../config/db.js'

// Sevak Library membership plans. Re-applied on every boot (migrations are not
// auto-run in this deployment), and seeded with the tariffs the public form has
// shipped with so existing payments keep working after the first boot.
const SEED = [
  ['Daily', 250, 10],
  ['Half Monthly', 500, 20],
  ['Monthly', 1650, 30],
  ['Quarterly', 4950, 40],
  ['Half-Yearly', 9900, 50],
  ['Annual', 19800, 60],
  ['Yearly', 19800, 70],
]

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS public.sevak_plans (
     id          BIGSERIAL PRIMARY KEY,
     name        TEXT NOT NULL UNIQUE,
     fee         NUMERIC(12, 2) NOT NULL,
     active      BOOLEAN NOT NULL DEFAULT true,
     sort_order  INT NOT NULL DEFAULT 0,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS sevak_plans_sort
     ON public.sevak_plans (sort_order, name)`,
]

export async function ensureSevakPlanSchema() {
  for (const statement of STATEMENTS) {
    try {
      await db._pool.query(statement)
    } catch (err) {
      console.warn('[sevak plan schema] skip:', err?.message || String(err))
    }
  }

  for (const [name, fee, sortOrder] of SEED) {
    try {
      await db._pool.query(
        `INSERT INTO public.sevak_plans (name, fee, sort_order)
         VALUES ($1, $2, $3)
         ON CONFLICT (name) DO NOTHING`,
        [name, fee, sortOrder],
      )
    } catch (err) {
      console.warn('[sevak plan seed] skip:', name, err?.message || String(err))
    }
  }
}
