const { onRequest } = require("firebase-functions/v2/https");
const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const crypto = require("crypto");
const cors = require("cors")({ origin: true });

// الأسرار تُخزَّن في Firebase Secret Manager فقط (ولا تُكتب في الواجهة الأمامية أبداً)
const WEBHOOK_SECRET = defineSecret("ASHOUR_WEBHOOK_SECRET");
const POS_SERVICE_ACCOUNT_JSON = defineSecret("POS_SERVICE_ACCOUNT_JSON");
const ONESIGNAL_REST_KEY = defineSecret("ONESIGNAL_REST_KEY");

const TARGET_POS_UID = process.env.POS_TARGET_UID || "";
const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID || "";
const REGION = "europe-west1";

if (!admin.apps.length) admin.initializeApp();
let posDbInstance = null;

function getPosFirestore() {
  if (posDbInstance) return posDbInstance;
  const raw = POS_SERVICE_ACCOUNT_JSON.value();
  if (!raw) throw new Error("POS_SERVICE_ACCOUNT_JSON secret is empty");
  const serviceAccount = JSON.parse(raw);
  const posApp =
    admin.apps.find((a) => a && a.name === "posApp") ||
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) }, "posApp");
  posDbInstance = posApp.firestore();
  return posDbInstance;
}

function sanitizeString(v, maxLen = 300) {
  if (v === null || v === undefined) return "";
  return String(v).trim().slice(0, maxLen);
}

/**
 * تنظيف معرّف المستند ومنع الشرطة المائلة (/) أو المحارف غير الآمنة في مسار Firestore
 */
