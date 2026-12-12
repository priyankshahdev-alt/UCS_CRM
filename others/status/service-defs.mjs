// Shared service definitions — used by the dashboard server and the
// auto-pull webhook server so both start services the same way.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const DASHBOARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DASHBOARD_DIR, '..', '..');

// Cloudflared ships as a plain exe (winget installs it under Program Files).
// Resolve it once so the dashboard can spawn it like any other service.
const CLOUDFLARED_CANDIDATES = [
  process.env.CLOUDFLARED_PATH,
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
  'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
].filter(Boolean);
const CLOUDFLARED_EXE = CLOUDFLARED_CANDIDATES.find((p) => {
  try { return fs.existsSync(p); } catch { return false; }
}) || 'cloudflared';

const CLOUDFLARED_TUNNEL = String(process.env.CLOUDFLARED_TUNNEL || 'ucs-server').trim();
const CLOUDFLARED_CONFIG = path.join(os.homedir(), '.cloudflared', 'config.yml');
const cloudflaredArgs = ['tunnel'];
if (fs.existsSync(CLOUDFLARED_CONFIG)) {
  cloudflaredArgs.push('--config', CLOUDFLARED_CONFIG);
}
cloudflaredArgs.push('run', CLOUDFLARED_TUNNEL);

export const SERVICE_DEFS = {
  backend: {
    label: 'Backend',
    port: 5000,
    logPort: 9101,
    cwd: path.join(ROOT, 'backend'),
    cmd: process.execPath,
    args: ['src/index.js'],
  },
  frontend: {
    label: 'Frontend',
    port: 5173,
    logPort: 9102,
    cwd: path.join(ROOT, 'client'),
    cmd: process.execPath,
    args: [path.join(ROOT, 'client', 'node_modules', 'vite', 'bin', 'vite.js'), '--host'],
  },
  youpi: {
    label: 'YouPI Gateway',
    port: 6200,
    logPort: 9105,
    cwd: path.join(ROOT, 'you-backend'),
    cmd: process.execPath,
    args: ['src/server.js'],
  },
  cloudflared: {
    label: 'Cloudflare Tunnel',
    // No local port: the connector dials out to Cloudflare. 0 tells the
    // dashboard not to probe/kill anything by port.
    port: 0,
    logPort: 9106,
    cwd: ROOT,
    cmd: CLOUDFLARED_EXE,
    args: cloudflaredArgs,
    processName: 'cloudflared.exe',
  },
  openwa: {
    label: 'WhatsApp',
    port: 3002,
    logPort: 9103,
    cwd: ROOT,
    cmd: process.execPath,
    args: [path.join(DASHBOARD_DIR, 'whatsapp-run.mjs')],
  },
  webhook: {
    label: 'Webhook',
    port: 9000,
    logPort: 9104,
    cwd: ROOT,
    cmd: process.execPath,
    args: [path.join(DASHBOARD_DIR, 'webhook-server.js')],
  },
};
