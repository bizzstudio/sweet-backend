// controller/billingController.js
//
// נקודות הקצה של החיוב: תעודות משלוח, סגירת חודש, זיכוי וקבלה.
//
// כל הפעולות שמפיקות מסמך ב-iCount מוגנות ב-isAdmin (ראו routes/billingRoutes)
// ואינן חשופות ללקוח. מסמך מס אינו ניתן למחיקה, ולכן אין כאן שום מסלול
// שמפיק מסמך כתופעת לוואי של פעולה אחרת.

const mongoose = require("mongoose");
const DeliveryNote = require("../models/DeliveryNote");
const Quote = require("../models/Quote");
const Customer = require("../models/Customer");
const deliveryNotes = require("../lib/billing/deliveryNotes");
const monthlyBilling = require("../lib/billing/monthlyBilling");
const { reissueInvoice } = require("../lib/billing/reissue");
const quotes = require("../lib/billing/quotes");
const CreditNote = require("../models/CreditNote");
const creditNotes = require("../lib/billing/creditNotes");
const { priceItemsForCustomer, priceQuality } = require("../lib/billing/pricing");
const { listInvoices } = require("../lib/billing/invoices");
const { listReceipts, isDayString } = require("../lib/billing/receipts");
const customerBalance = require("../lib/billing/customerBalance");
const { customerPurchaseReport, SOURCES } = require("../lib/billing/purchaseReport");
const { summaryReport } = require("../lib/billing/summaryReport");
const { debtReport } = require("../lib/billing/debtReport");
const { accountingExport } = require("../lib/billing/accountingExport");
const { calculateVat, VAT_RATE } = require("../lib/billing/vat");
const {
  createReceipt,
  getDocument,
  getBankAccounts,
  DOC_TYPES,
  autoEmailEnabled,
} = require("../lib/icount/documents");
const { syncCustomer, isDeliverableEmail } = require("../lib/icount/clients");
const { loadInvoiceNotes } = require("../lib/billing/invoiceNotes");
const { sendInvoiceNotes } = require("../lib/billing/invoiceNotesEmail");
const { ping } = require("../lib/icount/client");
const { isDemoMode, modeLabel } = require("../lib/icount/mode");
const demo = require("../lib/billing/demo");
const ledger = require("../lib/billing/ledger");
const { withContactPhone } = require("../lib/billing/contactPhone");
const { withCustomerAddress } = require("../lib/billing/customerAddress");
const PrintJob = require("../models/PrintJob");
const {
  queueDeliveryNote,
  markOriginalPrinted,
  isEnabled: printingEnabled,
} = require("../lib/printing/printJobs");

// תקרות על קלט מהרשת. limit לא חסום מאפשר לבקשה אחת לשלוף את כל
// הקולקציה, ומערך פריטים לא חסום מאפשר להעמיס את התמחור בשאילתה ענקית.
const MAX_PAGE_SIZE = 200;
const MAX_ITEMS_PER_REQUEST = 500;

// מזהה שאינו ObjectId תקין מפוצץ את mongoose (new ObjectId זורק), ובלי
// הבדיקה כתובת שגויה מחזירה 500 עם stack trace במקום 400 ברור.
const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ""));

// בחירת התעודות להפקה. מזהה לא תקין נדחה מיד ואינו מסונן בשקט: סינון היה
// מפיק חשבונית על פחות תעודות ממה שסומן במסך, בלי שאיש ידע.
//
// מחזיר {error} ולא זורק — כדי שהקורא יחזיר 400 (בקשה שגויה) ולא 500,
// ששמור לתקלה בשרת.
const parseNoteIds = (raw) => {
  if (raw === undefined || raw === null) return {};
  if (!Array.isArray(raw)) return { error: "רשימת התעודות חייבת להיות מערך" };

  const list = raw.map((v) => String(v).trim()).filter(Boolean);

  // רשימה ריקה שנשלחה במפורש היא "לא נבחרה אף תעודה", ולא "קח הכל".
  // ההבדל הוא בין בקשה שנדחית לבין חיוב של כל התעודות הפתוחות של הלקוח.
  if (!list.length) return { error: "לא נבחרה אף תעודה להפקה" };

  if (list.length > MAX_ITEMS_PER_REQUEST) {
    return { error: `אפשר לבחור עד ${MAX_ITEMS_PER_REQUEST} תעודות בפעולה אחת` };
  }

  const bad = list.find((id) => !isValidId(id));
  if (bad) return { error: `מזהה תעודה לא תקין: ${bad}` };

  // כפילות ברשימה אינה מזיקה ($in מתעלם ממנה), אבל היא מעוותת את הספירה
  // שמוצגת בהודעה למשתמש
  return { noteIds: [...new Set(list)] };
};

const safePaging = ({ page, limit }) => {
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(limit) || 50));
  return { page: p, limit: l, skip: (p - 1) * l };
};

// isAdmin (config/auth) מגדיר req.user ולא req.admin. admin.name יכול להיות
// אובייקט רב-לשוני ({he, en}) ולא מחרוזת, ולכן לא נשלף ישירות — "[object
// Object]" בשדה "מי הפיק" הוא גרוע יותר מ"אדמין".
const adminName = (req) => {
  const user = req.user;
  if (!user) return "אדמין";
  if (user.email) return user.email;
  if (typeof user.name === "string") return user.name;
  return user.name?.he || user.name?.en || "אדמין";
};

// ---------- תעודות משלוח ----------

