// Ivy's Recipes - Service Worker
// App files always come from the network when there is one, so the page, script and styles
// belong to the same version. The cached copies are for when you're offline.
const CACHE_NAME = 'ivys-recipes-v42';

// Core app files: network first, cached copy when offline
const APP_FILES = [
    './',
    './index.html',
    './styles.css',
    './app.js',
    './manifest.json'
];

// Static assets that can use cache-first strategy
const STATIC_ASSETS = [
    'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Pacifico&family=Playfair+Display:wght@600&display=swap'
];

// Install event - cache assets
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => {
                console.log('Caching app assets');
                // 'reload' skips the browser's own cache, which may still hold the previous version
                return Promise.all([
                    cache.addAll(APP_FILES.map(file => new Request(file, { cache: 'reload' }))),
                    cache.addAll(STATIC_ASSETS).catch(error => console.warn('Fonts not cached:', error))
                ]);
            })
            .then(() => self.skipWaiting()) // Immediately activate new SW
    );
});

// Activate event - clean up old caches and take control immediately
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames.map((cacheName) => {
                    if (cacheName !== CACHE_NAME) {
                        console.log('Deleting old cache:', cacheName);
                        return caches.delete(cacheName);
                    }
                })
            );
        }).then(() => self.clients.claim()) // Take control of all pages immediately
    );
});

// Check if a request is for a core app file
function isAppFile(url) {
    const pathname = url.pathname;
    return pathname.endsWith('/') ||
           pathname.endsWith('/index.html') ||
           pathname.endsWith('.html') ||
           pathname.endsWith('.css') ||
           pathname.endsWith('.js') ||
           pathname.endsWith('manifest.json');
}

// Check if request is for fonts (can be cached longer)
function isFontRequest(url) {
    return url.href.includes('fonts.googleapis.com') ||
           url.href.includes('fonts.gstatic.com');
}

// Fetch event - different strategies for different content
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // Handle POST requests for share target (file sharing)
    if (event.request.method === 'POST' && url.searchParams.has('share')) {
        event.respondWith(handleShareTarget(event.request));
        return;
    }

    // Skip other non-GET requests
    if (event.request.method !== 'GET') return;

    // Skip cross-origin requests except for fonts
    const isExternal = url.origin !== location.origin;
    if (isExternal && !isFontRequest(url)) {
        return;
    }

    // Use different strategies based on request type
    if (isAppFile(url) && !isExternal) {
        event.respondWith(networkFirst(event, url));
    } else {
        // CACHE-FIRST for fonts and other static assets
        event.respondWith(cacheFirst(event.request));
    }
});

// How long to wait for a slow connection before showing the cached copy
const NETWORK_TIMEOUT_MS = 4000;

async function networkFirst(event, url) {
    const cache = await caches.open(CACHE_NAME);
    const cacheKey = url.origin + url.pathname; // the same page with or without ?recipe=...

    // 'no-cache' makes the browser check with the server instead of trusting its own copy
    const fromNetwork = fetch(url.href, { cache: 'no-cache' }).then(async (response) => {
        if (response.ok) {
            await cache.put(cacheKey, response.clone());
        }
        return response;
    });
    event.waitUntil(fromNetwork.catch(() => {}));

    const cached = await cache.match(cacheKey);
    if (!cached) return fromNetwork;

    return Promise.race([
        fromNetwork.then(response => (response.ok ? response : cached), () => cached),
        new Promise(resolve => setTimeout(() => resolve(cached), NETWORK_TIMEOUT_MS))
    ]);
}

// Cache-first: Check cache first, fallback to network
async function cacheFirst(request) {
    const cachedResponse = await caches.match(request);
    if (cachedResponse) {
        return cachedResponse;
    }

    try {
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.status === 200) {
            const cache = await caches.open(CACHE_NAME);
            cache.put(request, networkResponse.clone());
        }
        return networkResponse;
    } catch (error) {
        // Network failed and not in cache
        if (request.destination === 'document') {
            return caches.match('./index.html');
        }
        return null;
    }
}

// Handle messages from the app
self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
    if (event.data && event.data.type === 'CHECK_FOR_UPDATES') {
        // Force check for SW updates
        self.registration.update();
    }
});

// Handle share target POST requests
async function handleShareTarget(request) {
    try {
        const formData = await request.formData();
        const files = formData.getAll('photos');

        // Get all clients
        const clients = await self.clients.matchAll({
            type: 'window',
            includeUncontrolled: true
        });

        // Convert files to base64 for passing to the app
        const fileData = [];
        for (const file of files) {
            if (file instanceof File && file.type.startsWith('image/')) {
                const arrayBuffer = await file.arrayBuffer();
                const base64 = btoa(
                    new Uint8Array(arrayBuffer)
                        .reduce((data, byte) => data + String.fromCharCode(byte), '')
                );
                fileData.push({
                    name: file.name,
                    type: file.type,
                    dataUrl: `data:${file.type};base64,${base64}`
                });
            }
        }

        // Send file data to open client or store for later
        if (clients.length > 0) {
            clients[0].postMessage({
                type: 'SHARED_FILES',
                files: fileData
            });
        } else {
            // Store in cache temporarily
            const cache = await caches.open('shared-files-temp');
            await cache.put('pending-shares', new Response(JSON.stringify(fileData)));
        }

        // Redirect to the app
        return Response.redirect('./?share=photos&received=true', 303);
    } catch (error) {
        console.error('Error handling share target:', error);
        return Response.redirect('./', 303);
    }
}
