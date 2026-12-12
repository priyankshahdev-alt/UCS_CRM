// In-memory log host for one service.
//
// Runs the service, keeps its stdout/stderr in a ring buffer in RAM, and
// serves the buffer at http://127.0.0.1:<logPort>/log. Nothing is written to
// disk, so the dashboard terminals are the only place logs exist.
import http from 'http';
import { spawn } from 'child_process';
import { SERVICE_DEFS } from './service-defs.mjs';

const name = process.argv[2];
const def = SERVICE_DEFS[name];
if (!def) {
  console.error('log-host: unknown service "' + name + '"');
  process.exit(1);
}

const MAX_LINES = 500;
const lines = [];

function add(text) {
  const clean = String(text).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
  for (const line of clean.split('\n')) {
    if (!line.trim()) continue;
    lines.push(line);
  }
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
}

function sink() {
  let buf = '';
  return (chunk) => {
    buf += chunk.toString();
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const p of parts) add(p);
    // Don't let a very long partial line grow forever.
    if (buf.length > 8000) { add(buf); buf = ''; }
  };
}

add('=== ' + new Date().toISOString() + ' starting ' + name + ' ===');

function startChild() {
  const child = spawn(def.cmd, def.args, {
    cwd: def.cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', sink());
  child.stderr.on('data', sink());
  child.on('error', (e) => add('[log-host] failed to start: ' + e.message));
  child.on('exit', (code, signal) => {
    add('[log-host] ' + name + ' exited (' + (signal || code) + ')');
    // Long-running infrastructure must survive crashes: the payment gateway
    // and the public tunnel. Other services keep the old behaviour: if they
    // exit, they stay exited until someone starts them.
    if (name === 'youpi' || name === 'cloudflared') {
      add('[log-host] ' + name + ' restarting in 15s...');
      setTimeout(startChild, 15000);
    }
  });
}
startChild();
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/log')) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ok: true, service: name, file: name + ' (memory)', lines }));
    return;
  }
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(404);
  res.end();
});

server.on('error', (e) => {
  // Port busy (another host for this service) — just exit; the dashboard
  // will have killed the old host before starting this one.
  console.error('log-host: ' + e.message);
  process.exit(1);
});

server.listen(def.logPort, '127.0.0.1');
