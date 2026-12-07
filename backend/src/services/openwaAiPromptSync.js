import db from '../config/db.js';
import { pluginGateway } from './openwaPluginConfig.js';

// The BSCT master prompt lives in the AI Responder's global config. The payment
// block is appended here so a new BSCT number gets the same full prompt as the
// numbers that were saved from the NGO tab, without the operator having to
// remember the manual step.
//
// The sync only runs for the BSCT NGO. Other NGOs keep their own prompt.

const BSCT_NGO_NAME = 'BSCT';
const PROMPT_MARKER = 'OFFICIAL DONATION DETAILS (Being Sevak Charitable Trust)';

const PART16_OLD = `If the donor asks for payment details:

Call:

\`get_official_payment_information()\`

Only provide verified payment details returned by the backend.`;

const PART16_NEW = `If the donor asks for payment details:

Share only the OFFICIAL DONATION DETAILS listed at the end of these instructions. Never provide any other account number, UPI ID or payment link.`;

export const BSCT_DONATION_DETAILS = `OFFICIAL DONATION DETAILS (Being Sevak Charitable Trust)
Use these details only when the person asks how or where to donate. Copy every number exactly; never invent or alter an account number, IFSC code, UPI ID or link.

BANK TRANSFER — NEFT / IMPS
1) AXIS BANK — Current Account
   Account name: Being Sevak Charitable Trust
   Branch: Mahavir Nagar, Kandivali West
   Account No: 920010066029137
   IFSC Code: UTIB0000201
   PAN: AACTB6422F

2) SARASWAT CO-OPERATIVE BANK — Saving Account
   Account name: Being Sevak Charitable Trust
   Branch: Kandivali West Government Industrial Estate
   Account No: 130200100119387
   IFSC Code: SRCB0000130

UPI / GOOGLE PAY / PHONEPE
- Google Pay / PhonePe / other UPI number: 8879035035 (Being Sevak Charitable Trust)
- UPI link: upi://pay?pa=8879035035@okbizaxis&cu=INR

ONLINE PAYMENT LINKS
- PayU Money: https://pmny.in/ZI7gHx78nfRX
- Razorpay: https://razorpay.me/@beingsevakcharitabletrust

ADDRESSES AND CONTACT
- Registered office: Office No. 108, 1st Floor, Dattani Trade Centre, Chandavarkar Road, next to BMC office, Borivali (West), Mumbai - 400092.
- Center address: Gokuldas Khimji Bungalow, 1st Floor, V.L. Road, opposite Lata Hotel, Jethava Nagar, Kandivali (West), Mumbai - 400067.
- Call / WhatsApp: 8879034034 / 8879035035
- Email: being.sevak@gmail.com
- Website: https://www.beingsevak.org
- Facebook: https://www.facebook.com/share/1FcYMt2jwJ/
- Instagram: https://www.instagram.com/beingsevak/?hl=en

Never confirm that a donation has been received until the accounts team verifies it. Never ask for an OTP, UPI PIN, card PIN or password.`;

/**
 * Build the canonical BSCT prompt from the global AI Responder prompt:
 * point PART 16 at the real payment details and append them once.
 */
export function bsctPromptFrom(globalPrompt) {
  const base = String(globalPrompt || '').trim();
  if (!base) return '';
  let prompt = base;
  if (prompt.includes(PART16_OLD)) {
    prompt = prompt.replace(PART16_OLD, PART16_NEW);
  } else if (prompt.includes('`get_official_payment_information()`')) {
    prompt = prompt.replace(
      '`get_official_payment_information()`',
      'the OFFICIAL DONATION DETAILS section at the end of these instructions',
    );
  }
  if (!prompt.includes(PROMPT_MARKER)) {
    prompt = `${prompt.trimEnd()}\n\n${BSCT_DONATION_DETAILS}`;
  }
  return prompt;
}

const inFlight = new Map();

/**
 * Copy the BSCT master prompt onto one gateway session, but only when the
 * session points at BSCT and the saved prompt differs. Returns a small result
 * object so callers can log it; never throws.
 */
export async function syncBsctPromptForAssignment({ sessionId, ngoId } = {}) {
  const sid = String(sessionId || '').trim();
  const id = String(ngoId || '').trim();
  if (!sid || !id) return { ok: false, reason: 'missing-session-or-ngo' };

  const key = `${sid}\u0000${id}`;
  if (inFlight.has(key)) return inFlight.get(key);

  const task = (async () => {
    try {
      const { rows: ngoRows } = await db._pool.query(
        'SELECT 1 FROM ngos WHERE id = $1 AND UPPER(BTRIM(name)) = UPPER(BTRIM($2)) LIMIT 1',
        [id, BSCT_NGO_NAME],
      );
      if (!ngoRows.length) return { ok: true, skipped: 'not-bsct' };
      return await syncBsctPromptForSession(sid);
    } catch (error) {
      return { ok: false, reason: error?.message || 'sync-failed' };
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, task);
  return task;
}

/**
 * Apply the canonical BSCT prompt to a single session. No-ops when the gateway
 * is not configured, when the global prompt is empty, or when it is already
 * identical.
 */
export async function syncBsctPromptForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return { ok: false, reason: 'missing-session' };

  const { baseUrl, apiKey } = pluginGateway();
  if (!baseUrl) return { ok: true, skipped: 'gateway-not-configured' };

  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(apiKey ? { 'X-API-Key': apiKey } : {}),
  };

  try {
    const pluginResponse = await fetch(`${baseUrl}/api/plugins/ai-responder`, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (!pluginResponse.ok) return { ok: false, reason: `gateway-${pluginResponse.status}` };

    const plugin = await pluginResponse.json();
    const intended = bsctPromptFrom(plugin?.config?.systemPrompt);
    if (!intended) return { ok: true, skipped: 'no-global-prompt' };

    const existing = plugin?.sessionConfig?.[sid] ?? {};
    if (String(existing.systemPrompt || '') === intended) {
      return { ok: true, changed: false };
    }

    const saveResponse = await fetch(
      `${baseUrl}/api/plugins/ai-responder/config/${encodeURIComponent(sid)}`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({ config: { ...existing, systemPrompt: intended } }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!saveResponse.ok) return { ok: false, reason: `gateway-${saveResponse.status}` };
    return { ok: true, changed: true };
  } catch (error) {
    return { ok: false, reason: error?.message || 'gateway-unreachable' };
  }
}
