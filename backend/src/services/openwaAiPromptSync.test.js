import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BSCT_DONATION_DETAILS, bsctPromptFrom } from './openwaAiPromptSync.js';

const MARKER = 'OFFICIAL DONATION DETAILS (Being Sevak Charitable Trust)';

test('bsctPromptFrom appends the donation block once', () => {
  const built = bsctPromptFrom('You are the BSCT assistant.');
  assert.ok(built.startsWith('You are the BSCT assistant.'));
  assert.equal(built.split(MARKER).length - 1, 1);
  assert.ok(built.includes('Account No: 920010066029137'));
  assert.ok(built.includes('Account No: 130200100119387'));
  assert.ok(built.includes('upi://pay?pa=8879035035@okbizaxis&cu=INR'));
});

test('bsctPromptFrom is idempotent', () => {
  const once = bsctPromptFrom('Base prompt.');
  const twice = bsctPromptFrom(once);
  assert.equal(twice, once);
});

test('bsctPromptFrom points PART 16 at the real details', () => {
  const base = `If the donor asks for payment details:

Call:

\`get_official_payment_information()\`

Only provide verified payment details returned by the backend.`;
  const built = bsctPromptFrom(base);
  assert.ok(built.includes('Share only the OFFICIAL DONATION DETAILS listed at the end'));
  assert.ok(!built.includes('`get_official_payment_information()`'));
});

test('bsctPromptFrom leaves an empty prompt empty', () => {
  assert.equal(bsctPromptFrom(''), '');
  assert.equal(bsctPromptFrom(null), '');
  assert.equal(bsctPromptFrom('   '), '');
});

test('the donation block carries both official bank accounts', () => {
  assert.ok(BSCT_DONATION_DETAILS.includes('UTIB0000201'));
  assert.ok(BSCT_DONATION_DETAILS.includes('SRCB0000130'));
  assert.ok(BSCT_DONATION_DETAILS.includes('https://razorpay.me/@beingsevakcharitabletrust'));
});
