import { useEffect, useMemo } from 'react';
import HrFormPrintDocument from './components/forms/HrFormPrintDocument';

function decodePayload(raw) {
  try {
    const normal = String(raw || '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = normal + '='.repeat((4 - (normal.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/**
 * Standalone seven-page volunteer pack used only for server-side PDF printing.
 * The backend opens this page, injects the form data as window.__HR_FORM_DATA__
 * (so photos/signatures can be data URLs without hitting URL-length limits),
 * waits for window.__hrFormReady, and prints the page to PDF.
 */
export default function HrFormPrintPage() {
  const payload = useMemo(() => {
    if (typeof window !== 'undefined' && window.__HR_FORM_DATA__) {
      return window.__HR_FORM_DATA__;
    }
    return decodePayload(new URLSearchParams(window.location.search).get('data'));
  }, []);

  useEffect(() => {
    let cancelled = false;
    const markReady = async () => {
      try {
        await document.fonts?.ready;
      } catch {
        // font loading is best-effort
      }
      const images = Array.from(document.images);
      await Promise.all(
        images.map(
          (img) =>
            new Promise((resolve) => {
              if (img.complete) return resolve(null);
              img.addEventListener('load', () => resolve(null), { once: true });
              img.addEventListener('error', () => resolve(null), { once: true });
            }),
        ),
      );
      if (!cancelled) window.__hrFormReady = true;
    };
    void markReady();
    return () => {
      cancelled = true;
    };
  }, [payload]);

  if (!payload?.personal) {
    return <div style={{ padding: 40, fontFamily: 'Arial, sans-serif' }}>Form data missing.</div>;
  }

  return <HrFormPrintDocument data={payload} />;
}
