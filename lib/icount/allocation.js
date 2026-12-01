// lib/icount/allocation.js
//
// מספר הקצאה (חשבוניות ישראל) לחשבונית מעורבת — חייב + פטור.
//
// iCount מבקש מספר לבד רק כשהמע"מ מגיע ל-900 ₪ (ita_allocation_required_min_vat),
// כלומר לפי החלק החייב בלבד. הוראת ביצוע מע"מ 01/2025 מדברת על סכום החשבונית
// כולה ללא מע"מ, ופוטרת רק חשבונית שכולה פטורה. בחשבונית שהכיבוד בה מתחת
// ל-5,000 ויחד עם הפירות מעל, iCount לא ביקש מספר והלקוח לא הצליח לשדר אותה
// (חשבונית 2471, 01/12/2026). כאן מבקשים אותו ביוזמתנו.
//
// כיבוי: BILLING_ALLOCATION=false

const { call } = require("./client");
const { isDemoMode } = require("./mode");

const MIN_NET = 5000;
// מכאן ומעלה iCount מבקש לבד, שניות אחרי ההפקה. בקשה שלנו במקביל הייתה
// עלולה להוציא שני מספרים לאותה חשבונית
const ICOUNT_MIN_VAT = 900;

// התקרה לכל המהלך. עד שהוא מסתיים התעודות עוד לא מסומנות כמחויבות, וריסטארט
// בחלון הזה משאיר חשבונית בלי סימון (קרה ב-29/10/2026, חשבונית 2202)
const timing = { maxMs: 20 * 1000 };

const enabled = () => String(process.env.BILLING_ALLOCATION ?? "true").toLowerCase() !== "false";

/** סינון זול לפני פנייה ל-iCount: חשבונית מעורבת שסכומה מעל הסף */
const mayNeedAllocation = (items, discount = 0) => {
  const lines = items || [];
  if (!lines.some((i) => i.isVatFree) || !lines.some((i) => !i.isVatFree)) return false;
  const net = lines.reduce((s, i) => s + Number(i.quantity) * Number(i.unitPrice), 0) - (discount || 0);
  // שקל של מרווח לעיגולים. ההכרעה לפי הסכום של iCount
  return net > MIN_NET - 1;
};

const readDoc = async (docNum) => {
  const res = await call("doc/info", { doctype: "invoice", docnum: docNum });
  return res.doc_info || res;
};

const none = { allocationNumber: null, allocationError: null };

const requestAllocation = async (docNum) => {
  let requested = false;
  try {
    const doc = await readDoc(docNum);
    if (doc.invoice_reference_number) {
      return { ...none, allocationNumber: String(doc.invoice_reference_number) };
    }
    const net = Number(doc.afterdiscount ?? doc.totalsum);
    const vat = Number(doc.totalvat);
    if (!(net > MIN_NET) || !(vat > 0) || vat >= ICOUNT_MIN_VAT) return none;
    // מספר ניתן רק כשמקבל החשבונית הוא עוסק
    if (!Number(doc.vat_id)) return { ...none, allocationError: "ללקוח אין ח.פ/ע.מ ב-iCount" };

    requested = true;
    const res = await call("israel_invoice/invoice_reference_number", {
      doctype: "invoice",
      docnum: docNum,
    });
    const answer = res?.invoice_reference_number;
    if (!answer?.approved || !answer?.confirmation_number) {
      throw new Error(`הבקשה לא אושרה: ${JSON.stringify(answer ?? null)}`);
    }
    console.log(`[billing] חשבונית ${docNum} — מספר הקצאה ${answer.confirmation_number}`);
    return { ...none, allocationNumber: String(answer.confirmation_number) };
  } catch (err) {
    // התשובה יכולה ללכת לאיבוד אחרי שהמספר כבר ניתן
    if (requested) {
      try {
        const doc = await readDoc(docNum);
        if (doc.invoice_reference_number) {
          return { ...none, allocationNumber: String(doc.invoice_reference_number) };
        }
      } catch (_) {
        // נשארים עם השגיאה המקורית
      }
    }
    console.error(`[billing] ⚠️ חשבונית ${docNum} הופקה בלי מספר הקצאה: ${err.message}`);
    return { ...none, allocationError: err.message };
  }
};

/**
 * לעולם לא זורק: החשבונית כבר קיימת בספרים, וזריקה הייתה משאירה את התעודות
 * בלי סימון — והרצה חוזרת הייתה מחייבת פעמיים.
 *
 * @returns {Promise<{allocationNumber: string|null, allocationError: string|null}>}
 */
const ensureAllocation = async (docNum, { items, discount } = {}) => {
  // בדמו אין פנייה לרשות המסים
  if (isDemoMode() || !enabled() || !docNum || !mayNeedAllocation(items, discount)) return none;

  let timer;
  const tooLong = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.error(`[billing] ⚠️ חשבונית ${docNum}: iCount לא ענה בזמן על מספר ההקצאה`);
      resolve({
        ...none,
        allocationError: "iCount לא ענה בזמן — ייתכן שהמספר ניתן, יש לבדוק ב-iCount",
      });
    }, timing.maxMs);
  });
  try {
    return await Promise.race([requestAllocation(docNum), tooLong]);
  } finally {
    clearTimeout(timer);
  }
};

/** 9 הספרות שהלקוח מזין בשידור; בדוח של iCount המספר המלא ארוך יותר */
const shortAllocation = (number) => (number ? String(number).slice(-9) : null);

module.exports = { ensureAllocation, shortAllocation, timing };
