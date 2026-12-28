// lib/billing/invoices.js
//
// תצוגת החשבוניות שהופקו.
//
// אין אצלנו ישות "חשבונית" — החשבונית חיה ב-iCount, ומה שיש לנו הוא
// תעודות המשלוח שהיא סגרה. לכן "רשימת החשבוניות" היא תמיד קיבוץ של
// תעודות לפי billing.icountDocNum.
//
// הקיבוץ הזה נדרש בשלושה מקומות (כרטיס לקוח, דוח גבייה, מסך החשבוניות),
// והוא יושב כאן ולא משוכפל — שלוש גרסאות שמחשבות סכום קצת אחרת הן בדיוק
// הדרך שבה מסך אחד מראה חוב ומסך אחר מראה שולם.

const DeliveryNote = require("../../models/DeliveryNote");
const Customer = require("../../models/Customer");
const { dueDateFor } = require("./paymentTerms");
const ledger = require("./ledger");
const { calculateVat } = require("./vat");
const creditNotes = require("./creditNotes");
const { nettedInto } = require("./nettedCredits");
const { shortAllocation } = require("../icount/allocation");

/**
 * @param {object} [opts]
 * @param {string} [opts.customerId]  - סינון ללקוח אחד
 * @param {"paid"|"unpaid"|"overdue"} [opts.status]
 * @param {Date}   [opts.asOf]        - נקודת הזמן לחישוב איחור
 * @param {object} [opts.books]       - הספרים לקריאה (ledger או ledger.real)
 * @returns {Promise<Array>}
 */
/** הסכום ברוטו של תעודה, לפי כללי המע"מ המשותפים (lib/billing/vat). */
const grossOfNote = (note) => calculateVat(note).total;

