// בדיקת בקשת מספר הקצאה לחשבונית מעורבת. בלי מסד ובלי iCount.
// הרצה: node scripts/allocation-test.js
process.env.ICOUNT_MODE = "live";
const p = require.resolve("../lib/icount/client");
require(p);
let calls = [], info = {}, answer, infoAfter;
require.cache[p].exports.call = async (endpoint, params) => {
  calls.push(endpoint);
  if (endpoint === "doc/create") return { docnum: "1", doc_url: "u" };
  if (endpoint === "doc/email") return { email_status: { [params.email_to]: true } };
  if (endpoint === "doc/info") {
    if (info instanceof Error) throw info;
    return { doc_info: calls.includes("israel_invoice/invoice_reference_number") ? infoAfter || info : info };
  }
  if (answer === "hang") return new Promise(() => {});
  if (answer instanceof Error) throw answer;
  return { invoice_reference_number: answer };
};
const cp = require.resolve("../lib/icount/clients");
require(cp);
require.cache[cp].exports.ensureClientForDocument = async () => ({ clientId: "9", email: "a@b.co.il" });
const { createInvoice } = require("../lib/icount/documents");

const REQ = "israel_invoice/invoice_reference_number";
const line = (unitPrice, isVatFree) => ({ name: "x", quantity: 1, unitPrice, isVatFree });
// 2471 האמיתית
const MIXED = [line(4815.19, false), line(1207.88, true), line(-42.5, false)];
const INFO = { afterdiscount: "5980.57", totalvat: "859.08", vat_id: "520044041", invoice_reference_number: "" };
const OK = { approved: true, confirmation_number: "20261201114006783335321277" };
let bad = 0;
const check = (n, c) => { console.log(`${c ? "✅" : "❌"} ${n}`); if (!c) bad++; };
const run = async (items, o = {}) => {
  calls = []; info = o.info || INFO; answer = o.answer || OK; infoAfter = o.after;
  return createInvoice({ customerId: "c", items, discount: o.discount });
};
(async () => {
  let d = await run(MIXED);
  check("מעורבת מעל הסף — מתבקש מספר", d.allocationNumber === OK.confirmation_number);
  check("הבקשה לפני המייל", calls.indexOf(REQ) > 0 && calls.indexOf(REQ) < calls.indexOf("doc/email"));
  d = await run([line(4000, false), line(900, true)]);
  check("מתחת לסף — אין פנייה נוספת", calls.length === 2 && d.allocationNumber === null);
  await run([line(6000, true)]);
  check("כולה פטורה — אין פנייה", calls.length === 2);
  await run([line(6000, false)]);
  check("כולה חייבת — iCount מבקש לבד", calls.length === 2);
  await run([line(9000, false), line(500, true)], { info: { afterdiscount: "9500", totalvat: "1620" } });
  check('מע"מ 900+ — לא מבקשים במקביל', !calls.includes(REQ));
  await run(MIXED, { info: { afterdiscount: "5000", totalvat: "700" } });
  check("בדיוק 5,000 — לא מבקשים", !calls.includes(REQ));
  await run(MIXED, { discount: 1200 });
  check("הנחה שמורידה מתחת לסף", calls.length === 2);
  d = await run(MIXED, { info: { ...INFO, invoice_reference_number: "777" } });
  check("כבר יש מספר — לא מבקשים שוב", d.allocationNumber === "777" && !calls.includes(REQ));
  d = await run(MIXED, { answer: { approved: false } });
  check("סירוב — שגיאה, החשבונית והמייל יוצאים", d.allocationError && d.docNum === "1" && d.emailedTo === "a@b.co.il");
  d = await run(MIXED, { answer: new Error("timeout") });
  check("נפילה — לא זורק", Boolean(d.allocationError) && d.docNum === "1");
  d = await run(MIXED, { answer: new Error("timeout"), after: { ...INFO, invoice_reference_number: "888" } });
  check("תשובה שאבדה — המספר נקרא מהמסמך", d.allocationNumber === "888" && !d.allocationError);
  d = await run(MIXED, { info: new Error("down") });
  check("doc/info נפל — לא זורק", Boolean(d.allocationError) && d.emailedTo);
  d = await run(MIXED, { info: { ...INFO, vat_id: "" } });
  check("בלי ח.פ — אין בקשה, יש הסבר", !calls.includes(REQ) && Boolean(d.allocationError));
  require("../lib/icount/allocation").timing.maxMs = 50;
  d = await run(MIXED, { answer: "hang" });
  check("תקיעה — נחתכת, והחשבונית והמייל יוצאים", Boolean(d.allocationError) && d.emailedTo === "a@b.co.il");
  process.env.BILLING_ALLOCATION = "false";
  await run(MIXED);
  check("מתג כיבוי", calls.length === 2);
  process.exit(bad ? 1 : 0);
})();
