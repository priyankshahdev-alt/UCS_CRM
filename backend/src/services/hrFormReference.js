// A submission reference that is unique by construction: the BIGSERIAL id is
// unique, and the year is only cosmetic. Format: UCS/HR/2026/0008.
export function referenceNumber(consent) {
  const id = Number(consent?.id);
  if (!Number.isFinite(id) || id <= 0) return '';
  const date = new Date(consent?.accepted_at || Date.now());
  const year = Number.isNaN(date.getTime()) ? new Date().getFullYear() : date.getFullYear();
  return `UCS/HR/${year}/${String(id).padStart(4, '0')}`;
}
