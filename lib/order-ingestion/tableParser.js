// lib/order-ingestion/tableParser.js
//
// פרסר פנימי דטרמיניסטי להזמנות מובנות. זה המנוע הראשי של קליטת ההזמנות.
//
// למה דטרמיניסטי ולא AI: הזמנה עסקית מגיעה כטבלה עם עמודת כמות ועמודת מוצר.
// לקריאת עמודה אין ניחוש — התוצאה זהה בכל הרצה, מיידית, בעלות אפס, וכל טעות
// ניתנת לאיתור בשורת קוד. נתוני הלקוחות גם לא יוצאים מהשרת.
//
// הפלט זהה במבנה לפלט של llm.js (extractOrder), כדי שהצינור לא יידע מי ניתח.
//
// ── מה הפרסר מזהה ──
//
// טבלה (מגיעה מ-parseMessage כשורות עם טאבים בין תאים):
//     6	חלב טרי בקרטון 1 ליטר
//     4	חלב דל לקטוז
//
// שורות מקבצות שאינן מוצרים ("כמות | כיבוד", "כמות | תחזוקה") — מדולגות.
// שורות רשימה חופשית ("2 מגשי תמרים", "- 3 שקיות פיסטוק") — נתמכות כנפילה.

const { extractQualifiers, hasProductWord } = require("./qualifiers");

// מפרידי תאים אפשריים: טאב (מטבלת HTML), קו אנכי, או שלושה רווחים ויותר
const CELL_SEPARATOR = /\t+|\s*\|\s*|\s{3,}/;

// כמה מילים עוד נראות כשם מוצר. שם מוצר בקטלוג הוא קצר ("מגבות נייר ביתי
// שישייה" — ארבע מילים); משפט שיחה ארוך ממנו, וזה ההבדל שמונע ממנו להפוך
// לפריט כשאין בשורה כמות.
const MAX_WORDS_IN_ASSUMED_ITEM = 6;
// שורה שכתוב בה כמה ("- 2 שישיות (12 יח')") — ראה statesAmount ב-parseLines
const MAX_WORDS_IN_AMOUNT_ITEM = 12;

// תקרה לשורות שהכמות שלהן הונחה, לכל הודעה.
//
// כל שורה כזו עולה חיפוש בקטלוג — כלומר קלט חיצוני (מסמך PDF ארוך, מייל עם
// נייר מכתבים) קובע כמה שאילתות DB יירוצו. התקרה הופכת את זה לחסום. הזמנה
// אמיתית שכולה שורות בלי כמות ומעל התקרה היא מקרה שלא נראה בשטח, ומה שמעבר
// לה מתועד כשורה מדולגת ולא נעלם.
const MAX_ASSUMED_ITEMS = 15;

// מילים שמסמנות שורת כותרת ולא מוצר
const HEADER_WORDS = new Set([
  "כמות", "מוצר", "פריט", "תאור", "תיאור", "שם", "מק\"ט", "מקט", "סה\"כ", "סהכ",
  "מחיר", "יחידה", "הערות", "הערה",
  "quantity", "qty", "product", "item", "description", "name", "sku", "total", "price",
]);

// כותרות מקבצות שראינו בהזמנות אמיתיות — קטגוריה בתוך הטבלה, לא מוצר
const SECTION_WORDS = new Set([
  "כיבוד", "תחזוקה", "משרד", "מטבח", "ניקיון", "שתייה", "מזון", "חד פעמי", "אחר", "שונות",
]);

// שורות שאינן חלק מההזמנה: פתיחה, סגירה, חתימה
//
// שים לב שאין כאן `\b` אחרי המילים העבריות: `\b` ב-JavaScript מוגדר מול `\w`
// שהוא ASCII בלבד, ולכן אחרי אות עברית הוא לא מתאים לעולם — הסינון היה נכשל
// בשקט. במקום זאת: או סוף שורה, או תו שאינו אות (רווח, פסיק, נקודתיים).
const BOILERPLATE_PATTERNS = [
  /^(?:בוקר טוב|צהריים טובים|ערב טוב|שלום|היי|הי|אהלן|תודה רבה|תודה|בברכה|בהצלחה|כל טוב|להתראות|חג שמח|שבת שלום|שבוע טוב)(?:$|[^֐-׿\w])/i,
  /^(?:hi|hello|hey|thanks|thank you|regards|best regards|br)(?:$|[^\w])/i,
  // כותרת פתיחה של ההזמנה עצמה. נדרש מאז ששורה בלי כמות נקראת כפריט: בלעדיה
  // "הזמנה חדשה" הפך לשם מוצר לחיפוש, ומנוע ההתאמה מצא לו "אירוע שנה חדשה".
  //
  // ההתאמה היא לשורה **שלמה** ולא לתחילתה, בניגוד לשאר הדפוסים כאן. הסיבה:
  // "בבקשה חלב x3" היא שורת פריט תקפה, ודפוס תחילית היה מוחק אותה על הסף.
  /^(?:הזמנה|הזמנה חדשה|הזמנה נוספת|רשימה|רשימת קניות|בבקשה|נא לשלוח|אנא לשלוח)[:!.]?$/,
  // "לכבוד" לעולם אינו פותח שורת פריט, ולכן כאן תחילית מותרת
  /^לכבוד(?:$|[^֐-׿\w])/,
  // ── מילות מילוי בשיחה ──
  //
  // ווצאפ אינו טופס. לקוח נזכר באמצע, מהסס, מאשר לעצמו: "אה ורגע", "כן רגע",
  // "אוקי". נמדד בהזמנה אמיתית — שתי שורות כאלה נקראו כשמות מוצר, קיבלו
  // ביטחון נמוך, והביטחון הכולל של ההזמנה הוא ה**מינימום** מבין הפריטים:
  // ארבעה פריטים תקינים נפלו ל"לא הובנה במלואה" בגלל שתי מילות מילוי.
  //
  // ההתאמה היא לשורה **שלמה** ומורכבת ממילות מילוי בלבד. זה מה שמונע פגיעה
  // בשורה אמיתית: "לא תה ירוק" מכילה "לא" אבל גם "תה" ו-"ירוק", ולכן אינה
  // נתפסת. שורה שכולה "לא" או "רגע" אינה שם מוצר בשום קטלוג.
  /^(?:ו?(?:אה+|כן|לא|רגע|אוקי+|okay|ok|סבבה|בסדר|מעולה|יופי|אחלה|בטח|נו|טוב)[\s,.!?]*)+$/i,
  /^-{2,}$/,
  // ── נמדד 11/10/26: שלוש צורות ששוב ושוב הפכו לפריט ועצרו הזמנה שלמה ──
  //
  // ברכת יום ("יום טוב", "המשך יום נעים") — הותאמה ל"יום אף 5".
  /^(?:ו?(?:שיהיה\s+)?(?:המשך\s+)?יום\s+(?:טוב|נעים|מקסים|נפלא|מוצלח)|סופ"?ש\s+נעים|סוף\s+שבוע\s+נעים)[\s,.!?:)J]*$/,
  // החתימה שלנו עצמנו, כשהלקוח משיב על מייל שלנו או מעביר אותו: שם העסק
  // והכתובת נקראו כשני פריטים ("כנרת 13, בני-ברק" הותאם לשורת שכירות).
  /(?:מתוקיה של בני|המתוקים של בני|כנרת\s*13)/,
  /^_{2,}$/,
  /^https?:\/\//i,
  /^\d+\s*\/\s*\d+$/, // מספרי עמוד ("1/2")
];

const isBoilerplate = (line) => BOILERPLATE_PATTERNS.some((p) => p.test(line.trim()));

// ── פתיח מנומס לפני כמות: "אשמח לקבל למחר 30 חלב 3%" ──
//
// ווצאפ, 19–22/11/26 (לקוח "מפעיל"): ההזמנה כולה נכתבה כמשפט אחד. אף דפוס
// לא קרא את השורה, והיא נכנסה כפריט אחד בכמות מונחת. ברוב המילים שבה
// ("אשמח", "לקבל", "למחר") אין שם מוצר, ולכן ההתאמה קבעה שזו שיחה, הורידה
// אותה להערה, וההזמנה נוצרה **בלי החלב ובלי שגיאה**.
//
// הפתיח מוסר רק כשמה שנשאר **מתחיל בספרה**, כלומר הלקוח כתב כמות מפורשת
// אחרי הפתיח. "אשמח לקבל חשבונית" או "אשמח שתשלח לי" לבד לא נוגעים — שם
// ההכרעה אם זו שורת מוצר נשארת כמו שהייתה. הפתיח עצמו נשמר בהערת הפריט
// כשיש בו מועד ("למחר", "ליום ראשון"), כדי שהוראת המשלוח לא תיעלם.
const REQUEST_LEAD =
  "(?:אשמח|נשמח|אבקש|נבקש|רציתי|רוצה|רוצים|צריך|צריכה|צריכים|אפשר|תוכל|תוכלי|תוכלו|בבקשה|נא|אנא|" +
  "ת?שלח[וי]?|תביא[וי]?|להזמין)";
const REQUEST_FOLLOWER =
  "(?:ש?תשלח[וי]?|ש?תביא[וי]?|לשלוח|לקבל|להזמין|להביא|לי|לנו|גם|בבקשה|את|עוד|שוב|" +
  "מחר|למחר|היום|להיום|ל?יום\\s+[א-ת]+['׳\"״]?|ב?בוקר)";
// ברכה לבדה לפני כמות ("שלום, 2 חלב") נכללת גם היא: בלי זה BOILERPLATE_PATTERNS
// תופס את השורה כולה כברכת פתיחה, והפריט שבה נזרק בשקט.
const REQUEST_GREETING = "(?:היי|הי|שלום|אהלן|בוקר טוב|ערב טוב|צהריים טובים)";
const REQUEST_PREFIX_RE = new RegExp(
  `^(?:${REQUEST_GREETING}[\\s,!.:\\-–]+(?=\\d)|` +
    `(?:${REQUEST_GREETING}[\\s,!]+)?` +
    `${REQUEST_LEAD}(?:[\\s,]+${REQUEST_FOLLOWER})*[\\s:,\\-–]+(?=\\d))`
);
const REQUEST_TIMING_RE = /(?:מחר|היום|יום\s)/;

/** @returns {{line: string, prefix: string}|null} השורה בלי הפתיח, או null כשאין פתיח */
const stripRequestPrefix = (line) => {
  const match = line.match(REQUEST_PREFIX_RE);
  if (!match) return null;
  const rest = line.slice(match[0].length).trim();
  return rest ? { line: rest, prefix: match[0].replace(/[\s:,\-–]+$/, "").trim() } : null;
};

// ── בקשת זיכוי או החזרה אינה שורת הזמנה ──
//
// "חלב סויה פג תוקף — אנא לזכות" נקלט כ-4 חלב סויה (נמדד 11/10/26). השורה
// אינה נכנסת כפריט, אבל **אינה** boilerplate: ‏isBoilerplate מסיר שורה גם
// מהערת ההזמנה, ובקשת זיכוי היא בדיוק מה שהמשרד צריך לראות שם.
//
// ‏"פג תוקף" לבדו אינו כאן: לקוחות כותבים אותו גם כהוראה על פריט אמיתי
// ("10 חלב, לא פג תוקף"), ושורה כזו אסור להוציא מההזמנה.
const CREDIT_REQUEST_RE = /(?:לזכות|זיכוי|להחזיר|החזרה|החזרת)/;
const isCreditRequest = (line) => CREDIT_REQUEST_RE.test(line);

// ── ברכת סיום: הגבול שבין גוף המכתב לחתימה ──
//
// תת-קבוצה של BOILERPLATE_PATTERNS, ובכוונה **בלי** ברכות הפתיחה. "בוקר טוב"
// ו-"שלום" פותחים מכתב; מה שאחריהם הוא ההזמנה עצמה. רק ברכת סיום מסמנת שגוף
// המכתב נגמר ומה שאחריה הוא נייר מכתבים.
//
// זה הכלל שמשמש כל תוכנת מייל לזיהוי חתימה, והוא נדרש כאן בגלל מקרה שנמדד:
// לקוחה בשם "מיכל" שחותמת על המייל שלה קיבלה להזמנה "עגלת פינוי +מיכל 130
// ליטר" בביטחון 0.85, ולקוחה בשם "גלית" קיבלה "פח פדל עם רגלית". השם הפרטי
// הוא שורה קצרה בלי כמות, כלומר בדיוק מה שנקרא כ"פריט אחד" — והוא נכנס
// להזמנה בשקט, בלי אזהרה, עם הורדת מלאי ותעודת משלוח. מתוך 20 שמות פרטיים
// נפוצים שנבדקו מול הקטלוג, שניים נכנסו כמוצר.
const CLOSING_PATTERNS = [
  /^(?:תודה רבה|תודה|בברכה|בהצלחה|כל טוב|להתראות|שבת שלום|חג שמח)(?:$|[^֐-׿\w])/i,
  /^(?:thanks|thank you|regards|best regards|br|sincerely|cheers)(?:$|[^\w])/i,
];

const isClosing = (line) => CLOSING_PATTERNS.some((p) => p.test(line.trim()));

// כמה שורות חתימה סבירות אחרי ברכת הסיום. שם, תפקיד, חברה, טלפון, מייל,
// אתר, ושורת לוגו — עשר שורות הן כבר חתימה נדיבה.
const MAX_SIGNATURE_ROWS = 12;

/**
 * אינדקס השורה שבה נגמר גוף המכתב ומתחילה החתימה.
 *
 * ── למה זה פונקציה משותפת ולא דגל מקומי ──
 *
 * לגבול הזה **שני** צרכנים: `parseLines`, שלא יקרא שורה שאחריו כפריט,
 * ו-`extractOrderNote`, שלא יכניס שורה שאחריו להערת ההזמנה. הניסוח הראשון
 * החזיק את הגבול כדגל מקומי בתוך parseLines בלבד, והתוצאה הייתה שהרעש רק
 * *עבר מקום*: "מיכל כהן | מנהלת משרד | חברת בונים בית" הפסיקו להיות פריטים
 * והתחילו להופיע בהערה שהמלקט קורא — שלוש שורות רעש על הוראה אמיתית אחת.
 *
 * זו בדיוק הסיבה שקיימת DOCUMENT_METADATA_PATTERNS: הערה שרובה נייר מכתבים
 * היא הערה שאיש לא קורא, ואז גם ההוראה האמיתית שבתוכה הולכת לאיבוד.
 *
 * ── למה מהסוף, ולמה עם תקרה ──
 *
 * חתימה נמצאת **בסוף** המכתב, וזו לא קוסמטיקה. הניסוח הראשון לקח את ברכת
 * הסיום הראשונה, ובנתוני אמת יש מייל שנפתח ב-"בברכה" — תשובה ב-Outlook,
 * שבה החתימה המצוטטת יושבת מעל וגוף ההזמנה מתחתיה. הכלל סימן את *כל* המייל
 * כחתימה, וההערה נמחקה במלואה — כולל "משלוח למעלות S&P, אבא הלל 12, קומה
 * 15, ר\"ג", כלומר **כתובת המשלוח**.
 *
 * לכן: סורקים מהסוף, ומקבלים את הגבול רק אם מה שאחריו קצר דיו כדי להיות
 * חתימה. בלוק ארוך מזה אינו חתימה אלא גוף המכתב, והכלל מוותר. הכיוון הזה
 * מכוון — ויתור משאיר תוכן בהערה, וטעות לכיוון השני מוחקת כתובת משלוח.
 *
 * @returns {number} אינדקס ברכת הסיום, או Infinity אם אין חתימה מזוהה
 */
const signatureStartIndex = (rows) => {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (!isClosing(String(rows[index]?.raw || "").trim())) continue;
    return rows.length - index - 1 <= MAX_SIGNATURE_ROWS ? index : Infinity;
  }
  return Infinity;
};

