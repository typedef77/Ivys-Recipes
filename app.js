// Ivy's Recipes - Recipe Manager App
// A simple, beautiful recipe collection app

(function() {
    'use strict';

    // ============================================
    // Firebase Configuration
    // ============================================

    const firebaseConfig = {
        apiKey: "AIzaSyApw7nwjdtJsZ1f99esiYp-OYlaNX8dHVs",
        authDomain: "ivys-recipes.firebaseapp.com",
        databaseURL: "https://ivys-recipes-default-rtdb.firebaseio.com",
        projectId: "ivys-recipes",
        storageBucket: "ivys-recipes.firebasestorage.app",
        messagingSenderId: "665511694674",
        appId: "1:665511694674:web:e05cd29239028375492a8b",
        measurementId: "G-1VRYNEZT4T"
    };

    // Initialize Firebase
    let firebaseApp = null;
    let database = null;
    let auth = null;
    let useCloud = false;

    function initFirebase() {
        try {
            if (typeof firebase !== 'undefined') {
                firebaseApp = firebase.initializeApp(firebaseConfig);
                database = firebase.database();
                if (firebase.auth) {
                    auth = firebase.auth(); // without it you can still read, just not sign in
                }
                useCloud = true;
                console.log('Firebase initialized successfully');
                return true;
            }
        } catch (e) {
            console.warn('Firebase initialization failed, using local storage:', e);
        }
        return false;
    }

    // ============================================
    // Storage & Data Management
    // ============================================

    const STORAGE_KEY = 'ivys_recipes';
    const FOLDERS_KEY = 'ivys_folders';
    const MEAL_PLANS_KEY = 'ivys_meal_plans';
    const AUTH_KEY = 'ivys_auth';
    const SUGGESTED_FOLDER_NAME = 'Suggested Recipes';

    // User state
    //
    // isIvy only decides which buttons to show. What someone may actually change is decided
    // by the database rules (see FIREBASE_SETUP.md), based on the account they're signed in to.
    let isIvy = false;
    let signedIn = false;

    function checkAuth() {
        const authData = localStorage.getItem(AUTH_KEY);
        if (authData) {
            try {
                const parsed = JSON.parse(authData);
                isIvy = parsed.isIvy === true;
                return true; // Auth has been done before
            } catch (e) {
                return false;
            }
        }
        return false; // Never authed
    }

    function setAuth(isIvyUser) {
        isIvy = isIvyUser;
        localStorage.setItem(AUTH_KEY, JSON.stringify({ isIvy: isIvyUser, timestamp: Date.now() }));
    }

    // ---- Saving and cloud sync ----
    //
    // Every change is saved on this device first, then sent to the cloud item by item.
    // Only the items that changed are sent, and nothing is sent until the cloud copy has
    // been read, so a failed or slow load can never overwrite the shared collection.
    // Changes that haven't reached the cloud yet are kept in localStorage and retried.

    const PENDING_PREFIX = 'ivys_pending:';
    const CLOUD_WAIT_MS = 8000;

    function createCollection(name, storageKey, normalize = (item) => item) {
        return {
            name,
            storageKey,
            normalize,
            items: null,     // current list, read from localStorage on first use
            known: {},       // id -> fingerprint of each item as last saved or received
            pending: {},     // id -> item still to be sent, or null if it was deleted
            loaded: false    // true once the cloud copy has been read
        };
    }

    const collections = {
        recipes: createCollection('recipes', STORAGE_KEY, normalizeRecipe),
        folders: createCollection('folders', FOLDERS_KEY),
        mealPlans: createCollection('mealPlans', MEAL_PLANS_KEY, normalizeMealPlan)
    };

    // Visitors can send suggestions, so don't rely on every field having the right type
    function normalizeRecipe(recipe) {
        const result = { ...recipe };
        ['title', 'image', 'servings', 'prepTime', 'cookTime', 'ingredients', 'instructions',
            'notes', 'source', 'url', 'suggestedBy'].forEach(field => {
            const value = result[field];
            if (typeof value === 'number') result[field] = String(value);
            else if (value && typeof value !== 'string') result[field] = '';
        });
        // The database refuses recipes without these
        if (!result.title) result.title = 'Untitled Recipe';
        if (!result.createdAt) result.createdAt = result.updatedAt || '2000-01-01T00:00:00.000Z';
        ['tags', 'folders', 'photos'].forEach(field => {
            if (result[field] && !Array.isArray(result[field])) result[field] = [];
        });
        ['tags', 'folders'].forEach(field => {
            if (result[field]) result[field] = result[field].filter(value => typeof value === 'string');
        });
        if (result.photos) result.photos = result.photos.filter(Boolean);
        return result;
    }

    let cloudConnected = false;
    let uploadsInProgress = 0;

    // Resolves once recipes and folders have arrived, or once we give up waiting for them
    let cloudSettled = false;
    let settleCloud;
    const cloudReady = new Promise(resolve => {
        settleCloud = () => {
            cloudSettled = true;
            resolve();
        };
    });

    // Firebase drops empty values and reorders fields, so ignore both when comparing
    function canonical(value) {
        if (value === null || value === undefined) return undefined;
        if (typeof value !== 'object') return value;
        if (Array.isArray(value)) {
            return value.length ? value.map(canonical) : undefined;
        }
        const result = {};
        Object.keys(value).sort().forEach(key => {
            const child = canonical(value[key]);
            if (child !== undefined) result[key] = child;
        });
        return Object.keys(result).length ? result : undefined;
    }

    function fingerprints(items) {
        return Object.fromEntries(items.map(item => [item.id, JSON.stringify(canonical(item))]));
    }

    function getItems(collection) {
        if (collection.items === null) {
            collection.items = [];
            try {
                const saved = JSON.parse(localStorage.getItem(collection.storageKey) || '[]');
                collection.items = saved.filter(Boolean).map(collection.normalize);
            } catch (e) {
                console.error(`Error reading ${collection.name}:`, e);
            }
            collection.known = fingerprints(collection.items);

            const prefix = `${PENDING_PREFIX}${collection.name}:`;
            Object.keys(localStorage).filter(key => key.startsWith(prefix)).forEach(key => {
                try {
                    const item = JSON.parse(localStorage.getItem(key));
                    collection.pending[key.slice(prefix.length)] = item && collection.normalize(item);
                } catch (e) {
                    console.error('Skipping unreadable pending change:', key, e);
                }
            });
        }
        return collection.items;
    }

    function setPending(collection, id, item) {
        collection.pending[id] = item === null ? null : JSON.parse(JSON.stringify(item));
        try {
            localStorage.setItem(`${PENDING_PREFIX}${collection.name}:${id}`, JSON.stringify(item));
        } catch (e) {
            console.warn('Storage full - change is only queued until this page closes');
        }
    }

    function clearPending(collection, id) {
        delete collection.pending[id];
        localStorage.removeItem(`${PENDING_PREFIX}${collection.name}:${id}`);
    }

    function cacheItems(collection) {
        try {
            localStorage.setItem(collection.storageKey, JSON.stringify(collection.items));
            return true;
        } catch (e) {
            console.warn(`Could not store ${collection.name} on this device:`, e);
            return false;
        }
    }

    // Save a list on this device and queue whatever changed for the cloud.
    // Returns false if it could neither be stored here nor be sent.
    function storeItems(collection, items) {
        getItems(collection); // make sure we know what we're comparing against
        const latest = fingerprints(items);
        items.forEach(item => {
            if (collection.known[item.id] !== latest[item.id]) setPending(collection, item.id, item);
        });
        Object.keys(collection.known).forEach(id => {
            if (!(id in latest)) setPending(collection, id, null);
        });

        collection.items = [...items];
        collection.known = latest;
        return cacheItems(collection) || (collection.loaded && cloudConnected);
    }

    // Send queued changes. Resolves to true once the cloud has accepted them.
    async function pushPending(collection) {
        if (!useCloud || !collection.loaded) {
            refreshCloudStatus();
            return false;
        }

        const batch = { ...collection.pending };
        const ids = Object.keys(batch);
        if (ids.length === 0) return true;

        const ref = database.ref(collection.name);
        const send = async (changes) => {
            await ref.update(changes);
            Object.keys(changes).forEach(id => {
                // Leave it queued if it was changed again in the meantime
                if (collection.pending[id] === changes[id]) clearPending(collection, id);
            });
        };

        uploadsInProgress++;
        refreshCloudStatus();
        const upload = send(batch)
            .catch(error => {
                if (ids.length === 1) throw error;
                // One bad item makes the cloud refuse the whole batch, so try them one by one
                return Promise.all(ids.map(id => send({ [id]: batch[id] })));
            })
            .then(() => true, error => {
                console.error(`Error saving ${collection.name} to cloud:`, error);
                if (/permission.denied/i.test(`${error.code} ${error.message}`)) {
                    setTimeout(() => handleRefusedChange(collection), 0); // after the "saved on this device" message
                }
                return false;
            })
            .finally(() => {
                uploadsInProgress--;
                refreshCloudStatus();
            });

        // When offline, Firebase sends the change after reconnecting; don't wait for that
        if (!cloudConnected) return false;
        return Promise.race([
            upload,
            new Promise(resolve => setTimeout(() => resolve(false), CLOUD_WAIT_MS))
        ]);
    }

    function handleRefusedChange(collection) {
        if (!isIvy) return;
        if (signedIn) {
            showToast("This account isn't allowed to change recipes. Check the database rules.");
        } else if (collection === collections.mealPlans) {
            showToast('Not saved to the cloud. Sign in from the menu to sync your changes.');
        } else {
            showSignIn('Please sign in so your changes can be saved.');
        }
    }

    function receiveFromCloud(collection, data) {
        const before = getItems(collection);
        const firstLoad = !collection.loaded;
        const cloudItems = Object.entries(data || {})
            .filter(([, item]) => item)
            .map(([key, item]) => ({ ...item, id: key }));

        // An empty cloud while this device has recipes means the cloud copy was lost or
        // never filled: restore it rather than wiping this device too
        if (firstLoad && isIvy && collection === collections.recipes && cloudItems.length === 0) {
            before.filter(item => !(item.id in collection.pending))
                .forEach(item => setPending(collection, item.id, item));
        }

        // Changes that haven't been sent yet win over what the cloud has
        const merged = new Map(cloudItems.map(item => [item.id, item]));
        Object.entries(collection.pending).forEach(([id, item]) => {
            if (item === null) merged.delete(id);
            else merged.set(id, item);
        });

        const previous = collection.known;
        collection.items = Array.from(merged.values()).map(collection.normalize);
        collection.known = fingerprints(collection.items);
        collection.loaded = true;
        cacheItems(collection);

        const ids = Object.keys(collection.known);
        const changed = ids.length !== Object.keys(previous).length ||
                        ids.some(id => collection.known[id] !== previous[id]);

        if (firstLoad) pushPending(collection);
        if (collections.recipes.loaded && collections.folders.loaded) settleCloud();
        refreshCloudStatus();
        if (changed || firstLoad) renderAll();
    }

    function startCloudSync() {
        database.ref('.info/connected').on('value', (snapshot) => {
            cloudConnected = snapshot.val() === true;
            refreshCloudStatus();
        });

        Object.values(collections).forEach(collection => {
            database.ref(collection.name).on('value',
                (snapshot) => receiveFromCloud(collection, snapshot.val()),
                (error) => {
                    console.error(`Error loading ${collection.name} from cloud:`, error);
                    collection.loaded = false;
                    if (collection !== collections.mealPlans) giveUpWaiting();
                });
        });

        setTimeout(giveUpWaiting, CLOUD_WAIT_MS);
    }

    function giveUpWaiting() {
        if (cloudSettled) return;
        settleCloud();
        refreshCloudStatus();
        renderAll();
        showToast("Can't reach the cloud. Showing what's saved on this device.");
    }

    // Used by the sync buttons
    async function syncLocalToCloud() {
        const results = await Promise.all(Object.values(collections).map(pushPending));
        showToast(results.every(Boolean)
            ? 'Everything is synced!'
            : "Can't reach the cloud. Changes are saved on this device for now.");
    }

    function renderAll() {
        [renderRecipes, renderTagsFilter, renderFolders, renderMealPlans, renderShoppingList].forEach(render => {
            try {
                render();
            } catch (e) {
                console.error(`${render.name} error:`, e);
            }
        });
    }

    function getRecipes() {
        return getItems(collections.recipes);
    }

    // Cloud sync status management
    function refreshCloudStatus() {
        const all = Object.values(collections);
        if (!useCloud || !cloudConnected || !collections.recipes.loaded) {
            updateCloudSyncStatus('offline');
        } else if (uploadsInProgress > 0) {
            updateCloudSyncStatus('syncing');
        } else {
            updateCloudSyncStatus(all.some(c => Object.keys(c.pending).length > 0) ? 'offline' : 'synced');
        }
    }

    function updateCloudSyncStatus(status) {
        if (!elements.btnCloudSync) return;

        elements.btnCloudSync.classList.remove('synced', 'syncing', 'offline');
        elements.btnCloudSync.classList.add(status);

        const tooltips = {
            synced: 'Cloud sync active - recipes synced',
            syncing: 'Syncing recipes to cloud...',
            offline: 'Not synced - changes are saved on this device for now'
        };

        elements.btnCloudSync.title = tooltips[status] || '';
        elements.btnCloudSync.setAttribute('aria-label', tooltips[status] || '');
    }

    function initCloudSyncButton() {
        if (!elements.btnCloudSync) return;

        elements.btnCloudSync.hidden = false;
        refreshCloudStatus();
        elements.btnCloudSync.addEventListener('click', syncLocalToCloud);
    }

    function cleanTags(tags) {
        if (!tags || !Array.isArray(tags)) return [];
        const allTags = [];
        tags.forEach(tag => {
            if (typeof tag === 'string') {
                const parts = tag.split(/[,;\/]/).map(t => t.trim()).filter(Boolean);
                allTags.push(...parts);
            }
        });
        const seen = new Map();
        allTags.forEach(tag => {
            const lower = tag.toLowerCase().trim();
            if (lower && !seen.has(lower)) {
                seen.set(lower, capitalizeTag(lower));
            }
        });
        return Array.from(seen.values());
    }

    function getFolders() {
        return getItems(collections.folders);
    }

    async function saveFolders(folders) {
        storeItems(collections.folders, folders);
        await pushPending(collections.folders);
    }

    function addFolder(name, isSystem = false) {
        const folders = getFolders();
        if (folders.some(f => f.name.toLowerCase() === name.toLowerCase())) {
            return folders.find(f => f.name.toLowerCase() === name.toLowerCase());
        }
        const folder = {
            id: generateId(),
            name: name,
            createdAt: new Date().toISOString(),
            isSystem: isSystem
        };
        folders.push(folder);
        saveFolders(folders);
        return folder;
    }

    function getOrCreateSuggestedFolder() {
        const folders = getFolders();
        let suggestedFolder = folders.find(f => f.name === SUGGESTED_FOLDER_NAME);
        if (!suggestedFolder) {
            suggestedFolder = addFolder(SUGGESTED_FOLDER_NAME, true);
        }
        return suggestedFolder;
    }

    function addRecipeToFolder(recipeId, folderId) {
        const recipes = getRecipes();
        const recipe = recipes.find(r => r.id === recipeId);
        if (recipe) {
            if (!recipe.folders) recipe.folders = [];
            if (!recipe.folders.includes(folderId)) {
                recipe.folders.push(folderId);
                saveRecipes(recipes, 'Added to folder');
            }
        }
    }

    function removeRecipeFromFolder(recipeId, folderId) {
        const recipes = getRecipes();
        const recipe = recipes.find(r => r.id === recipeId);
        if (recipe && recipe.folders) {
            recipe.folders = recipe.folders.filter(f => f !== folderId);
            saveRecipes(recipes, 'Removed from folder');
        }
    }

    // ============================================
    // Meal Planning Management
    // ============================================

    // Firebase serializes empty arrays as null on round-trip.
    // This ensures every plan always has a valid days object with proper arrays.
    const MEAL_PLAN_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

    function normalizeMealPlan(plan) {
        const d = plan.days || {};
        return {
            ...plan,
            days: {
                monday:    Array.isArray(d.monday)    ? d.monday    : [],
                tuesday:   Array.isArray(d.tuesday)   ? d.tuesday   : [],
                wednesday: Array.isArray(d.wednesday) ? d.wednesday : [],
                thursday:  Array.isArray(d.thursday)  ? d.thursday  : [],
                friday:    Array.isArray(d.friday)    ? d.friday    : [],
                saturday:  Array.isArray(d.saturday)  ? d.saturday  : [],
                sunday:    Array.isArray(d.sunday)    ? d.sunday    : [],
            }
        };
    }

    function getMealPlans() {
        return getItems(collections.mealPlans);
    }

    async function saveMealPlans(mealPlans) {
        storeItems(collections.mealPlans, mealPlans);
        await pushPending(collections.mealPlans);
    }

    async function addMealPlan(name) {
        const mealPlans = getMealPlans();
        if (mealPlans.some(mp => mp.name.toLowerCase() === name.toLowerCase())) {
            return null;
        }
        const newPlan = {
            id: generateId(),
            name: name,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            days: {
                monday: [],
                tuesday: [],
                wednesday: [],
                thursday: [],
                friday: [],
                saturday: [],
                sunday: []
            }
        };
        mealPlans.unshift(newPlan);
        await saveMealPlans(mealPlans);
        return newPlan;
    }

    function deleteMealPlan(planId) {
        const mealPlans = getMealPlans().filter(mp => mp.id !== planId);
        saveMealPlans(mealPlans);

        if (currentFilter === `mealplan:${planId}`) {
            handleSidebarFilter('all');
        }

        renderMealPlans();
    }

    function renameMealPlan(planId, newName) {
        const mealPlans = getMealPlans();
        const plan = mealPlans.find(mp => mp.id === planId);
        if (plan) {
            plan.name = newName;
            plan.updatedAt = new Date().toISOString();
            saveMealPlans(mealPlans);
            renderMealPlans();
            return true;
        }
        return false;
    }

    function renderMealPlans() {
        if (!elements.sidebarMealPlans) return;

        const mealPlans = getMealPlans();

        if (mealPlans.length === 0) {
            elements.sidebarMealPlans.innerHTML = '';
            return;
        }

        const html = mealPlans.map(plan => {
            const isActive = currentFilter === `mealplan:${plan.id}`;
            const totalRecipes = Object.values(plan.days || {}).reduce((sum, day) => sum + (day ? day.length : 0), 0);
            return `
                <div class="sidebar-folder-item ${isActive ? 'active' : ''}">
                    <button class="sidebar-item" data-filter="mealplan:${plan.id}">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                            <line x1="16" y1="2" x2="16" y2="6"></line>
                            <line x1="8" y1="2" x2="8" y2="6"></line>
                            <line x1="3" y1="10" x2="21" y2="10"></line>
                        </svg>
                        ${escapeHtml(plan.name)}
                        <span class="sidebar-item-count">${totalRecipes}</span>
                    </button>
                    ${isIvy ? `
                        <button class="sidebar-folder-delete" data-plan-id="${plan.id}" title="Delete meal plan">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <polyline points="3 6 5 6 21 6"></polyline>
                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                            </svg>
                        </button>
                    ` : ''}
                </div>
            `;
        }).join('');

        elements.sidebarMealPlans.innerHTML = html;
    }

    function openMealPlanModal(recipeId) {
        if (!elements.modalMealPlan) return;

        elements.mealPlanRecipeId.value = recipeId;

        const mealPlans = getMealPlans();

        // Populate meal plan dropdown
        if (mealPlans.length === 0) {
            elements.mealPlanSelect.hidden = true;
            elements.mealPlanDay.parentElement.hidden = true;
            elements.noMealPlansMsg.hidden = false;
            elements.btnAddToMealPlan.disabled = true;
        } else {
            elements.mealPlanSelect.hidden = false;
            elements.mealPlanDay.parentElement.hidden = false;
            elements.noMealPlansMsg.hidden = true;
            elements.btnAddToMealPlan.disabled = false;

            elements.mealPlanSelect.innerHTML = '<option value="">Choose a meal plan...</option>' +
                mealPlans.map(plan => `<option value="${plan.id}">${escapeHtml(plan.name)}</option>`).join('');
        }

        openModal(elements.modalMealPlan);
    }

    function addRecipeToMealPlan(recipeId, planId, day) {
        const mealPlans = getMealPlans();
        const plan = mealPlans.find(p => p.id === planId);

        if (!plan) return false;

        if (!plan.days[day]) {
            plan.days[day] = [];
        }

        // Check if already added
        if (plan.days[day].includes(recipeId)) {
            showToast('Recipe already in this day');
            return false;
        }

        plan.days[day].push(recipeId);
        plan.updatedAt = new Date().toISOString();
        saveMealPlans(mealPlans);
        renderMealPlans();
        return true;
    }

    async function saveRecipes(recipes, successMessage = null) {
        if (!storeItems(collections.recipes, recipes)) {
            showToast('Storage full! Try removing some recipes or using smaller images.');
            return;
        }
        const synced = await pushPending(collections.recipes);
        if (synced) {
            if (successMessage) showToast(successMessage + ' and synced to cloud!');
        } else {
            showToast((successMessage || 'Saved') + ' (on this device for now)');
        }
    }

    function generateId() {
        return Date.now().toString(36) + Math.random().toString(36).substr(2);
    }

    // ============================================
    // Recipe CRUD Operations
    // ============================================

    function addRecipe(recipe, showSyncToast = true) {
        recipe.id = generateId();
        recipe.createdAt = new Date().toISOString();
        recipe.updatedAt = recipe.createdAt;

        const existing = getRecipes();
        if (!storeItems(collections.recipes, [recipe, ...existing])) {
            storeItems(collections.recipes, existing);
            return null;
        }

        pushPending(collections.recipes).then(synced => {
            if (showSyncToast) {
                showToast(synced ? 'Recipe added and synced to cloud!' : 'Recipe added (on this device for now)');
            }
        });
        return recipe;
    }

    function updateRecipe(id, updates) {
        const recipes = getRecipes();
        const index = recipes.findIndex(r => r.id === id);
        if (index !== -1) {
            recipes[index] = { ...recipes[index], ...updates, updatedAt: new Date().toISOString() };
            saveRecipes(recipes, 'Recipe updated');
            return recipes[index];
        }
        return null;
    }

    // The recipe is gone from getRecipes() as soon as this is called; the returned
    // promise resolves once the cloud save has finished.
    function deleteRecipeById(id) {
        return saveRecipes(getRecipes().filter(r => r.id !== id), 'Recipe deleted');
    }

    function getRecipeById(id) {
        const recipes = getRecipes();
        return recipes.find(r => r.id === id);
    }

    // ============================================
    // Tags Management
    // ============================================

    function getAllTags() {
        const recipes = getRecipes();
        const tagSet = new Set();
        recipes.forEach(recipe => {
            if (recipe.tags && Array.isArray(recipe.tags)) {
                recipe.tags.forEach(tag => tagSet.add(tag.trim()));
            }
        });
        return Array.from(tagSet).sort();
    }

    // ============================================
    // URL Recipe Extraction
    // ============================================

    // Browsers can't read other sites directly, so "Fetch" goes through public relays.
    // These are free services that come and go - when they all fail the user is offered
    // the paste box instead (see showPasteImport), which needs no relay at all.
    const CORS_PROXIES = [
        { makeUrl: (url) => `https://r.jina.ai/${url}`, headers: { 'X-Return-Format': 'html' } },
        { makeUrl: (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}` },
        { makeUrl: (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}` }
    ];

    function hasRecipeContent(recipe) {
        return Boolean(recipe && (recipe.ingredients || recipe.instructions));
    }

    async function fetchRecipeFromUrl(url) {
        for (const proxy of CORS_PROXIES) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 15000);
            try {
                const response = await fetch(proxy.makeUrl(url), {
                    signal: controller.signal,
                    headers: proxy.headers || {}
                });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}`);
                }

                // A title alone isn't enough: relay error pages, relay homepages and
                // bot-check pages all have titles. Only accept an actual recipe.
                const recipe = parseRecipeFromHtml(await response.text(), url);
                if (recipe.title && hasRecipeContent(recipe)) {
                    return recipe;
                }
                throw new Error('No recipe data found');
            } catch (error) {
                console.warn(`Relay failed for ${url}:`, error.message);
            } finally {
                clearTimeout(timeout);
            }
        }

        throw new Error("Couldn't fetch this page automatically.");
    }

    // ---- Recipe from pasted page text ----

    const INGREDIENTS_HEADING = /^(?:the\s+|recipe\s+)?ingredients(?:\s+list)?\s*:?$/i;
    const INSTRUCTIONS_HEADING = /^(?:(?:recipe|cooking)\s+)?(?:instructions|directions|method|preparation|steps)\s*:?$/i;
    const END_HEADING = /^(?:(?:recipe|cook'?s|private|chef'?s)\s+)?(?:notes?|tips|nutrition(?:al)?(?:\s+(?:facts|information|info|analysis).*)?|ratings?|reviews?|comments?(?:\s*\(\d+\))?|equipment|video|did you make this.*|leave a (?:comment|reply|review).*|(?:you may also like|related recipes|more recipes|similar recipes).*)\s*:?$/i;
    const PAGE_CLUTTER = /^(?:\d+(?:\/\d+)?x|us customary|metric|cook mode.*|prevent your screen.*|keep screen.*|add to (?:your )?(?:shopping|grocery) list|shopping list|deselect all|select all|print|save|share|pin|rate|email|advertisement|ad|image|step \d+|mark as complete|jump to .*|ingredient substitution guide|(?:yield|serves|servings)\b.*|[▢☐□•*\-–]+)$/i;
    const QUANTITY_ONLY = /^[\d\s.,\/⁄¼½¾⅓⅔⅛⅜⅝⅞⅙⅚⅕⅖⅗⅘–-]+$/;

    function parseRecipeFromText(text, sourceUrl = '', knownTitle = '') {
        const lines = text.split(/\r?\n/).map(l => l.replace(/[\u00a0\t ]+/g, ' ').trim()).filter(Boolean);

        // Section of lines after `start`, up to the next heading. Takes the longest match
        // for the heading, because "Ingredients" often also appears in a jump menu.
        const findSection = (heading, stops) => {
            let best = [];
            lines.forEach((line, i) => {
                if (!heading.test(line)) return;
                let end = i + 1;
                while (end < lines.length && !stops.some(stop => stop.test(lines[end]))) end++;
                const section = lines.slice(i + 1, end);
                if (section.length > best.length) best = section;
            });
            return best.filter(line => !PAGE_CLUTTER.test(line));
        };

        const ingredients = [];
        let pendingQuantity = '';
        for (const line of findSection(INGREDIENTS_HEADING, [INGREDIENTS_HEADING, INSTRUCTIONS_HEADING, END_HEADING])) {
            const cleaned = line.replace(/^[▢☐□•*]\s*|^[-–]\s+/, '');
            // Some sites (e.g. NYT) copy the amount and the ingredient as separate lines
            if (QUANTITY_ONLY.test(cleaned)) {
                pendingQuantity = cleaned;
                continue;
            }
            ingredients.push(pendingQuantity ? `${pendingQuantity} ${cleaned}` : cleaned);
            pendingQuantity = '';
        }

        const steps = findSection(INSTRUCTIONS_HEADING, [INGREDIENTS_HEADING, INSTRUCTIONS_HEADING, END_HEADING])
            .map(line => line.replace(/^(?:step\s+)?\d+\s*[.):]\s*|^[▢☐□•*]\s*/i, ''))
            .filter(line => line && !/^\d+$/.test(line));

        // Number the steps, restarting after sub-headings such as "For the sauce:"
        let stepNumber = 0;
        const numberedSteps = steps.map(step => {
            if (step.length < 60 && step.endsWith(':')) {
                stepNumber = 0;
                return step;
            }
            stepNumber++;
            return `${stepNumber}. ${step}`;
        });

        const flat = lines.join('\n');
        const findTime = (label) => {
            const matches = flat.matchAll(new RegExp(
                `\\b${label}(?:\\s+time\\s*:?|\\s*:)\\s*(?:(\\d+)\\s*(?:hours?|hrs?|h)\\b[\\s,]*(?:(?:hours?|hrs?)\\b\\s*)?)?(?:(\\d+)\\s*(?:minutes?|mins?|m)\\b)?`, 'gi'));
            const match = [...matches].find(m => m[1] || m[2]);
            return match ? formatDuration(`PT${match[1] ? match[1] + 'H' : ''}${match[2] ? match[2] + 'M' : ''}`) : '';
        };
        const servings = flat.match(/\b(?:serves|servings|yields?)\s*:?\s*(\d[^\n]{0,40})/i) ||
                         flat.match(/\b(\d+(?:\s*(?:-|–|to)\s*\d+)?)\s+servings\b/i);

        return {
            title: knownTitle || guessTitle(lines, sourceUrl),
            image: '',
            servings: servings ? servings[1].replace(/\s*\b(?:tap|click|hover|adjust)\b.*$/i, '').trim() : '',
            prepTime: findTime('prep(?:aration)?'),
            cookTime: findTime('cook(?:ing)?') || findTime('total'),
            ingredients: ingredients.join('\n'),
            instructions: numberedSteps.join('\n\n'),
            notes: '',
            source: '',
            url: sourceUrl,
            tags: []
        };
    }

    // Pick the line that best matches the words in the recipe's web address
    function guessTitle(lines, sourceUrl) {
        let words = [];
        try {
            const slug = new URL(sourceUrl).pathname.split('/').filter(part => /[a-z]/i.test(part)).pop() || '';
            words = slug.replace(/\.\w+$/, '').toLowerCase().split(/[-_]+/)
                .filter(word => /[a-z]/.test(word) && word !== 'recipe');
        } catch { /* no usable URL */ }

        if (words.length === 0) {
            const firstHeading = lines.findIndex(l => INGREDIENTS_HEADING.test(l));
            return lines.slice(0, Math.max(firstHeading, 0))
                .find(l => l.length > 3 && l.length < 100 && !PAGE_CLUTTER.test(l)) || '';
        }

        let best = '';
        let bestScore = 0;
        for (const line of lines) {
            if (line.length > 120) continue;
            const lineWords = line.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
            const hits = words.filter(word => lineWords.includes(word)).length;
            const score = hits / (words.length + lineWords.length - hits);
            if (score > bestScore) {
                best = line;
                bestScore = score;
            }
        }
        return bestScore >= 0.5 ? best : capitalizeTag(words.join(' '));
    }

    // Accepts copied page text, or page source (HTML) if that's what was pasted
    function parsePastedRecipe(text, sourceUrl, knownTitle) {
        if (/<(?:html|script|div|body)\b/i.test(text)) {
            const recipe = parseRecipeFromHtml(text, sourceUrl);
            if (hasRecipeContent(recipe)) return recipe;
        }
        return parseRecipeFromText(text, sourceUrl, knownTitle);
    }

    // ---- Recipe sent by the bookmarklet ----

    // Runs on the recipe site, NOT in this app: setupBookmarklet() turns its source into
    // the bookmark, so it must not use anything defined outside of itself.
    function clipCurrentPage(appUrl) {
        const meta = document.querySelector('meta[property="og:image"]');
        const heading = document.querySelector('h1');
        const microdata = document.querySelector('[itemtype*="schema.org/Recipe"]');
        const clip = {
            url: location.href,
            title: ((heading && heading.innerText) || document.title).trim(),
            image: meta ? meta.content : '',
            jsonLd: Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
                .map(script => script.textContent)
                .filter(json => /"Recipe"/.test(json) && json.length < 200000),
            microdata: microdata && microdata.outerHTML.length < 200000 ? microdata.outerHTML : '',
            text: document.body.innerText.slice(0, 60000)
        };
        if (clip.jsonLd.length) {
            clip.microdata = '';
        }
        window.open(appUrl + '#clip=' + encodeURIComponent(JSON.stringify(clip)), 'ivys_recipes');
    }

    function parseClip(clip) {
        const isWebUrl = (value) => /^https?:\/\//i.test(value || '');
        const url = isWebUrl(clip.url) ? clip.url : '';
        const html = (clip.jsonLd || []).map(json => `<script type="application/ld+json">${json}</script>`).join('') +
                     (clip.microdata || '');

        let recipe = parseRecipeFromHtml(html, url);
        if (!hasRecipeContent(recipe)) {
            recipe = parseRecipeFromText(clip.text || '', url, clip.title);
        }
        recipe.title = recipe.title || clip.title || '';
        recipe.image = recipe.image || (isWebUrl(clip.image) ? clip.image : '');
        return recipe;
    }

    function parseRecipeFromHtml(html, sourceUrl) {
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');

        const recipe = {
            title: '',
            image: '',
            servings: '',
            prepTime: '',
            cookTime: '',
            ingredients: '',
            instructions: '',
            notes: '',
            source: '',
            url: sourceUrl,
            tags: []
        };

        const jsonLdScripts = doc.querySelectorAll('script[type="application/ld+json"]');
        for (const script of jsonLdScripts) {
            try {
                const data = JSON.parse(script.textContent);
                const recipeData = findRecipeInJsonLd(data);
                if (recipeData) {
                    extractFromJsonLd(recipeData, recipe);
                    if (!recipe.image) {
                        recipe.image = findBestImage(doc);
                    }
                    // Only return early if we got meaningful data (title AND ingredients or instructions)
                    if (recipe.title && (recipe.ingredients || recipe.instructions)) {
                        return recipe;
                    }
                }
            } catch (e) {
                continue;
            }
        }

        // Try microdata if JSON-LD didn't give us complete data
        const microdataRecipe = doc.querySelector('[itemtype*="Recipe"]');
        if (microdataRecipe) {
            extractFromMicrodata(microdataRecipe, recipe);
            if (!recipe.image) {
                recipe.image = findBestImage(doc);
            }
            if (recipe.title && (recipe.ingredients || recipe.instructions)) {
                return recipe;
            }
        }

        // Try common CSS selectors as fallback
        extractFromCommonSelectors(doc, recipe);

        // Final fallback: always try to find an image if none was extracted
        if (!recipe.image) {
            recipe.image = findBestImage(doc);
        }

        return recipe;
    }

    function findRecipeInJsonLd(data) {
        if (Array.isArray(data)) {
            for (const item of data) {
                const found = findRecipeInJsonLd(item);
                if (found) return found;
            }
        } else if (data && typeof data === 'object') {
            if (data['@type'] === 'Recipe' ||
                (Array.isArray(data['@type']) && data['@type'].includes('Recipe'))) {
                return data;
            }
            if (data['@graph']) {
                return findRecipeInJsonLd(data['@graph']);
            }
        }
        return null;
    }

    function extractFromJsonLd(data, recipe) {
        recipe.title = data.name || '';

        if (data.image) {
            if (typeof data.image === 'string') {
                recipe.image = data.image;
            } else if (Array.isArray(data.image)) {
                // Handle array of images - could be strings, URLs, or ImageObjects
                const firstImage = data.image[0];
                if (typeof firstImage === 'string') {
                    recipe.image = firstImage;
                } else if (firstImage && typeof firstImage === 'object') {
                    recipe.image = firstImage.url || firstImage.contentUrl || firstImage['@id'] || '';
                }
            } else if (typeof data.image === 'object') {
                // Handle ImageObject with various possible URL properties
                recipe.image = data.image.url || data.image.contentUrl || data.image['@id'] || '';
            }
        }

        if (data.recipeYield) {
            recipe.servings = Array.isArray(data.recipeYield)
                ? data.recipeYield[0]
                : data.recipeYield;
        }

        recipe.prepTime = formatDuration(data.prepTime);
        recipe.cookTime = formatDuration(data.cookTime) || formatDuration(data.totalTime);

        // Handle ingredients - check both recipeIngredient and ingredients properties
        const ingredientData = data.recipeIngredient || data.ingredients;
        if (ingredientData) {
            if (Array.isArray(ingredientData)) {
                recipe.ingredients = ingredientData.map(ing => {
                    if (typeof ing === 'string') return ing;
                    if (ing && typeof ing === 'object') return ing.text || ing.name || '';
                    return '';
                }).filter(Boolean).join('\n');
            } else if (typeof ingredientData === 'string') {
                recipe.ingredients = ingredientData;
            }
        }

        if (data.recipeInstructions) {
            if (typeof data.recipeInstructions === 'string') {
                recipe.instructions = data.recipeInstructions;
            } else if (Array.isArray(data.recipeInstructions)) {
                recipe.instructions = data.recipeInstructions.map((step, i) => {
                    if (typeof step === 'string') {
                        return `${i + 1}. ${step}`;
                    } else if (step['@type'] === 'HowToSection') {
                        // Handle HowToSection with nested steps
                        const sectionSteps = step.itemListElement?.map((s, j) => {
                            const stepText = typeof s === 'string' ? s : (s.text || s.name || s.description || '');
                            return stepText ? `${j + 1}. ${stepText}` : '';
                        }).filter(Boolean).join('\n') || '';
                        return `\n${step.name || 'Section'}:\n${sectionSteps}`;
                    } else if (step.text || step.name || step.description) {
                        // Handle HowToStep and similar objects - check multiple properties
                        const stepText = step.text || step.name || step.description;
                        return `${i + 1}. ${stepText}`;
                    } else if (step.itemListElement && Array.isArray(step.itemListElement)) {
                        // Handle steps with nested itemListElement (some sites nest instructions)
                        return step.itemListElement.map((s, j) => {
                            const stepText = typeof s === 'string' ? s : (s.text || s.name || s.description || '');
                            return stepText ? `${j + 1}. ${stepText}` : '';
                        }).filter(Boolean).join('\n');
                    }
                    return '';
                }).filter(Boolean).join('\n\n');
            }
        }

        if (data.recipeCategory) {
            const categories = Array.isArray(data.recipeCategory)
                ? data.recipeCategory
                : [data.recipeCategory];
            categories.forEach(cat => {
                const splitTags = String(cat).split(/[,;]/).map(t => t.trim()).filter(Boolean);
                recipe.tags.push(...splitTags);
            });
        }

        if (data.recipeCuisine) {
            const cuisines = Array.isArray(data.recipeCuisine)
                ? data.recipeCuisine
                : [data.recipeCuisine];
            cuisines.forEach(cuisine => {
                const splitTags = String(cuisine).split(/[,;]/).map(t => t.trim()).filter(Boolean);
                recipe.tags.push(...splitTags);
            });
        }

        recipe.tags = [...new Set(recipe.tags.map(t => t.toLowerCase().trim()))].map(t =>
            capitalizeTag(t)
        ).filter(Boolean);
    }

    function formatDuration(isoDuration) {
        if (!isoDuration) return '';
        const match = isoDuration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
        if (!match) return isoDuration;

        const hours = parseInt(match[1]) || 0;
        const minutes = parseInt(match[2]) || 0;

        const parts = [];
        if (hours) parts.push(`${hours} hr${hours > 1 ? 's' : ''}`);
        if (minutes) parts.push(`${minutes} min${minutes > 1 ? 's' : ''}`);

        return parts.join(' ') || '';
    }

    function extractFromMicrodata(element, recipe) {
        const getName = (prop) => {
            const el = element.querySelector(`[itemprop="${prop}"]`);
            return el?.textContent?.trim() || el?.content || '';
        };

        recipe.title = getName('name');
        recipe.image = element.querySelector('[itemprop="image"]')?.src ||
                       element.querySelector('[itemprop="image"]')?.content || '';
        recipe.servings = getName('recipeYield');
        recipe.prepTime = formatDuration(getName('prepTime'));
        recipe.cookTime = formatDuration(getName('cookTime') || getName('totalTime'));

        const ingredients = element.querySelectorAll('[itemprop="recipeIngredient"]');
        recipe.ingredients = Array.from(ingredients).map(el => el.textContent.trim()).join('\n');

        const instructions = element.querySelectorAll('[itemprop="recipeInstructions"]');
        recipe.instructions = Array.from(instructions).map((el, i) =>
            `${i + 1}. ${el.textContent.trim()}`
        ).join('\n\n');
    }

    function extractFromCommonSelectors(doc, recipe) {
        // Only set title if not already found
        if (!recipe.title) {
            recipe.title = doc.querySelector('h1')?.textContent?.trim() ||
                           doc.querySelector('.recipe-title')?.textContent?.trim() ||
                           doc.querySelector('[class*="recipe-name"]')?.textContent?.trim() ||
                           doc.title || '';
        }

        if (!recipe.image) {
            recipe.image = findBestImage(doc);
        }

        // Only extract ingredients if not already found
        if (!recipe.ingredients) {
            // Try multiple common selectors for ingredients
            const ingredientSelectors = [
                '.ingredients li',
                '[class*="ingredient-list"] li',
                '[class*="ingredients"] li',
                '[data-testid*="ingredient"] li',
                '[class*="recipe-ingredient"]',
                '.ingredient',
                '[itemprop="recipeIngredient"]'
            ];

            for (const selector of ingredientSelectors) {
                const items = doc.querySelectorAll(selector);
                if (items.length > 0) {
                    recipe.ingredients = Array.from(items)
                        .map(el => el.textContent.trim())
                        .filter(Boolean)
                        .join('\n');
                    if (recipe.ingredients) break;
                }
            }
        }

        // Only extract instructions if not already found
        if (!recipe.instructions) {
            // Try multiple common selectors for instructions
            const instructionSelectors = [
                '.instructions li',
                '.instructions p',
                '[class*="instruction"] li',
                '[class*="instruction"] p',
                '[class*="preparation"] li',
                '[class*="preparation"] p',
                '[class*="steps"] li',
                '[class*="recipe-step"]',
                '[data-testid*="instruction"]',
                '[itemprop="recipeInstructions"]'
            ];

            for (const selector of instructionSelectors) {
                const items = doc.querySelectorAll(selector);
                if (items.length > 0) {
                    recipe.instructions = Array.from(items)
                        .map((el, i) => `${i + 1}. ${el.textContent.trim()}`)
                        .filter(s => s.length > 3)
                        .join('\n\n');
                    if (recipe.instructions) break;
                }
            }
        }
    }

    function findBestImage(doc) {
        // Priority 1: Open Graph image (most reliable for recipe sites)
        const ogImage = doc.querySelector('meta[property="og:image"]')?.content;
        if (ogImage) return ogImage;

        // Priority 2: Twitter card image
        const twitterImage = doc.querySelector('meta[name="twitter:image"]')?.content;
        if (twitterImage) return twitterImage;

        // Priority 3: Schema.org image meta
        const schemaImage = doc.querySelector('meta[itemprop="image"]')?.content;
        if (schemaImage) return schemaImage;

        // Priority 4: Common recipe image selectors
        const recipeSelectors = [
            '.recipe-image img', '.recipe-photo img', '[class*="hero"] img',
            '.entry-content img', '.post-content img', '.article-content img',
            '[class*="featured"] img', '[class*="recipe"] img',
            'article img', 'main img', '.content img'
        ];

        for (const selector of recipeSelectors) {
            const img = doc.querySelector(selector);
            const src = img?.src || img?.getAttribute('data-src') || img?.getAttribute('data-lazy-src');
            if (src && !src.includes('icon') && !src.includes('logo') && !src.includes('avatar') && !src.includes('author')) {
                return src;
            }
        }

        return '';
    }

    // ============================================
    // UI Components
    // ============================================

    const elements = {
        recipeGrid: document.getElementById('recipe-grid'),
        emptyState: document.getElementById('empty-state'),
        noResults: document.getElementById('no-results'),
        // Sidebar elements
        sidebarTags: document.getElementById('sidebar-tags'),
        sidebarFolders: document.getElementById('sidebar-folders'),
        countAll: document.getElementById('count-all'),
        countRecent: document.getElementById('count-recent'),
        countFavorites: document.getElementById('count-favorites'),
        contentTitle: document.getElementById('content-title'),
        recipeCount: document.getElementById('recipe-count'),
        btnAddFolder: document.getElementById('btn-add-folder'),
        // Collapsible section headers
        foldersSection: document.getElementById('folders-section'),
        categoriesSection: document.getElementById('categories-section'),
        // Sidebar toggle
        sidebar: document.getElementById('sidebar'),
        sidebarOverlay: document.getElementById('sidebar-overlay'),
        btnSidebarToggle: document.getElementById('btn-sidebar-toggle'),
        // Header elements
        headerSearch: document.getElementById('header-search'),
        btnAddRecipe: document.getElementById('btn-add-recipe'),
        addRecipeDropdown: document.getElementById('add-recipe-dropdown'),
        btnAddFromUrl: document.getElementById('btn-add-from-url'),
        btnAddManual: document.getElementById('btn-add-manual'),
        btnAddFirst: document.getElementById('btn-add-first'),
        btnMenu: document.getElementById('btn-menu'),
        dropdownMenu: document.getElementById('dropdown-menu'),
        btnPhotoImport: document.getElementById('btn-photo-import'),
        // Auth overlay
        authOverlay: document.getElementById('auth-overlay'),
        // Modals
        modalRecipe: document.getElementById('modal-recipe'),
        modalView: document.getElementById('modal-view'),
        modalBulkImport: document.getElementById('modal-bulk-import'),
        modalFailedUrls: document.getElementById('modal-failed-urls'),
        modalPhotoImport: document.getElementById('modal-photo-import'),
        failedUrlsList: document.getElementById('failed-urls-list'),
        bulkUrls: document.getElementById('bulk-urls'),
        btnBulkImport: document.getElementById('btn-bulk-import'),
        btnDoBulkImport: document.getElementById('btn-do-bulk-import'),
        // Photo import elements
        photoImportArea: document.getElementById('photo-import-area'),
        photoPreviewContainer: document.getElementById('photo-preview-container'),
        btnProcessPhoto: document.getElementById('btn-process-photo'),
        photoFile: document.getElementById('photo-file'),
        // Form elements
        recipeForm: document.getElementById('recipe-form'),
        recipeFetchUrl: document.getElementById('recipe-fetch-url'),
        btnFetchUrl: document.getElementById('btn-fetch-url'),
        pasteImport: document.getElementById('paste-import'),
        pasteImportMessage: document.getElementById('paste-import-message'),
        pasteImportLink: document.getElementById('paste-import-link'),
        pasteImportText: document.getElementById('paste-import-text'),
        btnPasteImport: document.getElementById('btn-paste-import'),
        modalTitle: document.getElementById('modal-title'),
        imagePreview: document.getElementById('image-preview'),
        btnUploadImage: document.getElementById('btn-upload-image'),
        recipeImageFile: document.getElementById('recipe-image-file'),
        urlImportSection: document.getElementById('url-import-section'),
        urlDivider: document.getElementById('url-divider'),
        recipePhotosSection: document.getElementById('recipe-photos-section'),
        recipePhotosPreview: document.getElementById('recipe-photos-preview'),
        ingredientsOptional: document.getElementById('ingredients-optional'),
        instructionsOptional: document.getElementById('instructions-optional'),
        // View folder menu
        btnAddToFolder: document.getElementById('btn-add-to-folder'),
        viewFolderDropdown: document.getElementById('view-folder-dropdown'),
        viewFolderList: document.getElementById('view-folder-list'),
        btnViewNewFolder: document.getElementById('btn-view-new-folder'),
        // View recipe photos
        viewPhotosSection: document.getElementById('view-photos-section'),
        viewPhotosGallery: document.getElementById('view-photos-gallery'),
        viewIngredientsSection: document.getElementById('view-ingredients-section'),
        viewInstructionsSection: document.getElementById('view-instructions-section'),
        // Lightbox
        // Cooking mode
        cookingMode: document.getElementById('cooking-mode'),
        cookingIngredients: document.getElementById('cooking-ingredients'),
        cookingSteps: document.getElementById('cooking-steps'),
        photoLightbox: document.getElementById('photo-lightbox'),
        lightboxImage: document.getElementById('lightbox-image'),
        lightboxPrev: document.getElementById('lightbox-prev'),
        lightboxNext: document.getElementById('lightbox-next'),
        // Other
        toast: document.getElementById('toast'),
        toastMessage: document.getElementById('toast-message'),
        btnImport: document.getElementById('btn-import'),
        btnExport: document.getElementById('btn-export'),
        btnInstall: document.getElementById('btn-install'),
        btnCloudSync: document.getElementById('btn-cloud-sync'),
        importFile: document.getElementById('import-file'),
        bookmarkletDrag: document.getElementById('bookmarklet-drag'),
        // View toggle
        btnGridView: document.getElementById('btn-grid-view'),
        btnListView: document.getElementById('btn-list-view'),
        // Time filter
        btnTimeFilter: document.getElementById('btn-time-filter'),
        timeFilterDropdown: document.getElementById('time-filter-dropdown'),
        timeFilterLabel: document.getElementById('time-filter-label'),
        // Bulk selection
        btnBulkSelect: document.getElementById('btn-bulk-select'),
        bulkActionsBar: document.getElementById('bulk-actions-bar'),
        btnSelectAll: document.getElementById('btn-select-all'),
        bulkSelectedCount: document.getElementById('bulk-selected-count'),
        btnBulkAddFolder: document.getElementById('btn-bulk-add-folder'),
        btnBulkDelete: document.getElementById('btn-bulk-delete'),
        btnBulkCancel: document.getElementById('btn-bulk-cancel'),
        bulkFolderDropdown: document.getElementById('bulk-folder-dropdown'),
        bulkFolderList: document.getElementById('bulk-folder-list'),
        btnBulkNewFolder: document.getElementById('btn-bulk-new-folder'),
        btnCloseBulkFolder: document.getElementById('btn-close-bulk-folder'),
        // Meal Planning
        sidebarMealPlans: document.getElementById('sidebar-meal-plans'),
        btnAddMealPlan: document.getElementById('btn-add-meal-plan'),
        mealPlanningSection: document.getElementById('meal-planning-section'),
        // Meal Plan Modal
        modalMealPlan: document.getElementById('modal-meal-plan'),
        mealPlanRecipeId: document.getElementById('meal-plan-recipe-id'),
        mealPlanSelect: document.getElementById('meal-plan-select'),
        mealPlanDay: document.getElementById('meal-plan-day'),
        noMealPlansMsg: document.getElementById('no-meal-plans-msg'),
        btnAddToMealPlan: document.getElementById('btn-add-to-meal-plan'),
        btnCreateMealPlanModal: document.getElementById('btn-create-meal-plan-modal'),
        // Bulk Meal Plan
        btnBulkAddMealPlan: document.getElementById('btn-bulk-add-meal-plan'),
        bulkMealPlanDropdown: document.getElementById('bulk-meal-plan-dropdown'),
        bulkMealPlanList: document.getElementById('bulk-meal-plan-list'),
        btnCloseBulkMealPlan: document.getElementById('btn-close-bulk-meal-plan'),
        bulkDaySelect: document.getElementById('bulk-day-select'),
        bulkMealPlanDaySelect: document.getElementById('bulk-meal-plan-day'),
        btnBulkAddToDay: document.getElementById('btn-bulk-add-to-day'),
        btnBulkNewMealPlan: document.getElementById('btn-bulk-new-meal-plan'),
        // Meal Plan Header Actions
        mealPlanActions: document.getElementById('meal-plan-actions'),
        btnRenameMealPlan: document.getElementById('btn-rename-meal-plan'),
        btnShoppingList: document.getElementById('btn-shopping-list'),
        // Shopping list
        modalShopping: document.getElementById('modal-shopping'),
        shoppingItems: document.getElementById('shopping-items'),
        shoppingAddInput: document.getElementById('shopping-add-input'),
        // Recipe Picker Modal
        modalRecipePicker: document.getElementById('modal-recipe-picker'),
        recipePickerTitle: document.getElementById('recipe-picker-title'),
        recipePickerSearch: document.getElementById('recipe-picker-search'),
        recipePickerList: document.getElementById('recipe-picker-list')
    };

    // Track open card menus
    let openCardMenu = null;

    // Current state
    let currentFilter = 'all';
    let currentSearch = '';
    let currentViewingRecipe = null;
    let deferredInstallPrompt = null;
    let isCookbookMode = false;
    let currentPhotoIndex = 0;
    let currentPhotosArray = [];

    // View and filter state
    let currentViewMode = 'grid'; // 'grid' or 'list'
    let currentTimeFilter = 'all'; // 'all', '30', '60', '90', '120'

    const SORT_KEY = 'ivys_sort';
    const addedAt = (recipe) => new Date(recipe.createdAt).getTime() || 0;
    const byNewest = (a, b) => addedAt(b) - addedAt(a);
    const byName = (a, b) => (a.title || '').trim().localeCompare((b.title || '').trim(), undefined, { numeric: true, sensitivity: 'base' });
    const SORT_ORDERS = {
        newest: byNewest,
        oldest: (a, b) => addedAt(a) - addedAt(b),
        'name-az': (a, b) => byName(a, b) || byNewest(a, b),
        'name-za': (a, b) => byName(b, a) || byNewest(a, b),
        // recipes without a time go last
        quickest: (a, b) => (getTotalTime(a) || Number.MAX_SAFE_INTEGER) - (getTotalTime(b) || Number.MAX_SAFE_INTEGER) || byName(a, b)
    };
    let currentSort = localStorage.getItem(SORT_KEY);
    if (!Object.hasOwn(SORT_ORDERS, currentSort || '')) currentSort = 'newest';
    let bulkSelectMode = false;
    let selectedRecipes = new Set();

    // ============================================
    // Time Parsing Utility
    // ============================================

    function parseTimeToMinutes(timeStr) {
        if (!timeStr) return null;
        // "1 1/2 hours" and "1½ hours" -> "1.5 hours"
        const str = timeStr.toLowerCase().trim()
            .replace(/[¼½¾⅓⅔⅛⅜⅝⅞⅙⅚⅕⅖⅗⅘]/g, f => ` ${FRACTIONS[f]}`)
            .replace(/(?:\d+\s+)?\d+\/\d+/g, text => toNumber(text).toFixed(2));
        let total = 0;

        // Match hours
        const hoursMatch = str.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)/);
        if (hoursMatch) {
            total += parseFloat(hoursMatch[1]) * 60;
        }

        // Match minutes
        const minsMatch = str.match(/(\d+)\s*(?:minutes?|mins?|m(?!onths?))/);
        if (minsMatch) {
            total += parseInt(minsMatch[1], 10);
        }

        // If just a number, assume minutes
        if (total === 0) {
            const numMatch = str.match(/^(\d+)$/);
            if (numMatch) {
                total = parseInt(numMatch[1], 10);
            }
        }

        return total > 0 ? total : null;
    }

    function getTotalTime(recipe) {
        const prepMins = parseTimeToMinutes(recipe.prepTime) || 0;
        const cookMins = parseTimeToMinutes(recipe.cookTime) || 0;
        return prepMins + cookMins;
    }

    // ============================================
    // Rendering Functions
    // ============================================

    function renderRecipes() {
        // Close any open card menus before rebuilding DOM (dropdown may be in body)
        closeAllCardMenus();
        const recipes = getRecipes();
        let filtered = [...recipes].sort(SORT_ORDERS[currentSort]);

        // Get the suggested folder ID
        const suggestedFolder = getFolders().find(f => f.name === SUGGESTED_FOLDER_NAME);
        const suggestedFolderId = suggestedFolder ? suggestedFolder.id : null;
        const isViewingSuggestions = currentFilter === `folder:${suggestedFolderId}`;

        // For Ivy, exclude suggested recipes from "all", "recent", "favorites" views
        // (They should only appear in the Suggested Recipes folder or when explicitly viewing it)
        if (isIvy && suggestedFolderId && !isViewingSuggestions) {
            filtered = filtered.filter(r => {
                // Exclude if the recipe is in the suggested folder AND is still marked as a suggestion
                if (r.isSuggestion && r.folders && r.folders.includes(suggestedFolderId)) {
                    return false;
                }
                return true;
            });
        }

        if (currentFilter === 'recent') {
            const oneWeekAgo = new Date();
            oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
            filtered = filtered.filter(r => new Date(r.createdAt) >= oneWeekAgo);
        } else if (currentFilter === 'favorites') {
            filtered = filtered.filter(r => r.favorite);
        } else if (currentFilter.startsWith('folder:')) {
            const folderId = currentFilter.replace('folder:', '');
            filtered = filtered.filter(r => r.folders && r.folders.includes(folderId));
        } else if (currentFilter.startsWith('mealplan:')) {
            const planId = currentFilter.replace('mealplan:', '');
            const plans = getMealPlans();
            const plan = plans.find(p => p.id === planId);
            if (plan) {
                // Get all recipe IDs from all days
                const recipeIds = new Set();
                Object.values(plan.days).forEach(dayRecipes => {
                    dayRecipes.forEach(id => recipeIds.add(id));
                });
                filtered = filtered.filter(r => recipeIds.has(r.id));
            }
        } else if (currentFilter !== 'all') {
            filtered = filtered.filter(r =>
                r.tags && r.tags.some(t =>
                    t.toLowerCase() === currentFilter.toLowerCase()
                )
            );
        }

        if (currentSearch) {
            const searchTerms = currentSearch.toLowerCase().split(/\s+/).filter(Boolean);
            filtered = filtered.filter(r => {
                const searchableText = [
                    r.title,
                    r.ingredients,
                    r.instructions,
                    r.notes,
                    r.source,
                    ...(r.tags || [])
                ].filter(Boolean).join(' ').toLowerCase();

                // Match only if ALL search terms are found (AND logic)
                return searchTerms.every(term => searchableText.includes(term));
            });
        }

        // Apply time filter
        if (currentTimeFilter !== 'all') {
            const maxMinutes = parseInt(currentTimeFilter, 10);
            filtered = filtered.filter(r => {
                const totalTime = getTotalTime(r);
                // Include recipes with time info that's under the limit
                // Also include recipes without time info if they have at least one time field
                if (totalTime === 0) {
                    // No time info - exclude from time-filtered results
                    return false;
                }
                return totalTime <= maxMinutes;
            });
        }

        elements.countAll.textContent = recipes.length;

        // Update sidebar counters for Recently Added and Favorites (use ALL recipes, not filtered)
        const allRecipes = getRecipes();
        const oneWeekAgo = new Date();
        oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
        const recentCount = allRecipes.filter(r => {
            if (!r.createdAt) return false;
            const created = new Date(r.createdAt);
            return !isNaN(created.getTime()) && created >= oneWeekAgo;
        }).length;
        const favoritesCount = allRecipes.filter(r => r.favorite).length;
        if (elements.countRecent) elements.countRecent.textContent = recentCount;
        if (elements.countFavorites) elements.countFavorites.textContent = favoritesCount;

        let titleText = 'All Recipes';
        if (currentFilter === 'recent') {
            titleText = 'Recently Added';
        } else if (currentFilter === 'favorites') {
            titleText = 'Favorites';
        } else if (currentFilter.startsWith('folder:')) {
            const folderId = currentFilter.replace('folder:', '');
            const folder = getFolders().find(f => f.id === folderId);
            titleText = folder ? folder.name : 'Folder';
        } else if (currentFilter.startsWith('mealplan:')) {
            const planId = currentFilter.replace('mealplan:', '');
            const plan = getMealPlans().find(p => p.id === planId);
            titleText = plan ? plan.name : 'Meal Plan';
        } else if (currentFilter !== 'all') {
            titleText = currentFilter;
        }
        elements.contentTitle.textContent = titleText;
        elements.recipeCount.textContent = `${filtered.length} recipe${filtered.length !== 1 ? 's' : ''}`;

        // Show/hide meal plan actions (only for Ivy when viewing a meal plan)
        const isViewingMealPlan = currentFilter.startsWith('mealplan:');
        document.getElementById('sort-container').hidden = isViewingMealPlan; // those are in day order
        if (elements.mealPlanActions) {
            elements.mealPlanActions.hidden = !isViewingMealPlan || !isIvy;
        }

        elements.recipeGrid.innerHTML = '';
        elements.emptyState.hidden = true;
        elements.noResults.hidden = true;

        // If viewing a meal plan, render weekly view
        if (isViewingMealPlan) {
            const planId = currentFilter.replace('mealplan:', '');
            const plan = getMealPlans().find(p => p.id === planId);
            if (plan) {
                elements.recipeGrid.innerHTML = renderMealPlanWeeklyView(plan);
                elements.recipeGrid.classList.remove('bulk-select-mode');
                // Re-apply current view mode (list or grid)
                elements.recipeGrid.classList.toggle('list-view', currentViewMode === 'list');

                // Set up click handlers for recipe cards in weekly view
                elements.recipeGrid.querySelectorAll('.meal-plan-recipe-card').forEach(item => {
                    item.addEventListener('click', (e) => {
                        if (!e.target.closest('.meal-plan-recipe-card-remove')) {
                            const recipeId = item.dataset.recipeId;
                            const recipe = getRecipeById(recipeId);
                            if (recipe) {
                                // Allow ctrl+click, cmd+click to open in new tab
                                if (e.ctrlKey || e.metaKey) {
                                    const recipeUrl = `${window.location.pathname}?recipe=${recipeId}`;
                                    window.open(recipeUrl, '_blank');
                                } else {
                                    openViewModal(recipeId);
                                }
                            }
                        }
                    });
                    // Middle-click to open in new tab
                    item.addEventListener('auxclick', (e) => {
                        if (e.button === 1 && !e.target.closest('.meal-plan-recipe-card-remove')) {
                            e.preventDefault();
                            const recipeId = item.dataset.recipeId;
                            const recipeUrl = `${window.location.pathname}?recipe=${recipeId}`;
                            window.open(recipeUrl, '_blank');
                        }
                    });
                });

                // Set up remove handlers
                elements.recipeGrid.querySelectorAll('.meal-plan-recipe-card-remove').forEach(btn => {
                    btn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const recipeId = btn.dataset.recipeId;
                        const day = btn.dataset.day;
                        if (removeRecipeFromMealPlan(planId, day, recipeId)) {
                            renderRecipes();
                            showToast('Recipe removed from this day');
                        }
                    });
                });

                // Set up "Add Recipe" button handlers per day
                elements.recipeGrid.querySelectorAll('.meal-plan-add-recipe-btn').forEach(btn => {
                    btn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        openRecipePicker(btn.dataset.planId, btn.dataset.day);
                    });
                });

                return;
            }
        }


        // Apply view mode class
        elements.recipeGrid.classList.toggle('list-view', currentViewMode === 'list');

        // Apply bulk select mode class
        elements.recipeGrid.classList.toggle('bulk-select-mode', bulkSelectMode);

        if (recipes.length === 0) {
            if (useCloud && !cloudSettled) {
                elements.recipeGrid.innerHTML = '<div class="loading-indicator">Loading recipes...</div>';
            } else {
                elements.emptyState.hidden = false;
            }
            return;
        }

        if (filtered.length === 0) {
            elements.noResults.hidden = false;
            return;
        }

        filtered.forEach(recipe => {
            elements.recipeGrid.appendChild(createRecipeCard(recipe));
        });

        // Update bulk selection UI
        updateBulkSelectionUI();
    }

    function createRecipeCard(recipe) {
        const card = document.createElement('article');
        card.className = 'recipe-card';
        card.dataset.id = recipe.id;

        // Recipe URL for new tab opening
        const recipeUrl = `${window.location.pathname}?recipe=${recipe.id}`;

        let sourceName = '';
        if (recipe.source) {
            sourceName = getSourceName(recipe.source);
        }

        // Filter out Suggested Recipes folder - Ivy shouldn't manually add recipes there
        const folders = getFolders().filter(f => f.name !== SUGGESTED_FOLDER_NAME);
        const recipeFolders = recipe.folders || [];
        const folderOptions = folders.map(f => {
            const isInFolder = recipeFolders.includes(f.id);
            return `
            <button class="card-dropdown-item ${isInFolder ? 'in-folder' : ''}" data-action="toggle-folder" data-folder-id="${f.id}">
                <svg viewBox="0 0 24 24" fill="${isInFolder ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                </svg>
                ${escapeHtml(f.name)}
                ${isInFolder ? '<svg class="check-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>' : ''}
            </button>
        `}).join('');

        const isFavorite = recipe.favorite ? 'active' : '';
        const canEdit = isIvy;

        // Build menu items based on permissions
        let menuItems = '';
        if (canEdit) {
            menuItems += `
                <button class="card-dropdown-item" data-action="edit">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                    </svg>
                    Edit
                </button>
            `;
            if (folders.length > 0) menuItems += `<div class="card-dropdown-divider"></div>`;
            menuItems += folderOptions;
            menuItems += `
                <button class="card-dropdown-item" data-action="new-folder">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                        <line x1="12" y1="11" x2="12" y2="17"></line>
                        <line x1="9" y1="14" x2="15" y2="14"></line>
                    </svg>
                    Add to new folder...
                </button>
                <div class="card-dropdown-divider"></div>
                ${generateMealPlanSubmenu(recipe.id)}
                <div class="card-dropdown-divider"></div>
                <button class="card-dropdown-item" data-action="delete" style="color: var(--color-danger);">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="3 6 5 6 21 6"></polyline>
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                    </svg>
                    Delete
                </button>
            `;
        }

        const isSelected = selectedRecipes.has(recipe.id);
        const checkboxHtml = `
            <div class="recipe-card-checkbox ${isSelected ? 'checked' : ''}" data-action="toggle-select" title="Select recipe">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
                    <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
            </div>
        `;

        const overlayButtons = `
            ${checkboxHtml}
            <div class="card-overlay-buttons">
                ${canEdit ? `
                <button class="card-btn card-btn-favorite ${isFavorite}" data-action="favorite" title="Favorite">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="${recipe.favorite ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
                        <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
                    </svg>
                </button>
                ` : ''}
                ${canEdit ? `
                <div class="card-menu-container">
                    <button class="card-btn card-btn-menu" data-action="toggle-menu" title="More options">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <circle cx="12" cy="5" r="2"></circle>
                            <circle cx="12" cy="12" r="2"></circle>
                            <circle cx="12" cy="19" r="2"></circle>
                        </svg>
                    </button>
                    <div class="card-dropdown" hidden>
                        ${menuItems}
                    </div>
                </div>
                ` : ''}
            </div>
        `;

        let imageHtml;
        if (recipe.image) {
            imageHtml = `
                <div class="recipe-card-image-container">
                    <img src="${escapeHtml(recipe.image)}" alt="${escapeHtml(recipe.title)}" class="recipe-card-image" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
                    <div class="recipe-card-placeholder" style="display:none">
                        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                            <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path>
                        </svg>
                    </div>
                    ${overlayButtons}
                    ${sourceName ? `<div class="card-source">${escapeHtml(sourceName)}</div>` : ''}
                </div>`;
        } else {
            imageHtml = `
                <div class="recipe-card-image-container">
                    <div class="recipe-card-placeholder">
                        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                            <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path>
                        </svg>
                    </div>
                    ${overlayButtons}
                    ${sourceName ? `<div class="card-source">${escapeHtml(sourceName)}</div>` : ''}
                </div>`;
        }

        const metaParts = [];
        if (recipe.prepTime || recipe.cookTime) {
            const time = [recipe.prepTime, recipe.cookTime].filter(Boolean).join(' + ');
            metaParts.push(`<span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>${escapeHtml(time)}</span>`);
        }
        if (recipe.servings) {
            metaParts.push(`<span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle></svg>${escapeHtml(recipe.servings)}</span>`);
        }

        const tags = recipe.tags || [];
        const maxVisibleTags = 2;
        const visibleTags = tags.slice(0, maxVisibleTags);
        const hiddenTags = tags.slice(maxVisibleTags);
        let tagsHtml = '';
        if (tags.length > 0) {
            tagsHtml = `<div class="recipe-card-tags">
                ${visibleTags.map(t => `<span class="recipe-card-tag">${escapeHtml(t)}</span>`).join('')}
                ${hiddenTags.length > 0 ? `<span class="recipe-card-tag more-tags" data-action="show-more-tags" title="${hiddenTags.map(t => escapeHtml(t)).join(', ')}">+${hiddenTags.length} more</span>` : ''}
            </div>`;
        }

        card.innerHTML = `
            <a href="${recipeUrl}" class="recipe-card-link" data-recipe-link>
                ${imageHtml}
                <div class="recipe-card-content">
                    <h3 class="recipe-card-title">${escapeHtml(recipe.title)}</h3>
                    ${metaParts.length ? `<div class="recipe-card-meta">${metaParts.join('')}</div>` : ''}
                    ${tagsHtml}
                </div>
            </a>
        `;

        card.addEventListener('click', async (e) => {
            const btn = e.target.closest('[data-action]');
            const link = e.target.closest('[data-recipe-link]');
            const recipeId = recipe.id;

            // Allow ctrl+click, cmd+click, middle-click to open in new tab natively
            if (link && (e.ctrlKey || e.metaKey || e.button === 1)) {
                return; // Let the browser handle it naturally
            }

            if (btn) {
                e.stopPropagation();
                e.preventDefault();
                const action = btn.dataset.action;

                if (action === 'favorite') {
                    toggleFavorite(recipeId);
                } else if (action === 'toggle-menu') {
                    toggleCardMenu(card, recipeId);
                } else if (action === 'toggle-select') {
                    toggleRecipeSelection(recipeId, card);
                } else if (action === 'show-more-tags') {
                    const currentRecipe = getRecipeById(recipeId);
                    if (!currentRecipe) return;
                    const tagsContainer = btn.closest('.recipe-card-tags');
                    const allTags = currentRecipe.tags || [];
                    tagsContainer.innerHTML = allTags.map(t => `<span class="recipe-card-tag">${escapeHtml(t)}</span>`).join('');
                } else {
                    await handleCardDropdownAction(action, btn, recipeId);
                }
            } else {
                // In bulk select mode, clicking anywhere toggles selection
                if (bulkSelectMode) {
                    e.preventDefault();
                    toggleRecipeSelection(recipeId, card);
                    return;
                }
                // Normal click opens modal, prevent link navigation
                e.preventDefault();
                openViewModal(recipeId);
            }
        });

        return card;
    }

    // Shared handler for card dropdown actions (used by both card clicks and body-mounted dropdown)
    async function handleCardDropdownAction(action, btn, recipeId) {
        if (action === 'edit') {
            closeAllCardMenus();
            openEditModal(recipeId);
        } else if (action === 'delete') {
            closeAllCardMenus();
            if (confirm('Are you sure you want to delete this recipe?')) {
                deleteRecipeById(recipeId);
                renderRecipes();
                renderTagsFilter();
                renderFolders();
            }
        } else if (action === 'toggle-folder') {
            closeAllCardMenus();
            const folderId = btn.dataset.folderId;
            const currentRecipe = getRecipeById(recipeId);
            if (!currentRecipe) return;
            const isInFolder = currentRecipe.folders && currentRecipe.folders.includes(folderId);
            if (isInFolder) {
                removeRecipeFromFolder(recipeId, folderId);
                showToast('Removed from folder');
            } else {
                addRecipeToFolder(recipeId, folderId);
                showToast('Added to folder');
            }
            renderRecipes();
            renderFolders();
        } else if (action === 'new-folder') {
            closeAllCardMenus();
            const folderName = prompt('Enter folder name:');
            if (folderName && folderName.trim()) {
                const folder = addFolder(folderName.trim());
                if (folder) {
                    addRecipeToFolder(recipeId, folder.id);
                    renderFolders();
                    renderRecipes();
                    showToast(`Added to "${folder.name}"`);
                } else {
                    showToast('Folder already exists');
                }
            }
        } else if (action === 'toggle-meal-plans') {
            toggleCardMealPlans(btn);
        } else if (action === 'add-to-day') {
            const planId = btn.dataset.planId;
            const day = btn.dataset.day;
            if (addRecipeToMealPlan(recipeId, planId, day)) {
                const plan = getMealPlans().find(p => p.id === planId);
                const dayName = day.charAt(0).toUpperCase() + day.slice(1);
                showToast(`Added to ${plan?.name || 'meal plan'} (${dayName})`);
            }
            closeAllCardMenus();
        } else if (action === 'create-meal-plan') {
            closeAllCardMenus();
            const planName = prompt('Enter meal plan name (e.g., "Week of Jan 15"):');
            if (planName && planName.trim()) {
                const plan = await addMealPlan(planName.trim());
                if (plan) {
                    renderMealPlans();
                    showToast(`Created "${plan.name}" - click menu again to add recipe`);
                } else {
                    showToast('Meal plan with that name already exists');
                }
            }
        }
    }

    function toggleCardMealPlans(header, expand = header.getAttribute('aria-expanded') !== 'true') {
        header.setAttribute('aria-expanded', String(expand));
        header.nextElementSibling.hidden = !expand;

        // Keep the taller menu on screen
        const dropdown = header.closest('.card-dropdown');
        const rect = dropdown.getBoundingClientRect();
        if (expand && rect.bottom > window.innerHeight - 8) {
            dropdown.style.top = Math.max(8, window.innerHeight - rect.height - 8) + 'px';
        }
    }

    function toggleCardMenu(card, recipeId) {
        const dropdown = card.querySelector('.card-dropdown');
        const wasOpen = openCardMenu && openCardMenu._dropdown === dropdown;
        closeAllCardMenus();
        if (!wasOpen) {
            dropdown.hidden = false;
            // Store original parent so we can return it later
            dropdown._originalParent = dropdown.parentNode;
            // Move dropdown to body to escape all overflow/transform clipping
            document.body.appendChild(dropdown);
            openCardMenu = { _dropdown: dropdown, _recipeId: recipeId };
            // Position with fixed positioning
            const btn = card.querySelector('.card-btn-menu');
            if (btn) {
                const rect = btn.getBoundingClientRect();
                dropdown.style.position = 'fixed';
                dropdown.style.top = (rect.bottom + 4) + 'px';
                dropdown.style.right = (window.innerWidth - rect.right) + 'px';
                dropdown.style.left = 'auto';
                dropdown.style.zIndex = '10000';
                // If dropdown would go below viewport, flip it above
                requestAnimationFrame(() => {
                    const dropRect = dropdown.getBoundingClientRect();
                    if (dropRect.bottom > window.innerHeight - 8) {
                        dropdown.style.top = Math.max(8, rect.top - dropRect.height - 4) + 'px';
                    }
                });
            }
        }
    }

    function closeAllCardMenus() {
        if (openCardMenu && openCardMenu._dropdown) {
            const d = openCardMenu._dropdown;
            // Meal plans start collapsed each time the menu opens
            const mealPlanHeader = d.querySelector('.card-meal-plan-header');
            if (mealPlanHeader) toggleCardMealPlans(mealPlanHeader, false);
            d.hidden = true;
            d.style.position = '';
            d.style.top = '';
            d.style.right = '';
            d.style.left = '';
            d.style.zIndex = '';
            // Move dropdown back to its original parent
            if (d._originalParent) {
                d._originalParent.appendChild(d);
                delete d._originalParent;
            }
        }
        openCardMenu = null;
    }

    function getSourceName(url) {
        try {
            // Check if it's a URL
            if (!url.startsWith('http')) {
                return url; // Return as-is if not a URL (e.g., "NYT Cooking")
            }
            const hostname = new URL(url).hostname.replace('www.', '');
            const siteNames = {
                'cooking.nytimes.com': 'NYT Cooking',
                'nytimes.com': 'New York Times',
                'seriouseats.com': 'Serious Eats',
                'bonappetit.com': 'Bon Appetit',
                'allrecipes.com': 'Allrecipes',
                'epicurious.com': 'Epicurious',
                'foodnetwork.com': 'Food Network',
                'food52.com': 'Food52',
                'simplyrecipes.com': 'Simply Recipes',
                'budgetbytes.com': 'Budget Bytes',
                'minimalistbaker.com': 'Minimalist Baker',
                'halfbakedharvest.com': 'Half Baked Harvest',
                'smittenkitchen.com': 'Smitten Kitchen',
                'thekitchn.com': 'The Kitchn',
                'delish.com': 'Delish',
                'tasty.co': 'Tasty',
                'eatingwell.com': 'EatingWell'
            };
            return siteNames[hostname] || hostname.split('.')[0].charAt(0).toUpperCase() + hostname.split('.')[0].slice(1);
        } catch {
            return url;
        }
    }

    function toggleFavorite(id) {
        if (!isIvy) return;
        const recipes = getRecipes();
        const recipe = recipes.find(r => r.id === id);
        if (recipe) {
            recipe.favorite = !recipe.favorite;
            recipe.updatedAt = new Date().toISOString();
            saveRecipes(recipes);
            renderRecipes();
            showToast(recipe.favorite ? 'Added to favorites!' : 'Removed from favorites');
        }
    }

    let showAllCategories = false;

    function renderTagsFilter() {
        const tags = getAllTags();
        const maxVisible = showAllCategories ? tags.length : 8;
        const displayTags = tags.slice(0, maxVisible);
        const hasMore = tags.length > 8;

        let html = displayTags.map(tag => `
            <button class="sidebar-item ${currentFilter === tag ? 'active' : ''}" data-filter="${escapeHtml(tag)}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path>
                    <line x1="7" y1="7" x2="7.01" y2="7"></line>
                </svg>
                ${escapeHtml(tag)}
            </button>
        `).join('');

        if (hasMore) {
            if (showAllCategories) {
                html += `
                    <button class="sidebar-item sidebar-item-toggle" id="btn-toggle-categories">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="18 15 12 9 6 15"></polyline>
                        </svg>
                        Less
                    </button>
                `;
            } else {
                html += `
                    <button class="sidebar-item sidebar-item-toggle" id="btn-toggle-categories">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="6 9 12 15 18 9"></polyline>
                        </svg>
                        More
                    </button>
                `;
            }
        }

        elements.sidebarTags.innerHTML = html;

        // Add event listener for more button
        const toggleBtn = document.getElementById('btn-toggle-categories');
        if (toggleBtn) {
            toggleBtn.addEventListener('click', () => {
                showAllCategories = !showAllCategories;
                renderTagsFilter();
            });
        }

        updateSidebarActiveState();
    }

    function renderFolders() {
        const folders = getFolders();
        const recipes = getRecipes();

        if (!elements.sidebarFolders) return;

        // Separate suggested folder from regular folders
        const suggestedFolder = folders.find(f => f.name === SUGGESTED_FOLDER_NAME);
        const regularFolders = folders.filter(f => f.name !== SUGGESTED_FOLDER_NAME);

        let html = '';

        // Render regular folders first
        html += regularFolders.map(folder => {
            const count = recipes.filter(r => r.folders && r.folders.includes(folder.id)).length;
            const isActive = currentFilter === `folder:${folder.id}`;
            const canDelete = isIvy; // Only Ivy can delete folders
            return `
                <div class="sidebar-folder-item ${isActive ? 'active' : ''}">
                    <button class="sidebar-item" data-filter="folder:${folder.id}">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                        </svg>
                        ${escapeHtml(folder.name)}
                        <span class="sidebar-item-count">${count}</span>
                    </button>
                    ${canDelete ? `
                    <button class="sidebar-folder-delete" data-folder-id="${folder.id}" title="Delete folder">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M18 6 6 18M6 6l12 12"></path>
                        </svg>
                    </button>
                    ` : ''}
                </div>
            `;
        }).join('');

        // Render suggested folder (only visible to Ivy, with special styling)
        if (suggestedFolder && isIvy) {
            const count = recipes.filter(r => r.folders && r.folders.includes(suggestedFolder.id)).length;
            const isActive = currentFilter === `folder:${suggestedFolder.id}`;
            if (count > 0) {
                html += `
                    <div class="sidebar-folder-item sidebar-folder-suggested ${isActive ? 'active' : ''}">
                        <button class="sidebar-item" data-filter="folder:${suggestedFolder.id}">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
                            </svg>
                            ${escapeHtml(suggestedFolder.name)}
                            <span class="sidebar-item-count sidebar-item-count-new">${count}</span>
                        </button>
                    </div>
                `;
            }
        }

        elements.sidebarFolders.innerHTML = html;
    }

    function deleteFolder(folderId) {
        const recipes = getRecipes();
        recipes.forEach(recipe => {
            if (recipe.folders && recipe.folders.includes(folderId)) {
                recipe.folders = recipe.folders.filter(f => f !== folderId);
            }
        });
        saveRecipes(recipes);

        const folders = getFolders().filter(f => f.id !== folderId);
        saveFolders(folders);

        if (currentFilter === `folder:${folderId}`) {
            handleSidebarFilter('all');
        }

        renderFolders();
        renderRecipes();
    }

    function populateViewFolderList() {
        if (!elements.viewFolderList || !currentViewingRecipe) return;

        // Filter out Suggested Recipes folder - Ivy shouldn't manually add recipes there
        const folders = getFolders().filter(f => f.name !== SUGGESTED_FOLDER_NAME);
        const recipeFolders = currentViewingRecipe.folders || [];

        elements.viewFolderList.innerHTML = folders.map(folder => {
            const isInFolder = recipeFolders.includes(folder.id);
            return `
                <button class="view-folder-item ${isInFolder ? 'in-folder' : ''}" data-folder-id="${folder.id}">
                    <svg viewBox="0 0 24 24" fill="${isInFolder ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                    </svg>
                    ${escapeHtml(folder.name)}
                </button>
            `;
        }).join('');

        if (folders.length === 0) {
            elements.viewFolderList.innerHTML = '<p style="padding: 0.5rem 0.75rem; color: var(--color-text-muted); font-size: 0.875rem;">No folders yet</p>';
        }
    }

    function updateSidebarActiveState() {
        document.querySelectorAll('.sidebar-item[data-filter]').forEach(item => {
            const filter = item.dataset.filter;
            item.classList.toggle('active', filter === currentFilter);
        });
    }

    // ============================================
    // Modal Functions
    // ============================================

    function openAddModal(showUrl = true) {
        elements.modalTitle.textContent = isIvy ? 'Add Recipe' : 'Suggest Recipe';
        elements.recipeForm.reset();
        document.getElementById('recipe-id').value = '';
        document.getElementById('recipe-photos').value = '[]';
        elements.imagePreview.hidden = true;

        // Reset cookbook mode
        isCookbookMode = false;
        elements.recipePhotosSection.hidden = true;
        elements.recipePhotosPreview.innerHTML = '';
        elements.ingredientsOptional.hidden = true;
        elements.instructionsOptional.hidden = true;

        // Remove required from ingredients/instructions
        document.getElementById('recipe-ingredients').removeAttribute('required');
        document.getElementById('recipe-instructions').removeAttribute('required');

        // Show/hide suggester name section for non-Ivy users
        const suggesterSection = document.getElementById('suggester-section');
        if (suggesterSection) {
            suggesterSection.hidden = isIvy;
        }

        hidePasteImport();

        // Show/hide URL section
        if (showUrl) {
            elements.urlImportSection.hidden = false;
            elements.urlDivider.hidden = false;
        } else {
            elements.urlImportSection.hidden = true;
            elements.urlDivider.hidden = true;
        }

        openModal(elements.modalRecipe);
        if (showUrl) {
            elements.recipeFetchUrl.focus();
        } else {
            document.getElementById('recipe-title').focus();
        }
    }

    function openEditModal(id) {
        const recipe = getRecipeById(id);
        if (!recipe) return;

        elements.modalTitle.textContent = 'Edit Recipe';
        document.getElementById('recipe-id').value = recipe.id;
        document.getElementById('recipe-title').value = recipe.title || '';
        document.getElementById('recipe-image').value = recipe.image || '';
        document.getElementById('recipe-servings').value = recipe.servings || '';
        document.getElementById('recipe-prep-time').value = recipe.prepTime || '';
        document.getElementById('recipe-cook-time').value = recipe.cookTime || '';
        document.getElementById('recipe-tags').value = (recipe.tags || []).join(', ');
        document.getElementById('recipe-ingredients').value = recipe.ingredients || '';
        document.getElementById('recipe-instructions').value = recipe.instructions || '';
        document.getElementById('recipe-notes').value = recipe.notes || '';
        document.getElementById('recipe-source').value = recipe.source || '';
        // Use url field, or fallback to source if it's a URL (backward compatibility)
        document.getElementById('recipe-url').value = recipe.url || (recipe.source && recipe.source.startsWith('http') ? recipe.source : '');
        document.getElementById('recipe-photos').value = JSON.stringify(recipe.photos || []);

        if (recipe.image) {
            elements.imagePreview.style.backgroundImage = `url(${recipe.image})`;
            elements.imagePreview.hidden = false;
        } else {
            elements.imagePreview.hidden = true;
        }

        // Hide URL section for editing
        elements.urlImportSection.hidden = true;
        elements.urlDivider.hidden = true;

        // Show recipe photos if available
        const photos = recipe.photos || [];
        if (photos.length > 0) {
            isCookbookMode = true;
            elements.recipePhotosSection.hidden = false;
            elements.recipePhotosPreview.innerHTML = photos.map(p =>
                `<img src="${escapeHtml(getPhotoUrl(p))}" alt="Recipe photo">`
            ).join('');
            elements.ingredientsOptional.hidden = false;
            elements.instructionsOptional.hidden = false;
        } else {
            isCookbookMode = false;
            elements.recipePhotosSection.hidden = true;
            elements.ingredientsOptional.hidden = true;
            elements.instructionsOptional.hidden = true;
        }

        // Remove required from ingredients/instructions
        document.getElementById('recipe-ingredients').removeAttribute('required');
        document.getElementById('recipe-instructions').removeAttribute('required');

        openModal(elements.modalRecipe);
    }

    function openViewModal(id) {
        const recipe = getRecipeById(id);
        if (!recipe) return;

        currentViewingRecipe = recipe;

        document.getElementById('view-title').textContent = recipe.title;

        // Show/hide edit and delete buttons based on permissions
        const editBtn = document.getElementById('btn-edit-recipe');
        const deleteBtn = document.getElementById('btn-delete-recipe');
        const folderBtn = document.getElementById('btn-add-to-folder');

        if (editBtn) editBtn.style.display = isIvy ? '' : 'none';
        if (deleteBtn) deleteBtn.style.display = isIvy ? '' : 'none';
        if (folderBtn) folderBtn.style.display = isIvy ? '' : 'none';

        // Show suggested by info if it's a suggestion
        const suggestionInfo = document.getElementById('view-suggestion-info');
        const suggestionActions = document.getElementById('view-suggestion-actions');

        if (suggestionInfo) {
            if (recipe.suggestedBy) {
                suggestionInfo.textContent = `Suggested by: ${recipe.suggestedBy}`;
                suggestionInfo.hidden = false;
            } else {
                suggestionInfo.hidden = true;
            }
        }

        // Show approve/dismiss buttons for suggestions (Ivy only)
        if (suggestionActions) {
            if (isIvy && recipe.isSuggestion) {
                suggestionActions.hidden = false;
            } else {
                suggestionActions.hidden = true;
            }
        }

        const viewImage = document.getElementById('view-image');
        if (recipe.image) {
            viewImage.style.backgroundImage = `url(${recipe.image})`;
            viewImage.hidden = false;
        } else {
            viewImage.hidden = true;
        }

        // Show recipe photos if available
        const photos = recipe.photos || [];
        if (photos.length > 0) {
            elements.viewPhotosSection.hidden = false;
            // Photos may be objects with dataUrl property or plain URLs (for backward compatibility)
            elements.viewPhotosGallery.innerHTML = photos.map((p, i) => {
                const photoUrl = typeof p === 'object' ? (p.dataUrl || p.storageUrl) : p;
                return `<div class="view-photo-item" data-index="${i}"><img src="${escapeHtml(photoUrl)}" alt="Recipe photo ${i + 1}"></div>`;
            }).join('');
        } else {
            elements.viewPhotosSection.hidden = true;
        }

        const metaParts = [];
        if (recipe.servings) metaParts.push(`<span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle></svg>Serves ${escapeHtml(recipe.servings)}</span>`);
        if (recipe.prepTime) metaParts.push(`<span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>Prep: ${escapeHtml(recipe.prepTime)}</span>`);
        if (recipe.cookTime) metaParts.push(`<span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>Cook: ${escapeHtml(recipe.cookTime)}</span>`);
        document.getElementById('view-meta').innerHTML = metaParts.join('');

        document.getElementById('view-tags').innerHTML = (recipe.tags || []).map(tag =>
            `<span class="view-tag">${escapeHtml(tag)}</span>`
        ).join('');

        // Ingredients
        const ingredients = (recipe.ingredients || '').split('\n').filter(Boolean);
        if (ingredients.length > 0) {
            elements.viewIngredientsSection.hidden = false;
            showChosenServings();
            renderViewIngredients();
        } else {
            elements.viewIngredientsSection.hidden = true;
        }

        // Instructions
        if (recipe.instructions) {
            elements.viewInstructionsSection.hidden = false;
            document.getElementById('view-instructions').textContent = recipe.instructions;
        } else {
            elements.viewInstructionsSection.hidden = true;
        }

        document.getElementById('btn-start-cooking').hidden = !canCook(recipe);

        const notesSection = document.getElementById('view-notes-section');
        if (recipe.notes) {
            document.getElementById('view-notes').textContent = recipe.notes;
            notesSection.hidden = false;
        } else {
            notesSection.hidden = true;
        }

        const sourceSection = document.getElementById('view-source-section');
        // Use url field, or fallback to source if it's a URL (backward compatibility)
        const recipeUrl = recipe.url || (recipe.source && recipe.source.startsWith('http') ? recipe.source : '');
        if (/^https?:\/\//i.test(recipeUrl)) {
            document.getElementById('view-source').href = recipeUrl;
            sourceSection.hidden = false;
        } else {
            sourceSection.hidden = true;
        }

        // Show upload section for Ivy only
        const uploadSection = document.getElementById('view-upload-section');
        if (uploadSection) {
            uploadSection.hidden = !isIvy;
            // Reset upload state
            const uploadPreviewContainer = document.getElementById('upload-preview-container');
            const setAsCoverLabel = document.getElementById('set-as-cover-label');
            if (uploadPreviewContainer) uploadPreviewContainer.hidden = true;
            if (setAsCoverLabel) setAsCoverLabel.hidden = true;
            const setAsCover = document.getElementById('set-as-cover');
            if (setAsCover) setAsCover.checked = false;
        }

        openModal(elements.modalView);
    }

    function setupBookmarklet() {
        const appUrl = window.location.href.split('?')[0].split('#')[0];
        // clipCurrentPage uses a named window 'ivys_recipes' so the same tab gets reused if already open
        const bookmarkletCode = 'javascript:' + encodeURIComponent(`(${clipCurrentPage})(${JSON.stringify(appUrl)})`);
        elements.bookmarkletDrag.href = bookmarkletCode;
    }

    function openModal(modal) {
        modal.hidden = false;
        document.body.style.overflow = 'hidden';

        const focusable = modal.querySelectorAll('button, input, textarea, select, a[href]');
        if (focusable.length) {
            focusable[0].focus();
        }
    }

    // ============================================
    // Cooking Mode
    // ============================================

    const COOKING_PROGRESS_KEY = 'ivys_cooking_progress';
    const COOKING_SIZE_KEY = 'ivys_cooking_text_size';
    const COOKING_NOW_KEY = 'ivys_cooking_now'; // sessionStorage: reopens cooking mode after a reload
    const COOKING_PROGRESS_MAX_AGE = 12 * 60 * 60 * 1000; // after this, start fresh

    let cookingRecipeId = null;
    let cookingWakeLock = null;

    // One entry per line; short lines ending in ":" are sub-headings
    function toCookingLines(text) {
        return (text || '').split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean)
            .map(line => ({ text: line, isHeading: line.length < 60 && line.endsWith(':') }));
    }

    function toCookingSteps(instructions) {
        let text = (instructions || '').trim();
        // Some sites give all the steps as one block of text
        if (!text.includes('\n')) {
            text = text.replace(/\s+(?=\d{1,2}[.)]\s+[A-Z])/g, '\n');
            if (!text.includes('\n') && text.length > 200) {
                text = text.replace(/([.!?])\s+(?=[A-Z])/g, '$1\n');
            }
        }
        return toCookingLines(text)
            .map(line => ({
                text: line.text.replace(/^(?:step\s+)?\d+\s*[.):]\s*/i, '').replace(/:+$/, ':'),
                isHeading: line.isHeading
            }))
            .filter(line => line.text && !/^(?:step\s+)?\d+$/i.test(line.text));
    }

    function readCookingProgress() {
        try {
            const all = JSON.parse(localStorage.getItem(COOKING_PROGRESS_KEY) || '{}');
            return Object.fromEntries(Object.entries(all)
                .filter(([, progress]) => Date.now() - progress.savedAt < COOKING_PROGRESS_MAX_AGE));
        } catch {
            return {};
        }
    }

    function saveCookingProgress() {
        const done = Array.from(elements.cookingMode.querySelectorAll('input:checked')).map(input => input.value);
        const all = readCookingProgress();
        if (done.length > 0) {
            all[cookingRecipeId] = { savedAt: Date.now(), done };
        } else {
            delete all[cookingRecipeId];
        }
        try {
            localStorage.setItem(COOKING_PROGRESS_KEY, JSON.stringify(all));
        } catch (e) {
            console.warn('Could not save cooking progress:', e);
        }
    }

    function renderCookingList(container, kind, lines, done) {
        let number = 0;
        container.innerHTML = lines.map(line => {
            if (line.isHeading) {
                number = 0;
                return `<h4>${escapeHtml(line.text.replace(/:$/, ''))}</h4>`;
            }
            number++;
            return `
                <label class="cooking-item">
                    <input type="checkbox">
                    <span>${kind === 'step' ? `<b>${number}.</b> ` : ''}${escapeHtml(line.text)}${renderIngredientNote(line)}</span>
                </label>`;
        }).join('');

        // The text is part of the value so ticks don't move to other lines if the recipe is edited
        const items = lines.filter(line => !line.isHeading);
        container.querySelectorAll('input').forEach((input, i) => {
            input.value = `${kind}:${i}:${items[i].key || items[i].text}`;
            input.checked = done.includes(input.value);
        });
    }

    function updateCookingProgress() {
        const counts = (container) => {
            const inputs = Array.from(container.querySelectorAll('input'));
            return inputs.length ? `${inputs.filter(input => input.checked).length}/${inputs.length}` : '';
        };
        document.getElementById('cooking-ingredients-count').textContent = counts(elements.cookingIngredients);
        document.getElementById('cooking-steps-count').textContent = counts(elements.cookingSteps);

        elements.cookingSteps.querySelectorAll('.current').forEach(item => item.classList.remove('current'));
        const next = elements.cookingSteps.querySelector('input:not(:checked)');
        if (next) next.closest('.cooking-item').classList.add('current');
        return next;
    }

    function setCookingTextSize(size) {
        const level = Math.min(3, Math.max(0, size));
        elements.cookingMode.dataset.textSize = level;
        document.getElementById('cooking-text-smaller').disabled = level === 0;
        document.getElementById('cooking-text-larger').disabled = level === 3;
        try {
            localStorage.setItem(COOKING_SIZE_KEY, String(level));
        } catch { /* the size just won't be remembered */ }
    }

    // On small screens only one of the two lists is shown at a time
    function showCookingTab(tab) {
        elements.cookingMode.dataset.tab = tab;
        elements.cookingMode.querySelectorAll('[data-cooking-tab]').forEach(btn => {
            btn.setAttribute('aria-pressed', String(btn.dataset.cookingTab === tab));
        });
    }

    async function keepScreenOn() {
        const status = document.getElementById('cooking-screen-status');
        if (cookingWakeLock && !cookingWakeLock.released) return;
        try {
            const lock = await navigator.wakeLock.request('screen');
            // Closed while waiting, or an overlapping request got there first
            if (!elements.cookingMode.open || (cookingWakeLock && !cookingWakeLock.released)) {
                lock.release();
                return;
            }
            cookingWakeLock = lock;
            status.textContent = 'Your screen will stay on';
        } catch {
            status.textContent = "This device won't let the app keep the screen on";
        }
    }

    function canCook(recipe) {
        return Boolean(recipe.ingredients || recipe.instructions || (recipe.photos || []).length);
    }

    function openCookingMode(recipe) {
        cookingRecipeId = recipe.id;
        try {
            sessionStorage.setItem(COOKING_NOW_KEY, recipe.id);
        } catch { /* it just won't reopen after a reload */ }

        const ingredients = getScaledLines(recipe);
        const steps = toCookingSteps(recipe.instructions);
        const progress = readCookingProgress()[recipe.id];
        const done = progress ? progress.done : [];

        document.getElementById('cooking-title').textContent = recipe.title;
        const { base, label, known } = parseServings(recipe.servings);
        const chosen = getChosenServings(recipe);
        const amount = Number(chosen.toFixed(2));
        document.getElementById('cooking-servings').textContent = chosen === base
            ? (recipe.servings ? `Serves ${recipe.servings}` : '')
            : `Amounts for ${amount} ${label}.${known ? ` Recipe: ${recipe.servings}.` : ''} Times and amounts in the steps aren't changed.`;
        renderCookingList(elements.cookingIngredients, 'ingredient', ingredients, done);
        renderCookingList(elements.cookingSteps, 'step', steps, done);

        // Cookbook recipes may only have photos of the page
        const photos = ingredients.length && steps.length ? [] : (recipe.photos || []);
        document.getElementById('cooking-photos').innerHTML = photos.map(photo =>
            `<img src="${escapeHtml(getPhotoUrl(photo))}" alt="Photo of the recipe">`).join('');

        document.getElementById('cooking-notes').hidden = !recipe.notes;
        document.getElementById('cooking-notes-text').textContent = recipe.notes || '';

        elements.cookingMode.classList.toggle('no-ingredients', ingredients.length === 0);
        elements.cookingMode.classList.toggle('no-steps', steps.length === 0 && photos.length === 0 && !recipe.notes);
        showCookingTab(ingredients.length === 0 || done.some(value => value.startsWith('step:')) ? 'steps' : 'ingredients');
        setCookingTextSize(parseInt(localStorage.getItem(COOKING_SIZE_KEY) || '1', 10) || 0);

        if (!elements.cookingMode.open) elements.cookingMode.showModal();
        elements.cookingMode.querySelectorAll('.cooking-column').forEach(column => { column.scrollTop = 0; });
        const next = updateCookingProgress();
        if (next && done.length > 0) next.closest('.cooking-item').scrollIntoView({ block: 'center' });
        keepScreenOn();
    }

    // Reopen cooking mode if the page reloaded (e.g. for an update) in the middle of cooking
    function resumeCookingMode() {
        let recipeId = null;
        try {
            recipeId = sessionStorage.getItem(COOKING_NOW_KEY);
        } catch { /* nothing to resume */ }
        if (!recipeId) return;

        const ready = getRecipeById(recipeId) ? Promise.resolve() : cloudReady;
        ready.then(() => {
            const recipe = getRecipeById(recipeId);
            if (!recipe) {
                sessionStorage.removeItem(COOKING_NOW_KEY);
                return;
            }
            if (!new URLSearchParams(window.location.search).has('recipe')) openViewModal(recipeId);
            openCookingMode(recipe);
        });
    }

    function setupCookingMode() {
        const dialog = elements.cookingMode;

        setupServingsAdjuster();
        document.getElementById('btn-start-cooking').addEventListener('click', () => {
            if (currentViewingRecipe) openCookingMode(currentViewingRecipe);
        });
        document.getElementById('cooking-close').addEventListener('click', () => dialog.close());
        dialog.addEventListener('close', () => {
            sessionStorage.removeItem(COOKING_NOW_KEY);
            if (cookingWakeLock) cookingWakeLock.release();
            cookingWakeLock = null;
        });

        dialog.addEventListener('change', (e) => {
            saveCookingProgress();
            const next = updateCookingProgress();
            if (next && e.target.checked && elements.cookingSteps.contains(e.target)) {
                next.closest('.cooking-item').scrollIntoView({ block: 'center', behavior: 'smooth' });
            }
        });
        document.getElementById('cooking-reset').addEventListener('click', () => {
            dialog.querySelectorAll('input:checked').forEach(input => { input.checked = false; });
            saveCookingProgress();
            updateCookingProgress();
        });

        const changeSize = (by) => setCookingTextSize(parseInt(dialog.dataset.textSize, 10) + by);
        document.getElementById('cooking-text-smaller').addEventListener('click', () => changeSize(-1));
        document.getElementById('cooking-text-larger').addEventListener('click', () => changeSize(1));
        dialog.querySelectorAll('[data-cooking-tab]').forEach(btn => {
            btn.addEventListener('click', () => showCookingTab(btn.dataset.cookingTab));
        });

        // The browser turns the screen lock off when the app is in the background
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && dialog.open) keepScreenOn();
        });
    }

    function closeModal(modal) {
        if (modal) {
            modal.hidden = true;
        }
        document.body.style.overflow = '';
        currentViewingRecipe = null;
    }

    function closeAllModals() {
        document.querySelectorAll('.modal').forEach(modal => {
            modal.hidden = true;
        });
        document.body.style.overflow = '';
        currentViewingRecipe = null;
    }

    // ============================================
    // Form Handling
    // ============================================

    async function handleFormSubmit(e) {
        e.preventDefault();

        const id = document.getElementById('recipe-id').value;
        const photos = JSON.parse(document.getElementById('recipe-photos').value || '[]');

        const recipe = {
            title: normalizeTitle(document.getElementById('recipe-title').value),
            image: document.getElementById('recipe-image').value.trim(),
            servings: document.getElementById('recipe-servings').value.trim(),
            prepTime: document.getElementById('recipe-prep-time').value.trim(),
            cookTime: document.getElementById('recipe-cook-time').value.trim(),
            tags: cleanTags(document.getElementById('recipe-tags').value
                .split(',')
                .map(t => t.trim())
                .filter(Boolean)),
            ingredients: document.getElementById('recipe-ingredients').value.trim(),
            instructions: document.getElementById('recipe-instructions').value.trim(),
            notes: document.getElementById('recipe-notes').value.trim(),
            source: document.getElementById('recipe-source').value.trim(),
            url: document.getElementById('recipe-url').value.trim(),
            photos: photos
        };

        // Check if recipe title is empty
        if (!recipe.title.trim()) {
            showToast('Please enter a recipe title');
            document.getElementById('recipe-title').focus();
            return;
        }

        // Handle non-Ivy user suggestions vs Ivy adding directly
        if (!isIvy && !id) {
            const suggesterName = document.getElementById('suggester-name')?.value?.trim() || 'Anonymous';
            recipe.suggestedBy = suggesterName;
            recipe.isSuggestion = true;

            // Add to suggested recipes folder
            await cloudReady; // so we don't create a second folder before the first has loaded
            const suggestedFolder = getOrCreateSuggestedFolder();
            recipe.folders = [suggestedFolder.id];
        } else if (isIvy) {
            // Explicitly clear suggestion flags when Ivy adds/edits a recipe
            // Set to false/null rather than delete, since updateRecipe merges with existing data
            recipe.isSuggestion = false;
            recipe.suggestedBy = null;
        }

        // Disable save button to prevent double submission
        const saveBtn = document.querySelector('#modal-recipe .btn-primary');
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving...';
        }

        // Wrap entire save process with global timeout to prevent infinite saving state
        const SAVE_TIMEOUT = 60000; // 60 seconds max for entire save
        let saveCompleted = false;

        const saveTimeoutId = setTimeout(() => {
            if (!saveCompleted) {
                console.error('Save operation timed out');
                showToast('Save timed out. Recipe saved locally.');
                if (saveBtn) {
                    saveBtn.disabled = false;
                    saveBtn.textContent = 'Save Recipe';
                }
                closeModal(elements.modalRecipe);
                renderRecipes();
            }
        }, SAVE_TIMEOUT);

        try {
            const recipeId = id || generateId();

            // Photos are already compressed, store them directly
            // No need to upload to Firebase Storage - they sync with recipe data

            if (id) {
                updateRecipe(id, recipe);
                // Toast will be shown by saveRecipes after cloud sync
            } else {
                const savedRecipe = addRecipe(recipe, true);
                if (savedRecipe) {
                    if (!isIvy) {
                        showToast('Recipe suggested! Ivy will review it.');
                    }
                    // For Ivy, toast will be shown after cloud sync completes
                } else {
                    showToast('Error: Could not save recipe. Storage may be full.');
                    if (saveBtn) {
                        saveBtn.disabled = false;
                        saveBtn.textContent = 'Save Recipe';
                    }
                    saveCompleted = true;
                    clearTimeout(saveTimeoutId);
                    return;
                }
            }

            closeModal(elements.modalRecipe);
            renderRecipes();
            renderTagsFilter();
            renderFolders();
        } catch (error) {
            console.error('Error saving recipe:', error);
            showToast('Error saving recipe. Try using smaller images.');
        } finally {
            saveCompleted = true;
            clearTimeout(saveTimeoutId);
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.textContent = 'Save Recipe';
            }
        }
    }

    function fillRecipeForm(recipe, url) {
        document.getElementById('recipe-title').value = normalizeTitle(recipe.title) || '';
        document.getElementById('recipe-image').value = recipe.image || '';
        document.getElementById('recipe-servings').value = recipe.servings || '';
        document.getElementById('recipe-prep-time').value = recipe.prepTime || '';
        document.getElementById('recipe-cook-time').value = recipe.cookTime || '';
        document.getElementById('recipe-tags').value = cleanTags(recipe.tags || []).join(', ');
        document.getElementById('recipe-ingredients').value = recipe.ingredients || '';
        document.getElementById('recipe-instructions').value = recipe.instructions || '';
        document.getElementById('recipe-source').value = recipe.source || '';
        document.getElementById('recipe-url').value = recipe.url || url || '';

        if (recipe.image) {
            elements.imagePreview.style.backgroundImage = `url(${recipe.image})`;
        }
        elements.imagePreview.hidden = !recipe.image;
    }

    function showPasteImport(message = '', url = '') {
        elements.pasteImportMessage.textContent = message;
        elements.pasteImportMessage.hidden = !message;
        const isLink = /^https?:\/\//i.test(url);
        elements.pasteImportLink.hidden = !isLink;
        if (isLink) elements.pasteImportLink.href = url;
        elements.pasteImport.open = true;
    }

    function hidePasteImport() {
        elements.pasteImport.open = false;
        elements.pasteImportMessage.hidden = true;
        elements.pasteImportLink.hidden = true;
        elements.pasteImportText.value = '';
    }

    function handlePasteImport(text, knownTitle = '') {
        if (!text.trim()) {
            showToast('Paste the recipe page first');
            return;
        }

        const url = elements.recipeFetchUrl.value.trim();
        const recipe = parsePastedRecipe(text, url, knownTitle);
        if (!hasRecipeContent(recipe)) {
            showPasteImport("Couldn't find ingredients or instructions in that text. Make sure you copied the whole page.", url);
            return;
        }

        fillRecipeForm(recipe, url);
        hidePasteImport();
        showToast('Recipe filled in! Review and save.');
    }

    // Open the add form with a recipe sent by the bookmarklet
    function checkClippedRecipe() {
        if (!window.location.hash.startsWith('#clip=')) return;
        const data = window.location.hash.slice('#clip='.length);
        window.history.replaceState({}, '', window.location.pathname);

        try {
            const recipe = parseClip(JSON.parse(decodeURIComponent(data)));
            openAddModal(true);
            elements.recipeFetchUrl.value = recipe.url;
            fillRecipeForm(recipe, recipe.url);
            if (hasRecipeContent(recipe)) {
                showToast('Recipe added to the form! Review and save.');
            } else {
                showPasteImport("Couldn't find a recipe on that page.", recipe.url);
            }
        } catch (error) {
            console.error('Could not read clipped recipe:', error);
            showToast("Couldn't read the recipe from that page");
        }
    }

    async function handleFetchUrl() {
        const url = elements.recipeFetchUrl.value.trim();
        if (!url) {
            showToast('Please enter a URL');
            return;
        }

        elements.btnFetchUrl.disabled = true;
        elements.btnFetchUrl.textContent = 'Fetching...';

        try {
            const recipe = await fetchRecipeFromUrl(url);

            fillRecipeForm(recipe, url);
            hidePasteImport();
            showToast('Recipe fetched! Review and save.');
        } catch (error) {
            document.getElementById('recipe-url').value = url;
            showPasteImport(`${error.message} Here's the quick way instead:`, url);
        } finally {
            elements.btnFetchUrl.disabled = false;
            elements.btnFetchUrl.textContent = 'Fetch';
        }
    }

    // ============================================
    // Search & Filter
    // ============================================

    function handleSearch(e) {
        currentSearch = e.target.value;
        renderRecipes();
    }

    function handleSidebarFilter(filter) {
        currentFilter = filter;
        updateSidebarActiveState();
        renderRecipes();
    }

    // ============================================
    // Import/Export
    // ============================================

    function exportRecipes() {
        const recipes = getRecipes();
        if (recipes.length === 0) {
            showToast('No recipes to export');
            return;
        }

        const data = JSON.stringify(recipes, null, 2);
        const blob = new Blob([data], { type: 'application/json' });
        const url = URL.createObjectURL(blob);

        const a = document.createElement('a');
        a.href = url;
        a.download = `ivys-recipes-${new Date().toISOString().split('T')[0]}.json`;
        a.click();

        URL.revokeObjectURL(url);
        showToast('Recipes exported!');
    }

    async function importRecipes(e) {
        const file = e.target.files[0];
        if (!file) return;

        const fileName = file.name.toLowerCase();

        try {
            let recipes = [];

            if (fileName.endsWith('.paprikarecipes')) {
                recipes = await importPaprikaFile(file);
            } else if (fileName.endsWith('.html') || fileName.endsWith('.htm')) {
                recipes = await importHtmlFile(file);
            } else {
                recipes = await importJsonFile(file);
            }

            if (recipes.length === 0) {
                showToast('No recipes found in file');
                return;
            }

            const existing = getRecipes();
            const existingTitles = new Set(existing.map(r => r.title.toLowerCase()));

            let added = 0;
            recipes.forEach(recipe => {
                if (!existingTitles.has(recipe.title.toLowerCase())) {
                    recipe.id = generateId();
                    recipe.createdAt = new Date().toISOString();
                    recipe.updatedAt = recipe.createdAt;
                    existing.unshift(recipe);
                    existingTitles.add(recipe.title.toLowerCase());
                    added++;
                }
            });

            saveRecipes(existing);
            renderRecipes();
            renderTagsFilter();
            showToast(`Imported ${added} recipe${added !== 1 ? 's' : ''}`);
        } catch (error) {
            showToast('Error importing: ' + error.message);
            console.error('Import error:', error);
        }

        e.target.value = '';
    }

    function importJsonFile(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (event) => {
                try {
                    const data = JSON.parse(event.target.result);
                    resolve(Array.isArray(data) ? data : [data]);
                } catch (e) {
                    reject(new Error('Invalid JSON file'));
                }
            };
            reader.onerror = () => reject(new Error('Failed to read file'));
            reader.readAsText(file);
        });
    }

    async function importPaprikaFile(file) {
        if (!window.JSZip) {
            await loadScript('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js');
        }
        if (!window.pako) {
            await loadScript('https://cdnjs.cloudflare.com/ajax/libs/pako/2.1.0/pako.min.js');
        }

        const arrayBuffer = await file.arrayBuffer();
        const zip = await window.JSZip.loadAsync(arrayBuffer);

        const recipes = [];
        const filePromises = [];

        zip.forEach((relativePath, zipEntry) => {
            if (!zipEntry.dir) {
                filePromises.push(
                    zipEntry.async('uint8array').then(data => {
                        try {
                            let content;
                            try {
                                const decompressed = window.pako.inflate(data);
                                content = new TextDecoder().decode(decompressed);
                            } catch {
                                content = new TextDecoder().decode(data);
                            }
                            const paprikaRecipe = JSON.parse(content);
                            recipes.push(convertPaprikaRecipe(paprikaRecipe));
                        } catch (e) {
                            console.warn('Failed to parse recipe:', relativePath, e.message);
                        }
                    })
                );
            }
        });

        await Promise.all(filePromises);
        return recipes;
    }

    function convertPaprikaRecipe(p) {
        let tags = [];
        if (p.categories) {
            if (Array.isArray(p.categories)) {
                tags = p.categories;
            } else {
                tags = String(p.categories).split(/[,;]/).map(t => t.trim());
            }
        }
        tags = tags.filter(Boolean).map(t =>
            t.split(' ').map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ')
        );

        return {
            title: p.name || 'Untitled Recipe',
            image: p.image_url || p.photo_url || p.photo || '',
            servings: p.servings || '',
            prepTime: p.prep_time || '',
            cookTime: p.cook_time || p.total_time || '',
            ingredients: p.ingredients || '',
            instructions: p.directions || p.instructions || '',
            notes: p.notes || '',
            source: p.source_url || p.source || '',
            tags: tags
        };
    }

    function importHtmlFile(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (event) => {
                try {
                    const parser = new DOMParser();
                    const doc = parser.parseFromString(event.target.result, 'text/html');

                    const recipes = [];
                    const recipeBlocks = doc.querySelectorAll('.recipe, [class*="recipe"]');

                    if (recipeBlocks.length > 0) {
                        recipeBlocks.forEach(block => {
                            const recipe = extractRecipeFromHtmlElement(block);
                            if (recipe.title) recipes.push(recipe);
                        });
                    } else {
                        const recipe = extractRecipeFromHtmlElement(doc.body);
                        if (recipe.title) recipes.push(recipe);
                    }

                    resolve(recipes);
                } catch (e) {
                    reject(new Error('Failed to parse HTML'));
                }
            };
            reader.onerror = () => reject(new Error('Failed to read file'));
            reader.readAsText(file);
        });
    }

    function extractRecipeFromHtmlElement(element) {
        const getText = (selectors) => {
            for (const sel of selectors) {
                const el = element.querySelector(sel);
                if (el) return el.textContent.trim();
            }
            return '';
        };

        return {
            title: getText(['h1', 'h2', '.title', '.recipe-title']),
            ingredients: getText(['.ingredients', '[class*="ingredient"]']),
            instructions: getText(['.directions', '.instructions']),
            notes: getText(['.notes', '[class*="note"]']),
            prepTime: getText(['.prep-time', '[class*="prep"]']),
            cookTime: getText(['.cook-time', '[class*="cook"]']),
            servings: getText(['.servings', '.yield']),
            source: '',
            image: '',
            tags: []
        };
    }

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.onload = resolve;
            script.onerror = reject;
            document.head.appendChild(script);
        });
    }

    async function importBulkUrls(urlText) {
        const urls = urlText.split('\n')
            .map(line => line.trim())
            .filter(line => line.startsWith('http'));

        if (urls.length === 0) {
            showToast('No valid URLs found');
            return;
        }

        const loadingEl = document.createElement('div');
        loadingEl.id = 'bulk-import-loading';
        loadingEl.innerHTML = `
            <div class="loading-overlay">
                <div class="loading-content">
                    <div class="loading-spinner"></div>
                    <p id="loading-status">Starting import...</p>
                    <p id="loading-progress">0 / ${urls.length}</p>
                    <p id="loading-success" style="color: #81b29a; font-size: 0.875rem;">0 added</p>
                </div>
            </div>
        `;
        document.body.appendChild(loadingEl);

        const statusEl = document.getElementById('loading-status');
        const progressEl = document.getElementById('loading-progress');
        const successEl = document.getElementById('loading-success');

        let successCount = 0;
        let skippedCount = 0;
        let failedUrls = [];
        const existing = getRecipes();
        const existingTitles = new Set(existing.map(r => r.title.toLowerCase()));

        for (let i = 0; i < urls.length; i++) {
            const url = urls[i];
            progressEl.textContent = `${i + 1} / ${urls.length}`;

            let hostname = 'unknown';
            try {
                hostname = new URL(url).hostname.replace('www.', '');
                statusEl.textContent = `Fetching from ${hostname}...`;
            } catch {
                statusEl.textContent = `Fetching recipe ${i + 1}...`;
            }

            try {
                const recipe = await fetchRecipeFromUrl(url);
                if (recipe.title && !existingTitles.has(recipe.title.toLowerCase())) {
                    recipe.id = generateId();
                    recipe.createdAt = new Date().toISOString();
                    recipe.updatedAt = recipe.createdAt;
                    existingTitles.add(recipe.title.toLowerCase());
                    successCount++;
                    successEl.textContent = `${successCount} added`;
                    statusEl.textContent = `Added: ${recipe.title.substring(0, 30)}${recipe.title.length > 30 ? '...' : ''}`;
                    saveRecipes([recipe, ...getRecipes()]);
                } else if (recipe.title) {
                    skippedCount++;
                    statusEl.textContent = `Skipped duplicate: ${recipe.title.substring(0, 25)}...`;
                } else {
                    failedUrls.push({ url, reason: 'No recipe data found' });
                    statusEl.textContent = `No recipe found on ${hostname}`;
                }
            } catch (e) {
                console.warn('Failed to fetch:', url, e.message);
                failedUrls.push({ url, reason: e.message });
                statusEl.textContent = `Failed: ${hostname}`;
            }

            await new Promise(r => setTimeout(r, 300));
        }

        statusEl.textContent = 'Import complete!';
        progressEl.textContent = `Done`;
        await new Promise(r => setTimeout(r, 1000));

        loadingEl.remove();

        renderRecipes();
        renderTagsFilter();

        let message = '';
        if (successCount > 0) {
            message = `Imported ${successCount} recipe${successCount !== 1 ? 's' : ''}`;
        }
        if (skippedCount > 0) {
            message += message ? `, ${skippedCount} skipped` : `${skippedCount} skipped`;
        }
        if (failedUrls.length > 0) {
            message += message ? `, ${failedUrls.length} failed` : `${failedUrls.length} failed`;
        }
        if (!message) {
            message = 'No recipes could be imported';
        }
        showToast(message);

        if (failedUrls.length > 0) {
            showFailedUrlsModal(failedUrls);
        }
    }

    function showFailedUrlsModal(failedUrls) {
        elements.failedUrlsList.innerHTML = failedUrls.map(({ url }) => {
            let hostname = 'unknown';
            try {
                hostname = new URL(url).hostname.replace('www.', '');
            } catch {}
            return `
                <div class="failed-url-item">
                    <a href="${escapeHtml(url)}" target="_blank" rel="noopener" title="${escapeHtml(url)}">${hostname}</a>
                    <div class="failed-url-actions">
                        <button class="btn btn-secondary" onclick="navigator.clipboard.writeText('${escapeHtml(url)}');this.textContent='Copied!'">Copy</button>
                        <button class="btn btn-primary" data-url="${escapeHtml(url)}" onclick="window.addManualRecipeFromUrl(this.dataset.url)">Add Manually</button>
                    </div>
                </div>
            `;
        }).join('');
        openModal(elements.modalFailedUrls);
    }

    window.addManualRecipeFromUrl = function(url) {
        closeModal(elements.modalFailedUrls);
        openAddModal(true);
        elements.recipeFetchUrl.value = url;
        document.getElementById('recipe-url').value = url;
        showPasteImport('', url);
    };

    // ============================================
    // Utility Functions
    // ============================================

    function escapeHtml(text) {
        if (!text) return '';
        // Quotes matter too: this is also used inside HTML attributes
        const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
        return String(text).replace(/[&<>"']/g, char => entities[char]);
    }

    // A background-image value that is safe to put inside a style="..." attribute
    function cssImage(url) {
        return escapeHtml(`url(${JSON.stringify(String(url))})`);
    }

    function capitalizeTag(tag) {
        if (!tag) return '';
        return tag.split(' ')
            .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
            .join(' ');
    }

    function normalizeTitle(title) {
        if (!title) return '';
        const smallWords = ['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'nor', 'of', 'on', 'or', 'so', 'the', 'to', 'up', 'yet', 'with'];
        const words = title.trim().split(/\s+/);
        return words.map((word, i) => {
            const lower = word.toLowerCase();
            if (i === 0 || i === words.length - 1) {
                return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
            }
            if (smallWords.includes(lower)) {
                return lower;
            }
            return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
        }).join(' ');
    }

    let toastTimer = null;

    function showToast(message) {
        elements.toastMessage.textContent = message;
        elements.toast.hidden = false;

        clearTimeout(toastTimer); // so an earlier message can't hide this one early
        toastTimer = setTimeout(() => {
            elements.toast.hidden = true;
        }, 3000);
    }

    /**
     * Compress an image file to a smaller size
     * Aggressively compresses large phone photos (iPhone, Pixel, etc.)
     * Target: ~50-100KB per image for reliable storage
     * @param {File|Blob} file - The image file to compress
     * @param {Object} options - Compression options
     * @param {number} options.maxWidth - Maximum width in pixels (default: 600)
     * @param {number} options.quality - JPEG quality 0-1 (default: 0.6)
     * @param {number} options.maxSizeKB - Max file size in KB (default: 100)
     * @returns {Promise<string>} - Compressed image as base64 data URL
     */
    function compressImage(file, options = {}) {
        const maxWidth = options.maxWidth || 600;
        const initialQuality = options.quality || 0.6;
        const maxSizeKB = options.maxSizeKB || 100;

        return new Promise((resolve, reject) => {
            const img = new Image();

            img.onload = () => {
                // Calculate new dimensions
                let width = img.width;
                let height = img.height;

                if (width > maxWidth) {
                    height = Math.round((height * maxWidth) / width);
                    width = maxWidth;
                }

                // Create canvas and draw
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);

                // Iteratively compress until under target size
                let quality = initialQuality;
                let compressedDataUrl = canvas.toDataURL('image/jpeg', quality);

                // Check size and re-compress if needed (base64 is ~33% larger than binary)
                let sizeKB = Math.round((compressedDataUrl.length * 0.75) / 1024);

                while (sizeKB > maxSizeKB && quality > 0.3) {
                    quality -= 0.1;
                    compressedDataUrl = canvas.toDataURL('image/jpeg', quality);
                    sizeKB = Math.round((compressedDataUrl.length * 0.75) / 1024);
                }

                // If still too large, reduce dimensions further
                if (sizeKB > maxSizeKB && width > 400) {
                    const smallerWidth = 400;
                    const smallerHeight = Math.round((height * smallerWidth) / width);
                    canvas.width = smallerWidth;
                    canvas.height = smallerHeight;
                    ctx.drawImage(img, 0, 0, smallerWidth, smallerHeight);
                    compressedDataUrl = canvas.toDataURL('image/jpeg', 0.5);
                }

                console.log(`Image compressed: ${sizeKB}KB, quality: ${quality.toFixed(1)}, ${width}x${height}`);
                resolve(compressedDataUrl);
            };

            img.onerror = () => {
                reject(new Error('Failed to load image'));
            };

            // Load image from file
            if (file instanceof File || file instanceof Blob) {
                const reader = new FileReader();
                reader.onload = (e) => {
                    img.src = e.target.result;
                };
                reader.onerror = () => reject(new Error('Failed to read file'));
                reader.readAsDataURL(file);
            } else if (typeof file === 'string') {
                // Already a data URL
                img.src = file;
            } else {
                reject(new Error('Invalid input: expected File, Blob, or data URL string'));
            }
        });
    }

    // ============================================
    // URL Parameters (for bookmarklet)
    // ============================================

    function checkUrlParams() {
        const params = new URLSearchParams(window.location.search);
        let url = params.get('url');
        const text = params.get('text');
        const action = params.get('action');
        const recipeId = params.get('recipe');

        if (!url && text) {
            const urlMatch = text.match(/https?:\/\/[^\s]+/);
            if (urlMatch) {
                url = urlMatch[0];
            }
        }

        // Open specific recipe in full-page mode
        if (recipeId) {
            // A shared link may point to a recipe this device hasn't downloaded yet
            const ready = getRecipeById(recipeId) ? Promise.resolve() : cloudReady;
            ready.then(() => setTimeout(() => openRecipeFullPage(recipeId), 100));
            return;
        }

        if (url) {
            window.history.replaceState({}, '', window.location.pathname);
            openAddModal(true);
            elements.recipeFetchUrl.value = url;
            handleFetchUrl();
        } else if (action === 'add') {
            window.history.replaceState({}, '', window.location.pathname);
            // Wait for auth check before opening modal
            setTimeout(() => {
                if (checkAuth()) {
                    openAddModal(true);
                }
            }, 100);
        }
    }

    // Open recipe in full-page mode (for new tab view)
    function openRecipeFullPage(recipeId) {
        const recipes = getRecipes();
        const recipe = recipes.find(r => r.id === recipeId);

        if (!recipe) {
            showToast('Recipe not found');
            window.history.replaceState({}, '', window.location.pathname);
            return;
        }

        // Hide main app UI and show recipe in full page
        document.body.classList.add('full-page-recipe');

        // Open the view modal and make it full-page
        openViewModal(recipeId);

        // Re-enable scrolling for full-page mode (openModal sets overflow:hidden)
        document.body.style.overflow = 'auto';

        // Update page title
        document.title = `${recipe.title} - Ivy's Recipes`;
    }

    // ============================================
    // PWA Install
    // ============================================

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
    });

    function isIOS() {
        return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
               (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    }

    function isAndroid() {
        return /Android/.test(navigator.userAgent);
    }

    function isStandalone() {
        return window.matchMedia('(display-mode: standalone)').matches ||
               window.navigator.standalone === true;
    }

    function handleInstall() {
        // If we have the native install prompt, use it
        if (deferredInstallPrompt) {
            deferredInstallPrompt.prompt();
            deferredInstallPrompt.userChoice.then((choice) => {
                if (choice.outcome === 'accepted') {
                    showToast('App installed!');
                }
                deferredInstallPrompt = null;
            });
            return;
        }

        // Otherwise show manual instructions
        const modal = document.getElementById('modal-install');
        const iosInstructions = document.getElementById('install-ios');
        const androidInstructions = document.getElementById('install-android');
        const desktopInstructions = document.getElementById('install-desktop');
        const alreadyInstalled = document.getElementById('install-already');

        // Hide all instructions first
        iosInstructions.hidden = true;
        androidInstructions.hidden = true;
        desktopInstructions.hidden = true;
        alreadyInstalled.hidden = true;

        // Check if already installed
        if (isStandalone()) {
            alreadyInstalled.hidden = false;
        } else if (isIOS()) {
            iosInstructions.hidden = false;
        } else if (isAndroid()) {
            androidInstructions.hidden = false;
        } else {
            desktopInstructions.hidden = false;
        }

        openModal(modal);
    }

    // ============================================
    // Cookbook Photo Import
    // ============================================

    let selectedPhotos = [];

    function openPhotoImportModal() {
        resetPhotoImport();
        openModal(elements.modalPhotoImport);
    }

    function resetPhotoImport() {
        selectedPhotos = [];
        if (elements.photoImportArea) elements.photoImportArea.hidden = false;
        if (elements.photoPreviewContainer) elements.photoPreviewContainer.hidden = true;
        if (elements.btnProcessPhoto) elements.btnProcessPhoto.disabled = true;
        if (elements.photoFile) elements.photoFile.value = '';
        updatePhotoPreviewDisplay();
    }

    function updatePhotoPreviewDisplay() {
        const previewContainer = elements.photoPreviewContainer;
        if (!previewContainer) return;

        if (selectedPhotos.length === 0) {
            previewContainer.hidden = true;
            elements.photoImportArea.hidden = false;
            if (elements.btnProcessPhoto) elements.btnProcessPhoto.disabled = true;
            return;
        }

        previewContainer.hidden = false;
        elements.photoImportArea.hidden = true;
        if (elements.btnProcessPhoto) elements.btnProcessPhoto.disabled = false;

        const previewHtml = `
            <div class="photo-preview-grid">
                ${selectedPhotos.map((photo, i) => `
                    <div class="photo-preview-item">
                        <img src="${photo.dataUrl}" alt="Recipe photo ${i + 1}">
                        <button type="button" class="photo-remove-btn" data-index="${i}" title="Remove photo">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <path d="M18 6 6 18M6 6l12 12"></path>
                            </svg>
                        </button>
                    </div>
                `).join('')}
            </div>
            <div class="photo-preview-actions">
                <button type="button" id="btn-add-more-photos" class="btn btn-secondary btn-sm">Add More Photos</button>
            </div>
        `;
        previewContainer.innerHTML = previewHtml;

        previewContainer.querySelectorAll('.photo-remove-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const index = parseInt(btn.dataset.index);
                selectedPhotos.splice(index, 1);
                updatePhotoPreviewDisplay();
            });
        });

        const addMoreBtn = previewContainer.querySelector('#btn-add-more-photos');
        if (addMoreBtn) {
            addMoreBtn.addEventListener('click', () => {
                elements.photoFile.click();
            });
        }
    }

    function handlePhotoSelect(files) {
        const fileList = files instanceof FileList ? Array.from(files) : [files];

        fileList.forEach(async file => {
            if (!file || !file.type.startsWith('image/')) {
                return;
            }

            try {
                // Compress image - uses aggressive defaults for phone photos
                const compressedDataUrl = await compressImage(file);
                selectedPhotos.push({
                    file: file,
                    dataUrl: compressedDataUrl
                });
                updatePhotoPreviewDisplay();
            } catch (err) {
                console.error('Error compressing image:', err);
                showToast('Error processing image. Try a smaller photo.');
            }
        });
    }

    // ============================================
    // Photo Storage Helpers (for backwards compatibility)
    // ============================================

    /**
     * Get photo URL - handles both data URLs and Firebase Storage URLs
     * @param {string} photoUrl - Firebase Storage URL or data URL
     * @returns {string} - URL for display
     */
    // Older recipes store photos as objects, newer ones as plain URLs
    function getPhotoUrl(photo) {
        return photo && typeof photo === 'object' ? (photo.dataUrl || photo.storageUrl || '') : photo;
    }

    function processCookbookPhoto() {
        if (selectedPhotos.length === 0) return;

        closeModal(elements.modalPhotoImport);

        // Open add modal in cookbook mode
        isCookbookMode = true;
        openAddModal(false);

        // Set up the form for cookbook mode
        const photoUrls = selectedPhotos.map(p => p.dataUrl);

        // Use first photo as cover image
        document.getElementById('recipe-image').value = photoUrls[0];
        elements.imagePreview.style.backgroundImage = `url(${photoUrls[0]})`;
        elements.imagePreview.hidden = false;

        // Store all photos (store full objects for proper cloud upload)
        document.getElementById('recipe-photos').value = JSON.stringify(selectedPhotos);

        // Show recipe photos preview
        elements.recipePhotosSection.hidden = false;
        elements.recipePhotosPreview.innerHTML = photoUrls.map(p =>
            `<img src="${p}" alt="Recipe photo">`
        ).join('');

        // Mark ingredients/instructions as optional
        elements.ingredientsOptional.hidden = false;
        elements.instructionsOptional.hidden = false;

        // Add "Cookbook" tag
        document.getElementById('recipe-tags').value = 'Cookbook';

        // If non-Ivy user, show the suggester name field
        if (!isIvy) {
            const suggesterSection = document.getElementById('suggester-section');
            if (suggesterSection) suggesterSection.hidden = false;
        }

        showToast(`${selectedPhotos.length} photo${selectedPhotos.length > 1 ? 's' : ''} added! Enter a title and save.`);
    }

    // ============================================
    // Photo Lightbox
    // ============================================

    function openLightbox(photos, startIndex = 0) {
        currentPhotosArray = photos;
        currentPhotoIndex = startIndex;
        updateLightboxImage();
        elements.photoLightbox.hidden = false;
        document.body.style.overflow = 'hidden';
    }

    function closeLightbox() {
        elements.photoLightbox.hidden = true;
        document.body.style.overflow = '';
    }

    function updateLightboxImage() {
        if (currentPhotosArray.length > 0) {
            const photo = currentPhotosArray[currentPhotoIndex];
            // Handle both object format and plain URL strings
            const photoUrl = typeof photo === 'object' ? (photo.dataUrl || photo.storageUrl) : photo;
            elements.lightboxImage.src = photoUrl;
            elements.lightboxPrev.style.display = currentPhotoIndex > 0 ? 'block' : 'none';
            elements.lightboxNext.style.display = currentPhotoIndex < currentPhotosArray.length - 1 ? 'block' : 'none';
        }
    }

    function lightboxPrev() {
        if (currentPhotoIndex > 0) {
            currentPhotoIndex--;
            updateLightboxImage();
        }
    }

    function lightboxNext() {
        if (currentPhotoIndex < currentPhotosArray.length - 1) {
            currentPhotoIndex++;
            updateLightboxImage();
        }
    }

    // ============================================
    // Sidebar Toggle
    // ============================================

    function toggleSidebar() {
        const isHidden = elements.sidebar.classList.toggle('hidden');
        elements.btnSidebarToggle.classList.toggle('sidebar-hidden', isHidden);

        // On mobile, use open class instead
        if (window.innerWidth <= 1024) {
            elements.sidebar.classList.toggle('open', !isHidden);
            elements.sidebarOverlay.classList.toggle('visible', !isHidden);
        }
    }

    // ============================================
    // Mobile Search Toggle
    // ============================================

    function toggleMobileSearch(show, keepSearch = false) {
        const popup = document.getElementById('mobile-search-popup');
        const backdrop = document.getElementById('mobile-search-backdrop');
        const mobileInput = document.getElementById('mobile-search-input');
        const headerInput = document.getElementById('header-search');

        if (show) {
            popup.classList.add('visible');
            backdrop.classList.add('visible');
            // Sync with header search value
            if (headerInput && mobileInput) {
                mobileInput.value = headerInput.value || currentSearch || '';
            }
            // Focus with delay to ensure element is visible
            setTimeout(() => mobileInput.focus(), 50);
        } else {
            popup.classList.remove('visible');
            backdrop.classList.remove('visible');
            // Only clear search if not keeping it
            if (!keepSearch && mobileInput && mobileInput.value) {
                mobileInput.value = '';
                if (headerInput) headerInput.value = '';
                currentSearch = '';
                renderRecipes();
            }
        }
    }

    // ============================================
    // View Mode Functions
    // ============================================

    function setViewMode(mode) {
        currentViewMode = mode;
        elements.btnGridView.classList.toggle('active', mode === 'grid');
        elements.btnListView.classList.toggle('active', mode === 'list');
        elements.recipeGrid.classList.toggle('list-view', mode === 'list');
        // Save preference
        localStorage.setItem('ivys_view_mode', mode);
    }

    function loadViewModePreference() {
        const saved = localStorage.getItem('ivys_view_mode');
        if (saved === 'list' || saved === 'grid') {
            setViewMode(saved);
        }
    }

    // ============================================
    // Time Filter Functions
    // ============================================

    function setSort(value) {
        currentSort = value;
        try {
            localStorage.setItem(SORT_KEY, value);
        } catch { /* it just won't be remembered */ }
        showCurrentSort();
        renderRecipes();
    }

    function showCurrentSort() {
        document.querySelectorAll('.sort-option').forEach(option => {
            const isCurrent = option.dataset.sort === currentSort;
            option.classList.toggle('active', isCurrent);
            option.setAttribute('aria-pressed', String(isCurrent));
            if (isCurrent) document.getElementById('btn-sort').title = `Sorted by: ${option.textContent.trim()}`;
        });
        document.getElementById('btn-sort').classList.toggle('active', currentSort !== 'newest');
    }

    function setupSorting() {
        const button = document.getElementById('btn-sort');
        const dropdown = document.getElementById('sort-dropdown');
        showCurrentSort();
        button.addEventListener('click', () => { dropdown.hidden = !dropdown.hidden; });
        dropdown.addEventListener('click', (e) => {
            const option = e.target.closest('.sort-option');
            if (!option) return;
            dropdown.hidden = true;
            setSort(option.dataset.sort);
        });
        document.addEventListener('click', (e) => {
            if (!e.target.closest('#sort-container')) dropdown.hidden = true;
        }, true);
    }

    function setTimeFilter(value) {
        currentTimeFilter = value;

        // Update active state on options
        document.querySelectorAll('.time-filter-option').forEach(opt => {
            opt.classList.toggle('active', opt.dataset.time === value);
        });

        // Update button state and label
        if (elements.btnTimeFilter) {
            elements.btnTimeFilter.classList.toggle('active', value !== 'all');
        }
        if (elements.timeFilterLabel) {
            if (value === 'all') {
                elements.timeFilterLabel.hidden = true;
            } else {
                const labels = { '30': '<30m', '60': '<1h', '90': '<1.5h', '120': '<2h' };
                elements.timeFilterLabel.textContent = labels[value] || '';
                elements.timeFilterLabel.hidden = false;
            }
        }

        renderRecipes();
    }

    // ============================================
    // Bulk Selection Functions
    // ============================================

    function enterBulkSelectMode() {
        bulkSelectMode = true;
        selectedRecipes.clear();
        elements.btnBulkSelect.classList.add('active');
        elements.bulkActionsBar.hidden = false;
        elements.recipeGrid.classList.add('bulk-select-mode');
        updateBulkSelectionUI();
    }

    function exitBulkSelectMode() {
        bulkSelectMode = false;
        selectedRecipes.clear();
        elements.btnBulkSelect.classList.remove('active');
        elements.bulkActionsBar.hidden = true;
        elements.bulkFolderDropdown.hidden = true;
        elements.recipeGrid.classList.remove('bulk-select-mode');

        // Remove selection state from cards
        document.querySelectorAll('.recipe-card.selected').forEach(card => {
            card.classList.remove('selected');
        });
        document.querySelectorAll('.recipe-card-checkbox.checked').forEach(cb => {
            cb.classList.remove('checked');
        });
    }

    function toggleRecipeSelection(recipeId, card) {
        if (selectedRecipes.has(recipeId)) {
            selectedRecipes.delete(recipeId);
            card.classList.remove('selected');
            card.querySelector('.recipe-card-checkbox')?.classList.remove('checked');
        } else {
            selectedRecipes.add(recipeId);
            card.classList.add('selected');
            card.querySelector('.recipe-card-checkbox')?.classList.add('checked');
        }
        updateBulkSelectionUI();
    }

    function toggleSelectAll() {
        const visibleCards = document.querySelectorAll('.recipe-card');
        const allSelected = visibleCards.length > 0 && selectedRecipes.size === visibleCards.length;

        if (allSelected) {
            // Deselect all
            selectedRecipes.clear();
            visibleCards.forEach(card => {
                card.classList.remove('selected');
                card.querySelector('.recipe-card-checkbox')?.classList.remove('checked');
            });
            elements.btnSelectAll.textContent = 'Select All';
        } else {
            // Select all visible
            visibleCards.forEach(card => {
                const id = card.dataset.id;
                selectedRecipes.add(id);
                card.classList.add('selected');
                card.querySelector('.recipe-card-checkbox')?.classList.add('checked');
            });
            elements.btnSelectAll.textContent = 'Deselect All';
        }
        updateBulkSelectionUI();
    }

    function updateBulkSelectionUI() {
        if (!bulkSelectMode) return;

        const count = selectedRecipes.size;
        elements.bulkSelectedCount.textContent = `${count} selected`;

        // Enable/disable bulk action buttons
        const hasSelection = count > 0;
        elements.btnBulkDelete.disabled = !hasSelection;
        elements.btnBulkAddFolder.disabled = !hasSelection;
        if (elements.btnBulkAddMealPlan) {
            elements.btnBulkAddMealPlan.disabled = !hasSelection;
        }

        // Update select all button text
        const visibleCards = document.querySelectorAll('.recipe-card');
        const allSelected = visibleCards.length > 0 && count === visibleCards.length;
        elements.btnSelectAll.textContent = allSelected ? 'Deselect All' : 'Select All';
    }

    async function handleBulkDelete() {
        const count = selectedRecipes.size;
        if (count === 0) return;

        if (!confirm(`Delete ${count} recipe${count !== 1 ? 's' : ''}? This cannot be undone.`)) {
            return;
        }

        const idsToDelete = Array.from(selectedRecipes);
        showToast(`Deleting ${count} recipe${count !== 1 ? 's' : ''}...`);

        for (const id of idsToDelete) {
            await deleteRecipeById(id);
        }

        exitBulkSelectMode();
        renderRecipes();
        renderTagsFilter();
        renderFolders();
        showToast(`Deleted ${count} recipe${count !== 1 ? 's' : ''}`);
    }

    function populateBulkFolderList() {
        const folders = getFolders().filter(f => f.name !== SUGGESTED_FOLDER_NAME);

        elements.bulkFolderList.innerHTML = folders.map(folder => `
            <button class="dropdown-item" data-folder-id="${folder.id}">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                </svg>
                ${escapeHtml(folder.name)}
            </button>
        `).join('');

        if (folders.length === 0) {
            elements.bulkFolderList.innerHTML = '<p style="padding: 0.75rem; color: var(--color-text-muted); font-size: 0.875rem;">No folders yet</p>';
        }
    }

    function addSelectedRecipesToFolder(folderId) {
        const recipes = getRecipes();
        let addedCount = 0;

        selectedRecipes.forEach(recipeId => {
            const recipe = recipes.find(r => r.id === recipeId);
            if (recipe) {
                if (!recipe.folders) recipe.folders = [];
                if (!recipe.folders.includes(folderId)) {
                    recipe.folders.push(folderId);
                    addedCount++;
                }
            }
        });

        if (addedCount > 0) {
            saveRecipes(recipes);
            renderRecipes();
        }
    }

    // Bulk Meal Plan functions
    let selectedMealPlanId = null;

    function populateBulkMealPlanList() {
        const mealPlans = getMealPlans();

        elements.bulkMealPlanList.innerHTML = mealPlans.map(plan => `
            <button class="dropdown-item" data-plan-id="${plan.id}">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                    <line x1="16" y1="2" x2="16" y2="6"></line>
                    <line x1="8" y1="2" x2="8" y2="6"></line>
                    <line x1="3" y1="10" x2="21" y2="10"></line>
                </svg>
                ${escapeHtml(plan.name)}
            </button>
        `).join('');

        if (mealPlans.length === 0) {
            elements.bulkMealPlanList.innerHTML = '<p style="padding: 0.75rem; color: var(--color-text-muted); font-size: 0.875rem;">No meal plans yet</p>';
        }

        // Reset day selection visibility
        if (elements.bulkDaySelect) {
            elements.bulkDaySelect.hidden = true;
        }
        selectedMealPlanId = null;
    }

    function addSelectedRecipesToMealPlan(planId, day) {
        const mealPlans = getMealPlans();
        const plan = mealPlans.find(p => p.id === planId);
        if (!plan) return 0;

        if (!plan.days[day]) {
            plan.days[day] = [];
        }

        let addedCount = 0;
        selectedRecipes.forEach(recipeId => {
            if (!plan.days[day].includes(recipeId)) {
                plan.days[day].push(recipeId);
                addedCount++;
            }
        });

        if (addedCount > 0) {
            plan.updatedAt = new Date().toISOString();
            saveMealPlans(mealPlans);
            renderMealPlans();

            // Re-render if viewing the meal plan
            if (currentFilter === `mealplan:${planId}`) {
                renderRecipes();
            }
        }

        return addedCount;
    }

    function removeRecipeFromMealPlan(planId, day, recipeId) {
        const mealPlans = getMealPlans();
        const plan = mealPlans.find(p => p.id === planId);
        if (!plan || !plan.days[day]) return false;

        const index = plan.days[day].indexOf(recipeId);
        if (index > -1) {
            plan.days[day].splice(index, 1);
            plan.updatedAt = new Date().toISOString();
            saveMealPlans(mealPlans);
            renderMealPlans();
            return true;
        }
        return false;
    }

    function moveRecipeInMealPlan(planId, fromDay, toDay, recipeId) {
        const mealPlans = getMealPlans();
        const plan = mealPlans.find(p => p.id === planId);
        if (!plan) return false;

        // Remove from old day
        if (plan.days[fromDay]) {
            const index = plan.days[fromDay].indexOf(recipeId);
            if (index > -1) {
                plan.days[fromDay].splice(index, 1);
            }
        }

        // Add to new day
        if (!plan.days[toDay]) {
            plan.days[toDay] = [];
        }
        if (!plan.days[toDay].includes(recipeId)) {
            plan.days[toDay].push(recipeId);
        }

        plan.updatedAt = new Date().toISOString();
        saveMealPlans(mealPlans);
        return true;
    }

    // ============================================
    // Shopping List
    // ============================================

    const FRACTIONS = {
        '¼': '1/4', '½': '1/2', '¾': '3/4', '⅓': '1/3', '⅔': '2/3', '⅛': '1/8', '⅜': '3/8',
        '⅝': '5/8', '⅞': '7/8', '⅙': '1/6', '⅚': '5/6', '⅕': '1/5', '⅖': '2/5', '⅗': '3/5', '⅘': '4/5'
    };

    // name: how it's shown; to/factor: converted to a smaller unit so amounts can be added up
    const UNITS = [
        { match: /^(?:teaspoons?|tsps?)$/i, name: 'tsp' },
        { match: /^(?:tablespoons?|tbsps?|tbs)$/i, name: 'tbsp' },
        { match: /^cups?$/i, name: 'cup', plural: 'cups' },
        { match: /^(?:grams?|gr?|gms?)$/i, name: 'g' },
        { match: /^(?:kilograms?|kgs?|kilos?)$/i, name: 'g', factor: 1000 },
        { match: /^(?:millilit(?:er|re)s?|mls?)$/i, name: 'ml' },
        { match: /^(?:lit(?:er|re)s?|l)$/i, name: 'ml', factor: 1000 },
        { match: /^(?:ounces?|ozs?)$/i, name: 'oz' },
        { match: /^(?:pounds?|lbs?)$/i, name: 'lb' },
        { match: /^cloves?$/i, name: 'clove', plural: 'cloves' },
        { match: /^pinch(?:es)?$/i, name: 'pinch', plural: 'pinches' },
        { match: /^bunch(?:es)?$/i, name: 'bunch', plural: 'bunches' },
        { match: /^sprigs?$/i, name: 'sprig', plural: 'sprigs' },
        { match: /^sticks?$/i, name: 'stick', plural: 'sticks' },
        { match: /^slices?$/i, name: 'slice', plural: 'slices' },
        // Containers: "1 can tomatoes" must never be added to "2 tomatoes"
        { match: /^(?:cans?|tins?)$/i, name: 'can', plural: 'cans', container: true },
        { match: /^jars?$/i, name: 'jar', plural: 'jars', container: true },
        { match: /^(?:packages?|packets?|packs?|pkgs?)$/i, name: 'pack', plural: 'packs', container: true },
        { match: /^bottles?$/i, name: 'bottle', plural: 'bottles', container: true }
    ];

    // Words that don't change what you'd buy. Anything doubtful (e.g. "ground", "dried") is
    // left out on purpose: two separate lines are better than a wrong total.
    const PREP_WORDS = new Set(['fresh', 'freshly', 'large', 'medium', 'small', 'chopped', 'minced', 'diced',
        'sliced', 'grated', 'finely', 'roughly', 'coarsely', 'thinly', 'peeled', 'melted', 'softened', 'heaped', 'level']);
    const LEADING_ADJECTIVES = new Set([...PREP_WORDS, 'boneless', 'skinless', 'bone-in', 'skin-on', 'ripe', 'dry', 'cooked', 'raw', 'lean', 'whole']);

    const NUMBER = '(?:\\d+\\s+\\d+/\\d+|\\d+/\\d+|\\d+(?:\\.\\d+)?)';
    const QUANTITY = new RegExp(`^(${NUMBER})(?:\\s*(?:-|–|to)\\s*(${NUMBER}))?(?![\\d%/])\\s*`, 'i');

    function toNumber(text) {
        return text.trim().split(/\s+/).reduce((sum, part) => {
            const [top, bottom] = part.split('/');
            return sum + (bottom ? top / bottom : Number(top));
        }, 0);
    }

    function singular(word) {
        if (/(?:ss|us|is)$/.test(word) || word.length < 4) return word;
        if (/ies$/.test(word)) return word.replace(/ies$/, 'y');
        if (/(?:o|ch|sh|x|ss)es$/.test(word)) return word.replace(/es$/, '');
        return word.replace(/s$/, '');
    }

    function plural(name) {
        if (/s$/.test(name)) return name;
        if (/[^aeiou]y$/.test(name)) return name.replace(/y$/, 'ies');
        return name + (/(?:tomato|potato|mango|ch|sh|x)$/.test(name) ? 'es' : 's');
    }

    // Split a line such as "2 large onions, diced" into an amount and what it is.
    // `unclear` lines are listed exactly as written and never added together.
    function parseIngredient(line) {
        const original = line.replace(/^[▢☐□•*]\s*|^[-–]\s+/, '').replace(/\s+/g, ' ').trim();
        const unclear = { original, unclear: true, key: original.toLowerCase() };

        let rest = original
            .replace(/(\d)?\s*([¼½¾⅓⅔⅛⅜⅝⅞⅙⅚⅕⅖⅗⅘])/g, (m, whole, f) => (whole ? whole + ' ' : m.startsWith(' ') ? ' ' : '') + FRACTIONS[f])
            .replace(/⁄/g, '/')
            .replace(/^(\d+),(\d{3})(?!\d)/, '$1$2').replace(/^(\d+),(\d{1,2})(?!\d)/, '$1.$2') // 1,000 g and 1,5 kg
            .replace(/\([^()]*\)/g, ' ').replace(/\([^()]*\)/g, ' ').replace(/[()]/g, ' ')
            .replace(/\s+/g, ' ').trim();

        let quantity = null;
        const amount = rest.match(QUANTITY);
        if (amount) {
            quantity = toNumber(amount[2] || amount[1]); // for "2-3" buy enough for 3
            rest = rest.slice(amount[0].length);
        }
        // "1 tsp each salt and cumin", "2 x 400g tins", "1-inch piece of ginger"
        if (/\beach\b/i.test(rest) || (amount && /^(?:[-x×+]|inch|cm|mm|")/i.test(rest)) || !Number.isFinite(quantity ?? 0)) {
            return unclear;
        }
        // "1 14-oz can tomatoes"
        if (amount) rest = rest.replace(/^\d+(?:\.\d+)?[- ]?(?:oz|ounces?|g|ml)\b[. -]*(?=(?:cans?|tins?|jars?|pack\w*|bottles?)\b)/i, '');

        let unit = null;
        const unitWord = amount && rest.match(/^([a-z]+)\.?(?=[\s/,]|$)/i);
        if (unitWord) {
            unit = UNITS.find(u => u.match.test(unitWord[1])) || null;
            if (unit) {
                // also drop a second measurement: "600g / 1.3lb chicken"
                rest = rest.slice(unitWord[0].length)
                    .replace(new RegExp(`^\\s*/\\s*${NUMBER}\\s*[a-z]+\\b\\.?`, 'i'), '')
                    .replace(/^\s*of\b/i, '').trim();
            }
        }

        const words = (text) => text.toLowerCase().split(/[\s,]+/).filter(Boolean);
        const [beforeComma] = rest.split(',');
        // "onion, diced" -> "onion", but keep "boneless, skinless chicken thighs" whole
        if (words(beforeComma).some(word => !LEADING_ADJECTIVES.has(word))) rest = beforeComma;

        const name = words(rest.replace(/\b(?:to taste|for (?:serving|garnish|frying|greasing|dusting)|as needed|plus (?:more|extra)\b.*|optional)\b/gi, ' '))
            .filter(word => !PREP_WORDS.has(word))
            .join(' ')
            .replace(/[.;:]+$/, '');
        if (!name) return unclear;

        let key = name.split(' ').map((word, i, all) => (i === all.length - 1 ? singular(word) : word)).join(' ');
        if (!unit && quantity !== null && / clove$/.test(key)) { // "3 garlic cloves" = "3 cloves garlic"
            key = key.replace(/ clove$/, '');
            return { original, quantity, unit: 'clove', name: key, key };
        }
        return {
            original,
            quantity: quantity === null ? null : quantity * (unit?.factor || 1),
            unit: unit ? unit.name : '',
            name,
            key: unit?.container ? `${unit.name} ${key}` : key
        };
    }

    function formatQuantity(value) {
        const whole = Math.floor(value + 0.01);
        const part = value - whole;
        if (part < 0.02) return String(whole);
        const fraction = Object.entries(FRACTIONS).find(([, text]) => Math.abs(toNumber(text) - part) < 0.01);
        if (fraction) return (whole || '') + fraction[0];
        return String(Math.round(value * 100) / 100);
    }

    function formatAmount(quantity, unitName) {
        if ((unitName === 'g' || unitName === 'ml') && quantity >= 1000) {
            return `${Math.round(quantity / 10) / 100} ${unitName === 'g' ? 'kg' : 'l'}`;
        }
        const unit = UNITS.find(u => u.name === unitName);
        const label = unit && unit.plural && quantity > 1 ? unit.plural : unitName;
        return `${formatQuantity(quantity)} ${label}`.trim();
    }

    // Returns [{ label, sources }] with matching ingredients added together
    function buildShoppingItems(plan) {
        const groups = new Map();
        MEAL_PLAN_DAYS.forEach(day => {
            (plan.days[day] || []).forEach(recipeId => {
                const recipe = getRecipeById(recipeId);
                if (!recipe) return;
                toCookingLines(recipe.ingredients).filter(line => !line.isHeading).forEach(line => {
                    const item = parseIngredient(line.text);
                    const groupKey = (item.unclear ? '=' : '') + item.key;
                    if (!groups.has(groupKey)) groups.set(groupKey, []);
                    groups.get(groupKey).push({ ...item, recipe: recipe.title });
                });
            });
        });

        return Array.from(groups.values()).map(items => {
            const first = items[0];
            const sources = items.map(item => ({ recipe: item.recipe, original: item.original }));
            const sortBy = first.name || first.key;
            if (items.length === 1) return { label: first.original, sources, sortBy };
            if (first.unclear) return { label: `${first.original} (×${items.length})`, sources, sortBy };

            const totals = new Map();
            items.filter(item => item.quantity !== null).forEach(item => {
                totals.set(item.unit, (totals.get(item.unit) || 0) + item.quantity);
            });
            const amounts = Array.from(totals, ([unit, quantity]) => formatAmount(quantity, unit));
            if (amounts.length && items.some(item => item.quantity === null)) amounts.push('a little extra');

            const justCounted = totals.size === 1 && totals.has('');
            const name = justCounted ? (totals.get('') > 1 ? plural(singularName(first)) : singularName(first)) : first.name;
            const label = `${amounts.join(' + ')} ${name}`.trim();
            return { label: label.charAt(0).toUpperCase() + label.slice(1), sources, sortBy };
        }).sort((a, b) => a.sortBy.localeCompare(b.sortBy));
    }

    function singularName(item) {
        return item.name.split(' ').map((word, i, all) => (i === all.length - 1 ? singular(word) : word)).join(' ');
    }

    // ============================================
    // Servings Adjuster
    // ============================================

    const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
    const KITCHEN_FRACTIONS = ['1/8', '1/4', '1/3', '3/8', '1/2', '5/8', '2/3', '3/4', '7/8'];
    // Written out in full, these units take an "s"
    const LONG_UNIT = /^((?:tea|table)spoon|cup|(?:kilo)?gram|kilo|(?:milli)?lit(?:er|re)|ounce|pound|clove|pinch|bunch|sprig|stick|slice|can|tin|jar|package|packet|pack|bottle)(?:e?s)?$/i;
    const COUNT_WORDS = /^(?:heads?|pieces?|stalks?|ribs?|ears?|fillets?|sheets?|knobs?|handfuls?|pints?|quarts?|gallons?|loaf|loaves|blocks?|cubes?|strips?|squares?|wedges?|bags?|box|boxes|cartons?|tubs?|sachets?|envelopes?|dash|dashes|drops?|splash|splashes|scoops?)$/i;
    const NO_PLURAL = /^(?:garlic|fish|salmon|bacon|rice|flour|butter|salt|pepper|sugar|ginger|celery|broccoli|parsley|cilantro|coriander|basil|mint|water|milk|cream|cheese|stock|broth|oil|dozen|beef|pork|lamb|meat|zest|juice|corn|spinach|lettuce|kale)$/i;
    const IRREGULAR_PLURALS = { leaf: 'leaves', loaf: 'loaves', half: 'halves', cookie: 'cookies', brownie: 'brownies', chilli: 'chillies', chili: 'chilies' };
    const NOT_AN_AMOUNT = /^(?:inch|inches|in|cm|mm|degrees?|[cf]|minutes?|mins?|hours?|hrs?|days?|percent|x)$/i;

    function inflect(word, isPlural) {
        const lower = word.toLowerCase();
        const irregular = Object.entries(IRREGULAR_PLURALS).find(pair => pair.includes(lower));
        if (irregular) return isPlural ? irregular[1] : irregular[0];
        if (NO_PLURAL.test(word)) return word;
        return isPlural ? plural(word) : singular(word);
    }

    // Amounts you can actually measure: 1⅓ rather than 1.3333
    function formatScaled(value, unit, useDecimals) {
        const round = (places) => String(Number(value.toFixed(places)));
        if (value < 0.05) return String(Number(value.toPrecision(1)));
        if (unit && (unit.name === 'g' || unit.name === 'ml')) {
            return unit.factor ? round(value < 0.1 ? 3 : 2) : round(value < 10 ? 1 : 0);
        }
        if (useDecimals) return round(2);

        const whole = Math.floor(value);
        const nearest = ['0/1', ...KITCHEN_FRACTIONS, '1/1']
            .map(text => ({ text, error: Math.abs(whole + toNumber(text) - value) }))
            .sort((a, b) => a.error - b.error)[0];
        if (nearest.error > value * 0.05) return formatQuantity(value);
        if (nearest.text === '0/1') return String(whole);
        if (nearest.text === '1/1') return String(whole + 1);
        const symbol = Object.keys(FRACTIONS).find(key => FRACTIONS[key] === nearest.text);
        return (whole || '') + symbol;
    }

    // "1", "2" (for "1-2"), " ", "cup" -> "2½-5 cups"
    function scaleAmount(from, to, separator, space, unitWord, factor) {
        let unit = UNITS.find(u => u.match.test(unitWord)) || null;
        let low = toNumber(from) * factor;
        const high = to ? toNumber(to) * factor : low;
        const useDecimals = /\./.test(from + (to || ''));
        let word = unitWord;

        // Too small for the measuring cup: use the next spoon down
        if (!to && unit && unit.name === 'cup' && low < 0.24) {
            unit = UNITS.find(u => u.name === 'tbsp');
            low *= 16;
            word = 'tbsp';
            space = ' ';
        }
        if (!to && unit && unit.name === 'tbsp' && low < 0.99) {
            unit = UNITS.find(u => u.name === 'tsp');
            low *= 3;
            word = 'tsp';
            space = ' ';
        }
        if (!to && unit && unit.name === 'tsp' && low < 0.1) return '1 pinch';

        const long = word.match(LONG_UNIT);
        if (long && !space.includes('-')) {
            const isPlural = (to ? high : low) > 1.01;
            word = long[1] + (isPlural ? (/ch$/i.test(long[1]) ? 'es' : 's') : '');
        }
        const amount = formatScaled(low, unit, useDecimals) +
            (to ? separator + formatScaled(high, unit, useDecimals) : '');
        return amount + space + word;
    }

    // "2 large onions, diced" -> "1 large onion, diced"
    function inflectIngredient(text, isPlural) {
        const end = text.search(/\s*(?:[,(;/]|\s(?:for|with|without|or|plus|and|in|to|from|at|cut|about)\s|[+&]|$)/i);
        const words = text.slice(0, end).split(/(\s+)/);
        const isWord = (word) => /^[a-z]{3,}$/i.test(word);
        let index = words.findIndex(word => COUNT_WORDS.test(word));
        if (index === -1) {
            const of = words.indexOf('of');
            index = (of === -1 ? words.length : of) - 1;
            // skip "finely chopped" at the end of "1 onion finely chopped"
            while (index > 0 && (!words[index].trim() || PREP_WORDS.has(words[index].toLowerCase()) || /(?:ed|ly|less)$/i.test(words[index]))) index--;
        }
        if (index < 0 || !isWord(words[index]) || PREP_WORDS.has(words[index].toLowerCase())) return text;
        words[index] = inflect(words[index], isPlural);
        return words.join('') + text.slice(end);
    }

    // Returns { text, changed, check }. `check` means there is an amount in the line that
    // can't be adjusted with confidence, so the original should be shown as well.
    function scaleIngredient(original, factor) {
        const unchanged = { text: original, changed: false, check: false };
        if (factor === 1 || (original.length < 60 && original.endsWith(':'))) return unchanged;

        const RANGE = `(${NUMBER})(?:(\\s*(?:-|–|to|or)\\s*)(${NUMBER}))?`;
        const line = original
            .replace(/(\d)?\s*([¼½¾⅓⅔⅛⅜⅝⅞⅙⅚⅕⅖⅗⅘])/g, (m, whole, f) => (whole ? whole + ' ' : /^\s/.test(m) ? ' ' : '') + FRACTIONS[f])
            .replace(/⁄/g, '/')
            .replace(/\b(\d{1,3}),(\d{3})(?!\d)/g, '$1$2')
            .replace(/\b(\d+),(\d{1,2})(?!\d)/g, '$1.$2')
            .replace(/\b(\d+)-(\d\/\d)(?!\d)/g, (m, whole, f) => (toNumber(f) < 1 && !/^\d+\/\d+-/.test(m) ? `${whole} ${f}` : m))
            .replace(/\bhalf an?\b/gi, '1/2');

        let prefix = line.match(/^(?:[▢☐□•*]\s*|[-–]\s+)?(?:(?:about|approx\.?|approximately|around|roughly|~)\s*)?/i)[0];
        let rest = line.slice(prefix.length);
        rest = rest.replace(/^(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i, word => NUMBER_WORDS.indexOf(word.toLowerCase()));

        // "Juice of 1 lemon"
        const partOf = rest.match(/^[a-z ]+\bof\s+(?=\d)/i);
        if (partOf) {
            prefix += partOf[0];
            rest = rest.slice(partOf[0].length);
        }

        let mode = 'none';
        let changed = false;
        let check = false;
        const lead = rest.match(new RegExp(`^${RANGE}(?![\\d%/.])(\\s*-?\\s*)([a-z]*)`, 'i'));
        if (lead && !/^0\d/.test(rest)) {
            let [matched, from, separator, to, space, word] = lead;
            let after = rest.slice(matched.length);
            const unit = UNITS.find(u => u.match.test(word));
            changed = true;

            if (unit && !unit.container && /^\.?[\s-]*(?:cans?|tins?|jars?|packages?|packets?|packs?|pkgs?|bottles?)\b/i.test(after)) {
                // "400g tin tomatoes" is one tin
                prefix += `${formatScaled(factor, null)} x `;
                mode = 'times';
            } else {
                if (/^x$/i.test(word) || /^\s*×/.test(after)) mode = 'times';
                else mode = unit && !unit.container ? 'measure' : 'count';

                if (unit) {
                    prefix += scaleAmount(from, to, separator, space, word, factor);
                } else {
                    prefix += scaleAmount(from, to, separator, '', '', factor);
                    after = space + word + after;
                    const before = toNumber(to || from) > 1;
                    const now = toNumber(to || from) * factor > 1.01;
                    if (mode === 'count' && before !== now && !space.includes('-') && !/^\s*\d/.test(after)) {
                        const gap = after.match(/^\s*/)[0];
                        after = gap + inflectIngredient(after.slice(gap.length), now);
                    }
                }
                rest = after;
            }
        } else if (/^an?\s/i.test(rest)) {
            check = true; // "A handful of basil"
        }

        // Other amounts in the same line: "1 cup (240 ml)", "1 egg plus 1 yolk", "Flour: 200g"
        const others = new RegExp(`(^|[^\\w./%$£€-])${RANGE}(?![\\d/.]*\\d|\\s*["”%])(\\s*-?\\s*)([a-z]*)`, 'gi');
        if (mode !== 'times') {
            rest = rest.replace(others, (m, start, from, separator, to, space, word, offset, whole) => {
                const before = whole.slice(0, offset) + start;
                const after = whole.slice(offset + m.length);
                const unit = UNITS.find(u => u.match.test(word));
                const isSize = unit && !unit.container && /^\.?[\s-]*(?:cans?|tins?|jars?|pack\w*|bottles?)\b/i.test(after);
                if (/^0\d/.test(from) || NOT_AN_AMOUNT.test(word) || isSize || /^[^),;]*\b(?:each|apiece|per)\b/i.test(after) || /\b(?:notes?|steps?|type|size|no\.?)\s*$/i.test(before)) return m;

                const added = /(?:\bplus|\band|\+|&)\s*$/i.test(before);
                const sameThing = /(?:\babout|\bapprox\.?|\bapproximately|\baround|\broughly|\btotal|\bor|~)\s*$/i.test(before) || /^\.?\s*(?:in )?total\b/i.test(after);
                const listed = mode === 'none' && (unit || (!after && !word && /[:(–x×-]\s*$/i.test(before)) || (!word && /\($/.test(before) && /^\)/.test(after)));
                if (added || sameThing || listed || (mode === 'measure' && unit)) {
                    changed = true;
                    return start + (unit ? scaleAmount(from, to, separator, space, word, factor) : scaleAmount(from, to, separator, '', '', factor) + space + word);
                }
                if (unit || mode === 'none') check = true; // "2 chicken breasts (500g)": in total, or each?
                return m;
            });
        }

        if (!changed) return { ...unchanged, check };
        const text = (prefix + rest).replace(/(?:(\d+) )?\b(\d\/\d)\b(?!\/)/g, (m, whole, f) => {
            const symbol = Object.keys(FRACTIONS).find(key => FRACTIONS[key] === f);
            return symbol ? (whole || '') + symbol : m;
        });
        return { text, changed, check };
    }

    const SERVINGS_KEY = 'ivys_servings'; // chosen servings, kept as long as cooking ticks

    // "4-6 people" -> { base: 4, label: 'people', known: true }
    function parseServings(servings) {
        const text = (servings || '').replace(/½/g, ' 1/2').replace(/\(.*$/, '').trim();
        const match = text.match(new RegExp(`(${NUMBER})(?:\\s*(?:-|–|to)\\s*${NUMBER})?`));
        const base = match ? toNumber(match[1]) : 0;
        if (!Number.isFinite(base) || base <= 0) return { base: 1, label: '× the recipe', known: false };
        const label = text.slice(match.index + match[0].length).replace(/^[\s+:,.-]+/, '').trim();
        return { base, label: label && label.length <= 20 ? label : 'servings', known: true };
    }

    function readServings() {
        try {
            const all = JSON.parse(localStorage.getItem(SERVINGS_KEY) || '{}');
            return Object.fromEntries(Object.entries(all)
                .filter(([, entry]) => Date.now() - entry.savedAt < COOKING_PROGRESS_MAX_AGE && entry.value > 0));
        } catch {
            return {};
        }
    }

    function getChosenServings(recipe) {
        const entry = readServings()[recipe.id];
        return entry ? entry.value : parseServings(recipe.servings).base;
    }

    function setChosenServings(recipe, value) {
        const all = readServings();
        if (value === parseServings(recipe.servings).base) delete all[recipe.id];
        else all[recipe.id] = { value, savedAt: Date.now() };
        try {
            localStorage.setItem(SERVINGS_KEY, JSON.stringify(all));
        } catch (e) {
            console.warn('Could not remember servings:', e);
        }
    }

    // The ingredient lines of a recipe for the chosen number of servings
    function getScaledLines(recipe) {
        const factor = getChosenServings(recipe) / parseServings(recipe.servings).base;
        return toCookingLines(recipe.ingredients).map(line => {
            const scaled = line.isHeading ? { text: line.text, check: false } : scaleIngredient(line.text, factor);
            return { ...line, key: line.text, text: scaled.text, note: scaled.check ? `Check this one. The recipe says: ${line.text}` : '' };
        });
    }

    function renderIngredientNote(line) {
        return line.note ? `<small class="ingredient-note">${escapeHtml(line.note)}</small>` : '';
    }

    function renderViewIngredients() {
        const recipe = currentViewingRecipe;
        const { base, label, known } = parseServings(recipe.servings);
        const chosen = getChosenServings(recipe);
        const canAdjust = toCookingLines(recipe.ingredients).some(line => scaleIngredient(line.text, 2).changed);

        document.getElementById('servings-adjuster').hidden = !canAdjust;
        document.getElementById('servings-label').textContent = label;
        document.getElementById('servings-less').disabled = chosen <= 1;
        document.getElementById('servings-status').hidden = chosen === base;
        document.getElementById('servings-original').textContent = known
            ? `The recipe makes ${recipe.servings.replace(/^(?:serves|makes|yields?)\s*:?\s*/i, '')}. Cooking times and amounts in the steps aren't changed.`
            : "Cooking times and amounts in the steps aren't changed.";
        document.getElementById('view-ingredients').innerHTML = getScaledLines(recipe)
            .map(line => `<li>${escapeHtml(line.text)}${renderIngredientNote(line)}</li>`).join('');
    }

    function showChosenServings() {
        const value = getChosenServings(currentViewingRecipe);
        document.getElementById('servings-input').value = String(Number(value.toFixed(2)));
    }

    function setupServingsAdjuster() {
        const input = document.getElementById('servings-input');
        const change = (value) => {
            setChosenServings(currentViewingRecipe, value);
            renderViewIngredients();
        };
        const step = (by) => {
            const chosen = getChosenServings(currentViewingRecipe);
            change(Math.min(999, Math.max(1, by > 0 ? Math.floor(chosen) + 1 : Math.ceil(chosen) - 1)));
            showChosenServings();
        };

        input.addEventListener('input', () => {
            const text = input.value.trim().replace(',', '.');
            const value = new RegExp(`^${NUMBER}$`).test(text) ? toNumber(text) : NaN;
            if (value > 0 && value <= 999) change(value);
        });
        input.addEventListener('focus', () => input.select());
        input.addEventListener('blur', () => { if (currentViewingRecipe) showChosenServings(); });
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
        document.getElementById('servings-less').addEventListener('click', () => step(-1));
        document.getElementById('servings-more').addEventListener('click', () => step(1));
        document.getElementById('servings-reset').addEventListener('click', () => {
            change(parseServings(currentViewingRecipe.servings).base);
            showChosenServings();
        });
    }

    let shoppingPlanId = null;

    // Ticks and extra items are stored on the meal plan, so they sync between devices
    function getShoppingState(plan) {
        const shopping = plan.shopping || {};
        return { ticked: shopping.ticked || [], extras: shopping.extras || [] };
    }

    function getShoppingList(plan) {
        const { ticked, extras } = getShoppingState(plan);
        return [
            ...extras.map(text => ({ label: text, sources: [], isExtra: true })),
            ...buildShoppingItems(plan)
        ].map(item => ({ ...item, ticked: ticked.includes(item.label) }));
    }

    function updateShopping(change) {
        const mealPlans = getMealPlans();
        const plan = mealPlans.find(p => p.id === shoppingPlanId);
        if (!plan) return;
        const next = { ...getShoppingState(plan), ...change(getShoppingState(plan)) };
        plan.shopping = next;
        // Forget ticks for things that are no longer on the list
        const labels = getShoppingList(plan).map(item => item.label);
        plan.shopping = { ...next, ticked: next.ticked.filter(label => labels.includes(label)) };
        plan.updatedAt = new Date().toISOString();
        saveMealPlans(mealPlans);
        renderShoppingList();
    }

    function openShoppingList(planId) {
        shoppingPlanId = planId;
        elements.shoppingAddInput.value = '';
        openModal(elements.modalShopping);
        renderShoppingList();
    }

    function renderShoppingList() {
        if (elements.modalShopping.hidden) return;
        const plan = getMealPlans().find(p => p.id === shoppingPlanId);
        if (!plan) { // deleted on another device
            closeModal(elements.modalShopping);
            return;
        }

        const list = getShoppingList(plan);
        const renderItem = (item) => {
            const details = item.sources.length > 1
                ? item.sources.map(source => `<li>${escapeHtml(source.original)} <em>(${escapeHtml(source.recipe)})</em></li>`).join('')
                : '';
            return `
                <div class="shopping-item ${item.ticked ? 'ticked' : ''}">
                    <label>
                        <input type="checkbox" ${item.ticked ? 'checked' : ''}>
                        <span>
                            ${escapeHtml(item.label)}
                            ${item.sources.length === 1 ? `<small>${escapeHtml(item.sources[0].recipe)}</small>` : ''}
                        </span>
                    </label>
                    ${item.isExtra ? '<button type="button" class="btn btn-icon btn-sm shopping-remove" aria-label="Remove item">&times;</button>' : ''}
                    ${details ? `<details><summary>From ${item.sources.length} places</summary><ul>${details}</ul></details>` : ''}
                </div>`;
        };

        const toBuy = list.filter(item => !item.ticked);
        const ticked = list.filter(item => item.ticked);
        document.getElementById('shopping-title').textContent = `Shopping list: ${plan.name}`;
        elements.shoppingItems.innerHTML =
            (list.length === 0 ? '<p class="help-text">Nothing here yet. Add recipes to this meal plan, or add items above.</p>' : '') +
            (list.length > 0 && toBuy.length === 0 ? '<p class="shopping-all-done">All done!</p>' : '') +
            toBuy.map(renderItem).join('') +
            (ticked.length ? `<h3 class="shopping-ticked-heading">Got it (${ticked.length})</h3>` : '') +
            ticked.map(renderItem).join('');

        elements.shoppingItems.querySelectorAll('.shopping-item').forEach((row, i) => {
            row.dataset.label = [...toBuy, ...ticked][i].label;
        });
        document.getElementById('shopping-untick').hidden = ticked.length === 0;
        document.getElementById('shopping-copy').disabled = toBuy.length === 0;
    }

    function setupShoppingList() {
        elements.shoppingItems.addEventListener('change', (e) => {
            const label = e.target.closest('.shopping-item').dataset.label;
            const isTicked = e.target.checked;
            updateShopping(({ ticked }) => ({
                ticked: [...ticked.filter(other => other !== label), ...(isTicked ? [label] : [])]
            }));
        });
        elements.shoppingItems.addEventListener('click', (e) => {
            if (!e.target.closest('.shopping-remove')) return;
            const label = e.target.closest('.shopping-item').dataset.label;
            updateShopping(({ extras }) => ({ extras: extras.filter(text => text !== label) }));
        });
        document.getElementById('shopping-add-form').addEventListener('submit', (e) => {
            e.preventDefault();
            const text = elements.shoppingAddInput.value.trim();
            if (!text) return;
            updateShopping(({ extras }) => ({ extras: extras.includes(text) ? extras : [...extras, text] }));
            elements.shoppingAddInput.value = '';
        });
        document.getElementById('shopping-untick').addEventListener('click', () => updateShopping(() => ({ ticked: [] })));
        document.getElementById('shopping-copy').addEventListener('click', async () => {
            const plan = getMealPlans().find(p => p.id === shoppingPlanId);
            if (!plan) return;
            try {
                await navigator.clipboard.writeText(getShoppingList(plan)
                    .filter(item => !item.ticked).map(item => item.label).join('\n'));
                showToast('Shopping list copied!');
            } catch {
                showToast("Couldn't copy the list on this device");
            }
        });
    }

    function generateMealPlanSubmenu(recipeId) {
        const mealPlans = getMealPlans();
        const days = [
            { key: 'monday', label: 'Mon' },
            { key: 'tuesday', label: 'Tue' },
            { key: 'wednesday', label: 'Wed' },
            { key: 'thursday', label: 'Thu' },
            { key: 'friday', label: 'Fri' },
            { key: 'saturday', label: 'Sat' },
            { key: 'sunday', label: 'Sun' }
        ];

        if (mealPlans.length === 0) {
            return `
                <div class="card-meal-plan-section">
                    <button type="button" class="card-dropdown-item card-meal-plan-header" data-action="toggle-meal-plans" aria-expanded="false">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                            <line x1="16" y1="2" x2="16" y2="6"></line>
                            <line x1="8" y1="2" x2="8" y2="6"></line>
                            <line x1="3" y1="10" x2="21" y2="10"></line>
                        </svg>
                        Add to meal plan
                        <svg class="card-meal-plan-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="6 9 12 15 18 9"></polyline>
                        </svg>
                    </button>
                    <div class="card-meal-plan-body card-meal-plan-empty" hidden>
                        <p>No meal plans yet</p>
                        <button class="card-dropdown-item" data-action="create-meal-plan" data-recipe-id="${recipeId}">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <line x1="12" y1="5" x2="12" y2="19"></line>
                                <line x1="5" y1="12" x2="19" y2="12"></line>
                            </svg>
                            Create Meal Plan
                        </button>
                    </div>
                </div>
            `;
        }

        return `
            <div class="card-meal-plan-section">
                <button type="button" class="card-dropdown-item card-meal-plan-header" data-action="toggle-meal-plans" aria-expanded="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                        <line x1="16" y1="2" x2="16" y2="6"></line>
                        <line x1="8" y1="2" x2="8" y2="6"></line>
                        <line x1="3" y1="10" x2="21" y2="10"></line>
                    </svg>
                    Add to meal plan
                    <svg class="card-meal-plan-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="6 9 12 15 18 9"></polyline>
                    </svg>
                </button>
                <div class="card-meal-plan-body" hidden>
                ${mealPlans.map(plan => `
                    <div class="card-meal-plan-item">
                        <div class="card-meal-plan-name">${escapeHtml(plan.name)}</div>
                        <div class="card-meal-plan-days">
                            ${days.map(d => `
                                <button class="card-meal-plan-day-btn"
                                        data-action="add-to-day"
                                        data-recipe-id="${recipeId}"
                                        data-plan-id="${plan.id}"
                                        data-day="${d.key}"
                                        title="${d.key.charAt(0).toUpperCase() + d.key.slice(1)}">
                                    ${d.label}
                                </button>
                            `).join('')}
                        </div>
                    </div>
                `).join('')}
                <button class="card-dropdown-item card-meal-plan-new" data-action="create-meal-plan" data-recipe-id="${recipeId}">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="12" y1="5" x2="12" y2="19"></line>
                        <line x1="5" y1="12" x2="19" y2="12"></line>
                    </svg>
                    New meal plan...
                </button>
                </div>
            </div>
        `;
    }

    function renderMealPlanWeeklyView(plan) {
        const recipes = getRecipes();
        const dayOrder = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
        const dayNames = { monday: 'Monday', tuesday: 'Tuesday', wednesday: 'Wednesday', thursday: 'Thursday', friday: 'Friday', saturday: 'Saturday', sunday: 'Sunday' };

        const html = dayOrder.map(day => {
                    const dayRecipes = (plan.days[day] || []).map(id => recipes.find(r => r.id === id)).filter(Boolean);
                    return `
                        <div class="meal-plan-day" data-day="${day}">
                            <div class="meal-plan-day-header">
                                <span class="meal-plan-day-name">${dayNames[day]}</span>
                                <div class="meal-plan-day-header-right">
                                    <span class="meal-plan-day-count">${dayRecipes.length} recipe${dayRecipes.length !== 1 ? 's' : ''}</span>
                                    ${isIvy ? `<button class="meal-plan-add-recipe-btn" data-day="${day}" data-plan-id="${plan.id}" title="Add recipe">
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                                            <path d="M12 5v14M5 12h14"></path>
                                        </svg>
                                    </button>` : ''}
                                </div>
                            </div>
                            <div class="meal-plan-day-recipes ${dayRecipes.length === 0 ? 'empty' : ''}" data-day="${day}" data-plan-id="${plan.id}">
                                ${dayRecipes.length === 0 ? `<span class="meal-plan-empty-text">${isIvy ? 'Drop recipes here' : 'No recipes'}</span>` : dayRecipes.map(recipe => {
                                    return `
                                        <div class="meal-plan-recipe-card" draggable="${isIvy}" data-recipe-id="${recipe.id}" data-day="${day}">
                                            ${isIvy ? `<button class="meal-plan-recipe-card-remove" data-recipe-id="${recipe.id}" data-day="${day}" title="Remove">
                                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                                                    <path d="M18 6 6 18M6 6l12 12"></path>
                                                </svg>
                                            </button>` : ''}
                                            <div class="meal-plan-recipe-card-image">
                                                ${recipe.image
                                                    ? `<img src="${escapeHtml(recipe.image)}" alt="${escapeHtml(recipe.title)}" loading="lazy" draggable="false">`
                                                    : `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                                                        <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path>
                                                    </svg>`
                                                }
                                            </div>
                                            <div class="meal-plan-recipe-card-title">${escapeHtml(recipe.title)}</div>
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                        </div>
                    `;
                }).join('');

        return html;
    }

    // Recipe picker for adding recipes to a specific meal plan day
    let recipePickerState = { planId: null, day: null };

    function openRecipePicker(planId, day) {
        recipePickerState = { planId, day };
        const dayNames = { monday: 'Monday', tuesday: 'Tuesday', wednesday: 'Wednesday', thursday: 'Thursday', friday: 'Friday', saturday: 'Saturday', sunday: 'Sunday' };
        elements.recipePickerTitle.textContent = `Add Recipe to ${dayNames[day]}`;
        elements.recipePickerSearch.value = '';
        populateRecipePicker('');
        openModal(elements.modalRecipePicker);
        elements.recipePickerSearch.focus();
    }

    function populateRecipePicker(searchTerm) {
        const recipes = getRecipes();
        const filtered = searchTerm
            ? recipes.filter(r => r.title.toLowerCase().includes(searchTerm.toLowerCase()))
            : recipes;

        if (filtered.length === 0) {
            elements.recipePickerList.innerHTML = '<div class="recipe-picker-empty">No recipes found</div>';
            return;
        }

        elements.recipePickerList.innerHTML = filtered.map(recipe => `
            <div class="recipe-picker-item" data-recipe-id="${recipe.id}">
                <div class="recipe-picker-item-image">
                    ${recipe.image
                        ? `<img src="${escapeHtml(recipe.image)}" alt="" loading="lazy">`
                        : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                            <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path>
                        </svg>`
                    }
                </div>
                <span class="recipe-picker-item-title">${escapeHtml(recipe.title)}</span>
            </div>
        `).join('');

        // Attach click handlers
        elements.recipePickerList.querySelectorAll('.recipe-picker-item').forEach(item => {
            item.addEventListener('click', () => {
                const recipeId = item.dataset.recipeId;
                if (addRecipeToMealPlan(recipeId, recipePickerState.planId, recipePickerState.day)) {
                    closeModal(elements.modalRecipePicker);
                    renderRecipes();
                    showToast('Recipe added!');
                }
            });
        });
    }

    function setupMealPlanDragDrop() {
        // Desktop drag and drop
        document.addEventListener('dragstart', (e) => {
            const item = e.target.closest('.meal-plan-recipe-card');
            if (item) {
                item.classList.add('dragging');
                e.dataTransfer.setData('text/plain', JSON.stringify({
                    recipeId: item.dataset.recipeId,
                    fromDay: item.dataset.day
                }));
                e.dataTransfer.effectAllowed = 'move';
                setTimeout(() => item.style.opacity = '0.4', 0);
            }
        });

        document.addEventListener('dragend', (e) => {
            const item = e.target.closest('.meal-plan-recipe-card');
            if (item) {
                item.classList.remove('dragging');
                item.style.opacity = '';
            }
            document.querySelectorAll('.meal-plan-day-recipes.drag-over').forEach(el => {
                el.classList.remove('drag-over');
            });
        });

        document.addEventListener('dragover', (e) => {
            const dropZone = e.target.closest('.meal-plan-day-recipes');
            if (dropZone) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                document.querySelectorAll('.meal-plan-day-recipes.drag-over').forEach(el => {
                    if (el !== dropZone) el.classList.remove('drag-over');
                });
                dropZone.classList.add('drag-over');
            }
        });

        document.addEventListener('dragleave', (e) => {
            const dropZone = e.target.closest('.meal-plan-day-recipes');
            if (dropZone && !dropZone.contains(e.relatedTarget)) {
                dropZone.classList.remove('drag-over');
            }
        });

        document.addEventListener('drop', (e) => {
            const dropZone = e.target.closest('.meal-plan-day-recipes');
            if (dropZone) {
                e.preventDefault();
                dropZone.classList.remove('drag-over');

                try {
                    const data = JSON.parse(e.dataTransfer.getData('text/plain'));
                    const toDay = dropZone.dataset.day;
                    const planId = dropZone.dataset.planId;

                    if (data.recipeId && data.fromDay !== toDay) {
                        moveRecipeInMealPlan(planId, data.fromDay, toDay, data.recipeId);
                        renderRecipes();
                        showToast('Recipe moved!');
                    }
                } catch (err) {
                    console.error('Drop error:', err);
                }
            }
        });

        // Touch-based drag and drop for mobile
        let touchDragData = null;
        let touchDragEl = null;
        let touchGhost = null;
        let touchTimer = null;

        document.addEventListener('touchstart', (e) => {
            const item = e.target.closest('.meal-plan-recipe-card');
            if (!item || e.target.closest('.meal-plan-recipe-card-remove')) return;

            // Long-press to start drag on touch
            touchTimer = setTimeout(() => {
                touchDragData = {
                    recipeId: item.dataset.recipeId,
                    fromDay: item.dataset.day
                };
                touchDragEl = item;

                touchGhost = item.cloneNode(true);
                touchGhost.classList.add('touch-drag-ghost');
                touchGhost.style.position = 'fixed';
                touchGhost.style.width = item.offsetWidth + 'px';
                touchGhost.style.zIndex = '9999';
                touchGhost.style.pointerEvents = 'none';
                touchGhost.style.opacity = '0.85';
                touchGhost.style.boxShadow = '0 8px 24px rgba(0,0,0,0.2)';

                const touch = e.touches[0];
                touchGhost.style.left = (touch.clientX - item.offsetWidth / 2) + 'px';
                touchGhost.style.top = (touch.clientY - 30) + 'px';

                document.body.appendChild(touchGhost);
                item.classList.add('dragging');
            }, 400);
        }, { passive: true });

        document.addEventListener('touchmove', (e) => {
            if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; }
            if (!touchDragData || !touchGhost) return;
            e.preventDefault();

            const touch = e.touches[0];
            touchGhost.style.left = (touch.clientX - touchGhost.offsetWidth / 2) + 'px';
            touchGhost.style.top = (touch.clientY - 30) + 'px';

            const elemBelow = document.elementFromPoint(touch.clientX, touch.clientY);
            const dropZone = elemBelow?.closest('.meal-plan-day-recipes');

            document.querySelectorAll('.meal-plan-day-recipes.drag-over').forEach(el => {
                if (el !== dropZone) el.classList.remove('drag-over');
            });
            if (dropZone) dropZone.classList.add('drag-over');
        }, { passive: false });

        document.addEventListener('touchend', (e) => {
            if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; }
            if (!touchDragData) return;

            const touch = e.changedTouches[0];
            const elemBelow = document.elementFromPoint(touch.clientX, touch.clientY);
            const dropZone = elemBelow?.closest('.meal-plan-day-recipes');

            if (dropZone && touchDragData.fromDay !== dropZone.dataset.day) {
                const planId = dropZone.dataset.planId;
                moveRecipeInMealPlan(planId, touchDragData.fromDay, dropZone.dataset.day, touchDragData.recipeId);
                renderRecipes();
                showToast('Recipe moved!');
            }

            document.querySelectorAll('.meal-plan-day-recipes.drag-over').forEach(el => el.classList.remove('drag-over'));
            if (touchDragEl) { touchDragEl.classList.remove('dragging'); touchDragEl.style.opacity = ''; }
            if (touchGhost && touchGhost.parentNode) touchGhost.parentNode.removeChild(touchGhost);
            touchDragData = null;
            touchDragEl = null;
            touchGhost = null;
        });
    }

    // ============================================
    // Event Listeners
    // ============================================

    function setupEventListeners() {
        // Add recipe dropdown
        elements.btnAddRecipe.addEventListener('click', (e) => {
            e.stopPropagation();
            const container = elements.btnAddRecipe.parentElement;
            container.classList.toggle('open');
            elements.addRecipeDropdown.hidden = !elements.addRecipeDropdown.hidden;
            elements.dropdownMenu.hidden = true;
        });

        elements.btnAddFromUrl.addEventListener('click', () => {
            elements.addRecipeDropdown.hidden = true;
            elements.btnAddRecipe.parentElement.classList.remove('open');
            openAddModal(true);
        });

        elements.btnAddManual.addEventListener('click', () => {
            elements.addRecipeDropdown.hidden = true;
            elements.btnAddRecipe.parentElement.classList.remove('open');
            openAddModal(false);
        });

        elements.btnAddFirst.addEventListener('click', () => openAddModal(true));

        // Menu dropdown
        elements.btnMenu.addEventListener('click', (e) => {
            e.stopPropagation();
            elements.dropdownMenu.hidden = !elements.dropdownMenu.hidden;
            elements.addRecipeDropdown.hidden = true;
            elements.btnAddRecipe.parentElement.classList.remove('open');
        });

        // Close dropdowns when clicking elsewhere
        document.addEventListener('click', (e) => {
            if (!elements.addRecipeDropdown.contains(e.target) && e.target !== elements.btnAddRecipe) {
                elements.addRecipeDropdown.hidden = true;
                elements.btnAddRecipe.parentElement.classList.remove('open');
            }
            if (!elements.dropdownMenu.contains(e.target) && e.target !== elements.btnMenu) {
                elements.dropdownMenu.hidden = true;
            }
        });

        // Sidebar toggle
        if (elements.btnSidebarToggle) {
            elements.btnSidebarToggle.addEventListener('click', toggleSidebar);
        }
        if (elements.sidebarOverlay) {
            elements.sidebarOverlay.addEventListener('click', () => {
                elements.sidebar.classList.remove('open');
                elements.sidebar.classList.add('hidden');
                elements.sidebarOverlay.classList.remove('visible');
                elements.btnSidebarToggle.classList.add('sidebar-hidden');
            });
        }

        // Dropdown actions
        elements.btnImport.addEventListener('click', () => {
            elements.addRecipeDropdown.hidden = true;
            elements.btnAddRecipe.parentElement.classList.remove('open');
            elements.importFile.click();
        });
        elements.btnBulkImport.addEventListener('click', () => {
            elements.addRecipeDropdown.hidden = true;
            elements.btnAddRecipe.parentElement.classList.remove('open');
            elements.bulkUrls.value = '';
            openModal(elements.modalBulkImport);
        });
        elements.btnDoBulkImport.addEventListener('click', async () => {
            const urls = elements.bulkUrls.value;
            closeModal(elements.modalBulkImport);
            await importBulkUrls(urls);
        });
        elements.btnExport.addEventListener('click', () => {
            elements.dropdownMenu.hidden = true;
            exportRecipes();
        });
        elements.btnInstall.addEventListener('click', () => {
            elements.dropdownMenu.hidden = true;
            handleInstall();
        });

        // Sync button
        const btnSync = document.getElementById('btn-sync');
        if (btnSync) {
            btnSync.addEventListener('click', async () => {
                elements.dropdownMenu.hidden = true;
                await syncLocalToCloud();
            });
        }

        // Logout button
        const btnLogout = document.getElementById('btn-logout');
        if (btnLogout) {
            btnLogout.addEventListener('click', () => {
                elements.dropdownMenu.hidden = true;
                handleLogout();
            });
        }

        elements.importFile.addEventListener('change', importRecipes);

        // Mobile search toggle
        const btnSearchToggle = document.getElementById('btn-search-toggle');
        const mobileSearchClose = document.getElementById('mobile-search-close');
        const mobileSearchBackdrop = document.getElementById('mobile-search-backdrop');
        const mobileSearchInput = document.getElementById('mobile-search-input');

        if (btnSearchToggle) {
            btnSearchToggle.addEventListener('click', () => {
                toggleMobileSearch(true);
            });
        }
        if (mobileSearchClose) {
            mobileSearchClose.addEventListener('click', () => {
                toggleMobileSearch(false);
            });
        }
        if (mobileSearchBackdrop) {
            mobileSearchBackdrop.addEventListener('click', () => {
                toggleMobileSearch(false);
            });
        }
        if (mobileSearchInput) {
            mobileSearchInput.addEventListener('input', (e) => {
                currentSearch = e.target.value;
                // Also sync to header search
                const headerInput = document.getElementById('header-search');
                if (headerInput) headerInput.value = e.target.value;
                renderRecipes();
            });
            // Handle Enter key - close popup but keep search results
            mobileSearchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    toggleMobileSearch(false, true); // keepSearch = true
                }
            });
        }
        // Mobile search submit button
        const mobileSearchSubmit = document.getElementById('mobile-search-submit');
        if (mobileSearchSubmit) {
            mobileSearchSubmit.addEventListener('click', () => {
                toggleMobileSearch(false, true); // keepSearch = true
            });
        }

        // Photo import
        if (elements.btnPhotoImport) {
            elements.btnPhotoImport.addEventListener('click', () => {
                elements.addRecipeDropdown.hidden = true;
                elements.btnAddRecipe.parentElement.classList.remove('open');
                openPhotoImportModal();
            });
        }
        if (elements.photoImportArea) {
            elements.photoImportArea.addEventListener('click', () => {
                elements.photoFile.click();
            });
            elements.photoImportArea.addEventListener('dragover', (e) => {
                e.preventDefault();
                elements.photoImportArea.style.borderColor = 'var(--color-primary)';
            });
            elements.photoImportArea.addEventListener('dragleave', () => {
                elements.photoImportArea.style.borderColor = '';
            });
            elements.photoImportArea.addEventListener('drop', (e) => {
                e.preventDefault();
                elements.photoImportArea.style.borderColor = '';
                handlePhotoSelect(e.dataTransfer.files);
            });
        }
        if (elements.photoFile) {
            elements.photoFile.addEventListener('change', (e) => {
                handlePhotoSelect(e.target.files);
                e.target.value = '';
            });
        }
        if (elements.btnProcessPhoto) {
            elements.btnProcessPhoto.addEventListener('click', processCookbookPhoto);
        }

        // Paste import: fill the form as soon as something is pasted
        elements.pasteImportText.addEventListener('paste', (e) => {
            const html = e.clipboardData?.getData('text/html') || '';
            const heading = html && new DOMParser().parseFromString(html, 'text/html').querySelector('h1');
            const title = heading ? heading.textContent.replace(/\s+/g, ' ').trim() : '';
            setTimeout(() => handlePasteImport(elements.pasteImportText.value, title), 0);
        });
        elements.btnPasteImport.addEventListener('click', () => handlePasteImport(elements.pasteImportText.value));

        // Bookmarklet
        window.addEventListener('hashchange', checkClippedRecipe);
        elements.bookmarkletDrag.addEventListener('click', (e) => {
            e.preventDefault();
            showToast('Drag this button to your bookmarks bar!');
        });

        // Header search
        elements.headerSearch.addEventListener('input', handleSearch);

        // Sidebar navigation
        document.querySelectorAll('.sidebar-item[data-filter]').forEach(item => {
            item.addEventListener('click', () => {
                handleSidebarFilter(item.dataset.filter);
            });
        });

        // Sidebar tags - event delegation
        elements.sidebarTags.addEventListener('click', (e) => {
            const item = e.target.closest('.sidebar-item');
            if (item && item.dataset.filter) {
                handleSidebarFilter(item.dataset.filter);
            }
        });

        // Sidebar folders - event delegation
        elements.sidebarFolders.addEventListener('click', (e) => {
            const deleteBtn = e.target.closest('.sidebar-folder-delete');
            if (deleteBtn) {
                e.stopPropagation();
                const folderId = deleteBtn.dataset.folderId;
                const folders = getFolders();
                const folder = folders.find(f => f.id === folderId);
                if (folder && confirm(`Delete folder "${folder.name}"? Recipes will not be deleted.`)) {
                    deleteFolder(folderId);
                    showToast('Folder deleted');
                }
                return;
            }

            const item = e.target.closest('.sidebar-item');
            if (item && item.dataset.filter) {
                handleSidebarFilter(item.dataset.filter);
            }
        });

        // Add folder button
        elements.btnAddFolder.addEventListener('click', () => {
            const folderName = prompt('Enter folder name:');
            if (folderName && folderName.trim()) {
                const folder = addFolder(folderName.trim());
                if (folder) {
                    renderFolders();
                    showToast(`Created folder "${folder.name}"`);
                } else {
                    showToast('Folder already exists');
                }
            }
        });

        // Meal Planning - Add new meal plan
        if (elements.btnAddMealPlan) {
            elements.btnAddMealPlan.addEventListener('click', async () => {
                const planName = prompt('Enter meal plan name (e.g., "Week of Jan 15"):');
                if (planName && planName.trim()) {
                    const plan = await addMealPlan(planName.trim());
                    if (plan) {
                        renderMealPlans();
                        showToast(`Created meal plan "${plan.name}"`);
                    } else {
                        showToast('Meal plan with that name already exists');
                    }
                }
            });
        }

        // Meal Planning - Click on meal plan or delete
        if (elements.sidebarMealPlans) {
            elements.sidebarMealPlans.addEventListener('click', (e) => {
                const deleteBtn = e.target.closest('.sidebar-folder-delete');
                if (deleteBtn) {
                    e.stopPropagation();
                    const planId = deleteBtn.dataset.planId;
                    const plans = getMealPlans();
                    const plan = plans.find(p => p.id === planId);
                    if (plan && confirm(`Delete meal plan "${plan.name}"?`)) {
                        deleteMealPlan(planId);
                        showToast('Meal plan deleted');
                    }
                    return;
                }

                const item = e.target.closest('.sidebar-item');
                if (item && item.dataset.filter) {
                    handleSidebarFilter(item.dataset.filter);
                }
            });

            // Double-click to rename
            elements.sidebarMealPlans.addEventListener('dblclick', (e) => {
                const item = e.target.closest('.sidebar-item');
                if (item && item.dataset.filter && item.dataset.filter.startsWith('mealplan:')) {
                    const planId = item.dataset.filter.replace('mealplan:', '');
                    const plans = getMealPlans();
                    const plan = plans.find(p => p.id === planId);
                    if (plan) {
                        const newName = prompt('Enter new name:', plan.name);
                        if (newName && newName.trim() && newName.trim() !== plan.name) {
                            renameMealPlan(planId, newName.trim());
                            showToast('Meal plan renamed');
                        }
                    }
                }
            });
        }

        // Meal Plan Modal - Add to meal plan button
        if (elements.btnAddToMealPlan) {
            elements.btnAddToMealPlan.addEventListener('click', () => {
                const recipeId = elements.mealPlanRecipeId.value;
                const planId = elements.mealPlanSelect.value;
                const day = elements.mealPlanDay.value;

                if (!planId) {
                    showToast('Please select a meal plan');
                    return;
                }

                if (addRecipeToMealPlan(recipeId, planId, day)) {
                    const plan = getMealPlans().find(p => p.id === planId);
                    const dayName = day.charAt(0).toUpperCase() + day.slice(1);
                    showToast(`Added to ${plan?.name || 'meal plan'} (${dayName})`);
                    closeModal(elements.modalMealPlan);
                }
            });
        }

        // Meal Plan Modal - Create new plan button
        if (elements.btnCreateMealPlanModal) {
            elements.btnCreateMealPlanModal.addEventListener('click', async () => {
                const planName = prompt('Enter meal plan name (e.g., "Week of Jan 15"):');
                if (planName && planName.trim()) {
                    const plan = await addMealPlan(planName.trim());
                    if (plan) {
                        renderMealPlans();
                        // Refresh the modal
                        const recipeId = elements.mealPlanRecipeId.value;
                        openMealPlanModal(recipeId);
                        elements.mealPlanSelect.value = plan.id;
                        showToast(`Created meal plan "${plan.name}"`);
                    } else {
                        showToast('Meal plan with that name already exists');
                    }
                }
            });
        }

        // Handle clicks on body-mounted card dropdown items, and close menus when clicking outside
        document.addEventListener('click', async (e) => {
            // If clicking on an action inside the body-mounted dropdown, handle it
            if (openCardMenu && openCardMenu._dropdown && openCardMenu._dropdown.contains(e.target)) {
                const btn = e.target.closest('[data-action]');
                if (btn) {
                    e.stopPropagation();
                    e.preventDefault();
                    await handleCardDropdownAction(btn.dataset.action, btn, openCardMenu._recipeId);
                }
                return;
            }
            // Close menus when clicking outside the menu container
            if (!e.target.closest('.card-menu-container')) {
                closeAllCardMenus();
            }
        });

        // Form
        elements.recipeForm.addEventListener('submit', handleFormSubmit);
        elements.btnFetchUrl.addEventListener('click', handleFetchUrl);

        // Image preview
        document.getElementById('recipe-image').addEventListener('input', (e) => {
            const url = e.target.value.trim();
            if (url) {
                elements.imagePreview.style.backgroundImage = `url(${url})`;
                elements.imagePreview.hidden = false;
            } else {
                elements.imagePreview.hidden = true;
            }
        });

        // Image upload
        if (elements.btnUploadImage) {
            elements.btnUploadImage.addEventListener('click', () => {
                elements.recipeImageFile.click();
            });
        }
        if (elements.recipeImageFile) {
            elements.recipeImageFile.addEventListener('change', async (e) => {
                const file = e.target.files[0];
                if (file && file.type.startsWith('image/')) {
                    try {
                        // Compress cover image before storing
                        const compressedDataUrl = await compressImage(file);
                        document.getElementById('recipe-image').value = compressedDataUrl;
                        elements.imagePreview.style.backgroundImage = `url(${compressedDataUrl})`;
                        elements.imagePreview.hidden = false;
                    } catch (err) {
                        console.error('Error compressing image:', err);
                        showToast('Error processing image');
                    }
                }
            });
        }

        // Edit modal photo upload
        const editPhotoUpload = document.getElementById('edit-photo-upload');
        const btnEditUploadPhotos = document.getElementById('btn-edit-upload-photos');
        const editPhotosPreview = document.getElementById('edit-photos-preview');
        let editPendingPhotos = [];

        if (btnEditUploadPhotos && editPhotoUpload) {
            btnEditUploadPhotos.addEventListener('click', () => {
                editPhotoUpload.click();
            });

            editPhotoUpload.addEventListener('change', async (e) => {
                const files = Array.from(e.target.files);
                for (const file of files) {
                    if (file && file.type.startsWith('image/')) {
                        try {
                            // Compress image before storing
                            const compressedDataUrl = await compressImage(file);
                            editPendingPhotos.push({ dataUrl: compressedDataUrl });
                            renderEditPhotosPreview();
                        } catch (err) {
                            console.error('Error compressing image:', err);
                            showToast('Error processing image');
                        }
                    }
                }
                e.target.value = ''; // Reset file input
            });
        }

        function renderEditPhotosPreview() {
            if (!editPhotosPreview) return;

            // Get existing photos from the recipe being edited
            const existingPhotosJson = document.getElementById('recipe-photos')?.value || '[]';
            let existingPhotos = [];
            try {
                existingPhotos = JSON.parse(existingPhotosJson);
            } catch (e) {
                existingPhotos = [];
            }

            // Combine existing and pending photos
            const allPhotos = [...existingPhotos, ...editPendingPhotos];

            editPhotosPreview.innerHTML = allPhotos.map((photo, index) => {
                const photoUrl = photo.dataUrl || photo.storageUrl || photo;
                return `
                    <div class="edit-photo-item" style="background-image: ${cssImage(photoUrl)}" data-index="${index}">
                        <button type="button" class="remove-photo" data-index="${index}">&times;</button>
                    </div>
                `;
            }).join('');

            // Add remove handlers
            editPhotosPreview.querySelectorAll('.remove-photo').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    const index = parseInt(btn.dataset.index);
                    if (index < existingPhotos.length) {
                        // Remove from existing photos
                        existingPhotos.splice(index, 1);
                        document.getElementById('recipe-photos').value = JSON.stringify(existingPhotos);
                    } else {
                        // Remove from pending photos
                        const pendingIndex = index - existingPhotos.length;
                        editPendingPhotos.splice(pendingIndex, 1);
                    }
                    renderEditPhotosPreview();
                });
            });

            // Update hidden field with combined photos
            const combinedPhotos = [...existingPhotos, ...editPendingPhotos];
            document.getElementById('recipe-photos').value = JSON.stringify(combinedPhotos);
        }

        // Clear pending photos when opening add modal
        const originalOpenAddModal = openAddModal;
        openAddModal = function(showUrl = false) {
            editPendingPhotos = [];
            if (editPhotosPreview) editPhotosPreview.innerHTML = '';
            originalOpenAddModal(showUrl);
        };

        // Load existing photos when opening edit modal
        const originalOpenEditModal = openEditModal;
        openEditModal = function(id) {
            editPendingPhotos = [];
            originalOpenEditModal(id);
            // Render existing photos after modal opens
            setTimeout(renderEditPhotosPreview, 100);
        };

        // Tag suggestions
        document.querySelectorAll('.tag-suggestion').forEach(btn => {
            btn.addEventListener('click', () => {
                const tagsInput = document.getElementById('recipe-tags');
                const currentTags = tagsInput.value.split(',').map(t => t.trim()).filter(Boolean);
                if (!currentTags.includes(btn.dataset.tag)) {
                    currentTags.push(btn.dataset.tag);
                    tagsInput.value = currentTags.join(', ');
                }
            });
        });

        // View modal actions
        document.getElementById('btn-open-new-tab').addEventListener('click', () => {
            if (currentViewingRecipe) {
                const url = `${window.location.pathname}?recipe=${currentViewingRecipe.id}`;
                window.open(url, '_blank');
            }
        });

        document.getElementById('btn-edit-recipe').addEventListener('click', () => {
            if (currentViewingRecipe) {
                const recipeId = currentViewingRecipe.id;
                closeModal(elements.modalView);
                openEditModal(recipeId);
            }
        });

        document.getElementById('btn-delete-recipe').addEventListener('click', async () => {
            if (currentViewingRecipe && confirm('Delete this recipe?')) {
                const recipeId = currentViewingRecipe.id;
                closeModal(elements.modalView);
                deleteRecipeById(recipeId);
                renderRecipes();
                renderTagsFilter();
                renderFolders();
            }
        });

        // Suggestion approve/dismiss buttons in view modal
        const approveBtn = document.getElementById('btn-approve-suggestion');
        const dismissBtn = document.getElementById('btn-dismiss-suggestion');

        if (approveBtn) {
            approveBtn.addEventListener('click', () => {
                if (currentViewingRecipe) {
                    closeModal(elements.modalView);
                    approveRecipe(currentViewingRecipe.id);
                }
            });
        }

        if (dismissBtn) {
            dismissBtn.addEventListener('click', () => {
                if (currentViewingRecipe) {
                    closeModal(elements.modalView);
                    dismissRecipe(currentViewingRecipe.id);
                }
            });
        }

        // Image upload in view modal
        const viewImageUpload = document.getElementById('view-image-upload');
        const btnUploadViewImage = document.getElementById('btn-upload-view-image');
        const uploadPreview = document.getElementById('upload-preview');
        const uploadPreviewContainer = document.getElementById('upload-preview-container');
        const setAsCoverLabel = document.getElementById('set-as-cover-label');
        const setAsCoverCheckbox = document.getElementById('set-as-cover');
        const btnSaveUploadedImage = document.getElementById('btn-save-uploaded-image');
        const btnCancelUpload = document.getElementById('btn-cancel-upload');
        let pendingUploadDataUrl = null;

        if (btnUploadViewImage && viewImageUpload) {
            btnUploadViewImage.addEventListener('click', () => {
                viewImageUpload.click();
            });

            viewImageUpload.addEventListener('change', async (e) => {
                const file = e.target.files[0];
                if (!file) return;

                try {
                    // Compress image before storing
                    pendingUploadDataUrl = await compressImage(file);
                    uploadPreview.style.backgroundImage = `url(${pendingUploadDataUrl})`;
                    uploadPreviewContainer.hidden = false;
                    setAsCoverLabel.hidden = false;
                } catch (err) {
                    console.error('Error compressing image:', err);
                    showToast('Error processing image');
                }
                e.target.value = ''; // Reset file input
            });
        }

        if (btnSaveUploadedImage) {
            btnSaveUploadedImage.addEventListener('click', async () => {
                if (!pendingUploadDataUrl || !currentViewingRecipe) return;

                const setAsCover = setAsCoverCheckbox?.checked;
                btnSaveUploadedImage.disabled = true;
                btnSaveUploadedImage.textContent = 'Saving...';

                try {
                    const recipe = currentViewingRecipe;
                    // Image is already compressed, store directly
                    const imageUrl = pendingUploadDataUrl;

                    // Update recipe
                    const updates = {};

                    if (setAsCover) {
                        updates.image = imageUrl;
                    } else {
                        // Add to photos array
                        const photos = recipe.photos || [];
                        photos.push({ dataUrl: imageUrl });
                        updates.photos = photos;
                    }

                    updateRecipe(recipe.id, updates);

                    // Refresh the view
                    pendingUploadDataUrl = null;
                    uploadPreviewContainer.hidden = true;
                    setAsCoverLabel.hidden = true;
                    if (setAsCoverCheckbox) setAsCoverCheckbox.checked = false;

                    // Refresh the modal view and recipe list
                    openViewModal(recipe.id);
                    renderRecipes();
                    showToast(setAsCover ? 'Cover image updated!' : 'Image added!');
                } catch (error) {
                    console.error('Error saving image:', error);
                    showToast('Error saving image. Try a smaller image.');
                } finally {
                    btnSaveUploadedImage.disabled = false;
                    btnSaveUploadedImage.textContent = 'Save Image';
                }
            });
        }

        if (btnCancelUpload) {
            btnCancelUpload.addEventListener('click', () => {
                pendingUploadDataUrl = null;
                uploadPreviewContainer.hidden = true;
                setAsCoverLabel.hidden = true;
                if (setAsCoverCheckbox) setAsCoverCheckbox.checked = false;
            });
        }

        // View modal folder dropdown
        if (elements.btnAddToFolder) {
            elements.btnAddToFolder.addEventListener('click', (e) => {
                e.stopPropagation();
                populateViewFolderList();
                elements.viewFolderDropdown.hidden = !elements.viewFolderDropdown.hidden;
            });
        }
        if (elements.btnViewNewFolder) {
            elements.btnViewNewFolder.addEventListener('click', () => {
                const folderName = prompt('Enter folder name:');
                if (folderName && folderName.trim()) {
                    const folder = addFolder(folderName.trim());
                    if (folder && currentViewingRecipe) {
                        addRecipeToFolder(currentViewingRecipe.id, folder.id);
                        showToast(`Added to "${folder.name}"`);
                        renderFolders();
                    }
                }
                elements.viewFolderDropdown.hidden = true;
            });
        }
        if (elements.viewFolderList) {
            elements.viewFolderList.addEventListener('click', (e) => {
                const btn = e.target.closest('.view-folder-item');
                if (btn && currentViewingRecipe) {
                    const folderId = btn.dataset.folderId;
                    const isInFolder = currentViewingRecipe.folders && currentViewingRecipe.folders.includes(folderId);
                    if (isInFolder) {
                        removeRecipeFromFolder(currentViewingRecipe.id, folderId);
                        showToast('Removed from folder');
                    } else {
                        addRecipeToFolder(currentViewingRecipe.id, folderId);
                        showToast('Added to folder');
                    }
                    currentViewingRecipe = getRecipeById(currentViewingRecipe.id);
                    populateViewFolderList();
                    renderFolders();
                }
            });
        }

        // Close folder dropdown when clicking elsewhere
        document.addEventListener('click', (e) => {
            if (elements.viewFolderDropdown && !elements.viewFolderDropdown.hidden) {
                if (!e.target.closest('.view-folder-menu')) {
                    elements.viewFolderDropdown.hidden = true;
                }
            }
        });

        // View photos gallery - lightbox
        if (elements.viewPhotosGallery) {
            elements.viewPhotosGallery.addEventListener('click', (e) => {
                const photoItem = e.target.closest('.view-photo-item');
                if (photoItem && currentViewingRecipe && currentViewingRecipe.photos) {
                    const index = parseInt(photoItem.dataset.index);
                    openLightbox(currentViewingRecipe.photos, index);
                }
            });
        }

        // Lightbox controls
        if (elements.photoLightbox) {
            elements.photoLightbox.querySelectorAll('[data-close-lightbox]').forEach(el => {
                el.addEventListener('click', closeLightbox);
            });
            elements.lightboxPrev.addEventListener('click', lightboxPrev);
            elements.lightboxNext.addEventListener('click', lightboxNext);
        }

        // Modal close - using event delegation for reliability
        document.addEventListener('click', (e) => {
            // Check if clicked on backdrop
            if (e.target.classList.contains('modal-backdrop') || e.target.hasAttribute('data-close-modal')) {
                e.preventDefault();
                closeAllModals();
                return;
            }

            // Check if clicked on close button or its children (like the SVG)
            const closeBtn = e.target.closest('.modal-close-btn');
            if (closeBtn) {
                e.preventDefault();
                e.stopPropagation();
                closeAllModals();
                return;
            }
        });

        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                // Cooking mode closes itself and returns to the recipe
                if (elements.cookingMode.open) return;
                // Exit bulk select mode first
                if (bulkSelectMode) {
                    exitBulkSelectMode();
                    return;
                }
                if (!elements.photoLightbox.hidden) {
                    closeLightbox();
                } else {
                    closeAllModals();
                }
            }

            // Lightbox navigation
            if (!elements.photoLightbox.hidden) {
                if (e.key === 'ArrowLeft') lightboxPrev();
                if (e.key === 'ArrowRight') lightboxNext();
            }

            // Ctrl/Cmd + K for search
            if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
                e.preventDefault();
                elements.headerSearch.focus();
            }
        });

        // View toggle (Grid/List)
        if (elements.btnGridView) {
            elements.btnGridView.addEventListener('click', () => {
                setViewMode('grid');
            });
        }
        if (elements.btnListView) {
            elements.btnListView.addEventListener('click', () => {
                setViewMode('list');
            });
        }

        // Time filter
        setupSorting();
        if (elements.btnTimeFilter) {
            elements.btnTimeFilter.addEventListener('click', (e) => {
                e.stopPropagation();
                elements.timeFilterDropdown.hidden = !elements.timeFilterDropdown.hidden;
                // Close other dropdowns
                elements.addRecipeDropdown.hidden = true;
                elements.dropdownMenu.hidden = true;
                if (elements.bulkFolderDropdown) elements.bulkFolderDropdown.hidden = true;
            });
        }
        if (elements.timeFilterDropdown) {
            elements.timeFilterDropdown.addEventListener('click', (e) => {
                const option = e.target.closest('.time-filter-option');
                if (option) {
                    const timeValue = option.dataset.time;
                    setTimeFilter(timeValue);
                    elements.timeFilterDropdown.hidden = true;
                }
            });
        }

        // Close time filter dropdown when clicking elsewhere
        document.addEventListener('click', (e) => {
            if (elements.timeFilterDropdown && !elements.timeFilterDropdown.hidden) {
                if (!e.target.closest('.time-filter-container')) {
                    elements.timeFilterDropdown.hidden = true;
                }
            }
        });

        // Bulk selection toggle
        if (elements.btnBulkSelect) {
            elements.btnBulkSelect.addEventListener('click', () => {
                if (bulkSelectMode) {
                    exitBulkSelectMode();
                } else {
                    enterBulkSelectMode();
                }
            });
        }

        // Bulk actions
        if (elements.btnSelectAll) {
            elements.btnSelectAll.addEventListener('click', toggleSelectAll);
        }
        if (elements.btnBulkCancel) {
            elements.btnBulkCancel.addEventListener('click', exitBulkSelectMode);
        }
        if (elements.btnBulkDelete) {
            elements.btnBulkDelete.addEventListener('click', handleBulkDelete);
        }
        if (elements.btnBulkAddFolder) {
            elements.btnBulkAddFolder.addEventListener('click', (e) => {
                e.stopPropagation();
                populateBulkFolderList();
                elements.bulkFolderDropdown.hidden = false;
            });
        }
        if (elements.btnCloseBulkFolder) {
            elements.btnCloseBulkFolder.addEventListener('click', () => {
                elements.bulkFolderDropdown.hidden = true;
            });
        }
        if (elements.btnBulkNewFolder) {
            elements.btnBulkNewFolder.addEventListener('click', () => {
                const folderName = prompt('Enter folder name:');
                if (folderName && folderName.trim()) {
                    const folder = addFolder(folderName.trim());
                    if (folder) {
                        addSelectedRecipesToFolder(folder.id);
                        elements.bulkFolderDropdown.hidden = true;
                        renderFolders();
                        showToast(`Added ${selectedRecipes.size} recipe(s) to "${folder.name}"`);
                    }
                }
            });
        }
        if (elements.bulkFolderList) {
            elements.bulkFolderList.addEventListener('click', (e) => {
                const item = e.target.closest('.dropdown-item');
                if (item && item.dataset.folderId) {
                    addSelectedRecipesToFolder(item.dataset.folderId);
                    elements.bulkFolderDropdown.hidden = true;
                    const folder = getFolders().find(f => f.id === item.dataset.folderId);
                    renderFolders();
                    showToast(`Added ${selectedRecipes.size} recipe(s) to "${folder?.name || 'folder'}"`);
                }
            });
        }

        // Close bulk folder dropdown when clicking elsewhere
        document.addEventListener('click', (e) => {
            if (elements.bulkFolderDropdown && !elements.bulkFolderDropdown.hidden) {
                if (!e.target.closest('.bulk-folder-dropdown') && !e.target.closest('#btn-bulk-add-folder')) {
                    elements.bulkFolderDropdown.hidden = true;
                }
            }
        });

        // Bulk Meal Plan event listeners
        if (elements.btnBulkAddMealPlan) {
            elements.btnBulkAddMealPlan.addEventListener('click', (e) => {
                e.stopPropagation();
                populateBulkMealPlanList();
                elements.bulkMealPlanDropdown.hidden = false;
            });
        }
        if (elements.btnCloseBulkMealPlan) {
            elements.btnCloseBulkMealPlan.addEventListener('click', () => {
                elements.bulkMealPlanDropdown.hidden = true;
                if (elements.bulkDaySelect) elements.bulkDaySelect.hidden = true;
                selectedMealPlanId = null;
            });
        }
        if (elements.btnBulkNewMealPlan) {
            elements.btnBulkNewMealPlan.addEventListener('click', async () => {
                const planName = prompt('Enter meal plan name (e.g., "Week of Jan 15"):');
                if (planName && planName.trim()) {
                    const plan = await addMealPlan(planName.trim());
                    if (plan) {
                        renderMealPlans();
                        populateBulkMealPlanList();
                        showToast(`Created meal plan "${plan.name}"`);
                    } else {
                        showToast('Meal plan with that name already exists');
                    }
                }
            });
        }
        if (elements.bulkMealPlanList) {
            elements.bulkMealPlanList.addEventListener('click', (e) => {
                const item = e.target.closest('.dropdown-item');
                if (item && item.dataset.planId) {
                    // Select this meal plan and show day selection
                    selectedMealPlanId = item.dataset.planId;
                    // Highlight selected plan
                    elements.bulkMealPlanList.querySelectorAll('.dropdown-item').forEach(el => {
                        el.classList.toggle('in-folder', el.dataset.planId === selectedMealPlanId);
                    });
                    // Show day selection
                    if (elements.bulkDaySelect) {
                        elements.bulkDaySelect.hidden = false;
                    }
                }
            });
        }
        if (elements.btnBulkAddToDay) {
            elements.btnBulkAddToDay.addEventListener('click', () => {
                if (!selectedMealPlanId) {
                    showToast('Please select a meal plan first');
                    return;
                }
                const day = elements.bulkMealPlanDaySelect?.value || 'monday';
                const count = addSelectedRecipesToMealPlan(selectedMealPlanId, day);
                if (count > 0) {
                    const plan = getMealPlans().find(p => p.id === selectedMealPlanId);
                    const dayName = day.charAt(0).toUpperCase() + day.slice(1);
                    showToast(`Added ${count} recipe(s) to ${plan?.name || 'meal plan'} (${dayName})`);
                }
                elements.bulkMealPlanDropdown.hidden = true;
                if (elements.bulkDaySelect) elements.bulkDaySelect.hidden = true;
                selectedMealPlanId = null;
            });
        }

        // Close bulk meal plan dropdown when clicking elsewhere
        document.addEventListener('click', (e) => {
            if (elements.bulkMealPlanDropdown && !elements.bulkMealPlanDropdown.hidden) {
                if (!e.target.closest('.bulk-folder-dropdown') && !e.target.closest('#btn-bulk-add-meal-plan')) {
                    elements.bulkMealPlanDropdown.hidden = true;
                    if (elements.bulkDaySelect) elements.bulkDaySelect.hidden = true;
                    selectedMealPlanId = null;
                }
            }
        });

        // Meal Plan Header Actions
        if (elements.btnRenameMealPlan) {
            elements.btnRenameMealPlan.addEventListener('click', () => {
                if (!currentFilter.startsWith('mealplan:')) return;
                const planId = currentFilter.replace('mealplan:', '');
                const plans = getMealPlans();
                const plan = plans.find(p => p.id === planId);
                if (plan) {
                    const newName = prompt('Enter new name:', plan.name);
                    if (newName && newName.trim() && newName.trim() !== plan.name) {
                        renameMealPlan(planId, newName.trim());
                        elements.contentTitle.textContent = newName.trim();
                        showToast('Meal plan renamed');
                    }
                }
            });
        }
        if (elements.btnShoppingList) {
            elements.btnShoppingList.addEventListener('click', () => {
                if (!currentFilter.startsWith('mealplan:')) return;
                const planId = currentFilter.replace('mealplan:', '');
                openShoppingList(planId);
            });
        }

        setupShoppingList();

        // Recipe picker search
        if (elements.recipePickerSearch) {
            elements.recipePickerSearch.addEventListener('input', (e) => {
                populateRecipePicker(e.target.value);
            });
        }

        // Set up meal plan drag and drop
        setupMealPlanDragDrop();
    }

    // ============================================
    // Service Worker Registration
    // ============================================

    function registerServiceWorker() {
        if ('serviceWorker' in navigator) {
            // A new version has taken over: reload to use it, unless that would interrupt something
            const isUpdate = Boolean(navigator.serviceWorker.controller);
            let reloading = false;
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                if (!isUpdate || reloading || document.querySelector('.modal:not([hidden]), dialog[open]')) return;
                reloading = true;
                window.location.reload();
            });

            window.addEventListener('load', () => {
                navigator.serviceWorker.register('sw.js')
                    .then(registration => {
                        console.log('SW registered:', registration.scope);

                        // Check for updates immediately and periodically
                        registration.update();

                        // Check for updates every 5 minutes
                        setInterval(() => {
                            registration.update();
                        }, 5 * 60 * 1000);
                    })
                    .catch(error => {
                        console.log('SW registration failed:', error);
                    });
            });
        }
    }

    // ============================================
    // Auth Overlay
    // ============================================

    function showAuthOverlay() {
        const overlay = document.getElementById('auth-overlay');
        if (overlay) {
            overlay.hidden = false;
            document.body.style.overflow = 'hidden';
        }
    }

    function hideAuthOverlay() {
        const overlay = document.getElementById('auth-overlay');
        if (overlay) {
            overlay.hidden = true;
            document.body.style.overflow = '';
        }
    }

    function showAuthSection(name) {
        ['question', 'sign-in', 'not-ivy'].forEach(section => {
            document.getElementById(`auth-${section}-section`).hidden = section !== name;
        });
        document.getElementById('auth-password').value = '';
        showSignInMessage('');
    }

    function showSignInMessage(message, isError = false) {
        const element = document.getElementById('auth-sign-in-message');
        element.textContent = message;
        element.hidden = !message;
        element.classList.toggle('auth-error', isError);
    }

    function showSignIn(message = '') {
        if (!document.getElementById('auth-overlay').hidden) return;
        showAuthSection('sign-in');
        showSignInMessage(message);
        showAuthOverlay();
        document.getElementById('auth-email').focus();
    }

    async function handleLogout() {
        // This device was in Ivy mode from before there were accounts
        if (isIvy && !signedIn) {
            showSignIn();
            return;
        }

        const wasSignedIn = signedIn;
        localStorage.removeItem(AUTH_KEY);
        isIvy = false;
        signedIn = false;
        if (wasSignedIn) {
            try {
                await auth.signOut();
            } catch (e) {
                console.error('Error signing out:', e);
            }
        }
        updateUIForAuth();
        showAuthSection('question');
        showAuthOverlay();
        if (wasSignedIn) showToast('Logged out successfully');
    }

    function signInErrorMessage(error) {
        switch (error.code) {
            case 'auth/operation-not-allowed':
            case 'auth/configuration-not-found':
                return "Signing in hasn't been set up yet. See FIREBASE_SETUP.md.";
            case 'auth/network-request-failed':
                return "Can't connect. Check your internet and try again.";
            case 'auth/too-many-requests':
                return 'Too many tries. Wait a few minutes, or reset your password.';
            case 'auth/invalid-email':
                return "That doesn't look like an email address.";
            case 'auth/wrong-password':
            case 'auth/user-not-found':
            case 'auth/invalid-credential':
            case 'auth/invalid-login-credentials':
                return "That's not right. Try again!";
            default:
                return `Couldn't sign in (${error.code || error.message}).`;
        }
    }

    function startAuth() {
        if (!auth) return;
        auth.onAuthStateChanged((user) => {
            signedIn = Boolean(user);
            if (!signedIn) {
                updateUIForAuth();
                return;
            }
            setAuth(true);
            hideAuthOverlay();
            updateUIForAuth();
            renderFolders();
            renderMealPlans();
            // Send anything that was refused or queued before signing in
            Object.values(collections).forEach(pushPending);
        });
    }

    function setupAuthOverlay() {
        const emailInput = document.getElementById('auth-email');
        const passwordInput = document.getElementById('auth-password');
        const submitBtn = document.getElementById('auth-submit-password');

        document.getElementById('auth-yes').addEventListener('click', () => {
            showAuthSection('sign-in');
            emailInput.focus();
        });
        document.getElementById('auth-no').addEventListener('click', () => showAuthSection('not-ivy'));

        document.getElementById('auth-sign-in-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!auth) {
                showSignInMessage("Can't connect. Check your internet, then reload the page.", true);
                return;
            }
            submitBtn.disabled = true;
            showSignInMessage('');
            try {
                await auth.signInWithEmailAndPassword(emailInput.value.trim(), passwordInput.value);
                passwordInput.value = '';
                showToast('hi bh (:');
                // Check for new suggestions after a brief delay
                setTimeout(checkForNewSuggestions, 500);
            } catch (error) {
                showSignInMessage(signInErrorMessage(error), true);
                passwordInput.value = '';
                passwordInput.focus();
            } finally {
                submitBtn.disabled = false;
            }
        });

        document.getElementById('auth-forgot').addEventListener('click', async () => {
            const email = emailInput.value.trim();
            if (!email || !auth) {
                showSignInMessage('Type your email address above first.', true);
                emailInput.focus();
                return;
            }
            try {
                await auth.sendPasswordResetEmail(email);
            } catch (error) {
                if (error.code !== 'auth/user-not-found') {
                    showSignInMessage(signInErrorMessage(error), true);
                    return;
                }
            }
            showSignInMessage('If that address has an account, a reset email is on its way.');
        });

        document.getElementById('auth-cancel').addEventListener('click', () => {
            if (localStorage.getItem(AUTH_KEY)) hideAuthOverlay();
            else showAuthSection('question');
        });

        document.getElementById('auth-continue').addEventListener('click', () => {
            setAuth(false);
            hideAuthOverlay();
            updateUIForAuth();
            renderFolders();
            // Non-Ivy users don't get a toast, the message is shown in the auth overlay
        });
    }

    function updateUIForAuth() {
        // Update UI based on whether user is Ivy or not
        const addRecipeBtn = document.getElementById('btn-add-recipe');
        const addFolderBtn = document.getElementById('btn-add-folder');
        const addMealPlanBtn = document.getElementById('btn-add-meal-plan');
        const bulkSelectBtn = document.getElementById('btn-bulk-select');
        const mealPlanActions = document.getElementById('meal-plan-actions');

        // Visitors can suggest one recipe at a time, but not import whole lists
        elements.btnImport.hidden = !isIvy;
        elements.btnBulkImport.hidden = !isIvy;

        if (!isIvy) {
            // Change "Add Recipe" to "Suggest Recipe" for non-Ivy users
            if (addRecipeBtn) {
                addRecipeBtn.innerHTML = `
                    + Suggest Recipe
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="6 9 12 15 18 9"></polyline>
                    </svg>
                `;
            }
            // Hide add folder button for non-Ivy users
            if (addFolderBtn) {
                addFolderBtn.style.display = 'none';
            }
            // Hide add meal plan button for non-Ivy users
            if (addMealPlanBtn) {
                addMealPlanBtn.style.display = 'none';
            }
            // Hide bulk select button for non-Ivy users (they can't delete or organize)
            if (bulkSelectBtn) {
                bulkSelectBtn.style.display = 'none';
            }
            // Hide meal plan actions (rename, copy ingredients) for non-Ivy users
            if (mealPlanActions) {
                mealPlanActions.style.display = 'none';
            }
        } else {
            if (addRecipeBtn) {
                addRecipeBtn.innerHTML = `
                    + Add Recipe
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="6 9 12 15 18 9"></polyline>
                    </svg>
                `;
            }
            if (addFolderBtn) {
                addFolderBtn.style.display = '';
            }
            if (addMealPlanBtn) {
                addMealPlanBtn.style.display = '';
            }
            if (bulkSelectBtn) {
                bulkSelectBtn.style.display = '';
            }
            if (mealPlanActions) {
                mealPlanActions.style.display = '';
            }
        }

        // Update logout button text
        const logoutText = document.getElementById('logout-text');
        if (logoutText) {
            logoutText.textContent = signedIn ? 'Log Out (Ivy)' : isIvy ? 'Sign In' : 'Switch User';
        }

        // Re-render recipes to update action buttons
        renderRecipes();
    }

    // ============================================
    // Suggestions Review System
    // ============================================

    function getPendingSuggestions() {
        const recipes = getRecipes();
        const suggestedFolder = getFolders().find(f => f.name === SUGGESTED_FOLDER_NAME);
        if (!suggestedFolder) return [];

        return recipes.filter(r =>
            r.isSuggestion &&
            r.folders &&
            r.folders.includes(suggestedFolder.id)
        );
    }

    function checkForNewSuggestions() {
        if (!isIvy) return;

        const suggestions = getPendingSuggestions();
        if (suggestions.length > 0) {
            showSuggestionsModal(suggestions);
        }
    }

    function showSuggestionsModal(suggestions) {
        const modal = document.getElementById('modal-suggestions');
        const grid = document.getElementById('suggestions-grid');
        if (!modal || !grid) return;

        grid.innerHTML = '';

        suggestions.forEach(recipe => {
            const card = createSuggestionCard(recipe);
            grid.appendChild(card);
        });

        openModal(modal);
    }

    function createSuggestionCard(recipe) {
        const card = document.createElement('div');
        card.className = 'suggestion-card';
        card.dataset.id = recipe.id;

        const imageHtml = recipe.image
            ? `<div class="suggestion-card-image" style="background-image: ${cssImage(recipe.image)}"></div>`
            : `<div class="suggestion-card-placeholder">
                <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1">
                    <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path>
                </svg>
               </div>`;

        const suggestedBy = recipe.suggestedBy ? `Suggested by: ${escapeHtml(recipe.suggestedBy)}` : 'Suggested recipe';

        card.innerHTML = `
            ${imageHtml}
            <div class="suggestion-card-body">
                <h3 class="suggestion-card-title">${escapeHtml(recipe.title)}</h3>
                <p class="suggestion-card-meta">${suggestedBy}</p>
                <div class="suggestion-card-actions">
                    <button class="btn btn-approve" data-action="approve">Add to Recipes</button>
                    <button class="btn btn-dismiss" data-action="dismiss">Dismiss</button>
                </div>
            </div>
        `;

        // Click on card to view recipe
        card.querySelector('.suggestion-card-image, .suggestion-card-placeholder, .suggestion-card-title')?.addEventListener('click', () => {
            closeSuggestionsModal();
            openViewModal(recipe.id);
        });

        // Approve button
        card.querySelector('[data-action="approve"]').addEventListener('click', (e) => {
            e.stopPropagation();
            approveRecipe(recipe.id);
        });

        // Dismiss button
        card.querySelector('[data-action="dismiss"]').addEventListener('click', (e) => {
            e.stopPropagation();
            dismissRecipe(recipe.id);
        });

        return card;
    }

    function approveRecipe(recipeId) {
        const recipes = getRecipes();
        const recipe = recipes.find(r => r.id === recipeId);
        if (!recipe) return;

        // Remove the isSuggestion flag and remove from suggested folder
        const suggestedFolder = getFolders().find(f => f.name === SUGGESTED_FOLDER_NAME);

        recipe.isSuggestion = false;
        if (suggestedFolder && recipe.folders) {
            recipe.folders = recipe.folders.filter(f => f !== suggestedFolder.id);
            if (recipe.folders.length === 0) {
                delete recipe.folders;
            }
        }

        updateRecipe(recipeId, recipe);
        showToast('Recipe added to your collection!');

        // Update the suggestions modal
        refreshSuggestionsModal();
    }

    function dismissRecipe(recipeId) {
        if (confirm('Are you sure you want to dismiss this recipe suggestion? This will delete it.')) {
            deleteRecipeById(recipeId);
            showToast('Suggestion dismissed');

            // Update the suggestions modal
            refreshSuggestionsModal();
        }
    }

    function refreshSuggestionsModal() {
        const suggestions = getPendingSuggestions();
        const modal = document.getElementById('modal-suggestions');

        if (suggestions.length === 0) {
            closeSuggestionsModal();
            renderRecipes();
            renderFolders();
        } else {
            showSuggestionsModal(suggestions);
            renderRecipes();
            renderFolders();
        }
    }

    function closeSuggestionsModal() {
        const modal = document.getElementById('modal-suggestions');
        if (modal) {
            closeModal(modal);
        }
    }

    // ============================================
    // Collapsible Sections
    // ============================================

    let collapsedSections = JSON.parse(localStorage.getItem('ivys_collapsed_sections') || '{}');

    function setupCollapsibleSections() {
        const foldersLabel = document.querySelector('#folders-section .sidebar-section-label');
        const categoriesLabel = document.querySelector('#categories-section .sidebar-section-label');
        const mealPlanningLabel = document.querySelector('#meal-planning-section .sidebar-section-label');

        if (foldersLabel) {
            foldersLabel.classList.add('collapsible-header');
            foldersLabel.innerHTML = `
                <span>Folders</span>
                <svg class="collapse-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="6 9 12 15 18 9"></polyline>
                </svg>
            `;
            foldersLabel.addEventListener('click', () => toggleSection('folders'));
            if (collapsedSections.folders) {
                document.getElementById('folders-section').classList.add('collapsed');
            }
        }

        if (mealPlanningLabel) {
            mealPlanningLabel.classList.add('collapsible-header');
            mealPlanningLabel.innerHTML = `
                <span>Meal Planning</span>
                <svg class="collapse-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="6 9 12 15 18 9"></polyline>
                </svg>
            `;
            mealPlanningLabel.addEventListener('click', () => toggleSection('meal-planning'));
            if (collapsedSections['meal-planning']) {
                document.getElementById('meal-planning-section').classList.add('collapsed');
            }
        }

        if (categoriesLabel) {
            categoriesLabel.classList.add('collapsible-header');
            categoriesLabel.innerHTML = `
                <span>Categories</span>
                <svg class="collapse-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="6 9 12 15 18 9"></polyline>
                </svg>
            `;
            categoriesLabel.addEventListener('click', () => toggleSection('categories'));
            if (collapsedSections.categories) {
                document.getElementById('categories-section').classList.add('collapsed');
            }
        }
    }

    function toggleSection(sectionName) {
        const section = document.getElementById(`${sectionName}-section`);
        if (section) {
            section.classList.toggle('collapsed');
            collapsedSections[sectionName] = section.classList.contains('collapsed');
            localStorage.setItem('ivys_collapsed_sections', JSON.stringify(collapsedSections));
        }
    }

    // ============================================
    // Handle Shared Files (Web Share Target)
    // ============================================

    function handleSharedFiles() {
        // Check if this is a share target request
        const params = new URLSearchParams(window.location.search);
        const shareAction = params.get('share');
        const received = params.get('received');
        const sharedUrl = params.get('url');
        const sharedText = params.get('text');
        const sharedTitle = params.get('title');

        // Handle shared URL or text (from apps like NYT Cooking, browsers, etc.)
        let urlToFetch = sharedUrl;
        if (!urlToFetch && sharedText) {
            // Try to extract URL from shared text
            const urlMatch = sharedText.match(/https?:\/\/[^\s]+/);
            if (urlMatch) {
                urlToFetch = urlMatch[0];
            }
        }

        if (urlToFetch) {
            // Clean up URL params
            window.history.replaceState({}, '', window.location.pathname);
            // Open add modal and fetch the recipe
            setTimeout(() => {
                openAddModal(true);
                elements.recipeFetchUrl.value = urlToFetch;
                handleFetchUrl();
            }, 500);
            return;
        }

        // Listen for messages from service worker (for photo shares and updates)
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.addEventListener('message', (event) => {
                if (event.data && event.data.type === 'SHARED_FILES') {
                    const files = event.data.files;
                    if (files && files.length > 0) {
                        // Add files to selected photos
                        files.forEach(file => {
                            selectedPhotos.push({
                                file: null,
                                dataUrl: file.dataUrl
                            });
                        });
                        updatePhotoPreviewDisplay();
                        openPhotoImportModal();
                        showToast(`${files.length} photo(s) received! Add recipe details.`);
                    }
                }
            });
        }

        // Check for pending shared files in cache
        if (shareAction === 'photos' && received === 'true') {
            checkPendingShares();
            // Clean up URL
            window.history.replaceState({}, '', window.location.pathname);
        }

        // Also support launchQueue for browsers that support it
        if (shareAction === 'photos' && 'launchQueue' in window) {
            window.launchQueue.setConsumer(async (launchParams) => {
                if (launchParams.files && launchParams.files.length > 0) {
                    const fileHandles = launchParams.files;
                    for (const handle of fileHandles) {
                        const file = await handle.getFile();
                        if (file.type.startsWith('image/')) {
                            const dataUrl = await fileToDataUrl(file);
                            selectedPhotos.push({
                                file: file,
                                dataUrl: dataUrl
                            });
                        }
                    }
                    if (selectedPhotos.length > 0) {
                        updatePhotoPreviewDisplay();
                        openPhotoImportModal();
                        showToast(`${selectedPhotos.length} photo(s) received! Review and continue.`);
                    }
                }
            });
        }
    }

    async function checkPendingShares() {
        try {
            const cache = await caches.open('shared-files-temp');
            const response = await cache.match('pending-shares');
            if (response) {
                const files = await response.json();
                if (files && files.length > 0) {
                    files.forEach(file => {
                        selectedPhotos.push({
                            file: null,
                            dataUrl: file.dataUrl
                        });
                    });
                    updatePhotoPreviewDisplay();
                    openPhotoImportModal();
                    showToast(`${files.length} photo(s) received! Add recipe details.`);
                }
                // Clear the pending shares
                await cache.delete('pending-shares');
            }
        } catch (e) {
            console.error('Error checking pending shares:', e);
        }
    }

    function fileToDataUrl(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    }

    // ============================================
    // Initialize
    // ============================================

    function init() {
        // Check auth status first
        const hasAuthed = checkAuth();

        // Initialize Firebase for cloud sync
        let firebaseInitialized = false;
        try {
            firebaseInitialized = initFirebase();
        } catch (e) {
            console.error('Firebase init error:', e);
        }

        // Show what's saved on this device straight away; the cloud copy is merged in when it arrives
        renderAll();

        // CRITICAL: Always set up event listeners
        try {
            setupEventListeners();
        } catch (e) {
            console.error('CRITICAL: setupEventListeners error:', e);
        }

        try {
            initCloudSyncButton();
            if (firebaseInitialized) {
                startCloudSync();
            } else {
                settleCloud();
            }
        } catch (e) {
            console.error('Error starting cloud sync:', e);
            giveUpWaiting();
        }

        try { setupBookmarklet(); } catch (e) { console.error('setupBookmarklet error:', e); }
        try { setupAuthOverlay(); } catch (e) { console.error('setupAuthOverlay error:', e); }
        try { setupCollapsibleSections(); } catch (e) { console.error('setupCollapsibleSections error:', e); }
        try { loadViewModePreference(); } catch (e) { console.error('loadViewModePreference error:', e); }
        try { checkUrlParams(); } catch (e) { console.error('checkUrlParams error:', e); }
        try { checkClippedRecipe(); } catch (e) { console.error('checkClippedRecipe error:', e); }
        try { setupCookingMode(); resumeCookingMode(); } catch (e) { console.error('cooking mode error:', e); }
        try { handleSharedFiles(); } catch (e) { console.error('handleSharedFiles error:', e); }
        try { registerServiceWorker(); } catch (e) { console.error('registerServiceWorker error:', e); }

        // Show auth overlay if never authed before
        if (!hasAuthed) {
            try { showAuthOverlay(); } catch (e) { console.error('showAuthOverlay error:', e); }
        } else {
            try { updateUIForAuth(); } catch (e) { console.error('updateUIForAuth error:', e); }
        }

        try { startAuth(); } catch (e) { console.error('startAuth error:', e); }
    }

    // Start the app
    init();
})();
