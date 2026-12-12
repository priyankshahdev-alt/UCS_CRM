import http from 'node:http';
import https from 'node:https';

// Headers that describe a single connection and must not be forwarded.
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/**
 * Minimal reverse proxy for the YouPI services.
 *
 * Payment API, merchant admin and checkout portal all bind to loopback. This
 * proxy is the only public entry point, so a single port serves the entire
 * gateway. The request body is streamed through untouched because each service
 * parses its own JSON payloads.
 */
export function createProxy({ target, port, targetUrl, stripPrefix = '', hostHeader }) {
  let upstreamBase = null;
  if (targetUrl) {
    const parsed = new URL(targetUrl);
    upstreamBase = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      basePath: parsed.pathname.replace(/\/$/, ''),
    };
  }

  const client = upstreamBase && upstreamBase.protocol === 'https:' ? https : http;

  return function proxy(req, res, next) {
    let pathname = req.url;
    if (stripPrefix && pathname.startsWith(stripPrefix)) {
      pathname = pathname.slice(stripPrefix.length) || '/';
    }

    const headers = { ...req.headers };
    for (const header of HOP_BY_HOP) delete headers[header];
    delete headers.host;
    delete headers['content-length'];
    if (hostHeader) headers['x-forwarded-host'] = hostHeader;
    headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
    headers['x-forwarded-for'] = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';

    const options = upstreamBase
      ? {
          protocol: upstreamBase.protocol,
          hostname: upstreamBase.hostname,
          port: upstreamBase.port,
          path: `${upstreamBase.basePath}${pathname}`,
          method: req.method,
          headers,
        }
      : { hostname: target, port, path: pathname, method: req.method, headers };

    const upstream = client.request(options, (upstreamRes) => {
      const outHeaders = { ...upstreamRes.headers };
      if (outHeaders['access-control-allow-headers']) {
        outHeaders['access-control-allow-headers'] =
          `${outHeaders['access-control-allow-headers']}, X-Merchant-Id, X-Merchant-Key`;
      }
      res.writeHead(upstreamRes.statusCode || 502, outHeaders);
      upstreamRes.pipe(res);
    });

    upstream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payment gateway unavailable', details: err.message }));
      } else {
        res.end();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  };
}
