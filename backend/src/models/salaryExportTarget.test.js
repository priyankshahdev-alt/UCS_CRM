// The salary file's "New Target" column must agree with the FRO Targets screen.
//
// THE REGRESSION THIS GUARDS. The export used to read only the exact month's
// fro_monthly_targets row and otherwise fall back to incentive_targets, which
// holds auto figures (salary x 1 / 2.5 / 3). A target set for an earlier month
// was therefore printed as a salary multiplier in the salary sheet while every
// other screen carried it forward and showed the real number.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSalaryExportTarget } from './salaryModel.js';

const SALARY = 20000;
const REF = new Date(2026, 9, 20); // 20 Oct 2026 local

function joinedMonthsAgo(months) {
  const d = new Date(REF);
  d.setMonth(d.getMonth() - months);
  return d.toISOString();
}

const row = (month, target_amount) => ({ month, target_amount, achieved_target: null });

test('FRO with a target set for this month prints that amount, not salary x 3', () => {
  const target = resolveSalaryExportTarget({
    department: 'FRO',
    joiningDate: joinedMonthsAgo(2),
    salary: SALARY,
    currentRow: row('2026-10-01', 60000),
    refDate: REF,
  });
  assert.equal(target, 60000);
});

test('month 4+ FRO with no row this month carries the set target forward', () => {
  // 60000 set in September; October has no row. The old export fell back to the
  // auto incentive figure (salary x 3). It must carry 60000 forward instead.
  const target = resolveSalaryExportTarget({
    department: 'FRO',
    joiningDate: joinedMonthsAgo(6),
    salary: SALARY,
    currentRow: null,
    priorRow: row('2026-09-01', 60000),
    refDate: REF,
  });
  assert.equal(target, 60000);
});

test('a brand-new FRO with nothing set uses the salary tier, like the screen', () => {
  const target = resolveSalaryExportTarget({
    department: 'FRO',
    joiningDate: joinedMonthsAgo(0),
    salary: SALARY,
    refDate: REF,
  });
  assert.equal(target, SALARY * 1);
});

test('a deliberate zero target stays zero', () => {
  const target = resolveSalaryExportTarget({
    department: 'FRO',
    joiningDate: joinedMonthsAgo(6),
    salary: SALARY,
    currentRow: row('2026-10-01', 0),
    priorRow: row('2026-09-01', 60000),
    refDate: REF,
  });
  assert.equal(target, 0);
});

test('non-FRO departments never get a collection target', () => {
  for (const department of ['Management', 'HR', 'Digital', '']) {
    const target = resolveSalaryExportTarget({
      department,
      joiningDate: joinedMonthsAgo(0),
      salary: SALARY,
      refDate: REF,
    });
    assert.equal(target, 0, department || '(blank)');
  }
});
