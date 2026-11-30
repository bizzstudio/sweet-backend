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
const { sendEmailSilent, createBulkTransport } = require("../email-sender/sender");

const fail = (message, status) => Object.assign(new Error(message), { status });

/** שולח את דף הפירוט ורושם על התעודות לאן ומתי. זורק בכשלון. */
const sendInvoiceNotes = async (docNum, to, transporter) => {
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
  }, transporter);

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

// קצב השליחה וההמתנות בין ניסיונות. Gmail חוסם התחברויות לכמה דקות ומעלה
const timing = {
  paceMs: 3000,
  retryMs: [2, 5, 15, 30, 60].map((minutes) => minutes * 60 * 1000),
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// רק דחייה מפורשת של השרת (4xx, כולל 454 של Gmail): אז ברור שהמייל לא התקבל.
// ניתוק אינו כאן — nodemailer מסמן CONN גם ניתוק אחרי שהמייל כבר נמסר,
// וניסיון חוזר היה שולח ללקוח פעמיים.
const isTemporary = (err) => err.responseCode >= 400 && err.responseCode < 500;

// אחד בכל פעם: סגירת חודש מפיקה עשרות חשבוניות, ו-PDF מקבילי לכל אחת
// היה פותח עשרות דפים ב-Chromium ומציף את שרת הדואר
let chain = Promise.resolve();
let waiting = 0;
let transporter = null;

const sendWithRetry = async (docNum, to) => {
  for (let attempt = 0; ; attempt++) {
    try {
      // ההמתנה בתור יכולה להימשך, ובינתיים אפשר לשלוח ידנית מהמסך
      if ((await loadInvoiceNotes(docNum))?.notesEmailedAt) {
        console.log(`[billing] פירוט חשבונית ${docNum} כבר נשלח — לא נשלח שוב`);
        return "skipped";
      }
      transporter = transporter || createBulkTransport();
      await sendInvoiceNotes(docNum, to, transporter);
      console.log(`[billing] פירוט חשבונית ${docNum} → ${to}`);
      await sleep(timing.paceMs);
      return "sent";
    } catch (err) {
      const delay = timing.retryMs[attempt];
      if (!isTemporary(err) || delay === undefined) {
        console.error(`[billing] ⚠️ פירוט חשבונית ${docNum} לא נשלח אל ${to}: ${err.message}`);
        return "failed";
      }
      console.warn(
        `[billing] פירוט חשבונית ${docNum} נדחה זמנית (${err.message}) — ניסיון נוסף בעוד ${delay / 60000} דקות`
      );
      await sleep(delay);
    }
  }
};

/**
 * תור ברקע. לעולם לא זורק; כשלון נרשם בלוג והדף ניתן לשליחה מהמסך.
 * @returns {Promise<"sent"|"skipped"|"failed"|undefined>}
 */
const queueInvoiceNotes = (docNum, to) => {
  if (!autoNotesEnabled()) return chain;
  waiting++;
  chain = chain.then(async () => {
    try {
      return await sendWithRetry(docNum, to);
    } finally {
      waiting--;
      if (!waiting && transporter) {
        transporter.close();
        transporter = null;
      }
    }
  });
  return chain;
};

module.exports = { sendInvoiceNotes, queueInvoiceNotes, timing };
