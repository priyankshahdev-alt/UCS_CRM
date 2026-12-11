import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import dotenv from 'dotenv';
dotenv.config();

let messaging = null;

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const localCredentials = path.resolve(currentDir, '../../credentials/google.json');

const hasEnvCredentials =
  !!process.env.FIREBASE_PROJECT_ID &&
  !!process.env.FIREBASE_PRIVATE_KEY &&
  !!process.env.FIREBASE_CLIENT_EMAIL;

try {
  if (!getApps().length) {
    let credential = null;

    if (hasEnvCredentials) {
      credential = cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      });
    } else if (fs.existsSync(localCredentials)) {
      // Local/dev convenience: use the service-account JSON that is already in
      // backend/credentials/ when the env vars are not set (the file is
      // gitignored). Production can keep using the three env vars.
      credential = cert(JSON.parse(fs.readFileSync(localCredentials, 'utf8')));
    }

    if (credential) {
      initializeApp({ credential });
      messaging = getMessaging();
    } else {
      console.log(
        'Firebase Admin not configured: set FIREBASE_* env vars or add backend/credentials/google.json',
      );
    }
  } else {
    messaging = getMessaging();
  }
} catch (error) {
  // Firebase is optional in local development; report only when explicitly
  // configured or when a credentials file was found but could not be used.
  if (hasEnvCredentials || fs.existsSync(localCredentials)) {
    console.error('Firebase initialization failed:', error.message);
  }
}

export { messaging };
