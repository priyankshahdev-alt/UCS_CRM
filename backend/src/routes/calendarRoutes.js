import { Router } from 'express';
import db from '../config/db.js';
import { authenticateRole } from '../middleware/authMiddleware.js';

const router = Router();

// The attendance worker app's profile calendar reads this endpoint, so every
// worker-facing role must be able to load their own month's holidays/events/
// birthdays (shawn@ufs is `digital`, not `worker`).
router.get('/', authenticateRole('super_admin', 'admin', 'hr', 'accounts', 'recruiter', 'leads', 'telecaller', 'team_lead', 'worker', 'fro', 'digital', 'social', 'event_head'), async (req, res) => {
  try {
    const { year, month } = req.query;
    const y = parseInt(year) || new Date().getFullYear();
    const m = parseInt(month) || (new Date().getMonth() + 1);
    const mStr = String(m).padStart(2, '0');

    const fromDate = `${y}-${mStr}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    const toDate = `${y}-${mStr}-${String(lastDay).padStart(2, '0')}`;

    const ngoId = req.user.role === 'super_admin' ? req.query.ngo_id : req.user.ngo_id;

    let eventsQuery = db.from('events').select('*')
      .gte('event_date', fromDate).lte('event_date', toDate)
      .eq('is_active', true);

    let holidaysQuery = db.from('holidays').select('*');

    let workersQuery = db.from('workers').select('id, name, dob');

    if (ngoId) {
      eventsQuery = eventsQuery.eq('ngo_id', ngoId);
      workersQuery = workersQuery.eq('ngo_id', ngoId);
      // Holidays are fetched company-wide below: a null ngo_id row is a
      // company-wide declared holiday and must reach every worker's calendar.
    }

    eventsQuery = eventsQuery.order('event_date', { ascending: true });
    holidaysQuery = holidaysQuery.order('date', { ascending: true });

    const [eventsRes, holidaysRes, workersRes] = await Promise.all([
      eventsQuery, holidaysQuery, workersQuery,
    ]);

    const events = (eventsRes.data || []).map(e => ({
      id: e.id,
      title: e.title,
      date: e.event_date,
      type: 'event',
      description: e.description,
      time: e.event_time,
      location: e.location,
    }));

    // Normalise a holiday date to a plain IST calendar day. The DB column is a
    // DATE, but a client/driver that serialises it as a timestamp would
    // otherwise produce keys such as `2026-11-08T18:30:00.000Z` and drop the
    // holiday from the worker's calendar (the app paints that as absent).
    const holidayYmd = (value) => {
      const raw = String(value || '').trim();
      if (!raw) return '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
      const parsed = new Date(raw);
      if (isNaN(parsed.getTime())) return '';
      const ist = new Date(parsed.getTime() + 5.5 * 60 * 60 * 1000);
      return ist.toISOString().slice(0, 10);
    };

    const holidays = (holidaysRes.data || [])
      .filter(h => !ngoId || !h.ngo_id || h.ngo_id === ngoId)
      .map(h => ({ ...h, date: holidayYmd(h.date) }))
      .filter(h => {
        if (!h.date) return false;
        const [hy, hm] = h.date.split('-').map(Number);
        if (h.is_recurring) return hm === m;
        return hy === y && hm === m;
      })
      .map(h => ({
        id: h.id,
        name: h.name,
        date: h.date,
        type: 'holiday',
        is_recurring: h.is_recurring,
      }));

    const birthdays = (workersRes.data || [])
      .filter(w => w.dob)
      .map(w => {
        const d = new Date(w.dob + 'T00:00:00');
        return { ...w, _m: d.getMonth() + 1, _d: d.getDate() };
      })
      .filter(w => w._m === m)
      .map(w => ({
        id: w.id,
        name: w.name,
        date: `${y}-${String(w._m).padStart(2, '0')}-${String(w._d).padStart(2, '0')}`,
        type: 'birthday',
      }));

    return res.json({ events, holidays, birthdays });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
});

export default router;
