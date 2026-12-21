/* =========================================================
   Service Worker — مركز عاشور للتجارة (PWA Auto-Update)
   الإصدار: v2.0.0 (غيّر الرقم عند كل تحديث كبير لإجبار التحديث الفوري)
   ========================================================= */

const CACHE_VERSION = "ashour-v2.0.0";
const STATIC_ASSETS = [
  "./",
  "./index.html",
  "./offline.html",
  "./manifest.json",
  "./logo.png",
  "./logo-full.svg",
  "./logo-icon.svg"
];

// 1) التثبيت: تخزين الملفات الأساسية وتفعيل النسخة الجديدة فوراً
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(STATIC_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

// 2) التفعيل: حذف جميع الكاش القديم والسيطرة على التبويبات المفتوحة فوراً
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_VERSION)
            .map((oldKey) => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

// 3) استقبال أمر التفعيل الفوري من الصفحة
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// 4) استراتيجية الجلب الذكية
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // تجاهل طلبات Firebase وGoogle APIs وأي روابط خارجية ديناميكية
  if (
    url.origin !== self.location.origin ||
    url.hostname.includes("firestore.googleapis.com") ||
    url.hostname.includes("firebase") ||
    url.hostname.includes("gstatic.com")
  ) {
    return;
  }

  // الملفات المتغيرة (HTML + بيانات الكتالوج): الشبكة أولاً مع رجوع للكاش عند انقطاع الإنترنت
  const isFreshFirst =
    req.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("catalog-data.js") ||
    url.pathname.endsWith("catalog-data.json");

  if (isFreshFirst) {
    event.respondWith(
      fetch(req, { cache: "no-store" })
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(async () => {
          const cached = await caches.match(req);
          if (cached) return cached;
          if (req.mode === "navigate") {
            return (await caches.match("./index.html")) || (await caches.match("./offline.html"));
          }
          return new Response("", { status: 503, statusText: "Offline" });
        })
    );
    return;
  }

  // الملفات الثابتة (الشعار، الأيقونات، المانيفست): عرض فوري من الكاش وتحديث بالخلفية
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
