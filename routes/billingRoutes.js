// routes/billingRoutes.js
//
// כל המסלולים כאן מוגנים ב-isAdmin. אין כאן שום דבר שלקוח אמור להגיע אליו:
// הפקת מסמך מס היא פעולה בלתי הפיכה, וגם קריאה בלבד חושפת נתוני חיוב של
// לקוחות אחרים.

const express = require("express");
const router = express.Router();
const { isAdmin } = require("../config/auth");
const billingController = require("../controller/billingController");

// --- iCount ---
router.get("/icount/status", isAdmin, billingController.icountStatus);
// המצב בלבד, בלי קריאה ל-iCount — זה מה שהבאנר במסכי החיוב קורא
router.get("/icount/mode", isAdmin, billingController.icountMode);
router.post("/icount/sync-customer/:customerId", isAdmin, billingController.syncCustomerToIcount);
router.get("/icount/document/:doctype/:docnum", isAdmin, billingController.getIcountDocument);
// חשבונות הבנק של העסק — לבחירת החשבון שאליו נכנסה העברה בנקאית בקבלה
router.get("/icount/bank-accounts", isAdmin, billingController.getIcountBankAccounts);

// --- מסך דמו ---
// זמין רק כש-ICOUNT_MODE=demo; אחרת כל אחד מהם מחזיר 409 (הבדיקה בשכבת
// lib/billing/demo, כדי שגם קריאה מסקריפט תיחסם ולא רק מהמסלול)
router.get("/demo/options", isAdmin, billingController.demoOptions);
router.post("/demo/invoice", isAdmin, billingController.createDemoInvoice);
router.get("/demo/invoice/:docnum/total", isAdmin, billingController.getDemoTotal);
router.post("/demo/credit", isAdmin, billingController.createDemoCredit);
router.post("/demo/receipt", isAdmin, billingController.createDemoReceipt);

// --- תעודות משלוח ---
// סטטיים לפני /:id, אחרת "month" ייחשב ל-ObjectId
router.get("/delivery-notes", isAdmin, billingController.getDeliveryNotes);
// לפני "/delivery-notes/:id", אחרת "export" נתפס כמזהה תעודה
router.get("/delivery-notes/export", isAdmin, billingController.exportDeliveryNotes);
router.post("/delivery-notes/from-order/:orderId", isAdmin, billingController.createDeliveryNote);
router.get("/delivery-notes/by-order/:orderId", isAdmin, billingController.getDeliveryNoteByOrder);
// תעודה ידנית — הסחורה שנשקלת. "manual" לפני /:id מאותה סיבה כמו השאר
router.post("/delivery-notes/manual", isAdmin, billingController.createManualDeliveryNote);
router.get("/delivery-notes/pending-manual/:orderId", isAdmin, billingController.getPendingManualItems);
router.get("/delivery-notes/:id", isAdmin, billingController.getDeliveryNote);
router.patch("/delivery-notes/:id/cancel", isAdmin, billingController.cancelDeliveryNote);

// עריכת תעודה שעדיין לא חויבה. תעודה שחויבה נדחית בשרת עם ההסבר —
// התיקון שלה עובר דרך זיכוי, שמחזיר אותה למצב פתוח
router.patch("/delivery-notes/:id", isAdmin, billingController.updateDeliveryNote);

// שכפול תעודה ("עוד אחת בדיוק כמו זו")
router.post("/delivery-notes/:id/duplicate", isAdmin, billingController.duplicateDeliveryNote);

// הפיכת תעודה בודדת לחשבונית מס, בלי להמתין לסגירת החודש
router.post("/delivery-notes/:id/bill", isAdmin, billingController.billDeliveryNote);
// הדפסה. הדפסה חוזרת היא POST כי היא מוציאה נייר; מצב ההדפסה הוא GET.
router.post("/delivery-notes/:id/reprint", isAdmin, billingController.reprintDeliveryNote);
// חלון ההדפסה באדמין נסגר — המקור יצא, ומכאן רק "העתק"
router.post(
  "/delivery-notes/:id/original-printed",
  isAdmin,
  billingController.markDeliveryNoteOriginalPrinted
);
router.get("/delivery-notes/:id/print-status", isAdmin, billingController.getDeliveryNotePrintStatus);

// --- סגירת חודש ---
// preview הוא GET ולא משנה כלום; close הוא POST ודורש confirm:true
router.get("/month/preview", isAdmin, billingController.previewMonth);
// הלקוחות שיש להם תעודות פתוחות — הבורר במסך סגירת החודש. ?month=YYYY-MM
router.get("/month/open-customers", isAdmin, billingController.openCustomers);
// לאיזה חודש נרשמות תעודות חדשות, ומעבר מוקדם לחודש הבא
router.get("/month/notes-month", isAdmin, billingController.getNotesMonth);
router.post("/month/notes-month", isAdmin, billingController.setNotesMonth);
router.post("/month/close", isAdmin, billingController.closeMonth);

// --- זיכוי וקבלה ---
router.post("/credit", isAdmin, billingController.creditInvoice);
router.post("/receipt", isAdmin, billingController.createReceiptForPayment);
// רשימת הקבלות שהופקו. ?customer=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD
router.get("/receipts", isAdmin, billingController.getReceipts);

