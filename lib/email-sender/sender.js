// lib/email-sender/sender.js
const nodemailer = require("nodemailer");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const { newOrderNotificationBody } = require("./templates/new-order-notification");

// ── סימון מייל שהמערכת עצמה שולחת ──
//
// התיבה ששולחת היא גם התיבה שנסרקת להזמנות. סורק ה-IMAP צריך להבדיל בין
// התראה שהמערכת שלחה וחזרה לתיבה (לדלג) לבין הזמנה שהלקוחה שלחה מהפלאפון
// מאותה תיבה לעצמה (לקלוט). ה-Message-ID נמצא במעטפה, ולכן הסימון בו מאפשר
// הבחנה בלי להוריד את גוף ההודעה. ראה isSystemMessageId ב-lib/imap-reader.
const SYSTEM_MESSAGE_ID_PREFIX = "sweet-system.";
const withSystemMessageId = (body) => {
  if (body.messageId) return body;
  const domain = String(process.env.EMAIL_USER || "localhost").split("@").pop();
  return { ...body, messageId: `<${SYSTEM_MESSAGE_ID_PREFIX}${crypto.randomUUID()}@${domain}>` };
};

// שליחת אימייל עם תגובה לקליינט
const sendEmail = (body, res, message) => {
  const transporter = nodemailer.createTransport({
    host: process.env.HOST,
    port: process.env.EMAIL_PORT,
    secure: process.env.EMAIL_SECURE === "true", // true for 465, false for other ports
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
    tls: {
      rejectUnauthorized: false,
    },
  });

  transporter.verify((err, success) => {
    if (err) {
      console.log(`Error when verifying: ${err.message}`);
      if (!res.headersSent) {
        return res.status(403).send({
          message: {
            he: `שגיאה באימות השרת: ${err.message}`,
            en: `Error happen when verify ${err.message}`
          }
        });
      }
    } else {
      console.log("Server is ready to take our messages");

      transporter.sendMail(withSystemMessageId(body), (err, data) => {
        if (err) {
          console.log(`Error when sending email: ${err.message}`);
          if (!res.headersSent) {
            return res.status(403).send({
              message: {
                he: `שגיאה בשליחת האימייל: ${err.message}`,
                en: `Error happen when sending email ${err.message}`
              }
            });
          }
        } else {
          if (!res.headersSent) {
            return res.send({
              message: message,
              waitingForVerification: body.to,
            });
          }
        }
      });
    }
  });
};

const createTransport = (extra = {}) =>
  nodemailer.createTransport({
    host: process.env.HOST,
    port: process.env.EMAIL_PORT,
    secure: process.env.EMAIL_SECURE === "true",
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
    tls: {
      rejectUnauthorized: false,
    },
    ...extra,
  });

// חיבור אחד לרצף מיילים. חובה לסגור (close) בסוף הרצף.
// maxRequeues: 0 — ברירת המחדל שולחת שוב מייל שהחיבור נסגר באמצעו, גם אם
// השרת כבר קיבל אותו, והלקוח היה מקבל פעמיים.
const createBulkTransport = () =>
  createTransport({ pool: true, maxConnections: 1, maxMessages: Infinity, maxRequeues: 0 });

// פונקציה חדשה לשליחת אימיילים ללא תגובה
//
// בלי verify לפני השליחה: הוא פתח התחברות נוספת לכל מייל, ובסגירת נובמבר
// 2026 Gmail חסם את התיבה (454 Too many login attempts). שגיאת התחברות
// חוזרת גם מ-sendMail עצמו.
const sendEmailSilent = async (body, transporter = createTransport()) => {
  try {
    const data = await transporter.sendMail(withSystemMessageId(body));
    console.log(`Email sent successfully to: ${body.to}`);
    return data;
  } catch (err) {
    console.log(`Error when sending email: ${err.message}`);
    throw err;
  }
};

