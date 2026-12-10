// Pure reminder date helpers shared by the HTTP controller and the WhatsApp
// reply/AI flow. Kept out of the controller so importing the completion logic
// cannot create a controller <-> service cycle.

export function todayISO(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function parseDate(value) {
  if (!value) return null;
  const s = String(value).slice(0, 10);
  const d = new Date(`${s}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function toISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function nextDueDate(reminder, today = new Date()) {
  const type = reminder.frequency_type;
  if (!type || type === 'ONE_TIME') return null;
  const interval = parseInt(reminder.frequency_interval, 10) || 1;
  const day = parseInt(reminder.day_of_month, 10);
  const month = parseInt(reminder.month_of_year, 10);

  // Start from the current due date (or today) and advance until it's in the future.
  const startDate = parseDate(reminder.due_date) || new Date(today.getFullYear(), today.getMonth(), today.getDate());
  let d = new Date(startDate.getTime());

  const guard = (max = 2000) => {
    let n = 0;
    return { ok() { return n++ < max; } };
  };

  if (type === 'DAY') {
    while (d <= today) d.setDate(d.getDate() + interval);
    return toISO(d);
  }
  if (type === 'WEEK') {
    const step = interval * 7;
    while (d <= today) d.setDate(d.getDate() + step);
    return toISO(d);
  }
  if (type === 'MONTH') {
    const g = guard();
    if (day) {
      d = new Date(d.getFullYear(), d.getMonth(), day);
      while (d <= today && g.ok()) d.setMonth(d.getMonth() + interval);
    } else {
      while (d <= today && g.ok()) d.setMonth(d.getMonth() + interval);
    }
    return toISO(d);
  }
  if (type === 'YEAR') {
    const g = guard();
    if (day && month) {
      d = new Date(d.getFullYear(), month - 1, day);
      while (d <= today && g.ok()) d.setFullYear(d.getFullYear() + interval);
    } else {
      while (d <= today && g.ok()) d.setFullYear(d.getFullYear() + interval);
    }
    return toISO(d);
  }
  return null;
}
