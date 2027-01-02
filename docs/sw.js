// オフライン用キャッシュ。画面 (プログラム) とデータを別々にキャッシュする。
// - プログラムを変えたら VERSION を上げる (app.js の APP_VERSION と同じ番号)。データは取り直さない
// - データ (docs/data) の DATA_VERSION は、中身のハッシュを tools/stamp_data.py が書き込む
//   (build_data.py・build_cities.py・build_routes.py の最後に自動で呼ばれる)。変わったときだけデータを取り直す
const VERSION = 'train-meter-v48';
const DATA_VERSION = 'bf165b88bd';
const APP_CACHE = VERSION;
const DATA_CACHE = 'train-meter-data-' + DATA_VERSION;
const APP_FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icon.svg',
  'apple-touch-icon.png', 'icon-192.png', 'icon-512.png'];
const DATA_FILES = ['data/rail.json', 'data/types.json', 'data/routes.json', 'data/cities.json'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    await (await caches.open(APP_CACHE)).addAll(APP_FILES);
    // データは、同じ DATA_VERSION のキャッシュが全部そろっていれば取り直さない
    const dc = await caches.open(DATA_CACHE);
    const have = await Promise.all(DATA_FILES.map((f) => dc.match(f)));
    const need = DATA_FILES.filter((f, i) => !have[i]);
    if (need.length) await dc.addAll(need);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== APP_CACHE && k !== DATA_CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request)));
});
