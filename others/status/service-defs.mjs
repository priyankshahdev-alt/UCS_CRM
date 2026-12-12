// Shared service definitions — used by the dashboard server and the
// auto-pull webhook server so both start services the same way.
import path from 'path';
import { fileURLToPath } from 'url';

const DASHBOARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DASHBOARD_DIR, '..', '..');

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
