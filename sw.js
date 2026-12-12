// オフラインでもアプリ本体が開けるようにキャッシュする（地図タイルは通信時のみ）
const CACHE = 'genba-v4';
const ASSETS = [
  './', './index.html', './style.css', './app.js', './manifest.webmanifest', './icon.svg',
  './vendor/leaflet/leaflet.css',
  './vendor/leaflet/leaflet.js', './vendor/leaflet/images/marker-icon.png', './vendor/leaflet/images/marker-icon-2x.png', './vendor/leaflet/images/marker-shadow.png',
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.hostname.includes('tile.openstreetmap.org') || url.hostname.includes('nominatim') || url.hostname.endsWith('gsi.go.jp') || url.hostname.endsWith('google.com') || url.hostname.endsWith('googleusercontent.com')) return;
  // ネット優先、失敗したらキャッシュ
  e.respondWith(
    fetch(e.request).then((r) => {
      const copy = r.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
      return r;
    }).catch(() => caches.match(e.request))
  );
});
