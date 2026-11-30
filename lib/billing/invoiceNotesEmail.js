// lib/billing/invoiceNotesEmail.js
//
// שליחת דף "פירוט תעודות משלוח" ללקוח, אחרי שהחשבונית נשלחה לו.
//
// החשבונית עצמה נשלחת מ-iCount (doc/email), ושם אי אפשר לצרף קובץ נוסף.
// בסגירת החודש היא מרוכזת, ולכן בלי הדף הזה ללקוח אין שום דרך לדעת אילו
// תעודות היא סוגרת (תלונת פתאל מודיעין, 30/11/2026).
//
// כיבוי השליחה האוטומטית: BILLING_EMAIL_NOTES=false. השליחה הידנית מהמסך נשארת.

const DeliveryNote = require("../../models/DeliveryNote");
const ledger = require("./ledger");
const { isDemoMode } = require("../icount/mode");
const { loadInvoiceNotes } = require("./invoiceNotes");
const { generateInvoiceNotesPdf } = require("../printing/invoiceNotesPdf");
const { sendEmailSilent } = require("../email-sender/sender");

const fail = (message, status) => Object.assign(new Error(message), { status });

/** שולח את דף הפירוט ורושם על התעודות לאן ומתי. זורק בכשלון. */
const sendInvoiceNotes = async (docNum, to) => {
  // בדמו לא יוצא שום מייל ללקוח (כמו baseDoc ב-icount/documents)
  if (isDemoMode()) throw fail("במצב דמו לא נשלחים מיילים ללקוחות", 409);

  const data = await loadInvoiceNotes(docNum);
  if (!data) throw fail(`לא נמצאו תעודות לחשבונית ${docNum}`, 404);
  if (!data.active) throw fail(`חשבונית ${docNum} בוטלה — הפירוט שלה לא נשלח`, 409);

  const { buffer, companyName } = await generateInvoiceNotesPdf(data);

  await sendEmailSilent({
    from: companyName
      ? { name: companyName, address: process.env.EMAIL_USER }
      : process.env.EMAIL_USER,
    to,
    subject: `פירוט תעודות משלוח לחשבונית ${docNum}`,
    // בלי מספרים בגוף: התיבה ששולחת נסרקת להזמנות, ותשובה של לקוח שמצטטת
    // מספר הייתה נראית כמו הזמנה שלא נקראה. המספר בנושא ובקובץ.
    html: `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px">
      <p>שלום,</p>
      <p>מצורף פירוט תעודות המשלוח שנכללו בחשבונית.</p>
    </div>`,
    attachments: [
      { filename: `invoice-${docNum}-delivery-notes.pdf`, content: buffer, contentType: "application/pdf" },
    ],
  });

  const notesEmailedAt = new Date();
  try {
    await DeliveryNote.updateMany(
      { [ledger.f("icountDocNum")]: docNum, [ledger.f("status")]: "billed" },
      { $set: { [ledger.f("notesEmailedTo")]: to, [ledger.f("notesEmailedAt")]: notesEmailedAt } }
    );
  } catch (err) {
    // המייל כבר יצא; שגיאה כאן הייתה גורמת לשליחה כפולה
    console.error(`[billing] פירוט חשבונית ${docNum} נשלח אך הרישום נכשל: ${err.message}`);
  }
  return { notesEmailedTo: to, notesEmailedAt };
};

const autoNotesEnabled = () =>
  String(process.env.BILLING_EMAIL_NOTES ?? "true").toLowerCase() !== "false";

// אחד בכל פעם: סגירת חודש מפיקה עשרות חשבוניות, ו-PDF מקבילי לכל אחת
// היה פותח עשרות דפים ב-Chromium ומציף את שרת הדואר
let chain = Promise.resolve();

/** תור ברקע. לעולם לא זורק; כשלון נרשם בלוג והדף ניתן לשליחה מהמסך. */
const queueInvoiceNotes = (docNum, to) => {
  if (!autoNotesEnabled()) return chain;
  chain = chain.then(async () => {
    try {
      await sendInvoiceNotes(docNum, to);
      console.log(`[billing] פירוט חשבונית ${docNum} → ${to}`);
    } catch (err) {
      console.error(`[billing] ⚠️ פירוט חשבונית ${docNum} לא נשלח אל ${to}: ${err.message}`);
    }
  });
  return chain;
};

module.exports = { sendInvoiceNotes, queueInvoiceNotes };