// פונקציה לשליחת הודעות על הזמנות חדשות
const sendOrderNotificationEmail = async (order, customer) => {
  try {
    // הכנת נתוני האימייל
    const orderEmailData = {
      // פרטי ההזמנה
      invoice: order.invoice,
      orderDate: order.createdAt,
      total: order.total,
      discount: order.discount || 0,
      shippingCost: order.shippingCost || 0,
      paymentMethod: order.paymentMethod || 'card',
      shippingOption: order.shippingOption,

      // פרטי הלקוח
      customerName: customer.name + (customer.lastName ? ' ' + customer.lastName : ''),
      customerEmail: customer.email,
      customerPhone: customer.phone,
      customerAddress: customer.address ?
        `${customer.address.street || ''} ${customer.address.houseNumber || ''}${customer.address.apartmentNumber ? '/' + customer.address.apartmentNumber : ''}, ${customer.address.city?.city_name_he || ''}`.trim() : '',

      // פרטים נוספים
      orderItems: order.cart || [],
      totalItems: (order.cart || []).reduce((sum, item) => sum + (item.quantity || 1), 0),
      // רק הערת הלקוח. `order.systemNote` בכוונה *אינו* נשלח: המייל הזה יכול
      // לצאת גם ללקוח (ראה "שני מיילים" למטה), והתבנית מציגה
      // את השדה הזה במרכאות תחת "הערות הלקוח" — כלומר כל מה שייכנס לכאן
      // ייקרא ללקוח כאילו הוא כתב אותו. הצוות רואה את הערת המערכת במסך
      // ההזמנה בדשבורד ועל תעודת הליקוט.
      customerNote: order.customer_note,
      isBusinessCustomer: customer.isBusiness || false,

      // קופון "לקנייה הבאה" (אם הונפק ללקוח)
      rewardCouponCode: order.rewardCouponCode || null,
    };

    // הכנת רשימת נמענים מנהלים
    const adminEmails = process.env.ADMINS_EMAILS ?
      process.env.ADMINS_EMAILS.split(',').map(email => email.trim()).filter(email => email) :
      [process.env.EMAIL_USER];

    // ── שני מיילים: לצוות ולקוח בנפרד ──
    //
    // עד 28/10/26 יצא מייל אחד עם כל הנמענים בשורת "אל", כולל מחירים. הלקוח
    // ראה כך את כתובות הצוות, ואת מחירי הקטלוג — שאינם המחירים שלו (מחירון
    // חריגים בלבד) ושהחנות מסתירה בכל מקום אחר. לקוחה מנובולוג קיבלה כך
    // "אישור" על 4,410.95 ₪ להזמנה שבקובץ שלה הייתה 3,253.10 ₪ (202420).
    // הצוות ממשיך לקבל את המחירים; הלקוח מקבל את המוצרים והכמויות בלבד.
    //
    // ומאותו יום העותק ללקוח כבוי כברירת מחדל: המנהלת ביקשה שלא יישלחו
    // ללקוחות "תעודות משלוח" במייל (28/10/26), וזה המייל היחיד עם רשימת
    // מוצרים שהמערכת שולחת ללקוח. ORDER_EMAIL_TO_CUSTOMER=true מחזיר אותו.
    const from = `"${process.env.COMPANY_NAME}" <${process.env.EMAIL_USER}>`;
    const subject = `🛒 התקבלה הזמנה חדשה - מספר ${order.invoice}`;
    const emails = [
      { from, to: adminEmails.join(','), subject, html: newOrderNotificationBody(orderEmailData) },
    ];
    const customerEmail = customer.email && customer.email.trim();
    const sendToCustomer = process.env.ORDER_EMAIL_TO_CUSTOMER === "true";
    if (sendToCustomer && customerEmail && !adminEmails.includes(customerEmail)) {
      emails.push({
        from,
        to: customerEmail,
        subject,
        html: newOrderNotificationBody({ ...orderEmailData, hidePrices: true }),
      });
    }

    // שליחה אסינכרונית ללא חסימת התגובה
    emails.forEach((emailBody) =>
      sendEmailSilent(emailBody).catch(emailError => {
        console.error("Failed to send order notification email:", emailError);
      })
    );

    console.log(`Order notification email sent successfully for order ${order.invoice}`);

  } catch (emailError) {
    // לא נכשיל את ההזמנה אם שליחת המייל נכשלת
    console.error("Error preparing order notification email:", emailError);
  }
};

//limit email verification and forget password
const minutes = 30;

// מאחורי Cloudflare, req.ip עלול להיות ה-IP של Cloudflare (hop proxy נוסף), וכך כל
// המשתמשים היו חולקים מונה אחד. הכותרת CF-Connecting-IP מכילה תמיד את ה-IP האמיתי
// של הלקוח; ללא Cloudflare (מקומי) נופלים חזרה ל-req.ip — התנהגות זהה לקודם.
// חשוב: לצד זה יש לנעול את ה-origin לטווחי ה-IP של Cloudflare (firewall / mod_remoteip
// ב-Apache), אחרת ניתן לזייף את הכותרת ולעקוף את ה-rate-limit.
const clientIpKeyGenerator = (req) =>
  req.headers["cf-connecting-ip"] || req.ip;

const emailVerificationLimit = rateLimit({
  keyGenerator: clientIpKeyGenerator,
  windowMs: minutes * 60 * 1000,
  max: process.env.ENV === "dev" ? 100 : 3,
  handler: (req, res) => {
    res.status(429).send({
      success: false,
      message: {
        he: `ביצעת יותר מדי בקשות. אנא נסה שוב בעוד ${minutes} דקות.`,
        en: `You made too many requests. Please try again after ${minutes} minutes.`
      }
    });
  },
});

const passwordVerificationLimit = rateLimit({
  keyGenerator: clientIpKeyGenerator,
  windowMs: minutes * 60 * 1000,
  max: process.env.ENV === "dev" ? 100 : 3,
  handler: (req, res) => {
    res.status(429).send({
      success: false,
      message: {
        he: `ביצעת יותר מדי בקשות. אנא נסה שוב בעוד ${minutes} דקות.`,
        en: `You made too many requests. Please try again after ${minutes} minutes.`
      }
    });
  },
});

const supportMessageLimit = rateLimit({
  keyGenerator: clientIpKeyGenerator,
  windowMs: minutes * 60 * 1000,
  max: process.env.ENV === "dev" ? 100 : 5,
  handler: (req, res) => {
    res.status(429).send({
      success: false,
      message: {
        he: `ביצעת יותר מדי בקשות. אנא נסה שוב בעוד ${minutes} דקות.`,
        en: `You made too many requests. Please try again after ${minutes} minutes.`
      }
    });
  },
});

module.exports = {
  SYSTEM_MESSAGE_ID_PREFIX,
  sendEmail,
  sendEmailSilent,
  createBulkTransport,
  clientIpKeyGenerator,
  emailVerificationLimit,
  passwordVerificationLimit,
  supportMessageLimit,
  sendOrderNotificationEmail
};