const CACHE_NAME = 'kb-cache-v6';
const DYNAMIC_CACHE = 'kb-dynamic-v6';

const CORE_SHELL_URLS = [
  './',
  './index.html',
  './manifest.json',
  './manifest.json?v=3',
  './icons/icon-192.svg',
  './icons/icon-512.svg',
];

const CDN_PRECACHE_URLS = [
  'https://unpkg.com/react@18/umd/react.development.js',
  'https://unpkg.com/react-dom@18/umd/react-dom.development.js',
  'https://unpkg.com/@babel/standalone/babel.min.js',
  'https://cdn.tailwindcss.com?plugins=typography',
  'https://unpkg.com/lucide@latest',
  'https://cdn.jsdelivr.net/npm/marked/marked.min.js',
  'https://cdn.jsdelivr.net/npm/prismjs/themes/prism.min.css',
  'https://cdn.jsdelivr.net/npm/prismjs/themes/prism-tomorrow.min.css',
  'https://cdn.jsdelivr.net/npm/prismjs/themes/prism-solarizedlight.min.css',
  'https://cdn.jsdelivr.net/npm/prismjs/prism.min.js',
  'https://cdn.jsdelivr.net/npm/prismjs/components/prism-python.min.js',
  'https://cdn.jsdelivr.net/npm/mermaid/dist/mermaid.min.js',
  'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css',
  'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js',
  'https://cdn.jsdelivr.net/npm/marked-katex-extension/lib/index.umd.js',
];

const CDN_HOSTS = ['unpkg.com', 'cdn.tailwindcss.com', 'cdn.jsdelivr.net'];

