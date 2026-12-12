import WelcomeLetter from './WelcomeLetter';
import Template1 from './Template1';
import Template2 from './Template2';
import Template3 from './Template3';
import Template4 from './Template4';
import Template5 from './Template5';
import Template6 from './Template6';

/**
 * The seven-page volunteer pack that HR prints from the panel's "Print All
 * Forms" action. The server-side PDF renderer opens this component through
 * /hr-form-print so the emailed PDF is the same document, not a summary.
 *
 * Page order:
 *   1. Welcome letter
 *   2. Volunteer joining form
 *   3-7. Agreement / declaration / undertaking pages
 */
export default function HrFormPrintDocument({ data }) {
  return (
    <div className="hr-print-root">
      <style>{`
        @page { size: A4; margin: 0; }
        html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
        .hr-print-root { margin: 0; padding: 0; }
        .hr-print-root .print-page { margin: 0 !important; padding: 0 !important; }
        .hr-print-root .print-page + .print-page {
          break-before: page;
          page-break-before: always;
        }
        .hr-print-root .wl,
        .hr-print-root .t1,
        .hr-print-root .t2,
        .hr-print-root .t4,
        .hr-print-root .t5,
        .hr-print-root .t6 {
          margin: 0 auto !important;
          height: 297mm !important;
          overflow: hidden !important;
          break-inside: avoid;
          page-break-inside: avoid;
        }
      `}</style>

      <WelcomeLetter
        personal={data.personal}
        ngoName={data.ngoName}
        ngoCode={data.ngoCode}
        mode="full"
        reference={data.reference}
      />
      <Template1
        personal={data.personal}
        education={data.education}
        family={data.family || []}
        organizations={data.organizations || []}
        photo_url={data.photo_url || ''}
      />
      <Template2 />
      <Template3
        personal={data.personal}
        declarationDate={data.declarationDate}
        place={data.place}
      />
      <Template4 personal={data.personal} signatureUrl={data.signature_url || ''} />
      <Template5
        personal={data.personal}
        declarationDate={data.declarationDate}
        place={data.place}
        signatureUrl={data.signature_url || ''}
        signatureDate={data.signature_signed_at || null}
      />
      <Template6
        personal={data.personal}
        declarationDate={data.declarationDate}
        place={data.place}
        signatureUrl={data.signature_url || ''}
      />
    </div>
  );
}
