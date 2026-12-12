/**
 * Cloudflare Worker proxy for the YouPI gateway on Render.
 *
 * - Public workers.dev URL -> Render service (all paths, methods, headers).
 * - Cron Trigger every 5 minutes pings /api/v1/health so the free Render
 *   instance does not spin down.
 *
 * Set ORIGIN in wrangler.toml to the Render URL. Do NOT point it at the
 * workers.dev URL (that would loop back into this Worker).
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function upstreamUrl(request, env) {
  const incoming = new URL(request.url);
  const origin = new URL(env.ORIGIN);
  incoming.protocol = origin.protocol;
  incoming.hostname = origin.hostname;
  incoming.port = origin.port;
  return incoming;
}

export default {
  async fetch(request, env) {
    if (!env.ORIGIN) {
      return new Response(JSON.stringify({ error: 'ORIGIN is not configured' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const url = upstreamUrl(request, env);
    const headers = new Headers(request.headers);
    const isWebSocket = String(request.headers.get('Upgrade') || '').toLowerCase() === 'websocket';
    for (const header of HOP_BY_HOP) {
      // WebSocket handshakes need Upgrade/Connection forwarded to the origin.
      if (isWebSocket && (header === 'upgrade' || header === 'connection')) continue;
      headers.delete(header);
    }
    headers.set('X-Forwarded-Host', new URL(request.url).host);
    headers.set('X-Forwarded-Proto', 'https');

    const init = {
      method: request.method,
      headers,
      redirect: 'manual',
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body;
    }

    // WebSocket upgrades and SSE streams pass through the Workers fetch API.
    return fetch(new Request(url.toString(), init));
  },

  async scheduled(event, env, ctx) {
    if (!env.ORIGIN) return;
    const health = `${String(env.ORIGIN).replace(/\/+$/, '')}/api/v1/health`;
    ctx.waitUntil(
      fetch(health, {
        headers: { 'User-Agent': 'youpi-keepalive/1.0' },
      }).catch(() => {}),
    );
  },
};
