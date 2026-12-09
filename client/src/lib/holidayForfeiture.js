// Month-scoped holiday forfeiture rules mirrored from
// backend/src/utils/salaryDays.js. Keep both lists in sync.

export const HOLIDAY_FORFEITURE_RULES = {
  '2026-11': [
    {
      holidayDates: ['2026-11-09', '2026-11-10'],
      triggerDate: '2026-11-11',
    },
  ],
};

const ymd = (value) => String(value || '').slice(0, 10)
const isSunday = (date) => new Date(date + 'T00:00:00Z').getUTCDay() === 0

function leaveDates(leave) {
  const dates = []
  if (leave?.leave_date) dates.push(ymd(leave.leave_date))
  if (leave?.start_date && leave?.end_date) {
    const start = new Date(ymd(leave.start_date) + 'T00:00:00Z')
    const end = new Date(ymd(leave.end_date) + 'T00:00:00Z')
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      dates.push(d.toISOString().slice(0, 10))
    }
  }
  return dates
}

// Approved leave excuses any day. Pending leave keeps the day safe until HR
// decides, except a half-day request: it cannot excuse a full-day absence.
function excusedDates(leaves) {
  const out = new Set()
  for (const leave of leaves || []) {
    if (leave?.status !== 'approved' && leave?.status !== 'pending') continue
    if (leave.status === 'pending' && leave.type === 'half_day') continue
    for (const date of leaveDates(leave)) out.add(date)
  }
  return out
}

// Returns the holiday dates that must be treated as absent for one worker.
// A worker forfeits the listed holidays only when they skipped the trigger day
// (a genuine unauthorized absence). If the trigger is a declared holiday, a
// Sunday, or covered by approved/pending leave, the holidays stay paid.
export function getForfeitedHolidayDates({ year, month, holidayDates, records, workerCreatedAt, leaves = [] }) {
  const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`
  const rules = HOLIDAY_FORFEITURE_RULES[monthKey] || []
  const holidaySet = new Set((holidayDates || []).map(ymd))
  const recordByDate = new Map((records || []).map((r) => [ymd(r.date), r]))
  const joinYmd = ymd(workerCreatedAt)
  const todayYmd = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const present = (rec) => !!rec && ['present', 'late', 'half-day'].includes(rec.status)
  const excused = excusedDates(leaves)
  const forfeited = []

  for (const rule of rules) {
    const trigger = ymd(rule.triggerDate)
    if (!trigger) continue
    if (trigger > todayYmd) continue
    if (joinYmd && trigger < joinYmd) continue
    if (holidaySet.has(trigger)) continue
    if (isSunday(trigger)) continue
    if (excused.has(trigger)) continue
    const triggerRec = recordByDate.get(trigger)
    if (triggerRec && triggerRec.status === 'leave') continue
    if (present(triggerRec)) continue
    for (const holiday of rule.holidayDates || []) {
      const date = ymd(holiday)
      if (!holidaySet.has(date)) continue
      if (joinYmd && date < joinYmd) continue
      if (present(recordByDate.get(date))) continue
      forfeited.push(date)
    }
  }

  return [...new Set(forfeited)]
}
