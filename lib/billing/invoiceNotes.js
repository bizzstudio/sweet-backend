// lib/billing/invoiceNotes.js
//
// התעודות שחשבונית סגרה — המקור היחיד לנספח "פירוט תעודות משלוח לחשבונית":
// המסך באדמין, מסך התיקון וה-PDF שנשלח ללקוח במייל.

const DeliveryNote = require("../../models/DeliveryNote");
const ledger = require("./ledger");
const { nettedInto } = require("./nettedCredits");
const { shortAllocation } = require("../icount/allocation");

/** @returns {Promise<object|null>} null = אין תעודות לחשבונית הזו */
const loadInvoiceNotes = async (docNum, { withItems = false } = {}) => {
  const notes = ledger.normalizeAll(
    await DeliveryNote.find({ [ledger.f("icountDocNum")]: docNum })
      .select(
        "number kind orderNumber manualReference issuedAt items subTotal shippingCost discount customerDiscount discountPercent total customer customerSnapshot notes billing"
      )
      .sort({ number: 1 })
      .lean()
  );

  if (!notes.length) {
    return null;
  }

  const paidNote = notes.find((n) => n.billing?.paidAt);
  const round = (n) => Number((Number(n) || 0).toFixed(2));
  const itemsTotal = notes.reduce(
    (sum, n) => sum + (n.items || []).reduce((s, i) => s + (Number(i.lineTotal) || 0), 0),
    0
  );
  const shipping = notes.reduce((s, n) => s + (Number(n.shippingCost) || 0), 0);
  const discount = notes.reduce((s, n) => s + (Number(n.discount) || 0), 0);
  // תעודות הזיכוי שנסגרו בחשבונית. הן נפרדות מ-notes: למסך התיקון אלו
  // אינן תעודות לעריכה, ובנספח הן שורות במינוס
  const netted = await nettedInto({
    docNums: [docNum],
    customerId: notes[0].customer,
  });
  const credits = netted.get(`${notes[0].customer}|${docNum}`) || [];
  const creditTotal = credits.reduce((s, c) => s + c.net, 0);

  return {
    docNum,
    docUrl: notes[0].billing?.icountDocUrl || null,
    billedAt: notes[0].billing?.billedAt || null,
    // false = החשבונית זוכתה ונשארה רשומה על תעודות מבוטלות
    active: notes.some((n) => n.billing?.status === "billed"),
    // לאן נשלחה החשבונית, ולאן נשלח דף הפירוט עצמו (אם נשלח)
    emailedTo: notes.find((n) => n.billing?.icountDocEmailedTo)?.billing.icountDocEmailedTo || null,
    allocationNumber: shortAllocation(
      notes.find((n) => n.billing?.icountDocAllocation)?.billing.icountDocAllocation
    ),
    notesEmailedTo: notes[0].billing?.notesEmailedTo || null,
    notesEmailedAt: notes[0].billing?.notesEmailedAt || null,
    // מצב התשלום. מסך התיקון חייב אותו: זיכוי מנתק את הקבלה מהחשבונית,
    // וזו אזהרה שצריכה להופיע לפני הלחיצה ולא כשגיאה אחריה.
    //
    // מכל התעודות ולא מהראשונה: סימון התשלום נעשה ב-updateMany על כל
    // התעודות של החשבונית, אבל כשלון חלקי שם מותר במפורש (הקבלה כבר
    // הופקה ואי אפשר לבטלה). בדיקה על הראשונה בלבד הייתה מחמיצה מצב
    // מעורב — והשרת, שבודק את כולן, היה דוחה את התיקון בלי שהמסך
    // הציג את תיבת האישור שמאפשרת להמשיך.
    paidAt: paidNote?.billing?.paidAt || null,
    receiptDocNum: paidNote?.billing?.receiptDocNum || null,
    customer: notes[0].customer,
    customerSnapshot: notes[0].customerSnapshot || null,
    notes: notes.map((n) => ({
      _id: n._id,
      number: n.number,
      kind: n.kind || "auto",
      orderNumber: n.orderNumber || null,
      manualReference: n.manualReference || null,
      issuedAt: n.issuedAt,
      billingMonth: n.billing?.billingMonth || null,
      itemCount: (n.items || []).length,
      // סכום השורות, כלומר בדיוק מה שנכנס לחשבונית מהתעודה הזו
      netTotal: round((n.items || []).reduce((s, i) => s + (Number(i.lineTotal) || 0), 0)),
      shippingCost: round(n.shippingCost),
      discount: round(n.discount),
      // הסכום שמודפס על התעודה עצמה ("סה"כ לפני מע"מ"). זה המספר
      // שהלקוח מצליב מולו, ולכן הוא זה שמופיע בטבלה
      total: round(n.total),
      // ההערה שנכתבה על התעודה ("פירות קומה 3"). בנספח היא העמודה שהמנהלת
      // מזהה לפיה כל תעודה (בקשה 28/10/2026), ולכן היא חוזרת תמיד ולא רק
      // עם ?items=1. על חשבונית החודש עצמה ההערות כבר לא מודפסות (28/10/2026),
      // ולכן הנספח הוא המקום היחיד שבו הן מופיעות
      notes: n.notes || "",
      ...(withItems
        ? {
            items: n.items || [],
            // ההנחה הקבועה של הלקוח, בנפרד מההנחה שהוקלדה. המסך חייב
            // את ההפרדה כדי לא להחזיר לשרת את ההנחה האוטומטית כאילו
            // הוקלדה ביד — היא הייתה מתווספת שוב על עצמה
            customerDiscount: round(n.customerDiscount),
            discountPercent: Number(n.discountPercent) || 0,
            // מצב החיוב של התעודה. חשבונית שכבר זוכתה בלי פתיחה מחדש
            // משאירה את מספר המסמך על תעודות מבוטלות, והמסך חייב לומר
            // זאת לפני שממלאים בו טופס שלם שיידחה בשליחה
            billingStatus: n.billing?.status || null,
          }
        : {}),
    })),
    creditNotes: credits.map((c) => ({
      _id: c._id,
      number: c.number,
      issuedAt: c.issuedAt,
      notes: c.notes || c.reason,
      total: round(c.net),
    })),
    totals: {
      noteCount: notes.length,
      itemsTotal: round(itemsTotal),
      shipping: round(shipping),
      discount: round(discount),
      creditTotal: round(creditTotal),
      net: round(itemsTotal + shipping - discount - creditTotal),
    },
  };
};

module.exports = { loadInvoiceNotes };
