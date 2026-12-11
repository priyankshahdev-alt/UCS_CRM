import db from '../config/db.js';

// The volunteer policy wording lives in the mobile apps under
// apps/*/lib/data/volunteer_policies.dart. The CRM stores the same policies in
// company_policies, but the rows seeded there had titles only, so the HR form
// rendered an empty card under every heading. This fills empty content by title
// and inserts any missing title, without touching a policy HR has edited.
const VOLUNTEER_POLICIES = [
  {
    title: 'Appointment and Remuneration',
    sort_order: 1,
    content:
      'Volunteers are appointed for the role and location communicated by the Trust and must report to the assigned HOD or nominated supervisor.\n\n' +
      'At joining, volunteers are informed of the volunteer expense amount approved by the Trust. Payment is subject to Trust terms and may be revised at the sole discretion of management.',
  },
  {
    title: 'Probation, Confirmation and Termination',
    sort_order: 2,
    content:
      'The probation period is six months from the date of joining. Management may extend probation by another three months based on performance.\n\n' +
      'During probation, volunteer service may be terminated without notice. Confirmation is subject to satisfactory completion of probation. The Trust may terminate service without notice for misconduct or non-performance. Expense eligibility after termination is governed by Trust policy.',
  },
  {
    title: 'Office Time, Attendance and Grace Time',
    sort_order: 3,
    content:
      'Office hours are 10:00 AM to 7:00 PM, including break time. Attendance is recorded through the attendance system.\n\n' +
      'For half-day leave, departure time is 3:00 PM and reporting time is 2:00 PM. A volunteer reporting for a half day is not eligible for lunch time and may be marked absent if late. Late sitting does not qualify for reimbursement.\n\n' +
      'A cumulative grace period of 180 minutes per month is allowed for late entry or early exit:\n' +
      '1. Up to 180 minutes: no expense deduction.\n' +
      '2. 181 to 240 minutes: half-day expense deduction.\n' +
      '3. 241 to 480 minutes: one-day expense deduction.\n' +
      '4. More than 480 minutes: expenses are calculated from actual entry, exit and working hours.',
  },
  {
    title: 'Leave, Half-Day and Weekly-Off Rules',
    sort_order: 4,
    content:
      'Leave requires a minimum of three days prior approval. Half-day requests must be informed at least one day in advance. Valid proof or reason must be provided.\n\n' +
      'During probation, leave may affect increment eligibility. The normal weekly off is Sunday and may change after notice. Outdoor duty and leave forms must be approved by the HOD and submitted to accounts.\n\n' +
      'If leave is taken on Saturday, Monday, or immediately next to a public or office holiday, the related Sunday weekly off may be deducted from that month’s expenses. If a volunteer is absent for more than six days in a month, all Sunday weekly offs in that month may be deducted.',
  },
  {
    title: 'Lunch, Dress Code and Office Conduct',
    sort_order: 5,
    content:
      'Lunch break is 30 minutes and may be taken between 1:30 PM and 2:00 PM.\n\n' +
      'Formal dress is required on working days; casual dress is allowed on Saturday where approved. Personal mobile phones must not be used during working hours except during lunch or with permission.\n\n' +
      'All general, administrative, HR and office directions issued by the Trust must be followed. Policies may be revised from time to time.',
  },
  {
    title: 'Office Assets and Data',
    sort_order: 6,
    content:
      'Every volunteer must handle office assets carefully. Damage or misuse may lead to action by the Trust. Assets must be recorded in the asset register by the Team Leader or HOD.\n\n' +
      'Official mobile phones, SIM cards and laptops remain under the care of the assigned volunteer and supervisor. Only official call expenses are payable. Usage records must be maintained, and laptops must be secured when not in use.',
  },
  {
    title: 'College Student Volunteer Policy',
    sort_order: 7,
    content:
      'A college student volunteer who becomes irregular or discontinues volunteering because of college, examinations or personal academic reasons without proper prior information will not be eligible for volunteer expenses, reimbursements or organizational benefits.',
  },
  {
    title: 'Exit, Separation and Abandonment',
    sort_order: 8,
    content:
      'A resigning volunteer must complete separation clearance, settle outstanding dues, return all Trust property and provide a complete handover. Full and final settlement is processed in the next expense cycle. An experience letter is available after completing one year, subject to policy.\n\n' +
      'Volunteers on probation must serve one month’s notice. Confirmed volunteers must serve 45 days’ notice. Leaving without completing notice may make the volunteer ineligible for expenses.\n\n' +
      'Absence without information for seven days may be treated as abandonment of service. Consistent non-performance or violation of the Trust code of conduct may result in termination.',
  },
  {
    title: 'Incentive and Legal Indemnification',
    sort_order: 9,
    content:
      'Performance-linked, team or individual incentives are discretionary, depend on performance and HOD approval, and may change from month to month.\n\n' +
      'The volunteer confirms that no obligation to a previous employer conflicts with service to the Trust and agrees to indemnify the Trust and its management against claims arising from breach of prior employment, trade restriction or confidentiality obligations.',
  },
  {
    title: 'Confidentiality and Non-Disclosure',
    sort_order: 10,
    content:
      'All confidential information and proprietary data concerning the Trust, its beneficiaries, donors, volunteers, systems and operations must be protected during and after service.\n\n' +
      'Confidential information must not be copied, removed, reproduced, disclosed or used for personal or commercial benefit. Notes, documents, devices, official WhatsApp accounts, email IDs, contact numbers and all other Trust property must be returned on resignation or termination.\n\n' +
      'Violations may result in disciplinary action, termination and civil or criminal proceedings. This obligation is governed by applicable law in Maharashtra and continues after the volunteer leaves the Trust.',
  },
];

const tableExists = async () => {
  const { rows } = await db._pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='company_policies' LIMIT 1`,
  );
  return rows.length > 0;
};

export async function seedVolunteerPolicies() {
  if (!(await tableExists())) return;

  let filled = 0;
  let inserted = 0;

  for (const policy of VOLUNTEER_POLICIES) {
    // Fill only blank content. A policy HR has edited is never overwritten.
    const updated = await db._pool.query(
      `UPDATE company_policies
          SET content = $2, updated_at = NOW()
        WHERE lower(btrim(title)) = lower(btrim($1))
          AND (content IS NULL OR btrim(content) = '')`,
      [policy.title, policy.content],
    );
    filled += updated.rowCount || 0;
    if (updated.rowCount) continue;

    const existing = await db._pool.query(
      `SELECT 1 FROM company_policies WHERE lower(btrim(title)) = lower(btrim($1)) LIMIT 1`,
      [policy.title],
    );
    if (existing.rows.length) continue;

    await db._pool.query(
      `INSERT INTO company_policies (title, content, sort_order, is_active)
       VALUES ($1, $2, $3, TRUE)`,
      [policy.title, policy.content, policy.sort_order],
    );
    inserted += 1;
  }

  if (filled || inserted) {
    console.log(`[volunteer policies] filled ${filled}, inserted ${inserted}`);
  }
}
