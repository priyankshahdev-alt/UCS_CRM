import {
  createTemporaryAccess,
  extendTemporaryAccess,
  revokeTemporaryAccess,
} from '../controllers/temporaryAccessController.js';

// Small internal adapter so the WhatsApp automation reuses the exact
// validation/audit/cache-invalidation path the admin panel uses, without
// duplicating 300 lines of grant rules or opening an HTTP call back into the
// same process.
function callHandler(handler, { body = {}, user = null, params = {}, query = {} } = {}) {
  return new Promise((resolve, reject) => {
    let statusCode = 200;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        if (statusCode >= 400) {
          const error = new Error(payload?.message || 'Temporary access request failed');
          error.status = statusCode;
          error.code = payload?.code || null;
          error.data = payload || null;
          reject(error);
        } else {
          resolve(payload);
        }
        return this;
      },
    };

    Promise.resolve(handler({ body, user, params, query }, res)).catch(reject);
  });
}

export function createGrant(payload, adminUser) {
  return callHandler(createTemporaryAccess, { body: payload, user: adminUser });
}

export function extendGrant(id, payload, adminUser) {
  return callHandler(extendTemporaryAccess, {
    body: payload,
    user: adminUser,
    params: { id },
  });
}

export function revokeGrant(id, payload, adminUser) {
  return callHandler(revokeTemporaryAccess, {
    body: payload,
    user: adminUser,
    params: { id },
  });
}