const listInvoices = async ({ customerId, status, asOf = new Date(), books = ledger } = {}) => {
  // billedQuery ו-normalizeAll הם כל מה שמצב הדמו דורש כאן: השאילתה
  // פונה לכיס הפעיל, והתעודות מגיעות עם billing שכבר מכיל את מצב הדמו.
  // כל השאר בקובץ אינו יודע שיש מצב כזה, וזו הנקודה.
  //
  // books: ברירת המחדל היא הכיס הפעיל. האזור האישי של הלקוח מעביר
  // ledger.real, כדי שלא יראה מסמכי דמו גם כשהמערכת במצב דמו
  const query = books.billedQuery();
  if (customerId) query.customer = customerId;

  // items נדרש לחישוב המע"מ הנכון (שורות פטורות), ולכן נשלף למרות שהוא
  // מייקר את השאילתה. select חלקי על תת-שדות של items אינו שווה את
  // הסיבוך — התעודות הן עשרות שורות, לא אלפים.
  const notes = books.normalizeAll(
    await DeliveryNote.find(query)
      .select("number customer customerSnapshot total subTotal shippingCost discount items billing")
      .lean()
  );

  // קיבוץ לפי לקוח+מסמך. המפתח כולל את הלקוח כי מספרי מסמך ב-iCount
  // ייחודיים לחשבון ולא ללקוח, וצירוף בטעות של שני לקוחות תחת מסמך אחד
  // היה יוצר חוב על שם הלקוח הלא נכון.
  const grouped = new Map();

  for (const note of notes) {
    const docNum = note.billing?.icountDocNum;
    if (!docNum) continue;

    const key = `${note.customer}|${docNum}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        docNum,
        customer: note.customer,
        customerName: note.customerSnapshot?.name || "—",
        customerNumber: note.customerSnapshot?.customerNumber || null,
        billedAt: note.billing.billedAt || null,
        netTotal: 0,
        grossEstimate: 0,
        notes: [],
        // החודש שהחשבונית שייכת לו, לפי התעודות ולא לפי יום ההפקה: חשבונית
        // אוקטובר שהופקה ב-1 בנובמבר היא חשבונית אוקטובר
        billingMonth: null,
        // תשלום נרשם על כל התעודות של החשבונית יחד, ולכן מספיק לקרוא
        // אותו מהראשונה שנתקלים בה
        icountDocUrl: note.billing.icountDocUrl || null,
        // למי נשלחה החשבונית במייל. null = לא נשלחה, וזו התשובה היחידה
        // שיש ל"האם הלקוח קיבל אותה" חודשים אחרי ההפקה.
        emailedTo: note.billing.icountDocEmailedTo || null,
        allocationNumber: shortAllocation(note.billing.icountDocAllocation),
        allocationError: note.billing.icountDocAllocationError || null,
        receiptDocNum: note.billing.receiptDocNum || null,
        receiptDocUrl: note.billing.receiptDocUrl || null,
        receiptEmailedTo: note.billing.receiptEmailedTo || null,
        receiptRemarks: note.billing.receiptRemarks || null,
        paidAt: note.billing.paidAt || null,
        // נסגרה מיתרת הזכות של הלקוח, בלי קבלה
        paidFromBalance: Boolean(note.billing.paidFromBalance),
        // כל הזיכויים שהוצאו מול התעודות של החשבונית הזו
        credits: [],
      });
    }

    const entry = grouped.get(key);
    entry.netTotal = Number((entry.netTotal + (note.total || 0)).toFixed(2));
    entry.grossEstimate = Number((entry.grossEstimate + grossOfNote(note)).toFixed(2));
    entry.notes.push(note.number);
    const noteMonth = note.billing.billingMonth || null;
    if (noteMonth && (!entry.billingMonth || noteMonth > entry.billingMonth)) {
      entry.billingMonth = noteMonth;
    }
    if (note.billing.paidAt && !entry.paidAt) {
      entry.paidAt = note.billing.paidAt;
      entry.paidFromBalance = Boolean(note.billing.paidFromBalance);
      entry.receiptDocNum = note.billing.receiptDocNum || null;
      entry.receiptDocUrl = note.billing.receiptDocUrl || null;
      entry.receiptEmailedTo = note.billing.receiptEmailedTo || null;
      entry.receiptRemarks = note.billing.receiptRemarks || null;
    }

    // התעודה הראשונה בקבוצה עשויה להיות דווקא זו שלא נשמרה בה הכתובת
    // (תעודה ישנה מלפני השדה). מספיקה אחת עם ערך כדי לדעת שהמסמך נשלח.
    if (!entry.emailedTo && note.billing.icountDocEmailedTo) {
      entry.emailedTo = note.billing.icountDocEmailedTo;
    }

    // זיכויים שנוגעים לחשבונית הזו. תעודות רבות חולקות אותו זיכוי,
    // ולכן מסננים כפילויות לפי מספר המסמך.
    for (const credit of note.billing.credits || []) {
      if (credit.originalDocNum !== docNum) continue;
      if (entry.credits.some((c) => c.creditDocNum === credit.creditDocNum)) continue;
      entry.credits.push(credit);
    }
  }

  // זיכויים חלקיים — חשבוניות זיכוי שהופקו מתעודות זיכוי וקושרו לחשבונית.
  // בניגוד לזיכוי מלא הם אינם רשומים על תעודות המשלוח (החשבונית נשארת
  // בתוקף), ולכן נשלפים בנפרד. grossEstimate של החשבונית אינו מופחת: הוא
  // סכום המסמך, והזיכוי הוא מסמך נפרד שמוצג לצידו.
  //
  // כל הלקוחות בשאילתה אחת ולא findById בתוך הלולאה. עם מאות לקוחות
  // הגרסה הקודמת הייתה מאות הלוך-ושוב למסד לכל טעינת מסך.
  //
  // שתי השאילתות אינן תלויות זו בזו, ולכן רצות יחד
  const customerIds = [...new Set([...grouped.values()].map((e) => String(e.customer)))];
  const docNums = [...new Set([...grouped.values()].map((e) => e.docNum))];
  const [partialCredits, netted, customerDocs] = await Promise.all([
    creditNotes.listForInvoices({ docNums, customerId, books }),
    nettedInto({ docNums, customerId, books }),
    Customer.find({ _id: { $in: customerIds } })
      .select("+erp name")
      .lean(),
  ]);
  for (const credit of partialCredits) {
    const entry = grouped.get(`${credit.customer}|${credit.originalDocNum}`);
    if (entry) entry.credits.push(credit);
  }

  // זיכויים שנסגרו בתוך החשבונית הם חלק מהמסמך עצמו, ולכן יורדים מסכומיה —
  // בניגוד לזיכוי חלקי, שהוא מסמך נפרד לצידה.
  for (const [key, credits] of netted) {
    const entry = grouped.get(key);
    if (!entry) continue;
    entry.netTotal = Number((entry.netTotal - credits.reduce((s, c) => s + c.net, 0)).toFixed(2));
    entry.grossEstimate = Number(
      (entry.grossEstimate - credits.reduce((s, c) => s + c.gross, 0)).toFixed(2)
    );
    entry.creditNotes = credits.map((c) => c.number);
  }

  const customerById = new Map(customerDocs.map((c) => [String(c._id), c]));

  const out = [];

  for (const entry of grouped.values()) {
    const customer = customerById.get(String(entry.customer));

    let dueDate = null;
    let termsLabel = null;
    let termsConfirmed = true;

    if (entry.billedAt && customer) {
      const terms = dueDateFor(entry.billedAt, customer);
      dueDate = terms.dueDate;
      termsLabel = terms.label;
      termsConfirmed = terms.confirmed;
    }

    const isPaid = Boolean(entry.paidAt);
    const isOverdue = !isPaid && dueDate && dueDate <= asOf;

    out.push({
      ...entry,
      notes: entry.notes.sort((a, b) => a - b),
      dueDate,
      termsLabel,
      termsConfirmed,
      isPaid,
      isOverdue: Boolean(isOverdue),
      // ימי איחור רק כשיש איחור. מספר שלילי ("עוד 12 יום") שייך לתצוגה,
      // ולא צריך להתחפש לאיחור
      daysLate: isOverdue ? Math.floor((asOf - dueDate) / 86400000) : 0,
    });
  }

  const filtered = out.filter((inv) => {
    if (status === "paid") return inv.isPaid;
    if (status === "unpaid") return !inv.isPaid;
    if (status === "overdue") return inv.isOverdue;
    return true;
  });

  // הכי דחוף למעלה: איחור ארוך קודם, ואחריו החדש ביותר
  return filtered.sort((a, b) => {
    if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
    if (a.daysLate !== b.daysLate) return b.daysLate - a.daysLate;
    return new Date(b.billedAt || 0) - new Date(a.billedAt || 0);
  });
};

module.exports = { listInvoices };
