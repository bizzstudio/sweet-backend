// scripts/invoice-notes-email-test.js
//
// בדיקת שליחת "פירוט תעודות משלוח" ללקוח אחרי החשבונית. iCount והמייל
// מוחלפים בפונקציות מדומות; ה-PDF נבנה באמת.
//
// ⚠️ רץ רק מול מסד מקומי:
//
//   MONGO_URI=mongodb://127.0.0.1:27099/notes-email-test node scripts/invoice-notes-email-test.js

process.env.ICOUNT_MODE = "live";
delete process.env.BILLING_EMAIL_NOTES;

const mongoose = require("mongoose");

const uri = process.env.MONGO_URI || "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  console.error("❌ הבדיקה רצה רק מול מסד מקומי (MONGO_URI=mongodb://127.0.0.1:...)");
  process.exit(1);
}

const sender = require("../lib/email-sender/sender");
let mails = [];
let mailFails = false;
sender.sendEmailSilent = async (mail) => {
  if (mailFails) throw new Error("SMTP מדומה: נכשל");
  mails.push(mail);
};

const icountDocs = require("../lib/icount/documents");
let seq = 7000;
let emailedTo = "lakoach@example.co.il";
icountDocs.createInvoice = async () => {
  const docNum = String(++seq);
  return {
    doctype: "invoice", docNum, url: `https://mock/${docNum}`, emailedTo,
    allocationNumber: "20261201114006783335321277",
  };
};
icountDocs.createCreditNote = async () => {
  const docNum = String(++seq);
  return { doctype: "refund", docNum, url: `https://mock/${docNum}`, emailedTo: null };
};

const DeliveryNote = require("../models/DeliveryNote");
const Customer = require("../models/Customer");
const monthlyBilling = require("../lib/billing/monthlyBilling");
const { queueInvoiceNotes, timing } = require("../lib/billing/invoiceNotesEmail");
timing.paceMs = 0;
timing.retryMs = [1, 1];
const { closeBrowser } = require("../lib/printing/deliveryNotePdf");
const controller = require("../controller/billingController");

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const call = async (handler, { params, body } = {}) => {
  const out = { status: 200 };
  const res = {
    status(code) { out.status = code; return res; },
    send(data) { out.data = data; return res; },
  };
  await handler({ params: params || {}, body, query: {}, user: {} }, res);
  return out;
};

let noteNumber = 100;
const setup = async (count, billing = {}) => {
  const { insertedId: customer } = await Customer.collection.insertOne({
    name: "פתאל מודיעין", email: `c${noteNumber}@example.co.il`, billing,
  });
  const ids = [];
  for (let i = 0; i < count; i++) {
    const { insertedId } = await DeliveryNote.collection.insertOne({
      number: noteNumber++, customer, customerSnapshot: { name: "פתאל מודיעין", customerNumber: "722" },
      items: [{ name: "חלב", quantity: 1, unitPrice: 100, lineTotal: 100, isVatFree: false, categoryName: "מזון" }],
      subTotal: 100, total: 100, discount: 0, shippingCost: 0, notes: i ? "" : "כיבוד <קומה 2>",
      issuedAt: new Date("2026-10-15T10:00:00Z"), billing: { status: "open", billingMonth: "2026-10" },
    });
    ids.push(String(insertedId));
  }
  return { customer: String(customer), ids };
};
// ממתין לסוף התור: הבטחה שנכנסת אחרונה מסתיימת אחרונה (חשבונית שאינה קיימת — נרשמת ללוג בלבד)
const drain = () => queueInvoiceNotes("0", "x@example.co.il");