async function stripRedirect(response) {
  if (!response.redirected) return response;
  const body = await response.clone().arrayBuffer();
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function fetchAndCache(cache, url, { allowOpaque = true, cleanRedirect = false } = {}) {
  try {
    const res = await fetch(new Request(url, { cache: 'reload', mode: 'cors' }));
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    const toStore = cleanRedirect ? await stripRedirect(res) : res.clone();
    await cache.put(url, toStore);
    return res;
  } catch (corsErr) {
    if (!allowOpaque) throw corsErr;
    const opaqueRes = await fetch(new Request(url, { cache: 'reload', mode: 'no-cors' }));
    if (opaqueRes && (opaqueRes.ok || opaqueRes.type === 'opaque')) {
      await cache.put(url, opaqueRes.clone());
      return opaqueRes;
    }
    throw corsErr;
  }
}

async function precacheKatexFonts(cache, katexCssResponse) {
  try {
    if (!katexCssResponse || katexCssResponse.type === 'opaque') return;
    const cssText = await katexCssResponse.clone().text();
    const baseUrl = 'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/';
    const matches = [...cssText.matchAll(/url\((['"]?)(fonts\/[^)'"]+\.woff2)\1\)/g)];
    const fontUrls = [...new Set(matches.map((m) => new URL(m[2], baseUrl).href))];
    await Promise.allSettled(
      fontUrls.map((fontUrl) => fetchAndCache(cache, fontUrl, { allowOpaque: true }))
    );
  } catch (err) {
    console.warn('[SW] Failed to precache KaTeX fonts:', err);
  }
}

async function precacheAll() {
  const cache = await caches.open(CACHE_NAME);

  // Core app shell must succeed so offline navigation always works
  await Promise.all(
    CORE_SHELL_URLS.map((url) =>
      fetchAndCache(cache, url, { allowOpaque: false, cleanRedirect: true })
    )
  );

  // CDN assets: cache in parallel, log any failures without blocking install
  const cdnResults = await Promise.allSettled(
    CDN_PRECACHE_URLS.map(async (url) => {
      const res = await fetchAndCache(cache, url, { allowOpaque: true });
      if (url.endsWith('katex.min.css')) {
        await precacheKatexFonts(cache, res);
      }
      return url;
    })
  );

  const failedUrls = cdnResults
    .map((r, idx) => (r.status === 'rejected' ? CDN_PRECACHE_URLS[idx] : null))
    .filter(Boolean);

  if (failedUrls.length > 0) {
    console.warn('[SW] Some CDN assets failed to precache:', failedUrls);
  }

  return {
    total: CORE_SHELL_URLS.length + CDN_PRECACHE_URLS.length,
    failedUrls,
  };
}

self.addEventListener('install', (event) => {
  console.log(`[SW] Installing ${CACHE_NAME}...`);
  event.waitUntil(
    precacheAll().then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  console.log(`[SW] Activating ${CACHE_NAME}...`);
  const currentCaches = [CACHE_NAME, DYNAMIC_CACHE];

  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.map((cacheName) => {
            if (!currentCaches.includes(cacheName)) {
              console.log(`[SW] Deleting old cache: ${cacheName}`);
              return caches.delete(cacheName);
            }
          })
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data) return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'WARM_CACHE') {
    event.waitUntil(
      precacheAll()
        .then((summary) => {
          if (event.ports && event.ports[0]) {
            event.ports[0].postMessage({ ok: true, ...summary });
          }
        })
        .catch((err) => {
          if (event.ports && event.ports[0]) {
            event.ports[0].postMessage({ ok: false, error: err.message });
          }
        })
    );
  }
});

async function getCachedShell(request) {
  const cache = await caches.open(CACHE_NAME);
  return (
    (await cache.match('./index.html', { ignoreSearch: true })) ||
    (await cache.match('./', { ignoreSearch: true })) ||
    (await caches.match('./index.html', { ignoreSearch: true })) ||
    (await caches.match(request, { ignoreSearch: true }))
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip non-GET and non-HTTP(S) requests (e.g. chrome-extension:, data:, blob:)
  if (request.method !== 'GET' || !url.protocol.startsWith('http')) return;

  // STRATEGY 1: Navigation requests (index.html / app shell)
  // Fast-timeout Network First with immediate offline bypass and ignoreSearch fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        if (self.navigator && self.navigator.onLine === false) {
          const cached = await getCachedShell(request);
          if (cached) return cached;
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2500);

        try {
          const networkResponse = await fetch(request, { signal: controller.signal });
          clearTimeout(timeoutId);

          if (
            networkResponse &&
            networkResponse.ok &&
            (networkResponse.type === 'basic' || networkResponse.type === 'cors')
          ) {
            const cache = await caches.open(CACHE_NAME);
            const cleanRes = await stripRedirect(networkResponse.clone());
            cache.put('./index.html', cleanRes).catch(() => {});
            return networkResponse;
          }

          const cached = await getCachedShell(request);
          return cached || networkResponse;
        } catch (err) {
          clearTimeout(timeoutId);
          const cached = await getCachedShell(request);
          if (cached) return cached;
          return new Response(
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline - Knowledge Base</title></head><body style="font-family:system-ui,-apple-system,sans-serif;padding:2rem;max-width:480px;margin:4rem auto;text-align:center;color:#1f2937;"><h2>You are offline</h2><p>Knowledge Base has not been cached on this device yet. Connect to the internet once to enable offline access.</p></body></html>',
            {
              status: 503,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }
          );
        }
      })()
    );
    return;
  }

  // STRATEGY 2: Cache-First + Background Revalidation for CDN Scripts & Assets
  if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(request, { ignoreVary: true });

        const revalidate = (async () => {
          if (self.navigator && self.navigator.onLine === false) return null;
          try {
            const networkResponse = await fetch(request);
            if (
              networkResponse &&
              (networkResponse.ok || networkResponse.type === 'opaque')
            ) {
              const dynCache = await caches.open(DYNAMIC_CACHE);
              await dynCache.put(request, networkResponse.clone());
            }
            return networkResponse;
          } catch (err) {
            return null;
          }
        })();

        if (cached) {
          event.waitUntil(revalidate);
          return cached;
        }

        const networkResponse = await revalidate;
        if (networkResponse) return networkResponse;

        return new Response('', {
          status: 503,
          statusText: 'Offline Asset Unavailable',
          headers: { 'Content-Type': 'text/plain' },
        });
      })()
    );
    return;
  }

  // STRATEGY 3: Cache First, fallback to network for same-origin and other assets
  event.respondWith(
    (async () => {
      const cached = await caches.match(request, { ignoreVary: true });
      if (cached) return cached;

      try {
        const response = await fetch(request);
        if (response && (response.ok || response.type === 'opaque')) {
          const dynCache = await caches.open(DYNAMIC_CACHE);
          await dynCache.put(request, response.clone());
        }
        return response;
      } catch (err) {
        if (request.destination === 'image') {
          const fallbackIcon = await caches.match('./icons/icon-192.svg');
          if (fallbackIcon) return fallbackIcon;
        }
        return new Response('Offline Content Unavailable', {
          headers: { 'Content-Type': 'text/plain' },
          status: 503,
        });
      }
    })()
  );
});