// מספר "נקי": כמות היא תמיד מספר בפני עצמו בתא, לא בתוך טקסט
const parseCleanNumber = (cell) => {
  const text = String(cell || "").trim();
  if (!text) return null;
  // "2+2" בעמודת הכמות (אקסל, 14/10/26) — שתי מנות של אותו מוצר, כלומר 4.
  // נקרא כאן כדי שלא ייפול ל"שורה בלי כמות = 1".
  const sum = text.match(/^(\d{1,3})\s*\+\s*(\d{1,3})$/);
  if (sum) return Number(sum[1]) + Number(sum[2]);
  // מותר: "6", "2.5", "1,5", "3 יח'" — אסור: "200 גרם" (זו מידה, לא כמות)
  const match = text.match(/^(\d+(?:[.,]\d+)?)\s*(?:יח'?|יחידות|units?|pcs)?$/i);
  if (!match) return null;
  const value = Number(String(match[1]).replace(",", "."));
  return Number.isFinite(value) && value > 0 ? value : null;
};

// יחידות מידה ואריזה שראינו בעמודת הכמות של הזמנות אמיתיות.
// ₪ ו-ILS **אינם** כאן בכוונה — עמודת מחיר אינה עמודת כמות.
const QUANTITY_UNITS =
  "גרם|גר'?|ג'|קילו|ק\"ג|קג|kg|g|ליטר|ל'|מ\"ל|ml|l|מארז|מארזים|קופסא|קופסה|קופסאות|שקית|שקיות|חבילה|חבילות|יח'?|יחידות|units?|pcs";

/**
 * כמות עם יחידה: "300 גרם", "8 ק\"ג", "1 מארז".
 *
 * בהזמנות אמיתיות חלק משורות הטבלה כותבות משקל או אריזה בעמודת הכמות. הפרסר
 * המקורי דחה אותן, והשורה **נשמטה בשקט** — כלומר הלקוח הזמין 8 ק"ג בננות
 * ואף אחד לא ידע. עכשיו הכמות נקראת והיחידה נשמרת בנפרד, כדי שהמלקט יראה
 * אותה. הקוד עדיין אינו ממיר משקל לאריזות — זו החלטה של אדם.
 */
const parseQuantityWithUnit = (cell) => {
  const text = String(cell || "").trim();
  if (!text) return null;

  const bare = parseCleanNumber(text);
  if (bare !== null) return { quantity: bare, unit: null };

  const match = text.match(new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*(${QUANTITY_UNITS})$`, "i"));
  if (!match) return null;

  const value = Number(String(match[1]).replace(",", "."));
  if (!Number.isFinite(value) || value <= 0) return null;

  return { quantity: value, unit: match[2] };
};

// ── תא כמות שכתוב בו יותר ממספר ויחידה ──
//
// טקדה, 16–19/11/26 (טבלת Outlook): "1 יח' מכל סוג", "2 שקיות של 250 ג'",
// "1 שקית של 10 פיתות", "שישייה". ‏parseQuantityWithUnit מקבל רק "מספר + יחידה"
// מדויק, ולכן 12 מתוך 26 שורות נחשבו "בלי כמות", ובגלל המילים שבתא — לא
// נכנסו כלל. במצב טבלה אין לזה שום סימן: ההזמנה הייתה יוצאת חסרה בשקט.
//
// המספר בתחילת התא הוא הכמות, ומה שאחריו עובר למלקט כהערה. כשאין מספר אלא
// רק מילת אריזה, הכמות היא 1 של אריזה שגודלה לא ידוע — ולכן reviewReason:
// ההזמנה נעצרת לבדיקה עם השורה מלאה, במקום לנחש כמה בקבוקים יש בשישייה.
const TABLE_PACK_WORDS =
  "שישייה|שישיה|שישיית|קרטון|ארגז|מגש|שרוול|חבילה|שקית|קופסה|קופסא|מארז";
const LEADING_QUANTITY_CELL_RE = new RegExp(
  `^(\\d+(?:[.,]\\d+)?)\\s*((?:${QUANTITY_UNITS}|${TABLE_PACK_WORDS}|שישיות|קרטונים|ארגזים|מגשים|שרוולים)(?=$|[^֐-׿\\w]))?\\s*(.*)$`,
  "i"
);
const PACK_ONLY_CELL_RE = new RegExp(`^(?:${TABLE_PACK_WORDS})(?:\\s+(?:אחת|אחד))?$`);
const EACH_KIND_RE = /מכל\s+(?:סוג|אחד|אחת|טעם)/;
// מתחת ל-MIN_ORDER_CONFIDENCE שב-index.js (ברירת מחדל 0.7)
const REVIEW_CONFIDENCE = 0.6;

/**
 * @returns {{quantity: number, unit: string|null, note: string, reviewReason: string|null}|null}
 */
const parseLooseQuantityCell = (cell) => {
  const text = String(cell || "").trim().replace(/\s+/g, " ");
  if (!text) return null;

  if (PACK_ONLY_CELL_RE.test(text)) {
    return {
      quantity: 1,
      unit: null,
      note: `הלקוח כתב "${text}" — לבדוק כמות`,
      reviewReason: `"${text}" בלי מספר`,
    };
  }

  const match = text.match(LEADING_QUANTITY_CELL_RE);
  if (!match) return null;
  const quantity = Number(match[1].replace(",", "."));
  const rest = (match[3] || "").trim();
  // בלי יחידה, מה שאחרי המספר חייב להיות מילים ("2 מכל סוג"). "2 3" או "5/11"
  // אינם כמות עם הערה.
  if (!match[2] && !/^[֐-׿a-z]/i.test(rest)) return null;
  if (!(quantity > 0) || quantity > MAX_MERGED_QUANTITY) return null;

  return {
    quantity,
    unit: null,
    note: text.replace(/^\d+(?:[.,]\d+)?\s*/, ""),
    reviewReason: EACH_KIND_RE.test(rest) ? `"${text}"` : null,
  };
};

// מילים שמצטרפות למילת כותרת בלי לשנות את היותה כותרת: "כמות להזמנה", "שם מוצר"
const HEADER_FILLER_WORDS = new Set(["להזמנה", "הזמנה", "מבוקשת", "מבוקש", "של", "ה"]);

const isHeaderCell = (cell) => {
  const normalized = String(cell || "")
    .toLowerCase()
    .replace(/["'`״׳:]/g, "")
    .trim();
  // ה' הידיעה: "שם המוצר", "הכמות" (אף 5, 11/2026)
  const isHeaderWord = (word) =>
    HEADER_WORDS.has(word) || (word.length > 2 && word.startsWith("ה") && HEADER_WORDS.has(word.slice(1)));
  if (isHeaderWord(normalized)) return true;
  // ‏"כמות להזמנה | שם מוצר | הערות" — כותרת אקסל שנקראה כפריט "שם מוצר" והותאמה
  // ל"החזרת מוצר" (14/10/26). כותרת מרובת מילים: כל מילה בה היא מילת כותרת,
  // ולפחות אחת מהן אינה מילת מילוי.
  const words = normalized.split(/\s+/).filter(Boolean);
  return (
    words.length > 1 &&
    words.length <= 3 &&
    words.every((word) => isHeaderWord(word) || HEADER_FILLER_WORDS.has(word)) &&
    words.some((word) => isHeaderWord(word))
  );
};

const isSectionCell = (cell) => {
  const normalized = String(cell || "")
    .toLowerCase()
    .replace(/["'`״׳:.]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return SECTION_WORDS.has(normalized) || HEADER_WORDS.has(normalized);
};

// ── תאים במקומם: גיליון ו-Word ──
//
// ‏cells מוותר על תאים ריקים, וזה נכון ל-PDF, שבו הטאב הוא רק רווח רחב ותא
// ריק אינו נראה בכלל. בגיליון (spreadsheet-reader) כל תא נשמר — גם ריק —
// ולכן העמודה של כל ערך ידועה בוודאות. Word אינו כאן בכוונה: docx-reader
// מכניס טאב גם על טאב שהוקלד בפסקה, ורשימה שיושרה בטאבים ("חלב\t\t5")
// הייתה מקבלת עמודות שונות בכל שורה.
//
// הוויתור על הריק הזיז עמודות: לקוחה ששולחת כל שבוע את אותה רשימה ומשאירה
// ריק את מה שאינה רוצה קיבלה את "₪ 0.00" מעמודת הסכום בתור הכמות, כלומר
// יחידה אחת של כל מוצר ברשימה (הזמנה 202420, 27/10/26). ‏slots שומר את
// המיקום, ו-parseTable קורא ממנו כשהוא קיים.
//
// המקור מזוהה לפי הסימון ש-attachment-reader ו-spreadsheet-reader כותבים
// לפני הטקסט, ולא לפי צורת השורה: גם PDF מייצר טאבים.
const ATTACHMENT_MARKER_RE = /^---\s*(קובץ מצורף|גיליון):\s*(.*?)\s*---$/;
const POSITIONAL_FILE_RE = /\.(?:xlsx|xlsm|xls|csv)$/i;
const isAttachmentMarker = (line) => ATTACHMENT_MARKER_RE.test(String(line || "").trim());

/**
 * פיצול הטקסט לשורות תאים, ושמירת השורות שנראות כשורות טבלה.
 */
const splitRows = (text) =>
  String(text || "")
    .split(/\r?\n/)
    // ── trimEnd ולא ‏/\s+$/ ──
    //
    // שני הביטויים מסירים בדיוק את אותם תווים (‏\s ברגקס של JS הוא בדיוק
    // קבוצת WhiteSpace ∪ LineTerminator ש-trim מסיר), אבל `/\s+$/` על מחרוזת
    // שכולה רווחים הוא ריבועי: המנוע מנסה להתחיל את `\s+` בכל מיקום, וכל
    // ניסיון סורק עד הסוף.
    //
    // נמדד על שורה של 40,000 רווחים: **1,525ms** מול 0.009ms ל-trimEnd —
    // פי 170,000. הקלט אינו מהימן, ולכן זו חסימה של הצינור כולו: הודעת ווצאפ
    // אחת תפסה את השרת לשניות.
    .map((line) => line.trimEnd())
    // ‏blankBefore: האם קדמה לשורה שורה ריקה. השורות הריקות עצמן אינן נשמרות,
    // אבל המידע הזה מבחין בין כותרת של קבוצה ("כיבוד MSD" ואחריה רשימה) לבין
    // פריט בלי כמות באמצע רשימה — ראה groupHeaderRows.
    .reduce((acc, line) => {
      if (!line.trim()) {
        acc.blank = true;
        return acc;
      }
      const marker = line.trim().match(ATTACHMENT_MARKER_RE);
      if (marker) {
        // "--- גיליון: X ---" יושב בתוך הקובץ שלפניו ולכן אינו מחליף אותו
        if (marker[1] === "קובץ מצורף") acc.positional = POSITIONAL_FILE_RE.test(marker[2]);
        else acc.positional = true;
      }
      const positional = !marker && acc.positional && line.includes("\t");
      acc.rows.push({
        raw: line,
        // בגיליון הטאב הוא גבול התא היחיד. "חלב דל לקטוז   - רק אדום" הוא תא
        // אחד, ופיצול בשלושה רווחים הזיז את המחיר לעמודת הכמות (202420).
        cells: line
          .split(positional ? /\t+/ : CELL_SEPARATOR)
          .map((c) => c.trim())
          .filter((c) => c !== ""),
        ...(positional ? { slots: line.split("\t").map((c) => c.trim()) } : {}),
        blankBefore: acc.blank,
      });
      acc.blank = false;
      return acc;
    }, { rows: [], blank: true, positional: false }).rows;

/**
 * זיהוי עמודת הכמות.
 *
 * לא מניחים שהכמות ראשונה: בטבלת RTL סדר התאים במקור יכול להיות הפוך, ולקוחות
 * שונים בונים את הטבלה אחרת. במקום להניח — בודקים איזו עמודה היא *עקבית מספרית*
 * על פני כל השורות. זה גם מה שמבדיל טבלה אמיתית מטקסט מקרי.
 *
 * @returns {number|null} אינדקס העמודה, או null אם אין טבלה
 */
/**
 * האם העמודה נראית כמספר סידורי (1, 2, 3, ...) ולא ככמות.
 *
 * טבלה ממוספרת ("1 | 6 | חלב") מכילה שתי עמודות מספריות, והראשונה היא המונה
 * ולא הכמות. בלי ההבחנה הזו נבחרת עמודת המונה, וכל ההזמנה מקבלת כמויות
 * 1,2,3... — שגיאה שקטה שקשה לתפוס בעין.
 *
 * הזיהוי שמרני בכוונה: נדרשת סדרה עולה ברצף שמתחילה ב-1 ולפחות 3 שורות.
 * הוא מופעל רק כשקיימת עמודה מספרית חלופית, כדי שלא נפסול כמויות אמיתיות
 * שבמקרה יצאו 1,2,3.
 */
const looksLikeSerialColumn = (values) => {
  if (values.length < 3) return false;
  return values.every((v, i) => v === i + 1);
};

/**
 * האם העמודה היא קוד ולא כמות.
 *
 * בהזמנת רכש אמיתית ראינו עמודת "קוד פריט" שבה אותו ערך (400925) חוזר בכל
 * השורות. היא מספרית לחלוטין, ולכן זכתה על פני עמודת "כמות" האמיתית — וכל
 * ההזמנה יצאה עם כמות 400,925 ליחידה, בביטחון 0.95.
 *
 * ערך זהה בכל השורות אינו כמות. שלוש שורות ומעלה כדי לא לפסול הזמנה קטנה
 * שבמקרה כל הכמויות בה שוות.
 */
const looksLikeConstantCodeColumn = (values) => {
  if (values.length < 3) return false;
  return values.every((v) => v === values[0]);
};

// כותרות שמצהירות במפורש "זו עמודת הכמות"
const QUANTITY_HEADER = /^(?:כמות|כמויות|מס'? ?יחידות|יחידות|כמ'|qty|quantity|amount)$/i;

const normalizeHeader = (cell) =>
  String(cell || "").toLowerCase().replace(/["'`״׳:.]/g, "").replace(/\s+/g, " ").trim();

/**
 * אינדקס העמודה שכותרתה מצהירה "כמות", אם יש שורת כותרת כזו.
 * הצהרה מפורשת של הלקוח גוברת על כל ניחוש סטטיסטי.
 */
const findQuantityHeaderColumn = (rows) => {
  for (const row of rows) {
    const index = row.cells.findIndex((cell) => QUANTITY_HEADER.test(normalizeHeader(cell)));
    if (index !== -1) return index;
  }
  return null;
};

// ── "כמות להזמנה" מול "כמות" ──
//
// טופס ההזמנה של מרכזי האזרחים הוותיקים (רמת גן / רמת חן, 23/11/2026) מחזיק
// עמודה בשם "כמות" שהיא בעצם **גודל האריזה** ("1 ליטר", "200 גרם", "1000 יח'"),
// מודפסת בכל שורה. הכמות שהמרכז מזמין יושבת ב"כמות להזמנה", או בעמודת "כמות"
// שנייה בלי שם אחר. הכלל "הכותרת הראשונה גוברת" בחר את עמודת הגודל, וכל 44
// שורות הטופס יצאו כהזמנה: 200 נס קפה, 1000 תה, 3000 כוסות.
const ORDER_QUANTITY_HEADER =
  /^(?:כמות (?:להזמנה|מוזמנת|מבוקשת|הזמנה|בהזמנה)|להזמנה|כמות שהוזמנה|order qty|qty ordered)$/i;

// כל העמודות שכותרתן מתאימה, לפי סדר
const findHeaderColumns = (rows, re) => {
  const found = [];
  for (const row of rows) {
    row.cells.forEach((cell, index) => {
      if (re.test(normalizeHeader(cell)) && !found.includes(index)) found.push(index);
    });
  }
  return found;
};

// עמודת גודל אריזה: רוב הערכים בה נושאים יחידת מידה ("1 ליטר", "500 גר'").
// כמות שהלקוח מזמין נכתבת כמספר נקי; היחידה בכל שורה היא תיאור המוצר.
// היחידה נבדקת על הטקסט ולא דרך parseQuantityWithUnit: ‏parseCleanNumber
// מחזיר "1 ליטר" כמספר נקי 1 בלי יחידה, ואז עמודת גודל נראית ככמויות.
const SIZE_CELL_RE = new RegExp(
  `^["']?\\d+(?:[.,]\\d+)?(?:-\\d+)?\\s*(?:${QUANTITY_UNITS}|מ'|מטר|יחידה)(?=$|[^֐-׿\\w])`,
  "i"
);
const SIZE_COLUMN_MIN_VALUES = 3;
// עמודת הכמות בטופס מלאה לכל היותר ב-60% מהשורות שבהן מודפס הגודל. בקובץ
// האמיתי (רמת חן) 6 מתוך 44; הזמנה רגילה ששורה אחת בה ריקה (3 מתוך 4) נשארת
// בכלל הישן.
const SPARSE_ORDER_SHARE = 0.6;
const looksLikeSizeColumn = (rows, col) => {
  let withUnit = 0;
  let numeric = 0;
  rows.forEach((row) => {
    const cell = String(row.cells[col] || "").trim();
    if (!parseQuantityWithUnit(cell)) return;
    numeric += 1;
    if (SIZE_CELL_RE.test(cell)) withUnit += 1;
  });
  return withUnit >= SIZE_COLUMN_MIN_VALUES && withUnit / numeric >= 0.8;
};

const detectQuantityColumn = (rows) => {
  const multiCellRows = rows.filter((r) => r.cells.length >= 2);
  if (multiCellRows.length < 2) return null;

  const columnCount = Math.max(...multiCellRows.map((r) => r.cells.length));
  const candidates = [];

  for (let col = 0; col < columnCount; col++) {
    let nonNumericText = 0;
    const values = [];

    multiCellRows.forEach((row) => {
      const cell = row.cells[col];
      if (cell === undefined) return;
      // לעניין *זיהוי* העמודה גם "300 גרם" נחשב כמות — אחרת טבלה שבה חלק
      // מהשורות במשקל לא הייתה מזוהה ככזו בכלל
      const parsed = parseQuantityWithUnit(cell);
      if (parsed !== null) values.push(parsed.quantity);
      else if (cell.length > 2) nonNumericText++;
    });

    // עמודת כמות צריכה להיות מספרית ברוב השורות, ולא להכיל בעיקר טקסט.
    // דורשים לפחות שתי שורות מספריות — שורה אחת יכולה להיות מקרית.
    if (values.length >= 2 && values.length >= nonNumericText) {
      candidates.push({ index: col, numeric: values.length, values });
    }
  }

  // ── 0. "כמות להזמנה" גוברת על הכול ──
  //
  // גם כשהיא אינה "מועמדת": בטופס של רמת גן רוב התאים בה הם "קרטון", ויחד עם
  // שתי שורות הכותרת המילים עולות על המספרים. התא "קרטון" נקרא אחר כך כאריזה
  // אחת עם עצירה לבדיקה (parseLooseQuantityCell), כך שאין כאן ניחוש שקט.
  const orderHeaderColumns = findHeaderColumns(rows, ORDER_QUANTITY_HEADER);
  const orderHeaderColumn = orderHeaderColumns.find((col) =>
    multiCellRows.some((row) => parseQuantityWithUnit(row.cells[col]) !== null)
  );
  if (orderHeaderColumn !== undefined) return orderHeaderColumn;

  if (!candidates.length) return null;

  // ── 1. כותרת מפורשת גוברת — אבל לא עמודת גודל אריזה כשיש "כמות" אחרת ──
  const headerColumns = findHeaderColumns(rows, QUANTITY_HEADER).filter((col) =>
    candidates.some((c) => c.index === col)
  );
  // ‏"מילוי דליל": בטופס מודפס הגודל כתוב בכל שורה והכמות רק במה שהוזמן. בלי
  // התנאי הזה, הזמנה רגילה עם "כמות" = "2 מארזים" ועמודת "כמות" נוספת הייתה
  // מאבדת את הכמות האמיתית — שם שתי העמודות מלאות באותן שורות.
  if (headerColumns.length > 1) {
    const numericOf = (col) => candidates.find((c) => c.index === col).numeric;
    const sizeColumns = headerColumns.filter((col) => looksLikeSizeColumn(multiCellRows, col));
    const alternative = headerColumns.find(
      (col) =>
        !sizeColumns.includes(col) &&
        sizeColumns.some((size) => numericOf(col) <= numericOf(size) * SPARSE_ORDER_SHARE)
    );
    if (sizeColumns.length && alternative !== undefined) return alternative;
  }
  const headerColumn = findQuantityHeaderColumn(rows);
  if (headerColumn !== null && candidates.some((c) => c.index === headerColumn)) {
    return headerColumn;
  }

  // ── 2. פסילת עמודות מונה ועמודות קוד — רק אם נשארת חלופה ──
  let usable = candidates;
  if (candidates.length > 1) {
    const filtered = candidates.filter(
      (c) => !looksLikeSerialColumn(c.values) && !looksLikeConstantCodeColumn(c.values)
    );
    if (filtered.length) usable = filtered;
  }

  // ── 3. מבין הנותרות: זו עם הכי הרבה ערכים מספריים, והראשונה במקרה של תיקו ──
  return usable.reduce((best, c) => (c.numeric > best.numeric ? c : best), usable[0]).index;
};

// תאי מנהלה שאינם חלק משם המוצר: ברקוד בין כוכביות, תאריך אספקה, וסכום כסף
const METADATA_CELL_PATTERNS = [
  /^\*[\d\s-]+\*$/,                                  // *880025*
  /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/,               // 09/04/26
  /^(?:ILS|USD|EUR|₪|\$|€)\s*[\d.,]+$/i,             // ILS 2.95
  /^[\d.,]+\s*(?:ILS|USD|EUR|₪|\$|€)$/i,             // 196.00 ₪
  /^[\d.,]+\s*ש["'״]?ח$/,                            // 6.150 ש"ח (מרגל, 23/11/26)
  // תא שכולו מספר. parseCleanNumber פוסל אפס ("000", "0.00") ולכן הוא דלף
  // לשם המוצר — "000 קוטג אישי 0.00". שם מוצר לעולם אינו מספר בלבד.
  /^\d+(?:[.,]\d+)?$/,
];

// גבול עליון לכמות ששוחזרה מתא מאוחד. שורת פריט בהזמנה סיטונאית לא מגיעה
// לסדר גודל כזה, ואילו מספרי עוסק מורשה, ברקודים ומספרי טלפון כן — ולכן
// המספר הגדול הוא הסימן שמדובר בשורת מנהלה ולא בפריט.
const MAX_MERGED_QUANTITY = 10000;

const isMetadataCell = (cell) => {
  const text = String(cell || "").trim();
  return METADATA_CELL_PATTERNS.some((p) => p.test(text));
};

/**
 * ניקוי שאריות מנהלה מתוך שם המוצר.
 *
 * בחילוץ מ-PDF הברקוד לא תמיד יושב בתא נפרד — אם המרווח בין העמודות היה קטן,
 * הוא מודבק לשם: "*880025* גבינה לבנה 5%". סינון ברמת התא לא תופס את זה,
 * ולכן מנקים גם ברמת המחרוזת.
 */
const stripMetadataTokens = (name) =>
  String(name || "")
    .replace(/\*[\d\s-]+\*/g, " ")        // *880025*
    .replace(/\s{2,}/g, " ")
    .trim();

const NOTE_HEADER = /^(?:הערות?|notes?|remarks?|comments?)$/i;

/**
 * אינדקס עמודת ההערות, אם הטבלה מצהירה עליה בכותרת.
 *
 * מזוהה רק לפי כותרת מפורשת ולא בניחוש: עמודה טקסטואלית נוספת יכולה להיות
 * גם שם מוצר בשפה שנייה או תיאור, וטעות כאן מוציאה טקסט מהשם.
 */
const findNoteColumn = (rows) => {
  for (const row of rows) {
    const index = row.cells.findIndex((cell) => NOTE_HEADER.test(normalizeHeader(cell)));
    if (index !== -1) return index;
  }
  return null;
};

// עמודת מק"ט. הזמנת רכש מ-ERP כמעט תמיד נושאת אותה, והיא המזהה החד-משמעי
// היחיד בשורה — שם מוצר הוא טקסט חופשי, מק"ט הוא מפתח.
//
// חשוב: המספר הזה אינו בהכרח המק"ט *שלנו*. לקוח עסקי מדפיס את קוד הפריט
// מהמערכת שלו, ובהזמנה אמיתית שנבדקה כאן הופיע 880025 שאינו קיים בקטלוג.
// לכן הוא נקלט בלבד, וב-resolveItems הוא משמש רק כשובר שוויון בין מועמדים
// שכבר נמצאו לפי השם — לעולם לא כחיפוש עצמאי. קוד זר פשוט לא יתאים לאיש
// ויתעלמו ממנו, במקום למשוך מוצר אקראי בעל אותו מספר.
const SKU_HEADER = /^(?:מקט|מק ט|קוד|קוד פריט|קטלוג|מספר פריט|sku|item code|catalog|code)$/i;

const findSkuColumn = (rows) => {
  for (const row of rows) {
    const index = row.cells.findIndex((cell) => SKU_HEADER.test(normalizeHeader(cell)));
    if (index !== -1) return index;
  }
  return null;
};

// מק"ט של ספרות עם מקף או לוכסן: "26-0003" (התאחדות לכדורגל, 31/12/26). אינו
// "מספר בלבד" ואין בו אותיות, ולכן נכנס לשם המוצר: "26-0003 חלב סויה".
const SKU_DIGITS_CODE_RE = /^\*?\d+(?:[-/]\d+)+\*?$/;

// ערך תא מק"ט. מותר מספר או קוד אלפאנומרי קצר; לא טקסט חופשי.
const parseSkuCell = (cell) => {
  const text = String(cell || "").trim().replace(/^\*|\*$/g, "");
  if (!text || text.length > 24) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/]*$/.test(text)) return null;
  // "0" / "000" אינם מזהים אלא מציין ריק בטבלאות ERP
  if (/^0+$/.test(text)) return null;
  return text;
};

// שורת חלופה: "אם אין אז תכלת", "במידה ואין — רגיל". היא מתייחסת לשורה שמעליה.
const FALLBACK_ROW_RE = /^(?:ו?אם\s+(?:אין|לא\s+(?:קיים|יש))|ו?במידה\s+ו?(?:אין|לא\s+(?:קיים|יש)))(?:\s|,|$)/;

/**
 * ניתוח הזמנה מטבלה.
 * @returns {{items: Array, skipped: Array}|null} null אם לא זוהתה טבלה
 */
const parseTable = (sourceRows) => {
  // שורת גיליון נקראת לפי המיקום — ראה ATTACHMENT_MARKER_RE
  const rows = sourceRows.map((row) => (row.slots ? { ...row, cells: row.slots } : row));
  const quantityColumn = detectQuantityColumn(rows);
  if (quantityColumn === null) return null;

  const noteColumn = findNoteColumn(rows);
  const skuColumn = findSkuColumn(rows);

  const items = [];
  const skipped = [];
  let assumedCount = 0;

  // שורה שיש בה רק שם — תא הכמות ריק ולכן נעלם בהמרה לטקסט. נשמרת לשורה הבאה
  // בלבד, למקרה שהיא "אם אין אז X" (ראה FALLBACK_ROW_RE).
  // רק אחרי שהטבלה התחילה — שורת פתיחה ("מבקשים להזמין") אינה שם מוצר.
  let loneName = null;
  let tableStarted = false;

  rows.forEach((row) => {
    if (row.cells.length < 2) {
      const lone = String(row.cells[0] || "").trim();
      loneName =
        tableStarted && !row.slots && lone.length >= 4 && /[֐-׿a-z]/i.test(lone) && !isHeaderCell(lone) && !isSectionCell(lone)
          ? lone
          : null;
      return;
    }
    const previousLoneName = loneName;
    loneName = null;
    tableStarted = true;

    // ── שחזור כמות שנדבקה לשם ──
    //
    // הפרדת העמודות ב-PDF מבוססת על המרווח האופקי בין המילים, ולכן מרווח מעט
    // צר מהרגיל בשורה אחת מאחד שני תאים לאחד. בקובץ אמיתי שנבדק כאן זה קרה
    // בשורה אחת מתוך עשר: "אורז סוגת 1 ק\"ג 20" במקום "אורז סוגת 1 ק\"ג" ו-"20".
    //
    // מה שקרה אז הוא הגרוע ביותר האפשרי: לשורה לא הייתה עמודת כמות, היא נחשבה
    // לשורת כותרת ו**נשמטה בשקט**. ההזמנה נוצרה עם 9 פריטים מתוך 10, בביטחון
    // מלא, ובלי שום סימן שמשהו חסר — לא בהזמנה ולא בהודעה לעובד.
    //
    // כאן משוחזר המספר מסוף התא: הוא נלקח ככמות והשאר נשאר כשם. הבדיקה
    // מצומצמת בכוונה לשורה שבה עמודת הכמות *נעדרת לגמרי*, כי בשורה תקינה
    // מספר בסוף השם הוא חלק מהשם ("50 יחידות") ואסור לגעת בו.
    // שני התנאים נדרשו אחרי שהשחזור המציא פריט משורת הכותרת של המסמך:
    // "עוסק מורשה: 514882910 | מס. תיק ניכויים: 934771205" נקראה כמוצר
    // "מס. תיק ניכויים" בכמות 934,771,205. הזמנה שגויה בשקט היא בדיוק מה
    // שהשחזור הזה נועד למנוע, ולכן הוא חייב להיות צר יותר מהבעיה שהוא פותר.
    //
    //   1. השורה קצרה **בדיוק** עד עמודת הכמות — כלומר הכמות הייתה העמודה
    //      האחרונה ונדבקה לתא שלפניה. שורת מנהלה בראש המסמך קצרה בהרבה,
    //      ולכן נופלת מהתנאי.
    //   2. המספר סביר ככמות. מספר עוסק מורשה או ברקוד אינו כמות בהזמנה.
    const cells = [...row.cells];
    let mergedFrom = null;

    //   3. השורה אינה מגיליון. שם תאים לא מתמזגים, ושורה קצרה פירושה תאים
    //      ריקים בסופה: "סוכריות חמוצות | ₪ 29.00" נקראה כ-29 יחידות (202420).
    if (!row.slots && cells[quantityColumn] === undefined && cells.length === quantityColumn) {
      const lastIndex = cells.length - 1;
      const match = String(cells[lastIndex] || "").match(/^(.*[^\d\s])\s+(\d+(?:[.,]\d+)?)$/);
      const value = match ? parseCleanNumber(match[2]) : null;
      if (value !== null && value <= MAX_MERGED_QUANTITY) {
        cells[lastIndex] = match[1].trim();
        mergedFrom = match[2];
      }
    }

    const quantityCell = mergedFrom !== null ? mergedFrom : cells[quantityColumn];

    // שם המוצר נבנה מהתאים שאינם עמודת הכמות — ובלי תאים שהם מספר בלבד.
    // בטבלה ממוספרת המונה יושב בעמודה נפרדת, ובלי הסינון הזה הוא נדבק לשם
    // ("1 חלב טרי") ומרעיל את החיפוש בקטלוג.
    //
    // אותו היגיון חל על שאר עמודות המנהלה של הזמנת רכש: ברקוד, תאריך אספקה
    // ומחיר. בלעדיו השם שהגיע לחיפוש היה
    // "*880025* גבינה לבנה 5% (100 גרם) 09/04/26 ILS 2.95".
    // תא המק"ט נשמר כ-sourceSku ולא נכנס לשם: "REF0013 103 חלב תנובה" (מרגל,
    // 23/11/26). רק כשהתא הוא קוד של אותיות וספרות — אם התאים זזו (PDF מוותר
    // על תא ריק) ובמקום המק"ט יושב שם מוצר, הוא נשאר בשם. ‏"Coca-Cola" אינו
    // קוד; מספר בלבד ממילא מסונן למטה.
    const isSkuCodeCell = (c, i) =>
      i === skuColumn &&
      Boolean(parseSkuCell(c)) &&
      ((/\d/.test(c) && /[A-Za-z]/.test(c)) || SKU_DIGITS_CODE_RE.test(String(c).trim()));
    const buildName = (cellsForName, isMeta) => {
      const textCells = cellsForName.filter((c) => parseCleanNumber(c) === null && !isMeta(c));
      return stripMetadataTokens((textCells.length ? textCells : cellsForName).join(" "));
    };
    const baseCells = cells.filter((_, i) => i !== quantityColumn && i !== noteColumn);
    const name = buildName(
      cells.filter((c, i) => i !== quantityColumn && i !== noteColumn && !isSkuCodeCell(c, i)),
      isMetadataCell
    );
    // ‏legacyName: השם כפי שנבנה לפני 23/11/26 (עם הקוד ועם המחיר בש"ח).
    // הכרעות אדם (ProductAlias) נשמרו לפי השם המנורמל, ולכן הכרעה שנשמרה
    // לפני השינוי יושבת תחת השם הישן. resolveItems מנסה אותו כשהחדש לא נמצא.
    const legacyName = buildName(
      baseCells,
      (c) => isMetadataCell(c) && !/ש["'״]?ח$/.test(String(c).trim())
    );

    // ההערה של הלקוח ("צבע תכלת בלבד, לא טורקיז") היא הוראה מחייבת למלקט.
    // כשהיא נדבקת לשם היא גם מרעילה את החיפוש וגם הולכת לאיבוד.
    const columnNote = noteColumn === null ? null : (cells[noteColumn] || "").trim() || null;

    const parsedQuantity = parseQuantityWithUnit(quantityCell);
    // ראה parseLooseQuantityCell. רק כשהצורה המדויקת לא נקראה — "3 יח'" נשאר כמו שהיה.
    const loose = parsedQuantity ? null : parseLooseQuantityCell(quantityCell);
    const quantity = parsedQuantity ? parsedQuantity.quantity : loose ? loose.quantity : null;
    const unit = parsedQuantity ? parsedQuantity.unit : null;

    // ── כמות 0 היא "לא להזמין" ──
    //
    // לקוחות שולחים את אותו קובץ אקסל בכל שבוע ומאפסים את מה שאינם רוצים.
    // השורה נקראה כ"בלי כמות = 1": "0 | חלב סויה" נכנס להזמנה כחלב סויה אחד
    // (הזמנה 202329, 14/10/26).
    if (quantity === null && /^0+(?:[.,]0+)?(?:\s*יח['׳]?)?$/.test(String(quantityCell || "").trim())) {
      if (name) skipped.push({ raw: row.raw, reason: "כמות 0 — הלקוח לא הזמין" });
      return;
    }

    // ── בגיליון, תא כמות ריק הוא "לא להזמין" ──
    //
    // אותו היגיון כמו כמות 0: הרשימה הקבועה כוללת את כל מה שהלקוח קונה
    // אי-פעם, והוא ממלא כמות רק במה שהוא רוצה השבוע. "בלי כמות = 1" הכניס
    // להזמנה 202420 שישה מוצרים שלא הוזמנו. מחוץ לגיליון אין לנו ודאות שהתא
    // ריק (ראה ATTACHMENT_MARKER_RE), ושם הכלל הישן נשאר.
    //
    // תאריך בתא הכמות הוא כותרת העמודה: הלקוחה כותבת שם את תאריך ההזמנה
    // ("28.10.26"), ושורת הכותרת נקלטה כמוצר "שם המוצר מחיר" בכמות 1.
    if (
      row.slots &&
      quantity === null &&
      (!String(quantityCell || "").trim() || isMetadataCell(quantityCell))
    ) {
      if (name && !isHeaderCell(name) && !isSectionCell(name)) {
        skipped.push({
          raw: row.raw,
          reason: String(quantityCell || "").trim()
            ? "תאריך או סכום בעמודת הכמות — שורת כותרת"
            : "תא הכמות ריק — הלקוח לא הזמין",
        });
      }
      return;
    }

    // שורת כותרת או כותרת מקבצת: התא ה"מספרי" אינו מספר.
    // כך "כמות | כיבוד" ו-"כמות | תחזוקה" נופלות לכאן ולא הופכות למוצר.
    //
    // ההבחנה בין השתיים חשובה: שורה שנראית ככותרת נשמטת בצדק, אבל שורה שיש
    // בה שם שנראה כמוצר ואין בה כמות היא **פריט שאבד**. שתיהן נראו קודם
    // אותו הדבר בדוח, ולכן פריט חסר היה בלתי נראה.
    if (quantity === null) {
      if (name) {
        // ── מתי שורה בלי כמות היא באמת פריט שאבד ──
        //
        // המבחן הוא מבני ולא מילולי: שורת פריט אמיתית **מגיעה עד עמודת
        // הכמות** — יש לה תא שם, פשוט לא מספרי. שורות הכותרת של המסמך
        // ("לכבוד: | כתובת למשלוח:") ושורות הסיכום ("מחיר כולל | 1,235.80")
        // קצרות בהרבה ואינן מגיעות לעמודה הזו בכלל.
        //
        // בלי המבחן הזה כל מסמך היה מייצר ערימת התראות שווא, ואזהרה שמופיעה
        // תמיד היא אזהרה שאיש לא קורא — כלומר הפריט שבאמת אבד נבלע בתוכה.
        // בטבלה בת שתי עמודות המבחן המבני לבדו אינו מספיק — גם "תאריך:
        // 02/08/26 | טלפון: 09-8631220" מגיעה לעמודה השנייה. תווית עם
        // נקודתיים היא שדה מנהלה, לא שם מוצר.
        const looksLikeLabelledField = /\S\s*:/.test(name);

        const quantityCellExists = cells[quantityColumn] !== undefined;
        const isHeaderRow =
          isHeaderCell(cells[quantityColumn]) || isHeaderCell(name) || isSectionCell(name);
        const suspectedItem =
          quantityCellExists &&
          !isHeaderRow &&
          !looksLikeLabelledField &&
          name.length >= 4 &&
          // חייבות להיות אותיות. בשורה "טלפון: | 09-8631220" הנקודתיים יושבות
          // בתא הכמות ולא בשם, ולכן מבחן התווית לא תופס אותה — והמספר היה הופך
          // לשם מוצר לחיפוש.
          /[֐-׿a-z]/i.test(name);

        // שורת פריט בלי כמות = יחידה אחת. עד היום היא רק סומנה כ"ייתכן שפריט
        // לא נקלט" — כלומר הלקוח היה מקבל הזמנה בלי מה שביקש, והאזהרה נחה
        // בשדה שאיש לא רואה. התקרה — ראה MAX_ASSUMED_ITEMS.
        // "כמות ריקה = 1" נכון רק כשתא הכמות באמת ריק. כשיש בו מילים, השורה
        // אינה שורת פריט של הטבלה: חתימת Outlook בטבלת עימוד ("Noy Givati |
        // Corporate & Office Services Coordinator | 21st Abba Hilel road")
        // נכנסה כפריט בכמות 1 (אף 5, 11/2026). נשארת ב-skipped כחשודה.
        const quantityCellHasWords =
          /[֐-׿a-z]{2,}/i.test(String(cells[quantityColumn] || "")) &&
          !isHeaderCell(cells[quantityColumn]);

        if (suspectedItem && !quantityCellHasWords && assumedCount < MAX_ASSUMED_ITEMS) {
          assumedCount += 1;
          const { instruction } = extractQualifiers(name);
          items.push({
            rawName: name,
            ...(legacyName !== name ? { legacyRawName: legacyName } : {}),
            quantity: 1,
            quantityAssumed: true,
            sourceSku: skuColumn === null ? null : parseSkuCell(cells[skuColumn]),
            unit: null,
            note: [columnNote, instruction].filter(Boolean).join(" | ") || null,
            sourceLine: row.raw.trim(),
          });
          return;
        }

        skipped.push({
          raw: row.raw,
          reason: suspectedItem
            ? "שורה עם שם מוצר אך בלי כמות — מעל תקרת השורות בלי כמות"
            : "אין כמות מספרית — שורת כותרת",
          suspectedItem,
        });
      }
      return;
    }

    if (!name) {
      skipped.push({ raw: row.raw, reason: "אין שם מוצר" });
      return;
    }

    if (isHeaderCell(name) || isSectionCell(name)) {
      skipped.push({ raw: row.raw, reason: "שורת כותרת" });
      return;
    }

    // ── "חלב סויה (ירוק כהה)" ואז "אם אין אז תכלת | 1" ──
    //
    // הלקוח פיצל פריט אחד לשתי שורות: המוצר בלי כמות, והחלופה עם הכמות
    // (ג.א.ש., 17/11/26). בלי האיחוד המוצר עצמו נשמט בשקט והחלופה חופשת
    // בקטלוג כאילו היא שם מוצר. כאן השם בא מהשורה הקודמת, והחלופה — הערה למלקט.
    if (previousLoneName && FALLBACK_ROW_RE.test(name)) {
      const { instruction } = extractQualifiers(previousLoneName);
      items.push({
        rawName: previousLoneName.replace(/[\s.]+$/, ""),
        quantity,
        sourceSku: null,
        unit,
        note: [columnNote, loose?.note, instruction, name].filter(Boolean).join(" | "),
        sourceLine: row.raw.trim(),
      });
      return;
    }

    const { instruction } = extractQualifiers(name);

    // ── שני מוצרים בשורה אחת: "קוטג+ גבינה לבנה | 1 יח' מכל סוג" ──
    //
    // אין דרך בטוחה לפצל בקוד: "יוגורט פירות 3%+0%" הוא שני אחוזי שומן של אותו
    // מוצר, ו"שוקולד מיקס (עלית +לא עלית)" אינו שני מוצרים בכלל. ההתאמה הייתה
    // בוחרת מוצר אחד — או במצב "מאמץ מירבי" מורידה את השורה להערה — וההזמנה
    // הייתה יוצאת עם חצי מהשורה. לכן ההזמנה נעצרת לבדיקה, עם השורה כפי שנכתבה.
    const reviewReason =
      loose?.reviewReason || (/[֐-׿%)]\s*\+\s*[֐-׿\d(]/.test(name) ? "שני מוצרים בשורה אחת" : null);

    items.push({
      rawName: name,
      ...(legacyName !== name ? { legacyRawName: legacyName } : {}),
      quantity,
      // המק"ט כפי שהוא בהזמנה של הלקוח — מזהה מוצע, לא מחייב. ראה findSkuColumn.
      sourceSku: skuColumn === null ? null : parseSkuCell(cells[skuColumn]),
      // null = יחידות מוצר. ערך אחר ("גרם", "ק\"ג", "מארז") הוא מה שהלקוח כתב,
      // והוא מוצג למלקט. הקוד אינו ממיר משקל לאריזות.
      unit,
      note: [columnNote, loose?.note, instruction].filter(Boolean).join(" | ") || null,
      ...(reviewReason ? { reviewReason } : {}),
      // השורה המקורית — נדרשת כדי להחריג אותה מהערת ההזמנה
      sourceLine: row.raw.trim(),
    });
  });

  // טבלה שאין בה אף כמות מפורשת אינה טבלת הזמנה — ראה אותו נימוק ב-parseLines
  if (!items.some((i) => !i.quantityAssumed)) return null;

  return items.length ? { items, skipped } : null;
};

// ── "3. עוגיות" — הנקודה שבלעה את הכמות ──
//
// הדפוס הזה הוא גם מספור של רשימה ("1. חלב / 2. עוגיות") וגם כמות שנכתבה עם
// נקודה ("3. עוגיות" = שלוש עוגיות), ואי אפשר להכריע ביניהם משורה בודדת.
// ‏enumeratedRows מכריע מהמסמך כולו: רק רצף שלם שמתחיל ב-1 הוא מספור, וכל
// מקרה אחר הוא כמות. הסימון מוסר לפני LINE_PATTERNS, ולכן שורה ממוספרת אמיתית
// לעולם אינה מגיעה לדפוס הכמות שלמטה.
//
// אחרי הסימון בא רווח, או תו שאינו ספרה. שתי הצורות נחוצות: "1. 2 עוגיות"
// היא שורה ממוספרת שיש בה כמות, ו-"3.עוגיות" נכתבת בלי רווח בכלל. מה שנשאר
// בחוץ הוא בדיוק מספר עשרוני — ב-"1.5 ליטר" אחרי הנקודה באה ספרה צמודה.
const ENUM_PREFIX = /^[-*•·]?\s*(\d{1,3})\s*[.)](?:\s+|(?=[^\d\s]))/;

/**
 * אילו שורות הן פריט ברשימה ממוספרת — כלומר המספר בהן הוא סידורי ולא כמות.
 * @returns {Set<number>} אינדקסים של שורות שמהן יש להסיר את הסימון
 */
const enumeratedRows = (rows) => {
  const marked = new Set();

  const numbered = [];
  rows.forEach((row, index) => {
    const match = row.raw.trim().match(ENUM_PREFIX);
    if (match) numbered.push({ index, value: Number(match[1]) });
  });

  // שורה בודדת אינה רשימה. היא גם לא צריכה להיות: "1. חלב" יוצא אותו דבר
  // משני הפירושים, ו-"3. עוגיות" — המקרה שהתחיל את כל זה — הוא כמות.
  if (numbered.length < 2) return marked;
  // מספור מתחיל ב-1 ועולה באחד. "1 טסטר צוייס / 3. עוגיות" אינו רצף כזה,
  // ולכן ה-3 שם הוא כמות ולא מקום ברשימה.
  if (numbered[0].value !== 1) return marked;
  for (let i = 1; i < numbered.length; i += 1) {
    if (numbered[i].value !== numbered[i - 1].value + 1) return marked;
  }

  numbered.forEach(({ index }) => marked.add(index));
  return marked;
};

// שורת רשימה חופשית: "2 מגשי תמרים", "- 3 שקיות פיסטוק", "מגש תמרים x2", "תמרים - 4"
// ── ו' החיבור שדבוקה לכמות ──
//
// בווצאפ מונים פריטים כמו שמדברים: "5 קלסר / ו3 אגסים". ה-ו' דבוקה לספרה
// ולכן השורה אינה מתחילה בספרה, אף דפוס כמות אינו נתפס, והיא נופלת למסלול
// "שורה בלי כמות = יחידה אחת" — כלומר **3 אגסים הופכים ל-1**, והשם שנשלח
// לחיפוש הוא "ו3 אגסים" עם "ו3" כמילה שמרעילה את השאילתה.
//
// נמדד בהזמנה אמיתית מלקוח. ‏ו' אינה נכנסת למחלקת התווים של התבליטים: הם
// סימני פיסוק והיא אות, והכנסתה לשם הייתה מוחקת אות פותחת משמות מוצרים.
//
// ── ‏(?:ו\s*)? ולא ‏ו?\s* ──
//
// הניסוח השני נראה זהה ומכניס backtracking **ריבועי**: שני `\s*` משני צדי
// אופציונלי מייצרים n דרכים לחלק אותו רצף רווחים, וכולן נבדקות לפני הכישלון.
// נמדד על הרגקס הזה: 5,000 רווחים = 27ms, 20,000 רווחים = **407ms**. הקלט
// כאן אינו מהימן — הודעת ווצאפ מותרת עד 40,000 תווים — ולכן זהו וקטור חסימה
// של הצינור, לא אי-יעילות. הניסוח כאן לינארי (0.06ms על 20,000).
// ── כמות עם יחידת מניין: "3 יח במבה", "במבה- 3 יח" ──
//
// הדפוסים הכלליים שלמטה לא הכירו את הצורות האלה. "3 יח במבה" נקרא ככמות 3
// של מוצר בשם "יח במבה", ו-"במבה- 3 יח" נפל ל"שורה בלי כמות = יחידה אחת" עם
// "3 יח" בתוך השם — ומנוע ההתאמה מצא לו "מעטפות חומות 100 יח'". נמדד בהזמנה
// #140221 (04/10/26).
//
// רק יחידות **מניין**. קילו, גרם וליטר אינם כאן בכוונה: "מלפפון- 5 קילו"
// יכול להיות 5 × "מלפפון 1 ק"ג" וגם 1 × "מלפפון 5 ק"ג", ובחירה שגויה היא 25
// ק"ג. כשהמידה נשארת בשם, מזהי הגרסה (qualifiers) מכריעים לפיה או עוצרים לאדם.
//
// בצורת "שם ואז כמות" נדרש מפריד (מקף / נקודתיים / =). בלעדיו "ביצים 30 יח"
// — שם של מוצר בקטלוג — היה הופך ל-30 תבניות ביצים. וכשהמוצר שנבחר הוא עצמו
// מארז של אותו מניין ("פחיות קולה - 24 יח" מול "פחיות קולה 24 יח"), resolveItems
// מתקן את הכמות לאריזה אחת — ראה countUnit שם.
const COUNT_UNIT = "יח['׳]?|יחידות|יחידה";

// ── "מגבונים – 10 חבילות", "מלח לימון- 4 שקיות", "נייר צץ רץ – חבילה" ──
//
// נמדד על ההזמנות שנתקעו ב-01–11/10/26: 20 שורות נכתבו כך, אף דפוס לא קרא
// אותן, וכולן נקלטו ככמות 1 עם "10 חבילות" בתוך השם — כלומר גם הכמות שגויה
// וגם החיפוש בקטלוג מורעל ("מגבונים – 10 חבילות" הותאם ל"חבילות שי לחג").
//
// רק מילים שפירושן **יחידת מכירה אחת**. מה שאינו כאן, ולמה:
//   • קרטון / ארגז — מכפלה. "בייגלה - 3 קרטונים" אינם 3 שקיות.
//   • בקבוקים / גלילים — לרוב מניין שבתוך האריזה ("נייר טואלט - 48 גלילים").
//   • שישיות / שלישיות — חלק מזהות המוצר. נמדד: "מים - 5 שישיות" נקרא כ-5
//     בקבוקי ליטר בודדים במקום 5 שישיות.
//   • קילו / ליטר — ראה למעלה.
// המפריד נדרש מאותה סיבה כמו ב-COUNT_UNIT: "טבליות למדיח 4 שקיות" הוא תיאור.
const PACK_UNIT =
  "חבילות|חבילה|חב['׳]?|שקיות|שקית|קופסאות|קופסה|קופסא|מארזים|מארז";
const SINGLE_PACK = "חבילה|שקית|קופסה|קופסא|מארז";
// "סוכר חום סוגת – חבילה", "עוגיות ריבה- חבילה אחת": הלקוח כתב כמה — אחת.
const SINGLE_PACK_RE = new RegExp(
  `^[-*•·]?\\s*(.{2,}?)\\s*[-–]\\s*(?:${SINGLE_PACK})(?:\\s+אחת)?$`
);

const LINE_PATTERNS = [
  {
    re: new RegExp(`^[-*•·]?\\s*(?:ו\\s*)?(\\d+(?:[.,]\\d+)?)\\s*(?:${COUNT_UNIT})\\s+([^\\d\\s].+)$`),
    groups: { qty: 1, name: 2 },
    countUnit: true,
  },
  {
    re: new RegExp(`^[-*•·]?\\s*(.{2,}?)\\s*[-–:=]\\s*(\\d+(?:[.,]\\d+)?)\\s*(?:${COUNT_UNIT})$`),
    groups: { name: 1, qty: 2 },
    countUnit: true,
  },
  { re: /^[-*•·]?\s*(?:ו\s*)?(\d+(?:[.,]\d+)?)\s*[xX*]?\s+(.{2,})$/, qtyFirst: true },
  // אחרי דפוס "כמות ואז שם": "3 חלב - 2 שקיות" נשאר 3 חלב, כמו שהיה
  {
    re: new RegExp(`^[-*•·]?\\s*(.{2,}?)\\s*[-–:=]\\s*(\\d+(?:[.,]\\d+)?)\\s*(?:${PACK_UNIT})$`),
    groups: { name: 1, qty: 2 },
  },
  { re: /^[-*•·]?\s*(.{2,}?)\s*[xX*]\s*(\d+(?:[.,]\d+)?)$/, qtyFirst: false },
  // ‏= הוא מפריד נפוץ בדיוק כמו המקף, והיעדרו עלה הזמנה שלמה: אמן מחשבים
  // כתבה "קולה דיאט = 12 / סודה = 24 / קולה קלאסיק = 24", ואף שורה לא נקראה
  // ככמות. גרוע מהשתיקה — "קולה זירו = 12" כן נכנס להזמנה, אבל כפריט אחד,
  // כי המסלול "שורה בלי כמות = יחידה אחת" קלט אותו עם ה-"= 12" בתוך השם.
  { re: /^[-*•·]?\s*(.{2,}?)\s*[-–:=]\s*(\d+(?:[.,]\d+)?)$/, qtyFirst: false },
  // ── "מוצר 24 x" — ה-x שנדד לסוף השורה ──
  //
  // הלקוח כתב "חלב גד 1 ליטר x24", אבל ה-x הוא תו לטיני בתוך שורה עברית,
  // ובחילוץ מ-PDF הוא מוצב מחדש לפי כללי הכיווניות ונוחת בסוף: "חלב גד 1
  // ליטר 24 x". אף אחד מהדפוסים למעלה לא מתאים לצורה הזו, וכל הודעה בפורמט
  // הזה נדחתה כ"לא זוהו שורות פריט" — כלומר הזמנה שלמה שלא נקלטה.
  //
  // ה-x בסוף הוא העוגן שמונע פירוש שגוי: שורה שמסתיימת במספר בלבד ("חלב 3")
  // אינה נתפסת כאן, אלא בדפוס המקף שמעליו.
  { re: /^[-*•·]?\s*(.{2,}?)\s+(\d+(?:[.,]\d+)?)\s*[xX*]$/, qtyFirst: false },
  // ── "3. עוגיות" ──
  //
  // אחרון בכוונה: קודם ינסו את כל הצורות המפורשות. הסייג `[^\d\s]` הוא מה
  // שמונע קריאה של מספר עשרוני כמספור — ב-"1.5 ליטר קולה" אחרי הנקודה בא
  // ספרה, הדפוס אינו נתפס, והשורה נשארת לדפוס הראשון שקורא 1.5 ככמות.
  { re: /^[-*•·]?\s*ו?(\d+)\s*[.)]\s*([^\d\s].+)$/, qtyFirst: true },
];

// ── כמות בסוף השורה, בלי מפריד: "חלב רגיל 2" ──
//
// הזמנה #140225 (04/10/26) נכתבה כולה כך: "חלב רגיל 2 / מעדנים פירות 4 /
// לחם חום 1". אף דפוס לא קרא את המספר, כל שורה נקלטה ככמות 1 עם המספר בתוך
// השם, ו"מעדנים פירות 4" הותאם ל"פירות 4 קילו".
//
// הצורה הזו מסוכנת לבד: "כנרת 13" היא כתובת ו"יום אף 5" הוא שם מוצר. לכן
// שלושה סייגים:
//   • מספר שלם עד MAX_TRAILING_QUANTITY — "קולה 1.5" ו"שוקולד 100" הם מידה.
//   • השורה אינה שדה מסמך (רחוב, קומה, טלפון) ויש בה מילת מוצר.
//   • לפחות MIN_TRAILING_ROWS שורות בהודעה בנויות כך. זו **רשימה** ולא שורה
//     בודדת — כתובת בחתימה מופיעה פעם אחת, ולא הופכת את שאר המכתב לרשימה.
const TRAILING_QUANTITY_RE = /^[-*•·]?\s*([^\d].*?[^\d\s])\s+(\d{1,2})$/;
const MAX_TRAILING_QUANTITY = 20;
const MIN_TRAILING_ROWS = 2;

const trailingQuantityRows = (rows, listMarkers) => {
  const hits = new Set();
  rows.forEach((row, index) => {
    if (row.cells.length >= 2) return;
    const collapsed = row.raw.trim().replace(/\s+/g, " ");
    const line = listMarkers.has(index) ? collapsed.replace(ENUM_PREFIX, "").trim() : collapsed;
    const match = line.match(TRAILING_QUANTITY_RE);
    if (!match) return;
    const quantity = Number(match[2]);
    if (quantity < 1 || quantity > MAX_TRAILING_QUANTITY) return;
    if (isBoilerplate(line) || isDocumentMetadata(line)) return;
    if (/\S\s*:/.test(line)) return;
    if (!hasProductWord(match[1])) return;
    // שורה שדפוס מפורש קורא ("חלב x 2", "חלב - 2") אינה ראיה לצורת רשימה, ולכן
    // אינה נספרת — אחרת שורה כזו ועוד כתובת "כנרת 13" היו מדליקות את הכלל
    if (LINE_PATTERNS.some(({ re }) => re.test(line))) return;
    hits.add(index);
  });
  return hits.size >= MIN_TRAILING_ROWS ? hits : new Set();
};

// ── שאלה של הלקוח אינה שורת מוצר ──
//
// בווצאפ הלקוח מתכתב באמצע ההזמנה: "נייר טישו זה מזכיר נייר מגבת?", "או שזה
// עם מלא סיבים?". השורות נקראו כפריטים בלי כמות, ההיסטוריה מצאה להן מוצרים
// ("מטהר אויר עם מקלות"), וההזמנה נעצרה (202336, 14/10/26). שאלה עוברת להערת
// ההזמנה, שם המשרד רואה אותה. חל רק על שורה בלי כמות: "אפשר גם 2 חלב?" נקראת
// כרגיל, כי הדפוסים המפורשים נבדקים לפני.
const isQuestionLine = (line) =>
  /\?[\s\p{Extended_Pictographic}‍️]*$/u.test(line) || /^האם(?:$|[^א-ת])/.test(line);

// מילת אריזה מרובה בשורה: הלקוח אמר כמה, גם אם אף דפוס לא קרא את המספר
const PACK_WORD_RE =
  /(?:^|[^א-ת])(?:שישיה|שישייה|שישיות|שישיית|שישית|קרטון|קרטונים|ארגז|ארגזים|מגש|מגשים|שרוול|שרוולים)(?=$|[^א-ת])/;

const KILO_AFTER_NUMBER_RE = /\d\s*(?:ק["״]?ג|קילו)(?=$|[^א-ת])/;
const COUNT_AFTER_NUMBER_RE = new RegExp(`\\d\\s*(?:${COUNT_UNIT})(?=$|[^א-ת])`);

// כמה שורות לכל היותר בכותרת של קבוצה ("כיבוד MSD" / "קומה 0 - סבטלנה")
const MAX_GROUP_HEADER_ROWS = 3;

/**
 * כותרות של קבוצות בתוך הזמנה מחולקת: קומה, מטבח, מחלקה, שם של עובד.
 *
 * הזמנה 202337 (14/10/26) חולקה לשמונה קבוצות, וכל כותרת ("מטבח קומה 0
 * -סבטלנה", "כיבוד MSD", "דפי") נקראה כפריט בלי כמות. שלוש מהן הגיעו לאדם
 * עם הצעות מגוחכות, והשאר מילאו את MAX_ASSUMED_ITEMS עד שפריטים אמיתיים נזרקו.
 *
 * כותרת היא רצף של עד שלוש שורות בלי כמות שבא אחרי שורה ריקה, ומיד אחריו
 * (בלי שורה ריקה) לפחות שתי שורות עם כמות. שורה בלי כמות **בתוך** רשימה
 * ("לחם שיפון מלא פרוס") אינה עונה על זה, וגם לא הזמנה שבה כל שורה מופרדת
 * בשורה ריקה.
 *
 * והסייג העיקרי: נדרשות **לפחות שתי** כותרות כאלה בהודעה. מבנה של קבוצות
 * חוזר על עצמו; שורה בודדת לפני רשימה ("מגבונים", ואחריה "3 חלב", "2 סוכר")
 * יכולה להיות פריט, וזריקתה להערה הייתה שולחת הזמנה חסרה.
 */
const groupHeaderRows = (rows, lineAt) => {
  const quantityForm = (index) => {
    const line = lineAt(index);
    return (
      LINE_PATTERNS.some(({ re }) => re.test(line)) ||
      SINGLE_PACK_RE.test(line) ||
      PACK_WORD_RE.test(line) ||
      // "קוטג 2" — כמות בסוף השורה (ראה trailingQuantityRows). נמדד: הזמנה
      // 202326 נכתבה כולה כך, ושתי שורות שלה נקראו ככותרות.
      TRAILING_QUANTITY_RE.test(line)
    );
  };
  const listRow = (index) =>
    index < rows.length &&
    !rows[index].blankBefore &&
    (quantityForm(index) || hasQuantitySignal(lineAt(index)));

  const runs = [];
  let start = 0;
  while (start < rows.length) {
    if (!rows[start].blankBefore) {
      start += 1;
      continue;
    }
    let end = start;
    while (
      end < rows.length &&
      end - start < MAX_GROUP_HEADER_ROWS &&
      (end === start || !rows[end].blankBefore) &&
      rows[end].cells.length < 2 &&
      !quantityForm(end) &&
      // "קולה זירו 5 יח'" — כמות ביחידות, כלומר שורת רשימה ולא כותרת
      !COUNT_AFTER_NUMBER_RE.test(lineAt(end)) &&
      !isQuestionLine(lineAt(end))
    ) {
      end += 1;
    }
    if (end > start && listRow(end) && listRow(end + 1)) runs.push([start, end]);
    start = Math.max(end, start + 1);
  }

  if (runs.length < 2) return new Set();
  const headers = new Set();
  for (const [from, to] of runs) for (let i = from; i < to; i += 1) headers.add(i);
  return headers;
};

// ── כותרת שתיה שקובעת את הגודל של השורות שמתחתיה ──
//
// לקוח 636 (23/11/26) כותב:
//
//     שתיה בבקבוקים גדולים:          שתיה בבקבוקים קטנים:
//     סודה = 12                       סודה = 24
//     קולה זירו = 18                  קולה זירו = 24
//
// הכותרת נזרקה כשורה בלי כמות, ושתי ה"סודה" נקראו כאותו מוצר — הגודל שהלקוח
// כתב פעם אחת לכל קבוצה הלך לאיבוד. אצל בעלת העסק "קטן" בשתיה הוא פחית
// ו"גדול" הוא בקבוק 1.5 ליטר, ולכן הכותרת מתורגמת למילים שמופיעות בשמות
// הקטלוג ("פחיות קולה זירו", "סודה 1.5 ליטר") ומוצמדת לשם של כל שורה בקבוצה.
//
// ‏"פחיות" היא מילת אריזה ו"1.5 ליטר" היא מידה (ראה qualifiers.js): מוצר
// שאין לו גרסה כזו עוצר לאדם, ולא נבחר בשקט בגודל הלא נכון.
const DRINK_CONTEXT_RE = /(?:^|[^א-ת])(?:ה?שתי[י]?ה|משקאות|ה?בקבוק(?:ים|י)?|ב?בקבוקים|ב?פחיות)(?=$|[^א-ת])/;
const SMALL_DRINK_RE = /(?:^|[^א-ת])(?:קטן|קטנה|קטנים|קטנות|אישי|אישיים|ב?פחיות|פחית)(?=$|[^א-ת])|330/;
const LARGE_DRINK_RE = /(?:^|[^א-ת])(?:גדול|גדולה|גדולים|גדולות|משפחתי|משפחתיים)(?=$|[^א-ת])|1[.,]5|ליטר\s+וחצי/;
// שורה שכבר אומרת איזה גודל — לא נוגעים בה. כל ספרה בשם נחשבת כזו: היא
// מידה ("0.5", "330") או כמות שלא נקראה ("קולה 24"), ובשני המקרים הוספת
// מידה רק הייתה מבלבלת
const STATES_DRINK_SIZE_RE =
  /(?:^|[^א-ת])(?:פחית|פחיות|בקבוק|בקבוקי|בקבוקים|קטן|קטנה|קטנים|קטנות|גדול|גדולה|גדולים|גדולות|אישי|ליטר|ל['׳]|מ["״]?ל)(?=$|[^א-ת])|\d/;
const SMALL_DRINK_SUFFIX = "פחיות";
const LARGE_DRINK_SUFFIX = "1.5 ליטר";
const MAX_DRINK_HEADER_WORDS = 6;

/**
 * לכל שורה שנמצאת מתחת לכותרת שתיה עם גודל — המילים שמוצמדות לשם.
 *
 * כותרת היא שורה בלי כמות שמסתיימת בנקודתיים, או כותרת קבוצה שזוהתה
 * (groupHeaderRows). בלי הדרישה הזו "בקבוק גדול" — פריט בלי כמות בהודעת
 * ווצאפ — היה מצמיד "1.5 ליטר" לכל השורות שאחריו, כולל "חלב 2".
 *
 * הקבוצה נגמרת בכותרת הבאה, ובשורה ריקה אחרי רשימה צמודה: "במבה = 10" אחרי
 * רווח מתחת לשתיה אינה שתיה. כשכל שורה בקבוצה מופרדת בשורה ריקה (אימייל
 * בפורמט HTML עושה את זה) השורה הריקה אינה סימן, והקבוצה נמשכת עד הכותרת הבאה.
 * @returns {Map<number, string>}
 */
const drinkSizeSections = (rows, lineAt, isItemRow, isGroupHeader) => {
  const sections = new Map();
  let suffix = null;
  let compact = null; // האם השורה הראשונה בקבוצה צמודה לכותרת
  rows.forEach((row, index) => {
    const line = lineAt(index);
    const withoutColon = line.replace(/\s*:+$/, "");
    const words = withoutColon.split(/\s+/).filter(Boolean).length;
    const header =
      !isItemRow(index) &&
      (/:\s*$/.test(line) || isGroupHeader(index)) &&
      !/\d\s*$/.test(withoutColon) &&
      words <= MAX_DRINK_HEADER_WORDS;
    if (header && DRINK_CONTEXT_RE.test(line)) {
      const small = SMALL_DRINK_RE.test(line);
      const large = LARGE_DRINK_RE.test(line);
      suffix = small !== large ? (small ? SMALL_DRINK_SUFFIX : LARGE_DRINK_SUFFIX) : null;
      compact = null;
      return;
    }
    if (header && !/\d/.test(line)) {
      suffix = null;
      return;
    }
    if (!suffix) return;
    if (compact === null) compact = !row.blankBefore;
    else if (compact && row.blankBefore) {
      suffix = null;
      return;
    }
    sections.set(index, suffix);
  });
  return sections;
};

const withDrinkSize = (name, suffix) =>
  suffix && !STATES_DRINK_SIZE_RE.test(name) ? `${name} ${suffix}` : name;

/**
 * נפילה: רשימת פריטים שורה-שורה, בלי טבלה.
 * @returns {{items: Array, skipped: Array}|null}
 */
const parseLines = (rows, { channel } = {}) => {
  const items = [];
  const skipped = [];
  let assumedCount = 0;

  // ── האם עברנו את ברכת הסיום ──
  //
  // מכאן ואילך זו החתימה, ולכן שורה בלי כמות אינה פריט. הכלל חל **רק על
  // שורות בלי כמות מפורשת**: לקוח שכותב "תודה" ואז "אה שכחתי, 3 מגבות" עדיין
  // ייקרא, כי הכמות שכתב היא ראיה חזקה יותר ממיקום השורה.
  //
  // ‏WhatsApp פטור בכוונה. אין שם חתימות, ויש שם בדיוק את הדפוס ההפוך: הודעות
  // נצברות ל-rawText אחד, ולכן "תודה" בהודעה אחת ו-"מתקן סבון" בהודעה הבאה
  // נראים כמו חתימה — בעוד שזו שיחה רגילה שבה הלקוח נזכר במשהו. זה בדיוק
  // המקרה ש"שורה בלי כמות = יחידה אחת" נועד להציל (ראה שם), ואסור לבטל אותו.
  // ‏Infinity = אין חתימה, כלומר הכלל לא חל על אף שורה. זה גם מה שמכבה אותו
  // בווצאפ, בלי ענף נוסף.
  const signatureStart = channel === "whatsapp" ? Infinity : signatureStartIndex(rows);

  // מחושב על המסמך כולו לפני הפירוק — ראה enumeratedRows
  const listMarkers = enumeratedRows(rows);
  const trailingRows = trailingQuantityRows(rows, listMarkers);
  const groupHeaders = groupHeaderRows(rows, (index) => {
    const collapsed = rows[index].raw.trim().replace(/\s+/g, " ");
    return (listMarkers.has(index) ? collapsed.replace(ENUM_PREFIX, "").trim() : collapsed)
      .replace(/(?:\s*[.!,;])+$/, "")
      .trim();
  });
  // ראה drinkSizeSections. שורת פריט = שורה שאחד הדפוסים קורא בה כמות.
  const drinkLineAt = (index) =>
    rows[index].raw.trim().replace(/\s+/g, " ").replace(/(?:\s*[.!,;])+$/, "").trim();
  const drinkSizes = drinkSizeSections(rows, drinkLineAt, (index) => {
    const line = drinkLineAt(index);
    return LINE_PATTERNS.some(({ re }) => re.test(line)) || trailingRows.has(index);
  }, (index) => groupHeaders.has(index));
  const sized = (index, name) => withDrinkSize(name, drinkSizes.get(index));

  rows.forEach((row, index) => {
    // ‏sourceLine הוא תמיד השורה כפי שהלקוח כתב אותה, גם כשהסימון מוסר: זה
    // המפתח שבו extractOrderNote מחריגה שורת פריט מהערת ההזמנה, ושורה שעברה
    // עיבוד לא הייתה נמצאת שם — כלומר הפריט היה חוזר ומופיע גם בהערה למלקט.
    const sourceLine = row.raw.trim();
    // ── כיווץ רצפי רווחים לפני התאמת הדפוסים ──
    //
    // שלושה מדפוסי השורה בנויים כ-`(.{2,}?)\s*[מפריד]`, וצירוף של כמת עצל
    // עם `\s*` הוא backtracking **ריבועי** על רצף רווחים ארוך: לכל אורך
    // אפשרי של הקבוצה העצלה נבדקות כל החלוקות של הרווחים.
    //
    // נמדד על הפרסר עצמו: שורה של 40,000 רווחים = **1.7 שניות**, ועם מילה
    // לפניה 8.7 שניות. הקלט אינו מהימן (הודעת ווצאפ מותרת עד 40,000 תווים),
    // ולכן זו חסימה של הצינור כולו ולא אי-יעילות.
    //
    // הכיווץ לינארי ואינו משנה התאמה: כל הדפוסים משתמשים ב-`\s*`/`\s+`
    // וממילא רואים רצף רווחים כרווח אחד. ‏sourceLine **אינו** נוגע —
    // ‏extractOrderNote מחריגה שורת פריט מההערה לפיו, וכיווץ שלו היה מחזיר
    // את השורה גם כפריט וגם כהערה למלקט.
    const collapsed = sourceLine.replace(/\s+/g, " ");
    // ‏"חלב - 2 יח'." / "18 פחיות קולה." — נקודה או סימן קריאה בסוף השורה הם
    // פיסוק ולא חלק מהשם, והם מנעו מהדפוסים לקרוא את הכמות (14/10/26). סימן
    // שאלה נשאר: הוא מה שמזהה שאלה (ראה isQuestionLine).
    const line = (listMarkers.has(index) ? collapsed.replace(ENUM_PREFIX, "").trim() : collapsed)
      .replace(/(?:\s*[.!,;])+$/, "")
      .trim();

    // ‏>= ולא >: ברכת הסיום עצמה אינה פריט. זה מה שחוסם ברכה שאינה ברשימת
    // הנימוסים ולכן אינה מדולגת קודם — "שבת שלום", "חג שמח", "sincerely".
    const inSignature = index >= signatureStart;

    // ראה REQUEST_PREFIX_RE. מחושב לפני בדיקת הברכה: "שלום, 2 חלב" נפתחת
    // בברכה, אבל יש בה פריט עם כמות מפורשת.
    const request = stripRequestPrefix(line);

    if (!request && isBoilerplate(line)) {
      skipped.push({ raw: sourceLine, reason: "טקסט פתיחה/סגירה" });
      return;
    }

    if (isCreditRequest(line)) {
      skipped.push({ raw: sourceLine, reason: "בקשת זיכוי / החזרה — לא פריט" });
      return;
    }

    // ── שורת פרטי קשר אינה פריט, גם כשנראה שיש בה כמות ──
    //
    // הבדיקה הייתה קיימת רק במסלול "שורה בלי כמות = יחידה אחת" שלמטה, ולכן
    // שורת חתימה עקפה אותה דרך LINE_PATTERNS והפכה לפריט (ראה
    // CONTACT_LINE_PATTERNS למה זה קרה ומה זה עלה).
    //
    // ‏isContactLine ולא isDocumentMetadata: הרשימה הרחבה כוללת גם כותרות
    // מסמך ("חשבונית", "תעודת משלוח", "הנחה"), ובקטלוג יש עשרה מוצרים אמיתיים
    // שנפתחים בדיוק במילים האלה. פסילתם כאן הייתה מוחקת אותם מכל הזמנה.
    if (isBareMoneyLine(line)) {
      skipped.push({ raw: sourceLine, reason: "סכום כסף — לא פריט" });
      return;
    }

    if (isContactLine(line)) {
      skipped.push({ raw: sourceLine, reason: "שורת חתימה / פרטי קשר" });
      return;
    }

    if (groupHeaders.has(index)) {
      skipped.push({ raw: sourceLine, reason: "כותרת של קבוצה (קומה / מחלקה / שם) — לא פריט" });
      return;
    }

    // השורה בלי הפתיח נבדקת ראשונה; השורה המקורית נשארת כגיבוי, כך שהתנהגות
    // קיימת לא משתנה כשהגרסה המקוצרת לא נקראת.
    const attempts = (request ? [request.line, line] : [line]).flatMap((attempt) =>
      LINE_PATTERNS.map((pattern) => ({ attempt, ...pattern }))
    );
    const requestNote = (text) =>
      text === request?.line && REQUEST_TIMING_RE.test(request.prefix) ? request.prefix : null;

    for (const { attempt, re, qtyFirst, groups, countUnit } of attempts) {
      const match = attempt.match(re);
      if (!match) continue;

      const g = groups || (qtyFirst ? { qty: 1, name: 2 } : { name: 1, qty: 2 });
      const quantityRaw = match[g.qty];
      const name = match[g.name].trim();

      const quantity = Number(String(quantityRaw).replace(",", "."));
      // "0 חלב סויה" — הלקוח איפס שורה ברשימה הקבועה שלו. ראה parseTable.
      if (quantity === 0 && name && !isHeaderCell(name)) {
        skipped.push({ raw: sourceLine, reason: "כמות 0 — הלקוח לא הזמין" });
        return;
      }
      if (!Number.isFinite(quantity) || quantity <= 0) continue;
      // אותה תקרה שחלה על כמות ששוחזרה מתא מאוחד, מאותו נימוק: מספר בסדר גודל
      // כזה הוא טלפון, ח.פ או ברקוד ולא כמות. רשת שנייה מתחת לסינון שדות
      // המסמך — פורמט חתימה שלא הכרנו ייפול כאן ולא יגיע לקטלוג.
      if (quantity > MAX_MERGED_QUANTITY) continue;
      if (!name || isHeaderCell(name) || isSectionCell(name)) continue;

      // "קפה 200 גרם" — המספר שייך למידה ולא לכמות. אם השם שנשאר מתחיל
      // ביחידת מידה, הפירוק שגוי ומדלגים על הדפוס הזה.
      // (בלי `\b` — הוא לא עובד אחרי אות עברית; ראה ההערה על BOILERPLATE_PATTERNS)
      if (/^(?:גרם|גר'|ק"ג|קילו|ליטר|מ"ל|יחידות|יח')(?:$|[^֐-׿\w])/.test(name)) continue;

      const { instruction } = extractQualifiers(name);
      items.push({
        rawName: sized(index, name),
        quantity,
        unit: null,
        note: [instruction, requestNote(attempt)].filter(Boolean).join(" | ") || null,
        sourceLine,
        ...(countUnit ? { countUnit: true } : {}),
      });
      return;
    }

    // ברכה שגם בלעדיה לא נקראה כפריט עם כמות — חוזרת להיות ברכה, כמו קודם
    if (request && isBoilerplate(line)) {
      skipped.push({ raw: sourceLine, reason: "טקסט פתיחה/סגירה" });
      return;
    }

    // ── "נייר צץ רץ – חבילה": יחידת מכירה אחת, נכתבה במילה ולא בספרה ──
    //
    // כמות מפורשת לכל דבר, ולכן אינה quantityAssumed: השורה הצהירה שהיא פריט.
    const singlePack = line.match(SINGLE_PACK_RE);
    if (singlePack) {
      const name = singlePack[1].trim();
      if (hasProductWord(name) && !isHeaderCell(name) && !isSectionCell(name)) {
        const { instruction } = extractQualifiers(name);
        items.push({ rawName: sized(index, name), quantity: 1, unit: null, note: instruction || null, sourceLine });
        return;
      }
    }

    // ── "חלב רגיל 2": רשימה שבה הכמות בסוף השורה, בלי מפריד ──
    //
    // ראה trailingQuantityRows. נבדק אחרי כל הדפוסים המפורשים ולפני "שורה
    // בלי כמות", שהייתה קולטת את השורה ככמות 1 עם המספר בתוך השם.
    if (trailingRows.has(index) && !inSignature) {
      const match = line.match(TRAILING_QUANTITY_RE);
      const name = match[1].trim();
      const { instruction } = extractQualifiers(name);
      items.push({
        rawName: sized(index, name),
        quantity: Number(match[2]),
        unit: null,
        note: instruction || null,
        sourceLine,
        // הכמות הוסקה מצורת הרשימה ולא נכתבה עם מפריד, ולכן שורה שלא נמצא לה
        // מוצר מקבלת את אותו טיפול כמו שורה בלי כמות — ראה droppedAsText
        quantityFromTrailing: true,
      });
      return;
    }

    // ── שורה בלי כמות = פריט אחד ──
    //
    // "הזמנה נוספת / 3 מגבות נייר / מתקן סבון" — מתקן הסבון נזרק כאן, כי לא
    // הייתה לידו ספרה. הלקוח ביקש מוצר והוא פשוט לא הגיע להזמנה. מי שכותב
    // שורת מוצר בלי מספר מתכוון לאחד.
    //
    // הסכנה ההפוכה היא שורת שיחה שהופכת לפריט ("הזמנה נוספת"). היא נחסמת
    // בשלושה מקומות: כאן נפסלות שורות שאינן נראות כשם מוצר, למטה נדרש שיהיה
    // בהודעה לפחות פריט אחד עם כמות מפורשת, ובהתאמה לקטלוג פריט שכמותו הונחה
    // ולא נמצא לו מוצר חוזר להיות שורה מדולגת במקום להפיל את ההזמנה.
    const wordCount = line.split(/\s+/).filter(Boolean).length;
    // ‏"מים מינרלים - 2 שישיות (12 יח')": שורה שכתוב בה כמה. היא אינה נספרת
    // בתקרת השורות בלי כמות, ומותרות בה יותר מילים — בלי זה היא נזרקה בשקט
    // (202337, 14/10/26: שבע מילים, מעל MAX_WORDS_IN_ASSUMED_ITEM).
    // מספר לבדו אינו מספיק: "משלוח לאבא הלל 12, קומה 15" היא כתובת. נדרשת
    // מילת כמות — יחידות, קילו, או אריזה.
    // ושורה שכולה כמות ("6 יח'") אינה פריט בכלל — אין בה שם של מוצר.
    const amountOnly = !/[א-ת]{2,}/.test(line.replace(/יחידות|יחידה|יח['׳]?|ק["״]?ג|קילו/g, " "));
    const statesAmount =
      !amountOnly &&
      (PACK_WORD_RE.test(line) || COUNT_AFTER_NUMBER_RE.test(line) || KILO_AFTER_NUMBER_RE.test(line));
    const looksLikeItemName =
      // שורה מרובת תאים היא שורת טבלה שהפרסר הטבלאי כבר ויתר עליה (למשל כשלא
      // זוהתה עמודת כמות). לקרוא אותה כשם מוצר אחד פירושו לחפש בקטלוג
      // "כמות<טאב>מוצר" — כלומר גם כותרת הטבלה הופכת לפריט. אותו מבחן משמש
      // ב-extractOrderNote כדי להבדיל שורת טבלה משורת טקסט.
      row.cells.length < 2 &&
      line.length > 2 &&
      (wordCount <= MAX_WORDS_IN_ASSUMED_ITEM || (statesAmount && wordCount <= MAX_WORDS_IN_AMOUNT_ITEM)) &&
      /[֐-׿a-z]/i.test(line) && // חייבות להיות אותיות: "0521234567" אינו מוצר
      !/\S\s*:/.test(line) && // "כתובת: ..." — שדה מנהלה, לא מוצר
      !isHeaderCell(line) &&
      !isSectionCell(line) &&
      // אותם דפוסים שמנקים נייר מכתבים מהערת ההזמנה — כתובת, טלפון, ח.פ,
      // "סה\"כ". שימוש חוזר בהם כאן חוסך היוריסטיקה שנייה שתסטה מהראשונה.
      !isDocumentMetadata(line) &&
      // מה שאחרי ברכת הסיום הוא חתימה, לא הזמנה — ראה signatureStartIndex.
      //
      // ‏hasQuantitySignal הוא הסייג: הוא מנכה תאריך, שעה, טלפון וסכום כסף,
      // ובודק אם נשאר מספר לצד מילה. הניסוח הראשון כאן חסם לפי מיקום בלבד,
      // ולכן "אה שכחתי, 2 ריסיס" אחרי "תודה" נזרק — למרות שהלקוח כתב כמות
      // מפורשת. פסיק לפני המספר מספיק כדי ש-LINE_PATTERNS לא יזהה אותו,
      // ולכן מיקום לבדו אינו מבחן מספיק. כמות שנכתבה גוברת על מיקום השורה.
      !(inSignature && !hasQuantitySignal(line)) &&
      // שאלה אינה בקשה: "נייר טישו זה מזכיר נייר מגבת?" — ראה isQuestionLine
      !isQuestionLine(line) &&
      // ── התקרה חלה על שורות שיחה, לא על שורה שכתוב בה כמה ──
      //
      // ‏"מים מינרלים - 2 שישיות (12 יח')", "צלחות גדולות - קרטון": אף דפוס
      // אינו קורא אותן (ראה PACK_UNIT למה), ולכן הן נספרו כ"בלי כמות". הזמנה
      // 202337 (14/10/26) הגיעה לתקרה באמצע, ו-10 פריטים אמיתיים נזרקו **בשקט**
      // — לא בעגלה, לא בשורות שלא זוהו.
      (assumedCount < MAX_ASSUMED_ITEMS || statesAmount);

    if (looksLikeItemName) {
      assumedCount += 1;
      const { instruction } = extractQualifiers(line);
      items.push({
        rawName: sized(index, line),
        quantity: 1,
        quantityAssumed: true,
        unit: null,
        note: instruction || null,
        sourceLine,
      });
      return;
    }

    if (line.length > 2) {
      // הסיבה מבחינה בין השתיים, כי הן דורשות פעולה שונה: "לא זוהתה כמות"
      // אומר לעובד לבדוק אם הלקוח התכוון לפריט, ו"חתימה" אומר לו שאין כאן
      // מה לבדוק. שתיהן מוצגות בעמודת "מה זוהה" במסך הקליטה.
      skipped.push({
        raw: sourceLine,
        reason:
          inSignature && !hasQuantitySignal(line)
            ? "שורת חתימה (אחרי ברכת הסיום)"
            : isQuestionLine(line)
              ? "שאלה / שיחה — לא פריט"
              : "לא זוהתה כמות בשורה",
      });
    }
  });

  // ── הודעה שכולה שורות בלי כמות אינה הזמנה ──
  //
  // בלי הסייג הזה כל הודעת ווצאפ קצרה ("שניה", "מתי מגיע?") הייתה נכנסת
  // כהזמנה בת פריט אחד. הכמות המפורשת היא מה שמבדיל רשימת קניות משיחה,
  // ולכן ההנחה "כמות 1" מצטרפת להזמנה קיימת ואינה יוצרת אחת.
  //
  // מוחזר null ולא רשימה ריקה: זה הערוץ שאומר לקורא "לא זיהיתי כאן הזמנה",
  // והוא מייצר בעצמו את ההסבר ואת ההבחנה בין שאלה לפורמט לא מוכר.
  if (!items.some((i) => !i.quantityAssumed)) return null;

  return items.length ? { items, skipped } : null;
};

/**
 * הערת ההזמנה: הטקסט החופשי שאינו טבלה ואינו נימוסים.
 * שם נמצאים דברים כמו "הזמנה למחר מוקדם בבוקר" — קריטי למלקט.
 */
// ── שורות שאינן הערה אלא נייר מכתבים ──
//
// הערת ההזמנה מגיעה למי שמלקט, וכל שורה בה היא שורה שהוא צריך לקרוא. מסמך
// עסקי פותח בשם החברה, בכתובתה ובמספר ההזמנה — מידע שכבר קיים במערכת ואינו
// אומר למלקט דבר. בהזמנה שנבדקה כאן ההערה הכילה שש שורות, ורק שתיים מהן היו
// באמת הוראות ("אספקה בין 07:00-11:00", "מוצרי חלב באריזה מקוררת נפרדת").
//
// ארבע שורות רעש לכל שתי שורות תוכן פירושן שאף אחד לא יקרא את ההערה, ואז
// גם ההוראה האמיתית תלך לאיבוד. לכן דווקא כאן ניקוי הוא מה שמשמר מידע.
//
// הסינון הוא של *צורה* ולא של תוכן: כל דפוס כאן מזהה מבנה של שדה מסמך.
// שים לב לגבול המילה: `\b` ב-JavaScript מוגדר מול `\w` שהוא ASCII בלבד, ולכן
// אחרי אות עברית הוא **לעולם לא מתאים**. הניסיון הראשון כאן נכתב עם `\b`,
// והתוצאה הייתה שכל הדפוסים העבריים נכשלו בשקט — שורות הטלפון ומספר ההזמנה
// המשיכו להופיע בהערה כאילו לא נכתב כאן דבר. זו אותה מלכודת שמתועדת למעלה
// ליד BOILERPLATE_PATTERNS.
const AFTER = "(?:$|[^֐-׿\\w])";

const DOCUMENT_METADATA_PATTERNS = [
  /בע["']?מ\s*$/,                                              // "מרכז מזון גולן בע"מ"
  /^(?:רח'|רחוב|שד'|שדרות|ת\.?ד\.?|קומה)\s/,                   // שורת כתובת
  new RegExp(`^(?:הזמנת רכש|הזמנה מספר|הצעת מחיר|חשבונית|תעודת משלוח|קבלה)${AFTER}`),
  new RegExp(`^(?:סה["']?כ|סהכ|מע["']?מ|מחיר כולל|לתשלום|הנחה)${AFTER}`),
  new RegExp(`^(?:אושר ע["']?י|חתימה|בכבוד רב|בברכה)${AFTER}`),
  // "מס." עם נקודה הוא הכתיב הנפוץ בטפסים ("מס. תיק ניכויים"), ובלי הנקודה
  // בתו האופציונלי השורה הזו שרדה את הסינון בהזמנה אמיתית.
  new RegExp(`^(?:עוסק מורשה|ח\\.?פ\\.?|מס[.'"]? ?(?:עוסק|ספק|תיק))${AFTER}`),
  new RegExp(`^(?:טלפון|פקס|נייד|מייל|דוא["']?ל|לידי|מהדורה|תנאי תשלום)${AFTER}`),
  /^ט\.?ל\.?ח\.?$/,                                            // "ט.ל.ח"
];

// ── שורת פרטי קשר: חתימת מייל ──
//
// מופרדת מ-DOCUMENT_METADATA_PATTERNS **בכוונה**, ולא מתוך סדר.
//
// הדפוסים למעלה נבדקים על שורה שאין בה כמות. הם מזהים *כותרות מסמך*, ונכתבו
// מתוך הנחה שהם לעולם לא יראו שורת פריט. ההנחה נכונה שם ושגויה כאן: בקטלוג
// יש עשרה מוצרים אמיתיים שנפתחים בדיוק במילים האלה — "חשבונית ששולמה
// פעמיים", "תעודת משלוח שבוטלה", "הנחה" — שורות התאמה חשבונאית שנמכרות כפריט.
// הפעלת כל הרשימה לפני LINE_PATTERNS מחקה את עשרת המוצרים האלה מכל הזמנה.
//
// הדפוסים כאן, לעומת זאת, מזהים **פרטי קשר**, ופרטי קשר אינם שם מוצר בשום
// הקשר. לכן רק הם רשאים לפסול שורה שיש בה כמות מפורשת. נמדד: אף אחד מ-4,320
// שמות המוצרים בקטלוג אינו נתפס בהם.
//
// מה שהם מונעים: הדפוס `שם [-–:] מספר` ב-LINE_PATTERNS רואה במקף שבתוך מספר
// טלפון מפריד בין שם לכמות, ולכן "Mobile: +972-54-9765334" הפך לפריט
// "Mobile: +972-54" בכמות 9,765,334. בנתוני אמת זה הפיל שמונה הזמנות, וארבע
// מהן לא היו הזמנות בכלל אלא תשובת "תודה" עם חתימה מתחתיה.
const CONTACT_LINE_PATTERNS = [
  // תווית באנגלית. הרשימה הישנה הכילה `email|tel|fax|phone` בלבד, ושלוש
  // הצורות הנפוצות בחתימה עסקית ישראלית חמקו ממנה.
  /^(?:mobile|cell(?:ular)?(?:\s*phone)?|office(?:\s*phone)?|direct|tel(?:ephone)?|fax|phone|e-?mail|mail|web(?:site)?|www|skype|whatsapp|linkedin)\s*[:.\-–]/i,
  // תווית בת אות אחת, ואחריה מספר: "T: 073-2527602", "F: +972-3-9212187".
  // נדרשת ספרה או `+` אחרי הנקודתיים כדי ש-"M: מגבות" לא ייפסל.
  /^[tfmpew]\s*[:.]\s*\+?\d/i,
  // כתובת מייל בכל מקום בשורה. הכמתים חסומים ולא `+`: `[\w.+-]+@` על שורה
  // ארוכה בלי `@` סורק מכל מיקום עד סוף השורה, כלומר ריבועי בקלט חיצוני.
  /[\w.+-]{1,64}@[\w-]{1,63}\.[\w.]{2,63}/,
  /(?:https?:\/\/|www\.)\S+/i,                                 // כתובת אתר
  // ── מספר טלפון בלי תווית ──
  //
  // שבע ספרות ומעלה ברצף אחד, עם מפריד יחיד לכל היותר ביניהן. הגבול הזה הוא
  // מה שמפריד טלפון מכמות: כמות בהזמנה סיטונאית היא בת ארבע ספרות לכל היותר
  // (ראה MAX_MERGED_QUANTITY), ואילו טלפון ישראלי הוא 9–10 ספרות, ועם קידומת
  // בינלאומית 12.
  //
  // הלוכסן **אינו** מפריד כאן בכוונה, כדי שתאריך ("14/12/2023") יישאר שלושה
  // רצפים קצרים ולא רצף אחד ארוך.
  //
  // ‏(?<![A-Za-z\d]) — הרצף אינו מתחיל באמצע מילה. הזמנת רכש של מרגל
  // (PO26000634, 23/11/2026) מציגה מק"ט פנימי ומק"ט ספק זה לצד זה:
  // ‏"REF0013 103 חלב תנובה" — והספרות "0013 103" הן שבע ספרות עם מפריד אחד.
  // ‏10 מתוך 13 שורות נראו כטלפון וההזמנה כולה נפסלה כ"רשימת אנשי קשר".
  // ספרות שצמודות לאותיות הן קוד, לא טלפון; טלפון בא אחרי רווח או תווית.
  /(?<![A-Za-z\d])\+?\d(?:[\s.()\-–]?\d){6,}/,
  /^(?:email|tel|fax|phone)\b/i,
  // ── כותרות של מייל מועבר או מצוטט ──
  //
  // "נשלח: יום א 04 אוקטובר 2026 09:58" נקרא כפריט בכמות 58 — הנקודתיים
  // בשעה נראו לדפוס `שם : מספר` כמפריד. נמדד ב-#140227 ו-#140231 (04/10/26):
  // מייל של הנהלת חשבונות ("מצרפת חשבונית") הפך להזמנת שגיאה בגלל השורה הזו.
  // ‏"תאריך:" אינו כאן בכוונה: לקוחות כותבים "תאריך: יום ג" כהוראת אספקה, והיא
  // חייבת להגיע להערה למלקט. Outlook העברי כותב "נשלח:", ו-Gmail את ה-Date האנגלי.
  /^(?:מאת|נשלח|אל|נושא|עותק|עותק מוסתר|from|sent|to|subject|date|cc|bcc)\s*:/i,
  /^-{3,}\s*(?:original message|forwarded message|הודעה מקורית|הודעה שהועברה)/i,
  /^(?:on .{5,200} wrote:|בתאריך .{5,200} (?:מאת|כתב|כתבה)[^\n]{0,200}:)$/i,
  // ── כתובת באנגלית בחתימה ──
  //
  // "34 HaHarash St.  Hod Hasharon, Israel" נקראה כ-34 יחידות של מוצר (14/10/26,
  // הזמנה 202337). שורה עברית אינה נתפסת כאן — יש לה DOCUMENT_METADATA_PATTERNS.
  /^\d{1,4}\s+[A-Za-z][A-Za-z'\s.-]{1,40}\b(?:St|Street|Rd|Road|Ave|Avenue|Blvd|Boulevard)\b\.?/i,
  /,\s*Israel\.?$/i,
];

// שורת פרטי קשר נחשבת גם שדה מסמך — כדי שתמשיך להיות מסוננת מהערת ההזמנה
// ומהמסלול של "שורה בלי כמות". ההפרדה נוגעת רק לשאלה מי רשאי לפסול שורה
// שיש בה כמות מפורשת.
DOCUMENT_METADATA_PATTERNS.push(...CONTACT_LINE_PATTERNS);

// אורך מרבי של שורה שנבדקת כשדה מסמך. שדה מסמך — כתובת, טלפון, "סה\"כ" —
// קצר בהרבה, וקיצוץ הקלט הופך את הבדיקה לחסומה מול שורה עצומה שהגיעה מחוץ
// למערכת (אותו שיקול כמו ב-hasQuantitySignal, ראה שם).
const MAX_METADATA_LINE_LENGTH = 400;

const isDocumentMetadata = (line) => {
  const text = String(line || "").slice(0, MAX_METADATA_LINE_LENGTH);
  return DOCUMENT_METADATA_PATTERNS.some((p) => p.test(text));
};

const isContactLine = (line) => {
  const text = String(line || "").slice(0, MAX_METADATA_LINE_LENGTH);
  return CONTACT_LINE_PATTERNS.some((p) => p.test(text));
};

// ── חתימה באנגלית בלי ברכת סיום ──
//
// מייל שכולו קובץ מצורף מגיע בלי "בברכה", ולכן signatureStartIndex אינו
// מוצא גבול, והחתימה נכנסה במלואה ל"הערות הלקוח" — ההערה שמצוטטת ללקוח
// במייל האישור ("Lea Jeni | Novolog Logistics | HaMaayan Street 55 | …",
// הזמנה 202420). שורה בודדת כמו "Novolog Logistics" אינה פרט קשר, ולכן
// ההכרעה היא על הבלוק כולו: בלוק בלי אות עברית אחת, קצר כחתימה, שיש בו
// לפחות שני פרטי קשר. הדרישה לאפס עברית היא שמגינה על הוראת משלוח אמיתית
// שכתובה ליד מספר טלפון.
const SIGNATURE_HINT_PATTERNS = [
  /^[\w-]+(?:\.[\w-]+)+\/?$/i,                                  // novologlogistics.co.il
  /^,?\s*israel\.?$/i,
  /^,?\s*\d{5,7}$/,                                             // מיקוד
  /\b(?:st|street|rd|road|ave|avenue|blvd)\b\.?\s*\d{0,4}$/i,    // HaMaayan Street 55
  /\bon teams\b|^(?:sent from my|get outlook for)\b/i,
];
const isSignatureHint = (line) =>
  isContactLine(line) || SIGNATURE_HINT_PATTERNS.some((p) => p.test(line));

const latinSignatureRows = (rows) => {
  const dropped = new Set();
  // רק במייל שההזמנה בו היא קובץ מצורף. שם גוף המכתב הוא חתימה בלבד, ואילו
  // במייל רגיל בלוק אנגלי עם רחוב וטלפון יכול להיות כתובת משלוח למלקט.
  if (!rows.some((row) => isAttachmentMarker(row.raw))) return dropped;
  let block = [];
  const flush = () => {
    const lines = block.map((i) => String(rows[i].raw || "").trim()).filter(Boolean);
    if (
      lines.length &&
      lines.length <= MAX_SIGNATURE_ROWS &&
      !lines.some((l) => /[֐-׿]/.test(l)) &&
      lines.filter(isSignatureHint).length >= 2
    ) {
      block.forEach((i) => dropped.add(i));
    }
    block = [];
  };
  rows.forEach((row, index) => {
    // גבולות הבלוק: סימון קובץ מצורף ושורת טבלה — שניהם אינם חלק מהחתימה
    if (isAttachmentMarker(row.raw) || row.cells.length >= 2) flush();
    else block.push(index);
  });
  flush();
  return dropped;
};

const extractOrderNote = (rows, items, { channel } = {}) => {
  // ההחרגה חייבת להיות לפי *השורה המקורית* ולא לפי שם המוצר: בפורמט רשימה
  // השורה היא "10 חלב 3% תנובה" ואילו שם המוצר הוא "חלב 3% תנובה" בלי הכמות.
  // השוואה לפי השם בלבד לא התאימה לאף שורה, וכל ההזמנה הועתקה להערה —
  // כלומר customer_note של ההזמנה הכיל שוב את כל הפריטים, כזבל למלקט.
  const itemLines = new Set(
    items
      .flatMap((item) => [item.sourceLine, item.rawName])
      .filter(Boolean)
      .map((v) => String(v).trim())
  );

  // אותו גבול בדיוק שמשמש את parseLines. שימוש חוזר ולא חישוב שני: שני
  // גבולות שונים היו מייצרים שורה שאינה פריט **וגם** אינה בהערה, כלומר
  // שורה שנעלמה משני המקומות בלי שאיש יראה אותה.
  const signatureStart = channel === "whatsapp" ? Infinity : signatureStartIndex(rows);
  const latinSignature = channel === "whatsapp" ? new Set() : latinSignatureRows(rows);

  const noteLines = rows
    .filter((row, index) => {
      const line = row.raw.trim();
      if (!line || isBoilerplate(line)) return false;
      // חתימה אינה הערה למלקט. בלי זה הרעש רק עובר מרשימת הפריטים להערה —
      // ראה signatureStartIndex.
      if (index >= signatureStart || latinSignature.has(index)) return false;
      // "--- קובץ מצורף: X ---" הוא סימון שלנו, לא משהו שהלקוח כתב
      if (isAttachmentMarker(line)) return false;
      if (row.cells.length >= 2) return false; // שורת טבלה
      if (itemLines.has(line)) return false;
      if (isBareMoneyLine(line)) return false;
      if (isHeaderCell(line) || isSectionCell(line)) return false;
      if (isDocumentMetadata(line)) return false;
      // שורה שהיא רק מספר או תו בודד
      if (/^\d+$/.test(line) || line.length < 4) return false;
      // תווית ריקה ("הערות להזמנה:") — הכותרת של ההערה, לא ההערה עצמה.
      // התוכן שמתחתיה נשמר; רק השורה שאין בה דבר מלבד הכותרת מוסרת.
      if (/^[^:]{2,20}:$/.test(line)) return false;
      return true;
    })
    .map((row) => row.raw.trim());

  return noteLines.length ? noteLines.join(" | ").slice(0, 500) : null;
};

// ─────────────────────────────────────────────────────────────
//  "האם יש כאן בכלל ניסיון הזמנה"
// ─────────────────────────────────────────────────────────────
//
// הפרסר לא מצא פריטים. מה שנשאר הוא להכריע מה לעשות עם ההודעה, ולהכרעה הזו
// שתי טעויות אפשריות — ושתיהן יקרות:
//
//   • "זו לא הזמנה" על הזמנה בפורמט שאינו מוכר  →  הזמנה שאבדה בשקט.
//   • "דורש טיפול" על כל הודעת שיחה              →  מסך הקליטה מתמלא ב"שגיאה
//     בקריאה", כל שורה כזו גם שולחת מייל התראה, והמסך שנועד להציל הזמנות הופך
//     לרעש שאיש לא פותח. כלומר גם הטעות הזו מאבדת הזמנות — רק בדרך ארוכה יותר.
//
// המימוש הקודם שאל "האם ההודעה נראית שיחתית", ודרש לשם כך סימן שאלה מפורש.
// בווצאפ רוב השיחה נכתבת בלי סימן שאלה ("בסדר", "אני אשלח אחר כך"), ולכן כמעט
// כל הודעה נפלה לצד ה"דורש טיפול" — אלפי הודעות שיחה בתיבת הטיפול.
//
// לכן הכיוון התהפך: לא "האם זו שיחה" אלא **"האם יש ראיה חיובית להזמנה"**.
// בלי ראיה ההודעה נסגרת בשקט כ-not_an_order; עם ראיה היא עולה לעיני אדם.
// ההנחה שכל הודעה היא הזמנה-בכוח נכונה במייל, שאליו כותבים כדי להזמין, ושגויה
// בווצאפ — שבו מנהלים שיחה, וההזמנה היא המיעוט.

// הודעה בודדת ארוכה מזה אינה שיחה טיפוסית אלא בקשה מפורטת, וכזו נשלחת כדי
// להזמין. הסף נמוך יחסית בכוונה: הזמנה בטקסט חופשי ("תשלחו לי כמה חבילות
// מהתמרים שהיו בפעם הקודמת, לאירוע ביום חמישי…") אינה מכילה כמות מפורשת
// ואינה רשימה, ולכן זה הסימן היחיד שנשאר לה. הודעת שיחה באורך כזה נדירה.
const ORDER_ATTEMPT_MIN_LENGTH = 250;

// שורות תוכן מזה ומעלה, **בתוך הודעה אחת**, הן רשימה ולא משפט.
const ORDER_ATTEMPT_MIN_ROWS = 4;

// מספרים שאינם כמות.
//
// בלי הניכוי הזה "תודה, קיבלתי את 12345" ו-"נדבר ב-14:00" נספרים כראיה להזמנה,
// כלומר בדיוק הרעש שהבדיקה באה למנוע. הניכוי הוא של *צורה*: תאריך, שעה, רצף
// ספרות ארוך (טלפון / מספר הזמנה / ח.פ) וסכום כסף.
const NON_QUANTITY_NUMBER_PATTERNS = [
  // ── תאריך, בשני ניסוחים נפרדים ולא באחד ──
  //
  // הניסוח המאוחד `\d{1,4}[-.\/]\d{1,2}` בלע גם **כמות עשרונית**: "2.5 קילו
  // תמרים" נראה לו כתאריך, הספרות נוכו, והשורה נסגרה בשקט כהודעת שיחה. עסק
  // שמוכר במשקל כותב כמויות כאלה, ולכן הנקודה מחייבת שלושה חלקים כדי להיחשב
  // תאריך, בעוד לוכסן ומקף — שאינם מופיעים בכמות — מספיקים בשניים.
  /\d{1,2}\.\d{1,2}\.\d{2,4}/g, // 4.8.26
  /\d{1,4}[-\/]\d{1,2}(?:[-\/]\d{2,4})?/g, // 04/08/26, 4-8
  /\d{1,2}:\d{2}/g, // שעה
  // רצף של 5 ספרות ומעלה: טלפון, מספר הזמנה, ח.פ. כמות אמיתית קצרה מזה,
  // ולכן "1000 יחידות" שורד ואילו "קיבלתי את הזמנה 12345" מנוכה.
  /\d[\d\-]{4,}/g,
  /\d+(?:[.,]\d+)?\s*(?:₪|ש["']?ח|%)/g, // מחיר או אחוז
];

/**
 * האם נשאר בשורה מספר שיכול להיות כמות, אחרי ניכוי המספרים שאינם כמות.
 *
 * ‏ReDoS: דפוס המחיר מכיל `\d+` ואחריו סיומת שעשויה לא להתאים, ולכן שורה בת
 * עשרות אלפי ספרות הייתה גוררת נסיגה ריבועית. הקריאה מגיעה רק אחרי שנבדק
 * שההודעה קצרה מ-ORDER_ATTEMPT_MIN_LENGTH, אבל התלות הזו שקופה מדי מכדי
 * לסמוך עליה — הקיצוץ כאן הופך את הפונקציה לחסומה בעצמה.
 */
const hasQuantitySignal = (line) => {
  const stripped = NON_QUANTITY_NUMBER_PATTERNS.reduce(
    (text, pattern) => text.replace(pattern, " "),
    String(line).slice(0, ORDER_ATTEMPT_MIN_LENGTH * 2)
  );
  if (!/\d/.test(stripped)) return false;
  // מספר לבדו אינו הזמנה — "1" הוא תשובה לסקר. נדרשת מילה לצידו.
  return /[֐-׿A-Za-z]{2,}/.test(stripped);
};

// ── קובץ מצורף הוא ראיה, וגם קובץ שלא ידענו לקרוא ──
//
// לא רק אקסל ו-PDF. הזמנה שנשלחה כצילום של דף, או שהוכתבה כהקלטה קולית, מגיעה
// לצינור בלי מילה אחת של טקסט קריא — ובלי הכלל הזה היא נסגרת בשקט כ"הודעת
// שיחה". זה בדיוק המקרה שהצינור מגן עליו במפורש (ראה textForIngestion
// ב-incomingOrderController), ולכן כל קובץ נחשב ראיה.
//
// היוצאת מן הכלל היא מדבקה: היא לעולם אינה הזמנה, והיא נפוצה מספיק בשיחת
// ווצאפ כדי להחזיר לתיבת הטיפול בדיוק את הרעש שהבדיקה באה למנוע.
//
// ⚠ בלי `\b` אחרי "מדבקה": ‏`\b` ב-JavaScript מוגדר מול `\w` שהוא ASCII בלבד,
// ולכן אחרי אות עברית הוא **לעולם לא מתאים** — הניסוח הראשון כאן נכשל בשקט על
// "מדבקה.webp" ורק בדיקת ה-mimeType הצילה אותו. אותה מלכודת מתועדת ליד
// BOILERPLATE_PATTERNS ו-DOCUMENT_METADATA_PATTERNS.
const STICKER_FILENAME = /^(?:מדבקה|sticker)(?:$|[^֐-׿\w])/i;
// תחילית ולא התאמה מלאה: ווצאפ מוסיפה פרמטרים ("image/webp; codecs=...")
const STICKER_MIME = /^image\/webp/i;

const isOrderEvidenceAttachment = (att = {}) =>
  !STICKER_FILENAME.test(String(att?.filename || "")) &&
  !STICKER_MIME.test(String(att?.mimeType || ""));

/**
 * האם **הודעה בודדת** בנויה כמו הזמנה.
 *
 * ההפרדה להודעות היא העיקר כאן, לא פרט מימוש — ראה looksLikeOrderAttempt.
 */
const isOrderShapedMessage = (message) => {
  const text = String(message || "");

  // ── למה החתימה **כן** נספרת כאן, אף שאינה שורת פריט ──
  //
  // מפתה לנכות אותה: "סבבה / תודה" עם חתימה מתחתיה הוא מייל בן 330 תווים,
  // כלומר תשובה בת שתי מילים שחוצה את סף האורך ועולה לטיפול אנושי. אבל
  // הניכוי נמדד על 220 הודעות אמיתיות והוא מזיז את האיזון לכיוון האסור:
  // עשר הודעות עברו מ"עולה לאדם" ל"נסגרת בשקט", וביניהן "קבלו ביטול טעיתי
  // בהזמנה שולחת חדשה" — הודעה שאסור לאבד. הסיבה היא שגם הודעה עניינית קצרה
  // חיה על סף האורך, והחתימה היא שדוחפת אותה מעליו.
  //
  // האיזון כאן מכוון ולא סימטרי (ראה ההסבר הארוך למעלה), ולכן מחיר החתימה —
  // הודעת שיחה שעולה לעין אדם — זול ממחיר האלטרנטיבה. מה שהחתימה **לא**
  // עושה יותר הוא להפוך לפריט בהזמנה; זה נחסם ב-parseLines, לא כאן.
  if (text.length >= ORDER_ATTEMPT_MIN_LENGTH) return true;

  const contentRows = splitRows(text).filter((row) => !isBoilerplate(row.raw.trim()));
  if (contentRows.length >= ORDER_ATTEMPT_MIN_ROWS) return true;

  return contentRows.some((row) => hasQuantitySignal(row.raw));
};

/**
 * ראיה חיובית לכך שההודעה היא ניסיון הזמנה, גם כשלא נקרא ממנה אף פריט.
 *
 * ── למה הבדיקה היא לכל הודעה בנפרד ולא על הטקסט המשורשר ──
 *
 * רשומת ווצאפ אינה הודעה אחת אלא עד 40 הודעות שנצברו מאותו שולח, משורשרות
 * ב-rawText עם שורה חדשה בין כל אחת (ראה collectWhatsappMessage). בדיקה על
 * הטקסט המשורשר סופרת כל *תור בשיחה* כשורה ברשימה, ולכן חמש הודעות של
 * "מה שלומך" / "בסדר גמור" / "שניה" נראות כמו רשימת פריטים בת חמש שורות
 * ועולות לטיפול אנושי — כלומר בדיוק ההצפה שהבדיקה באה למנוע. אותו דבר קורה
 * לסף האורך: עשרים הודעות שיחה קצרות חוצות יחד 250 תווים.
 *
 * הזמנה אמיתית שפוצלה לכמה הודעות אינה נפגעת: היא מכילה כמות מפורשת לפחות
 * באחת מהן, ואז parseLines קורא אותה כהזמנה ולא מגיע לכאן בכלל.
 *
 * @param {Object} input
 * @param {string} input.text - הטקסט המלא (משמש כשאין פירוט הודעות)
 * @param {Array}  [input.rows] - הפלט של splitRows על text, אם כבר חושב
 * @param {Array}  [input.attachments] - סיכומי הקבצים שצורפו
 * @param {string[]} [input.segments] - ההודעות שנצברו, כל אחת בנפרד
 * @returns {boolean}
 */
const looksLikeOrderAttempt = ({ text, attachments, segments } = {}) => {
  if ((attachments || []).some(isOrderEvidenceAttachment)) return true;

  const messages = (segments || []).map((s) => String(s || "")).filter((s) => s.trim());
  if (messages.length) return messages.some(isOrderShapedMessage);

  // אין פירוט הודעות (מייל, הרצה ידנית, או ווצאפ בלי צבירה) — הטקסט הוא ההודעה.
  //
  // כאן ישב עותק שני של אותם שלושה מבחנים, ולכן כל כוונון היה צריך להיעשות
  // פעמיים — ובפועל לא נעשה: ניכוי שורות החתימה נוסף ל-isOrderShapedMessage
  // בלבד, והמסלול הזה, שהוא **מסלול המייל**, המשיך לספור חתימה כתוכן. קריאה
  // אחת במקום עותק שני היא מה שמונע את החזרה של הפער.
  return isOrderShapedMessage(String(text || ""));
};

/**
 * ניתוח הודעה בפרסר הפנימי.
 *
 * מחזיר את אותו מבנה כמו extractOrder ב-llm.js, כדי להיות תחליף שקוף.
 *
 * @param {Object} input
 * @param {string} input.text - גוף ההודעה (אחרי פירוק MIME והמרת HTML)
 * @param {string} [input.channel]
 * @param {Object} [input.sender]
 * @param {string} [input.subject]
 * @param {Array} [input.attachments] - ראה looksLikeOrderAttempt
 * @param {string[]} [input.segments] - ההודעות שנצברו, כל אחת בנפרד
 * @returns {Object} תוצאת ניתוח בפורמט של extractOrder
 */
// ─────────────────────────────────────────────────────────────
//  טבלה שנקראה בהצלחה — ואינה הזמנה
// ─────────────────────────────────────────────────────────────
//
// ── מה קרה בשטח ──
//
// המשרד שלח מייל: "צירפתי מטה רשימת לקוחות עם מספר", ואליו
// `רשימת לקוחות לפי מספר.csv`. הפרסר קרא את הקובץ כטבלת הזמנה והוציא ממנו
// **770 פריטים** — שורה לכל לקוח, שם הלקוח כשם המוצר, ומספר השורה בקובץ
// ככמות. נוצרה הזמנה #10018 עם 763 פריטים שלא זוהו.
//
// ההשלכה לא נעצרה בהזמנה אחת: היא לבדה הייתה 74% מכל שורות הפריט שנכשלו
// במערכת, וכל דוח על "למה הזמנות לא נכנסות" הצביע בגללה על הסיבות הלא נכונות.
//
// ── למה הבדיקה כאן ולא על הטקסט ──
//
// לפני הפרסור אין במה להבחין: קובץ CSV של לקוחות וקובץ CSV של הזמנה נראים
// זהים — שורות, טאבים, מספרים. ההבדל מתגלה רק אחרי שיודעים מה יצא: אם
// ה"כמויות" הן 1,2,3,4… הן מספרי שורה, ואם ה"שמות" מכילים טלפונים וכתובות
// הם אנשי קשר. שתי הראיות האלה קיימות רק על התוצאה.

// מתחת לזה אין מסה סטטיסטית — הזמנה קטנה עלולה במקרה להיראות כך.
const REJECT_TABLE_MIN_ITEMS = 8;

// חלק השורות שנראות כפרטי קשר, שמעליו הטבלה אינה טבלת מוצרים.
// ‏0.6 ולא 0.9: בקובץ הלקוחות חלק מהשורות הן שם חברה בלבד בלי טלפון, והן
// אינן נתפסות ב-isContactLine. גם 60% הוא כבר טבלה שאין בה מה להזמין.
const REJECT_TABLE_CONTACT_SHARE = 0.6;

// תקרת פריטים בהזמנה יחידה. ההזמנה האמיתית הגדולה ביותר שנמדדה כאן היא 133
// שורות, והתקרה נשמרת רחוקה ממנה כדי שלא תיגע בהזמנה סיטונאית חריגה.
const REJECT_TABLE_MAX_ITEMS = 300;

/**
 * האם הכמויות הן בעצם מספרי שורה.
 *
 * ‏looksLikeSerialColumn הקיים דורש 1,2,3… מדויק מהשורה הראשונה, והוא נבדק
 * על עמודה *לפני* שנבחרה. כאן נדרשת בדיקה סלחנית יותר על התוצאה: בקובץ
 * האמיתי שורת הכותרת נבלעה, הרצף התחיל ב-1 והמשיך ברציפות לאורך 770 שורות,
 * אבל די בשורה חריגה אחת כדי לשבור השוואה מדויקת.
 */
const quantitiesAreRowNumbers = (items) => {
  const q = items.map((i) => Number(i.quantity));
  if (q.length < REJECT_TABLE_MIN_ITEMS) return false;
  if (!q.every((n) => Number.isInteger(n) && n > 0)) return false;

  // ── שני תנאים, ולא רק "רוב המעברים הם +1" ──
  //
  // התנאי הראשון לבדו נכשל בבדיקה: הזמנה סיטונאית שהכמויות בה מחזוריות
  // (1,2,3,4,5,6,7,1,2,3…) מקיימת 86% מעברי +1 והייתה נדחית כקובץ נתונים.
  //
  // מה שמפריד מונה שורות ממחזוריות הוא הטווח: מונה מטפס מ-1 עד סוף הקובץ,
  // ולכן הערך הגבוה ביותר בו קרוב למספר השורות. במחזור הוא נשאר קטן — 7
  // מתוך 140 שורות. הכמות הגדולה בהזמנה אמיתית אינה קשורה למספר השורות בה.
  const max = Math.max(...q);
  if (max < q.length * 0.8) return false;

  // כמה מהשורות ממשיכות בדיוק את קודמתה (+1)
  let consecutive = 0;
  for (let i = 1; i < q.length; i += 1) if (q[i] === q[i - 1] + 1) consecutive += 1;

  // ‏0.8 מהמעברים: רצף עולה כמעט מלא הוא מונה שורות, לא כמויות שהלקוח כתב.
  return consecutive / (q.length - 1) >= 0.8;
};

/**
 * סיבה לפסול טבלה שנקראה, או null אם היא נראית כהזמנה.
 */
const notAnOrderTableReason = (items = []) => {
  if (items.length > REJECT_TABLE_MAX_ITEMS) {
    return `הקובץ מכיל ${items.length} שורות — זו אינה הזמנה אלא קובץ נתונים. לא נוצרה הזמנה.`;
  }

  if (items.length < REJECT_TABLE_MIN_ITEMS) return null;

  // ── נבדק **שם המוצר בלבד**, לא השורה המקורית ──
  //
  // הניסוח הראשון בדק גם את `sourceLine`, וחסם את הזמנה #10007 — הזמנת רכש
  // אמיתית מ-PDF. הסיבה: `isContactLine` מזהה טלפון כרצף של 7 ספרות ומעלה עם
  // מפרידים, ושורת טבלה מתומחרת ("גבינה לבנה  120  4.50  540.00") היא בדיוק
  // רצף כזה. כלומר כל הזמנה שיש בה עמודת מחיר נראתה כרשימת אנשי קשר.
  //
  // שם מוצר, לעומת זאת, אינו מכיל טלפון או מייל בשום הזמנה אמיתית — וכשהוא
  // כן מכיל, זה מפני שהשורה היא איש קשר ולא מוצר. זו הראיה, והיא לבדה.
  const contactRows = items.filter((i) => isContactLine(i.rawName)).length;
  const share = contactRows / items.length;

  if (share >= REJECT_TABLE_CONTACT_SHARE) {
    return (
      `${Math.round(share * 100)}% מהשורות מכילות טלפון, מייל או כתובת — ` +
      `זו רשימת אנשי קשר ולא רשימת מוצרים. לא נוצרה הזמנה.`
    );
  }

  if (quantitiesAreRowNumbers(items)) {
    return (
      `ה"כמויות" בקובץ הן רצף רץ (1, 2, 3…) — כלומר מספרי שורה ולא כמויות. ` +
      `לא נוצרה הזמנה.`
    );
  }

  return null;
};

// ── טבלה "מפורקת": תא בכל שורה ──
//
// דף הזמנה של פלטפורמה (Zestt — ההזמנות של ROOMS/פתאל, 11/11/2026) נקרא
// מהדפדפן כטקסט שבו כל תא של הטבלה יושב בשורה משלו:
//
//   שם המוצר / מק"ט / כמות / סה"כ כמות / מחיר (₪) / סה"כ (₪)
//   1
//   סוכר לבן 1 ק"ג בשקית (1 יח')
//   ZNS-10
//   5
//   5
//   יח'
//   4.30
//   21.50
//   פטור ממע"מ          ← שורת הערה אופציונלית
//   2
//   ...
//
// parseLines קרא את זה כ-25 "פריטים" ("10 × ZNS", "244.07 × ₪"), כי אין בשום
// שורה גם שם וגם כמות. כאן מזהים את המבנה עצמו: כותרת עמודות של תא-בשורה,
// ואחריה רצף שורות ממוספרות 1, 2, 3 שכל אחת מסתיימת במחיר ובסה"כ.
//
// ההכרעה זהירה בכוונה. כל שורה נבדקת בחשבון שלה: הכמות × המחיר = הסה"כ.
// שורה אחת שלא מסתדרת מבטלת את כל הזיהוי, ואז ממשיכים לפרסרים הרגילים
// ומשם לטיפול אנושי. הזמנה שנעצרת עדיפה על הזמנה עם כמויות שגויות.

const STACKED_NAME_HEADER = /^(שם\s+(ה)?מוצר|שם\s+(ה)?פריט|תיאור(\s+(ה)?מוצר)?|מוצר|פריט)$/;
const STACKED_QTY_HEADER = /^כמות/;
const STACKED_HEADER_CELL = /^(שם\s+(ה)?מוצר|שם\s+(ה)?פריט|תיאור|מוצר|פריט|מק["״']?ט|ברקוד|קוד(\s+פריט)?|כמות|סה["״]?כ|מחיר|יחידה|יח['׳]?\s*מידה|הנחה|מע["״]?מ|#)/;
const STACKED_MONEY = /^-?\d{1,7}(?:,\d{3})*\.\d{2}$/;
const STACKED_NUMBER = /^\d+(?:\.\d+)?$/;
const STACKED_UNIT = /^(יח['׳]?|יחידות|יחידה|ליטר|ל['׳]|ק["״]?ג|קילו|גרם|ג['׳]|מארז|מארזים|ארגז|ארגזים|חבילה|חבילות|קרטון|שקית|שקיות|בקבוק|בקבוקים|pcs|unit|units|kg|l)$/i;

const toMoney = (cell) => Number(String(cell).replace(/,/g, ""));

const parseStackedTable = (rows) => {
  const cellOf = (row) => (row ? row.raw.trim() : "");

  // ── כותרת: 3 ומעלה תאי כותרת ברצף, אחד בכל שורה, ובהם שם וכמות ──
  let bodyStart = -1;
  for (let i = 0; i < rows.length && bodyStart < 0; i++) {
    let j = i;
    while (j < rows.length && j - i < 10 && STACKED_HEADER_CELL.test(cellOf(rows[j]))) j++;
    const header = rows.slice(i, j).map(cellOf);
    // ── כותרת בלי "שם המוצר" (28/12/2026) ──
    //
    // הדף של Zester נקרא לפעמים לפני שהתרגומים שלו נטענו, ואז חסרות בו
    // "שם המוצר" ו"מק"ט" ונשאר "כמות / סה"כ כמות / מחיר (₪) / סה"כ (₪)".
    // הטבלה לא זוהתה, parseLines קרא את הדף, וכל המוצרים נכנסו בכמות 1.
    // כותרת כזו מתקבלת רק כשיש בה מחיר ומיד אחריה שורה "1"; החשבון של כל
    // שורה (כמות × מחיר = סה"כ) נבדק בהמשך כרגיל.
    const hasName = header.some((c) => STACKED_NAME_HEADER.test(c));
    const priced = header.some((c) => /^מחיר/.test(c)) && cellOf(rows[j]) === "1";
    if (
      header.length >= 3 &&
      (hasName || priced) &&
      header.some((c) => STACKED_QTY_HEADER.test(c))
    ) {
      bodyStart = j;
    }
  }
  if (bodyStart < 0) return null;

  // ── מכאן זו טבלה מפורקת, או שאין טבלה ──
  //
  // בלי שורה "1" מיד אחרי הכותרת אין כאן טבלה כזו (סתם שורות שנראות כמו
  // כותרת), וממשיכים לפרסרים הרגילים. **עם** שורה "1" זו טבלה מזוהה, וכל
  // תקלה בה מחזירה סיבה ולא null: הנפילה לפרסר השורות קוראת את הדף הזה
  // כעשרות פריטי זבל ("10 × ZNS"), וזה גרוע מעצירה לטיפול אנושי.
  if (cellOf(rows[bodyStart]) !== "1") return null;
  const fail = (row, why) => ({
    failed: `טבלת ההזמנה בדף זוהתה אבל לא נקראה במלואה — שורה ${row}: ${why}. ההזמנה נעצרה לבדיקה ידנית.`,
  });

  const items = [];
  const skipped = [];
  let i = bodyStart;
  let expected = 1;

  while (i < rows.length && cellOf(rows[i]) === String(expected)) {
    const name = cellOf(rows[i + 1]);
    if (!name || !/[A-Za-z\u0590-\u05FF]/.test(name) || STACKED_UNIT.test(name)) {
      return fail(expected, "אין שם מוצר");
    }

    // התאים שבין השם לבין המחיר והסה"כ (שני ערכים כספיים צמודים)
    let k = i + 2;
    const middle = [];
    while (
      k + 1 < rows.length &&
      !(STACKED_MONEY.test(cellOf(rows[k])) && STACKED_MONEY.test(cellOf(rows[k + 1])))
    ) {
      middle.push(cellOf(rows[k]));
      k++;
      if (middle.length > 6) return fail(expected, "לא נמצאו מחיר וסה\"כ");
    }
    if (k + 1 >= rows.length) return fail(expected, "לא נמצאו מחיר וסה\"כ");
    const price = toMoney(cellOf(rows[k]));
    const total = toMoney(cellOf(rows[k + 1]));

    // מק"ט: תא ראשון שאינו מספר ("ZNS-10"), או מספר כשאחריו עוד שני מספרים
    // ("1342", 2, 2). מה שנשאר: כמות, ואופציונלית סה"כ כמות ויחידה.
    const cells = middle.filter((c) => !STACKED_UNIT.test(c));
    const numbers = cells.filter((c) => STACKED_NUMBER.test(c));
    let sku = null;
    if (cells.length && !STACKED_NUMBER.test(cells[0])) sku = cells.shift();
    else if (numbers.length >= 3) sku = cells.shift();
    if (!cells.length || !cells.every((c) => STACKED_NUMBER.test(c)) || cells.length > 2) {
      return fail(expected, "מבנה התאים אינו מוכר");
    }

    // כמות שמסתדרת עם החשבון. "כמות" ו"סה"כ כמות" שונות כשהפריט נמכר במארז;
    // הכמות להזמנה היא זו שהמחיר חושב לפיה.
    const fits = (q) => Math.abs(q * price - total) <= Math.max(0.02, total * 0.005);
    const candidates = cells.map(Number);
    const quantity = price > 0 ? candidates.find(fits) : candidates[0];
    if (!quantity || quantity <= 0) {
      return fail(expected, `הכמות אינה מסתדרת עם המחיר (${price}) והסה"כ (${total})`);
    }

    const { instruction } = extractQualifiers(name);
    items.push({
      rawName: name,
      quantity,
      sourceSku: sku ? parseSkuCell(sku) : null,
      // יחידה היא תיאור האריזה של המוצר בפלטפורמה ("ליטר" לבקבוק של ליטר),
      // לא יחידת מידה להמרה — ולכן לא מועברת למלקט.
      unit: null,
      note: instruction || null,
      sourceLine: name,
    });

    // שורות הערה עד המספר הבא ("פטור ממע"מ")
    i = k + 2;
    expected += 1;
    while (i < rows.length && cellOf(rows[i]) !== String(expected)) {
      const extra = cellOf(rows[i]);
      // שורות הסיכום. בלי העצירה, "סה"כ כמות / 4" אחרי שלושה מוצרים נקרא
      // כתחילת שורה 4 והפיל את כל הטבלה.
      if (/^סה["״]?כ(?:\s|$)/.test(extra)) break;
      // שורת סיום הטבלה — שורה שאינה הערה קצרה. נעצרים כאן.
      if (extra.length > 40 || STACKED_MONEY.test(extra)) break;
      skipped.push({ raw: extra, reason: "הערה בטבלה" });
      i++;
      if (skipped.length > 50) break;
    }
  }

  // ── שורות שנבלעו ──
  //
  // הלולאה נעצרת בשורה הראשונה שאינה "המספר הבא", ולכן שורה שבורה באמצע
  // הייתה מסיימת את הטבלה בשקט — הזמנה חלקית שנכנסת בהצלחה. הדף מצהיר כמה
  // מוצרים יש בו ("סה"כ 6 מוצרים"), וכשההצהרה קיימת היא חייבת להתאים.
  // כשהתרגומים לא נטענו נשאר מההצהרה רק המספר, בשורה שמעל "מספר הזמנה".
  const declared =
    rows
      .map((row) => cellOf(row).match(/^סה["״]?כ\s+(\d+)\s+(?:מוצרים|פריטים|שורות)$/))
      .find(Boolean) ||
    rows
      .slice(0, bodyStart)
      .map((row, r) => /^מספר הזמנה/.test(cellOf(rows[r + 1])) && cellOf(row).match(/^(\d{1,3})$/))
      .find(Boolean);
  if (declared && Number(declared[1]) !== items.length) {
    return {
      failed:
        `טבלת ההזמנה בדף מצהירה על ${declared[1]} מוצרים אבל נקראו ${items.length}. ` +
        `ההזמנה נעצרה לבדיקה ידנית.`,
    };
  }

  if (!items.length) return null;

  // ── הערה ──
  //
  // ‏extractOrderNote אוסף כל שורה שאינה פריט, וכאן זה כל הדף: מחירים,
  // מק"טים, "אושר", "הורד מסמך". ההערה מודפסת על התעודה, ולכן בדף כזה היא
  // רק מה שתחת תווית "הערות" במפורש — ואם אין, אין הערה.
  let note = null;
  for (let r = 0; r < rows.length; r++) {
    const m = cellOf(rows[r]).match(/^הער(?:ה|ות)(?:\s+(?:להזמנה|לספק))?\s*:?\s*(.*)$/);
    if (!m) continue;
    const value = (m[1] || cellOf(rows[r + 1])).trim();
    // ‏"Loading..." הוא מחוון הטעינה של הדף, לא הערה של הלקוח
    if (value && !STACKED_HEADER_CELL.test(value) && !/^loading\b/i.test(value)) note = value.slice(0, 300);
    break;
  }

  return { items, skipped, note };
};

// דף הזמנה של Zester. הטבלה שלו נקראת ב-parseStackedTable; קריאה שורה-שורה
// מכניסה כל מוצר בכמות 1, ולכן דף שהטבלה בו לא זוהתה נעצר לאדם.
const ZESTER_PAGE_RE = /המסמך הופק במערכת Zester/i;

// ── סכום כסף בלי שם: "254.88 ₪ ()", "₪ 216.00" ──
//
// השם שנשאר ("₪ ()") מתנרמל לטקסט ריק, ולכן גם "זו לא שורת מוצר" לא נשמר לו
// והשורה חזרה בכל הזמנה. נפסלת רק שורה שאין בה שום מילה: שורת טבלה שיש בה
// מילים אבל השם שלה אבד ממשיכה לעצור לאדם.
const isBareMoneyLine = (line) => {
  const text = String(line || "");
  return /[₪$€]/.test(text) && /\d/.test(text) && !/[A-Za-z\u0590-\u05FF]/.test(text);
};

const parseOrderText = ({ text, channel, sender = {}, subject, attachments, segments } = {}) => {
  const rows = splitRows(text);

  if (!rows.length) {
    return {
      isOrder: false,
      notAnOrderReason: "ההודעה ריקה",
      certainNotOrder: true,
      customer: emptyCustomer(sender),
      delivery: emptyDelivery(),
      items: [],
      note: null,
      confidence: 0,
      parsedBy: "internal",
      method: "empty",
    };
  }

  // טבלה קודם — היא המבנה המדויק. רשימת שורות היא נפילה.
  // הטבלה המפורקת ראשונה: הכותרת שלה חתימה מובהקת, ו-parseTable/parseLines
  // קוראים אותה כעשרות פריטי זבל — ראה parseStackedTable.
  let stacked = parseStackedTable(rows);
  // ‏parseTable קודם לעצירה: PDF של Zester שצורף למייל הוא טבלה רגילה ונקרא שם
  const plainTable = stacked ? null : parseTable(rows);
  if (!stacked && !plainTable && ZESTER_PAGE_RE.test(String(text || ""))) {
    stacked = { failed: "דף ההזמנה של Zester נקרא בלי טבלת מוצרים מזוהה. ההזמנה נעצרה לבדיקה ידנית." };
  }
  if (stacked?.failed) {
    return {
      isOrder: false,
      notAnOrderReason: stacked.failed,
      // ‏false: זו הזמנה אמיתית שלא נקראה, והיא חייבת לעלות לאדם
      certainNotOrder: false,
      customer: emptyCustomer(sender),
      delivery: emptyDelivery(),
      items: [],
      note: null,
      confidence: 0,
      parsedBy: "internal",
      method: "stacked/failed",
      subject: subject || null,
    };
  }
  const table = stacked || plainTable;
  // ‏channel מועבר לכאן כי כלל החתימה תלוי בו: במייל יש חתימה, בווצאפ אין
  // אלא שיחה שנצברה. ראה signatureStartIndex.
  const result = table || parseLines(rows, { channel });

  if (!result) {
    // ── הבחנה קריטית כשה-AI כבוי ──
    //
    // ל-LLM יש הבנה סמנטית, ולכן "זו לא הזמנה" ממנו הוא שיפוט אמין. לפרסר
    // דטרמיניסטי אין: "לא מצאתי שורות עם כמות" יכול להיות גם שיחה תמימה
    // וגם **הזמנה אמיתית בפורמט שאינו מוכר לי**.
    //
    // ההכרעה נעשית לפי ראיה חיובית להזמנה ולא לפי "האם זו שיחה" — ההסבר
    // המלא, ומה שלא עבד קודם, נמצא ליד looksLikeOrderAttempt.
    const orderAttempt = looksLikeOrderAttempt({ text, attachments, segments });

    return {
      isOrder: false,
      notAnOrderReason: orderAttempt
        ? "לא זוהו שורות פריט עם כמות — ייתכן שזה פורמט הזמנה שאינו מוכר למערכת"
        : "הודעת שיחה — אין בה פריטים, כמויות או קובץ הזמנה",
      // רק הודעה שיש בה ראיה להזמנה עולה לטיפול אנושי; השאר נסגרת בשקט
      certainNotOrder: !orderAttempt,
      customer: emptyCustomer(sender),
      delivery: emptyDelivery(),
      items: [],
      note: null,
      confidence: 0,
      parsedBy: "internal",
      method: "none",
    };
  }

  const method = table ? "table" : "lines";

  // ── טבלה שאינה טבלת הזמנה ──
  //
  // נבדק כאן, אחרי הפרסור ולא לפניו: ההכרעה היא על מה שיצא בפועל, ולכן היא
  // רואה את מה ששום בדיקה על הטקסט הגולמי לא יכולה לראות.
  const notOrderTable = notAnOrderTableReason(result.items);
  if (notOrderTable) {
    return {
      isOrder: false,
      notAnOrderReason: notOrderTable,
      // ‏false ולא true: ההודעה עולה למסך "הזמנות נכנסות" עם הסיבה, ואפשר
      // ללחוץ "הרץ שוב". סגירה שקטה כאן הייתה מסתירה הזמנה אמיתית שנתפסה
      // בטעות, וזה בדיוק הכיוון שאסור לטעות בו.
      certainNotOrder: false,
      customer: emptyCustomer(sender),
      delivery: emptyDelivery(),
      items: [],
      note: null,
      confidence: 0,
      parsedBy: "internal",
      method: `${method}/rejected`,
      subject: subject || null,
    };
  }

  // ביטחון: טבלה עם עמודת כמות עקבית היא קריאה ודאית כמעט. רשימת שורות
  // מסתמכת על דפוסים ולכן פחות.
  //
  // שורה שסומנה לבדיקה (reviewReason — ראה parseTable) מורידה את הביטחון אל מתחת
  // ל-MIN_ORDER_CONFIDENCE (0.7), וההזמנה נעצרת כ-low_confidence עם כל השורות.
  // זה נעשה כאן ולא בהתאמה, כי במצב "מאמץ מירבי" שורה שלא הותאמה יורדת להערה
  // ואינה עוצרת דבר.
  const needsReview = result.items.filter((item) => item.reviewReason);
  const confidence = needsReview.length
    ? REVIEW_CONFIDENCE
    : method === "table" ? 0.95 : 0.8;

  return {
    isOrder: true,
    notAnOrderReason: null,
    certainNotOrder: false,
    customer: emptyCustomer(sender),
    delivery: emptyDelivery(),
    items: result.items,
    note: stacked ? stacked.note : extractOrderNote(rows, result.items, { channel }),
    confidence,
    parsedBy: "internal",
    method,
    // לתחקור בדשבורד: מה דולג ולמה
    skippedRows: result.skipped,
    subject: subject || null,
  };
};

// פרטי הלקוח מגיעים מהערוץ (מספר השולח / תיבת השולח) ונפתרים ב-resolveCustomer.
// הפרסר לא מנחש אותם מהטקסט — זה היה מסוכן בדיוק כמו ב-LLM.
const emptyCustomer = (sender) => ({
  name: sender.name || null,
  lastName: null,
  phone: sender.phone || null,
  email: sender.email || null,
  businessName: null,
});

// כתובת: ללקוח עסקי קבוע היא הכתובת השמורה בכרטיס, ו-resolveDelivery נופל אליה.
const emptyDelivery = () => ({
  type: null,
  city: null,
  street: null,
  houseNumber: null,
  apartmentNumber: null,
  floor: null,
  entryCode: null,
  requestedDate: null,
  callOnArrival: null,
});

module.exports = {
  parseOrderText,
  detectQuantityColumn,
  parseTable,
  parseLines,
  splitRows,
  parseCleanNumber,
  extractOrderNote,
  looksLikeOrderAttempt,
  findSkuColumn,
  parseSkuCell,
  // מיוצא לבדיקות: זו ההחלטה שמפרידה בין הזמנה לקובץ נתונים
  notAnOrderTableReason,
};