function sanitizeDocId(v, fallbackPrefix = "cat") {
  const cleaned = sanitizeString(v, 80)
    .replace(/[/\\#?%\[\]\s]+/g, "_")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 80);
  if (cleaned) return cleaned;
  return `${fallbackPrefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
}

/**
 * توليد رمز طلب فريد ومقاوم للتصادم
 */
function generateOrderCode() {
  const now = new Date();
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const rand = crypto.randomInt(10000, 99999);
  return `AS${dd}-${rand}`;
}

/**
 * تحليل آمن للسعر: يفصل بين السعر الرقمي والنصي (مثل "التواصل مع المبيعات")
 */
function parseSafePrice(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0
      ? { price: value, priceLabel: String(value), isNumeric: true }
      : { price: 0, priceLabel: "التواصل مع المبيعات", isNumeric: false };
  }
  const str = sanitizeString(value, 100);
  if (!str) return { price: 0, priceLabel: "التواصل مع المبيعات", isNumeric: false };
  const arabicDigits = "٠١٢٣٤٥٦٧٨٩";
  const normalized = str
    .replace(/[٠-٩]/g, (d) => String(arabicDigits.indexOf(d)))
    .replace(/,/g, "")
    .trim();
  const numericOnly = /^\d+(\.\d+)?$/.test(normalized);
  if (numericOnly) {
    const num = Number(normalized);
    return Number.isFinite(num) && num >= 0
      ? { price: num, priceLabel: str, isNumeric: true }
      : { price: 0, priceLabel: str, isNumeric: false };
  }
  return { price: 0, priceLabel: str, isNumeric: false };
}

/**
 * تطبيع حقل items سواء وصل كمصفوفة قياسية (النظام الجديد/تطبيق Android)
 * أو ككائن متداخل قديم بصيغة: { [productName]: { [flavor]: qty } }
 */
function normalizeItems(items) {
  const out = [];

  if (Array.isArray(items)) {
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const name = sanitizeString(item.name || item.title, 200);
      if (!name) continue;
      const rawQty = Number(item.qty ?? item.quantity ?? 1);
      const safeQty = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(rawQty, 10000) : 1;
      const { price, priceLabel, isNumeric } = parseSafePrice(item.price ?? item.priceLabel);
      const rawBoxes = Number(item.boxesPerCarton ?? 1);
      const boxesPerCarton = Number.isFinite(rawBoxes) && rawBoxes > 0 ? rawBoxes : 1;
      out.push({
        id: sanitizeString(item.id || "", 80),
        name,
        category: sanitizeString(item.category || "", 100),
        company: sanitizeString(item.company || "", 120),
        flavor: sanitizeString(item.flavor || "", 120),
        qty: safeQty,
        price,
        priceLabel,
        hasNumericPrice: isNumeric,
        boxesPerCarton,
        subtotal: isNumeric ? Number((safeQty * price).toFixed(2)) : 0,
        note: sanitizeString(item.note || "", 200),
        image: sanitizeString(item.image || "", 500),
      });
    }
    return out;
  }

  // توافق كامل مع صيغة الكائن المتداخل القديمة من المتجر
  if (items && typeof items === "object") {
    for (const [productName, flavorMap] of Object.entries(items)) {
      const safeName = sanitizeString(productName, 200);
      if (!safeName) continue;
      if (typeof flavorMap === "number") {
        if (flavorMap > 0) {
          out.push({
            id: "",
            name: safeName,
            category: "",
            company: "",
            flavor: "",
            qty: Math.min(flavorMap, 10000),
            price: 0,
            priceLabel: "التواصل مع المبيعات",
            hasNumericPrice: false,
            boxesPerCarton: 1,
            subtotal: 0,
            note: "",
            image: "",
          });
        }
        continue;
      }
      if (flavorMap && typeof flavorMap === "object") {
        for (const [flavorName, qtyVal] of Object.entries(flavorMap)) {
          const qty = Number(qtyVal);
          if (!Number.isFinite(qty) || qty <= 0) continue;
          const safeFlavor = flavorName === "default" || flavorName === "قياسي" ? "" : sanitizeString(flavorName, 120);
          out.push({
            id: "",
            name: safeName,
            category: "",
            company: "",
            flavor: safeFlavor,
            qty: Math.min(qty, 10000),
            price: 0,
            priceLabel: "التواصل مع المبيعات",
            hasNumericPrice: false,
            boxesPerCarton: 1,
            subtotal: 0,
            note: "",
            image: "",
          });
        }
      }
    }
  }

  return out;
}

/**
 * بناء حمولة الطلب القياسية الموحّدة لنظام ashour-pos
 */
function buildPosOrderPayload(rawOrder, fallbackDocId) {
  const now = Date.now();
  const orderCode = sanitizeString(rawOrder.orderCode, 30) || generateOrderCode();
  const items = normalizeItems(rawOrder.items);
  // حساب الإجمالي على الخادم دائماً وعدم الوثوق بالإجمالي القادم من العميل
  const computedTotal = Number(
    items.reduce((acc, i) => acc + (Number.isFinite(i.subtotal) ? i.subtotal : 0), 0).toFixed(2)
  );
  const c = rawOrder.customer && typeof rawOrder.customer === "object" ? rawOrder.customer : {};
  const customerName =
    sanitizeString(c.name || rawOrder.customerName || rawOrder.userName || "", 120) || "زبون المتجر";
  const docId = sanitizeDocId(rawOrder.id || fallbackDocId, `cat_${orderCode}`);

  const hasUnpricedItems = items.some((i) => !i.hasNumericPrice);

  return {
    id: docId,
    orderCode,
    source: sanitizeString(rawOrder.source || "catalog_app", 40),
    status: "pending",
    storeStatus: sanitizeString(rawOrder.storeStatus || "new", 40),
    fulfillmentType: rawOrder.fulfillmentType === "pickup" ? "pickup" : "delivery",
    customerName,
    shopName: sanitizeString(c.shop || c.shopName || rawOrder.shopName || "", 120),
    phone: sanitizeString(c.phone || rawOrder.phone || rawOrder.userPhone || "", 40),
    address: sanitizeString(c.address || rawOrder.address || rawOrder.userAddress || "", 250),
    notes: sanitizeString(c.notes || rawOrder.notes || "", 500),
    items,
    total: computedTotal,
    hasUnpricedItems,
    itemCount: items.reduce((acc, i) => acc + i.qty, 0),
    dueTs: now,
    createdAt: typeof rawOrder.createdAt === "number" ? rawOrder.createdAt : now,
    updatedAt: now,
    deleted: false,
  };
}

/**
 * كتابة ذرّية (Atomic) تمنع تكرار الطلبات باستخدام ref.create()
 */
async function writeOrderToPos(orderPayload) {
  if (!TARGET_POS_UID || TARGET_POS_UID === "REPLACE_WITH_POS_OWNER_UID") {
    throw new Error("POS_TARGET_UID environment variable is not configured");
  }
  const ref = getPosFirestore()
    .collection("users")
    .doc(TARGET_POS_UID)
    .collection("orders")
    .doc(orderPayload.id);

  try {
    await ref.create(orderPayload);
    logger.info("Order synced to ashour-pos", {
      id: orderPayload.id,
      orderCode: orderPayload.orderCode,
      itemCount: orderPayload.itemCount,
      customerName: orderPayload.customerName,
    });
    return { alreadyExists: false, id: orderPayload.id };
  } catch (err) {
    // gRPC code 6 = ALREADY_EXISTS
    if (err && (err.code === 6 || String(err.message || "").includes("ALREADY_EXISTS"))) {
      logger.info("Duplicate order skipped", { id: orderPayload.id });
      return { alreadyExists: true, id: orderPayload.id };
    }
    throw err;
  }
}

/**
 * 1) نقطة HTTP لاستقبال الطلبات من المتجر أو تطبيق Android/Flutter
 */
exports.receiveCatalogOrder = onRequest(
  {
    region: REGION,
    secrets: [WEBHOOK_SECRET, POS_SERVICE_ACCOUNT_JSON],
    maxInstances: 10,
  },
  (req, res) => {
    cors(req, res, async () => {
      if (req.method !== "POST") {
        return res.status(405).json({ ok: false, error: "Method Not Allowed" });
      }
      const providedSecret = req.get("x-ashour-webhook-secret") || "";
      const expectedSecret = WEBHOOK_SECRET.value() || "";
      if (!expectedSecret || providedSecret !== expectedSecret) {
        return res.status(401).json({ ok: false, error: "Unauthorized" });
      }

      try {
        const body = req.body || {};
        const items = normalizeItems(body.items);
        if (items.length === 0) {
          return res.status(400).json({ ok: false, error: "Order items are required" });
        }
        const orderPayload = buildPosOrderPayload({ ...body, items });
        const result = await writeOrderToPos(orderPayload);
        return res.status(200).json({
          ok: true,
          orderId: result.id,
          orderCode: orderPayload.orderCode,
          total: orderPayload.total,
          itemCount: orderPayload.itemCount,
          duplicate: result.alreadyExists,
        });
      } catch (err) {
        logger.error("Failed to sync HTTP order", err);
        return res.status(500).json({ ok: false, error: "Internal Error" });
      }
    });
  }
);

/**
 * 2) مزامنة تلقائية عند إنشاء أي طلب جديد داخل مجموعة orders في Firestore
 */
exports.onCatalogOrderCreated = onDocumentCreated(
  {
    document: "orders/{orderId}",
    region: REGION,
    secrets: [POS_SERVICE_ACCOUNT_JSON],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const rawOrder = snap.data() || {};
    const orderPayload = buildPosOrderPayload(rawOrder, event.params.orderId);
    if (orderPayload.items.length === 0) {
      logger.warn("Order skipped because normalized items array is empty", {
        orderId: event.params.orderId,
      });
      return;
    }
    await writeOrderToPos(orderPayload);
  }
);

/**
 * 3) إرسال إشعار OneSignal من الخادم (آمن — بدلاً من تخزين المفتاح في متصفح المدير)
 *    يعمل عند تغير حالة الطلب داخل لوحة التحكم
 */
exports.onOrderStatusUpdated = onDocumentUpdated(
  {
    document: "orders/{orderId}",
    region: REGION,
    secrets: [ONESIGNAL_REST_KEY],
  },
  async (event) => {
    const before = event.data.before.data() || {};
    const after = event.data.after.data() || {};
    const prevStatus = before.storeStatus || before.status;
    const nextStatus = after.storeStatus || after.status;
    if (!nextStatus || prevStatus === nextStatus) return;

    const statusLabels = {
      new: "تم استلام طلبك",
      preparing: "طلبك قيد التجهيز الآن",
      ready: "طلبك جاهز للشحن أو الاستلام",
      delivered: "تم تسليم طلبك بنجاح",
      cancelled: "تم إلغاء الطلب",
    };

    const restKey = ONESIGNAL_REST_KEY.value();
    if (!ONESIGNAL_APP_ID || !restKey) {
      logger.info("OneSignal not configured; skipping push", { orderId: event.params.orderId, nextStatus });
      return;
    }

    const msg = statusLabels[nextStatus] || `تحديث حالة الطلب: ${nextStatus}`;
    const orderCode = sanitizeString(after.orderCode || event.params.orderId, 30);

    try {
      await fetch("https://api.onesignal.com/notifications", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Key ${restKey}`,
        },
        body: JSON.stringify({
          app_id: ONESIGNAL_APP_ID,
          included_segments: ["All"],
          headings: { ar: `مركز عاشور — طلب ${orderCode}`, en: `Ashour Order ${orderCode}` },
          contents: { ar: msg, en: msg },
        }),
      });
    } catch (err) {
      logger.error("Failed to send OneSignal status push", err);
    }
  }
);
