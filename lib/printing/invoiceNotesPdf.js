// lib/printing/invoiceNotesPdf.js
//
// "פירוט תעודות משלוח לחשבונית" כ-PDF, לשליחה ללקוח.
//
// ⚠️ אותה פריסה כמו sweet-admin/src/pages/InvoiceNotesSummary.jsx. שינוי שם
//    צריך להגיע גם לכאן (ראה deliveryNotePdf.js — למה זה לא קוד משותף).

const { htmlToPdf, loadCompany, esc, money } = require("./deliveryNotePdf");

const TZ = { timeZone: "Asia/Jerusalem" };
const day = (d) => (d ? new Date(d).toLocaleDateString("he-IL", TZ) : "");
const dayAndTime = (d) =>
  d ? `${day(d)} ${new Date(d).toLocaleTimeString("he-IL", { ...TZ, hour12: false })}` : "—";

const row = (number, remark, issuedAt, amount) => `
  <tr>
    <td class="num">${esc(number)}</td>
    <td class="remark">${esc(String(remark || "").trim())}</td>
    <td class="ltr">${esc(dayAndTime(issuedAt))}</td>
    <td class="ltr">${money(amount)}</td>
  </tr>`;

const renderInvoiceNotesHtml = (data, company) => {
  const { totals } = data;
  const headline = [
    `פירוט תעודות משלוח לחשבונית ${data.docNum}`,
    day(data.billedAt),
    data.customerSnapshot?.name,
    data.customerSnapshot?.customerNumber,
    `סך ללא מעמ: ${money(totals.net)} ₪`,
  ]
    .filter(Boolean)
    .join(" - ");

  const explain =
    totals.shipping > 0 || totals.discount > 0
      ? `<p class="xs">הסכום כולל: מוצרים ${money(totals.itemsTotal)} ₪${
          totals.shipping > 0 ? ` · משלוח ${money(totals.shipping)} ₪` : ""
        }${totals.discount > 0 ? ` · הנחה ${money(totals.discount)} ₪` : ""}${
          totals.creditTotal > 0 ? ` · זיכויים ${money(totals.creditTotal)} ₪` : ""
        }</p>`
      : "";

  return `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 14mm 12mm; }
  body { margin: 0; color: #111827; font-size: 12px;
    font-family: "Noto Sans Hebrew", "Noto Sans", "David CLM", "DejaVu Sans", "Arial Hebrew", Arial, sans-serif; }
  h1 { font-size: 20px; margin: 0 0 14px; }
  p { margin: 3px 0; }
  .u { text-decoration: underline; }
  .xs { font-size: 10px; color: #4b5563; margin-top: 10px; }
  table { width: 100%; border-collapse: collapse; margin-top: 16px; }
  th, td { border: 1px solid #9ca3af; padding: 4px 8px; text-align: right; vertical-align: top; }
  th { font-weight: 400; background: #f3f4f6; white-space: nowrap; }
  tr { page-break-inside: avoid; }
  .num, .ltr { white-space: nowrap; }
  td.ltr { direction: ltr; text-align: right; }
  .remark { width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; }
  .sum { font-weight: 700; margin-top: 12px; }
</style></head><body>
  <p>בס"ד</p>
  <h1>${esc(company.name)}</h1>
  ${company.vatNumber ? `<p class="u">עוסק מורשה: ${esc(company.vatNumber)}</p>` : ""}
  <p class="u">${esc(headline)}</p>
  ${data.allocationNumber ? `<p class="sum">מספר הקצאה לחשבונית: ${esc(data.allocationNumber)}</p>` : ""}
  <table>
    <thead><tr><th>מספר תעודה</th><th>הערה</th><th>תאריך</th><th>סכום ללא מעמ</th></tr></thead>
    <tbody>
      ${data.notes.map((n) => row(n.number, n.notes, n.issuedAt, n.total ?? n.netTotal)).join("")}
      ${(data.creditNotes || [])
        .map((c) => row(c.number, `זיכוי: ${c.notes || ""}`, c.issuedAt, -c.total))
        .join("")}
    </tbody>
  </table>
  ${explain}
  <p class="sum">סך ללא מעמ: ${money(totals.net)} ₪</p>
</body></html>`;
};

/** @returns {Promise<{buffer: Buffer, companyName: string}>} */
const generateInvoiceNotesPdf = async (data) => {
  const company = await loadCompany();
  const buffer = await htmlToPdf(
    renderInvoiceNotesHtml(data, company),
    `פירוט חשבונית ${data.docNum}`
  );
  return { buffer, companyName: company.name };
};

module.exports = { generateInvoiceNotesPdf, renderInvoiceNotesHtml };
