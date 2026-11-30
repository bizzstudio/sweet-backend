// scripts/resend-invoice-notes.js
//
// שליחה חוזרת של דף פירוט התעודות לחשבוניות שהפירוט שלהן לא יצא.
// הנמען הוא הכתובת שאליה נשלחה החשבונית. חשבונית שהפירוט שלה כבר נשלח — מדולגת.
//
//   node scripts/resend-invoice-notes.js 2494 2495          תצוגה בלבד
//   node scripts/resend-invoice-notes.js --send 2494 2495   שליחה ללקוחות

const mongoose = require("mongoose");
const { connectDB } = require("../config/db");
const { loadInvoiceNotes } = require("../lib/billing/invoiceNotes");
const { queueInvoiceNotes } = require("../lib/billing/invoiceNotesEmail");
const { isDeliverableEmail } = require("../lib/icount/clients");
const { closeBrowser } = require("../lib/printing/deliveryNotePdf");

const args = process.argv.slice(2);
const send = args.includes("--send");
const docNums = [...new Set(args.filter((a) => /^\d+$/.test(a)))];

(async () => {
  await connectDB();
  const counts = {};
  for (const docNum of docNums) {
    const data = await loadInvoiceNotes(docNum);
    const to = data?.emailedTo;
    let result;
    if (!data) result = "אין תעודות";
    else if (!data.active) result = "בוטלה";
    else if (data.notesEmailedAt) result = "כבר נשלח";
    else if (!isDeliverableEmail(to)) result = "אין כתובת";
    else result = send ? await queueInvoiceNotes(docNum, to) : "לשליחה";
    counts[result] = (counts[result] || 0) + 1;
    console.log(`${docNum} · ${to || "-"} · תעודות ${data?.totals.noteCount ?? 0} · ${result}`);
  }
  console.log(JSON.stringify(counts));
  await closeBrowser();
  await mongoose.disconnect();
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
