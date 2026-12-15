/* 离线壳：缓存页面与静态资源；天气和地图瓦片仍走网络 */
'use strict';

const CACHE = 'odor-mvp-v30';
const ASSETS = [
  './',
  'index.html',
  'css/app.css?v=30',
  'js/geo.js?v=30',
  'js/coords.js?v=30',
  'js/fusion.js?v=30',
  'js/recommend.js?v=30',
  'js/crosswind.js?v=30',
  'js/geofix.js?v=30',
  'js/nativegeo.js?v=30',
  'js/survey.js?v=30',
  'js/exporters.js?v=30',
  'js/app.js?v=30',
  'vendor/cap/capacitor.js?v=30',
  'vendor/cap/synapse.js?v=30',
  'vendor/cap/synapse-global.js?v=30',
  'vendor/cap/geolocation.js?v=30',
  'vendor/leaflet/leaflet.js?v=30',
  'vendor/leaflet/leaflet.css?v=30',
  'vendor/leaflet/images/marker-icon.png',
  'vendor/leaflet/images/marker-icon-2x.png',
  'vendor/leaflet/images/marker-shadow.png',
  'vendor/leaflet/images/layers.png',
  'vendor/leaflet/images/layers-2x.png',
  'manifest.json',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 只处理本站静态资源；Open-Meteo、高德瓦片等跨域请求直接放行
  if (url.origin !== self.location.origin) return;

  // 安卓安装包（约 5 MB）不经过 SW，避免塞进离线缓存
  if (url.pathname.endsWith('.apk')) return;

  if (req.mode === 'navigate') {
    // 页面：网络优先，断网回退缓存
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('index.html')))
    );
    return;
  }

  // 静态资源：缓存优先，未命中再联网并写入缓存
  e.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
        return res;
      });
    })
  );
});