const createDeliveryNote = async (req, res) => {
  try {
    const { note, created, pendingManual, reason } = await deliveryNotes.createFromOrder(
      req.params.orderId,
      { issuedBy: adminName(req) }
    );

    // הזמנה שכולה סחורה נשקלת — אין חלק אוטומטי להפיק, וזה מצב תקין.
    // 200 ולא 400: הבקשה הצליחה, פשוט אין תעודה אוטומטית, והמסך צריך
    // להפנות להקלדה ידנית ולא להציג שגיאה אדומה.
    if (!note && reason === "manualOnly") {
      return res.status(200).send({
        message:
          "כל שורות ההזמנה הן סחורה שנשקלת — יש להפיק תעודת משלוח ידנית עם המשקל בפועל",
        created: false,
        note: null,
        pendingManual,
        invoices: [],
      });
    }

    // לקוח במסלול perDelivery מחויב מיד. כאן ממתינים לתוצאה (בשונה
    // מהמסלול האוטומטי) כדי שהמסך יוכל להציג את מספר החשבונית שהופקה
    // ולא רק את מספר התעודה.
    let billed = null;
    if (created) {
      billed = await monthlyBilling.billNoteImmediately(note._id);
    }

    const invoiceNums = (billed?.invoices || []).map((i) => i.docNum).join(", ");
    const manualNote = pendingManual?.length
      ? ` · ${pendingManual.length} שורות נשקלות ממתינות לתעודה ידנית`
      : "";

    res.status(created ? 201 : 200).send({
      message:
        (!created
          ? `תעודת משלוח ${note.number} כבר קיימת להזמנה זו`
          : invoiceNums
            ? `תעודת משלוח ${note.number} נוצרה וחשבונית ${invoiceNums} הופקה`
            : `תעודת משלוח ${note.number} נוצרה`) + manualNote,
      created,
      // המסך צריך לרענן את התעודה כדי לראות את מצב החיוב המעודכן
      note: billed ? ledger.normalize(await DeliveryNote.findById(note._id).lean()) : note,
      pendingManual: pendingManual || [],
      invoices: billed?.invoices || [],
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * הפקת תעודת משלוח ידנית — הסחורה שנשקלת.
 *
 * זו הנקודה שבה המשקל שנשקל בפועל נכנס למערכת. החשבונית החודשית נבנית
 * מהתעודות, ולכן מכאן והלאה החיוב הוא על מה שנשקל ולא על מה שהוזמן.
 *
 * billNow:true — "חשבונית חדשה" ממסך החשבוניות. חשבונית במערכת הזו נבנית
 * תמיד מתעודה, ולכן גם חשבונית ישירה ללקוח היא תעודה + חיוב מיידי שלה,
 * דרך אותו billNotesNow ואותה הגנת claim מחיוב כפול. שליחה חוזרת של אותו
 * טופס (אותו idempotencyKey) אחרי כשל בחיוב מחייבת את התעודה הקיימת ולא
 * יוצרת שנייה — זה הניסיון החוזר.
 */
const createManualDeliveryNote = async (req, res) => {
  let createdNote = null;
  try {
    const { customer, order, items, manualReference, issuedAt, notes, shippingCost, discount, idempotencyKey, billNow } =
      req.body || {};

    if (Array.isArray(items) && items.length > MAX_ITEMS_PER_REQUEST) {
      return res
        .status(400)
        .send({ message: `יותר מ-${MAX_ITEMS_PER_REQUEST} שורות בבקשה אחת` });
    }
    if (customer && !isValidId(customer)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }
    if (order && !isValidId(order)) {
      return res.status(400).send({ message: "מזהה הזמנה לא תקין" });
    }
    // תעודה מותר לתארך קדימה (תעודות של החודש הבא בזמן סגירת חודש), אבל
    // חשבונית מס יוצאת מיד — ולא על אספקה שתאריכה עוד לא הגיע
    if (billNow === true && issuedAt) {
      const day = (d) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
      const parsed = new Date(issuedAt);
      if (!Number.isNaN(parsed.getTime()) && day(parsed) > day(new Date())) {
        return res.status(400).send({ message: "לא ניתן להפיק חשבונית בתאריך עתידי" });
      }
    }

    const { note, created, quality } = await deliveryNotes.createManual({
      customerId: customer,
      orderId: order,
      items,
      manualReference,
      issuedAt: billNow === true ? issuedAt || new Date() : issuedAt,
      notes,
      shippingCost,
      discount,
      idempotencyKey,
      issuedBy: adminName(req),
    });

    createdNote = note;

    // אותו מסלול כמו בתעודה האוטומטית: לקוח perDelivery מקבל חשבונית מיד
    let billed = null;
    if (created) {
      billed = await monthlyBilling.billNoteImmediately(note._id);
    }

    if (billNow === true && !billed?.invoices?.length) {
      // התעודה עשויה להיות כבר מחויבת אם זו שליחה חוזרת של טופס שהצליח
      const current = ledger.normalize(await DeliveryNote.findById(note._id).lean());
      if (current?.billing?.status === "open") {
        billed = await monthlyBilling.billNotesNow({
          customerId: String(note.customer),
          noteIds: [String(note._id)],
          // חשבונית ישירה ללקוח — המסמך היחיד שהוא מקבל, ולכן מפורט
          detailed: true,
        });
      } else {
        // לא "נוצרה" סתם: המשתמשת ביקשה חשבונית, והתשובה חייבת לומר שאין
        // אחת מהבקשה הזו. "billing" = סגירת חודש תפסה אותה באותו רגע
        const status = current?.billing?.status;
        const docNum = current?.billing?.icountDocNum;
        return res.status(status === "billed" ? 200 : 409).send({
          message:
            status === "billed"
              ? `תעודה ${note.number} כבר חויבה${docNum ? ` בחשבונית ${docNum}` : ""}`
              : status === "billing"
                ? `תעודה ${note.number} נמצאת כרגע בחיוב של תהליך אחר — החשבונית תופיע ברשימה בעוד רגע`
                : `תעודה ${note.number} לא חויבה (מצב: ${status || "לא ידוע"})`,
          created,
          note: current,
          quality,
          invoices: [],
        });
      }
    }

    const invoiceNums = (billed?.invoices || []).map((i) => i.docNum).join(", ");

    res.status(created || invoiceNums ? 201 : 200).send({
      message: !created
        ? invoiceNums
          ? `חשבונית ${invoiceNums} הופקה על תעודה ${note.number}`
          : `תעודת משלוח ${note.number} כבר הופקה`
        : invoiceNums
          ? `תעודת משלוח ידנית ${note.number} נוצרה וחשבונית ${invoiceNums} הופקה`
          : `תעודת משלוח ידנית ${note.number} נוצרה`,
      created,
      note: billed ? ledger.normalize(await DeliveryNote.findById(note._id).lean()) : note,
      quality,
      invoices: billed?.invoices || [],
    });
  } catch (err) {
    // התעודה נוצרה והחשבונית נכשלה — המסך חייב לדעת שהתעודה קיימת, כמו
    // ב-convertQuote, אחרת לחיצה נוספת מפיקה תעודה שנייה. לקוח עם פיצול
    // לפי קטגוריה עלול לצאת עם חלק מהחשבוניות כבר ב-iCount — חובה לומר
    const partial = (err.partialInvoices || []).map((i) => i.docNum).filter(Boolean);
    const billingFailed = createdNote && req.body?.billNow === true;
    res.status(400).send({
      message: billingFailed
        ? `תעודת משלוח ${createdNote.number} נוצרה, אבל ` +
          (partial.length
            ? `רק חלק מהחשבוניות הופקו (${partial.join(", ")}): ${err.message}`
            : `החשבונית לא הופקה: ${err.message}`)
        : err.message,
      note: billingFailed ? createdNote : undefined,
      invoices: err.partialInvoices || [],
    });
  }
};

/**
 * השורות הנשקלות של הזמנה שעדיין לא הוקלדו בתעודה ידנית.
 *
 * זה מה שממלא מראש את הטופס: המשקל שהוזמן מוצג ככמות התחלתית, והמשתמשת
 * מתקנת אותו למה שנשקל בפועל.
 */
const getPendingManualItems = async (req, res) => {
  try {
    if (!isValidId(req.params.orderId)) {
      return res.status(400).send({ message: "מזהה הזמנה לא תקין" });
    }
    res.send(await deliveryNotes.pendingManualItems(req.params.orderId));
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

// השאילתה של מסך התעודות. משותפת לרשימה ולייצוא לאקסל, כדי שהקובץ יכיל
// בדיוק את מה שהמסך מציג באותו סינון.
const buildDeliveryNotesQuery = async (params = {}) => {
  const { status, month, customer, kind } = params;
  // אורך מוגבל: זה טקסט שמוקלד ביד, ומחרוזת ארוכה רק מכבידה על הסריקה
  const search = String(params.search || "").trim().slice(0, 80);

  const query = {};
  // "פתוחה" בדמו אינה רק billing.demo.status === "open": תעודה שהדמו
  // מעולם לא נגע בה אין לה שדה כזה בכלל, והשוואה ישירה הייתה מסתירה
  // בדיוק את התעודות שממתינות לחיוב. "בוטלה" נשאר על הרישום האמיתי,
  // כי ביטול תעודה אינו פעולת חיוב.
  if (status === "open") Object.assign(query, ledger.openQuery());
  else if (status === "cancelled") query["billing.status"] = "cancelled";
  else if (status) query[ledger.f("status")] = status;
  if (month) query["billing.billingMonth"] = month;
  if (customer) query.customer = customer;
  // חיפוש חופשי לפי שם לקוח או מספר לקוח. השם נבדק גם בתעודה עצמה (כפי
  // שהודפס) וגם בכרטיס הלקוח — לקוח ששמו שונה מאז חייב להימצא בשני השמות.
  // בכרטיס השם מפוצל ל-name ו-lastName ובתעודה הוא מחובר, ולכן ההשוואה
  // לכרטיס נעשית על החיבור — אחרת "משה כהן" לא היה מוצא את משה כהן.
  // מספר נבדק גם כמספר התעודה וכמספר החשבונית שסגרה אותה (בקשת הלקוחה,
  // 01/11/2026).
  if (search) {
    const pattern = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = { $regex: pattern, $options: "i" };
    const fullName = {
      $concat: [{ $ifNull: ["$name", ""] }, " ", { $ifNull: ["$lastName", ""] }],
    };
    const matched = await Customer.find({
      $or: [
        { $expr: { $regexMatch: { input: fullName, regex: pattern, options: "i" } } },
        { "erp.customerNumber": rx },
      ],
    })
      .select("_id")
      .limit(500)
      .lean();
    query.$or = [
      { "customerSnapshot.name": rx },
      { "customerSnapshot.customerNumber": rx },
      { customer: { $in: matched.map((c) => c._id) } },
      ...(/^\d+$/.test(search)
        ? [{ number: Number(search) }, { [ledger.f("icountDocNum")]: search }]
        : []),
    ];
  }
  // תעודות ישנות נוצרו לפני שהשדה קיים והן כולן אוטומטיות. סינון על
  // "auto" חייב לכלול גם אותן, אחרת המסך היה נראה ריק
  if (kind === "auto") query.kind = { $ne: "manual" };
  else if (kind === "manual") query.kind = "manual";
  return query;
};

const getDeliveryNotes = async (req, res) => {
  try {
    const { page, limit, skip } = safePaging(req.query);
    const query = await buildDeliveryNotesQuery(req.query);

    const [notes, total] = await Promise.all([
      DeliveryNote.find(query).sort({ number: -1 }).skip(skip).limit(limit).lean(),
      DeliveryNote.countDocuments(query),
    ]);

    // המסך מקבל את מצב הכיס הפעיל תחת billing, ולכן אינו יודע דבר על דמו
    res.send({ notes: ledger.normalizeAll(notes), total, page, limit });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

// ייצוא התעודות לאקסל (בקשת הלקוחה, 02/12/2026: לקוחה ביקשה את פירוט
// התעודות של החודש עם סכומים, כמו שהתוכנה הקודמת הוציאה). אותו סינון כמו
// הרשימה, בלי עימוד. חודש חובה — בלעדיו זו כל ההיסטוריה.
//
// תעודות שבוטלו אינן נכנסות, אלא אם ביקשו במפורש את המבוטלות: הקובץ הולך
// ללקוח, ותעודה מבוטלת בתוכו נראית כמו חיוב.
const EXPORT_MAX_NOTES = 5000;
const exportDeliveryNotes = async (req, res) => {
  try {
    if (!/^\d{4}-\d{2}$/.test(String(req.query.month || ""))) {
      return res.status(400).send({ message: "יש לבחור חודש חיוב לפני הייצוא" });
    }
    const query = await buildDeliveryNotesQuery(req.query);
    // בדמו תעודה יכולה להתבטל גם בכיס הדמו (זיכוי עם reopenNotes=false),
    // ולכן נבדקים שני הכיסים — כמו ב-openQuery
    if (!req.query.status) {
      query["billing.status"] = { $ne: "cancelled" };
      if (ledger.f("status") !== "billing.status") query[ledger.f("status")] = { $ne: "cancelled" };
    }

    const notes = await DeliveryNote.find(query)
      .sort({ issuedAt: 1, number: 1 })
      .limit(EXPORT_MAX_NOTES + 1)
      .lean();
    if (notes.length > EXPORT_MAX_NOTES) {
      return res.status(400).send({
        message: `יותר מ-${EXPORT_MAX_NOTES} תעודות בסינון הזה — יש לצמצם (למשל לפי לקוח)`,
      });
    }

    // totals מהשרת, מאותו חישוב שמודפס על התעודה, כדי שהסכום בקובץ יהיה
    // זהה לסכום בתעודה עצמה
    res.send({
      notes: ledger.normalizeAll(notes).map((n) => ({ ...n, totals: calculateVat(n) })),
      vatRate: VAT_RATE,
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const getDeliveryNote = async (req, res) => {
  try {
    // תעודה מלפני 04/10/2026 אין בה טלפון איש קשר, ותעודה של לקוח שנפתח
    // ידנית לפני 06/10/2026 יצאה בלי כתובת — משלימים בקריאה בלבד
    const note = await withCustomerAddress(
      await withContactPhone(
        ledger.normalize(await DeliveryNote.findById(req.params.id).lean())
      )
    );
    if (!note) return res.status(404).send({ message: "תעודה לא נמצאה" });
    // totals מחושב בשרת ולא בדפדפן, כדי שלא יהיו שני חישובי מע"מ שיכולים
    // להיפרד. המסמך המודפס רק מציג את מה שמגיע מכאן.
    res.send({ ...note, totals: calculateVat(note) });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * התעודות של הזמנה מסוימת.
 *
 * קיים כדי שמסך ההזמנה לא יצטרך לשלוף רשימת תעודות ולסנן בצד הלקוח —
 * פתרון שנשבר בשקט ברגע שמספר התעודות עובר את גודל העמוד.
 *
 * להזמנה יכולות להיות כמה תעודות: אחת אוטומטית על מה שנמכר ביחידות, ועוד
 * אחת או יותר ידניות על הסחורה שנשקלה. השדה `note` נשאר ומצביע על
 * האוטומטית, כדי שקוד קיים שקורא אותו לא ישבר.
 */
const getDeliveryNoteByOrder = async (req, res) => {
  try {
    // בלי הבדיקה מזהה פגום מפיל את mongoose ב-CastError ומחזיר 500 עם
    // stack trace, במקום תשובה ברורה
    if (!isValidId(req.params.orderId)) {
      return res.status(400).send({ message: "מזהה הזמנה לא תקין" });
    }

    const notes = ledger.normalizeAll(
      await DeliveryNote.find({ order: req.params.orderId }).sort({ number: 1 }).lean()
    );

    // 200 עם null ולא 404: "אין תעודה" הוא מצב תקין ולא שגיאה, והמסך
    // צריך להבדיל בינו לבין כשלון בקריאה
    res.send({
      note: notes.find((n) => n.kind !== "manual") || null,
      notes,
      manualNotes: notes.filter((n) => n.kind === "manual"),
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * רשימת החשבוניות שהופקו, עם מצב התשלום ומועד הפירעון.
 * זה המסך של "מי חייב לי כסף" ושל רישום תשלומים.
 */
const getInvoices = async (req, res) => {
  try {
    const { status, customer } = req.query;
    const { isConfirmed } = require("../lib/billing/paymentTerms");

    const invoices = await listInvoices({ customerId: customer, status });
    // יתרת הלקוח לצד כל חשבונית: מי שרודף אחרי 800 ₪ צריך לראות שללקוח
    // כבר יש אצלנו 200. שאילתה אחת לכל הלקוחות שבמסך.
    const balances = await customerBalance.balancesOf(invoices.map((i) => i.customer));

    res.send({
      invoices: invoices.map((inv) => ({
        ...inv,
        customerBalance: balances.get(String(inv.customer)) || 0,
      })),
      // המסך חייב לדעת שמועדי הפירעון מבוססים על מיפוי שטרם אושר,
      // אחרת ירדפו אחרי כסף בתאריך שגוי
      termsConfirmed: isConfirmed(),
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const cancelDeliveryNote = async (req, res) => {
  try {
    const note = await deliveryNotes.cancel(req.params.id, req.body?.reason);
    res.send({ message: `תעודה ${note.number} בוטלה`, note });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * עריכת תעודה שעדיין לא חויבה.
 *
 * זה המסלול שעונה על "הוצאתי תעודה וצריך לתקן בה משהו". תעודה שכבר
 * חויבה נדחית כאן במפורש עם ההסבר — התיקון שלה עובר דרך זיכוי.
 */
const updateDeliveryNote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודה לא תקין" });
    }

    const {
      items, manualReference, issuedAt, notes, shippingCost, discount, customerId, depositOverrides,
    } = req.body || {};

    if (Array.isArray(items) && items.length > MAX_ITEMS_PER_REQUEST) {
      return res
        .status(400)
        .send({ message: `יותר מ-${MAX_ITEMS_PER_REQUEST} שורות בבקשה אחת` });
    }
    if (items !== undefined && (!Array.isArray(items) || !items.length)) {
      return res.status(400).send({ message: "תעודת משלוח חייבת לכלול לפחות שורה אחת" });
    }

    const { note } = await deliveryNotes.update(req.params.id, {
      items,
      manualReference,
      issuedAt,
      notes,
      shippingCost,
      discount,
      customerId,
      depositOverrides,
      changedBy: adminName(req),
    });

    res.send({
      message: `תעודה ${note.number} עודכנה ונשלחה שוב למדפסת`,
      note: ledger.normalize(note.toObject ? note.toObject() : note),
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * שכפול תעודה — "עוד אחת בדיוק כמו זו".
 *
 * idempotencyKey מגיע מהמסך ומונע שתי תעודות מלחיצה כפולה. בלעדיו כפתור
 * שנלחץ פעמיים מייצר חיוב כפול על סחורה שיצאה פעם אחת.
 */
const duplicateDeliveryNote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודה לא תקין" });
    }

    const { note, created } = await deliveryNotes.duplicate(req.params.id, {
      issuedBy: adminName(req),
      idempotencyKey: req.body?.idempotencyKey,
      issuedAt: req.body?.issuedAt,
    });

    res.status(created ? 201 : 200).send({
      message: created
        ? `תעודת משלוח ${note.number} נוצרה כהעתק`
        : `העתק כבר נוצר — תעודה ${note.number}`,
      created,
      note: ledger.normalize(note.toObject ? note.toObject() : note),
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * הפקת חשבונית מס על תעודה בודדת, עכשיו.
 *
 * "הפוך תעודה לחשבונית" — בלי להמתין לסגירת החודש ובלי קשר למסלול החיוב
 * של הלקוח. אותה תפיסה אטומית כמו סגירת החודש, ולכן לחיצה כפולה או
 * חפיפה עם סגירה שרצה במקביל לא יפיקו שתי חשבוניות.
 */
const billDeliveryNote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודה לא תקין" });
    }

    const note = await DeliveryNote.findById(req.params.id).select("customer number").lean();
    if (!note) return res.status(404).send({ message: "תעודה לא נמצאה" });

    const result = await monthlyBilling.billNotesNow({
      customerId: String(note.customer),
      noteIds: [String(note._id)],
      // חשבונית על הזמנה בודדת מפרטת תמיד את המוצרים, גם אצל לקוח
      // שהחשבונית החודשית שלו מרוכזת (בקשת הלקוחה, 04/10/2026)
      detailed: true,
      emailDocument:
        typeof req.body?.emailDocument === "boolean" ? req.body.emailDocument : undefined,
    });

    const nums = result.invoices.map((i) => i.docNum).join(", ");
    res.send({
      message: `חשבונית ${nums} הופקה על תעודה ${note.number}`,
      invoices: result.invoices,
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * הדפסה חוזרת של תעודה.
 *
 * קיים כי ההדפסה האוטומטית יכולה להיכשל מסיבות שאין להן שום קשר למערכת —
 * המדפסת כבויה, נגמר הנייר, המחשב שבמשרד לא דלוק. בלי המסלול הזה התעודה
 * היחידה שאפשר להוציא היא זו שמדפיסים ביד מהמסך, ואת מצב התור אי אפשר
 * לאפס בכלל.
 *
 * מאפס משימה קיימת במקום להוסיף שנייה, כדי שלחיצה כפולה לא תוציא שני ניירות.
 */
const reprintDeliveryNote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודה לא תקין" });
    }

    const note = await DeliveryNote.findById(req.params.id)
      .select("_id number billing.status")
      .lean();
    if (!note) return res.status(404).send({ message: "תעודה לא נמצאה" });

    // תעודה מבוטלת אינה מסמך. הדפסה שלה הייתה שולחת ללקוח נייר שאין
    // מאחוריו כלום, ובדיוק בשביל זה בוטלה משימת ההדפסה שלה מלכתחילה.
    if (note.billing?.status === "cancelled") {
      return res.status(400).send({ message: `תעודה ${note.number} בוטלה — אין מה להדפיס` });
    }

    const { queued, reason } = await queueDeliveryNote(note, {
      requestedBy: req.user?.email || "הדפסה חוזרת",
      reprint: true,
    });

    // ההדפסה כבויה בשרת, או שהכתיבה לתור נכשלה. אישור "נשלח להדפסה" על
    // פעולה שלא קרתה גרוע מהודעת שגיאה — המשתמש הולך לחפש נייר שלא יגיע.
    if (!queued) {
      const message =
        reason === "disabled"
          ? "ההדפסה האוטומטית כבויה בשרת (PRINTING_ENABLED=false)"
          : "שליחת התעודה למדפסת נכשלה — ראו את לוג השרת";
      return res.status(reason === "disabled" ? 409 : 500).send({ message });
    }

    res.send({ message: `תעודה ${note.number} נשלחה להדפסה` });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * חלון ההדפסה באדמין נסגר — מכאן התעודה מודפסת כ"העתק" בלבד.
 *
 * הדפדפן אינו מגלה אם הנייר באמת יצא או שהחלון בוטל; הלקוחה בחרה
 * (26/10/2026) שגם זה נחשב הדפסה של המקור.
 */
const markDeliveryNoteOriginalPrinted = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודה לא תקין" });
    }
    const originalPrintedAt = await markOriginalPrinted(req.params.id);
    if (!originalPrintedAt) return res.status(404).send({ message: "תעודה לא נמצאה" });
    res.send({ originalPrintedAt });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * מצב ההדפסה של תעודה — בשביל האדמין, כדי שיהיה אפשר לענות על
 * "האם זה יצא מהמדפסת" בלי לגשת ללוגים של השרת.
 */
const getDeliveryNotePrintStatus = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודה לא תקין" });
    }

    const job = await PrintJob.findOne({ docType: "deliveryNote", docId: req.params.id }).lean();

    // אין משימה = מעולם לא נשלחה להדפסה. שני מצבים תקינים לגמרי, ולכן
    // לא 404 — תעודה שנוצרה לפני שהתכונה קיימת, או הדפסה שכבויה בשרת.
    // ההבחנה ביניהם חשובה: "כבויה" היא הסבר, ו"none" הוא חוסר מידע.
    if (!job) {
      return res.send({ status: printingEnabled() ? "none" : "disabled" });
    }

    res.send({
      status: job.status,
      attempts: job.attempts,
      printedAt: job.printedAt,
      lastError: job.lastError,
      requestedBy: job.requestedBy,
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

// ---------- סגירת חודש ----------

/**
 * תצוגה מקדימה: מה ייווצר אם נסגור את החודש. לא מפיק כלום.
 * זה המסך שהלקוחה אמורה לראות לפני שהיא לוחצת על ההפקה.
 */
const previewMonth = async (req, res) => {
  try {
    // מזהה שאינו ObjectId מגיע ל-mongoose וזורק CastError — 500 עם stack
    // trace במקום הסבר. הבדיקה כאן הופכת אותו ל-400 מובן.
    if (req.query.customer && !isValidId(req.query.customer)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }

    const result = await monthlyBilling.closeMonth({
      month: req.query.month,
      customerId: req.query.customer,
      dryRun: true,
    });
    res.send(result);
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * הלקוחות שיש להם תעודות פתוחות בחודש — למילוי בורר הלקוח במסך.
 */
const openCustomers = async (req, res) => {
  try {
    res.send(await monthlyBilling.openCustomers({ month: req.query.month }));
  } catch (err) {
    // חודש בפורמט שגוי הוא בקשה פסולה, לא תקלת שרת
    res.status(/חודש לא תקין/.test(err.message) ? 400 : 500).send({ message: err.message });
  }
};

/** לאיזה חודש נרשמות תעודות חדשות. */
const getNotesMonth = async (req, res) => {
  try {
    res.send(await deliveryNotes.notesMonthStatus());
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/** מעבר מוקדם לחודש הבא (start:true) או חזרה לחודש הרץ (start:false). */
const setNotesMonth = async (req, res) => {
  try {
    if (typeof req.body?.start !== "boolean") {
      return res.status(400).send({ message: "חסר start" });
    }
    const status = await deliveryNotes.setNextMonthStarted(
      req.body.start,
      req.body.nextMonth
    );
    console.log(`[billing] תעודות חדשות נרשמות ל-${status.notesMonth} (${adminName(req)})`);
    res.send(status);
  } catch (err) {
    res.status(/אפשר לעבור/.test(err.message) ? 400 : 500).send({ message: err.message });
  }
};

/**
 * ההודעה שמוצגת אחרי ההפקה.
 *
 * שלושה מצבים שונים, ואסור שיישמעו אותו דבר:
 *   - לא הופק כלום. קורה כשמישהו אחר חייב את אותן תעודות בין התצוגה
 *     המקדימה ללחיצה, או כשאין תעודות פתוחות. "0 חשבוניות הופקו" בנוסח
 *     של הצלחה נקרא כמו תקלה.
 *   - הפקה על תעודות שנבחרו. "חודש 2026-08 נסגר" על שתי תעודות באמצע
 *     החודש הוא פשוט לא נכון, ומי שקורא יחשוב שהחודש טופל.
 *   - סגירת חודש מלאה.
 */
const closeMessage = (result, noteIds) => {
  if (!result.invoicesCreated) {
    return noteIds
      ? "לא הופקה אף חשבונית — התעודות שנבחרו כבר חויבו או שאינן פתוחות"
      : `אין תעודות פתוחות לחיוב בחודש ${result.month}`;
  }

  const creditsLeft = result.creditsLeftOpen
    ? `. ${result.creditsLeftOpen} תעודות זיכוי לא נכנסו לחשבונית ונשארו פתוחות`
    : "";

  if (result.selectionUsed) {
    const rest = result.remainingOpen
      ? `. ${result.remainingOpen} תעודות נשארו פתוחות ויחויבו בסגירת החודש`
      : "";
    return `הופקו ${result.invoicesCreated} חשבוניות על ${noteIds.length} תעודות שנבחרו${rest}${creditsLeft}`;
  }

  return `חודש ${result.month} נסגר — ${result.invoicesCreated} חשבוניות ל-${result.customersProcessed} לקוחות${creditsLeft}`;
};

// גבול ההערה המוקלדת במסך הסגירה. השרת חותך ממילא את הטקסט כולו
// (כולל מספר הרכש והערות התעודות) ב-2,000 תווים; כאן — כדי שהערה ארוכה
// תיחסם עם הודעה לפני ההפקה ולא תיחתך בשקט על החשבונית.
const MAX_INVOICE_REMARKS = 500;

/**
 * סגירת חודש בפועל — מפיק חשבוניות מס ב-iCount.
 *
 * דורש confirm:true בגוף הבקשה. חשבונית מס אינה ניתנת לביטול אלא בזיכוי,
 * ובקשה שנשלחה בטעות (רענון דף, לחיצה כפולה) לא צריכה להיות מספיקה.
 */
const closeMonth = async (req, res) => {
  try {
    if (req.body?.confirm !== true) {
      return res.status(400).send({
        message:
          "סגירת חודש מפיקה חשבוניות מס שלא ניתן למחוק. יש לשלוח confirm:true לאישור.",
      });
    }

    if (req.body.customer && !isValidId(req.body.customer)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }

    // כל הולידציות לפני releaseStuckClaims: בקשה פסולה לא צריכה לגעת במסד.
    const { noteIds, error } = parseNoteIds(req.body.notes);
    if (error) return res.status(400).send({ message: error });
    if (noteIds && !req.body.customer) {
      return res
        .status(400)
        .send({ message: "בחירת תעודות ספציפיות אפשרית רק כשנבחר לקוח בודד" });
    }

    // תעודות הזיכוי שסומנו במסך. רשימה ריקה היא בחירה: אף זיכוי לא נכנס
    let creditNoteIds;
    if (req.body.creditNotes !== undefined) {
      const list = req.body.creditNotes;
      if (
        !Array.isArray(list) ||
        list.length > MAX_ITEMS_PER_REQUEST ||
        !req.body.customer ||
        list.some((id) => !isValidId(String(id)))
      ) {
        return res.status(400).send({ message: "רשימת תעודות הזיכוי אינה תקינה" });
      }
      creditNoteIds = list.map(String);
    }

    // הערה שמודפסת על החשבונית (hwc). רק ללקוח בודד.
    const remarks =
      typeof req.body.remarks === "string" ? req.body.remarks.trim() : "";
    if (remarks.length > MAX_INVOICE_REMARKS) {
      return res
        .status(400)
        .send({ message: `ההערה לחשבונית ארוכה מדי (עד ${MAX_INVOICE_REMARKS} תווים)` });
    }
    if (remarks && !req.body.customer) {
      return res.status(400).send({ message: "הערה לחשבונית אפשרית רק כשנבחר לקוח בודד" });
    }

    // הערה נפרדת לכל חשבונית אצל לקוח מפוצל. רשימה ולא אובייקט: שמות
    // הקטגוריות כוללים נקודה (ח.ניקוי+ח"פ)
    let remarksByInvoice;
    if (req.body.remarksByInvoice !== undefined) {
      const list = req.body.remarksByInvoice;
      if (
        !Array.isArray(list) ||
        list.length > MAX_ITEMS_PER_REQUEST ||
        !req.body.customer ||
        list.some((r) => typeof r?.category !== "string" || typeof r?.text !== "string")
      ) {
        return res.status(400).send({ message: "ההערות לחשבוניות אינן תקינות" });
      }
      remarksByInvoice = list
        .map((r) => ({ category: r.category, text: r.text.trim() }))
        .filter((r) => r.text);
      if (remarksByInvoice.some((r) => r.text.length > MAX_INVOICE_REMARKS)) {
        return res
          .status(400)
          .send({ message: `ההערה לחשבונית ארוכה מדי (עד ${MAX_INVOICE_REMARKS} תווים)` });
      }
    }

    // תעודות שנתקעו מריצה קודמת שקרסה — משחררים לפני שמתחילים, אחרת הן
    // לא ייכללו בחיוב וייפלו בין הכסאות.
    await monthlyBilling.releaseStuckClaims();

    const result = await monthlyBilling.closeMonth({
      month: req.body.month,
      customerId: req.body.customer,
      noteIds,
      creditNoteIds,
      remarks: remarks || undefined,
      remarksByInvoice,
      singleInvoice: req.body.singleInvoice === true,
      // רק בוליאני מפורש מהבקשה גובר על המדיניות. body בלי השדה חייב
      // להישאר undefined ולא false — אחרת כל לחיצה במסך הייתה מבטלת בשקט
      // את השליחה האוטומטית ללקוח.
      emailDocument:
        typeof req.body.emailDocument === "boolean" ? req.body.emailDocument : undefined,
    });

    res.send({ message: closeMessage(result, noteIds), ...result });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

// ---------- זיכוי ----------

const creditInvoice = async (req, res) => {
  try {
    const { icountDocNum, reason, reopenNotes = true } = req.body || {};
    if (!icountDocNum) {
      return res.status(400).send({ message: "חסר מספר החשבונית לזיכוי" });
    }
    if (!reason) {
      // הסיבה מודפסת על המסמך ונדרשת להסבר מול רואה החשבון
      return res.status(400).send({ message: "חובה לציין סיבת זיכוי" });
    }

    const result = await monthlyBilling.creditInvoice({ icountDocNum, reason, reopenNotes });
    res.send({
      message:
        `חשבונית זיכוי ${result.creditDocNum} הופקה בגין חשבונית ${icountDocNum}` +
        (result.balanceCredited
          ? ` · ${result.balanceCredited.toFixed(2)} ₪ ששולמו עליה נרשמו כיתרת זכות ללקוח`
          : ""),
      ...result,
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * תיקון חשבונית והפקתה מחדש.
 *
 * חשבונית מס אינה ניתנת לעריכה, ולכן "עריכה" כאן היא שלושה שלבים:
 * זיכוי מלא, תיקון התעודות שמאחוריה, והפקת חשבונית חדשה במקומה.
 * הפירוט והנימוקים ב-lib/billing/reissue.
 *
 * מחזיר 200 גם כשחלק מהשלבים נכשלו, כל עוד הזיכוי יצא: הוא מסמך מס
 * שכבר קיים, ותשובת שגיאה שמסתירה אותו הייתה משאירה את מי שלחץ בלי
 * לדעת שיש זיכוי פתוח. מה שנכשל חוזר ב-problems.
 */
const reissueInvoiceDoc = async (req, res) => {
  try {
    const { reason, edits, allowPaid, emailDocument } = req.body || {};
    const docNum = String(req.params.docnum || "").trim();
    if (!docNum) return res.status(400).send({ message: "חסר מספר חשבונית" });

    const list = edits === undefined ? [] : edits;
    if (!Array.isArray(list)) {
      return res.status(400).send({ message: "רשימת התיקונים חייבת להיות מערך" });
    }
    if (list.length > MAX_ITEMS_PER_REQUEST) {
      return res
        .status(400)
        .send({ message: `יותר מ-${MAX_ITEMS_PER_REQUEST} תעודות בבקשה אחת` });
    }
    const lineCount = list.reduce(
      (sum, e) => sum + (Array.isArray(e?.items) ? e.items.length : 0),
      0
    );
    if (lineCount > MAX_ITEMS_PER_REQUEST) {
      return res
        .status(400)
        .send({ message: `יותר מ-${MAX_ITEMS_PER_REQUEST} שורות בבקשה אחת` });
    }
    // findIndex ולא find: פריט פסול יכול להיות null או 0, ואלה נבלעים
    // בבדיקת `if (badEntry)` ועוברים הלאה כאילו הבקשה תקינה
    const badIndex = list.findIndex(
      (e) => !e || typeof e !== "object" || Array.isArray(e) || !isValidId(e.noteId)
    );
    if (badIndex !== -1) {
      return res
        .status(400)
        .send({ message: `תיקון לא תקין במקום ${badIndex + 1} ברשימה` });
    }

    const result = await reissueInvoice({
      icountDocNum: docNum,
      reason,
      edits: list,
      allowPaid: allowPaid === true,
      emailDocument: typeof emailDocument === "boolean" ? emailDocument : undefined,
      changedBy: adminName(req),
    });

    // שלוש הודעות ולא אחת. "הופקה חשבונית" על ריצה שחצייה נכשל היא
    // בדיוק ההודעה שגורמת למי שלחץ לסגור את המסך ולא לקרוא את הפירוט.
    const message =
      result.stage === "credited"
        ? `חשבונית זיכוי ${result.creditDocNum} הופקה, אך החשבונית החדשה לא הופקה — ` +
          `${result.noteCount} תעודות פתוחות וממתינות לחיוב`
        : result.stage === "partial"
        ? `חשבונית ${result.docNums.join(", ")} הופקה במקום ${docNum} ` +
          `(זיכוי ${result.creditDocNum}), אך ${result.problems.length} שלבים לא הושלמו`
        : `חשבונית ${result.docNums.join(", ")} הופקה במקום ${docNum} ` +
          `(זיכוי ${result.creditDocNum})`;

    // החשבונית המקורית שולמה: מה ששולם עליה מחכה ביתרת הלקוח, והחשבונית
    // החדשה מופיעה כלא משולמת עד שיירשם עליה תשלום שיקזז אותו
    const balanceNote = result.balanceCredited
      ? ` · ${result.balanceCredited.toFixed(2)} ₪ ששולמו על ${docNum} נרשמו כיתרת זכות ללקוח`
      : "";

    res.send({ message: message + balanceNote, ...result });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

// ---------- קבלה ----------

/** "יתרת זכות 200.00 ₪" / "יתרת חוב 300.00 ₪" / "היתרה מאוזנת". */
const balanceText = (balance) =>
  Math.abs(balance) < 0.005
    ? "היתרה מאוזנת"
    : balance > 0
    ? `יתרת זכות ${balance.toFixed(2)} ₪`
    : `יתרת חוב ${Math.abs(balance).toFixed(2)} ₪`;

const createReceiptForPayment = async (req, res) => {
  try {
    const { customer, amount, method, forInvoices, details, emailDocument } = req.body || {};
    if (!customer) return res.status(400).send({ message: "חסר מזהה לקוח" });
    // מזהה שאינו מחרוזת תקינה נכנס לשאילתות כמו שהוא, ואובייקט במקומו
    // ({$ne: null}) היה מתאים לתעודות של כל הלקוחות
    if (!isValidId(customer)) return res.status(400).send({ message: "מזהה לקוח לא תקין" });

    // הערה חופשית: מודפסת על הקבלה ונשמרת על התעודות לתצוגה במסכים
    const remarks = typeof req.body.remarks === "string" ? req.body.remarks.trim() : "";
    if (remarks.length > MAX_INVOICE_REMARKS) {
      return res
        .status(400)
        .send({ message: `ההערה לקבלה ארוכה מדי (עד ${MAX_INVOICE_REMARKS} תווים)` });
    }

    // בלי כפילויות: אותו מספר פעמיים היה נספר פעמיים בסכום החשבוניות,
    // ורושם ללקוח חוב על חשבונית ששילם במלואה
    const invoices = Array.isArray(forInvoices)
      ? [
          ...new Set(
            forInvoices
              .filter((n) => typeof n === "string" || typeof n === "number")
              .map(String)
              .filter(Boolean)
          ),
        ]
      : [];

    const received = Number(amount) || 0;
    if (received < 0) return res.status(400).send({ message: "סכום התשלום אינו יכול להיות שלילי" });

    // מה התשלום עושה ליתרת הלקוח: (מה שהתקבל − סכום החשבוניות). מחושב
    // לפני ההפקה, כי הוא גם מה שקובע אם מותר לסגור חשבונית בלי קבלה.
    // תשלום על חשבון, בלי חשבונית, נכנס ליתרה במלואו.
    //
    // לפני בדיקת התשלום הכפול ולא אחריה: החישוב פונה ל-iCount ולוקח
    // שניות, ובין הבדיקה ההיא להפקת הקבלה אסור שיהיה יותר מרגע.
    const settlement = invoices.length
      ? await customerBalance.planSettlement({ customerId: customer, invoices, received })
      : await customerBalance.planOnAccount({ customerId: customer, received });

    // קבלה כפולה על אותה חשבונית היא מסמך מס מיותר שאי אפשר למחוק, והיא
    // גם מציגה את הלקוח כמי ששילם פעמיים. הבדיקה היא על התעודות שלנו כי
    // הן המקום היחיד שבו רשום שהתשלום כבר התקבל.
    //
    // זו הגנה מפני לחיצה כפולה ומפני שני משתמשים במקביל, לא נעילה מלאה:
    // חלון של מילישניות בין הבדיקה להפקה נשאר. נעילה אמיתית הייתה דורשת
    // ישות "חשבונית" משלנו, ובנקודה הזו העלות גדולה מהסיכון.
    if (invoices.length) {
      const alreadyPaid = await DeliveryNote.findOne({
        customer,
        [ledger.f("icountDocNum")]: { $in: invoices },
        [ledger.f("paidAt")]: { $ne: null },
      })
        .select("billing")
        .lean();

      if (alreadyPaid) {
        const paid = ledger.of(alreadyPaid);
        return res.status(409).send({
          message:
            `כבר נרשם תשלום לחשבונית ${paid.icountDocNum}` +
            (paid.receiptDocNum
              ? ` (קבלה ${paid.receiptDocNum})`
              : "") +
            ". לתשלום נוסף יש להפיק קבלה ידנית ב-iCount.",
        });
      }
    }

    // סגירה מיתרת הזכות בלבד: שום כסף לא נכנס עכשיו, ולכן אין קבלה.
    // מותר רק כשהיתרה מכסה את כל החשבונית — אחרת "0 ₪" היה מסמן
    // חשבונית כמשולמת ורושם את כולה כחוב, בלי שאיש התכוון לכך.
    if (!(received > 0)) {
      if (!invoices.length || settlement.balanceBefore + 0.005 < settlement.due) {
        return res.status(400).send({
          message: invoices.length
            ? `יתרת הזכות של הלקוח (${settlement.balanceBefore.toFixed(2)} ₪) אינה מכסה את ` +
              `החשבונית (${settlement.due.toFixed(2)} ₪) — יש להזין את הסכום שהתקבל`
            : "יש להזין סכום חיובי",
        });
      }

      // התנאי paidAt: null בתוך העדכון עצמו הוא הנעילה: לחיצה כפולה
      // מגיעה לכאן פעמיים, ורק הראשונה משנה תעודות ומורידה מהיתרה.
      const paidAt = new Date();
      const claimed = await DeliveryNote.updateMany(
        {
          customer,
          [ledger.f("icountDocNum")]: { $in: invoices },
          [ledger.f("status")]: "billed",
          [ledger.f("paidAt")]: null,
        },
        {
          $set: {
            [ledger.f("paidAt")]: paidAt,
            [ledger.f("paidFromBalance")]: true,
            ...(remarks ? { [ledger.f("receiptRemarks")]: remarks } : {}),
          },
        }
      );
      if (!claimed.modifiedCount) {
        return res.status(409).send({ message: "החשבונית כבר סומנה כמשולמת — יש לרענן את המסך" });
      }

      try {
        await customerBalance.record({
          customer,
          kind: "fromBalance",
          delta: settlement.delta,
          received: 0,
          invoiceTotal: settlement.due,
          totalSource: settlement.source,
          invoices: settlement.invoices,
          createdBy: adminName(req),
        });
      } catch (balanceErr) {
        // בלי התנועה החשבונית הייתה נשארת "שולמה" בזמן שהיתרה לא ירדה,
        // והלקוח היה מקבל אותה בחינם. כאן אין מסמך מס שכבר יצא, ולכן
        // אפשר פשוט להחזיר את הסימון — לפי אותו paidAt, כדי לא לגעת
        // בסימון של בקשה אחרת.
        await DeliveryNote.updateMany(
          {
            customer,
            [ledger.f("icountDocNum")]: { $in: invoices },
            [ledger.f("paidFromBalance")]: true,
            [ledger.f("paidAt")]: paidAt,
          },
          {
            $unset: {
              [ledger.f("paidAt")]: "",
              [ledger.f("paidFromBalance")]: "",
              [ledger.f("receiptRemarks")]: "",
            },
          }
        ).catch((undoErr) =>
          console.error(
            `[billing] חשבונית ${invoices.join(", ")} סומנה כמשולמת מהיתרה אך היתרה לא ` +
              `עודכנה, וביטול הסימון נכשל: ${undoErr.message}\n` +
              `          יש להפחית ידנית ${settlement.due.toFixed(2)} ₪ בכרטיס הלקוח`
          )
        );
        throw new Error(`החשבונית לא נסגרה — עדכון יתרת הלקוח נכשל: ${balanceErr.message}`);
      }

      return res.send({
        message:
          `חשבונית ${invoices.join(", ")} נסגרה מיתרת הזכות · ` +
          balanceText(settlement.balanceAfter),
        notesMarkedPaid: claimed.modifiedCount,
        fromBalance: true,
        balance: settlement.balanceAfter,
      });
    }

    const doc = await createReceipt({
      customerId: customer,
      amount: received,
      method,
      forInvoices: invoices,
      details: details || {},
      remarks,
      emailDocument: typeof emailDocument === "boolean" ? emailDocument : undefined,
    });

    // סימון התעודות של אותן חשבוניות כמשולמות. בלי זה החשבונית הייתה
    // ממשיכה להופיע כחוב בדוח הגבייה גם אחרי שהכסף התקבל.
    //
    // אחרי ההפקה ולא לפניה: הקבלה כבר קיימת ב-iCount ואי אפשר לבטלה,
    // ולכן סימון מוקדם היה יוצר "שולם" על קבלה שלא נוצרה. כשלון בסימון
    // אינו מפיל את התשובה — הקבלה תקינה — אבל נרשם ללוג.
    let marked = 0;
    if (invoices.length) {
      try {
        const upd = await DeliveryNote.updateMany(
          {
            customer,
            [ledger.f("icountDocNum")]: { $in: invoices },
            [ledger.f("status")]: "billed",
          },
          {
            $set: {
              [ledger.f("receiptDocNum")]: doc.docNum,
              [ledger.f("receiptDocUrl")]: doc.url || null,
              [ledger.f("receiptEmailedTo")]: doc.emailedTo || null,
              ...(remarks ? { [ledger.f("receiptRemarks")]: remarks } : {}),
              [ledger.f("paidAt")]: new Date(),
            },
          }
        );
        marked = upd.modifiedCount;
      } catch (markErr) {
        console.error(
          `[billing] קבלה ${doc.docNum} הופקה אך סימון התשלום נכשל: ${markErr.message}\n` +
            `          חשבוניות: ${invoices.join(", ")} — יש לסמן ידנית`
        );
      }
    }

    // אחרי ההפקה, מאותה סיבה כמו הסימון: הקבלה כבר קיימת, וכשלון כאן
    // אינו מבטל אותה. אבל יתרה שלא עודכנה היא כסף של לקוח שנשכח, ולכן
    // התשובה אומרת זאת במפורש ולא רק הלוג.
    let balance = null;
    let balanceError = null;
    try {
      await customerBalance.record({
        customer,
        kind: "payment",
        delta: settlement.delta,
        received,
        invoiceTotal: settlement.due,
        totalSource: settlement.source,
        invoices: settlement.invoices,
        receiptDocNum: doc.docNum,
        createdBy: adminName(req),
      });
      balance = settlement.balanceAfter;
    } catch (balanceErr) {
      balanceError = balanceErr.message;
      console.error(
        `[billing] קבלה ${doc.docNum} הופקה אך עדכון יתרת הלקוח נכשל: ${balanceErr.message}\n` +
          `          יש לתקן ידנית בכרטיס הלקוח: ${settlement.delta.toFixed(2)} ₪`
      );
    }

    res.send({
      message:
        `קבלה ${doc.docNum} הופקה${marked ? ` · ${marked} תעודות סומנו כמשולמות` : ""}` +
        (balanceError
          ? ` · ⚠️ יתרת הלקוח לא עודכנה — יש לתקן ידנית ${settlement.delta.toFixed(2)} ₪`
          : settlement.delta !== 0 || settlement.balanceBefore !== 0
          ? ` · ${balanceText(balance)}`
          : ""),
      notesMarkedPaid: marked,
      balance,
      ...doc,
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * אימות הסינון המשותף למסכים שמסננים לפי לקוח וטווח ימים (קבלות, דוח
 * רכישות): מזהה פסול היה מפוצץ את השאילתה ב-CastError ומחזיר 500 סתמי,
 * ותאריך פסול שנבלע בשקט מציג רשימה מלאה שנראית כמו תוצאה של הסינון.
 *
 * @returns {string|null} הודעת השגיאה, או null כשהקלט תקין
 */
const invalidCustomerDateRange = ({ customer, from, to } = {}) => {
  if (customer && !isValidId(customer)) return "מזהה לקוח לא תקין";

  for (const [label, value] of [["ההתחלה", from], ["הסיום", to]]) {
    if (value && !isDayString(value)) {
      return `תאריך ${label} אינו תקין (נדרש YYYY-MM-DD)`;
    }
  }

  if (isDayString(from) && isDayString(to) && from > to) {
    return "תאריך הסיום מוקדם מתאריך ההתחלה";
  }

  return null;
};

/**
 * כל הקבלות שהופקו דרך המערכת, לפי טווח תאריכי תשלום ולקוח.
 *
 * הרשימה נבנית מהתעודות שסומנו כמשולמות (lib/billing/receipts), ולכן
 * הסכום שבה הוא אומדן וקבלה שהופקה ידנית ב-iCount לא תופיע. המסך אומר
 * את זה במפורש כדי שלא ישמש להתאמת בנק.
 */
const getReceipts = async (req, res) => {
  try {
    const { customer, from, to } = req.query;

    const invalid = invalidCustomerDateRange(req.query);
    if (invalid) return res.status(400).send({ message: invalid });

    res.send({ receipts: await listReceipts({ customerId: customer, from, to }) });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * דוח רכישות לקוחות — "מה קנו, ובאילו תעודות".
 *
 * נבנה מתעודות המשלוח (lib/billing/purchaseReport) ולא מההזמנות, כי
 * התעודה היא מה שנמסר בפועל וההזמנה היא מה שהתבקש.
 *
 * ?source=orders|notes&from=YYYY-MM-DD&to=YYYY-MM-DD&customer=<id>&kind=auto|manual
 *
 * source=orders (ברירת מחדל) — מה הוזמן, ההיסטוריה המלאה.
 * source=notes — מה נמסר וחויב בפועל. kind רלוונטי לתעודות בלבד.
 *
 * כשמועבר customer, גם חתך המוצרים מצטמצם ללקוח הזה — וכך אותו נתיב
 * עונה גם על "מה כל הלקוחות קנו" וגם על "מה הלקוח הזה קנה".
 */
const getCustomerPurchaseReport = async (req, res) => {
  try {
    const { source, customer, from, to, kind, includeCancelled } = req.query;

    const invalid = invalidCustomerDateRange(req.query);
    if (invalid) return res.status(400).send({ message: invalid });

    if (source && !SOURCES.includes(source)) {
      return res.status(400).send({ message: "מקור נתונים לא מוכר" });
    }
    if (kind && !["auto", "manual"].includes(kind)) {
      return res.status(400).send({ message: "סוג תעודה לא מוכר" });
    }
    // סינון שאינו רלוונטי למקור נדחה ולא נבלע: דוח שמתעלם בשקט מסינון
    // שנשלח אליו מציג יותר שורות ממה שהתבקש, בלי שאיש יידע
    if (kind && source === "orders") {
      return res
        .status(400)
        .send({ message: "סוג תעודה רלוונטי רק לדוח שמבוסס על תעודות משלוח" });
    }

    res.send(
      await customerPurchaseReport({
        source,
        customerId: customer,
        from,
        to,
        kind,
        includeCancelled: includeCancelled === "true",
      })
    );
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * עמוד ריכוז — כמה יצא בתעודות וכמה בחשבוניות בטווח, בכסף
 * (lib/billing/summaryReport).
 *
 * ?from=YYYY-MM-DD&to=YYYY-MM-DD&customer=<id>
 */
/** כמה כל לקוח חייב, לפי חודש. ?customer= מצמצם ללקוח אחד. */
const getDebtReport = async (req, res) => {
  try {
    const customer = typeof req.query.customer === "string" ? req.query.customer : "";
    if (req.query.customer && !isValidId(customer)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }
    res.send(await debtReport({ customerId: customer || undefined }));
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const getSummaryReport = async (req, res) => {
  try {
    const { customer, from, to } = req.query;

    const invalid = invalidCustomerDateRange(req.query);
    if (invalid) return res.status(400).send({ message: invalid });

    res.send(await summaryReport({ customerId: customer, from, to }));
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * ייצוא מסמכי המס להנהלת החשבונות, ישירות מ-iCount
 * (lib/billing/accountingExport).
 *
 * ?from=YYYY-MM-DD&to=YYYY-MM-DD&types=invoice,refund,receipt,invrec
 */
const getAccountingExport = async (req, res) => {
  try {
    const { from, to } = req.query;
    if (!isDayString(from) || !isDayString(to)) {
      return res.status(400).send({ message: "יש לבחור מתאריך ועד תאריך" });
    }
    const invalid = invalidCustomerDateRange({ from, to });
    if (invalid) return res.status(400).send({ message: invalid });

    const types = String(req.query.types || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    res.send(await accountingExport({ from, to, types }));
  } catch (err) {
    res.status(err.status || 500).send({ message: err.message });
  }
};

// ---------- הצעות מחיר ----------

/**
 * תמחור מקדים — מה יעלו הפריטים ללקוח הזה, לפני שמפיקים משהו.
 * זה מה שמאפשר למסך להציג מחירים תוך כדי בניית ההצעה.
 */
const priceItems = async (req, res) => {
  try {
    const { customer, items } = req.body || {};
    if (!customer) return res.status(400).send({ message: "חסר מזהה לקוח" });
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).send({ message: "חסרים פריטים" });
    }
    if (items.length > MAX_ITEMS_PER_REQUEST) {
      return res.status(400).send({
        message: `יותר מדי פריטים בבקשה (${items.length}). המקסימום הוא ${MAX_ITEMS_PER_REQUEST}`,
      });
    }

    const priced = await priceItemsForCustomer(customer, items);
    res.send({ items: priced, quality: priceQuality(priced) });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

const createQuote = async (req, res) => {
  try {
    const { customer, items, validDays, discount, notes } = req.body || {};
    if (!customer) return res.status(400).send({ message: "חסר מזהה לקוח" });
    if (Array.isArray(items) && items.length > MAX_ITEMS_PER_REQUEST) {
      return res.status(400).send({
        message: `יותר מדי פריטים בהצעה (${items.length}). המקסימום הוא ${MAX_ITEMS_PER_REQUEST}`,
      });
    }

    const result = await quotes.create({
      customerId: customer,
      items,
      validDays: Number(validDays) || undefined,
      discount: Number(discount) || 0,
      notes,
      createdBy: adminName(req),
    });

    res.status(201).send({
      message: `הצעת מחיר ${result.quote.number} הופקה`,
      ...result,
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

const getQuotes = async (req, res) => {
  try {
    const { status, customer } = req.query;
    const { page, limit, skip } = safePaging(req.query);

    const query = {};
    if (status) query.status = status;
    if (customer) query.customer = customer;

    const [list, total] = await Promise.all([
      Quote.find(query).sort({ number: -1 }).skip(skip).limit(limit).lean(),
      Quote.countDocuments(query),
    ]);

    res.send({ quotes: list, total, page, limit });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const getQuote = async (req, res) => {
  try {
    const quote = await withContactPhone(await Quote.findById(req.params.id).lean());
    if (!quote) return res.status(404).send({ message: "הצעת מחיר לא נמצאה" });
    res.send({ ...quote, totals: calculateVat(quote) });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const acceptQuote = async (req, res) => {
  try {
    const quote = await quotes.accept(req.params.id, { orderId: req.body?.orderId });
    res.send({ message: `הצעה ${quote.number} סומנה כמאושרת`, quote });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

const rejectQuote = async (req, res) => {
  try {
    const quote = await quotes.reject(req.params.id, req.body?.reason);
    res.send({ message: `הצעה ${quote.number} סומנה כנדחתה`, quote });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * עריכת הצעת מחיר קיימת — שורות, כמויות, מחירים והערות.
 */
const updateQuote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה הצעה לא תקין" });
    }
    const { items, notes } = req.body || {};
    if (Array.isArray(items) && items.length > MAX_ITEMS_PER_REQUEST) {
      return res.status(400).send({
        message: `יותר מדי פריטים בהצעה (${items.length}). המקסימום הוא ${MAX_ITEMS_PER_REQUEST}`,
      });
    }

    const result = await quotes.update(req.params.id, { items, notes });
    res.send({ message: `הצעת מחיר ${result.quote.number} עודכנה`, ...result });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * שכפול הצעת מחיר.
 */
const duplicateQuote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה הצעה לא תקין" });
    }
    const quote = await quotes.duplicate(req.params.id, {
      validDays: Number(req.body?.validDays) || undefined,
      createdBy: adminName(req),
    });
    res.status(201).send({ message: `הצעת מחיר ${quote.number} נוצרה כהעתק`, quote });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * הפקת תעודת משלוח (או חשבונית) מהצעת מחיר, בלחיצה אחת.
 *
 * המקרה: הלקוח אישר את ההצעה, והסחורה יוצאת. במקום להקליד את השורות
 * מחדש בטופס התעודה, ההצעה עצמה הופכת למסמך — עם המחירים שסוכמו בה.
 */
const convertQuote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה הצעה לא תקין" });
    }

    const target = req.body?.target || "deliveryNote";
    // idempotencyKey אינו מתקבל מהמסך בכוונה: הוא נגזר מההצעה עצמה
    // (lib/billing/quotes.convert), כדי ששתי לחיצות נפרדות לא יוכלו
    // להפיק שתי תעודות על אותה סחורה.
    const result = await quotes.convert(req.params.id, {
      target,
      issuedBy: adminName(req),
    });

    const nums = (result.invoices || []).map((i) => i.docNum).join(", ");
    res.status(201).send({
      message: nums
        ? `תעודת משלוח ${result.note.number} וחשבונית ${nums} הופקו מהצעה ${result.quote.number}`
        : `תעודת משלוח ${result.note.number} הופקה מהצעה ${result.quote.number}`,
      quote: result.quote,
      note: ledger.normalize(result.note.toObject ? result.note.toObject() : result.note),
      invoices: result.invoices || [],
    });
  } catch (err) {
    // התעודה נוצרה והחשבונית נכשלה — המסך חייב לדעת ששניהם קרו, אחרת
    // מישהו ילחץ שוב ויקבל שתי תעודות
    res.status(400).send({
      message: err.message,
      note: err.note ? ledger.normalize(err.note.toObject ? err.note.toObject() : err.note) : undefined,
    });
  }
};

// ---------- תעודות זיכוי ----------
//
// תעודת משלוח זיכוי (אצלנו) וחשבונית הזיכוי שמופקת ממנה (ב-iCount).
// הפירוט ב-lib/billing/creditNotes.

/** מה שנשלח מהטופס, במבנה ש-creditNotes מצפה לו. משותף לתצוגה המקדימה ולהפקה. */
const creditInput = (body = {}) => ({
  customerId: body.customer,
  items: body.items,
  discount: Number(body.discount) || 0,
  // רק false מפורש מכבה את הנחת הלקוח; שדה חסר נשאר ברירת המחדל
  applyCustomerDiscount: body.applyCustomerDiscount !== false,
});

const creditItemsError = (items) => {
  if (!Array.isArray(items) || !items.length) return "חסרות שורות לזיכוי";
  if (items.length > MAX_ITEMS_PER_REQUEST) {
    return `יותר מדי שורות בזיכוי (${items.length}). המקסימום הוא ${MAX_ITEMS_PER_REQUEST}`;
  }
  return null;
};

const sendCreditNote = (note) => ({
  ...ledger.normalize(note),
  totals: calculateVat(note),
});

const previewCreditNote = async (req, res) => {
  try {
    const invalid = creditItemsError(req.body?.items);
    if (invalid) return res.status(400).send({ message: invalid });

    res.send(await creditNotes.preview(creditInput(req.body)));
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * הפקת תעודת משלוח זיכוי, ואם התבקש (issueInvoice) — גם חשבונית זיכוי מיד.
 *
 * כשהתעודה נשמרה והחשבונית נכשלה מוחזר 201 עם invoiceError ולא שגיאה:
 * התעודה קיימת, והמסך חייב לדעת זאת — אחרת מי שלחץ ימלא את הטופס שוב
 * ויקבל שתי תעודות על אותה סחורה.
 */
const createCreditNote = async (req, res) => {
  try {
    const body = req.body || {};
    const invalid = creditItemsError(body.items);
    if (invalid) return res.status(400).send({ message: invalid });

    const { note, created } = await creditNotes.create({
      ...creditInput(body),
      reason: body.reason,
      notes: body.notes,
      originalDocNum: body.originalDocNum,
      issuedBy: adminName(req),
      idempotencyKey: body.idempotencyKey,
    });

    // שליחה חוזרת של טופס שכבר הפיק הכל (לחיצה כפולה, ניסיון חוזר אחרי
    // תקלת רשת): מחזירים את מה שכבר קיים, ולא שגיאת "כבר הופקה"
    const existing = created ? null : ledger.normalize(note).billing;
    if (body.issueInvoice && existing?.status === "billed") {
      return res.send({
        message: `חשבונית זיכוי ${existing.creditDocNum} כבר הופקה מהטופס הזה (תעודת זיכוי ${note.number})`,
        note: sendCreditNote(note),
        creditDocNum: existing.creditDocNum,
        url: existing.creditDocUrl,
        emailedTo: existing.creditDocEmailedTo || null,
      });
    }

    if (!body.issueInvoice) {
      return res.status(created ? 201 : 200).send({
        message: created
          ? `תעודת משלוח זיכוי ${note.number} הופקה`
          : `תעודת משלוח זיכוי ${note.number} כבר הופקה מהטופס הזה`,
        note: sendCreditNote(note),
      });
    }

    try {
      const issued = await creditNotes.issueInvoice(note._id, {
        emailDocument:
          typeof body.emailDocument === "boolean" ? body.emailDocument : undefined,
      });
      res.status(201).send({
        message: `חשבונית זיכוי ${issued.creditDocNum} הופקה (תעודת זיכוי ${note.number})`,
        note: sendCreditNote(issued.note),
        creditDocNum: issued.creditDocNum,
        url: issued.url,
        emailedTo: issued.emailedTo,
      });
    } catch (err) {
      const fresh = await CreditNote.findById(note._id).lean().catch(() => null);
      res.status(201).send({
        message: `תעודת זיכוי ${note.number} נשמרה, אך ${err.message}`,
        invoiceError: err.message,
        note: sendCreditNote(fresh || note),
      });
    }
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

const getCreditNotes = async (req, res) => {
  try {
    const { status } = req.query;
    const { page, limit, skip } = safePaging(req.query);

    // מחרוזת בלבד: ?customer[$ne]=x מגיע מ-express כאובייקט, ואסור שייכנס
    // לשאילתה כמו שהוא
    const customer = typeof req.query.customer === "string" ? req.query.customer : "";
    if (req.query.customer && !isValidId(customer)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }

    const query = {};
    if (customer) query.customer = customer;
    // "open" ו-"cancelled" נקבעים לפי הרישום האמיתי גם בדמו, כמו בתעודות
    // המשלוח; "billed" הוא מצב של הכיס הפעיל
    if (status === "open") Object.assign(query, ledger.openQuery());
    else if (status === "cancelled") query["billing.status"] = "cancelled";
    else if (status === "billed" || status === "netted") query[ledger.f("status")] = status;

    // חיפוש לפי מספר התעודה, החשבונית שסגרה אותה, או הלקוח (בצילום שעליה)
    const search = String(req.query.search || "").trim().slice(0, 80);
    if (search) {
      const rx = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
      query.$or = [
        { "customerSnapshot.name": rx },
        { "customerSnapshot.customerNumber": rx },
        ...(/^\d+$/.test(search)
          ? [
              { number: Number(search) },
              { [ledger.f("creditDocNum")]: search },
              { [ledger.f("invoiceDocNum")]: search },
            ]
          : []),
      ];
    }

    const [list, total] = await Promise.all([
      CreditNote.find(query).sort({ number: -1 }).skip(skip).limit(limit).lean(),
      CreditNote.countDocuments(query),
    ]);

    res.send({ creditNotes: list.map(sendCreditNote), total, page, limit });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/** חשבוניות הזיכוי שהופקו, אחת לכל מסמך (גם מרוכזת שמכסה כמה תעודות). */
const getIssuedCreditInvoices = async (req, res) => {
  try {
    const customer = typeof req.query.customer === "string" ? req.query.customer : "";
    if (req.query.customer && !isValidId(customer)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }
    const search = typeof req.query.search === "string" ? req.query.search : "";
    res.send({ docs: await creditNotes.listIssued({ customerId: customer || undefined, search }) });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const getCreditNote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודת זיכוי לא תקין" });
    }
    const note = await CreditNote.findById(req.params.id).lean();
    if (!note) return res.status(404).send({ message: "תעודת הזיכוי לא נמצאה" });
    res.send(sendCreditNote(note));
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/** הפקת חשבונית זיכוי ב-iCount מתעודת זיכוי פתוחה. */
const issueCreditNoteInvoice = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודת זיכוי לא תקין" });
    }
    const issued = await creditNotes.issueInvoice(req.params.id, {
      originalDocNum: req.body?.originalDocNum,
      emailDocument:
        typeof req.body?.emailDocument === "boolean" ? req.body.emailDocument : undefined,
    });
    res.send({
      message: `חשבונית זיכוי ${issued.creditDocNum} הופקה מתעודת זיכוי ${issued.note.number}`,
      note: sendCreditNote(issued.note),
      creditDocNum: issued.creditDocNum,
      url: issued.url,
      emailedTo: issued.emailedTo,
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/** התעודות הפתוחות לפי לקוח — התצוגה המקדימה של החשבונית המרוכזת. */
const previewConsolidatedCredit = async (req, res) => {
  try {
    res.send(await creditNotes.consolidatedPreview());
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * חשבונית זיכוי מרוכזת ללקוח אחד. המסך קורא לזה לקוח אחרי לקוח, ולא
 * בקשה אחת לכולם: עשרות הפקות ב-iCount בבקשה אחת עוברות את זמן ההמתנה
 * של השרת, והמסך לא יודע מה הופק ומה לא.
 */
const issueConsolidatedCredit = async (req, res) => {
  try {
    if (!isValidId(req.params.customerId)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }
    const { docs, errors } = await creditNotes.issueConsolidated({
      customerId: req.params.customerId,
      noteIds: req.body?.noteIds,
      emailDocument:
        typeof req.body?.emailDocument === "boolean" ? req.body.emailDocument : undefined,
    });
    // לקוח עם פיצול מקבל כמה חשבוניות. אם אף אחת לא הופקה — שגיאה; אם
    // חלק הופקו — 200 עם שתי הרשימות, כדי שהמסך יראה מה הופק ומה לא
    if (!docs.length) {
      return res.status(400).send({ message: errors.map((e) => e.message).join(" · "), errors });
    }
    res.send({
      message: `הופקו ${docs.length} חשבוניות זיכוי: ${docs.map((d) => d.creditDocNum).join(", ")}`,
      docs,
      errors,
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

const cancelCreditNote = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).send({ message: "מזהה תעודת זיכוי לא תקין" });
    }
    const note = await creditNotes.cancel(req.params.id, req.body?.reason);
    res.send({ message: `תעודת זיכוי ${note.number} בוטלה`, note: sendCreditNote(note) });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

// ---------- כללי ----------

/**
 * ריכוז התעודות של חשבונית — הנספח שמצורף אליה.
 *
 * החשבונית עצמה נושאת שורת ריכוז לכל קטגוריה, ובראשה טבלת מספרי התעודות.
 * המסך הזה הוא אותה טבלה בגרסה מלאה ומודפסת: מספר תעודה, תאריך, מספר
 * הפנקס הידני, הקטגוריות שבה והסכום — מה שמאפשר ללקוח ולרואה החשבון
 * להצליב את החשבונית מול הניירות שהתקבלו.
 *
 * נבנה מהתעודות ולא נשמר: "מה סגרה החשבונית" היא תמיד שאלה על התעודות,
 * ורשומה מקבילה שנשמרת בנפרד הייתה יכולה להיפרד מהן.
 */
const getInvoiceNotes = async (req, res) => {
  try {
    const docNum = String(req.params.docnum || "").trim();
    if (!docNum) return res.status(400).send({ message: "חסר מספר חשבונית" });

    // ?items=1 מחזיר גם את השורות עצמן. הנספח המודפס אינו זקוק להן
    // (הוא טבלת תעודות, לא טבלת מוצרים), ומסך התיקון אינו יכול בלעדיהן.
    const withItems = String(req.query.items || "") === "1";

    const data = await loadInvoiceNotes(docNum, { withItems });
    if (!data) {
      return res.status(404).send({ message: `לא נמצאו תעודות לחשבונית ${docNum}` });
    }
    res.send(data);
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/** שליחה ידנית של דף הפירוט ללקוח, לחשבונית שכבר הופקה. */
const emailInvoiceNotesDoc = async (req, res) => {
  try {
    const docNum = String(req.params.docnum || "").trim();
    // cleanEmail מסיר גם תווים סמויים (RLM) שנדבקים בהעתקה מוואטסאפ או מאקסל
    const to = String(Customer.cleanEmail(String(req.body?.to || "")) || "").trim().toLowerCase();
    if (isDemoMode()) {
      return res.status(409).send({ message: "במצב דמו לא נשלחים מיילים ללקוחות" });
    }
    // נמען יחיד: מפריד או סוגריים היו מתפרשים בשליחה ככמה כתובות
    if (!isDeliverableEmail(to) || /[,;:<>()"]/.test(to)) {
      return res.status(400).send({ message: "יש להזין כתובת מייל תקינה" });
    }
    const sent = await sendInvoiceNotes(docNum, to);
    res.send({ message: `הפירוט נשלח אל ${to}`, ...sent });
  } catch (err) {
    res.status(err.status || 500).send({ message: err.message });
  }
};

/**
 * חשבוניות של לקוח — הבסיס למסך "מה הלקוח חייב" בכרטיס הלקוח.
 */
/** יתרת הלקוח והתנועות שהרכיבו אותה. */
const getCustomerBalance = async (req, res) => {
  try {
    const { customerId } = req.params;
    if (!isValidId(customerId)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }
    res.send(await customerBalance.history(customerId));
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * תיקון ידני של יתרת הלקוח — למשל כסף שהוחזר לו בהעברה, או יתרה
 * שהייתה קיימת לפני שהמערכת התחילה לנהל אותה. אינו מפיק שום מסמך.
 */
const adjustCustomerBalance = async (req, res) => {
  try {
    const { customerId } = req.params;
    if (!isValidId(customerId)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }
    if (!(await Customer.exists({ _id: customerId }))) {
      return res.status(404).send({ message: "לקוח לא נמצא" });
    }

    const balance = await customerBalance.adjust({
      customerId,
      delta: req.body?.delta,
      reason: req.body?.reason,
      createdBy: adminName(req),
    });
    res.send({ message: `היתרה עודכנה · ${balanceText(balance)}`, balance });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

const getCustomerOpenInvoices = async (req, res) => {
  try {
    const invoices = await listInvoices({ customerId: req.params.customerId });
    res.send({ invoices });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * כל המסמכים של לקוח במקום אחד: תעודות משלוח, חשבוניות והצעות מחיר.
 *
 * מאוחד בקריאה אחת ולא שלוש: כרטיס הלקוח נטען פעם אחת, ושלוש קריאות
 * מקבילות רק היו מאיטות אותו בלי להוסיף דבר.
 *
 * הכל מוחזר בלי הגבלה — לקוח ותיק צובר מאות תעודות ורוצים לראות את
 * כולן. כדי שזה לא ינפח את הבקשה, מערך השורות עצמו לא נשלח: הוא נחוץ
 * רק כדי להציג "16 שורות", ולכן נספר בשרת ב-$size. תעודה ממוצעת היא
 * עשרות שורות, ומאות תעודות עם השורות שלהן היו מגיעות למגה-בייטים.
 */
const getCustomerDocuments = async (req, res) => {
  try {
    const { customerId } = req.params;
    if (!isValidId(customerId)) {
      return res.status(400).send({ message: "מזהה לקוח לא תקין" });
    }

    const [notes, openNotes, quoteList, invoices, receiptList, customer] = await Promise.all([
      DeliveryNote.aggregate([
        // ההמרה לכיס הפעיל נעשית אחרי השליפה (ledger.normalizeAll למטה) —
        // בלעדיה כרטיס הלקוח היה המסך היחיד שמציג את הרישום האמיתי בזמן
        // שכל השאר מציגים דמו
        { $match: { customer: new mongoose.Types.ObjectId(String(customerId)) } },
        { $sort: { number: -1 } },
        {
          $project: {
            number: 1,
            issuedAt: 1,
            total: 1,
            billing: 1,
            // כרטיס הלקוח צריך להבדיל בין תעודה מהזמנה לתעודת משקל ידנית —
            // בלי זה שתי תעודות לאותו יום נראות כמו כפילות
            kind: 1,
            manualReference: 1,
            itemCount: { $size: { $ifNull: ["$items", []] } },
          },
        },
      ]),
      DeliveryNote.countDocuments({ customer: customerId, ...ledger.openQuery() }),
      Quote.aggregate([
        { $match: { customer: new mongoose.Types.ObjectId(String(customerId)) } },
        { $sort: { number: -1 } },
        {
          $project: {
            number: 1,
            createdAt: 1,
            total: 1,
            status: 1,
            validUntil: 1,
            itemCount: { $size: { $ifNull: ["$items", []] } },
          },
        },
      ]),
      listInvoices({ customerId }),
      // הקבלות של הלקוח. אותה פונקציה שמזינה את מסך הקבלות — כדי שכרטיס
      // הלקוח לא יחשב "מה שולם" בדרך משלו ויסתור את המסך המלא
      listReceipts({ customerId }),
      // רק השם, לכותרת מסך "מסמכי לקוח". נשלף כאן ולא בקריאה נפרדת
      // לכרטיס הלקוח: זו שאילתה אחת על המפתח הראשי, בתוך אותו Promise.all,
      // והיא חוסכת מהדפדפן למשוך את מסמך הלקוח המלא (שכולל גם את הסיסמה)
      // רק כדי להציג שם
      Customer.findById(customerId).select("name lastName").lean(),
    ]);

    res.send({
      // null כשהמזהה תקין אבל אין לקוח כזה — המסך מבדיל בין "לקוח בלי
      // מסמכים" לבין "לקוח שלא קיים", שנראים אחרת לגמרי למי שמסתכל
      customer: customer
        ? { _id: customer._id, name: customer.name, lastName: customer.lastName }
        : null,
      deliveryNotes: {
        items: ledger.normalizeAll(notes),
        total: notes.length,
        open: openNotes,
      },
      invoices: {
        items: invoices,
        total: invoices.length,
        unpaid: invoices.filter((i) => !i.isPaid).length,
        overdue: invoices.filter((i) => i.isOverdue).length,
        owed: Number(
          invoices.filter((i) => !i.isPaid).reduce((s, i) => s + i.grossEstimate, 0).toFixed(2)
        ),
      },
      receipts: {
        items: receiptList,
        total: receiptList.length,
        // אומדן ולא סכום מחייב, כמו בכל מקום שבו הסכום מחושב מהתעודות
        // ולא נקרא מהמסמך עצמו
        paidEstimate: Number(
          receiptList.reduce((s, r) => s + r.grossEstimate, 0).toFixed(2)
        ),
      },
      quotes: {
        items: quoteList,
        total: quoteList.length,
        open: quoteList.filter((q) => q.status === "open").length,
      },
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/**
 * הסכום האמיתי של חשבונית, מ-iCount.
 *
 * הרשימה מציגה אומדן שמחושב מהתעודות שלנו. לפני רישום תשלום צריך את
 * המספר המחייב — הוא זה שהלקוח משלם, והוא זה שרואה החשבון יראה. קריאה
 * אחת ל-iCount ברגע שפותחים את הדיאלוג, ולא בטעינת כל הרשימה.
 */
const getInvoiceTotal = async (req, res) => {
  try {
    const doc = await getDocument(DOC_TYPES.INVOICE, req.params.docnum);
    const total = Number(doc.totalwithvat ?? doc.doc_total ?? 0);

    res.send({
      docNum: req.params.docnum,
      totalWithVat: total,
      totalBeforeVat: Number(doc.totalsum ?? 0),
      vat: Number(doc.totalvat ?? 0),
      // paid/remaining מאפשרים לזהות תשלום חלקי קודם שנרשם ישירות ב-iCount
      remaining: doc.remaining !== undefined ? Number(doc.remaining) : null,
    });
  } catch (err) {
    // אי אפשר להגיע ל-iCount — לא חוסמים את רישום התשלום, המסך ייפול
    // לאומדן ויציין זאת
    res.status(502).send({ message: err.message });
  }
};

/**
 * חשבונות הבנק של העסק ב-iCount, לשדה "לחשבון" בהעברה בנקאית.
 * נשמר בזיכרון לעשר דקות: החשבונות כמעט לא משתנים, וחלון התשלום נפתח
 * עשרות פעמים ביום. רשימה ריקה נשמרת גם היא — אין בה סוד, רק אין חשבונות.
 */
let bankAccountsCache = null;
const getIcountBankAccounts = async (req, res) => {
  try {
    const key = isDemoMode() ? "demo" : "live";
    if (!bankAccountsCache || bankAccountsCache.key !== key || bankAccountsCache.until < Date.now()) {
      bankAccountsCache = { key, until: Date.now() + 10 * 60 * 1000, accounts: await getBankAccounts() };
    }
    res.send({ accounts: bankAccountsCache.accounts });
  } catch (err) {
    // בלי הרשימה עדיין אפשר להפיק קבלה — רק בלי החשבון שאליו נכנס הכסף
    res.status(502).send({ message: err.message });
  }
};

/** מסמך מ-iCount לפי סוג ומספר — לתצוגה באדמין. */
const getIcountDocument = async (req, res) => {
  try {
    const { doctype, docnum } = req.params;
    if (!Object.values(DOC_TYPES).includes(doctype)) {
      return res.status(400).send({ message: `סוג מסמך לא נתמך: ${doctype}` });
    }
    res.send(await getDocument(doctype, docnum));
  } catch (err) {
    res.status(404).send({ message: err.message });
  }
};

/** סנכרון כרטיס לקוח בודד ל-iCount. */
const syncCustomerToIcount = async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.customerId).select("+erp").lean();
    if (!customer) return res.status(404).send({ message: "לקוח לא נמצא" });

    const { clientId, action } = await syncCustomer(customer);
    res.send({
      message: action === "created" ? "כרטיס הלקוח נוצר ב-iCount" : "כרטיס הלקוח עודכן ב-iCount",
      clientId,
      action,
    });
  } catch (err) {
    res.status(400).send({ message: err.message });
  }
};

/**
 * המצב הפעיל בלבד — בלי לגעת ב-iCount.
 *
 * icountStatus מתחבר מחדש בכל קריאה (ping מאפס את ה-session בכוונה, כדי
 * שהתשובה תהיה בדיקה אמיתית). הבאנר "מצב דמו" יושב על ארבעה מסכים, ואם
 * הוא היה קורא לשם — כל טעינת מסך חיוב הייתה התחברות נוספת ל-iCount,
 * ותקלת רשת אצלם הייתה תולה את המסך עד 30 שניות על שורת אזהרה.
 *
 * ה-cid מגיע מהסביבה ולא מ-iCount, ולכן אין כאן שום קריאה יוצאת.
 */
const icountMode = async (req, res) => {
  try {
    const demo = isDemoMode();
    res.send({
      mode: modeLabel(),
      demo,
      cid: (demo ? process.env.ICOUNT_DEMO_CID : process.env.ICOUNT_CID) || null,
      // מסך סגירת החודש מאתחל ממנו את תיבת "לשלוח במייל", ולכן הוא חייב
      // להופיע כאן בדיוק כמו ב-icountStatus. בדמו התשובה היא תמיד false —
      // baseDoc לא ישלח בשום מקרה, ותיבה מסומנת הייתה משקרת.
      emailDocuments: demo ? false : autoEmailEnabled(),
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

/** בדיקת חיבור ל-iCount — למסך ההגדרות באדמין. */
const icountStatus = async (req, res) => {
  // מדיניות השליחה במייל (BILLING_EMAIL_DOCUMENTS) חוזרת בשני המסלולים:
  // המסכים מציגים לפיה את מצב ההתחלה של תיבת "שלח ללקוח", ותיבה שמנחשת
  // "כן" בזמן שהמדיניות כבויה הייתה מדליקה שליחה שמישהו כיבה בכוונה.
  // בדמו baseDoc חוסם שליחה בכל מקרה, ולכן "המדיניות פעילה" הוא דיווח
  // שקרי — המסך היה מסמן תיבת שליחה על מסמכים שלא יישלחו
  const emailDocuments = isDemoMode() ? false : autoEmailEnabled();

  try {
    res.send({ connected: true, emailDocuments, ...(await ping()) });
  } catch (err) {
    // גם כשהחיבור נכשל הממשק חייב לדעת באיזה מצב הוא. אחרת מסך שלא הצליח
    // להתחבר ייראה זהה בדמו ובאמת, וזו הטעות היקרה מכולן.
    res.status(503).send({
      connected: false,
      emailDocuments,
      mode: modeLabel(),
      demo: isDemoMode(),
      message: err.message,
    });
  }
};

// --- מסך הדמו ---
//
// כל המסלולים כאן נופלים ב-409 כשהמערכת מחוברת לחשבון האמיתי (assertDemo
// בתוך lib/billing/demo). 409 ולא 400: הבקשה תקינה, המצב הוא שאינו מתאים.

const demoError = (res, err) =>
  res.status(/רק כש-ICOUNT_MODE=demo/.test(err.message) ? 409 : 400).send({
    message: err.message,
    demo: isDemoMode(),
  });

/** רשימות למילוי הטפסים במסך הדמו. */
const demoOptions = async (req, res) => {
  try {
    const [{ customers, total }, notes] = await Promise.all([
      demo.listDemoCustomers(),
      demo.listDemoSources(),
    ]);
    res.send({
      demo: isDemoMode(),
      customers,
      deliveryNotes: notes,
      sampleItems: demo.SAMPLE_ITEMS,
      // כמה לקוחות באמת קיימים. כשהמספר גדול מאורך הרשימה המסך מציין
      // זאת, במקום להציג רשימה חלקית כאילו היא מלאה
      customersTotal: total,
    });
  } catch (err) {
    demoError(res, err);
  }
};

/** הפקת חשבונית הדגמה. */
const createDemoInvoice = async (req, res) => {
  try {
    const { deliveryNoteId, customerId } = req.body || {};
    if (deliveryNoteId && !isValidId(deliveryNoteId)) {
      return res.status(400).send({ message: "מזהה תעודת משלוח אינו תקין" });
    }
    if (customerId && !isValidId(customerId)) {
      return res.status(400).send({ message: "מזהה לקוח אינו תקין" });
    }
    res.send(await demo.issueDemoInvoice({ deliveryNoteId, customerId }));
  } catch (err) {
    demoError(res, err);
  }
};

/** הסכומים כפי ש-iCount מחזיר אותם, לצד האומדן שלנו. */
const getDemoTotal = async (req, res) => {
  try {
    res.send(await demo.fetchDemoTotal(req.params.docnum));
  } catch (err) {
    demoError(res, err);
  }
};

/** זיכוי חשבונית הדגמה. */
const createDemoCredit = async (req, res) => {
  try {
    const { docNum, reason } = req.body || {};
    if (!docNum) return res.status(400).send({ message: "חסר מספר חשבונית לזיכוי" });
    res.send(await demo.issueDemoCredit({ docNum, reason }));
  } catch (err) {
    demoError(res, err);
  }
};

/** קבלה על חשבונית הדגמה. */
const createDemoReceipt = async (req, res) => {
  try {
    const { docNum, method, amount } = req.body || {};
    if (!docNum) return res.status(400).send({ message: "חסר מספר חשבונית לקבלה" });
    res.send(await demo.issueDemoReceipt({ docNum, method, amount }));
  } catch (err) {
    demoError(res, err);
  }
};

module.exports = {
  createDeliveryNote,
  createManualDeliveryNote,
  getPendingManualItems,
  getDeliveryNotes,
  exportDeliveryNotes,
  getDeliveryNote,
  getDeliveryNoteByOrder,
  getInvoices,
  getInvoiceTotal,
  getInvoiceNotes,
  emailInvoiceNotesDoc,
  cancelDeliveryNote,
  updateDeliveryNote,
  duplicateDeliveryNote,
  billDeliveryNote,
  reprintDeliveryNote,
  markDeliveryNoteOriginalPrinted,
  getDeliveryNotePrintStatus,
  previewMonth,
  openCustomers,
  getNotesMonth,
  setNotesMonth,
  closeMonth,
  creditInvoice,
  reissueInvoiceDoc,
  createReceiptForPayment,
  getIcountBankAccounts,
  getCustomerBalance,
  adjustCustomerBalance,
  getReceipts,
  priceItems,
  createQuote,
  getQuotes,
  getQuote,
  updateQuote,
  acceptQuote,
  rejectQuote,
  duplicateQuote,
  convertQuote,
  previewCreditNote,
  createCreditNote,
  getCreditNotes,
  getIssuedCreditInvoices,
  getCreditNote,
  issueCreditNoteInvoice,
  previewConsolidatedCredit,
  issueConsolidatedCredit,
  cancelCreditNote,
  getCustomerOpenInvoices,
  getCustomerDocuments,
  getCustomerPurchaseReport,
  getSummaryReport,
  getDebtReport,
  getAccountingExport,
  icountMode,
  demoOptions,
  createDemoInvoice,
  createDemoCredit,
  createDemoReceipt,
  getDemoTotal,
  getIcountDocument,
  syncCustomerToIcount,
  icountStatus,
};