(async () => {
  await mongoose.connect(uri);
  await mongoose.connection.dropDatabase();

  console.log("\n── סגירת חודש");
  const a = await setup(60);
  const closed = await monthlyBilling.closeMonth({ month: "2026-10", customerId: a.customer });
  check("ההפקה לא ממתינה למייל", closed.invoicesCreated === 1 && mails.length === 0);
  await drain();
  const doc = String(seq);
  check("מייל אחד, לכתובת של החשבונית", mails.length === 1 && mails[0].to === emailedTo, JSON.stringify(mails.map((m) => m.to)));
  check("מצורף PDF", mails[0]?.attachments?.[0]?.content.slice(0, 4).toString() === "%PDF");
  check("מספר החשבונית בנושא", mails[0]?.subject.includes(doc));
  check("נרשם על כל התעודות", (await DeliveryNote.countDocuments({ "billing.notesEmailedTo": emailedTo })) === 60);

  console.log("\n── מתי לא נשלח");
  const quiet = async (name, fn) => {
    mails = [];
    await fn();
    await drain();
    check(name, mails.length === 0);
  };
  await quiet("חשבונית מפורטת", async () => {
    const c = await setup(1);
    await monthlyBilling.billNotesNow({ customerId: c.customer, noteIds: c.ids, detailed: true });
  });
  await quiet("חיוב מיידי (perDelivery)", async () => {
    const c = await setup(1, { mode: "perDelivery" });
    await monthlyBilling.billNoteImmediately(c.ids[0]);
  });
  emailedTo = null;
  await quiet("החשבונית עצמה לא נשלחה", async () => {
    const c = await setup(1);
    await monthlyBilling.billNotesNow({ customerId: c.customer, noteIds: c.ids });
  });
  emailedTo = "lakoach@example.co.il";
  process.env.BILLING_EMAIL_NOTES = "false";
  await quiet("BILLING_EMAIL_NOTES=false", async () => {
    const c = await setup(1);
    await monthlyBilling.billNotesNow({ customerId: c.customer, noteIds: c.ids });
  });
  delete process.env.BILLING_EMAIL_NOTES;

  console.log("\n── תקלת מייל");
  mails = [];
  mailFails = true;
  const b = await setup(2);
  await monthlyBilling.billNotesNow({ customerId: b.customer, noteIds: b.ids });
  const failedDoc = String(seq);
  await drain();
  check("החיוב עומד", (await DeliveryNote.countDocuments({ "billing.icountDocNum": failedDoc, "billing.status": "billed" })) === 2);
  check("לא נרשם כנשלח", (await DeliveryNote.countDocuments({ "billing.icountDocNum": failedDoc, "billing.notesEmailedTo": { $exists: true } })) === 0);
  const manual = (docnum, to) => call(controller.emailInvoiceNotesDoc, { params: { docnum }, body: { to } });
  check("שליחה ידנית מחזירה 500", (await manual(failedDoc, "a@b.co")).status === 500);
  mailFails = false;

  console.log("\n── שליחה ידנית");
  const info = (await call(controller.getInvoiceNotes, { params: { docnum: failedDoc } })).data;
  check("המסך מקבל 9 ספרות של מספר ההקצאה", info.allocationNumber === "335321277", String(info.allocationNumber));
  check("המספר מודפס ב-PDF", require("../lib/printing/invoiceNotesPdf").renderInvoiceNotesHtml(info, { name: "x" }).includes("335321277"));
  check("רשימת החשבוניות מציגה אותו", (await require("../lib/billing/invoices").listInvoices()).some((i) => i.allocationNumber === "335321277"));
  check("המסך מקבל את כתובת החשבונית", info.emailedTo === emailedTo && info.active && !info.notesEmailedAt);
  const sent = await manual(failedDoc, " A@B.co‏ ");
  check("תווים סמויים ורווחים מנוקים", sent.status === 200 && mails[0]?.to === "a@b.co", JSON.stringify(sent));
  for (const bad of ["", "abc", "erp-1@import.local", "a@b.co,c@d.co", "x,c@d.co", undefined, { $gt: "" }]) {
    const before = mails.length;
    const r = await manual(failedDoc, bad);
    check(`נדחית: ${JSON.stringify(bad)}`, r.status === 400 && mails.length === before, `${r.status}`);
  }
  check("חשבונית לא קיימת — 404", (await manual("424242", "a@b.co")).status === 404);

  console.log("\n── ביטול חשבונית");
  await monthlyBilling.creditInvoice({ icountDocNum: failedDoc, reason: "בדיקה" });
  check("ביטול מנקה את מספר ההקצאה", (await DeliveryNote.countDocuments({ customer: b.customer, "billing.icountDocAllocation": { $type: "string" } })) === 0);
  check("ביטול מנקה את רישום השליחה", (await DeliveryNote.countDocuments({ customer: b.customer, "billing.notesEmailedTo": { $exists: true } })) === 0);
  await monthlyBilling.creditInvoice({ icountDocNum: doc, reason: "בדיקה", reopenNotes: false });
  const cancelled = await manual(doc, "a@b.co");
  check("חשבונית שזוכתה לא נשלחת", [404, 409].includes(cancelled.status), `${cancelled.status}`);

  await mongoose.connection.dropDatabase();
  await closeBrowser();
  await mongoose.disconnect();
  console.log(`\n${pass} עברו · ${fail} נכשלו`);
  process.exit(fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