// --- הצעות מחיר ---
// price-items הוא POST למרות שהוא לא משנה כלום — רשימת הפריטים ארוכה מדי
// ל-query string
router.post("/quotes/price-items", isAdmin, billingController.priceItems);
router.get("/quotes", isAdmin, billingController.getQuotes);
router.post("/quotes", isAdmin, billingController.createQuote);
router.get("/quotes/:id", isAdmin, billingController.getQuote);
router.patch("/quotes/:id", isAdmin, billingController.updateQuote);
router.patch("/quotes/:id/accept", isAdmin, billingController.acceptQuote);
router.patch("/quotes/:id/reject", isAdmin, billingController.rejectQuote);

// שכפול הצעה, והפקת תעודת משלוח/חשבונית ממנה בלחיצה אחת
router.post("/quotes/:id/duplicate", isAdmin, billingController.duplicateQuote);
router.post("/quotes/:id/convert", isAdmin, billingController.convertQuote);

// --- תעודות זיכוי ---
// תעודת משלוח זיכוי נבנית אצלנו; חשבונית הזיכוי מופקת ממנה ב-iCount.
// preview הוא POST מאותה סיבה כמו price-items — רשימת שורות ארוכה
router.post("/credit-notes/preview", isAdmin, billingController.previewCreditNote);
router.get("/credit-notes", isAdmin, billingController.getCreditNotes);
// issueInvoice:true בגוף הבקשה = תעודה + חשבונית זיכוי מיד
router.post("/credit-notes", isAdmin, billingController.createCreditNote);
// חשבונית זיכוי מרוכזת: אחת לכל לקוח על כל התעודות הפתוחות שלו.
// לפני /credit-notes/:id, אחרת "consolidated" נתפס כמזהה תעודה
router.get("/credit-notes/consolidated", isAdmin, billingController.previewConsolidatedCredit);
router.post(
  "/credit-notes/consolidated/:customerId",
  isAdmin,
  billingController.issueConsolidatedCredit
);
// חשבוניות הזיכוי שהופקו, מקובצות לפי מסמך. גם זה לפני /credit-notes/:id
router.get("/credit-notes/issued", isAdmin, billingController.getIssuedCreditInvoices);
router.get("/credit-notes/:id", isAdmin, billingController.getCreditNote);
router.post("/credit-notes/:id/invoice", isAdmin, billingController.issueCreditNoteInvoice);
router.patch("/credit-notes/:id/cancel", isAdmin, billingController.cancelCreditNote);

// --- כרטיס לקוח ---
router.get("/customer/:customerId/open-invoices", isAdmin, billingController.getCustomerOpenInvoices);
// יתרת הלקוח (זכות/חוב שנשארו מתשלומים קודמים) ותיקון ידני שלה
router.get("/customer/:customerId/balance", isAdmin, billingController.getCustomerBalance);
router.post("/customer/:customerId/balance", isAdmin, billingController.adjustCustomerBalance);
// כל המסמכים של הלקוח במקום אחד — לכרטיס הלקוח
router.get("/customer/:customerId/documents", isAdmin, billingController.getCustomerDocuments);

// --- דוחות ---
// דוח רכישות לקוחות: מה קנו ובאילו תעודות.
// ?from=YYYY-MM-DD&to=YYYY-MM-DD&customer=<id>&kind=auto|manual
router.get("/reports/customer-purchases", isAdmin, billingController.getCustomerPurchaseReport);
// עמוד ריכוז: תעודות וחשבוניות בטווח, בכסף. ?from=&to=&customer=
router.get("/reports/summary", isAdmin, billingController.getSummaryReport);
// כמה כל לקוח חייב, לפי חודש
router.get("/reports/debts", isAdmin, billingController.getDebtReport);
// ייצוא מסמכי המס (חשבוניות, זיכויים, קבלות) מ-iCount להנהלת החשבונות. ?from=&to=&types=
router.get("/reports/accounting-export", isAdmin, billingController.getAccountingExport);

// --- חשבוניות וגבייה ---
// ?status=paid|unpaid|overdue&customer=<id>
router.get("/invoices", isAdmin, billingController.getInvoices);
// הסכום המחייב מ-iCount, לפני רישום תשלום
router.get("/invoices/:docnum/total", isAdmin, billingController.getInvoiceTotal);

// ריכוז התעודות שהחשבונית סגרה — הנספח המודפס שמצורף אליה.
// ?items=1 מוסיף את שורות התעודות, למסך התיקון
router.get("/invoices/:docnum/notes", isAdmin, billingController.getInvoiceNotes);
// שליחת אותו נספח ללקוח כ-PDF. body: {to}
router.post("/invoices/:docnum/notes/email", isAdmin, billingController.emailInvoiceNotesDoc);

// תיקון חשבונית והפקתה מחדש: זיכוי מלא, תיקון התעודות, חשבונית חדשה.
// POST ולא PATCH — אין כאן עריכה של משאב קיים אלא הפקת שני מסמכי מס
// חדשים, וחשבונית מס אינה ניתנת לעריכה לא אצלנו ולא ב-iCount.
router.post("/invoices/:docnum/reissue", isAdmin, billingController.reissueInvoiceDoc);

module.exports = router;
