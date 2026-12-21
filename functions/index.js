const { onRequest } = require("firebase-functions/v2/https");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const cors = require("cors")({ origin: true });

const WEBHOOK_SECRET = defineSecret("ASHOUR_WEBHOOK_SECRET");
const POS_SERVICE_ACCOUNT_JSON = defineSecret("POS_SERVICE_ACCOUNT_JSON");
const TARGET_POS_UID = process.env.POS_TARGET_UID || "REPLACE_WITH_POS_OWNER_UID";

if (!admin.apps.length) admin.initializeApp();
let posDbInstance = null;

function getPosFirestore() {
  if (posDbInstance) return posDbInstance;
  const serviceAccount = JSON.parse(POS_SERVICE_ACCOUNT_JSON.value());
  const posApp = admin.apps.find((a) => a && a.name === "posApp") ||
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) }, "posApp");
  posDbInstance = posApp.firestore();
  return posDbInstance;
}

function sanitizeString(v, maxLen = 300) {
  return typeof v === "string" ? v.trim().slice(0, maxLen) : "";
}

function normalizeItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const qty = Number(item.qty ?? item.quantity ?? 1);
    const price = Number(item.price ?? 0);
    const boxesPerCarton = Number(item.boxesPerCarton ?? 1);
    const safeQty = Number.isFinite(qty) && qty > 0 ? qty : 1;
    const safePrice = Number.isFinite(price) && price >= 0 ? price : 0;
    return {
      name: sanitizeString(item.name, 200),
      category: sanitizeString(item.category, 100),
      flavor: sanitizeString(item.flavor || "", 100),
      qty: safeQty,
      price: safePrice,
      boxesPerCarton: Number.isFinite(boxesPerCarton) && boxesPerCarton > 0 ? boxesPerCarton : 1,
      subtotal: safeQty * safePrice,
      image: sanitizeString(item.image || "", 500),
    };
  }).filter((i) => i.name.length > 0);
}

function buildPosOrderPayload(rawOrder, fallbackDocId) {
  const now = Date.now();
  const orderCode = sanitizeString(String(rawOrder.orderCode || ""), 20) || String(Math.floor(1000 + Math.random() * 9000));
  const items = normalizeItems(rawOrder.items);
  const computedTotal = items.reduce((acc, i) => acc + i.subtotal, 0);
  const total = Number.isFinite(Number(rawOrder.total)) && Number(rawOrder.total) > 0 ? Number(rawOrder.total) : computedTotal;
  const c = rawOrder.customer || {};
  const docId = sanitizeString(String(rawOrder.id || fallbackDocId || ""), 80) || `cat_${orderCode}_${now}`;
  return {
    id: docId,
    orderCode,
    source: "catalog_app",
    status: "pending",
    storeStatus: "new",
    customerName: sanitizeString(c.name || rawOrder.customerName || "زبون المتجر", 120),
    shopName: sanitizeString(c.shop || rawOrder.shopName || "", 120),
    phone: sanitizeString(c.phone || rawOrder.phone || "", 40),
    address: sanitizeString(c.address || rawOrder.address || "", 250),
    notes: sanitizeString(c.notes || rawOrder.notes || "", 500),
    items,
    total,
    itemCount: items.reduce((acc, i) => acc + i.qty, 0),
    dueTs: now,
    createdAt: now,
    updatedAt: now,
    deleted: false,
  };
}

async function writeOrderToPos(orderPayload) {
  if (!TARGET_POS_UID || TARGET_POS_UID === "REPLACE_WITH_POS_OWNER_UID") {
    throw new Error("POS_TARGET_UID is not configured");
  }
  const ref = getPosFirestore().collection("users").doc(TARGET_POS_UID).collection("orders").doc(orderPayload.id);
  const existing = await ref.get();
  if (existing.exists) return { alreadyExists: true, id: orderPayload.id };
  await ref.set(orderPayload, { merge: false });
  logger.info("Order synced to ashour-pos", { id: orderPayload.id, orderCode: orderPayload.orderCode });
  return { alreadyExists: false, id: orderPayload.id };
}

exports.receiveCatalogOrder = onRequest(
  { region: "europe-west1", secrets: [WEBHOOK_SECRET, POS_SERVICE_ACCOUNT_JSON], maxInstances: 10 },
  (req, res) => {
    cors(req, res, async () => {
      if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method Not Allowed" });
      if ((req.get("x-ashour-webhook-secret") || "") !== WEBHOOK_SECRET.value()) {
        return res.status(401).json({ ok: false, error: "Unauthorized" });
      }
      try {
        const body = req.body || {};
        if (!Array.isArray(body.items) || body.items.length === 0) {
          return res.status(400).json({ ok: false, error: "Order items are required" });
        }
        const orderPayload = buildPosOrderPayload(body);
        const result = await writeOrderToPos(orderPayload);
        return res.status(200).json({ ok: true, orderId: result.id, orderCode: orderPayload.orderCode, duplicate: result.alreadyExists });
      } catch (err) {
        logger.error("Failed to sync HTTP order", err);
        return res.status(500).json({ ok: false, error: "Internal Error" });
      }
    });
  }
);

exports.onCatalogOrderCreated = onDocumentCreated(
  { document: "orders/{orderId}", region: "europe-west1", secrets: [POS_SERVICE_ACCOUNT_JSON] },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    await writeOrderToPos(buildPosOrderPayload(snap.data() || {}, event.params.orderId));
  }
);
