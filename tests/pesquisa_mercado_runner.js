'use strict';
const assert = require('assert');
const { PesquisaMercadoRunner, sellerFromPage, allowedUrl, normalizeCategory, sameCategoryPage, verifiedCategoryPage, currentPageRequiresLogin, validateCheckpointTaxonomy } = require('../electron_app/main/modules/pesquisa-mercado-runner');
const { AvantSession } = require('../electron_app/main/modules/pesquisa-mercado-avant-auth');
const copy = value => JSON.parse(JSON.stringify(value));
const base = 'https://www.mercadolivre.com.br';

function harness(pages, collect, options = {}) {
    let saved = { id: 'run-1', status: 'running', revision: 0, checkpoint: {}, counters: { categories: 0, pages: 0, sellers: 0, ads: 0, pending: 0 } };
    const vendors = new Map();
    const individualAds = new Map();
    const discovery = new Map();
    const calls = [];
    const visited = [];
    const events = [];
    let url = '';
    let stopped = 0;
    const api = async (method, path, body) => {
        calls.push({ method, path, body: body && copy(body) });
        if (method === 'GET' && path.includes('/descoberta?')) {
            const query = new URL(path, base).searchParams, key = query.get('seed_key'), seed = discovery.get(key);
            return { seen: !!seed, individual_ranked: [...individualAds.values()].some(ads => ads.get(key)?.rankable),
                ...(query.has('include_status') ? { status: seed?.status || null } : {}) };
        }
        if (method === 'GET' && path.includes('/failed-seeds?')) {
            const query = new URL(path, base).searchParams;
            return { generation: saved.generation || 0, items: [...discovery.values()].filter(seed => seed.status === 'failed'
                && seed.category_key === query.get('category_key') && seed.key > (query.get('after_key') || '')).slice(0, 100) };
        }
        if (method === 'GET' && path.includes('/vendedores?')) {
            const sellerKey = new URL(path, base).searchParams.get('seller_key');
            return { items: vendors.has(sellerKey) ? [{ seller_key: sellerKey }] : [] };
        }
        if (method === 'POST') {
            if (path.endsWith('/recover-incomplete')) {
                assert.equal(body.expected_revision, saved.revision);
                const keys = saved.checkpoint.incompleteCategories.map(item => {
                    if (item && item.key) return item.key;
                    const name = typeof item === 'string' ? item : item && (item.nome || item.categoria);
                    const matches = saved.checkpoint.categories.filter(category => category.nome.toLowerCase() === String(name || '').toLowerCase());
                    if (matches.length !== 1) { const error = new Error('Ambiguous legacy category'); error.status = 409; throw error; }
                    return matches[0].key;
                });
                saved.generation = (saved.generation || 0) + 1;
                saved.status = 'running'; saved.revision += 1;
                saved.checkpoint.recovery = { version: 1, generation: saved.generation,
                    categoryKeys: [...new Set(keys)], index: 0 };
                return { job: copy(saved) };
            }
            if (body.category) saved.checkpoint = { scope: { category: copy(body.category) }, categories: [copy(body.category)], categoryIndex: 0, discoveryInitialized: true };
            return { job: copy(saved) };
        }
        if (method === 'GET') return { job: copy(saved) };
        if (method === 'PATCH') {
            if (saved.generation) assert.equal(body.generation, saved.generation);
            if (body.collect_visible === true) {
                if (saved.checkpoint.collectVisible !== true) {
                    saved = { ...saved, revision: saved.revision + 1, checkpoint: { ...saved.checkpoint, collectVisible: true } };
                }
                return { job: copy(saved) };
            }
            if (body.checkpoint.discoveredSeed) discovery.set(body.checkpoint.discoveredSeed.key, copy(body.checkpoint.discoveredSeed));
            saved = { ...saved, ...copy(body), counters: { ...saved.counters, categories: body.counters.categories,
                pages: body.counters.pages }, revision: saved.revision + 1 };
        }
        if (method === 'PUT') {
            if (saved.generation) assert.equal(body.generation, saved.generation);
            const key = body.seller.key;
            if (!individualAds.has(key)) individualAds.set(key, new Map());
            const individual = individualAds.get(key);
            if (body.individual) {
                assert.equal(body.anuncios.length, 1);
                individual.set(body.anuncios[0].id, copy(body.anuncios[0]));
            }
            if (!body.individual || vendors.has(key)) {
                const batch = body.individual ? vendors.get(key) : copy(body);
                const merged = new Map(batch.anuncios.map(item => [item.id || item.url, item]));
                for (const [id, item] of individual) if (body.individual || !merged.get(id)?.rankable) merged.set(id, copy(item));
                vendors.set(key, { ...batch, anuncios: [...merged.values()] });
            }
            saved.counters.sellers = vendors.size;
            saved.counters.ads = [...new Set([...individualAds.keys(), ...vendors.keys()])].reduce((n, key) =>
                n + (vendors.get(key)?.anuncios.length ?? individualAds.get(key).size), 0);
            saved.revision += 1;
        }
        return { job: copy(saved) };
    };
    const runner = new PesquisaMercadoRunner({ api, wait: async () => {},
        browser: {
            async navigate(next) { visited.push(next); url = next; },
            async executeJavaScript(code) {
                if (code.startsWith('next:')) {
                    assert.strictEqual(code.slice(5), url, 'restore category before clicking its next control');
                    const target = pages[url] && pages[url].clickNext;
                    if (!target) return { clicked: false, hasNext: false, reason: 'last_page' };
                    visited.push(target); url = target;
                    return { clicked: true, hasNext: true };
                }
                const value = pages[url];
                if (typeof value === 'function') return value();
                if (!value) throw new Error('missing fixture');
                return copy({ url, ...value });
            }, getURL: () => url,
            stop: () => { stopped += 1; }, async finish() {}
        }, pageScripts: { discoveryScript: () => 'discovery', nextCategoryPageScript: url => `next:${url}` },
        collector: {
            async collectFirstPage(options) {
                const result = collect ? await collect(options) : { anuncios: [{ id: 'MLB1000000001' }] };
                const owner = options.seller;
                return { ...result, anuncios: (result.anuncios || []).map(ad => /^MLB\d+$/.test(ad.id) && !Object.hasOwn(ad, 'url')
                    ? salesListing(ad.id, { seller_id: owner.id, seller_perfil_url: owner.perfilUrl, ...ad }) : ad) };
            },
            async collectDetail(options) {
                await beginObservedDetail(options);
                return { reason: 'complete', avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, {
                    seller_id: options.seller.id, seller_perfil_url: options.seller.perfilUrl,
                    vendas: 40, media_mensal: 10, rankable: true
                })] };
            },
            isComplete: require('../static/pesquisa-mercado/shared-collector').isComplete
        },
        emit: event => events.push(copy(event)),
        // Existing cases isolate one collection round; retry cases use production defaults explicitly.
        detailRetryDelaysMs: [], ...options
    });
    return { runner, vendors, individualAds, visited, events, calls, discovery, saved: () => copy(saved), stopped: () => stopped,
        restoreCheckpoint(job) { saved = copy(job); discovery.clear(); } };
}

function seller(id) {
    return { sellerId: id, vendedor: `Seller ${id}`, perfilUrl: `${base}/perfil/${id}`, allAdsUrl: `${base}/anuncios/${id}` };
}

async function categoryAndSellerFlow() {
    const h = harness({
        [`${base}/`]: { categories: [{ key: 'parent', nome: 'Parent', url: `${base}/parent` }] },
        [`${base}/parent`]: { hasChildren: true, categories: [
            { key: 'a', nome: 'A', url: `${base}/a` }, { key: 'b', nome: 'B', url: `${base}/b` }
        ] },
        [`${base}/a`]: { anuncios: [{ id: 'seed-a', url: `${base}/product-a` }], nextUrl: `${base}/a2` },
        [`${base}/a2`]: { anuncios: [{ id: 'seed-a', url: `${base}/product-a` }, { id: 'seed-b', url: `${base}/product-b` }], nextUrl: `${base}/a2` },
        [`${base}/b`]: { anuncios: [{ id: 'seed-c', url: `${base}/product-c` }] },
        [`${base}/product-a`]: seller('111'), [`${base}/product-b`]: seller('111'),
        [`${base}/product-c`]: seller('222'),
        [`${base}/perfil/111`]: seller('111'), [`${base}/perfil/222`]: seller('222'),
        [`${base}/anuncios/111`]: { nextUrl: `${base}/anuncios/111/2` },
        [`${base}/anuncios/222`]: { nextUrl: `${base}/anuncios/222/2` }
    });
    const response = await h.runner.start();
    assert.strictEqual(response.job.status, 'running', 'start must respond before collection finishes');
    await h.runner.task;
    assert.strictEqual(h.vendors.size, 2, 'duplicate sellers must only be collected once');
    assert.strictEqual(h.visited.filter(url => url === `${base}/product-a`).length, 1, 'duplicate discovery advertisements skipped');
    assert.ok(!h.visited.some(url => /anuncios\/\d+\/2/.test(url)), 'must never visit second seller page');
    assert.strictEqual(h.saved().status, 'completed_partial', 'repeated category pagination must be reported');
    assert.strictEqual(h.saved().counters.ads, 2);
    assert.ok(h.events.some(event => event.job.counters.sellers === 1), 'publish intermediate supplier result');
    assert.ok(h.events.every(event => !('checkpoint' in event.job)), 'do not expose full persisted state in progress');
}

async function internationalSeedsDoNotExcludeUnprovenSellers() {
    const local = { ...seller('111'), vendedor: 'Loja Internacional de Importados' };
    const foreign = seller('222'), allInternational = seller('333');
    const offer = (index, owner, extra = {}) => salesListing('MLB' + (1000001600 + index),
        { seller_id: owner.sellerId, seller_perfil_url: owner.perfilUrl, ...extra });
    const card = offer(1, local, { internationalOffer: true });
    const direct = offer(2, foreign), anotherForeign = offer(3, foreign);
    const catalog = offer(4, local, { catalogo: true,
        url: base + '/produto/p/MLB9999999?wid=MLB1000001604' });
    const conflict = offer(5, local), recommended = offer(6, local, { internationalOffer: true });
    const domestic = offer(7, local, { titulo: 'Produto importado com garantia internacional' });
    const wrongOffer = offer(8, local);
    const filteredStore = offer(9, allInternational);
    const crossBorder = offer(10, local);
    const seeds = [card, direct, anotherForeign, catalog, conflict, wrongOffer, crossBorder, domestic, filteredStore];
    const internationalPage = (owner, ad) => ({ ...owner, internationalOffer: true,
        anuncios: [{ ...ad, internationalOffer: true }] });
    const pages = {
        [base + '/']: { categories: [{ key: 'a', nome: 'A', url: base + '/a' }] },
        [base + '/a']: { anuncios: seeds },
        [direct.url]: { ...foreign, sellerCountryEvidence: { sellerId: '222', countryId: 'CN' }, anuncios: [direct] },
        [anotherForeign.url]: { ...foreign, anuncios: [anotherForeign] },
        [catalog.url]: internationalPage(local, catalog),
        [conflict.url]: internationalPage(local, { ...conflict, seller_id: '222', seller_perfil_url: foreign.perfilUrl }),
        [wrongOffer.url]: internationalPage(local, recommended),
        [crossBorder.url]: internationalPage(local, crossBorder),
        [domestic.url]: { ...local, sellerCountryEvidence: { sellerId: '111', countryId: 'BR' }, anuncios: [domestic, recommended] },
        [filteredStore.url]: { ...allInternational, anuncios: [filteredStore] },
        [allInternational.perfilUrl]: allInternational, [allInternational.allAdsUrl]: allInternational,
        [local.perfilUrl]: local, [local.allAdsUrl]: local,
        [foreign.perfilUrl]: foreign, [foreign.allAdsUrl]: foreign
    };
    const firstPages = [];
    const h = harness(pages, async options => {
        firstPages.push([options.seller.id, options.excludeInternational]);
        if (options.seller.id === allInternational.sellerId) {
            return { anuncios: [], reason: 'complete', incomplete: false, internationalExcluded: 3 };
        }
        return { anuncios: [{ ...domestic, vendas: 25, media_mensal: 5, rankable: true }], reason: 'complete' };
    });
    h.restoreCheckpoint({ ...h.saved(), status: 'paused', checkpoint: {
        categories: [{ key: 'a', nome: 'A', url: base + '/a' }], categoryIndex: 0, discoveryInitialized: true,
        internationalSellerKeys: ['id:111']
    } });
    await h.runner.resume(h.saved().id); await h.runner.task;
    assert(!h.visited.includes(card.url), 'the native badge on a result card skips opening that offer');
    assert(!h.visited.includes(foreign.perfilUrl), 'confirmed account country excludes even an unmarked offer');
    assert([catalog, conflict, wrongOffer].every(seed => h.visited.includes(seed.url)));
    assert(h.visited.includes(crossBorder.url) && h.visited.includes(domestic.url) && h.visited.indexOf(domestic.url) < h.visited.indexOf(local.perfilUrl),
        'a matching direct international offer and a legacy shipping-based flag do not block a later domestic offer');
    assert.deepEqual(firstPages, [['111', true], ['333', true]], 'each remaining store gets one filtered inventory collection');
    assert.deepEqual([...h.vendors.keys()], ['id:111'], 'excluding the entire inventory does not publish an empty seller');
    assert.deepEqual(h.vendors.get('id:111').anuncios.map(item => item.id), [domestic.id]);
    assert(seeds.every(seed => h.discovery.get(seed.id)?.status === 'consulted'), 'excluded seeds are resolved');
    assert.equal(h.saved().status, 'completed');
    assert.deepEqual(h.saved().checkpoint.incompleteCategories, []);
    assert.deepEqual(h.saved().checkpoint.confirmedInternationalSellerCountries, { '222': 'CN' });
    assert.equal(h.saved().checkpoint.internationalSellerKeys, undefined);

    const nextOffer = offer(11, foreign);
    const reopened = harness({ [base + '/a']: { anuncios: [nextOffer] } });
    reopened.restoreCheckpoint({ ...h.saved(), status: 'paused', checkpoint: {
        ...h.saved().checkpoint, categoryIndex: 0, currentCategory: null, page: null
    } });
    await reopened.runner.resume(h.saved().id); await reopened.runner.task;
    assert.equal(reopened.saved().status, 'completed');
    assert.equal(reopened.discovery.get(nextOffer.id)?.status, 'consulted');
    assert(!reopened.visited.includes(nextOffer.url), 'the saved, confirmed seller ID resolves its next direct card without analysis');
}

async function confirmedForeignCountryRequiresTheSameSellerAtEachStep() {
    const profileForeign = seller('555'), inventoryForeign = seller('666'), unknown = seller('777');
    const offer = owner => salesListing('MLB1000001' + owner.sellerId, { seller_id: owner.sellerId });
    const doc = owner => ({ ...owner, anuncios: [offer(owner)] });
    const page = { key: 'a', nome: 'A', url: base + '/a' };
    const h = harness({
        [base + '/']: { categories: [page] }, [page.url]: { anuncios: [profileForeign, inventoryForeign, unknown].map(offer) },
        [offer(profileForeign).url]: doc(profileForeign),
        [profileForeign.perfilUrl]: { ...profileForeign, sellerCountryEvidence: { sellerId: '555', countryId: 'US' } },
        [offer(inventoryForeign).url]: doc(inventoryForeign), [inventoryForeign.perfilUrl]: inventoryForeign,
        [inventoryForeign.allAdsUrl]: { ...inventoryForeign, sellerCountryEvidence: { sellerId: '666', countryId: 'MX' } },
        [offer(unknown).url]: { ...doc(unknown), sellerCountryEvidence: { sellerId: '555', countryId: 'US' } },
        [unknown.perfilUrl]: { ...unknown, sellerCountryEvidence: { sellerId: '777', countryId: 'ZZ' } },
        [unknown.allAdsUrl]: unknown
    }, async ({ seller: owner }) => {
        assert.equal(owner.id, '777', 'only the unconfirmed store reaches the analysis of its offers');
        return { anuncios: [offer(unknown)], reason: 'complete' };
    });
    await h.runner.start(); await h.runner.task;
    assert.equal(h.saved().status, 'completed');
    assert(!h.visited.includes(profileForeign.allAdsUrl), 'the profile proves the seller country before inventory navigation');
    assert(h.visited.includes(inventoryForeign.allAdsUrl));
    assert.deepEqual([...h.vendors.keys()], ['id:777']);
    assert.deepEqual(h.saved().checkpoint.confirmedInternationalSellerCountries, { '555': 'US', '666': 'MX' });
}

async function confirmedForeignSellerInDetailStopsOnlyItsOwnWork() {
    const domestic = seller('222'), evidence = { sellerId: '111', countryId: 'CN' };
    const ids = Array.from({ length: 9 }, (_, i) => 'MLB' + (1000001810 + i));
    const domesticOffer = salesListing('MLB1000001820', { seller_id: '222', seller_perfil_url: domestic.perfilUrl,
        vendas: 40, media_mensal: 5, rankable: true });
    const pages = { ...avantFlowPages(), [base + '/a']: { anuncios: [
        { id: 'seed-a', url: base + '/product-a' }, { id: 'seed-b', url: base + '/product-b' }
    ] }, [base + '/product-b']: domestic, [domestic.perfilUrl]: domestic, [domestic.allAdsUrl]: domestic };
    const h = harness(pages, async ({ seller: owner }) => owner.id === '111'
        ? { anuncios: ids.map(id => salesListing(id)), reason: 'avant_data_incomplete', incomplete: true }
        : { anuncios: [domesticOffer], reason: 'complete' });
    parallelDetailBrowsers(h);
    const started = [], gate = Promise.withResolvers();
    withDetailCollector(h, async options => {
        await beginObservedDetail(options);
        if (options.seller.id === '222') return { anuncios: [panelListing(domesticOffer.id, domesticOffer)], reason: 'complete' };
        started.push(options.expectedItem.id);
        await gate.promise;
        if (options.expectedItem.id !== ids[0]) return waitForDetailAbort(options.signal);
        assert(options.excludeSeller({ sellerId: '111', sellerCountryEvidence: evidence }));
        return { anuncios: [], reason: 'international_seller' };
    });
    await h.runner.start();
    try {
        await untilDetail(() => started.length === 8);
    } finally {
        gate.resolve();
        await h.runner.task;
    }
    assert.deepEqual(started.sort(), ids.slice(0, 8), 'the next batch of the confirmed foreign seller never starts');
    assert.equal(h.saved().status, 'completed');
    assert.deepEqual(h.saved().checkpoint.confirmedInternationalSellerCountries, { '111': 'CN' });
    assert(!h.saved().checkpoint.sellerCollection);
    assert.deepEqual([...h.vendors.keys()], ['id:222']);
    assert.deepEqual(h.vendors.get('id:222').anuncios.map(ad => ad.id), [domesticOffer.id]);
    assert.equal(h.discovery.get('seed-a')?.status, 'consulted');

    const history = harness(avantFlowPages());
    const previous = { ...seller('111'), id: '111', seller_key: 'id:111', pending: 1 };
    const historicOffer = salesListing(ids[0]);
    historicResearch(history, [previous], new Map([['id:111', [historicOffer]]]));
    withDetailCollector(history, async options => {
        await beginObservedDetail(options);
        assert(options.excludeSeller({ sellerId: '111', sellerCountryEvidence: evidence }));
        return { anuncios: [], reason: 'international_seller' };
    });
    await history.runner.resume('run-1'); await history.runner.task;
    assert.equal(history.saved().status, 'completed');
    assert.deepEqual(history.saved().checkpoint.confirmedInternationalSellerCountries, { '111': 'CN' });
    assert(!history.saved().checkpoint.sellerCollection);
    assert(!history.calls.some(call => call.method === 'PUT'), 'confirmation during recovery preserves the historic publication');
    assert.deepEqual(history.vendors.get('id:111').anuncios, [historicOffer]);
}

async function pauseAndResume() {
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    let collections = 0;
    const pages = {
        [`${base}/`]: { categories: [{ key: 'a', nome: 'A', url: `${base}/a` }] },
        [`${base}/a`]: { anuncios: [{ id: 'seed-a', url: `${base}/product-a` }] },
        [`${base}/product-a`]: seller('111'), [`${base}/perfil/111`]: seller('111'),
        [`${base}/anuncios/111`]: {}
    };
    const h = harness(pages, async ({ signal }) => {
        collections += 1;
        if (collections === 1) {
            entered();
            await new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
                const err = new Error('aborted'); err.name = 'AbortError'; reject(err);
            }, { once: true }));
        }
        return { anuncios: [{ id: 'MLB1000000001', rankable: true }] };
    });
    await h.runner.start();
    await started;
    await h.runner.stop('paused');
    await h.runner.task;
    assert.strictEqual(h.saved().status, 'paused');
    assert.strictEqual(h.saved().checkpoint.page.index, 0, 'interrupted supplier must not advance cursor');
    assert.strictEqual(h.stopped(), 1);
    // Simulate the renderer disappearing; job state remains in the coordinator.
    await h.runner.resume('run-1');
    await h.runner.task;
    assert.strictEqual(h.saved().status, 'completed');
    assert.strictEqual(h.saved().checkpoint.progress.phase, 'completed');
    assert.strictEqual(h.saved().checkpoint.progress.detail, h.saved().message, 'legacy message remains compatible with progress detail');
    assert.strictEqual(h.vendors.size, 1);
    assert.strictEqual(collections, 2);
}

function pendingChromeCleanup() {
    return Object.assign(new Error('O Chrome ainda está fechando a aba anterior.'), {
        code: 'research_chrome_cleanup_pending'
    });
}

async function tabCleanupPausesCategoryPaginationUntilResume() {
    const pages = avantFlowPages(), firstPage = base + '/a', nextPage = base + '/a2';
    pages[firstPage].nextUrl = nextPage;
    pages[nextPage] = { anuncios: [{ id: 'seed-b', url: base + '/product-b' }] };
    const secondSeller = seller('222');
    pages[base + '/product-b'] = secondSeller;
    pages[secondSeller.perfilUrl] = secondSeller;
    pages[secondSeller.allAdsUrl] = { atBottom: true };
    const h = harness(pages);
    const navigate = h.runner.browser.navigate.bind(h.runner.browser);
    let pending = true;
    h.runner.browser.navigate = async (url, ...args) => {
        if (pending && url === nextPage) throw pendingChromeCleanup();
        return navigate(url, ...args);
    };

    await h.runner.start();
    await h.runner.task;
    const paused = h.saved();
    assert.equal(paused.status, 'paused');
    assert.match(paused.message, /fechando a aba anterior/);
    assert.deepEqual([paused.checkpoint.page.url, paused.checkpoint.page.nextUrl, paused.checkpoint.page.index],
        [firstPage, nextPage, 1], 'keep the completed seed and the next category page');
    assert.deepEqual(paused.checkpoint.incompleteCategories, []);
    assert(!paused.checkpoint.marketplaceAccess, 'tab cleanup is not a Mercado Livre access denial');
    assert.equal(paused.counters.pages, 1);
    assert.equal(h.vendors.size, 1);

    pending = false;
    await h.runner.resume(paused.id);
    await h.runner.task;
    assert.equal(h.saved().status, 'completed');
    assert.equal(h.saved().counters.pages, 2);
    assert.deepEqual([...h.vendors.keys()].sort(), ['id:111', 'id:222']);
    assert.equal(h.visited.filter(url => url === base + '/product-a').length, 1);
}

async function waitingLoginAndRetries() {
    let attempts = 0;
    const h = harness({
        [`${base}/`]: () => {
            attempts += 1;
            if (attempts < 3) throw new Error('transient');
            return { categories: [{ key: 'a', nome: 'A', url: `${base}/a` }] };
        },
        [`${base}/a`]: { authRequired: true }
    });
    await h.runner.start(); await h.runner.task;
    assert.strictEqual(attempts, 3, 'initial plus exactly two additional retries');
    assert.strictEqual(h.saved().status, 'waiting_login');
    assert.strictEqual(h.saved().checkpoint.progress.phase, 'waiting_login');
    assert.strictEqual(h.saved().checkpoint.progress.detail, h.saved().message, 'login reason remains available');
    assert.strictEqual(h.saved().checkpoint.categoryIndex, 0);
    const snapshot = await h.runner.status();
    assert.strictEqual(snapshot.job.status, 'waiting_login');
}

async function recoveredJob() {
    const h = harness({});
    const response = await h.runner.status();
    assert.strictEqual(response.job.status, 'paused', 'orphaned persisted running job requires explicit resume');
    assert.strictEqual(response.job.checkpoint.progress.phase, 'paused', 'recovery replaces stale activity with the paused state');
    assert.strictEqual(response.job.checkpoint.progress.detail, response.job.message);
    assert.strictEqual(h.runner.task, null);
    assert.strictEqual(allowedUrl('https://evil.example/'), false);
    assert.strictEqual(allowedUrl('http://www.mercadolivre.com.br/'), false);
    assert.strictEqual(allowedUrl('https://user:secret@www.mercadolivre.com.br/'), false);
    assert.strictEqual(allowedUrl('https://www.mercadolivre.com.br:8080/'), false);
    assert.deepStrictEqual(sellerFromPage({ sellerId: 123, perfilUrl: `${base}/perfil/foo`, vendedor: 'Foo' }).key, 'id:123');
}

async function landingAndJavaScriptPagination() {
    let slowReads = 0;
    const h = harness({
        [`${base}/`]: { categories: [{ key: 'leaf', nome: 'Leaf', url: `${base}/leaf` }] },
        [`${base}/leaf`]: { listingUrl: `${base}/leaf/_NoIndex_True` },
        [`${base}/leaf/_NoIndex_True`]: { anuncios: [{ id: 'seed-a', url: `${base}/product-a` }], hasNext: true, clickNext: `${base}/leaf/_Desde_49` },
        [`${base}/leaf/_Desde_49`]: () => {
            slowReads += 1;
            return slowReads < 3 ? { url: `${base}/leaf/_Desde_49`, anuncios: [] }
                : { url: `${base}/leaf/_Desde_49`, anuncios: [{ id: 'seed-b', url: `${base}/product-b` }] };
        },
        [`${base}/product-a`]: seller('111'), [`${base}/perfil/111`]: seller('111'),
        [`${base}/product-b`]: seller('111'), [`${base}/anuncios/111`]: { nextUrl: `${base}/anuncios/111/2` }
    });
    await h.runner.start(); await h.runner.task;
    assert.strictEqual(h.saved().status, 'completed');
    assert.strictEqual(h.saved().counters.pages, 2, 'landing is not counted as a listing page');
    assert.strictEqual(h.vendors.size, 1);
    assert.strictEqual(slowReads, 4, 'wait for a hydrated result list and confirm two settled readings');
    assert.ok(h.visited.filter(url => url === `${base}/leaf/_NoIndex_True`).length >= 2, 'restore first category page after visiting seller');
    assert.ok(!h.visited.some(url => /anuncios\/111\/2/.test(url)), 'category JavaScript pagination must not visit seller page two');
}

async function atomicPublicationRecovery() {
    let calls = 0;
    const h = harness({
        [`${base}/`]: { categories: [{ key: 'a', nome: 'A', url: `${base}/a` }] },
        [`${base}/a`]: { anuncios: [{ id: 'seed-a', url: `${base}/product-a` }] },
        [`${base}/product-a`]: seller('111'), [`${base}/perfil/111`]: seller('111'), [`${base}/anuncios/111`]: {}
    }, async () => { calls += 1; return { anuncios: [{ id: 'MLB1000000001' }] }; });
    await h.runner.start(); await h.runner.task;
    const published = h.saved();
    h.restoreCheckpoint({ ...published, status: 'paused', checkpoint: { ...published.checkpoint,
        categoryIndex: 0, seenSellerKeys: [], seenSeedIds: [], categorySeenPages: [`${base}/a`],
        page: { url: `${base}/a`, nextUrl: '', index: 0, anuncios: [{ id: 'seed-a', url: `${base}/product-a` }] }
    } });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.strictEqual(calls, 1, 'SQL publication must prevent recollection after crash before checkpoint');
    assert.strictEqual(h.saved().status, 'completed');
    assert.strictEqual(h.vendors.size, 1);
}

async function pauseDuringPublication() {
    const h = harness({
        [`${base}/`]: { categories: [{ key: 'a', nome: 'A', url: `${base}/a` }] },
        [`${base}/a`]: { anuncios: [{ id: 'seed-a', url: `${base}/product-a` }] },
        [`${base}/product-a`]: seller('111'), [`${base}/perfil/111`]: seller('111'), [`${base}/anuncios/111`]: {}
    });
    let entered, release;
    const publishing = new Promise(resolve => { entered = resolve; });
    const delayedResponse = new Promise(resolve => { release = resolve; });
    const api = h.runner.api;
    h.runner.api = async (method, path, body) => {
        const result = await api(method, path, body);
        if (method === 'PUT' && !body.individual) { entered(); await delayedResponse; }
        return result;
    };
    await h.runner.start();
    await publishing;
    await h.runner.stop('paused');
    const eventsBeforeRelease = h.events.length;
    release();
    await h.runner.task;
    assert.strictEqual(h.saved().status, 'paused', 'late publication cannot resume a stopped job');
    assert.ok(h.events.slice(eventsBeforeRelease).every(event => event.job.status === 'paused'), 'late responses keep the paused state in progress events');
    assert.ok(h.events.slice(eventsBeforeRelease).every(event => event.job.progress.phase === 'paused'), 'discovery cannot replace the paused activity');
    assert.strictEqual(h.runner.snapshot().job.message, 'Pesquisa pausada; progresso salvo.');
}

async function progressWarningAndRestart() {
    const warning = 'Alguns anuncios ficaram sem dados suficientes do Avant.';
    const pages = {
        [`${base}/`]: { categories: [{ key: 'a', nome: 'A', url: `${base}/a` }] },
        [`${base}/a`]: { anuncios: [{ id: 'seed-a', url: `${base}/product-a` }, { id: 'seed-b', url: `${base}/product-b` }] },
        [`${base}/product-a`]: seller('111'), [`${base}/perfil/111`]: seller('111'), [`${base}/anuncios/111`]: {},
        [`${base}/product-b`]: seller('222'), [`${base}/perfil/222`]: seller('222'), [`${base}/anuncios/222`]: {}
    };
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const h = harness(pages, async ({ seller, onProgress, signal }) => {
        onProgress({ total: 2, com_dados_avant: 1 });
        if (seller.id === '222') {
            entered();
            await new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
                const error = new Error('aborted'); error.name = 'AbortError'; reject(error);
            }, { once: true }));
        }
        return { anuncios: [{ id: 'MLB1000000001', rankable: true }], incomplete: true };
    });
    h.runner.collector.collectDetail = undefined;
    await h.runner.start();
    await started;
    const partial = h.events.find(event => event.job.status === 'running' && event.job.progress.warning === warning);
    assert.ok(partial, 'incomplete Avant collection still reports a running job');
    assert.strictEqual(partial.job.progress.phase, 'collecting');
    assert.match(partial.job.progress.detail, /Seller 111: 2 anuncio\(s\) encontrado/);
    assert.strictEqual(partial.job.message, partial.job.progress.detail, 'warning does not replace the current activity');
    const nextSeller = h.events.find(event => event.job.progress.phase === 'seller' && /Seller 222/.test(event.job.progress.detail));
    assert.ok(nextSeller, 'the next seller replaces the previous activity');
    assert.strictEqual(nextSeller.job.progress.warning, warning, 'the warning remains secondary on subsequent stages');
    await h.runner.stop('paused');
    await h.runner.task;
    const paused = h.saved();
    assert.strictEqual(paused.checkpoint.progress.phase, 'paused');
    assert.strictEqual(paused.checkpoint.progress.warning, warning, 'pause persists the warning with the cursor');
    assert.strictEqual(paused.checkpoint.page.index, 1, 'pause retains the seller that was being collected');

    const collected = [];
    const restarted = harness(pages, async ({ seller, onProgress }) => {
        collected.push(seller.id);
        onProgress({ total: 1, com_dados_avant: 1 });
        return { anuncios: [{ id: 'MLB2000000001', rankable: true }] };
    });
    restarted.runner.collector.collectDetail = undefined;
    restarted.restoreCheckpoint({ ...paused, checkpoint: { ...paused.checkpoint,
        auth: { accessToken: 'fixture-secret' }, progress: { ...paused.checkpoint.progress, extra: { accessToken: 'fixture-secret' } }
    } });
    const resumed = await restarted.runner.resume('run-1');
    assert.strictEqual(resumed.job.status, 'running');
    assert.strictEqual(resumed.job.progress.phase, 'preparing');
    assert.match(resumed.job.progress.detail, /Retomando/);
    assert.strictEqual(resumed.job.progress.warning, warning, 'restart restores the saved warning');
    await restarted.runner.task;
    assert.deepStrictEqual(collected, ['222'], 'restart preserves the published seller and resumes only the interrupted one');
    assert.strictEqual(restarted.saved().status, 'completed_partial');
    assert.strictEqual(restarted.saved().checkpoint.progress.phase, 'completed_partial');
    assert.strictEqual(restarted.saved().message, 'Pesquisa concluida com pendencias; consulte as categorias incompletas.');
    assert.ok(restarted.events.every(event => !('checkpoint' in event.job)), 'progress never exposes the full checkpoint');
    assert.ok(restarted.events.every(event => !JSON.stringify(event).includes('fixture-secret')), 'extra persisted metadata is excluded from public progress');

    const legacy = harness({});
    legacy.restoreCheckpoint({ ...legacy.saved(), checkpoint: { incompleteCategories: [{ key: 'a', motivo: warning }] } });
    const recovered = await legacy.runner.status();
    assert.strictEqual(recovered.job.checkpoint.progress.warning, warning, 'older checkpoints retain their saved warning');
}

async function selectedCategoryScope() {
    const root = { key: 'hub', nome: 'Acessórios', url: `${base}/c/acessorios-para-veiculos` };
    const child = { key: 'child', nome: 'Peças', url: 'https://lista.mercadolivre.com.br/acessorios-veiculos/pecas' };
    const other = { key: 'other', nome: 'Informática', url: `${base}/c/informatica` };
    const h = harness({
        [`${base}/categorias`]: { categories: [root, other], categoryTree: [{ ...root, children: [child] }, { ...other, children: [] }] },
        [child.url]: { anuncios: [{ id: 'seed', url: `${base}/product` }] },
        [`${base}/product`]: seller('111'), [`${base}/perfil/111`]: seller('111'), [`${base}/anuncios/111`]: {}
    });
    const result = await h.runner.start(root);
    assert.deepStrictEqual(result.job.scopeCategory, root);
    await h.runner.task;
    assert.deepStrictEqual(h.saved().checkpoint.scope.category, root);
    assert.strictEqual(h.vendors.size, 1);
    assert.ok(!h.visited.includes(`${base}/`), 'escopo escolhido não dispara descoberta no site inteiro');
    assert.ok(!h.visited.includes(root.url), 'índice canônico substitui hub promocional');
    assert.ok(!h.visited.includes(other.url), 'categoria fora da seleção não é visitada');
    assert.deepStrictEqual(h.saved().checkpoint.categories.map(item => item.key), ['hub', 'child']);
    for (const url of ['https://www.mercadolivre.com.br/', 'https://lista.mercadolivre.com.br/_CustId_123',
        'https://produto.mercadolivre.com.br/MLB-123456-item', 'https://lista.mercadolivre.com.br/pecas?seller_id=1',
        'https://www.mercadolivre.com.br/loja/fixture', 'https://evil.example/']) {
        assert.strictEqual(normalizeCategory({ key: 'x', nome: 'x', url }), null);
    }
    const leafRun = harness({ [child.url]: { empty: true } });
    await leafRun.runner.start(child); await leafRun.runner.task;
    assert.deepStrictEqual(leafRun.visited, [child.url], 'uma subcategoria final inicia diretamente na seleção');
}

async function categoryRedirectScope() {
    const selected = { key: 'motor', nome: 'Motor', url: 'https://lista.mercadolivre.com.br/pecas/motor' };
    const sibling = { key: 'freios', nome: 'Freios', url: 'https://lista.mercadolivre.com.br/pecas/freios' };
    for (const destination of ['https://lista.mercadolivre.com.br/pecas', sibling.url]) {
        const h = harness({
            [selected.url]: { url: destination, hasChildren: true, categories: [sibling] },
            [sibling.url]: { empty: true }
        });
        await h.runner.start(selected); await h.runner.task;
        assert.strictEqual(h.saved().status, 'failed', 'nenhuma listagem consultada exige falha com pendencia');
        assert.deepStrictEqual(h.visited, [selected.url], 'nao enfileirar nem consultar categorias da pagina redirecionada');
        assert.deepStrictEqual(h.saved().checkpoint.categories, [selected]);
        assert.deepStrictEqual(h.saved().checkpoint.scope.category, selected);
    }
    const listing = selected.url + '/_NoIndex_True?original_category_landing=true';
    const next = selected.url + '/_Desde_49_NoIndex_True?tracking_id=fixture';
    const normal = harness({
        [selected.url]: { url: selected.url + '/?tracking_id=fixture', listingUrl: listing },
        [listing]: { empty: true, nextUrl: next },
        [next.replace('?tracking_id=fixture', '')]: { url: next, empty: true }
    });
    await normal.runner.start(selected); await normal.runner.task;
    assert.strictEqual(normal.saved().status, 'completed', 'vitrine, rastreamento, barra final e paginacao mantem a categoria');
    assert.strictEqual(normal.saved().counters.pages, 2);
    assert.strictEqual(sameCategoryPage('https://www.mercadolivre.com.br/categorias', 'https://www.mercadolivre.com.br/categorias/'), true);
    assert.strictEqual(sameCategoryPage(selected.url + '?category_id=MLB1', selected.url + '?category_id=MLB2'), false);
    assert.strictEqual(sameCategoryPage(selected.url, 'https://www.mercadolivre.com.br/c/motor'), false, 'alias de categoria sem prova nao amplia permissao');
    for (const jsPagination of [false, true]) {
        const h = harness({
            [selected.url]: { empty: true, ...(jsPagination ? { hasNext: true, clickNext: sibling.url } : { nextUrl: sibling.url }) },
            [sibling.url]: { empty: true }
        });
        await h.runner.start(selected); await h.runner.task;
        assert.strictEqual(h.saved().status, 'completed_partial', 'paginacao para outra categoria nao e consumida');
        assert.strictEqual(h.saved().counters.pages, 1);
        assert.deepStrictEqual(h.saved().checkpoint.categories, [selected]);
        if (!jsPagination) assert.deepStrictEqual(h.visited, [selected.url], 'href de paginacao fora da categoria e rejeitado antes da navegacao');
    }
}

async function startDoesNotResumeAnotherScope() {
    const selected = { key: 'motor', nome: 'Motor', url: 'https://lista.mercadolivre.com.br/pecas/motor' };
    const other = { key: 'pecas', nome: 'Pecas', url: 'https://lista.mercadolivre.com.br/pecas' };
    const h = harness({ [selected.url]: { empty: true } });
    const api = h.runner.api;
    // The real backend's idempotent POST returns an already active/paused job.
    h.runner.api = async (method, path, body) => method === 'POST' ? { job: h.saved() } : api(method, path, body);
    for (const checkpoint of [{}, { scope: { category: other }, categories: [other], discoveryInitialized: true }]) {
        h.restoreCheckpoint({ ...h.saved(), status: 'paused', checkpoint });
        await assert.rejects(h.runner.start(selected), /outro escopo/);
        assert.strictEqual(h.runner.task, null, 'start nao retoma pesquisa legada ou de outro escopo');
        assert.strictEqual(h.saved().status, 'paused');
        assert.deepStrictEqual(h.visited, []);
    }
    const checkpoint = { scope: { category: selected }, categories: [selected], categoryIndex: 0, discoveryInitialized: true };
    for (const status of ['paused', 'waiting_login']) {
        h.restoreCheckpoint({ ...h.saved(), status, checkpoint });
        const result = await h.runner.start(selected);
        assert.strictEqual(result.job.status, status, 'mesmo escopo preserva pausa ate Retomar explicito');
        assert.strictEqual(h.runner.task, null);
        assert.deepStrictEqual(h.visited, []);
    }
    await h.runner.resume('run-1'); await h.runner.task;
    assert.strictEqual(h.saved().status, 'completed');
    assert.deepStrictEqual(h.visited, [selected.url], 'Retomar explicito continua o escopo salvo');
}

async function categoryNavigationSettles() {
    const selected = { key: 'cars', nome: 'Carros e Caminhonetes', url: 'https://lista.mercadolivre.com.br/veiculos/carros-caminhonetes' };
    const other = { key: 'old', nome: 'Anterior', url: 'https://lista.mercadolivre.com.br/anterior' };
    let reads = 0;
    const h = harness({ [selected.url]: () => {
        reads += 1;
        if (reads <= 2) return { url: `${base}/categorias`, readyState: reads === 1 ? 'loading' : 'complete', authRequired: true };
        if (reads === 3) return { url: `${base}/categorias`, readyState: 'complete', categories: [other], hasChildren: true };
        if (reads <= 5) return { url: selected.url + '/', readyState: 'loading', categories: [other], hasChildren: true };
        return { url: selected.url + '/', readyState: 'complete', empty: true };
    } });
    await h.runner.start(selected); await h.runner.task;
    assert.strictEqual(reads, 7);
    assert.strictEqual(h.saved().status, 'completed');
    assert.deepStrictEqual(h.visited, [selected.url], 'a loading category must not be navigated again');
    assert.deepStrictEqual(h.saved().checkpoint.categories, [selected], 'old and loading trees are never enqueued');
    assert.deepStrictEqual(h.saved().checkpoint.scope.category, selected);
    let hydrationReads = 0;
    const hydration = harness({ [selected.url]: () => {
        hydrationReads += 1;
        return { url: selected.url, readyState: 'complete', categoriesIndexUrl: `${base}/categorias`,
            ...(hydrationReads > 5 ? { empty: true } : {}) };
    } });
    await hydration.runner.start(selected); await hydration.runner.task;
    assert.strictEqual(hydrationReads, 7, 'a navigation-menu index link cannot declare a category fully loaded');
    assert.strictEqual(hydration.saved().status, 'completed');
    assert.strictEqual(hydration.saved().counters.pages, 1);
    for (const host of ['imoveis', 'servicos']) {
        const native = { key: host, nome: host, url: `https://${host}.mercadolivre.com.br/casas/` };
        assert.ok(normalizeCategory(native));
        assert.strictEqual(normalizeCategory({ ...native, url: `https://${host}.mercadolivre.com.br/` }), null);
        assert.strictEqual(normalizeCategory({ ...native, url: `https://${host}.mercadolivre.com.br/%2F%2F` }), null);
        assert.strictEqual(normalizeCategory({ ...native, url: native.url + '?seller_id=123' }), null);
    }
    const login = harness({ [selected.url]: { url: selected.url, avantAuthRequired: true } });
    await login.runner.start(selected); await login.runner.task;
    assert.strictEqual(login.saved().status, 'waiting_login', 'Avant login during category reading pauses collection');
    assert.deepStrictEqual(login.saved().checkpoint.scope.category, selected);
    const loginUrl = `${base}/login?from=category`;
    const redirected = harness({ [selected.url]: { url: loginUrl, readyState: 'complete', authRequired: true } });
    redirected.runner.browser.getURL = () => loginUrl;
    await redirected.runner.start(selected); await redirected.runner.task;
    assert.strictEqual(redirected.saved().status, 'waiting_login', 'an actual ML login redirect still pauses');
    const nextUrl = selected.url + '/_Desde_49_NoIndex_True';
    let nextReads = 0;
    const pagination = harness({
        [selected.url]: { empty: true, nextUrl },
        [nextUrl]: () => ++nextReads === 1
            ? { url: selected.url, readyState: 'complete', avantAuthRequired: true }
            : { url: nextUrl, readyState: 'complete', empty: true }
    });
    await pagination.runner.start(selected); await pagination.runner.task;
    assert.strictEqual(pagination.saved().status, 'completed', 'login from the previous pagination document is ignored');
    assert.strictEqual(nextReads, 3);
    assert.strictEqual(pagination.saved().counters.pages, 2);
    const authPage = { authRequired: true, readyState: 'complete' };
    assert.strictEqual(currentPageRequiresLogin({ ...authPage, url: selected.url + '?b=2&a=1' },
        { getURL: () => selected.url + '?tracking_id=fixture&polycard_client=fixture&a=1&b=2' }), true, 'parser tracking cleanup preserves document identity');
    assert.strictEqual(currentPageRequiresLogin({ ...authPage, url: `${base}/p/MLB123456?wid=MLB10000001` },
        { getURL: () => `${base}/p/MLB123456#wid=MLB10000001` }), true, 'parser wid normalization preserves product login');
    assert.strictEqual(currentPageRequiresLogin({ ...authPage, url: '' }, { getURL: () => selected.url }), false, 'old Avant document cannot pause current ML category');
    assert.strictEqual(currentPageRequiresLogin({ ...authPage, url: '' }, { getURL: () => 'https://login.avantprocloud.com.br/login' }), true, 'current Avant login remains supported');
    assert.strictEqual(currentPageRequiresLogin({ ...authPage, url: '' }, { getURL: () => 'https://avantprocloud.com.br.evil.example/login' }), false);
}

async function officialTaxonomyScope() {
    const category = id => ({key: id, nome: id, url: `https://lista.mercadolivre.com.br/pecas/${id.toLowerCase()}/`});
    const root=category('MLB100'), branch=category('MLB101'), leaf=category('MLB102'), outside=category('MLB200');
    const tree={MLB100:[branch], MLB101:[leaf], MLB102:[], MLB200:[]};
    const native='https://lista.mercadolivre.com.br/pecas/filtros/';
    const attach = h => { let loads=0; h.runner.taxonomy={load:async()=>{loads+=1;return {complete:true,updatedAt:'2026-10-06T10:00:00Z',get:key=>[root,branch,leaf,outside].find(c=>c.key===key),children:key=>copy(tree[key])};}}; return ()=>loads; };
    const h=harness({[leaf.url]:{url:native,effectiveCategoryId:leaf.key,categoryDocumentIdentity:true,
        categoryContext:{key:leaf.key,baseUrl:native},empty:true,categories:[outside],hasChildren:true}});
    const loads=attach(h);
    await h.runner.start(root); await h.runner.task;
    assert.equal(loads(),1);
    assert.equal(h.saved().status,'completed');
    assert.equal(h.saved().checkpoint.progress.phase,'completed','official taxonomy preserves the final progress state');
    assert.deepEqual(h.visited,[leaf.url],'intermediate official nodes need no partial DOM discovery');
    assert.deepEqual(h.saved().checkpoint.categories.map(c=>c.key),[root.key,branch.key,leaf.key]);
    assert.deepEqual(Object.keys(h.saved().checkpoint.officialTaxonomy.children),[root.key,branch.key,leaf.key]);
    assert.equal(h.saved().counters.pages,1);
    for(const alter of [
        c=>{c.officialTaxonomy.children.MLB102=[root];},
        c=>{c.officialTaxonomy.children.MLB200=[];},
        c=>{c.categories.push(outside);},
        c=>{c.currentCategory=outside;},
        c=>{c.officialTaxonomy.children.MLB101=[outside];}
    ]) {const corrupt=copy(h.saved().checkpoint);alter(corrupt);assert.throws(()=>validateCheckpointTaxonomy(corrupt),/arvore preservada/);}

    for(const evidence of [{},{effectiveCategoryId:outside.key},{effectiveCategoryId:leaf.key,categoryIdentityConflict:true}]) {
        const blocked=harness({[leaf.url]:{url:native,empty:true,categories:[outside],...evidence}}); attach(blocked);
        await blocked.runner.start(root); await blocked.runner.task;
        assert.equal(blocked.saved().status,'failed','redirect requires nonconflicting exact category evidence');
        assert.equal(blocked.saved().checkpoint.progress.phase,'failed');
        assert.equal(blocked.saved().checkpoint.incompleteCategories[0].code,'category_scope_mismatch','scope failure keeps its safe typed reason');
        assert.equal(blocked.saved().counters.pages,0);
        assert.deepEqual(blocked.saved().checkpoint.categories.map(c=>c.key),[root.key,branch.key,leaf.key]);
    }
    assert.equal(verifiedCategoryPage(leaf.url,native,leaf.key,leaf.key),true);
    assert.equal(verifiedCategoryPage(leaf.url,native,leaf.key,outside.key),false);
    assert.equal(verifiedCategoryPage(leaf.url,'https://lista.mercadolivre.com.br/_CustId_123',leaf.key,leaf.key),false);
    assert.equal(verifiedCategoryPage(leaf.url,'https://example.com/cat',leaf.key,leaf.key),false);
    // Resume uses the snapshot saved for this owner; a later refresh cannot
    // add an unrelated public node to the in-flight selection.
    const resumed=harness({[leaf.url]:{url:native,effectiveCategoryId:leaf.key,categoryDocumentIdentity:true,
        categoryContext:{key:leaf.key,baseUrl:native},empty:true}});
    resumed.restoreCheckpoint({...h.saved(),status:'paused',checkpoint:{...h.saved().checkpoint,categoryIndex:2,page:null}});
    resumed.runner.taxonomy={load:async()=>{throw new Error('changed taxonomy must not be loaded on resume');}};
    await resumed.runner.resume('run-1'); await resumed.runner.task;
    assert.equal(resumed.saved().status,'completed');
    assert.deepEqual(resumed.visited,[leaf.url]);
}

async function nauticalOfficialNavigation() {
    const publishedDepartment = 'https://lista.mercadolivre.com.br/acessorios-veiculos/';
    const prefix = 'https://lista.mercadolivre.com.br/acessorios-veiculos/acessorios-nauticos/';
    const node = (key, nome, url = `https://lista.mercadolivre.com.br/_CatId_${key}`) => ({key, nome, url});
    const vehicles = node('MLB5672','Acessórios para Veículos', base + '/c/acessorios-para-veiculos');
    const scope = node('MLB6005','Acessórios Náuticos');
    const branch = node('MLB271613','Sistemas de Navegação');
    const leaf = node('MLB455956','Anemômetros');
    const scopeLink = node(scope.key,scope.nome,prefix);
    const departmentPage = { categoryDocumentIdentity: true, effectiveCategoryId: vehicles.key, categories: [scopeLink] };
    const branchUrl=prefix+'sistemas-navegacao/', leafUrl=branchUrl+'anemometros/';
    const branchLink=node(branchUrl,branch.nome,branchUrl), leafLink=node(leafUrl,leaf.nome,leafUrl);
    const tree={ [scope.key]:[branch], [branch.key]:[leaf], [leaf.key]:[] };
    const make = (leafPage={empty:true}, parentPage={categories:[leafLink]}, extraPages={}) => harness({
        [vehicles.url]:departmentPage,
        [prefix]:{categories:[branchLink]}, [branchUrl]:parentPage,
        [leafUrl]:{ categoryDocumentIdentity: true, effectiveCategoryId: leaf.key, ...leafPage },
        [leaf.url]:{empty:true,categoryNotFound:true},
        ...extraPages
    });
    const taxonomy = () => ({load:async()=>({complete:true,updatedAt:'2026-10-08T12:00:00Z',
        get:key=>[vehicles,scope,branch,leaf].find(c=>c.key===key),
        children:key=>copy(tree[key]||[]),pathFromRoot:key=>key===scope.key?copy([vehicles,scope]):[]})});
    const h=make(); h.runner.taxonomy=taxonomy();
    await h.runner.start(scope); await h.runner.task;
    assert.equal(h.saved().status,'completed');
    assert.deepEqual(h.visited,[publishedDepartment,vehicles.url,prefix,branchUrl,leafUrl]);
    assert(!h.visited.some(url=>/_CatId_/.test(url)), 'unresolved IDs must never become browser navigation');
    assert.deepEqual(h.saved().checkpoint.officialTaxonomy.ancestry,[vehicles,scope]);
    assert.equal(h.saved().counters.pages,1,'ancestry navigation is not counted as seller discovery');
    assert.equal(h.saved().checkpoint.scope.category.url,scope.url,'selected scope remains immutable');

    const listing = salesListing('MLB1000000001', { avant_metrics_version: 3 });
    const panel = { ...listing, vendas: 188, vendas_exibicao: '188', vendas_rotulo: 'vendas do anuncio',
        media_mensal: 5, media_mensal_rotulo: 'vendas mensais', media_vendas_mensal_exibicao: '5/Mês',
        data_criacao: '04/2023', dataCriacaoFonte: listing.vendasFonte, status: 'analisado', avant_detail_observed: true, rankable: true };
    const seedUrl = listing.url;
    const full = harness({
        [vehicles.url]: departmentPage,
        [prefix]: { categories: [branchLink] }, [branchUrl]: { categories: [leafLink] },
        [leafUrl]: { categoryDocumentIdentity: true, effectiveCategoryId: leaf.key, anuncios: [{ id: listing.id, url: seedUrl }] },
        [seedUrl]: { ...seller('111'), anuncios: [panel] }, [`${base}/perfil/111`]: seller('111'),
        [`${base}/anuncios/111`]: { atBottom: true, anuncios: [listing] }
    });
    const shared = require('../static/pesquisa-mercado/shared-collector');
    let clock = 0;
    const clocked = options => ({ ...options, now: () => clock, wait: async ms => { clock += ms; } });
    full.runner.collector = { ...shared, collectFirstPage: options => shared.collectFirstPage(clocked(options)),
        collectDetail: options => shared.collectDetail(clocked(options)) };
    full.runner.taxonomy = taxonomy();
    await full.runner.start(scope); await full.runner.task;
    assert.equal(full.saved().status, 'completed', 'official category navigation reaches the normal seller publication flow');
    assert.equal(full.vendors.size, 1);
    assert.equal(full.saved().counters.sellers, 1);
    assert.equal(full.saved().counters.ads, 1);
    assert.equal(full.saved().counters.pages, 1);
    const publication = full.vendors.get('id:111');
    assert(publication, 'the seed seller must be published');
    assert.equal(publication.seller.id, '111');
    assert.equal(publication.seller.categoria, leaf.nome);
    assert.equal(publication.anuncios[0].categoria_key, leaf.key);
    assert.equal(publication.anuncios[0].categoria, leaf.nome);
    assert.equal(publication.anuncios.length, 1);
    assert.equal(publication.anuncios[0].id, listing.id);
    assert.equal(publication.anuncios[0].rankable, true, 'the collected advertisement remains eligible for ranking');
    assert.equal(publication.anuncios[0].seller_id, '111');
    assert.deepEqual(full.visited, [publishedDepartment, vehicles.url, prefix, branchUrl, leafUrl, seedUrl,
        `${base}/perfil/111`, `${base}/anuncios/111`, seedUrl, `${base}/anuncios/111`]);
    assert(!full.visited.some(url => /_CatId_/.test(url)), 'full seller collection never visits an unresolved category alias');
    const fixturePath = require('node:path').resolve(__dirname, '../scripts/pesquisa_mercado_ranking_acceptance.py');
    const replay = require('node:child_process').spawnSync(process.env.JK_TEST_PYTHON || 'python',
        ['-B', '-X', 'utf8', fixturePath], { encoding: 'utf8', windowsHide: true,
            input: JSON.stringify({ category: scope, publications: [publication] }) });
    if (replay.error) throw replay.error;
    assert.equal(replay.status, 0, replay.stderr);
    const stored = JSON.parse(replay.stdout);
    assert.equal(stored.jobCounters.pending, 0);
    for (const view of [stored.ranking, stored.bySeller[0]]) {
        assert.equal(view.total, 1);
        const [ad] = view.items;
        assert.deepEqual([ad.id, ad.rank, ad.vendas, ad.media_vendas_mensal, ad.data_criacao],
            [listing.id, 1, 188, 5, '04/2023'], 'both persisted rankings must retain the original offer and its panel metrics');
    }

    for (const statusCode of [403, 429]) {
        const denied = make(undefined, undefined, { [publishedDepartment]: { readyState: 'complete' } });
        denied.runner.taxonomy = taxonomy();
        denied.runner.browser.getNavigationStatus = () => {
            const url = denied.runner.browser.getURL();
            return { statusCode: url === publishedDepartment ? statusCode : 200, url };
        };
        await denied.runner.start(scope); await denied.runner.task;
        assert.equal(denied.saved().status, 'paused');
        const access = denied.saved().checkpoint.marketplaceAccess;
        assert.equal(access.status, statusCode);
        if (statusCode === 403) assert.equal(access.url, publishedDepartment);
        assert.deepEqual(denied.visited, statusCode === 403 ? [publishedDepartment, base + '/'] : [publishedDepartment]);
        assert.equal(denied.vendors.size, 0);
        assert.equal(denied.saved().counters.ads, 0);
    }

    const resumed=make(); resumed.runner.taxonomy={load:async()=>{throw new Error('frozen ancestry must not be refreshed');}};
    const checkpoint={...h.saved().checkpoint,categoryIndex:2,currentCategory:leaf,
        page:{categoryKey:leaf.key,url:leaf.url,index:0,anuncios:[]},categorySeenPages:[leaf.url],seenSellerKeys:['saved-seller']};
    resumed.restoreCheckpoint({...h.saved(),status:'paused',checkpoint});
    await resumed.runner.resume('run-1'); await resumed.runner.task;
    assert.equal(resumed.saved().status,'completed');
    assert(resumed.saved().checkpoint.seenSellerKeys.includes('saved-seller'),'resume preserves completed sellers');
    assert(resumed.visited.includes(leafUrl));
    assert(!resumed.visited.includes(leaf.url));

    assert.equal(resumed.saved().counters.pages,1,'an obsolete empty alias is not counted twice');
    const queued=make(); queued.runner.taxonomy={load:async()=>{throw new Error('frozen ancestry must not be refreshed');}};
    const seedJob=copy(checkpoint);
    seedJob.page.anuncios=[{id:'saved-seed',url:base+'/saved-product'}];
    let consumed=0;
    queued.runner.processSeed=async seed=>{assert.equal(seed.id,'saved-seed');consumed+=1;};
    queued.restoreCheckpoint({...h.saved(),status:'paused',checkpoint:seedJob});
    await queued.runner.resume('run-1'); await queued.runner.task;
    assert.equal(consumed,1,'saved discovery seeds are consumed even if the current category no longer lists them');
    assert.equal(queued.saved().status,'completed');
    assert(queued.visited.includes(leafUrl));
    assert(!queued.visited.includes(leaf.url));

    const legacy=make(); legacy.runner.taxonomy=taxonomy();
    const old=copy(checkpoint); delete old.officialTaxonomy.ancestry;
    legacy.restoreCheckpoint({...h.saved(),status:'paused',checkpoint:old});
    await legacy.runner.resume('run-1'); await legacy.runner.task;
    assert.equal(legacy.saved().status,'completed');
    assert.deepEqual(legacy.saved().checkpoint.officialTaxonomy.children,tree,'ancestry migration preserves frozen descendants');

    for (const page of [
        {categories:[{...leafLink,url:'https://lista.mercadolivre.com.br/agro/anemometros/',key:'MLB457024'}]},
        {categories:[leafLink,{...leafLink,url:branchUrl+'anemometros-alias/',key:branchUrl+'anemometros-alias/'}]},
        {categories:[]},
    ]) {
        const blocked=make({empty:true},page); blocked.runner.taxonomy=taxonomy();
        await blocked.runner.start(scope); await blocked.runner.task;
        assert.equal(blocked.saved().status,'failed','unconfirmed category cannot be reported as an empty completed leaf');
        assert.equal(blocked.saved().counters.pages,0);
        assert(!blocked.visited.includes(leafUrl));
    }
    const notFound=make({empty:true,categoryNotFound:true}); notFound.runner.taxonomy=taxonomy();
    await notFound.runner.start(scope); await notFound.runner.task;
    assert.equal(notFound.saved().status,'failed');
    assert.equal(notFound.saved().counters.pages,0);
    assert.equal(notFound.visited.filter(url=>url===leafUrl).length,1,'not-found is not retried as a loading page');

    for (const mutate of [
        c=>{c.officialTaxonomy.ancestry=[vehicles,leaf,scope];},
        c=>{c.officialTaxonomy.ancestry=[scope,scope];},
        c=>{c.officialTaxonomy.ancestry[0].url='https://evil.example/';},
        c=>{c.officialTaxonomy.ancestry.at(-1).nome='Outra categoria';},
    ]) { const invalid=copy(checkpoint);mutate(invalid);assert.throws(()=>validateCheckpointTaxonomy(invalid),/arvore preservada/); }
}

async function motorcycleChassisHandles() {
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const department = { key: 'MLB5672', nome: 'Acessórios para Veículos', url: base + '/c/acessorios-para-veiculos' };
    const parts = alias('MLB243551', 'Peças de Motos e Quadriciclos');
    const chassis = alias('MLB242199', 'Chassis');
    const handles = alias('MLB46586', 'Alças');
    const partsUrl = 'https://lista.mercadolivre.com.br/acessorios-veiculos/pecas-motos-quadriciclos/';
    const chassisUrl = partsUrl + 'chassis/', handlesUrl = chassisUrl + 'alcas/', listingUrl = handlesUrl + '*_NoIndex_True';
    const promo = { id: 'MLB1000000456', url: base + '/MLB-1000000456-pneu' };
    const offer = { id: 'MLB1000000789', url: base + '/MLB-1000000789-alca' };
    const path = [department, parts, chassis, handles];
    async function run(documentId, httpStatus = 200) {
        const h = harness({
            [department.url]: { categories: [], anuncios: [promo] },
            [partsUrl]: { categories: [{ ...chassis, url: chassisUrl }], effectiveCategoryId: parts.key, categoryDocumentIdentity: true },
            [chassisUrl]: { categories: [{ ...handles, url: handlesUrl }], effectiveCategoryId: chassis.key, categoryDocumentIdentity: true },
            [handlesUrl]: { categoryTrends: true, anuncios: [promo], categoryBrowse: { ...handles, url: listingUrl } },
            [listingUrl]: { categoryDocumentIdentity: true, effectiveCategoryId: documentId, anuncios: [offer] },
            [offer.url]: seller('111'), [base + '/perfil/111']: seller('111'), [base + '/anuncios/111']: { atBottom: true }
        });
        h.runner.taxonomy = { load: async () => ({ complete: true, updatedAt: '2026-11-25T12:00:00Z',
            get: key => path.find(node => node.key === key), children: key => key === chassis.key ? [handles] : [],
            pathFromRoot: key => path.slice(0, path.findIndex(node => node.key === key) + 1) }) };
        h.runner.browser.getNavigationStatus = () => {
            const url = h.runner.browser.getURL();
            return { url, statusCode: url === partsUrl ? httpStatus : 200 };
        };
        await h.runner.start(chassis); await h.runner.task;
        return h;
    }
    const complete = await run(handles.key);
    assert.equal(complete.saved().status, 'completed', 'the promotional department must not prevent reaching the public Alças listing');
    assert.deepEqual(complete.visited.slice(0, 4), [partsUrl, chassisUrl, handlesUrl, listingUrl]);
    assert(complete.visited.includes(offer.url));
    assert(!complete.visited.includes(promo.url), 'department and Trends offers cannot serve as category seeds');
    assert.equal(complete.vendors.get('id:111')?.seller.categoria, handles.nome);
    const saved = complete.saved();
    const consulted = complete.discovery.get(offer.id);
    saved.status = 'failed';
    saved.checkpoint.incompleteCategories = [{ ...handles, motivo: 'O Mercado Livre nao apresentou os links das subcategorias nesta pagina.',
        code: 'category_filters_unavailable', stage: 'navigation' }];
    complete.restoreCheckpoint(saved);
    complete.discovery.set(offer.id, consulted);
    complete.visited.length = 0;
    const writes = complete.calls.filter(call => call.method === 'PUT').length;
    await complete.runner.recoverIncomplete(saved.id, saved.revision); await complete.runner.task;
    assert.equal(complete.saved().status, 'completed');
    assert.deepEqual(complete.saved().checkpoint.incompleteCategories, []);
    assert.deepEqual(complete.visited, [partsUrl, chassisUrl, handlesUrl, listingUrl], 'retry the incomplete category and keep already collected offers');
    assert.equal(complete.calls.filter(call => call.method === 'PUT').length, writes, 'retrying Alças must not republish a saved seller');
    const mismatch = await run('MLB999');
    assert(!mismatch.visited.includes(offer.url), 'a listing with another category ID cannot authorize a seller lookup');
    assert.equal(mismatch.vendors.size, 0);
    for (const status of [403, 429]) {
        const blocked = await run(handles.key, status);
        assert.equal(blocked.saved().status, 'paused');
        assert.equal(blocked.saved().checkpoint.marketplaceAccess.status, status);
        assert.deepEqual(blocked.visited, status === 403 ? [partsUrl, base + '/'] : [partsUrl]);
        assert.equal(blocked.vendors.size, 0);
    }
}

function categoryRouteFixture(path, documents, store, httpStatus = 200) {
    const leaf = path.at(-1);
    const offer = salesListing('MLB1000001801', { vendas: 20, media_mensal: 5, rankable: true });
    const owner = seller('111');
    const h = harness({ [offer.url]: owner, [owner.perfilUrl]: owner, [owner.allAdsUrl]: { atBottom: true },
        ...documents(offer) }, async () => ({ anuncios: [offer], reason: 'complete' }), { categoryRouteStore: store });
    h.runner.taxonomy = { load: async () => ({ complete: true, updatedAt: '2026-11-30T12:00:00Z',
        children: () => [], get: key => path.find(node => node.key === key), pathFromRoot: () => copy(path) }) };
    h.runner.browser.getNavigationStatus = () => ({ url: h.runner.browser.getURL(),
        statusCode: typeof httpStatus === 'function' ? httpStatus(h.runner.browser.getURL()) : httpStatus });
    return { h, leaf, offer, run: async () => { await h.runner.start(leaf); await h.runner.task; } };
}

function memoryCategoryRoutes() {
    const routes = new Map();
    return { get: async path => routes.get(path.join('/')) || null,
        put: async (path, url) => routes.set(path.join('/'), url),
        forget: async (path, url) => { if (routes.get(path.join('/')) === url) routes.delete(path.join('/')); } };
}

async function publishedSkateBrakeListingReachesItsSeller() {
    const root = { key: 'MLB1276', nome: 'Esportes e Fitness', url: base + '/c/esportes-e-fitness' };
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const leaf = alias('MLB417840', 'Freios para Patins');
    const path = [root, alias('MLB1293', 'Patins e Skates'), alias('MLB455558', 'Peças'), leaf];
    const listing = 'https://lista.mercadolivre.com.br/esportes-fitness/patin-skateboard/pecas/freios-patins/';
    const store = memoryCategoryRoutes();
    const { h, offer, run } = categoryRouteFixture(path, seed => ({
        [listing]: { effectiveCategoryId: leaf.key, categoryDocumentIdentity: true, readyState: 'complete', anuncios: [seed] }
    }), store);
    await run();
    assert.equal(h.saved().status, 'completed');
    assert.equal(h.visited[0], listing, 'the published leaf must be the first navigation on an empty route cache');
    assert(!h.visited.includes(root.url));
    assert.equal(await store.get(path.map(node => node.key)), listing);
    assert(h.visited.includes(offer.url));
    assert.equal(h.vendors.get('id:111')?.anuncios[0].categoria_key, leaf.key);
    assert.equal(h.saved().counters.sellers, 1);
    for (const status of [403, 429]) {
        const emptyStore = memoryCategoryRoutes();
        const denied = categoryRouteFixture(path, seed => ({
            [listing]: { effectiveCategoryId: leaf.key, categoryDocumentIdentity: true, readyState: 'complete', anuncios: [seed] }
        }), emptyStore, status);
        await denied.run();
        assert.equal(denied.h.saved().status, 'paused');
        assert.deepEqual(denied.h.visited, [listing], 'a marketplace denial must not open another address');
        assert.equal(await emptyStore.get(path.map(node => node.key)), null);
        assert.equal(denied.h.vendors.size, 0);
    }
}

async function publishedHuntingPartsListingUsesTheExactCategory() {
    const home = base + '/';
    const department = { key: 'MLB1276', nome: 'Esportes e Fitness', url: base + '/c/esportes-e-fitness' };
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const camping = alias('MLB1362', 'Camping, Caça e Pesca');
    const hunting = alias('MLB438947', 'Artigos para Caça');
    const parts = alias('MLB412088', 'Peças');
    const path = [department, camping, hunting, parts];
    const pathIds = path.map(node => node.key);
    const listing = 'https://lista.mercadolivre.com.br/esportes-fitness/camping-caca-pesca/artigos-caca/pecas/*_NoIndex_True';
    const httpStatus = url => url === department.url || url === home ? 403 : 200;
    const fixture = (documentId, verificationUrl) => {
        const store = memoryCategoryRoutes();
        const result = categoryRouteFixture(path, offer => ({
            [listing]: verificationUrl
                ? { url: verificationUrl, readyState: 'complete', authRequired: true, authReason: 'ml_verification_required' }
                : { readyState: 'complete', categoryDocumentIdentity: true, effectiveCategoryId: documentId, anuncios: [offer] }
        }), store, httpStatus);
        if (verificationUrl) {
            const { browser } = result.h.runner;
            const getURL = browser.getURL.bind(browser);
            browser.getURL = () => getURL() === listing ? verificationUrl : getURL();
        }
        return { ...result, store };
    };

    const direct = fixture(parts.key);
    await direct.run();
    assert.equal(direct.h.visited[0], listing, 'the published listing opens first without a saved route');
    assert(!direct.h.visited.includes(department.url) && !direct.h.visited.includes(home));
    assert.equal(direct.h.saved().status, 'completed');
    assert.equal(direct.h.saved().counters.pages, 1);
    assert.equal(direct.h.vendors.get('id:111').anuncios[0].categoria_key, parts.key);
    assert.equal(await direct.store.get(pathIds), listing);

    const wrongCategory = fixture(hunting.key);
    await wrongCategory.run();
    assert.equal(wrongCategory.h.visited[0], listing);
    assert.equal(wrongCategory.h.saved().counters.pages, 0);
    assert.equal(wrongCategory.h.vendors.size, 0);
    assert(!wrongCategory.h.visited.includes(wrongCategory.offer.url));
    assert.equal(await wrongCategory.store.get(pathIds), null);

    const verification = fixture(null, base + '/gz/account-verification');
    await verification.run();
    assert.deepEqual(verification.h.visited, [listing], 'a verification redirect stops navigation');
    assert.equal(verification.h.saved().status, 'waiting_login');
    assert.equal(verification.h.saved().message, 'ml_verification_required');
    assert.equal(verification.h.saved().counters.pages, 0);
    assert.equal(verification.h.vendors.size, 0);
    assert.equal(await verification.store.get(pathIds), null);
}

async function deniedCategoryListingDistinguishesLoginFromAnAccessDenial() {
    const department = { key: 'MLB1276', nome: 'Esportes e Fitness', url: base + '/c/esportes-e-fitness' };
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const leaf = alias('MLB417840', 'Freios para Patins');
    const path = [department, alias('MLB1293', 'Patins e Skates'), alias('MLB455558', 'Peças'), leaf];
    const listing = 'https://lista.mercadolivre.com.br/esportes-fitness/patin-skateboard/pecas/freios-patins/';
    const otherDocument = base + '/categorias';
    const cases = [
        { description: 'verification on the denied listing', authReason: 'ml_verification_required', waiting: true },
        { description: 'login on the denied listing', authReason: 'ml_login_required', waiting: true },
        { description: '403 without a recognized login form' },
        { description: '403 with an unreadable document', readFails: true },
        { description: '403 with verification from a different document', authReason: 'ml_verification_required', changesDocument: true },
        { description: '403 without a committed document', didNotCommit: true },
        { description: '429 with a committed document', status: 429 }
    ];

    for (const { description, authReason = '', waiting = false, readFails = false, changesDocument = false,
        didNotCommit = false, status = 403 } of cases) {
        const store = memoryCategoryRoutes();
        const { h, run } = categoryRouteFixture(path, offer => ({
            [listing]: { readyState: 'complete', categoryDocumentIdentity: true, effectiveCategoryId: leaf.key, anuncios: [offer] }
        }), store);
        const { browser } = h.runner;
        const currentUrl = browser.getURL.bind(browser);
        browser.getURL = () => didNotCommit && currentUrl() === listing ? 'about:blank' : currentUrl();
        browser.getNavigationStatus = () => {
            const url = currentUrl();
            return { url, statusCode: url === listing ? status : 200, didNotCommit: url === listing && didNotCommit };
        };
        let inspections = 0;
        browser.inspectMercadoLivreAuth = async () => {
            inspections++;
            if (readFails) throw new Error('Could not read the committed document');
            if (changesDocument) await browser.navigate(otherDocument);
            return authReason;
        };
        await run();

        const job = h.saved();
        assert.equal(job.status, waiting ? 'waiting_login' : 'paused', description);
        if (waiting) assert.equal(job.message, authReason, description);
        assert.equal(job.checkpoint.marketplaceAccess.status, status, description);
        assert.equal(job.checkpoint.marketplaceAccess.stage, 'category', description);
        assert.equal(job.checkpoint.marketplaceAccess.url, status === 403 ? listing : undefined, description);
        assert.equal(job.checkpoint.marketplaceAccess.initialFailure, undefined, description);
        assert.equal(inspections, status === 403 && !didNotCommit ? 1 : 0, description);
        assert.deepEqual(h.visited, changesDocument ? [listing, otherDocument] : [listing], description);
        assert.equal(job.counters.pages, 0, description);
        assert.equal(h.vendors.size, 0, description);
        assert.equal(await store.get(path.map(node => node.key)), null, description);
    }
}

async function leafAccessDenialPersistsBeforeOpeningTheNextCategory() {
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const department = { key: 'MLB5672', nome: 'Acessórios para Veículos', url: base + '/c/acessorios-para-veiculos' };
    const scope = alias('MLB458077', 'Peças de Ajuste de Queda');
    const ancestry = [department, alias('MLB22693', 'Peças de Carros e Caminhonetes'), alias('MLB22648', 'Suspensão e Direção'), scope];
    const groupUrl = 'https://lista.mercadolivre.com.br/acessorios-veiculos/pecas-carros-caminhonetes/suspensao-direcao/pecas-ajuste-queda/';
    const arms = alias('MLB458079', 'Braços'), bushings = alias('MLB458084', 'Buchas');
    const armsUrl = groupUrl + 'bracos/*_NoIndex_True', bushingsUrl = groupUrl + 'buchas/*_NoIndex_True';
    const third = alias('MLB990503', 'Terceira folha da fixture'), thirdUrl = groupUrl + 'terceira/';
    const offer = salesListing('MLB1000001897');
    const owner = seller('111');
    const pending = job => job.checkpoint.incompleteCategories.map(row => [row.key, row.code]);
    const armsPending = [[arms.key, 'category_access_denied']];

    async function fixture({ savedJob, extraRoutes = [], armsLink, redirectArms = false, didNotCommit = false, inspect = async () => '' } = {}) {
        const routes = [[arms, armsUrl], [bushings, bushingsUrl], ...extraRoutes];
        const leaves = routes.map(([leaf]) => leaf);
        const store = memoryCategoryRoutes();
        const pages = { [offer.url]: owner, [owner.perfilUrl]: owner, [owner.allAdsUrl]: { atBottom: true } };
        const pathIds = ancestry.map(node => node.key);
        if (armsLink) {
            await store.put(pathIds, groupUrl);
            pages[groupUrl] = { readyState: 'complete', categoryDocumentIdentity: true, effectiveCategoryId: scope.key,
                categoryContext: { key: scope.key, baseUrl: groupUrl },
                categories: [{ key: armsLink === 'id' ? arms.key : 'bracos', nome: arms.nome, url: armsUrl }] };
        }
        for (const [leaf, url] of routes) {
            if (leaf !== arms || !armsLink) await store.put([...pathIds, leaf.key], url);
            pages[url] = { readyState: 'complete', categoryDocumentIdentity: true, effectiveCategoryId: leaf.key,
                categoryContext: { key: leaf.key, baseUrl: url.replace(/\*_NoIndex_True$/, '') },
                ...(leaf === bushings ? { anuncios: [offer] } : { empty: true }) };
        }
        const h = harness(pages, async () => ({ anuncios: [offer], reason: 'complete' }), { categoryRouteStore: store });
        const children = Object.fromEntries(leaves.map(leaf => [leaf.key, []]));
        h.restoreCheckpoint(savedJob || { ...h.saved(), status: 'paused', checkpoint: {
            scope: { category: scope }, categories: [scope, ...leaves], categoryIndex: 1, countedCategoryKeys: [scope.key],
            discoveryInitialized: true, currentCategory: arms, salesCollectionVersion: 2,
            officialTaxonomy: { updatedAt: '2026-12-02T12:00:00Z', ancestry, children: { ...children, [scope.key]: leaves } }
        } });
        const statuses = new Map([[armsUrl, 403]]);
        const { browser } = h.runner;
        const getUrl = browser.getURL;
        browser.getURL = () => redirectArms && getUrl() === armsUrl ? base + '/' : getUrl();
        browser.getNavigationStatus = () => ({ url: browser.getURL(), statusCode: statuses.get(getUrl()) || 200,
            didNotCommit: didNotCommit && getUrl() === armsUrl });
        browser.inspectMercadoLivreAuth = inspect;
        const navigate = browser.navigate;
        const entered = [];
        browser.navigate = async (url, signal) => {
            entered.push({ url, saved: h.saved() });
            return navigate(url, signal);
        };
        return { h, statuses, entered, resume: async () => { await h.runner.resume('run-1'); await h.runner.task; } };
    }

    const first = await fixture({ armsLink: 'id', extraRoutes: [[third, thirdUrl]] });
    first.statuses.set(bushingsUrl, 403);
    await first.resume();
    assert.deepEqual(first.h.visited, [groupUrl, armsUrl, bushingsUrl], 'a denied leaf is not revisited before the next independent leaf');
    const beforeBushings = first.entered.find(entry => entry.url === bushingsUrl).saved;
    assert.deepEqual(pending(beforeBushings), armsPending);
    assert.equal(beforeBushings.checkpoint.categoryIndex, 2, 'persist the cursor before the next navigation');
    for (const job of [first.h.saved(), beforeBushings]) assert.equal(job.counters.pages, 0);
    const assertPausedAtBushings = job => {
        assert.equal(job.status, 'paused');
        assert.deepEqual(pending(job), armsPending);
        assert.equal(job.checkpoint.currentCategory.key, bushings.key);
        assert.equal(job.checkpoint.categoryIndex, 2);
        assert.equal(job.checkpoint.marketplaceAccess.status, 403);
        assert.equal(job.checkpoint.marketplaceAccess.url, bushingsUrl);
    };
    assertPausedAtBushings(first.h.saved());

    const restarted = await fixture({ savedJob: beforeBushings, extraRoutes: [[third, thirdUrl]] });
    await restarted.h.runner.status('run-1');
    restarted.statuses.set(bushingsUrl, 403);
    await restarted.resume();
    assert.deepEqual(restarted.h.visited, [bushingsUrl], 'a fresh runner preserves the first refusal and starts at the sibling');
    assertPausedAtBushings(restarted.h.saved());
    restarted.statuses.delete(bushingsUrl);
    await restarted.resume();
    const partial = restarted.h.saved();
    assert.equal(partial.status, 'completed_partial');
    assert.deepEqual(pending(partial), armsPending);
    assert.equal(restarted.h.individualAds.get('id:111').get(offer.id).categoria_key, bushings.key);
    restarted.statuses.delete(armsUrl);
    await restarted.h.runner.recoverIncomplete('run-1', partial.revision); await restarted.h.runner.task;
    assert.equal(restarted.h.saved().status, 'completed');
    assert.deepEqual(pending(restarted.h.saved()), []);
    assert.equal(restarted.h.saved().counters.ads, partial.counters.ads, 'recovering Braços preserves the advertisement from Buchas');
    assert.equal(restarted.h.visited.at(-1), armsUrl);

    const fourth = alias('MLB990504', 'Quarta folha da fixture'), fourthUrl = groupUrl + 'quarta/';
    const separated = await fixture({ extraRoutes: [[third, thirdUrl], [fourth, fourthUrl]] });
    separated.statuses.set(thirdUrl, 403);
    await separated.resume();
    assert.equal(separated.h.saved().status, 'completed_partial', 'a confirmed accessible leaf clears the consecutive refusal count');
    assert.deepEqual(pending(separated.h.saved()), [...armsPending, [third.key, 'category_access_denied']]);
    assert(separated.h.visited.includes(fourthUrl));

    for (const control of [
        { label: 'Mercado Livre login', inspect: async () => 'ml_login_required', status: 'waiting_login' },
        { label: 'Mercado Livre verification', inspect: async () => 'ml_verification_required', status: 'waiting_login' },
        { label: 'failed inspection', inspect: async () => { throw new Error('could not inspect the page'); } },
        { label: 'redirected to the homepage', redirectArms: true },
        { label: 'response without a committed document', didNotCommit: true },
        { label: 'label-only link on a confirmed parent', armsLink: 'label' },
        { label: 'rate limited', http: 429 }
    ]) {
        const blocked = await fixture(control);
        if (control.http) blocked.statuses.set(armsUrl, control.http);
        await blocked.resume();
        const job = blocked.h.saved();
        assert.equal(job.status, control.status || 'paused', control.label);
        assert.equal(job.checkpoint.marketplaceAccess.status, control.http || 403, control.label);
        assert.equal(job.checkpoint.categoryIndex, 1, control.label);
        assert.deepEqual(pending(job), [], control.label);
        assert.deepEqual(blocked.h.visited, control.armsLink ? [groupUrl, armsUrl] : [armsUrl], control.label);
    }
}

async function resumeHeavyVehicleHeatersFromHomeDenial() {
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const root = { ...alias('MLB5672', 'Acessórios para Veículos'), url: base + '/c/acessorios-para-veiculos' };
    const scope = alias('MLB412365', 'Acessórios de Interior'), leaf = alias('MLB456396', 'Aquecedores');
    const path = [root, alias('MLB438364', 'Acessórios de Linha Pesada'), scope, leaf];
    const listing = 'https://lista.mercadolivre.com.br/acessorios-caminhoes-interior-aquecedores/';
    const previous = 'https://lista.mercadolivre.com.br/rota-antiga/';
    for (const denied of [false, true]) {
        const store = memoryCategoryRoutes();
        if (denied) await store.put(path.map(node => node.key), previous);
        const { h } = categoryRouteFixture(path, seed => ({
            [previous]: { readyState: 'complete' },
            [listing]: { readyState: 'complete', categoryDocumentIdentity: true, effectiveCategoryId: leaf.key, anuncios: [seed] }
        }), store, url => url === previous ? 404 : url === listing && denied ? 403 : 200);
        h.runner.browser.inspectMercadoLivreAuth = async () => 'ml_verification_required';
        h.restoreCheckpoint({ ...h.saved(), status: 'paused', counters: { ...h.saved().counters, categories: 1 }, checkpoint: {
            scope: { category: scope }, categories: [scope, leaf], categoryIndex: 1, collectVisible: true,
            currentCategory: leaf, countedCategoryKeys: [scope.key], discoveryInitialized: true,
            officialTaxonomy: { updatedAt: '2026-12-02T12:00:00Z', ancestry: path.slice(0, -1),
                children: { [scope.key]: [leaf], [leaf.key]: [] } },
            marketplaceAccess: { status: 403, stage: 'category', url: base + '/' }
        } });
        await h.runner.resume(h.saved().id, { collectVisible: true }); await h.runner.task;
        const saved = h.saved();
        assert(!h.visited.includes(base + '/'), 'resume from the actual category when its listing is known');
        if (denied) {
            assert.deepEqual(h.visited, [previous, listing]);
            assert.equal(saved.status, 'waiting_login');
            assert.equal(saved.message, 'ml_verification_required');
            assert.equal(saved.counters.pages, 0);
            const expected = { status: 403, stage: 'category', url: listing,
                initialFailure: { categoryKey: leaf.key, code: 'category_not_found', dependencyKey: leaf.key, status: 404 } };
            assert.deepEqual(saved.checkpoint.marketplaceAccess, expected);
            assert.deepEqual((await h.runner.status(saved.id)).job.marketplaceAccess, expected);
            await assert.rejects(h.runner.resume(saved.id, { collectVisible: true }), /estado da pesquisa mudou/);
        } else {
            assert.equal(h.visited[0], listing);
            assert.equal(saved.status, 'completed');
            assert.equal(saved.counters.pages, 1);
            assert.equal(saved.counters.sellers, 1);
            assert.equal(saved.counters.ads, 1);
            assert.equal(h.vendors.get('id:111').anuncios[0].categoria_key, leaf.key);
        }
    }
}

async function visibleResumePreservesTheAutomotiveCategoryCursor() {
    const jobId = 'hydraulic-pump-search';
    const home = base + '/';
    const department = { key: 'MLB5672', nome: 'Acessórios para Veículos', url: base + '/c/acessorios-para-veiculos' };
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const scope = alias('MLB458094', 'Peças de Bombas Hidráulicas');
    const leaf = alias('MLB193737', 'Bomba Hidráulica');
    const departmentListing = 'https://lista.mercadolivre.com.br/acessorios-veiculos/';
    const scopeListing = departmentListing + 'fixture-bombas-hidraulicas/';
    const leafListing = scopeListing + 'bomba-hidraulica/';
    const categoryPage = (category, properties) => ({ readyState: 'complete',
        categoryDocumentIdentity: true, effectiveCategoryId: category.key, ...properties });

    for (const listingStatus of [200, 403]) {
        const { h, offer } = categoryRouteFixture([department, scope, leaf], seed => ({
            [departmentListing]: categoryPage(department, { categories: [{ ...scope, url: scopeListing }] }),
            [scopeListing]: categoryPage(scope, { categories: [{ ...leaf, url: leafListing }] }),
            [leafListing]: categoryPage(leaf, { anuncios: [seed] })
        }), memoryCategoryRoutes(), url => url === leafListing ? listingStatus : url === home ? 403 : 200);
        h.restoreCheckpoint({ ...h.saved(), id: jobId, status: 'paused', generation: 3,
            counters: { ...h.saved().counters, categories: 1 }, checkpoint: {
                scope: { category: scope }, categories: [scope, leaf], categoryIndex: 1,
                currentCategory: leaf, countedCategoryKeys: [scope.key], discoveryInitialized: true,
                officialTaxonomy: { updatedAt: '2026-12-02T12:00:00Z', ancestry: [department, scope],
                    children: { [scope.key]: [leaf], [leaf.key]: [] } },
                marketplaceAccess: { status: 403, stage: 'category', url: home }
            } });
        const prepared = [];
        h.runner.browser.prepare = async options => {
            assert.equal(h.saved().checkpoint.collectVisible, true, 'persist the choice before opening the browser');
            prepared.push(options);
        };

        await h.runner.resume(jobId, { collectVisible: true });
        await h.runner.task;
        assert.deepEqual(prepared, [{ collectVisible: true }]);
        assert.deepEqual(h.calls.filter(call => call.method === 'PATCH' && call.body.collect_visible), [{
            method: 'PATCH', path: `/api/pesquisa-mercado/jobs/${jobId}/checkpoint`, body: { collect_visible: true, generation: 3 }
        }]);
        const saved = h.saved();
        assert.deepEqual(saved.checkpoint.scope.category, scope);
        assert.equal(saved.checkpoint.collectVisible, true);
        const expectedNavigation = [departmentListing, scopeListing, leafListing];
        const firstPage = h.calls.find(call => call.method === 'PATCH' && call.body.checkpoint?.page)?.body;
        if (listingStatus === 200) {
            assert.deepEqual(h.visited.slice(0, expectedNavigation.length), expectedNavigation);
            assert.equal(saved.status, 'completed');
            assert.equal(firstPage?.checkpoint.page.categoryKey, leaf.key);
            assert.equal(firstPage.checkpoint.page.index, 0);
            assert.equal(firstPage.checkpoint.page.anuncios[0].id, offer.id);
            assert.equal(firstPage.counters.pages, 1);
            assert.equal(saved.counters.categories, 2);
            assert.equal(saved.counters.ads, 1);
            assert.equal(saved.checkpoint.categoryIndex, 2);
        } else {
            assert.deepEqual(h.visited, expectedNavigation, 'stop at the denied listing');
            assert.equal(saved.status, 'paused');
            assert.deepEqual(saved.checkpoint.marketplaceAccess, { status: 403, stage: 'category', url: leafListing });
            assert.equal(saved.checkpoint.categoryIndex, 1);
            assert.deepEqual(saved.checkpoint.currentCategory, leaf);
            assert.equal(saved.counters.categories, 1);
            assert.equal(saved.counters.pages, 0);
            assert.equal(saved.counters.ads, 0);
            assert.equal(firstPage, undefined);
        }
    }
}

async function recoveredCategoryListingIsRevalidatedBeforeReuse() {
    const listings = 'https://lista.mercadolivre.com.br/';
    const leaf = { key: 'MLB122194', nome: 'Elastômeros', url: listings + 'fixture-rota-anterior/' };
    const path = [{ key: 'MLB1276', nome: 'Esportes e Fitness', url: base + '/c/esportes-e-fitness' },
        { key: 'MLB1292', nome: 'Ciclismo', url: listings + 'esportes-fitness/ciclismo/' }, leaf];
    const pathIds = path.map(node => node.key);
    const home = base + '/', results = listings + 'elastomeros?sb=all_mercadolibre';
    const recovered = listings + 'esportes-fitness/ciclismo/pecas/elastomeros/';
    const unrelated = salesListing('MLB1000001888');
    const start = async (store, { documentId = leaf.key, status = 200 } = {}) => {
        const fixture = categoryRouteFixture(path, seed => ({
            [leaf.url]: { categoryNotFound: true, empty: true, readyState: 'complete' },
            [home]: { readyState: 'complete' },
            [results]: { readyState: 'complete', anuncios: [unrelated],
                categories: [{ key: leaf.key, nome: leaf.nome, url: recovered + 'elastomeros_NoIndex_True' }] },
            [recovered]: { categoryDocumentIdentity: true, effectiveCategoryId: documentId, readyState: 'complete', anuncios: [seed] }
        }), store, url => url === recovered ? status : 200);
        const { browser } = fixture.h.runner, execute = browser.executeJavaScript.bind(browser);
        browser.executeJavaScript = async script => {
            if (!script.includes('function submitObservedSearch(')) return execute(script);
            assert.equal(browser.getURL(), home, 'the fallback queries the observed home form after the original route fails');
            await browser.navigate(results);
            return true;
        };
        await fixture.run();
        assert(!fixture.h.visited.includes(unrelated.url), 'a keyword hit is not a seller seed');
        return fixture;
    };
    const store = memoryCategoryRoutes();
    const cold = await start(store);
    assert.deepEqual(cold.h.visited.slice(0, 4), [leaf.url, home, results, recovered]);
    assert.equal(cold.h.saved().status, 'completed');
    assert.equal(cold.h.vendors.get('id:111')?.anuncios[0].categoria_key, leaf.key);
    assert.equal(await store.get(pathIds), recovered);
    const warm = await start(store);
    assert.equal(warm.h.visited[0], recovered);
    assert(!warm.h.visited.includes(leaf.url) && !warm.h.visited.includes(home));
    assert.equal(warm.h.vendors.size, 1);
    const mismatch = await start(store, { documentId: 'MLB999999' });
    assert(!mismatch.h.visited.includes(mismatch.offer.url), 'an outdated cache cannot expose another category’s offers');
    assert.equal(mismatch.h.vendors.size, 0);
    assert.equal(await store.get(pathIds), null);
    const unconfirmedStore = memoryCategoryRoutes();
    await start(unconfirmedStore, { status: 0 });
    assert.equal(await unconfirmedStore.get(pathIds), null, 'a candidate without a correlated successful HTTP response is not cached');
}

async function categoryEntryFailureTriesAnIndependentOfficialRoute() {
    const home = base + '/';
    const department = { key: 'MLB1276', nome: 'Esportes e Fitness', url: base + '/c/esportes-e-fitness' };
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const group = alias('MLB310001', 'Ciclismo');
    const leaf = alias('MLB310002', 'Luzes para Bicicleta');
    const path = [department, group, leaf];
    const listing = 'https://lista.mercadolivre.com.br/esportes-fitness/ciclismo/luzes-bicicleta/';
    const query = 'luzes-bicicleta-ciclismo';
    const results = 'https://lista.mercadolivre.com.br/' + query;
    const irrelevant = salesListing('MLB1000001890');
    const cases = [
        { entryStatus: 403, completed: true },
        { entryStatus: 403, didNotCommit: true, completed: true },
        { entryStatus: 403, verificationRequired: true },
        { entryStatus: 404, completed: true },
        { entryStatus: 403, wrongListingId: true, pausedAt: department.url },
        { entryStatus: 403, listingStatus: 403, pausedAt: listing },
        { entryStatus: 403, homeStatus: 429 },
        { entryStatus: 429 }
    ];

    for (const { entryStatus, didNotCommit = false, wrongListingId = false, listingStatus = 200,
        homeStatus = 200, verificationRequired = false, completed = false, pausedAt } of cases) {
        const store = memoryCategoryRoutes();
        const { h, offer, run } = categoryRouteFixture(path, seed => ({
            [department.url]: { readyState: 'complete',
                ...(verificationRequired ? { authRequired: true, authReason: 'ml_verification_required' } : {}) },
            [home]: { readyState: 'complete' },
            [results]: { readyState: 'complete', anuncios: [irrelevant],
                categories: [{ ...leaf, url: listing + query + '_NoIndex_True' }] },
            [listing]: { readyState: 'complete', categoryDocumentIdentity: true,
                effectiveCategoryId: wrongListingId ? group.key : leaf.key, anuncios: [seed] }
        }), store);

        const { browser } = h.runner;
        const currentUrl = browser.getURL.bind(browser);
        browser.getURL = () => didNotCommit && currentUrl() === department.url ? 'about:blank' : currentUrl();
        browser.getNavigationStatus = () => {
            const url = currentUrl();
            if (url === department.url) return { url, statusCode: entryStatus, didNotCommit };
            if (url === home) return { url, statusCode: homeStatus, retryAfterMs: 60_000 };
            return { url, statusCode: url === listing ? listingStatus : 200 };
        };
        const execute = browser.executeJavaScript.bind(browser);
        browser.executeJavaScript = async script => {
            if (!script.includes('function submitObservedSearch(')) return execute(script);
            assert.equal(browser.getURL(), home);
            await browser.navigate(results);
            return true;
        };
        await run();

        const expectedRoute = [department.url];
        if (entryStatus !== 429 && !verificationRequired) {
            expectedRoute.push(home);
            if (homeStatus !== 429) expectedRoute.push(results, listing);
        }
        assert.deepEqual(h.visited.slice(0, expectedRoute.length), expectedRoute);
        assert.equal(h.visited.filter(url => url === department.url).length, 1);
        assert(!h.visited.includes(irrelevant.url), 'an offer from the search form is not a seller seed');
        assert.deepEqual(h.saved().checkpoint.scope.category, leaf);
        if (completed) {
            assert.equal(h.saved().status, 'completed');
            assert.equal(h.saved().counters.pages, 1);
            assert.equal(h.vendors.get('id:111').anuncios[0].categoria_key, leaf.key);
            assert.equal(await store.get(path.map(node => node.key)), listing);
        } else if (verificationRequired) {
            assert.deepEqual(h.visited, [department.url]);
            assert.equal(h.saved().status, 'waiting_login');
            assert.equal(h.saved().message, 'ml_verification_required');
            assert.equal(h.vendors.size, 0);
        } else {
            assert.equal(h.saved().status, 'paused');
            assert.equal(h.saved().counters.pages, 0);
            assert.equal(h.vendors.size, 0);
            assert(!h.visited.includes(offer.url));
            const access = h.saved().checkpoint.marketplaceAccess;
            assert.equal(access.status, pausedAt ? 403 : 429);
            assert.equal(access.url, pausedAt);
            if (listingStatus === 403 || homeStatus === 429) {
                assert.equal(access.initialFailure.categoryKey, leaf.key);
                assert.equal(access.initialFailure.code, 'marketplace_http_403');
                assert.equal(access.initialFailure.status, 403);
                assert.deepEqual(h.runner.snapshot().job.marketplaceAccess.initialFailure, access.initialFailure);
            } else {
                assert.equal(access.initialFailure, undefined, 'a single denial has no earlier access failure');
            }
            assert.equal(await store.get(path.map(node => node.key)), null);
        }
    }
}

async function gateAutomationParts() {
    const alias = (key, nome) => ({ key, nome, url: 'https://lista.mercadolivre.com.br/_CatId_' + key });
    const department = { key: 'MLB1574', nome: 'Casa, Móveis e Decoração', url: base + '/c/casa-moveis-e-decoracao' };
    const security = alias('MLB7069', 'Segurança para Casa');
    const gates = alias('MLB412355', 'Automação para Portões');
    const parts = alias('MLB411819', 'Peças');
    const ancestry = [department, security, gates, parts];
    const landing = 'https://lista.mercadolivre.com.br/casa-moveis-decoracao/seguranca-casa/automacao-portoes/pecas/';
    const listing = landing + '*_NoIndex_True';
    const offer = { id: 'MLB1000000001', url: base + '/MLB-1000000001-placa' };
    const owner = seller('222');
    async function run({ path = ancestry, documentId = parts.key, http = 200, retry = false } = {}) {
        const scope = path.at(-1);
        const h = harness({
            [department.url]: { categories: [], anuncios: [] },
            [landing]: { categoryTrends: true, categoryBrowse: { key: parts.key, url: listing } },
            [listing]: { categoryDocumentIdentity: true, effectiveCategoryId: documentId, anuncios: [offer] },
            [offer.url]: owner, [owner.perfilUrl]: owner, [owner.allAdsUrl]: { atBottom: true }
        });
        h.runner.browser.getNavigationStatus = () => ({ url: h.runner.browser.getURL(), statusCode: http });
        h.runner.taxonomy = { load: async () => ({ complete: true, updatedAt: '2026-11-25T12:00:00Z',
            children: () => [], get: key => path.find(node => node.key === key), pathFromRoot: () => copy(path) }) };
        if (retry) {
            const saved = h.saved();
            saved.status = 'failed';
            saved.checkpoint = { scope: { category: scope }, categories: [scope], currentCategory: scope,
                discoveryInitialized: true, categoryIndex: 0, incompleteCategories: [{ ...scope,
                    code: 'category_filters_unavailable', stage: 'navigation', dependency_key: department.key }],
                officialTaxonomy: { updatedAt: '2026-11-25T12:00:00Z', children: { [scope.key]: [] }, ancestry: path } };
            h.restoreCheckpoint(saved);
            await h.runner.recoverIncomplete(saved.id, saved.revision);
        } else await h.runner.start(scope);
        await h.runner.task;
        return h;
    }
    for (const retry of [false, true]) {
        const result = await run({ retry });
        assert.deepEqual(result.visited.slice(0, 2), [landing, listing], 'enter Peças directly on a new search and on retry');
        assert.equal(result.saved().status, 'completed');
        assert.equal(result.vendors.get('id:222')?.seller.categoria, parts.nome);
        assert.deepEqual(result.saved().checkpoint.incompleteCategories, []);
        assert.deepEqual(result.saved().checkpoint.scope.category, parts, 'keep the original scope saved by the taxonomy');
    }
    for (const path of [[department, security, gates, alias('MLB999', 'Peças')],
        [department, security, alias('MLB999', 'Outro ramo'), parts]]) {
        const outside = await run({ path });
        assert(!outside.visited.includes(landing), 'only the matching official ancestry can use the direct entry');
        assert.equal(outside.vendors.size, 0);
    }
    const mismatch = await run({ documentId: gates.key });
    assert(!mismatch.visited.includes(offer.url));
    assert.equal(mismatch.vendors.size, 0);
    const blocked = await run({ http: 403 });
    assert.deepEqual(blocked.visited, [landing], 'a denied direct entry stops without switching routes');
    assert.equal(blocked.saved().status, 'paused');
    assert.equal(blocked.vendors.size, 0);
}

async function officialDirectoryAndRescueSettles() {
    const index = `${base}/categorias`;
    const publishedDepartment = 'https://lista.mercadolivre.com.br/acessorios-veiculos/';
    const native = 'https://lista.mercadolivre.com.br/acessorios-veiculos/acessorios-nauticos/';
    const vehicles = { key: 'MLB5672', nome: 'Acessorios para Veiculos', url: 'https://lista.mercadolivre.com.br/_CatId_MLB5672' };
    const scope = { key: 'MLB6005', nome: 'Acessorios Nauticos', url: 'https://lista.mercadolivre.com.br/_CatId_6005' };
    const rootLink = { key: 'root-link', nome: vehicles.nome, url: `${base}/c/acessorios-para-veiculos` };
    const scopeLink = { key: 'scope-link', nome: scope.nome, url: native };
    const directory = { url: index, readyState: 'complete', categories: [rootLink],
        categoryTree: [{ ...rootLink, children: [scopeLink] }] };
    const taxonomy = () => ({ load: async () => ({ complete: true, updatedAt: '2026-10-08T12:00:00Z',
        get: key => [vehicles, scope].find(node => node.key === key), children: () => [],
        pathFromRoot: () => copy([vehicles, scope]) }) });

    for (const [description, initial] of [
        ['previous product document', { url: `${base}/p/MLB123456789`, readyState: 'complete',
            anuncios: [{ id: 'old-product' }] }],
        ['loading directory document', { ...directory, readyState: 'loading' }],
    ]) {
        let indexReads = 0;
        const h = harness({ [index]: () => ++indexReads === 1 ? copy(initial) : copy(directory),
            [native]: { empty: true, readyState: 'complete' } });
        h.runner.taxonomy = taxonomy();
        await h.runner.start(scope); await h.runner.task;
        assert.equal(h.saved().status, 'completed', description + ' must settle to the official directory');
        assert.equal(indexReads, 3, description + ' must precede two stable ready reads');
        assert.deepEqual(h.visited, [publishedDepartment, index, native]);
        assert.equal(h.saved().counters.pages, 1, 'directory settling is not a discovery page');
        assert.deepEqual(h.saved().checkpoint.scope.category, scope);
    }

    const wrongDestination = harness({ [index]: { ...directory, url: `${base}/c/agro` },
        [native]: { empty: true } });
    wrongDestination.runner.taxonomy = taxonomy();
    await wrongDestination.runner.start(scope); await wrongDestination.runner.task;
    assert.equal(wrongDestination.saved().status, 'failed', 'a directory tree from another destination is never consumed');
    assert.deepEqual(wrongDestination.visited, [publishedDepartment, index],
        'a mismatched directory document cannot start a home search or supply category links');
    assert.equal(wrongDestination.saved().counters.pages, 0);
    assert.deepEqual(wrongDestination.saved().checkpoint.scope.category, scope);

    for (const [description, initial] of [
        ['previous rescue document', { url: scope.url, categoryNotFound: true, empty: true, readyState: 'complete' }],
        ['loading rescue document', { url: native, categoryNotFound: true, empty: true, readyState: 'loading' }],
    ]) {
        let categoryReads = 0;
        const h = harness({ [index]: directory,
            [native]: () => ++categoryReads === 1 ? copy(initial)
                : { url: native, empty: true, readyState: 'complete' } });
        h.runner.taxonomy = taxonomy();
        await h.runner.start(scope); await h.runner.task;
        assert.equal(h.saved().status, 'completed', description + ' is not a settled unavailable category');
        assert.equal(categoryReads, 3, description + ' must precede two stable ready reads');
        assert.equal(h.saved().counters.pages, 1);
        assert.equal(h.saved().checkpoint.incompleteCategories.length, 0);
    }
}

function avantFlowPages() {
    return {
        [`${base}/`]: { categories: [{ key: 'a', nome: 'A', url: `${base}/a` }] },
        [`${base}/a`]: { anuncios: [{ id: 'seed-a', url: `${base}/product-a` }] },
        [`${base}/product-a`]: seller('111'), [`${base}/perfil/111`]: seller('111'),
        [`${base}/anuncios/111`]: {}
    };
}

async function automaticAvantLoginAndFreshDocument() {
    for (const modalVisible of [false, true]) {
        let authenticated = false, loginAttempts = 0;
        const calls = [], pages = avantFlowPages();
        const firstPage = `${base}/anuncios/111`;
        pages[firstPage] = () => authenticated ? { url: firstPage, ...seller('111') }
            : modalVisible ? { url: firstPage, avantAuthRequired: true, readyState: 'complete' }
            : { url: firstPage, ...seller('999') };
        const h = harness(pages, async () => {
            assert(authenticated, 'seller collection requires a confirmed Avant session');
            return { anuncios: [{ id: 'MLB1000000001', rankable: true }] };
        });
        h.runner.browser.ensureAvantSession = async ({ signal, force }) => {
            assert(signal instanceof AbortSignal);
            calls.push({ force, url: h.runner.browser.getURL() });
            const attempted = !authenticated;
            if (attempted) loginAttempts += 1;
            authenticated = true;
            return { authenticated, attempted };
        };
        await h.runner.start(); await h.runner.task;
        assert.equal(h.saved().status, 'completed');
        assert.equal(loginAttempts, 1, 'one actual authentication, with or without a visible modal');
        assert.equal(calls.filter(call => call.force).length, modalVisible ? 1 : 0);
        assert(calls.every(call => call.url === firstPage), 'normal authentication belongs to the first seller page and collector');
        assert(!h.vendors.has('id:999'), 'login reload must discard the seller document read before authentication');
        assert.equal(h.saved().counters.pages, 1, 'authentication reload cannot duplicate the category checkpoint');
        assert.equal(h.vendors.size, 1);
        assert.equal(h.saved().counters.ads, 1);
    }
}

async function automaticAvantDocumentReloadRecovery() {
    for (const scenario of ['existing-session', 'submitted-login', 'unconfirmed-login']) {
        const h = harness(avantFlowPages());
        const category = { key: 'a', nome: 'A', url: `${base}/a` };
        const previous = h.saved();
        previous.status = 'paused';
        previous.counters.pages = 1;
        previous.checkpoint = { categories: [category], categoryIndex: 0, discoveryInitialized: true,
            currentCategory: category, seenSeedIds: ['previous-seed'], seenSellerKeys: [],
            page: { categoryKey: 'a', url: `${base}/a`, index: 0,
                anuncios: [{ id: 'seed-a', url: `${base}/product-a` }] } };
        h.restoreCheckpoint(previous);
        let probes = 0, submissions = 0, publications = 0, interrupted = false;
        let interruptedCheckpoint;
        const api = h.runner.api;
        h.runner.api = async (...args) => {
            if (args[0] === 'PUT' && !args[2].individual) publications += 1;
            return api(...args);
        };
        const mainFrame = {};
        const authFrame = { url: 'https://auth.avantprocloud.com.br/', parent: mainFrame,
            async executeJavaScript() {
                submissions += 1;
                assert.equal(submissions, 1, 'a document reload must not resubmit the login');
                return { submitted: true };
            } };
        mainFrame.framesInSubtree = [mainFrame, authFrame];
        const contents = { mainFrame, getURL: () => h.runner.browser.getURL(),
            isDestroyed: () => false, isLoadingMainFrame: () => false,
            async executeJavaScript() {
                probes += 1;
                if (!interrupted && (scenario === 'existing-session' || submissions > 0)) {
                    interrupted = true;
                    interruptedCheckpoint = copy(h.runner.checkpoint);
                    assert.equal(publications, 0, 'an unconfirmed page cannot publish seller data');
                    throw new Error('Execution context was destroyed, most likely because of a navigation.');
                }
                return { state: scenario === 'existing-session'
                    || submissions > 0 && scenario === 'submitted-login' ? 'authenticated' : 'login_form' };
            } };
        const session = new AvantSession({ getContents: () => contents,
            getEmail: () => 'researcher@account.example', getContext: () => 1,
            timeoutMs: 100, probeMs: 20, pollMs: 1 });
        h.runner.browser.ensureAvantSession = options => session.ensure(options);
        await h.runner.resume('run-1');
        await h.runner.task;
        assert(interrupted, 'the fixture must interrupt the real AvantSession main-document probe');
        assert.equal(interruptedCheckpoint.page.index, 0);
        assert.equal(interruptedCheckpoint.categoryIndex, 0);
        assert.deepEqual(interruptedCheckpoint.seenSeedIds, ['previous-seed']);
        assert.equal(h.saved().counters.pages, 1, 'authentication cannot duplicate the saved category page');
        assert.equal(submissions, scenario === 'existing-session' ? 0 : 1);
        if (scenario === 'unconfirmed-login') {
            assert.equal(h.saved().status, 'waiting_login', 'a persistent invalid session remains blocked');
            assert.equal(publications, 0);
            assert.equal(h.saved().checkpoint.page.index, 0);
            assert.equal(h.saved().checkpoint.categoryIndex, 0);
            assert.deepEqual(h.saved().checkpoint.seenSeedIds, ['previous-seed']);
        } else {
            assert.equal(h.saved().status, 'completed', `${scenario} must confirm the fresh document automatically`);
            assert(probes > 1, 'the fresh document must be probed after the reload');
            assert.equal(publications, 1, 'the resumed seller must be published exactly once');
            assert.equal(h.saved().counters.ads, 1);
            assert.equal(h.saved().counters.sellers, 1);
            assert(!h.events.some(event => event.job.status === 'waiting_login'), 'a transient reload must not request manual login');
        }
    }
}

async function discoveryDoesNotRequireAvantControls() {
    const pages = {
        [`${base}/`]: { categories: [{ key: 'a', nome: 'A', url: `${base}/a` }] },
        [`${base}/a`]: { empty: true, hasNext: true, clickNext: `${base}/a2` },
        [`${base}/a2`]: { empty: true }
    };
    const empty = harness(pages);
    let discoveryChecks = 0;
    empty.runner.browser.ensureAvantSession = async () => {
        discoveryChecks += 1;
        return { authenticated: false, attempted: false, reason: 'unknown' };
    };
    await empty.runner.start(); await empty.runner.task;
    assert.equal(empty.saved().status, 'completed', 'index/category discovery and JavaScript pagination do not require Avant controls');
    assert.equal(discoveryChecks, 0);
    assert.equal(empty.saved().counters.pages, 2);
    assert.equal(empty.vendors.size, 0);

    let collectionCalls = 0, firstPageChecks = 0;
    const blocked = harness(avantFlowPages(), async () => {
        collectionCalls += 1;
        return { anuncios: [] };
    });
    blocked.runner.browser.ensureAvantSession = async () => {
        firstPageChecks += 1;
        assert.equal(blocked.runner.browser.getURL(), `${base}/anuncios/111`, 'unknown is checked only when the first seller page needs Avant');
        return { authenticated: false, attempted: false, reason: 'unknown' };
    };
    await blocked.runner.start(); await blocked.runner.task;
    assert.equal(blocked.saved().status, 'waiting_login', 'unknown cannot authorize collection without an Avant session');
    assert.deepEqual(blocked.visited, [`${base}/`, `${base}/a`, `${base}/product-a`, `${base}/perfil/111`, `${base}/anuncios/111`]);
    assert.equal(firstPageChecks, 1);
    assert.equal(collectionCalls, 0);
    assert.equal(blocked.saved().checkpoint.page.index, 0);
    assert.equal(blocked.vendors.size, 0);
}

async function automaticAvantRecoveryDuringCollection() {
    let collections = 0, forceCalls = 0, publications = 0;
    const h = harness(avantFlowPages(), async () => {
        collections += 1;
        return collections === 1
            ? { authRequired: true, reason: 'avant_login_required', anuncios: [{ id: 'discarded-partial' }] }
            : { anuncios: [{ id: 'MLB1000000001', rankable: true }] };
    });
    const api = h.runner.api;
    h.runner.api = async (...args) => {
        if (args[0] === 'PUT' && !args[2].individual) publications += 1;
        return api(...args);
    };
    h.runner.browser.ensureAvantSession = async ({ force }) => {
        if (force) forceCalls += 1;
        return { authenticated: true, attempted: force };
    };
    await h.runner.start(); await h.runner.task;
    assert.equal(h.saved().status, 'completed');
    assert.equal(forceCalls, 1, 'an expired session gets exactly one forced recovery for this collector operation');
    assert.equal(collections, 2);
    assert.equal(publications, 1, 'only the collection after authenticated reload is published');
    assert.equal(h.vendors.get('id:111').anuncios[0].id, 'MLB1000000001');
    assert.equal(h.saved().counters.ads, 1);

    let repeatedCollections = 0, repeatedForces = 0;
    const blocked = harness(avantFlowPages(), async () => {
        repeatedCollections += 1;
        return { authRequired: true, reason: 'avant_login_required', anuncios: [] };
    });
    blocked.runner.browser.ensureAvantSession = async ({ force }) => {
        if (force) repeatedForces += 1;
        return { authenticated: true, attempted: force };
    };
    await blocked.runner.start(); await blocked.runner.task;
    assert.equal(blocked.saved().status, 'waiting_login');
    assert.equal(repeatedForces, 1, 'persistent login cannot generate another authentication submission');
    assert.equal(repeatedCollections, 2);
    assert.equal(blocked.saved().checkpoint.page.index, 0);
    assert.equal(blocked.vendors.size, 0);

    let initialCollectionLogin = 0, extraForces = 0, collectedAfterLogin = 0;
    const alreadyAttempted = harness(avantFlowPages(), async () => {
        collectedAfterLogin += 1;
        return { authRequired: true, reason: 'avant_login_required', anuncios: [] };
    });
    alreadyAttempted.runner.browser.ensureAvantSession = async ({ force }) => {
        if (force) extraForces += 1;
        const attempted = alreadyAttempted.runner.checkpoint.progress.phase === 'collecting';
        if (attempted) initialCollectionLogin += 1;
        return { authenticated: true, attempted };
    };
    await alreadyAttempted.runner.start(); await alreadyAttempted.runner.task;
    assert.equal(alreadyAttempted.saved().status, 'waiting_login');
    assert.equal(initialCollectionLogin, 1);
    assert.equal(extraForces, 0, 'a preflight that already submitted login cannot submit it a second time');
    assert.equal(collectedAfterLogin, 1);
}

async function automaticAvantFailuresPreserveProgress() {
    for (const reason of ['timeout', 'email_missing']) {
        const h = harness(avantFlowPages());
        const previous = h.saved();
        const category = { key: 'a', nome: 'A', url: `${base}/a` };
        previous.status = 'paused';
        previous.counters = { ...previous.counters, ads: 48, sellers: 1, pages: 1 };
        previous.checkpoint = { categories: [category], categoryIndex: 0, discoveryInitialized: true,
            currentCategory: category, seenSellerKeys: ['saved-seller'], seenSeedIds: ['saved-seed'],
            page: { url: `${base}/a`, index: 0, anuncios: [{ id: 'seed-a', url: `${base}/product-a` }] },
            progress: { phase: 'paused', warning: 'Existing collection warning', detail: 'Paused' } };
        h.restoreCheckpoint(previous);
        let calls = 0;
        h.runner.browser.ensureAvantSession = async () => {
            calls += 1;
            return { authenticated: false, attempted: reason === 'timeout', reason };
        };
        await h.runner.resume('run-1'); await h.runner.task;
        const result = h.saved();
        assert.equal(result.status, 'waiting_login');
        assert.equal(calls, 1, 'failed login or absent email is never retried as a transient page error');
        assert.equal(result.counters.ads, 48);
        assert.equal(result.counters.sellers, 1);
        assert.equal(result.counters.pages, 1);
        assert.equal(result.checkpoint.page.index, 0);
        assert.deepEqual(result.checkpoint.seenSellerKeys, ['saved-seller']);
        assert.deepEqual(result.checkpoint.seenSeedIds, ['saved-seed']);
        assert.equal(result.checkpoint.progress.warning, 'Existing collection warning');
        assert.match(result.message, /Avant Pro/);
        assert(!JSON.stringify(h.events).includes(reason), 'technical failure detail is not exposed as an authentication credential or raw error');
    }
}

async function mlChallengesNeverTriggerAvantLogin() {
    for (const page of [
        { authRequired: true, readyState: 'complete' },
        { authRequired: true, avantAuthRequired: true, readyState: 'complete' }
    ]) {
        const h = harness({ [`${base}/`]: page });
        let calls = 0;
        h.runner.browser.ensureAvantSession = async () => {
            calls += 1;
            throw new Error('Avant authentication must not handle an ML challenge');
        };
        await h.runner.start(); await h.runner.task;
        assert.equal(h.saved().status, 'waiting_login');
        assert.equal(calls, 0);
        assert.equal(h.saved().counters.ads, 0);
    }
}

async function automaticAvantAbortAndOwnership() {
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const h = harness(avantFlowPages());
    let calls = 0;
    h.runner.browser.ensureAvantSession = async () => {
        calls += 1; entered();
        return new Promise(() => {});
    };
    await h.runner.start(); await started;
    await h.runner.stop('paused'); await h.runner.task;
    assert.equal(h.saved().status, 'paused');
    assert.equal(calls, 1);
    assert.equal(h.saved().counters.ads, 0);
    assert.equal(h.stopped(), 1, 'cancellation stops the login browser through the coordinator');

    for (const status of [403, 404]) {
        const denied = harness(avantFlowPages());
        let deniedCalls = 0;
        denied.runner.browser.ensureAvantSession = async () => {
            if (denied.runner.browser.getURL() !== `${base}/anuncios/111`) return { authenticated: true, attempted: false };
            deniedCalls += 1;
            const error = new Error('Job unavailable'); error.status = status; throw error;
        };
        await denied.runner.start(); await denied.runner.task;
        assert.equal(denied.saved().status, status === 403 ? 'waiting_login' : 'failed');
        assert.equal(deniedCalls, 1, 'ownership rejection is never retried as an Avant login');
        assert.equal(denied.vendors.size, 0);
        assert.equal(denied.saved().checkpoint.page.index, 0, 'an unavailable owned job cannot advance discovery as a failed advertisement');
    }
}

async function automaticAvantLoginForSellerNames() {
    for (const modalVisible of [false, true]) {
        let authenticated = false, calls = 0;
        const profile = `${base}/perfil/111`;
        const h = harness({ [profile]: () => authenticated
            ? { url: profile, ...seller('111'), vendedor: 'Confirmed Store' }
            : modalVisible ? { url: profile, avantAuthRequired: true, readyState: 'complete' }
            : { url: profile, ...seller('111'), vendedor: '', allAdsUrl: profile } });
        const execute = h.runner.browser.executeJavaScript;
        h.runner.scripts.snapshotScript = () => 'snapshot';
        h.runner.browser.executeJavaScript = async code => code === 'snapshot'
            ? { url: profile, ...seller('111'), anuncios: [{ seller_id: '111', seller_confirmed: true, vendedor: 'Confirmed Store',
                seller_name_kind: 'store_brand', seller_name_source: 'avant' }] }
            : execute(code);
        h.runner.browser.ensureAvantSession = async ({ force }) => {
            calls += 1;
            assert.equal(force, modalVisible);
            authenticated = true;
            return { authenticated: true, attempted: true };
        };
        const signal = new AbortController().signal;
        const update = await h.runner.readSellerName({ id: '111', perfilUrl: profile, seller_key: 'id:111' }, signal);
        assert.equal(update.nome, 'Confirmed Store');
        assert.equal(update.seller_key, 'id:111');
        assert.equal(calls, 1);
    }

    const profile = `${base}/perfil/111`;
    const fromML = harness({ [profile]: { ...seller('111'), vendedor: 'ML Store' } });
    let checks = 0;
    fromML.runner.browser.ensureAvantSession = async () => {
        checks += 1;
        return { authenticated: false, attempted: false, reason: 'unknown' };
    };
    const update = await fromML.runner.readSellerName({ id: '111', perfilUrl: profile, seller_key: 'id:111' }, new AbortController().signal);
    assert.equal(update.nome, 'ML Store', 'a seller name confirmed directly by ML is usable without Avant');
    assert.equal(checks, 0);

    const fallback = harness({ [profile]: { ...seller('111'), vendedor: '', allAdsUrl: profile } });
    fallback.runner.scripts.snapshotScript = () => 'snapshot';
    let fallbackChecks = 0;
    fallback.runner.browser.ensureAvantSession = async () => {
        fallbackChecks += 1;
        return { authenticated: false, attempted: false, reason: 'unknown' };
    };
    await assert.rejects(fallback.runner.readSellerName({ id: '111', perfilUrl: profile, seller_key: 'id:111' }, new AbortController().signal),
        error => error.waitingLogin === true);
    assert.equal(fallbackChecks, 1, 'Avant fallback cannot consume data with unknown authentication');
}

function salesListing(id, metrics = {}) {
    return { id, url: `https://produto.mercadolivre.com.br/MLB-${id.replace(/^MLB/, '')}-produto`,
        seller_id: '111', seller_perfil_url: `${base}/perfil/111`, seller_confirmed: true,
        catalogo: false, vendas: null, media_mensal: null, rankable: false,
        status: 'sem_dados_avant', vendasFonte: 'avantpro_dom_estruturado',
        media_mensal_fonte: 'avantpro_dom_estruturado', ...metrics };
}

function panelListing(id, metrics) {
    return salesListing(id, { avant_metrics_version: 3, avant_detail_observed: true,
        data_criacao: '01/02/2025', dataCriacaoFonte: 'avantpro_dom_estruturado', media_mensal_rotulo: 'vendas mensais', ...metrics });
}

function withDetailCollector(h, detail) {
    const shared = require('../static/pesquisa-mercado/shared-collector');
    h.runner.collector = { ...h.runner.collector, collectDetail: detail,
        isComplete: shared.isComplete, finalizeListings: shared.finalizeListings };
}

async function automaticMissingDetailsRetryUntilComplete() {
    const ids = ['MLB1000000201', 'MLB1000000202', 'MLB1000000203'];
    const listing = [salesListing(ids[0], { vendas: 0, media_mensal: 0, rankable: true }),
        salesListing(ids[1]), salesListing(ids[2])];
    const delays = [], calls = [], attempts = new Map();
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listing), incomplete: true,
        reason: 'avant_data_incomplete' }), { detailRetryDelaysMs: undefined,
        wait: async milliseconds => { if (milliseconds >= 5000) delays.push(milliseconds); } });
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id, attempt = (attempts.get(id) || 0) + 1;
        calls.push(id); attempts.set(id, attempt);
        await options.browser.navigate(options.url);
        if (id === ids[0]) return { reason: 'complete', avantDataLoaded: true,
            anuncios: [panelListing(id, { vendas: 0, media_mensal: 0, rankable: true })] };
        const available = attempt >= (id === ids[1] ? 2 : 3);
        return { anuncios: available ? [panelListing(id, { vendas: 100, media_mensal: 10, rankable: true })] : [] };
    });
    await h.runner.start(); await h.runner.task;
    assert.deepEqual(calls, [ids[0], ids[1], ids[2], ids[1], ids[2], ids[2]],
        'the first round opens the zero-sales card; only unresolved panels are retried');
    assert.deepEqual(delays, [5000, 15000], 'production retry intervals increase between the three collection rounds');
    assert.equal(h.saved().status, 'completed', 'new research resolves transient missing data without a manual resume');
    const ads = h.vendors.get('id:111').anuncios;
    assert.equal(ads.length, listing.length, 'automatic retries preserve every discovered advertisement');
    assert(ads.every(item => item.rankable));
    assert.equal(ads.find(item => item.id === ids[0]).media_vendas_mensal, 0);
    assert.equal(h.runner.browser.getURL(), `${base}/anuncios/111`, 'seller navigation is restored after the retry rounds');
}

async function automaticMissingDetailsKeepEvidenceAndStopAtLimit() {
    const zeroId = 'MLB1000000211', unavailableId = 'MLB1000000212';
    const listing = [salesListing(zeroId), salesListing(unavailableId, { vendas: 50, titulo: 'Saved card', preco: 12 })];
    const calls = [], delays = [], attempts = new Map();
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listing), incomplete: true,
        reason: 'avant_data_incomplete' }), { detailRetryDelaysMs: undefined,
        wait: async milliseconds => { if (milliseconds >= 5000) delays.push(milliseconds); } });
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id, attempt = (attempts.get(id) || 0) + 1;
        calls.push(id); attempts.set(id, attempt);
        await options.browser.navigate(options.url);
        if (id === unavailableId) return { anuncios: [] };
        return { anuncios: [panelListing(id, attempt === 1 ? { vendas: 0 }
            : { vendas: 0, media_mensal: 0, rankable: true })] };
    });
    await h.runner.start(); await h.runner.task;
    assert.deepEqual(calls, [zeroId, unavailableId, zeroId, unavailableId, unavailableId],
        'permanently unavailable data receives three bounded consultations while completed details leave the queue');
    assert.deepEqual(delays, [5000, 15000]);
    assert.equal(h.saved().status, 'completed_partial', 'missing external data ends with a recoverable partial result');
    const ads = h.vendors.get('id:111').anuncios, zero = ads.find(item => item.id === zeroId);
    assert.equal(zero.vendas, 0, 'the second individual observation confirms zero sales');
    assert.equal(zero.media_vendas_mensal, 0);
    assert.equal(zero.rankable, true, 'a full individual panel can confirm a zero-sales advertisement');
    const unavailable = ads.find(item => item.id === unavailableId);
    assert.equal(unavailable.vendas, null, 'empty panels cannot validate sales from a card');
    assert.equal(unavailable.titulo, 'Saved card');
    assert.equal(unavailable.preco, 12);
    assert.equal(unavailable.rankable, false);
}

async function automaticMissingDetailsPauseDuringBackoff() {
    const ids = ['MLB1000000221', 'MLB1000000222'];
    let entered, release, firstPageCalls = 0, blocked = false;
    const waiting = new Promise(resolve => { entered = resolve; });
    const calls = [], delays = [];
    const h = harness(avantFlowPages(), async () => {
        firstPageCalls += 1;
        return { anuncios: ids.map(id => salesListing(id)), incomplete: true, reason: 'avant_data_incomplete' };
    }, { detailRetryDelaysMs: undefined, wait: async milliseconds => {
        if (milliseconds < 5000) return;
        delays.push(milliseconds);
        if (!blocked) { blocked = true; entered(); await new Promise(resolve => { release = resolve; }); }
    } });
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id;
        calls.push(id);
        await options.browser.navigate(options.url);
        return { anuncios: id === ids[0] || calls.filter(value => value === id).length > 1
            ? [panelListing(id, { vendas: 10, media_mensal: 2, rankable: true })] : [] };
    });
    await h.runner.start(); await waiting;
    await h.runner.stop('paused'); await h.runner.task;
    const saved = h.saved();
    assert.equal(saved.status, 'paused', 'pause interrupts a pending retry interval immediately');
    assert.equal(saved.checkpoint.sellerCollection.retryDelayMs, 5000, 'interrupted backoff remains pending in the saved collection');
    assert.equal(h.vendors.size, 0);
    release();
    await h.runner.resume('run-1'); await h.runner.task;
    assert.deepEqual(calls, [ids[0], ids[1], ids[1]], 'resume retries only the unresolved advertisement');
    assert.deepEqual(delays, [5000, 5000], 'resume observes the interrupted interval before another consultation');
    assert.equal(firstPageCalls, 1, 'backoff recovery reuses the saved first-page evidence');
    assert.equal(h.saved().status, 'completed');
}

async function automaticMissingDetailsPauseDuringLaterRound() {
    const ids = ['MLB1000000231', 'MLB1000000232'];
    let entered, firstPageCalls = 0;
    const waiting = new Promise(resolve => { entered = resolve; });
    const calls = [], delays = [], attempts = new Map();
    const h = harness(avantFlowPages(), async () => {
        firstPageCalls += 1;
        return { anuncios: ids.map(id => salesListing(id)), incomplete: true, reason: 'avant_data_incomplete' };
    }, { detailRetryDelaysMs: undefined,
        wait: async milliseconds => { if (milliseconds >= 5000) delays.push(milliseconds); } });
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id, attempt = (attempts.get(id) || 0) + 1;
        calls.push(id); attempts.set(id, attempt);
        await options.browser.navigate(options.url);
        if (id === ids[1] && attempt === 2) { entered(); await waitForDetailAbort(options.signal); }
        return { anuncios: attempt > 1 ? [panelListing(id, { vendas: 10, media_mensal: 2, rankable: true })] : [] };
    });
    await h.runner.start(); await waiting;
    await h.runner.stop('paused'); await h.runner.task;
    const collection = h.saved().checkpoint.sellerCollection;
    assert.equal(collection.detailRound, 1, 'pause preserves the second automatic round');
    assert.equal(collection.index, 1, 'cursor remains on the interrupted detail rather than restarting its round');
    assert.equal(collection.result.anuncios[0].rankable, true, 'already resolved retry evidence persists before the pause');
    await h.runner.resume('run-1'); await h.runner.task;
    assert.deepEqual(calls, [ids[0], ids[1], ids[0], ids[1], ids[1]],
        'resume continues the interrupted detail without repeating failed or completed earlier consultations');
    assert.deepEqual(delays, [5000], 'resuming an active detail does not start a later retry round');
    assert.equal(firstPageCalls, 1);
    assert.equal(h.saved().status, 'completed');
}

async function automaticMissingDetailsLoginPreservesRetryRound() {
    const id = 'MLB1000000241';
    let attempts = 0, blocked = true;
    const delays = [];
    const h = harness(avantFlowPages(), async () => ({ anuncios: [salesListing(id, { vendas: 10 })],
        incomplete: true, reason: 'avant_data_incomplete' }), { detailRetryDelaysMs: undefined,
        wait: async milliseconds => { if (milliseconds >= 5000) delays.push(milliseconds); } });
    withDetailCollector(h, async options => {
        attempts += 1;
        await options.browser.navigate(options.url);
        if (attempts === 1) return { anuncios: [] };
        if (blocked) return { authRequired: true, reason: 'avant_login_required', anuncios: [] };
        return { anuncios: [panelListing(id, { vendas: 10, media_mensal: 2, rankable: true })] };
    });
    await h.runner.start(); await h.runner.task;
    const saved = h.saved();
    assert.equal(saved.status, 'waiting_login', 'an authentication challenge requires the user instead of automatic repeated visits');
    assert.equal(attempts, 2, 'login is not retried as missing metrics');
    assert.equal(saved.checkpoint.sellerCollection.detailRound, 1);
    assert.equal(saved.checkpoint.sellerCollection.index, 0, 'login keeps the current advertisement pending');
    assert.equal(saved.checkpoint.sellerCollection.result.anuncios[0].vendas, null);
    blocked = false;
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [5000], 'authentication recovery continues the same round without consuming another retry interval');
    assert.equal(h.saved().status, 'completed');
}

async function completeSalesAndMonthlyDetails() {
    const listing = [
        salesListing('MLB1000000001', { vendas: 100 }),
        salesListing('MLB1000000002', { media_mensal: 7, status: 'sem_quantidade_avant' }),
        salesListing('MLB1000000003', { vendas: 0, media_mensal: 0, rankable: true }),
        salesListing('MLB1000000004', { catalogo: true, vendas: 4, media_mensal: 2, status: 'catalogo_sem_evidencia_vendedor' }),
        salesListing('MLB1000000005', { vendas: 8 }),
        salesListing('MLB1000000006', { vendas: 9 }),
        salesListing('MLB1000000007', { vendas: 999, seller_confirmed: false, avant_seller_id: '222', status: 'vendedor_nao_confirmado' }),
        salesListing('MLB1000000008', { vendas: 888, catalogo: true, avant_seller_id: '111', vendas_rotulo: 'vendas do produto', status: 'catalogo_sem_evidencia_vendedor' })
    ];
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listing), incomplete: true, reason: 'avant_data_incomplete' }));
    const calls = [];
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id;
        calls.push(id);
        assert.equal(options.timeoutMs, 30000);
        assert.equal(options.signal.aborted, false);
        await options.browser.navigate(options.url);
        const metric = id === 'MLB1000000001' ? { media_mensal: 10, status: 'sem_quantidade_avant' }
            : id === 'MLB1000000002' ? { vendas: 70 }
            : id === 'MLB1000000003' ? { vendas: 0, media_mensal: 0, rankable: true }
            : id === 'MLB1000000004' ? { catalogo: true, vendas: 4, media_mensal: 2, rankable: true, avant_seller_id: '111', vendas_rotulo: 'vendas do vendedor neste anuncio' }
            : id === 'MLB1000000005' ? { vendas: 8, media_mensal: 2, rankable: true, seller_id: '222', seller_perfil_url: `${base}/perfil/111` }
            : id === 'MLB1000000007' || id === 'MLB1000000008' ? { media_mensal: 6, status: 'sem_quantidade_avant', avant_seller_id: '111' }
            : { vendas: 9, media_mensal: 3, rankable: true };
        return { anuncios: [panelListing(id === 'MLB1000000006' ? 'MLB9999999999' : id, metric)] };
    });
    await h.runner.start(); await h.runner.task;
    assert.deepEqual(calls, listing.map(item => item.id), 'every mapped offer including complete zero-sales cards receives an individual visit');
    const publication = h.vendors.get('id:111');
    assert.equal(publication.anuncios.length, listing.length, 'keep all original cards');
    const byId = new Map(publication.anuncios.map(item => [item.id, item]));
    assert.equal(byId.get('MLB1000000001').vendas, null, 'a monthly-only panel cannot confirm a card total');
    assert.equal(byId.get('MLB1000000001').media_vendas_mensal, 10);
    assert.equal(byId.get('MLB1000000002').vendas, 70);
    assert.equal(byId.get('MLB1000000002').media_mensal, null, 'a sales-only panel cannot confirm the monthly number from the card');
    assert.equal(byId.get('MLB1000000003').media_vendas_mensal, 0, 'zero is a confirmed metric');
    assert.equal(byId.get('MLB1000000004').rankable, true, 'catalog metrics require seller identity');
    assert.equal(byId.get('MLB1000000005').rankable, false, 'reject metrics from another seller');
    assert.equal(byId.get('MLB1000000005').vendas, null, 'card sales cannot be attributed after a conflicting detail');
    assert.equal(byId.get('MLB1000000006').rankable, false, 'reject recommendations for another advertisement');
    assert.equal(byId.get('MLB1000000007').vendas, null, 'foreign sales do not belong to the expected seller');
    assert.equal(byId.get('MLB1000000007').rankable, false);
    assert.equal(byId.get('MLB1000000008').vendas, null, 'catalog product sales do not belong to the expected offer');
    assert.equal(byId.get('MLB1000000008').rankable, false);
    assert.equal(h.runner.browser.getURL(), `${base}/anuncios/111`, 'restore seller first page after detail collection');
    assert.equal(h.saved().status, 'completed_partial');
    assert.equal(h.saved().checkpoint.sellerCollection, undefined, 'published collection no longer needs the pending cursor');
    assert(h.events.some(event => /Consultando anuncios pendentes.*consultados: 8 de 8 nesta tentativa; validados:/.test(event.job.progress.detail)), 'detail progress includes every advertisement');
}

async function detailTimeoutPreservesPartialAndContinues() {
    const listing = [salesListing('MLB1000000001', { vendas: 100 }), salesListing('MLB1000000002', { vendas: 20 })];
    const h = harness(avantFlowPages(), async () => ({ anuncios: listing, incomplete: true, reason: 'avant_data_incomplete' }));
    h.runner.detailTimeoutMs = 8;
    const calls = [];
    let release;
    withDetailCollector(h, async options => {
        calls.push(options.expectedItem.id);
        await options.browser.navigate(options.url);
        if (options.expectedItem.id === 'MLB1000000001') return new Promise(resolve => { release = resolve; });
        return { anuncios: [panelListing('MLB1000000002', { vendas: 20, media_mensal: 5, rankable: true })] };
    });
    await h.runner.start(); await h.runner.task;
    assert.deepEqual(calls, ['MLB1000000001', 'MLB1000000002'], 'timeout must not skip remaining advertisements');
    const publication = copy(h.vendors.get('id:111'));
    assert.equal(publication.anuncios.find(item => item.id === 'MLB1000000001').vendas, null, 'a timeout cannot confirm sales displayed only on the card');
    assert.equal(publication.anuncios.find(item => item.id === 'MLB1000000002').rankable, true);
    assert.equal(h.stopped(), 1, 'stop timed out browser activity before navigating to next detail');
    release({ anuncios: [salesListing('MLB1000000001', { vendas: 999, media_mensal: 999, rankable: true })] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.vendors.get('id:111'), publication, 'late timeout response cannot change a published result');
}

const detailDelay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const waitForDetailAbort = signal => new Promise((_resolve, reject) => {
    const abort = () => { const error = new Error('interrupted detail'); error.name = 'AbortError'; reject(error); };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
});
async function beginObservedDetail(options) {
    if (options.url) {
        await options.onNavigationStart();
        await options.browser.navigate(options.url, options.signal);
    }
    await options.onNavigationComplete();
}

async function detailNavigationDoesNotConsumeCollectionBudget() {
    const h = harness(avantFlowPages(), async () => ({ anuncios: [salesListing('MLB1000000001')], incomplete: true }));
    assert.equal(h.runner.detailTimeoutMs, 30000, 'loaded Avant collection has a thirty second budget');
    assert.equal(h.runner.detailNavigationTimeoutMs, 35000, 'navigation has its own bounded budget');
    h.runner.detailTimeoutMs = 30;
    h.runner.detailNavigationTimeoutMs = 100;
    withDetailCollector(h, async options => {
        await options.onNavigationStart();
        await options.browser.navigate(options.url);
        await detailDelay(50);
        assert.equal(options.signal.aborted, false, 'navigation does not spend the loaded panel budget');
        await options.onNavigationComplete();
        await detailDelay(15);
        return { anuncios: [panelListing(options.expectedItem.id, { vendas: 100, media_mensal: 5, rankable: true })] };
    });
    await h.runner.start(); await h.runner.task;
    assert.equal(h.vendors.get('id:111').anuncios[0].vendas, 100);
    assert.equal(h.vendors.get('id:111').anuncios[0].rankable, true);
    assert.equal(h.stopped(), 0);
}

async function loadingOfferKeepsItsTabAndCursor() {
    const id = 'MLB1000000001';
    for (const outcome of ['ready', 'paused', 'cancelled', 'loader_gone', 'foreign_offer']) {
        const h = harness(avantFlowPages(), async () => ({ anuncios: [salesListing(id)], incomplete: true }));
        h.runner.detailTimeoutMs = 20;
        let observed, release;
        const firstRead = new Promise(resolve => { observed = resolve; });
        const finishReading = new Promise(resolve => { release = resolve; });
        withDetailCollector(h, async options => {
            assert.equal(options.waitForLoadingPanel, true);
            await beginObservedDetail(options);
            const shown = outcome === 'foreign_offer' ? 'MLB9999999999' : id;
            await options.onPartial({ reason: 'partial', avantPanelLoading: true, avantLoadingOffer: { id: shown, url: options.url },
                anuncios: outcome === 'ready' || outcome === 'foreign_offer' ? [] : [panelListing(shown)] });
            observed();
            await finishReading;
            if (outcome === 'loader_gone') {
                await options.onPartial({ reason: 'partial', anuncios: [panelListing(id)] });
                await detailDelay(55);
            }
            return { reason: 'complete', anuncios: [panelListing(id, { vendas: 188, media_mensal: 5, rankable: true })] };
        });
        await h.runner.start();
        await firstRead;
        await detailDelay(55);
        if (outcome !== 'foreign_offer') {
            assert.equal(h.stopped(), 0, 'a loading panel from the current offer keeps the tab open');
            assert.equal(h.vendors.size, 0);
            assert.equal(h.saved().checkpoint.sellerCollection.index, 0);
            assert.match(h.runner.snapshot().job.progress.detail, /Aguardando o Avant Pro carregar dados/);
        }
        if (outcome === 'paused' || outcome === 'cancelled') await h.runner.stop(outcome);
        release();
        await h.runner.task;
        if (outcome === 'paused' || outcome === 'cancelled') {
            assert.equal(h.saved().status, outcome);
            assert.equal(h.saved().checkpoint.sellerCollection.index, 0);
            assert.equal(h.vendors.size, 0, 'a late result cannot publish an explicitly interrupted offer');
        } else if (outcome === 'ready') {
            assert.equal(h.stopped(), 0);
            assert.equal(h.vendors.get('id:111').anuncios[0].rankable, true);
        } else {
            assert.equal(h.stopped(), 1, 'an absent or unrelated loader cannot disable the ordinary deadline');
            assert.equal(h.vendors.get('id:111').anuncios[0].rankable, false);
        }
    }
}

async function detailOwnTimeoutKeepsObservedMetricsWithoutCatalogRank() {
    const ids = ['MLB1000000001', 'MLB1000000002'];
    const h = harness(avantFlowPages(), async () => ({ anuncios: ids.map(id => salesListing(id)), incomplete: true }));
    h.runner.detailTimeoutMs = 15;
    let latePartial, release;
    withDetailCollector(h, async options => {
        await beginObservedDetail(options);
        const found = panelListing(options.expectedItem.id, { vendas: 100, media_mensal: 5, rankable: options.expectedItem.id === ids[1],
            catalogo: options.expectedItem.id === ids[0], status: options.expectedItem.id === ids[0] ? 'catalogo_sem_evidencia_vendedor' : 'analisado' });
        if (options.expectedItem.id === ids[1]) return { anuncios: [found] };
        await options.onPartial({ anuncios: [found], reason: 'partial', incomplete: true });
        latePartial = options.onPartial;
        return new Promise(resolve => { release = resolve; });
    });
    await h.runner.start(); await h.runner.task;
    const published = copy(h.vendors.get('id:111'));
    const byId = new Map(published.anuncios.map(item => [item.id, item]));
    assert.equal(byId.get(ids[0]).vendas, null, 'a partial catalog panel supplies no seller-specific sales');
    assert.equal(byId.get(ids[0]).media_mensal, null);
    assert.equal(byId.get(ids[0]).rankable, false, 'catalog metrics still require specific seller proof');
    assert.equal(byId.get(ids[1]).rankable, true, 'bounded timeout does not skip the next advertisement');
    assert.equal(h.stopped(), 1);
    await latePartial({ anuncios: [salesListing(ids[0], { vendas: 999, media_mensal: 999, rankable: true })] });
    release({ anuncios: [salesListing(ids[0], { vendas: 999, media_mensal: 999, rankable: true })] });
    await detailDelay(1);
    assert.deepEqual(h.vendors.get('id:111'), published, 'late callback and return cannot mutate a finished detail');
}

function trackRecommendationMedia(runner) {
    const active = new Set(), attempts = [];
    runner.browser.deferRecommendationMedia = (url, id) => {
        assert.equal(url, salesListing(id).url);
        assert(!active.has(id), 'a new visit must release the previous media');
        attempts.push(id);
        active.add(id);
        return () => { assert(active.delete(id), 'each deferral is released exactly once'); };
    };
    return { active, attempts };
}

async function timedOutLatestPartialRespectsIdentityAndTerminalVetoes() {
    const invalidResults = [
        id => ({ anuncios: [salesListing('MLB9999999999', { vendas: 999, media_mensal: 999, rankable: true })] }),
        id => ({ anuncios: [salesListing(id, { seller_id: '222', seller_perfil_url: `${base}/perfil/222`, vendas: 999, media_mensal: 999, rankable: true })] }),
        id => ({ anuncios: [salesListing(id, { seller_confirmed: false, status: 'vendedor_nao_confirmado', vendas: 999, media_mensal: 999, rankable: false })] }),
        id => ({ anuncios: [], authRequired: true, reason: 'avant_login_required' }),
        id => ({ anuncios: [], reason: 'page_changed' }),
        id => ({ anuncios: [], reason: 'invalid_page_result' })
    ];
    const ids = invalidResults.map((_value, index) => 'MLB' + (1000000001 + index));
    const h = harness(avantFlowPages(), async () => ({ anuncios: ids.map(id => salesListing(id)), incomplete: true }));
    const media = trackRecommendationMedia(h.runner);
    h.runner.detailTimeoutMs = 12;
    withDetailCollector(h, async options => {
        await beginObservedDetail(options);
        const id = options.expectedItem.id;
        await options.onPartial({ anuncios: [panelListing(id, { vendas: 100, media_mensal: 5, rankable: true })] });
        await options.onPartial(invalidResults[ids.indexOf(id)](id));
        return waitForDetailAbort(options.signal);
    });
    await h.runner.start(); await h.runner.task;
    const ads = h.vendors.get('id:111').anuncios;
    assert(ads.every(item => item.vendas == null && item.media_mensal == null && item.rankable === false),
        'timeout cannot revive data before an item, seller, login or document conflict');
    assert.equal(h.stopped(), invalidResults.length);
    assert.deepEqual(media.attempts, ids);
    assert.equal(media.active.size, 0, 'timed out windows resume recommendation media');
}

async function pauseAfterPartialPreservesOriginalAndCursor() {
    const id = 'MLB1000000001';
    const h = harness(avantFlowPages(), async () => ({ anuncios: [salesListing(id)], incomplete: true }));
    const media = trackRecommendationMedia(h.runner);
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    withDetailCollector(h, async options => {
        await beginObservedDetail(options);
        await options.onPartial({ anuncios: [panelListing(id, { vendas: 100, media_mensal: 5, rankable: true })] });
        entered();
        return waitForDetailAbort(options.signal);
    });
    await h.runner.start(); await waiting;
    assert(media.active.has(id));
    await h.runner.stop('paused'); await h.runner.task;
    assert.equal(h.saved().status, 'paused');
    assert.equal(h.saved().checkpoint.sellerCollection.index, 0, 'user pause does not consume the detail cursor');
    assert.equal(h.saved().checkpoint.sellerCollection.result.anuncios[0].vendas, null, 'user pause cannot salvage callback metrics');
    assert.equal(h.vendors.size, 0);
    assert.equal(media.active.size, 0, 'pausing releases media in the retained window');
}

async function loginAfterPartialKeepsTheDetailPending() {
    const id = 'MLB1000000001';
    const h = harness(avantFlowPages(), async () => ({ anuncios: [salesListing(id)], incomplete: true }));
    const media = trackRecommendationMedia(h.runner);
    withDetailCollector(h, async options => {
        await beginObservedDetail(options);
        await options.onPartial({ anuncios: [panelListing(id, { vendas: 100, media_mensal: 5, rankable: true })] });
        return { anuncios: [], authRequired: true, reason: 'avant_login_required' };
    });
    await h.runner.start(); await h.runner.task;
    assert(media.attempts.includes(id));
    assert.equal(media.active.size, 0, 'the retained login window has no active deferral');
    assert.equal(h.saved().status, 'waiting_login');
    assert.equal(h.saved().checkpoint.sellerCollection.index, 0);
    assert.equal(h.saved().checkpoint.sellerCollection.result.anuncios[0].vendas, null);
    assert.equal(h.vendors.size, 0);
}

async function terminalInvalidResultCannotMergeEarlierAnnouncements() {
    for (const reason of ['page_changed', 'invalid_page_result', 'avant_login_required']) {
        const id = 'MLB1000000001';
        const h = harness(avantFlowPages(), async () => ({ anuncios: [salesListing(id)], incomplete: true }));
        withDetailCollector(h, async options => {
            await beginObservedDetail(options);
            const anuncios = [panelListing(id, { vendas: 100, media_mensal: 5, rankable: true })];
            await options.onPartial({ anuncios, reason: 'partial' });
            return { anuncios, reason, authRequired: reason === 'avant_login_required' };
        });
        await h.runner.start(); await h.runner.task;
        if (reason === 'avant_login_required') {
            assert.equal(h.saved().status, 'waiting_login');
            assert.equal(h.saved().checkpoint.sellerCollection.index, 0);
            assert.equal(h.vendors.size, 0);
        } else {
            const published = h.vendors.get('id:111').anuncios[0];
            assert.equal(published.vendas, null, 'terminal ' + reason + ' vetoes old announcements in its result');
            assert.equal(published.rankable, false);
        }
    }
}

async function navigationTimeoutIsBoundedAndClearsOldPartial() {
    const ids = ['MLB1000000001', 'MLB1000000002'];
    const h = harness(avantFlowPages(), async () => ({ anuncios: ids.map(id => salesListing(id)), incomplete: true }));
    h.runner.detailNavigationTimeoutMs = 12;
    withDetailCollector(h, async options => {
        if (options.expectedItem.id === ids[1]) {
            await beginObservedDetail(options);
            return { anuncios: [panelListing(ids[1], { vendas: 100, media_mensal: 5, rankable: true })] };
        }
        await options.onPartial({ anuncios: [panelListing(ids[0], { vendas: 999, media_mensal: 999, rankable: true })] });
        await options.onNavigationStart();
        return waitForDetailAbort(options.signal);
    });
    await h.runner.start(); await h.runner.task;
    const byId = new Map(h.vendors.get('id:111').anuncios.map(item => [item.id, item]));
    assert.equal(byId.get(ids[0]).vendas, null, 'navigation timeout cannot consume an observation from the previous document');
    assert.equal(byId.get(ids[1]).rankable, true);
    assert.equal(h.stopped(), 1);
}

async function pauseAndResumeSalesDetails() {
    let firstPageCalls = 0, entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const listing = [salesListing('MLB1000000001', { vendas: 10 }), salesListing('MLB1000000002', { vendas: 20 })];
    const h = harness(avantFlowPages(), async () => { firstPageCalls += 1; return { anuncios: listing, incomplete: true, reason: 'avant_data_incomplete' }; });
    const calls = [];
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id;
        calls.push(id);
        await options.browser.navigate(options.url);
        if (id === 'MLB1000000002' && calls.length === 2) {
            entered();
            await new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => {
                const error = new Error('interrupted detail'); error.name = 'AbortError'; reject(error);
            }, { once: true }));
        }
        return { anuncios: [panelListing(id, { vendas: id === 'MLB1000000001' ? 10 : 20, media_mensal: 5, rankable: true })] };
    });
    await h.runner.start(); await waiting;
    await h.runner.stop('paused'); await h.runner.task;
    const saved = h.saved();
    assert.equal(saved.status, 'paused');
    assert.equal(saved.checkpoint.page.index, 0, 'seller seed stays pending until complete publication');
    assert.equal(saved.checkpoint.sellerCollection.index, 1, 'resume cursor points at interrupted detail');
    assert.equal(saved.checkpoint.sellerCollection.result.anuncios[0].media_mensal, 5, 'confirmed first detail persists before pause');
    assert.equal(h.individualAds.get('id:111').get('MLB1000000001').media_vendas_mensal, 5);
    assert.equal(saved.counters.ads, 1, 'the ranking includes the first detail during the seller pause');
    assert.equal(h.vendors.size, 0, 'interrupted seller is not marked as published');
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(firstPageCalls, 1, 'resume reuses the saved seller card collection');
    assert.deepEqual(calls, ['MLB1000000001', 'MLB1000000002', 'MLB1000000002'], 'resume consults only the interrupted detail');
    assert.equal(h.saved().status, 'completed');
    assert.equal(h.vendors.get('id:111').anuncios.length, 2);
    assert(h.events.every(event => !JSON.stringify(event).includes('sellerCollection')), 'private detail checkpoint stays outside progress events');
}

async function salesDetailLoginKeepsCursor() {
    let blocked = true, firstPageCalls = 0;
    const h = harness(avantFlowPages(), async () => { firstPageCalls += 1; return {
        anuncios: [salesListing('MLB1000000001', { vendas: 10 })], incomplete: true, reason: 'avant_data_incomplete'
    }; });
    withDetailCollector(h, async options => {
        await options.browser.navigate(options.url);
        return blocked ? { authRequired: true, reason: 'avant_login_required', anuncios: [] }
            : { anuncios: [panelListing('MLB1000000001', { vendas: 10, media_mensal: 2, rankable: true })] };
    });
    await h.runner.start(); await h.runner.task;
    assert.equal(h.saved().status, 'waiting_login');
    assert.equal(h.saved().checkpoint.sellerCollection.index, 0, 'login never advances the pending detail');
    assert.equal(h.saved().checkpoint.sellerCollection.result.anuncios[0].vendas, null);
    blocked = false;
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(firstPageCalls, 1);
    assert.equal(h.saved().status, 'completed');
}

function historicResearch(h, sellers, listings) {
    for (const seller of sellers) h.vendors.set(seller.seller_key, { seller, anuncios: copy(listings.get(seller.seller_key)) });
    const api = h.runner.api, reads = [];
    h.runner.api = async (method, path, body) => {
        if (method === 'GET' && path.endsWith('/vendedores')) return { items: copy(sellers) };
        if (method === 'GET' && path.includes('/ranking?')) {
            const params = new URL(path, base).searchParams, key = params.get('seller_key');
            const offset = Number(params.get('offset'));
            reads.push([key, offset]);
            const items = listings.get(key) || [];
            return { items: copy(items.slice(offset, offset + 100)), total: items.length, revision: 1 };
        }
        if (method === 'PUT' && !body.individual && path.includes('/vendedores/')) {
            listings.set(body.seller.key, copy(body.anuncios));
            const seller = sellers.find(item => item.seller_key === body.seller.key);
            if (seller) seller.pending = body.anuncios.filter(item => item.rankable !== true).length;
        }
        return api(method, path, body);
    };
    const saved = h.saved();
    const category = { key: 'a', nome: 'A', url: `${base}/a` };
    h.restoreCheckpoint({ ...saved, status: 'paused', checkpoint: { categories: [category], categoryIndex: 1,
        currentCategory: category, discoveryInitialized: true, seenSellerKeys: sellers.map(seller => seller.seller_key),
        seenSeedIds: ['seed-a'] }, counters: { ...saved.counters, sellers: sellers.length,
        ads: [...listings.values()].reduce((total, value) => total + value.length, 0) } });
    return reads;
}

async function legacySalesRecoveryKeepsAllSavedPages() {
    let firstPageCalls = 0;
    const h = harness(avantFlowPages(), async () => { firstPageCalls += 1; throw new Error('Must preserve saved research cards'); });
    const previous = { ...seller('111'), id: '111', nome: 'Seller 111', seller_key: 'id:111', categoria: 'Historic Category', pending: 0 };
    const listing = Array.from({ length: 105 }, (_value, index) => ({
        ...panelListing('MLB' + (1000000001 + index), { vendas: index === 102 ? null : 10,
            media_mensal: undefined, media_vendas_mensal: 2, rankable: true }),
        categoria: 'Historic Category', status: 'ranked'
    }));
    const reads = historicResearch(h, [previous], new Map([['id:111', listing]]));
    const details = [];
    withDetailCollector(h, async options => {
        details.push(options.expectedItem.id);
        await options.browser.navigate(options.url);
        return { avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, { vendas: 44, media_mensal: 4, rankable: true })] };
    });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.deepEqual(reads, [['id:111', 0], ['id:111', 100]], 'read every saved seller page even when old pending counter was zero');
    assert.deepEqual(details, ['MLB1000000103'], 'old monthly-only rank must fetch the missing total');
    assert.equal(firstPageCalls, 0, 'historical recovery must not replace its saved list with a new first page');
    const ads = h.vendors.get('id:111').anuncios;
    assert.equal(ads.length, 105, 'historical recovery preserves cardinality greater than the API page limit');
    assert.deepEqual(new Set(ads.map(item => item.id)), new Set(listing.map(item => item.id)));
    assert(ads.every(item => item.categoria === 'Historic Category'), 'historical category remains attached to every original advertisement');
    assert.equal(ads.find(item => item.id === 'MLB1000000103').vendas, 44);
    assert.equal(h.saved().checkpoint.salesCollectionVersion, 2);
    assert.deepEqual(h.saved().checkpoint.seenSeedIds, ['seed-a'], 'recovery does not reset discovery progress');
    assert.deepEqual(h.saved().checkpoint.seenSellerKeys, ['id:111']);
    assert.equal(h.saved().status, 'completed');
}

async function reprocessPublishedAvantMetrics() {
    const h = harness(avantFlowPages());
    const previous = { ...seller('111'), id: '111', nome: 'Seller 111', seller_key: 'id:111' };
    const oldMetrics = { vendas: 100, data_criacao: '24/11/2026', media_vendas_mensal: 3043.75,
        media_mensal_fonte: 'calculado_vendas_dias_avantpro', rankable: true };
    const freshMetrics = { avant_metrics_version: 3, vendas: 188, vendas_exibicao: '188', vendas_rotulo: 'vendas estimadas',
        data_criacao: 'mar/2024 (aprox.)', dataCriacaoFonte: 'avantpro_dom_estruturado', media_vendas_mensal_exibicao: '5/Mês', media_mensal: 5,
        media_mensal_rotulo: 'vendas mensais', avant_detail_observed: true, rankable: true };
    const ids = ['MLB1000000661', 'MLB1000000662', 'MLB1000000663'];
    const listings = [
        salesListing(ids[0], { ...oldMetrics, categoria: 'Original' }),
        salesListing(ids[1], oldMetrics), salesListing(ids[2], freshMetrics)
    ];
    historicResearch(h, [previous], new Map([[previous.seller_key, listings]]));
    const saved = h.saved();
    h.restoreCheckpoint({ ...saved, status: 'completed', legacyAvantMetricsPending: true,
        checkpoint: { ...saved.checkpoint, incompleteCategories: [], salesCollectionVersion: 2 } });
    const consulted = [];
    withDetailCollector(h, async ({ expectedItem }) => {
        consulted.push(expectedItem.id);
        return expectedItem.id === ids[0]
            ? { reason: 'complete', avantDataLoaded: true, anuncios: [salesListing(ids[0], freshMetrics)] }
            : { reason: 'timeout', anuncios: [] };
    });
    h.runner.collector.AVANT_METRICS_VERSION = 3;
    await h.runner.recoverIncomplete('run-1', h.saved().revision);
    await h.runner.task;
    const updated = new Map(h.vendors.get(previous.seller_key).anuncios.map(item => [item.id, item]));
    assert.deepEqual(consulted.sort(), ids.slice(0, 2), 'only old classified items are re-read');
    assert.equal(updated.size, 3, 'saved research still contains every advertisement');
    assert.equal(updated.get(ids[0]).vendas, 188);
    assert.equal(updated.get(ids[0]).data_criacao, 'mar/2024 (aprox.)');
    assert.equal(updated.get(ids[0]).media_vendas_mensal, 5);
    assert.equal(updated.get(ids[0]).categoria, 'Original');
    assert.equal(updated.get(ids[1]).media_vendas_mensal, 3043.75, 'a timeout keeps the saved observation eligible for a retry');
    assert.equal(updated.get(ids[1]).avant_metrics_version, undefined);
    assert.equal(updated.get(ids[2]).avant_metrics_version, 3);
    assert.equal(h.saved().status, 'completed_partial');
}

async function legacyUnavailableSellerPreservesAdsAndContinues() {
    const pages = avantFlowPages();
    pages[`${base}/perfil/111`] = seller('333');
    pages[`${base}/perfil/222`] = seller('222');
    pages[`${base}/anuncios/222`] = {};
    const h = harness(pages);
    const sellers = ['111', '222'].map(id => ({ ...seller(id), id, nome: 'Seller ' + id, seller_key: 'id:' + id, pending: 1 }));
    const listing = new Map(sellers.map((seller, index) => [seller.seller_key, [salesListing('MLB' + (1000000001 + index), {
        seller_id: seller.id, seller_perfil_url: seller.perfilUrl, vendas: 10
    })]]));
    historicResearch(h, sellers, listing);
    const original = copy(h.vendors.get('id:111'));
    const details = [];
    withDetailCollector(h, async options => {
        details.push(options.seller.id);
        await options.browser.navigate(options.url);
        return { avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, { seller_id: '222', seller_perfil_url: sellers[1].perfilUrl,
            vendas: 10, media_mensal: 2, rankable: true })] };
    });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.deepEqual(details, ['222'], 'one unavailable saved seller must not skip the remaining sellers');
    assert.deepEqual(h.vendors.get('id:111'), original, 'unavailable profile cannot delete or mutate its saved advertisements');
    assert.equal(h.vendors.get('id:222').anuncios[0].rankable, true);
    assert.equal(h.saved().status, 'completed_partial');
    assert.equal(h.saved().checkpoint.salesRecoveryPending, true);
    assert.equal(h.saved().checkpoint.salesCollectionVersion, 2);
}

async function legacyPartialSalesRequireTheirOwnProvenance() {
    const h = harness(avantFlowPages());
    const previous = { ...seller('111'), id: '111', nome: 'Seller 111', seller_key: 'id:111', pending: 3 };
    const ads = [
        salesListing('MLB1000000001', { vendas: 100, seller_confirmed: undefined, status: 'pending', erro: 'Media mensal indisponivel.' }),
        salesListing('MLB1000000002', { vendas: 999, seller_confirmed: undefined, status: 'pending', vendasFonte: 'mercadolivre_badge' }),
        salesListing('MLB1000000003', { vendas: 888, seller_confirmed: undefined, status: 'pending', avant_seller_id: '222' })
    ];
    historicResearch(h, [previous], new Map([['id:111', ads]]));
    withDetailCollector(h, async options => {
        await options.browser.navigate(options.url);
        return { anuncios: [salesListing(options.expectedItem.id, { media_mensal: 10, status: 'sem_quantidade_avant' })] };
    });
    await h.runner.resume('run-1'); await h.runner.task;
    const byId = new Map(h.vendors.get('id:111').anuncios.map(item => [item.id, item]));
    for (const id of ['MLB1000000001', 'MLB1000000002', 'MLB1000000003']) {
        assert.equal(byId.get(id).rankable, false, 'an incomplete detail cannot combine new monthly sales with an old total');
    }
    assert.equal(h.saved().status, 'completed_partial');
}

async function freshCompleteDetailReplacesUnconfirmedOptionalMetrics() {
    const ads = [
        salesListing('MLB1000000001', { vendas: 999, media_mensal: 888, catalogo: true, seller_confirmed: false,
            avant_seller_id: '222', status: 'catalogo_sem_evidencia_vendedor', titulo: 'Original card', preco: 12 }),
        salesListing('MLB1000000002', { vendas: 999, data_criacao: '01/01/1980', dataCriacaoFonte: '', seller_confirmed: false,
            status: 'vendedor_nao_confirmado' })
    ];
    const h = harness(avantFlowPages(), async () => ({ anuncios: ads, incomplete: true, reason: 'avant_data_incomplete' }));
    withDetailCollector(h, async options => {
        await options.browser.navigate(options.url);
        if (options.expectedItem.id === 'MLB1000000001') {
            return { avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, {
                vendas: 100, media_mensal: 3, data_criacao: '01/01/2020', seller_perfil_url: '', rankable: true
            })] };
        }
        return { reason: 'avant_data_incomplete', anuncios: [panelListing(options.expectedItem.id, {
            vendas: 50, media_mensal: 5, data_criacao: '', rankable: false
        })] };
    });
    await h.runner.start(); await h.runner.task;
    const byId = new Map(h.vendors.get('id:111').anuncios.map(item => [item.id, item]));
    const derived = byId.get('MLB1000000001'), direct = byId.get('MLB1000000002');
    assert.equal(derived.rankable, true, 'new complete metrics with numeric seller ID alone can replace unconfirmed catalog data');
    assert.equal(derived.vendas, 100);
    assert.equal(derived.media_mensal, 3, 'the confirmed monthly value replaces the unconfirmed card value');
    assert.equal(derived.data_criacao, '01/01/2020');
    assert.equal(derived.titulo, 'Original card');
    assert.equal(derived.preco, 12);
    assert.equal(direct.rankable, false, 'a prior creation date cannot fill a gap in the current panel');
    assert.notEqual(direct.data_criacao, '01/01/1980');
    assert.equal(h.saved().status, 'completed_partial');
}

async function retryPublishedPendingAfterVersionTwo() {
    let available = false;
    const h = harness(avantFlowPages());
    const previous = { ...seller('111'), id: '111', nome: 'Seller 111', seller_key: 'id:111', categoria: 'Historic Category', pending: 18 };
    const listing = Array.from({ length: 48 }, (_value, index) => panelListing('MLB' + (1000000001 + index), {
        vendas: index < 30 ? 100 : null, media_mensal: index < 30 ? 10 : null,
        rankable: index < 30, categoria: 'Historic Category'
    }));
    historicResearch(h, [previous], new Map([['id:111', listing]]));
    const checkpoint = h.saved();
    h.restoreCheckpoint({ ...checkpoint, checkpoint: { ...checkpoint.checkpoint, salesCollectionVersion: 2, salesRecoveryPending: true } });
    const calls = [];
    withDetailCollector(h, async options => {
        calls.push(options.expectedItem.id);
        await options.browser.navigate(options.url);
        return available
            ? { avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, { vendas: 100, media_mensal: 10, rankable: true })] }
            : { reason: 'timeout', anuncios: [] };
    });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(calls.length, 18, 'a version two job still consults its eighteen published incomplete advertisements');
    assert.equal(h.vendors.get('id:111').anuncios.filter(item => item.rankable).length, 30);
    assert.equal(h.saved().checkpoint.salesRecoveryPending, true);
    await h.runner.recoverPublishedSales();
    assert.equal(calls.length, 18, 'one attach performs exactly one bounded round even while metrics remain unavailable');
    available = true;
    h.restoreCheckpoint({ ...h.saved(), status: 'paused' });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(calls.length, 36, 'a later resume retries only the same eighteen unresolved advertisements');
    assert.equal(new Set(calls).size, 18, 'resolved advertisements are never consulted again');
    assert.equal(h.vendors.get('id:111').anuncios.length, 48);
    assert(h.vendors.get('id:111').anuncios.every(item => item.rankable));
    assert.equal(h.saved().checkpoint.salesRecoveryPending, false, 'fresh completed metrics clear the previous pending flag');
    assert.deepEqual(h.saved().checkpoint.incompleteCategories, [], 'resolved metric warnings no longer mark a category incomplete');
    assert.equal(h.saved().checkpoint.progress.warning, '');
    assert.equal(h.saved().status, 'completed');
    assert.deepEqual(h.saved().checkpoint.seenSeedIds, ['seed-a']);
    assert.deepEqual(h.saved().checkpoint.seenSellerKeys, ['id:111']);
}

async function interruptedPublishedRoundKeepsItsDetailCursor() {
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const h = harness(avantFlowPages());
    const previous = { ...seller('111'), id: '111', nome: 'Seller 111', seller_key: 'id:111', pending: 3 };
    const listing = [salesListing('MLB1000000001'), salesListing('MLB1000000002'), salesListing('MLB1000000003')];
    historicResearch(h, [previous], new Map([['id:111', listing]]));
    const calls = [];
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id;
        calls.push(id);
        await options.browser.navigate(options.url);
        if (id === 'MLB1000000001') return { anuncios: [] };
        if (id === 'MLB1000000003' && calls.length === 3) {
            entered();
            await new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => {
                const error = new Error('interrupted detail'); error.name = 'AbortError'; reject(error);
            }, { once: true }));
        }
        return { avantDataLoaded: true, anuncios: [panelListing(id, { vendas: 100, media_mensal: 10, rankable: true })] };
    });
    await h.runner.resume('run-1'); await waiting;
    await h.runner.stop('paused'); await h.runner.task;
    assert.equal(h.saved().checkpoint.sellerCollection.index, 2);
    assert.deepEqual(h.saved().checkpoint.salesRecoverySellerKeys, [], 'an interrupted first seller retains its active round marker');
    await h.runner.resume('run-1'); await h.runner.task;
    assert.deepEqual(calls, ['MLB1000000001', 'MLB1000000002', 'MLB1000000003', 'MLB1000000003'],
        'resume keeps the interrupted round cursor and does not repeat earlier failed or resolved details');
    assert.equal(h.vendors.get('id:111').anuncios.filter(item => item.rankable).length, 2);
    assert.equal(h.saved().checkpoint.salesRecoverySellerKeys, undefined, 'finished round removes the per-round visit marker');
    h.restoreCheckpoint({ ...h.saved(), status: 'paused' });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(calls.at(-1), 'MLB1000000001', 'the next new round revisits the earlier unresolved detail');
    assert.equal(calls.length, 5);
}

async function failedSavedProfileRetriesOnNextRound() {
    let unavailable = true;
    const pages = avantFlowPages();
    pages[`${base}/perfil/111`] = () => {
        if (unavailable) throw new Error('temporarily unavailable saved profile');
        return seller('111');
    };
    pages[`${base}/perfil/222`] = seller('222');
    pages[`${base}/anuncios/222`] = {};
    const h = harness(pages);
    const sellers = ['111', '222'].map(id => ({ ...seller(id), id, nome: 'Seller ' + id, seller_key: 'id:' + id, pending: 1 }));
    const listing = new Map(sellers.map((seller, index) => [seller.seller_key, [salesListing('MLB' + (1000000001 + index), {
        seller_id: seller.id, seller_perfil_url: seller.perfilUrl
    })]]));
    historicResearch(h, sellers, listing);
    const calls = [];
    withDetailCollector(h, async options => {
        calls.push(options.seller.id);
        await options.browser.navigate(options.url);
        return { avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, { seller_id: options.seller.id,
            seller_perfil_url: options.seller.perfilUrl, vendas: 100, media_mensal: 10, rankable: true })] };
    });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.deepEqual(calls, ['222'], 'a transient profile error does not stop the rest of the round');
    assert.equal(h.vendors.get('id:111').anuncios[0].vendas, null);
    assert.equal(h.saved().checkpoint.salesRecoveryPending, true);
    unavailable = false;
    h.restoreCheckpoint({ ...h.saved(), status: 'paused' });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.deepEqual(calls, ['222', '111'], 'the failed seller is retried on the next round and the resolved seller is skipped');
    assert.equal(h.vendors.get('id:111').anuncios[0].vendas, 100);
    assert.equal(h.saved().checkpoint.salesRecoveryPending, false);
}

async function recoveryPreservesRealCategoryWarnings() {
    const h = harness(avantFlowPages());
    const previous = { ...seller('111'), id: '111', nome: 'Seller 111', seller_key: 'id:111', pending: 1 };
    historicResearch(h, [previous], new Map([['id:111', [salesListing('MLB1000000001')]]]));
    const saved = h.saved(), realWarning = 'A categoria retornou uma pagina repetida.';
    h.restoreCheckpoint({ ...saved, checkpoint: { ...saved.checkpoint, salesCollectionVersion: 2, salesRecoveryPending: true,
        incompleteCategories: [
            { key: 'a', nome: 'A', motivo: 'Alguns anuncios ficaram sem dados suficientes do Avant.' },
            { key: 'navigation', nome: 'Navigation', motivo: realWarning },
            { key: 'metrics', nome: 'Metrics', motivo: 'Alguns vendedores salvos continuam com vendas ou medias pendentes de consulta.' }
        ], progress: { warning: 'Alguns anuncios ficaram sem dados suficientes do Avant.' }
    } });
    withDetailCollector(h, async options => {
        await options.browser.navigate(options.url);
        h.runner.incomplete(realWarning);
        return { avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, { vendas: 100, media_mensal: 10, rankable: true })] };
    });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(h.saved().checkpoint.salesRecoveryPending, false);
    assert.deepEqual(h.saved().checkpoint.incompleteCategories.map(item => [item.key, item.motivo]), [['a', realWarning], ['navigation', realWarning]],
        'real category errors replace a generic metric reason and survive resolution of the metrics');
    assert.equal(h.saved().checkpoint.progress.warning, realWarning);
    assert.equal(h.saved().status, 'completed_partial', 'a real category failure still keeps the research partial');
}

async function publishedRecoveryWaitsForUnpublishedDetailCheckpoint() {
    let firstPageCalls = 0;
    const pages = avantFlowPages();
    pages[`${base}/perfil/222`] = seller('222');
    pages[`${base}/anuncios/222`] = {};
    const h = harness(pages, async () => { firstPageCalls += 1; throw new Error('Saved first page must remain in use'); });
    const published = { ...seller('222'), id: '222', nome: 'Seller 222', seller_key: 'id:222', pending: 1 };
    historicResearch(h, [published], new Map([['id:222', [salesListing('MLB1000000003', {
        seller_id: '222', seller_perfil_url: published.perfilUrl
    })]]]));
    const saved = h.saved();
    h.restoreCheckpoint({ ...saved, checkpoint: { ...saved.checkpoint, categoryIndex: 0, salesCollectionVersion: 2,
        seenSeedIds: [], page: { url: `${base}/a`, nextUrl: '', index: 0, anuncios: [{ id: 'seed-a', url: `${base}/product-a` }] },
        sellerCollection: { sellerKey: 'id:111', url: `${base}/anuncios/111`, index: 1,
            result: { anuncios: [panelListing('MLB1000000001', { vendas: 100, media_mensal: 10, rankable: true }),
                salesListing('MLB1000000002')], reason: 'avant_data_incomplete', incomplete: true }
        }
    } });
    const calls = [];
    withDetailCollector(h, async options => {
        calls.push([options.seller.id, options.expectedItem.id]);
        await options.browser.navigate(options.url);
        return { avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, { seller_id: options.seller.id, seller_perfil_url: options.seller.perfilUrl,
            vendas: 100, media_mensal: 10, rankable: true })] };
    });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(firstPageCalls, 0);
    assert.deepEqual(calls, [['111', 'MLB1000000002'], ['222', 'MLB1000000003']],
        'finish the interrupted unpublished collection before reusing its checkpoint to retry a published seller');
    assert.equal(h.vendors.get('id:111').anuncios.length, 2);
    assert(h.vendors.get('id:111').anuncios.every(item => item.rankable));
    assert.equal(h.vendors.get('id:222').anuncios[0].rankable, true);
    assert.equal(h.saved().checkpoint.sellerCollection, undefined);
    assert.equal(h.saved().status, 'completed');
}

async function interruptedUnpublishedSellerFailurePreservesItsCheckpoint() {
    let unavailable = true, firstPageCalls = 0;
    const pages = avantFlowPages();
    pages[`${base}/product-a`] = () => {
        if (unavailable) throw new Error('temporarily unavailable interrupted seller');
        return seller('111');
    };
    pages[`${base}/product-b`] = seller('222');
    pages[`${base}/perfil/222`] = seller('222');
    pages[`${base}/anuncios/222`] = {};
    const h = harness(pages, async ({ seller }) => {
        firstPageCalls += 1;
        assert.equal(seller.id, '222', 'the interrupted seller must keep its saved first page');
        return { anuncios: [salesListing('MLB1000000003', { seller_id: '222', seller_perfil_url: seller.perfilUrl,
            vendas: 100, media_mensal: 10, rankable: true })], reason: 'complete' };
    });
    const category = { key: 'a', nome: 'A', url: `${base}/a` };
    h.restoreCheckpoint({ ...h.saved(), status: 'paused', checkpoint: { categories: [category], categoryIndex: 0,
        currentCategory: category, discoveryInitialized: true, salesCollectionVersion: 2, seenSeedIds: [], seenSellerKeys: [],
        page: { url: `${base}/a`, nextUrl: '', index: 0, anuncios: [{ id: 'seed-a', url: `${base}/product-a` },
            { id: 'seed-b', url: `${base}/product-b` }] },
        sellerCollection: { sellerKey: 'id:111', url: `${base}/anuncios/111`, index: 1,
            result: { anuncios: [panelListing('MLB1000000001', { vendas: 100, media_mensal: 10, rankable: true }),
                salesListing('MLB1000000002')], reason: 'avant_data_incomplete', incomplete: true }
        }
    } });
    const calls = [];
    withDetailCollector(h, async options => {
        calls.push(options.expectedItem.id);
        await options.browser.navigate(options.url);
        return { avantDataLoaded: true, anuncios: [panelListing(options.expectedItem.id, { seller_id: options.seller.id,
            seller_perfil_url: options.seller.perfilUrl, vendas: 100, media_mensal: 10, rankable: true })] };
    });
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(h.saved().status, 'failed', 'a transient error on an interrupted seller leaves a resumable failure');
    assert.equal(h.saved().checkpoint.page.index, 0, 'the interrupted seller discovery cursor must not advance');
    assert.equal(h.saved().checkpoint.sellerCollection.index, 1);
    assert.equal(h.saved().checkpoint.sellerCollection.result.anuncios[0].media_mensal, 10);
    assert.equal(h.saved().checkpoint.salesRecoverySellerKeys, undefined, 'no new published-recovery round starts before the interrupted seller completes');
    assert.equal(firstPageCalls, 0);
    assert.deepEqual(calls, []);
    assert(!h.visited.includes(`${base}/product-b`), 'the next seller cannot overwrite the unpublished detail checkpoint');
    unavailable = false;
    await h.runner.resume('run-1'); await h.runner.task;
    assert.deepEqual(calls, ['MLB1000000002', 'MLB1000000003'], 'resume finishes the interrupted detail and opens the next seller offer');
    assert.equal(firstPageCalls, 1, 'subsequent seller collection begins only after the checkpoint is safely published');
    assert.equal(h.vendors.get('id:111').anuncios.length, 2);
    assert(h.vendors.get('id:111').anuncios.every(item => item.rankable));
    assert.equal(h.vendors.get('id:222').anuncios.length, 1);
    assert.equal(h.saved().checkpoint.sellerCollection, undefined);
    assert.equal(h.saved().status, 'completed');
}

async function refrigerationRecoveryContinuesAfterMissingDepartmentFilters() {
    const category = (key, nome, url = 'https://lista.mercadolivre.com.br/_CatId_' + key) => ({ key, nome, url });
    const department = category('MLB5726', 'Eletrodomésticos', base + '/c/eletrodomesticos');
    const refrigeration = category('MLB1576', 'Refrigeração'), scope = category('MLB438215', 'Peças e Acessórios');
    const gaskets = category('MLB271848', 'Borrachas'), covers = category('MLB455782', 'Capas para Freezers');
    const filters = category('MLB271905', 'Filtros'), leaves = [gaskets, covers, filters];
    const refrigerationUrl = 'https://lista.mercadolivre.com.br/eletrodomesticos/refrigeracao/';
    const scopeUrl = refrigerationUrl + 'pecas-acessorios/', gasketUrl = scopeUrl + 'borrachas/', coverUrl = scopeUrl + 'capas-freezers/';
    const coverSeed = salesListing('MLB1000000301');
    const carouselSeed = { id: 'MLB1000000302', url: base + '/product-carousel' };
    const listing = (node, url, anuncios) => ({ readyState: 'complete', categoryDocumentIdentity: true,
        effectiveCategoryId: node.key, categoryContext: { key: node.key, baseUrl: url }, anuncios, empty: !anuncios.length });
    const pages = {
        [base + '/']: { readyState: 'complete' },
        [department.url]: { readyState: 'complete', categories: [] },
        [base + '/categorias']: { readyState: 'complete', categoryTree: [{ ...department, children: [] }] },
        [scopeUrl]: { readyState: 'complete', categoryTrends: true, categoryContext: { key: scope.key, baseUrl: scopeUrl }, categories: [] },
        [gasketUrl]: { readyState: 'complete', categoryTrends: true, categoryContext: { key: gaskets.key, baseUrl: gasketUrl }, anuncios: [carouselSeed] },
        [coverUrl]: listing(covers, coverUrl, [coverSeed]),
        [coverSeed.url]: seller('111'), [base + '/perfil/111']: seller('111'), [base + '/anuncios/111']: {}
    };
    const h = harness(pages);
    h.runner.browser.getNavigationStatus = () => ({ statusCode: 200, url: h.runner.browser.getURL() });
    const evaluate = h.runner.browser.executeJavaScript;
    h.runner.browser.executeJavaScript = code => code.includes('function submitObservedSearch') ? false : evaluate(code);
    h.restoreCheckpoint({ ...h.saved(), status: 'failed', revision: 18, generation: 3,
        counters: { ...h.saved().counters, categories: 1 },
        checkpoint: { scope: { category: scope }, categories: [scope, ...leaves], categoryIndex: 1, currentCategory: gaskets,
            discoveryInitialized: true, countedCategoryKeys: [scope.key], salesCollectionVersion: 2,
            officialTaxonomy: { updatedAt: '2026-12-02T13:03:33Z', ancestry: [department, refrigeration, scope],
                children: { [scope.key]: leaves, [gaskets.key]: [], [covers.key]: [], [filters.key]: [] } },
            incompleteCategories: [{ ...gaskets, code: 'category_filters_unavailable', dependency_key: department.key,
                stage: 'navigation', discovery_outcome: 'unconfirmed' }],
            recovery: { version: 1, generation: 3, categoryKeys: [gaskets.key], index: 0, started: true } } });
    await h.runner.recoverIncomplete('run-1', 18); await h.runner.task;
    const first = h.saved();
    assert.equal(first.status, 'completed_partial', 'a missing department filter cannot prevent an independent sibling listing');
    assert.equal(first.checkpoint.recovery.index, 1);
    assert.equal(first.checkpoint.categoryIndex, 4);
    assert.deepEqual(first.checkpoint.incompleteCategories.map(item => item.key), [gaskets.key, filters.key]);
    assert.equal(first.counters.pages, 1);
    assert.equal(first.counters.sellers, 1);
    assert.equal(first.counters.ads, 2, 'both the category offer and the separate store listing survive publication');
    assert(!h.visited.includes(carouselSeed.url));
    assert.equal(h.visited.filter(url => url === department.url).length, 1, 'two leaves share the same missing link to Refrigeração in this attempt');

    pages[gasketUrl] = listing(gaskets, gasketUrl, []);
    const filterUrl = scopeUrl + 'filtros/', groupListing = scopeUrl + '*_NoIndex_True';
    pages[department.url].categories = [{ ...refrigeration, url: refrigerationUrl }];
    pages[refrigerationUrl] = { readyState: 'complete', categories: [{ ...scope, url: groupListing }] };
    pages[groupListing] = { ...listing(scope, groupListing, []), categories: [{ ...filters, url: filterUrl }] };
    pages[filterUrl] = listing(filters, filterUrl, []);
    await h.runner.recoverIncomplete('run-1', first.revision); await h.runner.task;
    const last = h.saved();
    assert.equal(last.status, 'completed', 'a new recovery reads the department again and can confirm the remaining categories');
    assert.deepEqual(last.checkpoint.incompleteCategories, []);
    assert.equal(last.counters.categories, 4);
    assert.equal(last.counters.pages, 3);
    assert.equal(h.visited.filter(url => url === department.url).length, 2);
    assert.equal(h.visited.filter(url => url === coverUrl).length, 1, 'the previously completed sibling and its seller are preserved');
    assert.equal(last.counters.ads, 2);
}

async function savedCategoryRanksEachOfferBeforeTheStoreAndContinuesToBatteries() {
    const feeders = { key: 'MLB457205', nome: 'Alimentadores', url: base + '/alimentadores' };
    const batteries = { key: 'MLB442384', nome: 'Baterias', url: base + '/baterias' };
    const owner = seller('111');
    const first = salesListing('MLB3910510671', { vendas: 999 });
    const second = salesListing('MLB6848853182');
    const storeItem = salesListing('MLB6716353192');
    const battery = salesListing('MLB1000000385');
    const pages = { [first.url]: owner, [second.url]: owner, [battery.url]: owner,
        [batteries.url]: { anuncios: [battery] }, [owner.perfilUrl]: owner, [owner.allAdsUrl]: owner };
    const h = harness(pages, async () => {
        assert.deepEqual([...h.individualAds.get('id:111').keys()], [first.id, second.id],
            'both category offers are already in the ranking when the store inventory begins');
        return { anuncios: [storeItem], reason: 'complete' };
    });
    h.restoreCheckpoint({ ...h.saved(), status: 'waiting_login', checkpoint: {
        categories: [feeders, batteries], categoryIndex: 0, currentCategory: feeders,
        discoveryInitialized: true, page: { url: feeders.url, index: 1, anuncios: [first, second], hasNext: false }
    } });
    const api = h.runner.api;
    let offline = true;
    h.runner.api = async (method, path, body) => {
        if (offline && body?.individual && body.anuncios[0].id === second.id) throw new Error('offline');
        return api(method, path, body);
    };
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(h.saved().status, 'paused');
    assert.equal(h.saved().counters.sellers, 0);
    assert.equal(h.individualAds.get('id:111').get(first.id).vendas, 40, 'publish the detail, never the 999 on the card');
    assert.equal(h.saved().checkpoint.page.categoryOffers.length, 1, 'a rejected write does not advance the offer cursor');
    offline = false;
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(h.saved().status, 'completed');
    assert.equal(h.visited.filter(url => url === first.url).length, 1, 'the previous confirmed offer is not reopened');
    assert.equal(h.individualAds.get('id:111').get(battery.id).categoria, batteries.nome);
    assert.equal(h.saved().counters.ads, 4);
    assert.equal(h.saved().counters.sellers, 1);
}

async function agriculturalRecoveryContinuesAfterDepartmentMismatch() {
    const category = (key, nome, url = 'https://lista.mercadolivre.com.br/_CatId_' + key) => ({ key, nome, url });
    const agro = category('MLB271599', 'Agro', base + '/c/agro');
    const scope = category('MLB442351', 'Peças Maquinaria Agrícola');
    const feeders = category('MLB457205', 'Alimentadores'), batteries = category('MLB442384', 'Baterias');
    const batteryListing = 'https://lista.mercadolivre.com.br/agro/pecas-maquinaria-agricola/baterias/';
    const wrongSeed = { id: 'MLB1000000303', url: base + '/produto-fora-da-categoria' };
    const rightSeed = salesListing('MLB1000000304');
    const pages = {
        [base + '/']: { readyState: 'complete' },
        [agro.url]: { readyState: 'complete', categoryDocumentIdentity: true, effectiveCategoryId: 'MLB5726', anuncios: [wrongSeed] },
        [batteryListing]: { readyState: 'complete', categoryDocumentIdentity: true, effectiveCategoryId: batteries.key,
            categoryContext: { key: batteries.key, baseUrl: batteryListing }, anuncios: [rightSeed] },
        [rightSeed.url]: seller('111'), [base + '/perfil/111']: seller('111'), [base + '/anuncios/111']: {}
    };
    const h = harness(pages, null, { categoryRouteStore: { get: keys => keys.at(-1) === batteries.key ? batteryListing : null } });
    h.runner.browser.getNavigationStatus = () => ({ statusCode: 200, url: h.runner.browser.getURL() });
    const evaluate = h.runner.browser.executeJavaScript;
    h.runner.browser.executeJavaScript = code => code.includes('function submitObservedSearch') ? false : evaluate(code);
    h.restoreCheckpoint({ ...h.saved(), status: 'failed', revision: 15, generation: 1, counters: { ...h.saved().counters, categories: 1 },
        checkpoint: { scope: { category: scope }, categories: [scope, feeders, batteries], categoryIndex: 1,
            discoveryInitialized: true, currentCategory: feeders, countedCategoryKeys: [scope.key], salesCollectionVersion: 2,
            officialTaxonomy: { updatedAt: '2026-12-02T13:03:33Z', ancestry: [agro, scope],
                children: { [scope.key]: [feeders, batteries], [feeders.key]: [], [batteries.key]: [] } },
            recovery: { version: 1, generation: 1, categoryKeys: [feeders.key], index: 0, started: true, failedSeedsCategoryKey: feeders.key },
            incompleteCategories: [{ ...feeders, code: 'category_scope_mismatch', dependency_key: agro.key,
                stage: 'navigation', discovery_outcome: 'unconfirmed' }] } });
    await h.runner.recoverIncomplete('run-1', 15); await h.runner.task;
    const { checkpoint, counters, status } = h.saved();
    assert.equal(status, 'completed_partial', 'a department mismatch on one leaf must not stop its siblings');
    assert.equal(checkpoint.recovery.index, 1);
    assert.equal(checkpoint.categoryIndex, 3);
    assert.deepEqual(checkpoint.incompleteCategories.map(item => [item.key, item.code, item.dependency_key, item.discovery_outcome]),
        [[feeders.key, 'category_scope_mismatch', agro.key, 'unconfirmed']]);
    assert.equal(h.visited.filter(url => url === agro.url).length, 1, 'do not retry the incomplete leaf again in the main queue');
    assert(!h.visited.includes(wrongSeed.url));
    assert(h.visited.includes(rightSeed.url));
    assert.equal(counters.pages, 1);
    assert.equal(counters.ads, 2);
}

async function lateCategoryFiltersAndSharedFailure() {
    const index = base + '/categorias';
    const node = (key, nome, url = `https://lista.mercadolivre.com.br/_CatId_${key}`) => ({ key, nome, url });
    const root = node('MLB100', 'Esportes e Fitness'), cycling = node('MLB101', 'Ciclismo'), scope = node('MLB102', 'Peças');
    const a = node('MLB103', 'Pastilhas de Freio V-Brake'), b = node('MLB104', 'Cabos');
    const rootUrl = base + '/c/esportes-fitness', cyclingUrl = 'https://lista.mercadolivre.com.br/esportes-fitness/ciclismo/';
    const scopeUrl = cyclingUrl + 'pecas/', aUrl = scopeUrl + 'pastilhas-freio-v-brake/', bUrl = scopeUrl + 'cabos/';
    const link = (item, url) => ({ ...item, key: url, url });
    const taxonomy = { load: async () => ({ complete: true, updatedAt: '2026-10-22T10:00:00Z',
        get: key => [root, cycling, scope, a, b].find(item => item.key === key),
        children: key => key === scope.key ? [a, b] : [], pathFromRoot: () => [root, cycling, scope] }) };
    let reads = 0;
    const pages = {
        [index]: { categoryTree: [{ ...link(root, rootUrl), children: [link(cycling, cyclingUrl)] }] },
        [cyclingUrl]: { categories: [link(scope, scopeUrl)] },
        [scopeUrl]: () => ({ url: scopeUrl, readyState: 'complete', anuncios: [{ id: 'early-card' }],
            categories: ++reads <= 5 ? [] : reads <= 7 ? [link(a, aUrl)] : [link(a, aUrl), link(b, bUrl)] }),
        [aUrl]: { empty: true }, [bUrl]: { empty: true }
    };
    const h = harness(pages); h.runner.taxonomy = taxonomy;
    await h.runner.start(scope); await h.runner.task;
    assert.equal(h.saved().status, 'completed');
    assert.equal(h.saved().counters.pages, 2, 'ancestry pages and early advertisements do not count as discovery');
    assert.equal(h.visited.filter(url => url === scopeUrl).length, 2, 'partial cached links refresh for the next expected child');
    assert.deepEqual(h.saved().checkpoint.scope.category, scope);
    assert.deepEqual(h.saved().checkpoint.officialTaxonomy.ancestry.map(item => item.nome), ['Esportes e Fitness', 'Ciclismo', 'Peças']);
    assert(!h.visited.some(url => /_CatId_/.test(url)));

    const blocked = harness({ ...pages, [scopeUrl]: { empty: true, anuncios: [{ id: 'early-card' }] } });
    blocked.runner.taxonomy = taxonomy;
    await blocked.runner.start(scope); await blocked.runner.task;
    assert.equal(blocked.saved().status, 'failed');
    assert.equal(blocked.saved().counters.pages, 0);
    assert.equal(blocked.saved().checkpoint.categoryIndex, 3, 'both leaves had a chance to resolve independently');
    const pending = blocked.runner.snapshot().job.incompleteCategories;
    assert.deepEqual(pending.map(item => item.key), [a.key, b.key]);
    assert(pending.every(item => item.code === 'category_filters_unavailable' && item.dependency_key === scope.key
        && item.dependency_name === scope.nome && item.discovery_outcome === 'unconfirmed'));
    assert.equal(blocked.visited.filter(url => url === scopeUrl).length, 4, 'each distinct child filter gets at most one navigation retry');
    assert(!blocked.visited.includes(aUrl) && !blocked.visited.includes(bUrl));

    const home = base + '/';
    const fallbackDenied = harness({ ...pages, [scopeUrl]: { empty: true }, [home]: { readyState: 'complete' } });
    fallbackDenied.runner.taxonomy = taxonomy;
    fallbackDenied.runner.browser.getNavigationStatus = () => {
        const url = fallbackDenied.runner.browser.getURL();
        return { url, statusCode: url === home ? 403 : 200 };
    };
    await fallbackDenied.runner.start(scope); await fallbackDenied.runner.task;
    const saved = fallbackDenied.saved();
    const initialFailure = { categoryKey: a.key, code: 'category_filters_unavailable', dependencyKey: scope.key };
    assert.deepEqual(saved.checkpoint.marketplaceAccess, { status: 403, stage: 'category', url: home, initialFailure });
    assert.equal(saved.counters.pages, 0);
    assert.equal(saved.checkpoint.currentCategory.key, a.key);
    const reopened = harness({});
    reopened.restoreCheckpoint(saved);
    assert.deepEqual((await reopened.runner.status(saved.id)).job.marketplaceAccess.initialFailure, initialFailure);
    for (const invalid of [{ ...initialFailure, categoryKey: b.key }, { ...initialFailure, code: 'unexpected' },
        { ...initialFailure, status: '403' }, { ...initialFailure, code: 'marketplace_http_403', status: 429 }]) {
        reopened.restoreCheckpoint({ ...saved, checkpoint: { ...saved.checkpoint,
            marketplaceAccess: { ...saved.checkpoint.marketplaceAccess, initialFailure: invalid } } });
        assert.equal((await reopened.runner.status(saved.id)).job.marketplaceAccess.initialFailure, undefined);
    }

    const denied = harness({ [index]: { readyState: 'complete', categories: [] } });
    denied.runner.taxonomy = taxonomy;
    denied.runner.browser.getNavigationStatus = () => {
        const url = denied.runner.browser.getURL();
        return { statusCode: url === index ? 403 : 200, url };
    };
    await denied.runner.start(scope); await denied.runner.task;
    assert.equal(denied.saved().status, 'paused', 'a denied directory remains paused when the alternate route finds no listing');
    assert.deepEqual(denied.saved().checkpoint.marketplaceAccess, { status: 403, stage: 'category', url: index });
    const accessGuard = require('../electron_app/main/modules/pesquisa-mercado-runner').assertMarketplaceNavigation;
    const listing = 'https://lista.mercadolivre.com.br/esportes-fitness/ciclismo/pecas/amortecedores/*_NoIndex_True';
    const store = base + '/pagina/loja-fixture?seller_id=123';
    const product = base + '/produto-fixture/up/MLBU123456?wid=MLB12345&pdp_filters=item_id%3AMLB12345';
    const storeOffer = base + '/p/MLB999999?wid=MLB123456&pdp_filters=official_store%3A123%7Cvirtual_stores%3AMLB12&virtual_store_id=MLB12';
    for (const url of [listing, store, product, storeOffer]) {
        assert.throws(() => accessGuard({ getNavigationStatus: () => ({ url, statusCode: 403, didNotCommit: true }),
            getURL: () => 'about:blank' }, 'product'), error => error.publicUrl === url);
    }
    for (const url of [store + '&access_token=fixture', product + '#sensitive', base + '/account-verification/fixture',
        'https://lista.mercadolivre.com.br/_CustId_123?seller_id=222']) {
        assert.throws(() => accessGuard({ getNavigationStatus: () => ({ url, statusCode: 403 }), getURL: () => url }, 'seller'),
            error => error.code === 'marketplace_http_403' && !error.publicUrl);
    }
    const locked = harness({});
    locked.restoreCheckpoint(denied.saved());
    locked.runner.browser.prepare = async () => { throw Object.assign(new Error('fixture'), { code: 'research_chrome_manual_open' }); };
    await locked.runner.resume('run-1'); await locked.runner.task;
    assert.deepEqual(locked.saved().checkpoint.marketplaceAccess, denied.saved().checkpoint.marketplaceAccess,
        'resuming before the manual window closes preserves the blocked URL for the next attempt');
    assert.deepEqual(denied.saved().checkpoint.scope.category, scope);
    assert.equal(denied.saved().checkpoint.incompleteCategories.length, 0);
    assert.deepEqual(denied.visited, [index, base + '/']);

    const limited = harness({ [index]: { readyState: 'complete', categories: [] } });
    limited.runner.taxonomy = taxonomy;
    const requestedDelay = 120_000;
    limited.runner.browser.getNavigationStatus = () => ({ statusCode: 429, url: index, retryAfterMs: requestedDelay });
    const before = Date.now();
    await limited.runner.start(scope); await limited.runner.task;
    const paused = limited.saved(), access = paused.checkpoint.marketplaceAccess;
    assert.equal(paused.status, 'paused');
    assert.equal(access.status, 429);
    assert.equal(access.stage, 'category');
    assert.equal(access.url, undefined);
    assert(access.retryAt >= before + requestedDelay && access.retryAt <= Date.now() + requestedDelay);
    assert.equal(limited.visited.filter(url => url === index).length, 1, 'HTTP 429 stops further visits immediately');

    const restarted = harness(pages);
    restarted.runner.taxonomy = taxonomy;
    restarted.restoreCheckpoint(paused);
    await assert.rejects(restarted.runner.resume(paused.id), /HTTP 429.*Aguarde/);
    assert.equal(restarted.visited.length, 0, 'a process restart must honor the previously saved Retry-After');
    paused.checkpoint.marketplaceAccess.retryAt = Date.now() - 1;
    restarted.restoreCheckpoint(paused);
    await restarted.runner.resume(paused.id); await restarted.runner.task;
    assert.equal(restarted.saved().status, 'completed');
    assert.equal(restarted.saved().checkpoint.marketplaceAccess, undefined);
}

async function recoverOnlyIncompleteAndFailedSeeds() {
    const a = { key: 'a', nome: 'A', url: 'https://lista.mercadolivre.com.br/pecas/a/' };
    const b = { key: 'b', nome: 'B', url: 'https://lista.mercadolivre.com.br/pecas/b/' };
    const failedSeed = { key: 'failed-seed', id: 'failed-seed', url: base + '/product-new', category_key: a.key, status: 'failed' };
    const consultedSeed = { key: 'consulted-seed', id: 'consulted-seed', url: base + '/product-old', category_key: a.key, status: 'consulted' };
    const h = harness({ [a.url]: { anuncios: [failedSeed, consultedSeed] },
        [failedSeed.url]: seller('222'), [base + '/perfil/222']: seller('222'), [base + '/anuncios/222']: {} });
    h.restoreCheckpoint({ ...h.saved(), status: 'completed_partial', revision: 7,
        counters: { categories: 2, pages: 2, sellers: 1, ads: 1, pending: 0 },
        checkpoint: { categories: [a, b], categoryIndex: 2, discoveryInitialized: true, currentCategory: b,
            incompleteCategories: [{ ...a, motivo: 'Categoria indisponivel: A.' }], seenSellerKeys: ['id:111'],
            seenSeedIds: [], salesCollectionVersion: 2 } });
    h.vendors.set('id:111', { seller: { key: 'id:111' }, anuncios: [{ id: 'old-ad', titulo: 'Preservado' }] });
    h.discovery.set(failedSeed.key, failedSeed); h.discovery.set(consultedSeed.key, consultedSeed);
    const original = copy(h.vendors.get('id:111'));
    await h.runner.recoverIncomplete('run-1', 7); await h.runner.task;
    assert.equal(h.saved().id, 'run-1');
    assert.equal(h.saved().status, 'completed');
    assert.equal(h.saved().checkpoint.categoryIndex, 2, 'recovery does not replace the original category cursor');
    assert.deepEqual(h.saved().checkpoint.categories, [a, b]);
    assert.equal(h.saved().counters.categories, 2, 'retrying a counted category cannot count it twice');
    assert.deepEqual(h.saved().checkpoint.incompleteCategories, []);
    assert.equal(h.saved().checkpoint.recovery.index, 1);
    assert.deepEqual(h.vendors.get('id:111'), original);
    assert.equal(h.discovery.get(failedSeed.key).status, 'consulted');
    assert.equal(h.discovery.get(consultedSeed.key).status, 'consulted');
    assert(!h.visited.includes(consultedSeed.url) && !h.visited.includes(b.url));
    assert.equal(h.visited.filter(url => url === failedSeed.url).length, 1, 'failed seed retry precedes collection and subsequent discovery skips it');
    const writes = h.calls.filter(call => call.method === 'PATCH' || call.method === 'PUT');
    assert(writes.length && writes.every(call => call.body.generation === 1), 'every recovered checkpoint and seller publication carries its generation');
    assert(h.calls.some(call => call.path.includes('/descoberta?') && call.path.includes('include_status=true')));
}

async function pauseAndResumeIncompleteRecovery() {
    const category = { key: 'a', nome: 'A', url: 'https://lista.mercadolivre.com.br/pecas/a/' };
    const seed = { key: 'failed-seed', id: 'failed-seed', url: base + '/product-new', category_key: category.key, status: 'failed' };
    let entered, collections = 0;
    const started = new Promise(resolve => { entered = resolve; });
    const h = harness({ [category.url]: { empty: true }, [seed.url]: seller('222'),
        [base + '/perfil/222']: seller('222'), [base + '/anuncios/222']: {} }, async ({ signal }) => {
        collections += 1;
        if (collections === 1) {
            entered();
            await new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
                const error = new Error('interrupted'); error.name = 'AbortError'; reject(error);
            }, { once: true }));
        }
        return { anuncios: [{ id: 'MLB1000000001', rankable: true }] };
    });
    h.restoreCheckpoint({ ...h.saved(), status: 'failed', revision: 4, counters: { categories: 1, pages: 0, sellers: 0, ads: 0 },
        checkpoint: { categories: [category], categoryIndex: 1, discoveryInitialized: true,
            incompleteCategories: [{ ...category, motivo: 'Categoria indisponivel: A.' }], salesCollectionVersion: 2 } });
    h.discovery.set(seed.key, seed);
    const api = h.runner.api;
    let latestReads = 0;
    const newer = { ...h.saved(), id: 'newer-closed', status: 'completed', created_at: '2026-10-22T12:00:00Z' };
    h.runner.api = async (method, path, body) => {
        if (method === 'GET' && path.endsWith('/latest')) { latestReads += 1; return { job: copy(newer) }; }
        if (method === 'GET' && path.endsWith('/newer-closed')) return { job: copy(newer) };
        return api(method, path, body);
    };
    await h.runner.recoverIncomplete('run-1', 4); await started;
    assert.equal((await h.runner.status()).job.id, 'run-1', 'recovering older research stays active even when a newer closed job exists');
    assert.equal(latestReads, 0);
    assert.equal((await h.runner.status('newer-closed')).job.id, 'newer-closed', 'an explicit history query still addresses its requested research');
    await h.runner.stop('paused'); await h.runner.task;
    assert.equal(h.saved().status, 'paused');
    assert.equal(h.saved().checkpoint.recovery.index, 0);
    assert.equal(h.discovery.get(seed.key).status, 'failed', 'interruption cannot mark the seed as consulted');
    assert.equal(h.saved().checkpoint.categoryIndex, 1);
    await h.runner.resume('run-1'); await h.runner.task;
    assert.equal(h.saved().status, 'completed');
    assert.equal(h.saved().generation, 1);
    assert.equal(h.saved().checkpoint.recovery.index, 1);
    assert.equal(h.saved().counters.categories, 1);
    assert.equal(h.discovery.get(seed.key).status, 'consulted');
    assert.equal(collections, 2);
}

async function recoveryPreservesInterruptedSellerCollection() {
    const a = { key: 'a', nome: 'A', url: 'https://lista.mercadolivre.com.br/pecas/a/' };
    const b = { key: 'b', nome: 'B', url: 'https://lista.mercadolivre.com.br/pecas/b/' };
    const seed = { id: 'interrupted-seed', url: base + '/product-interrupted' };
    const listingUrl = base + '/anuncios/222';
    const ads = [panelListing('MLB1000000001', { seller_id: '222', seller_perfil_url: base + '/perfil/222', vendas: 40, media_mensal: 10, rankable: true }),
        salesListing('MLB1000000002', { seller_id: '222', seller_perfil_url: base + '/perfil/222', vendas: 20 })];
    for (const proven of [true, false]) {
        let firstPages = 0;
        const details = [];
        const h = harness({ [a.url]: { empty: true }, [seed.url]: seller('222'),
            [base + '/perfil/222']: seller('222'), [listingUrl]: {} }, async () => { firstPages += 1; return { anuncios: [] }; });
        withDetailCollector(h, async options => {
            details.push(options.expectedItem.id);
            await options.browser.navigate(options.url);
            return { anuncios: [panelListing(options.expectedItem.id, { seller_id: '222', seller_perfil_url: base + '/perfil/222', vendas: 20, media_mensal: 5, rankable: true })] };
        });
        const collection = { sellerKey: 'id:222', url: listingUrl, index: 1,
            result: { anuncios: copy(ads), incomplete: true, reason: 'avant_data_incomplete' },
            ...(proven ? { categoryKey: a.key, seedKey: seed.id, seed: copy(seed) } : {}) };
        h.restoreCheckpoint({ ...h.saved(), status: 'failed', revision: 9, counters: { categories: 2, pages: 0, sellers: 0, ads: 0 },
            checkpoint: { categories: [a, b], categoryIndex: 2, discoveryInitialized: true, salesCollectionVersion: 2,
                currentCategory: b, page: { categoryKey: b.key, url: b.url, anuncios: [{ id: 'unrelated-seed', url: base + '/unrelated' }], index: 0 },
                sellerCollection: collection, incompleteCategories: [{ ...a, motivo: 'Categoria indisponivel: A.' }] } });
        await h.runner.recoverIncomplete('run-1', 9); await h.runner.task;
        assert.equal(firstPages, 0, 'recovery cannot replace a preserved list with a freshly collected first page');
        if (proven) {
            assert.equal(h.saved().status, 'completed');
            assert.deepEqual(details, ['MLB1000000002'], 'a confirmed owner resumes only the missing saved advertisement');
            assert.equal(h.vendors.get('id:222').anuncios.length, 2);
            assert.equal(h.vendors.get('id:222').anuncios[0].vendas, 40);
            assert.equal(h.vendors.get('id:222').anuncios[0].categoria_key, a.key);
            assert.equal(h.saved().checkpoint.preservedSellerCollection, undefined);
        } else {
            assert.equal(h.saved().status, 'completed_partial');
            assert.deepEqual(details, []);
            assert.equal(h.vendors.size, 0);
            assert.deepEqual(h.saved().checkpoint.preservedSellerCollection.collection, collection);
            assert.equal(h.saved().checkpoint.preservedSellerCollection.categoryKey, '', 'the final currentCategory is not proof of the legacy collection owner');
            assert.match(h.saved().checkpoint.progress.warning, /sem vinculo confirmado/);
        }
    }
}

async function legacyIncompleteCategoryIdentity() {
    const category = { key: 'a', nome: 'Pastilhas', url: 'https://lista.mercadolivre.com.br/pecas/pastilhas/' };
    for (const pending of ['Pastilhas', { nome: 'Pastilhas', motivo: 'Categoria indisponivel.' }]) {
        const h = harness({ [category.url]: { empty: true } });
        h.restoreCheckpoint({ ...h.saved(), status: 'completed_partial', revision: 3, counters: { categories: 1, pages: 0, sellers: 0, ads: 0 },
            checkpoint: { categories: [category], categoryIndex: 1, discoveryInitialized: true, salesCollectionVersion: 2, incompleteCategories: [pending] } });
        const before = await h.runner.status('run-1');
        assert.equal(before.job.checkpoint.incompleteCategories[0].key, category.key);
        assert.equal(before.job.checkpoint.incompleteCategories[0].nome, category.nome);
        await h.runner.recoverIncomplete('run-1', 3); await h.runner.task;
        assert.equal(h.saved().status, 'completed', 'uniquely identified legacy warnings resolve after the category succeeds');
        assert.deepEqual(h.saved().checkpoint.incompleteCategories, []);
        assert.equal(h.saved().counters.categories, 1);
    }
    const other = { key: 'b', nome: category.nome, url: 'https://lista.mercadolivre.com.br/outro-ramo/pastilhas/' };
    const ambiguous = harness({});
    ambiguous.restoreCheckpoint({ ...ambiguous.saved(), status: 'completed_partial', revision: 3,
        checkpoint: { categories: [category, other], categoryIndex: 2, discoveryInitialized: true, incompleteCategories: ['Pastilhas'] } });
    const before = await ambiguous.runner.status('run-1');
    assert.equal(before.job.checkpoint.incompleteCategories[0].key, undefined);
    assert.equal(before.job.checkpoint.incompleteCategories[0].nome, 'Pastilhas');
    ambiguous.runner.job = before.job; ambiguous.runner.checkpoint = before.job.checkpoint;
    assert.equal(ambiguous.runner.snapshot().job.incompleteCategories[0].nome, 'Pastilhas');
    await assert.rejects(ambiguous.runner.recoverIncomplete('run-1', 3), error => error.status === 409);
    assert.equal(ambiguous.saved().status, 'completed_partial');
    assert.deepEqual(ambiguous.saved().checkpoint.incompleteCategories, ['Pastilhas'], 'ambiguous legacy identity remains unassigned');
    assert.deepEqual(ambiguous.visited, []);
    ambiguous.runner.checkpoint.incompleteCategories = [null];
    assert.doesNotThrow(() => ambiguous.runner.snapshot(), 'malformed legacy entries cannot crash progress events');
}


function parallelDetailBrowsers(h) {
    const browsers = [h.runner.browser];
    h.runner.createDetailBrowser = index => {
        let url = '';
        const browser = { index, stops: 0, finishes: [], destroyed: false,
            async prepare() {},
            async navigate(value) { url = value; },
            getURL: () => url,
            stop() { this.stops += 1; },
            async finish(status) { this.finishes.push(status); },
            destroy() { this.destroyed = true; }
        };
        browsers[index] = browser;
        return browser;
    };
    return browsers;
}

async function untilDetail(predicate) {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
        assert(Date.now() < deadline, 'parallel detail fixture did not reach the expected state');
        await detailDelay(1);
    }
}

async function nextDetailBatchWaitsForEveryOpenPanel() {
    const ids = Array.from({ length: 9 }, (_, index) => 'MLB' + (1000000440 + index));
    const create = () => harness(avantFlowPages(), async () => ({ anuncios: ids.map(id => salesListing(id)), incomplete: true }));
    for (const outcome of ['complete', 'cancelled', 'paused']) {
        const h = create();
        const browsers = parallelDetailBrowsers(h), started = [];
        let releaseSeven, releaseLast;
        const firstSeven = new Promise(resolve => { releaseSeven = resolve; });
        const lastPanel = new Promise(resolve => { releaseLast = resolve; });
        withDetailCollector(h, async options => {
            const id = options.expectedItem.id;
            await beginObservedDetail(options);
            started.push(id);
            if (id === ids[7]) {
                await options.onPartial({ reason: 'partial', avantPanelLoading: true, anuncios: [panelListing(id)] });
                await lastPanel;
            } else if (id !== ids[8]) {
                await firstSeven;
            }
            return { reason: 'complete', anuncios: [panelListing(id, { vendas: 25, media_mensal: 5, rankable: true })] };
        });
        await h.runner.start();
        try {
            await untilDetail(() => started.length === 8);
            assert.deepEqual([...started].sort(), ids.slice(0, 8));
            releaseSeven();
            await untilDetail(() => h.saved().checkpoint.sellerCollection?.index === 7);
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(started.includes(ids[8]), false, 'the ninth offer stays queued while the eighth Avant panel is loading');
            assert.equal(h.vendors.size, 0, 'the unfinished batch cannot publish its seller');
            if (outcome !== 'complete') await h.runner.stop(outcome);
        } finally {
            releaseSeven();
            releaseLast();
            await h.runner.task;
        }
        if (outcome !== 'complete') {
            assert.equal(h.saved().status, outcome);
            assert.equal(started.length, 8, 'interrupting a batch never opens the next one');
            assert.equal(h.vendors.size, 0);
            assert(browsers.slice(1).every(browser => browser.finishes.includes(outcome)));
        } else {
            assert.deepEqual(started.slice(8), [ids[8]]);
            assert.equal(h.vendors.get('id:111').anuncios.filter(item => item.rankable).length, 9);
        }
        if (outcome === 'paused') {
            const paused = h.saved();
            assert.equal(paused.checkpoint.sellerCollection.detailBatchEnd, 8);
            const resumed = create(), resumedIds = [];
            resumed.restoreCheckpoint(paused);
            parallelDetailBrowsers(resumed);
            let releaseEighth;
            const eighthReady = new Promise(resolve => { releaseEighth = resolve; });
            withDetailCollector(resumed, async options => {
                await beginObservedDetail(options);
                const id = options.expectedItem.id;
                resumedIds.push(id);
                if (id === ids[7]) await eighthReady;
                return { reason: 'complete', anuncios: [panelListing(id, { vendas: 25, media_mensal: 5, rankable: true })] };
            });
            await resumed.runner.resume(paused.id);
            try {
                await untilDetail(() => resumedIds.includes(ids[7]));
                await new Promise(resolve => setImmediate(resolve));
                assert.deepEqual(resumedIds, [ids[7]], 'resuming waits for the last offer of the interrupted batch');
            } finally {
                releaseEighth();
                await resumed.runner.task;
            }
            assert.deepEqual(resumedIds, ids.slice(7), 'the seven completed offers are not consulted again');
            assert.equal(resumed.vendors.get('id:111').anuncios.filter(ad => ad.rankable).length, 9);
        }
    }
}

async function internationalDetailKeepsOtherOffersAndTheResumeCursor() {
    const ids = Array.from({ length: 9 }, (_, index) => 'MLB' + (1000001630 + index));
    const [foreign] = ids, held = ids[7], nextBatch = ids[8], calls = [], inventoryOptions = [];
    const release = Promise.withResolvers();
    const shared = require('../static/pesquisa-mercado/shared-collector');
    const create = () => {
        const h = harness(avantFlowPages(), async options => {
            inventoryOptions.push(options.excludeInternational);
            return { anuncios: ids.map(id => salesListing(id)), incomplete: true, reason: 'avant_data_incomplete' };
        });
        parallelDetailBrowsers(h);
        withDetailCollector(h, async options => {
            const id = options.expectedItem.id;
            calls.push({ id, filter: options.excludeInternational });
            await beginObservedDetail(options);
            if (id === foreign) return { reason: 'international_offer', anuncios: [], incomplete: false };
            if (id === held) await release.promise;
            return { reason: 'complete', avantDataLoaded: true, anuncios: [panelListing(id,
                { vendas: 25, media_mensal: 5, data_criacao: '01/01/2020', avant_metrics_version: 3, avant_detail_observed: true, rankable: true })] };
        });
        h.runner.collector.hasAvantDetailData = shared.hasAvantDetailData;
        return h;
    };
    let h = create();
    try {
        await h.runner.start();
        await untilDetail(() => h.saved().checkpoint.sellerCollection?.index === 7);
        assert.deepEqual(calls.map(call => call.id).sort(), ids.slice(0, 8));
        await h.runner.stop('paused'); await h.runner.task;
        const paused = h.saved();
        assert.equal(paused.checkpoint.sellerCollection.detailBatchEnd, 8);
        h = create();
        h.restoreCheckpoint(paused);
        await h.runner.resume(paused.id);
        await untilDetail(() => calls.filter(call => call.id === held).length === 2);
        assert(!calls.some(call => call.id === nextBatch), 'the later batch stays queued through pause and resume');
        release.resolve();
        await h.runner.task;
        assert.deepEqual(inventoryOptions, [true]);
        assert(calls.every(call => call.filter === true));
        assert.deepEqual(calls.slice(8).map(call => call.id), [held, nextBatch]);
        const ads = h.vendors.get('id:111').anuncios;
        assert.deepEqual(ads.map(ad => ad.id).sort(), ids.slice(1));
        assert(ads.every(ad => ad.rankable));
        assert.equal(h.saved().status, 'completed', 'excluded offers are not missing Avant data');
        assert.deepEqual(h.saved().checkpoint.incompleteCategories, []);
    } finally {
        release.resolve();
        if (h.runner.task) await h.runner.stop('cancelled');
        await h.runner.task;
    }
}

async function automaticDetailRetryKeepsTheOtherOffersOpen() {
    const ids = Array.from({ length: 9 }, (_, index) => 'MLB' + (1000000450 + index));
    const firstId = ids[0], siblingId = ids[7], nextId = ids[8];
    const listings = ids.map(id => salesListing(id, { titulo: 'Anúncio ' + id }));
    const missingFields = ['data_criacao', 'media_mensal'];
    const clock = require('node:test').mock.timers;
    const settle = () => new Promise(resolve => setImmediate(resolve));

    for (const outcome of ['spinner', 'navigation', 'panel', 'cleanup', 'cancel']) {
        // Exercise the production two-minute default as well as a shorter test interval.
        const interval = outcome === 'spinner' ? 120000 : 400;
        clock.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 });
        const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listings), incomplete: true }),
            outcome === 'spinner' ? {} : { detailRetryIntervalMs: interval });
        const browsers = parallelDetailBrowsers(h), calls = [];
        const callsFor = id => calls.filter(call => call.id === id);
        const detail = id => h.runner.snapshot().job.detailConsultations?.find(item => item.adId === id);
        const failPanel = Promise.withResolvers(), confirmSibling = Promise.withResolvers();
        const finishSibling = Promise.withResolvers(), finishRetry = Promise.withResolvers();

        if (outcome === 'cleanup') {
            const navigate = h.runner.browser.navigate.bind(h.runner.browser);
            h.runner.browser.navigate = async (url, ...args) => {
                if (url === listings[0].url && callsFor(firstId).length === 1) {
                    await failPanel.promise;
                    throw pendingChromeCleanup();
                }
                return navigate(url, ...args);
            };
        }
        h.runner.browser.getNavigationStatus = () => ['navigation', 'cancel'].includes(outcome)
            && callsFor(firstId).length === 1 && h.runner.browser.getURL() === listings[0].url
            ? { url: listings[0].url, statusCode: 404 } : null;
        withDetailCollector(h, async options => {
            const id = options.expectedItem.id;
            calls.push({ id, browser: options.browser, at: Date.now() });
            await beginObservedDetail(options);
            const item = panelListing(id, { vendas: 20, media_mensal: 2, data_criacao: '01/02/2025',
                avant_metrics_version: 3, avant_detail_observed: true, rankable: true });
            if (id === firstId && callsFor(id).length === 1) {
                if (outcome === 'panel') {
                    await options.onPartial({ reason: 'partial', avantDataPending: true,
                        avantDetailProgress: { phase: 'missing_fields', missingFields }, anuncios: [panelListing(id)] });
                    await failPanel.promise;
                    throw new Error('Temporary fixture error reading the Avant panel');
                }
                if (outcome === 'spinner') {
                    await options.onPartial({ reason: 'partial', avantDataPending: true, avantPanelLoading: true,
                        avantDetailProgress: { phase: 'loading', missingFields }, anuncios: [panelListing(id)] });
                    return waitForDetailAbort(options.signal);
                }
            }
            if (id === siblingId) {
                await options.onPartial({ reason: 'partial', avantDataPending: true,
                    avantDetailProgress: { phase: 'loading', missingFields }, anuncios: [panelListing(id)] });
                await confirmSibling.promise;
                await options.onPartial({ reason: 'partial', avantDataPending: false,
                    avantDetailProgress: { phase: 'confirming', missingFields: [] }, anuncios: [item] });
                await finishSibling.promise;
            }
            if (id === firstId && callsFor(id).length === 2) await finishRetry.promise;
            return { reason: 'complete', avantDataLoaded: true, anuncios: [item] };
        });
        h.runner.collector.hasAvantDetailData = require('../static/pesquisa-mercado/shared-collector').hasAvantDetailData;
        try {
            await h.runner.start();
            await settle();
            const original = detail(firstId), sibling = detail(siblingId);
            assert.equal(original.title, listings[0].titulo);
            assert(Number.isSafeInteger(original.key));
            assert.notEqual(original.key, sibling.key);
            assert.deepEqual([original.attempt, original.startedAt, original.retryAt], [1, Date.now(), Date.now() + interval]);
            assert.deepEqual(sibling.missingFields, missingFields);
            assert(!h.saved().checkpoint.detailConsultations, 'live observations stay out of the checkpoint');
            clock.tick(interval / 2);
            failPanel.resolve();
            await settle();
            const waiting = detail(firstId);
            if (outcome === 'spinner') assert.equal(waiting.phase, 'loading');
            else {
                assert.equal(waiting.phase, 'failed');
                if (outcome === 'cleanup') {
                    assert.match(waiting.error, /fechando a aba anterior/);
                    assert.equal(detail(siblingId).phase, 'loading');
                    assert.equal(callsFor(siblingId).length, 1);
                    assert(browsers.slice(1).every(browser => browser.stops === 0 && browser.finishes.length === 0));
                } else assert.match(waiting.error, outcome === 'panel' ? /confirmar a leitura/ : /abrir o anúncio/);
                if (outcome === 'panel') assert.deepEqual(waiting.missingFields, missingFields);
            }
            assert.equal(waiting.retryAt, original.retryAt, 'an early error waits for the original deadline');
            clock.tick(interval / 2 - 1);
            confirmSibling.resolve();
            await settle();
            assert.equal(detail(siblingId).phase, 'confirming');
            assert.equal(detail(siblingId).retryAt, null, 'confirmed data is given time to settle');
            assert.equal(callsFor(firstId).length, 1, 'no retry before the two-minute boundary');
            assert.equal(callsFor(nextId).length, 0);

            if (outcome === 'cancel') {
                await h.runner.stop('cancelled');
                clock.tick(interval * 2);
                await settle();
                assert.equal(callsFor(firstId).length, 1);
                assert.equal(callsFor(nextId).length, 0);
                assert.equal(h.runner.snapshot().job.detailConsultations, undefined);
                assert.equal(h.vendors.size, 0);
            } else {
                clock.tick(1);
                await settle();
                const retried = detail(firstId);
                assert.equal(callsFor(firstId).length, 2, outcome + ' retries at the deadline');
                assert.deepEqual(callsFor(firstId).map(call => call.browser), [browsers[0], browsers[0]]);
                assert.equal(callsFor(firstId)[1].at, original.retryAt);
                assert.deepEqual([retried.key, retried.startedAt, retried.attempt, retried.retryAt],
                    [original.key, original.startedAt, 2, original.retryAt + interval]);
                assert.deepEqual([detail(siblingId).key, detail(siblingId).attempt, detail(siblingId).retryAt],
                    [sibling.key, 1, null]);
                assert(browsers.slice(1).every(browser => browser.stops === 0 && browser.finishes.length === 0));
                finishRetry.resolve();
                await settle();
                assert.deepEqual(calls.slice(0, 8).map(call => call.id).sort(), ids.slice(0, 8));
                assert.equal(calls.length, 9, 'only the pending offer navigated again');
                assert.equal(callsFor(nextId).length, 0, 'the following batch waits for the confirming sibling');
                assert.equal(h.vendors.size, 0);
                finishSibling.resolve();
                await h.runner.task;
                assert.equal(calls.at(-1).id, nextId);
                assert.equal(calls.length, 10);
                assert.equal(h.vendors.get('id:111').anuncios.filter(item => item.rankable).length, 9);
            }
            assert.equal(h.saved().status, outcome === 'cancel' ? 'cancelled' : 'completed');
        } finally {
            failPanel.resolve();
            confirmSibling.resolve();
            finishSibling.resolve();
            finishRetry.resolve();
            if (h.runner.task) await h.runner.stop('cancelled');
            await h.runner.task;
            clock.reset();
        }
    }
}

async function exhaustedAvantOfferStaysPendingAfterResume() {
    const ids = Array.from({ length: 9 }, (_, index) => 'MLB' + (1000000470 + index));
    const [failedId] = ids, siblingId = ids[7], nextId = ids[8];
    const shared = require('../static/pesquisa-mercado/shared-collector');
    // Complete metrics displayed on a card cannot replace its individual panel.
    const cards = ids.map(id => salesListing(id, id === failedId
        ? { vendas: 20, media_mensal: 2, data_criacao: '05/03/2025', media_mensal_rotulo: 'vendas mensais',
            avant_metrics_version: 3, rankable: true } : {}));
    const interval = 400, calls = [], finishSibling = Promise.withResolvers();
    const attempts = id => calls.filter(call => call === id).length;
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const clock = require('node:test').mock.timers;
    const create = () => {
        const h = harness(avantFlowPages(), async () => ({ anuncios: copy(cards), incomplete: true }),
            { detailRetryIntervalMs: interval, detailRetryDelaysMs: undefined });
        const api = h.runner.api;
        h.runner.api = async (method, path, body) => {
            const publication = h.vendors.get('id:111');
            if (method === 'GET' && path.endsWith('/vendedores')) {
                return { items: publication ? [{ ...publication.seller, seller_key: 'id:111',
                    pending: publication.anuncios.filter(item => !item.rankable).length }] : [] };
            }
            if (method === 'GET' && path.includes('/ranking?')) {
                return { items: copy(publication.anuncios), total: publication.anuncios.length, revision: 1 };
            }
            return api(method, path, body);
        };
        parallelDetailBrowsers(h);
        withDetailCollector(h, async options => {
            const id = options.expectedItem.id;
            calls.push(id);
            await beginObservedDetail(options);
            if (id === failedId && attempts(id) <= 3) {
                if (attempts(id) < 3) {
                    const wrongOffer = attempts(id) === 1;
                    const other = panelListing(wrongOffer ? ids[1] : id, {
                        seller_id: wrongOffer ? '111' : '222', seller_perfil_url: base + '/perfil/' + (wrongOffer ? '111' : '222'),
                        vendas: 999, media_mensal: 30, data_criacao: '01/02/2020', avant_metrics_version: 3,
                        media_mensal_rotulo: 'vendas mensais', avant_detail_observed: true, rankable: true
                    });
                    return { reason: 'complete', avantDataLoaded: true, anuncios: [other] };
                }
                await options.onPartial({ reason: 'partial', avantDataPending: true, avantPanelLoading: true,
                    avantDetailProgress: { phase: 'loading', missingFields: ['data_criacao'] }, anuncios: [cards[0]] });
                return waitForDetailAbort(options.signal);
            }
            const item = panelListing(id, { vendas: 10, media_mensal: 2, data_criacao: '01/02/2020',
                media_mensal_rotulo: 'vendas mensais', avant_metrics_version: 3, avant_detail_observed: true, rankable: true });
            if (id === siblingId) {
                await options.onPartial({ reason: 'partial', avantDataPending: false,
                    avantDetailProgress: { phase: 'confirming', missingFields: [] }, anuncios: [item] });
                await finishSibling.promise;
            }
            return { reason: 'complete', avantDataLoaded: true, anuncios: [item] };
        });
        Object.assign(h.runner.collector, { hasAvantDetailData: shared.hasAvantDetailData, AVANT_METRICS_VERSION: 3 });
        return h;
    };
    clock.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 });
    let h = create();
    const consultation = id => h.runner.snapshot().job.detailConsultations?.find(item => item.adId === id);
    try {
        await h.runner.start();
        await settle();
        assert.deepEqual([...calls].sort(), ids.slice(0, 8));
        clock.tick(interval);
        await settle();
        assert.equal(attempts(failedId), 2);
        assert.equal(consultation(failedId).phase, 'failed');
        const retryAt = consultation(failedId).retryAt;
        clock.tick(interval / 2);
        await h.runner.stop('paused');
        await h.runner.task;
        const paused = h.saved();
        assert.equal(paused.status, 'paused');
        assert.equal(paused.checkpoint.sellerCollection.detailBatchEnd, 8);

        h = create();
        h.restoreCheckpoint(paused);
        await h.runner.resume(paused.id);
        await settle();
        assert.equal(consultation(failedId).attempt, 2);
        assert.equal(consultation(failedId).retryAt, retryAt);
        clock.tick(retryAt - Date.now() - 1);
        await settle();
        assert.equal(attempts(failedId), 2, 'restart respects the remaining delay after failure two');
        clock.tick(1);
        await settle();
        assert.equal(attempts(failedId), 3);
        assert.equal(consultation(failedId).attempt, 3);
        assert.equal(consultation(failedId).retryAt, null, 'the final attempt cannot schedule a fourth visit');
        clock.tick(interval);
        await settle();
        assert.equal(consultation(failedId), undefined, 'the exhausted offer releases its slot');
        assert.equal(consultation(siblingId).phase, 'confirming', 'the other offer is still in the same batch');
        assert.equal(attempts(nextId), 0);
        clock.tick(2 * interval);
        await settle();
        assert.equal(attempts(failedId), 3);
        finishSibling.resolve();
        await h.runner.task;
        const publication = h.vendors.get('id:111');
        const pending = publication.anuncios.find(item => item.id === failedId);
        assert.notEqual(pending.avant_detail_observed, true, 'a complete panel for another offer or seller cannot confirm this offer');
        assert.notEqual(pending.vendas, 999, 'another offer or seller cannot supply sales for the expected offer');
        assert.deepEqual([pending.rankable, pending.rank, pending.erro],
            [false, null, 'O Avant Pro não confirmou os dados após 3 tentativas.']);
        assert.equal(publication.anuncios.filter(item => item.rankable).length, 8);
        assert.equal(attempts(nextId), 1);
        assert.equal(attempts(failedId), 3, 'seller retry rounds do not reopen the exhausted offer');
        assert.equal(h.saved().status, 'completed_partial');

        const published = h.saved();
        h = create();
        const reads = historicResearch(h, [{ ...publication.seller, seller_key: 'id:111', pending: 1 }],
            new Map([['id:111', publication.anuncios]]));
        h.restoreCheckpoint({ ...published, status: 'paused' });
        await h.runner.resume(published.id);
        await h.runner.task;
        assert.deepEqual(reads, [['id:111', 0]], 'automatic recovery examined the published offers');
        assert.equal(attempts(failedId), 3, 'recovering the same generation preserves the exhaustion decision');
        assert.equal(h.saved().checkpoint.salesRecoveryPending, true);
    } finally {
        finishSibling.resolve();
        if (h.runner.task) await h.runner.stop('cancelled');
        await h.runner.task;
        clock.reset();
    }
}

async function confirmedLowerBoundReplacesAnEarlierExactCount() {
    const ids = ['MLB1000000452', 'MLB1000000453'];
    const shared = require('../static/pesquisa-mercado/shared-collector');
    const listings = [salesListing(ids[0], { avant_metrics_version: 3, vendas: 75, vendas_rotulo: 'vendas do anuncio',
        vendas_exibicao: '75', avant_seller_id: '111' }), salesListing(ids[1])];
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listings), incomplete: true }));
    const attempted = [];
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id;
        attempted.push(id);
        await beginObservedDetail(options);
        const observed = panelListing(id, { avant_metrics_version: 3, avant_detail_observed: true, avant_seller_id: '111',
            media_mensal: 5, media_vendas_mensal: 5, media_mensal_rotulo: 'vendas mensais',
            data_criacao: '01/02/2025', dataCriacaoFonte: 'avantpro_dom_estruturado',
            ...(id === ids[0] ? { vendas: null, vendasFonte: '', vendas_rotulo: 'vendidos', vendas_exibicao: '+25',
                vendas_limite_inferior: '+25', status: 'sem_quantidade_avant' } : { vendas: 55, rankable: true }) });
        assert(shared.hasAvantDetailData(observed), 'the displayed lower bound, date and monthly sales are a complete panel read');
        return { reason: 'complete', avantDataLoaded: true, anuncios: [observed] };
    });
    Object.assign(h.runner.collector, { hasAvantDetailData: shared.hasAvantDetailData, AVANT_METRICS_VERSION: shared.AVANT_METRICS_VERSION });
    await h.runner.start(); await h.runner.task;
    assert.deepEqual(attempted, ids, 'after reading the lower bound, the runner can open the next offer');
    const ad = h.vendors.get('id:111').anuncios.find(item => item.id === ids[0]);
    assert.deepEqual([ad.vendas, ad.vendas_limite_inferior, ad.vendas_exibicao, ad.data_criacao, ad.media_vendas_mensal, ad.rankable, ad.rank],
        [null, '+25', '+25', '01/02/2025', 5, false, null], '75 old sales cannot replace the new displayed lower bound');
}

async function individualPanelsVerifyEveryCompleteCard() {
    // These titles identify the reported example. All IDs, sellers and measurements are synthetic.
    const titles = [
        'Kit 300 Elástico Reforçado Latex Borracha P/ Dinheiro Nº18',
        '1000 Un Elástico Gominha Silicone 0,9mmx32mm Não...',
        'Elástico de Borracha Premier Amarelo 1kg Pacote C/ 1200 Unid',
        'Elástico Super Amarelo No 18 Com 2200 Un. Mercur 21785'
    ];
    const cards = titles.map((titulo, index) => salesListing('MLB' + (1000099811 + index), {
        titulo, ordem_coleta: index + 1, avant_metrics_version: 3, data_criacao: '01/02/2025',
        vendas: index === 1 ? 0 : 776, media_mensal: index === 1 ? 0 : 25,
        media_mensal_rotulo: 'vendas mensais', rankable: true, status: 'analisado'
    }));
    const visits = [], held = cards[1], sales = [13, 0, 42, 67];
    const shared = require('../static/pesquisa-mercado/shared-collector');
    const create = (pauseOnHeld) => {
        const h = harness(avantFlowPages(), async () => ({ anuncios: copy(cards), reason: 'complete' }));
        withDetailCollector(h, async options => {
            const index = cards.findIndex(card => card.id === options.expectedItem.id);
            assert(index >= 0);
            const card = cards[index];
            assert.equal(options.expectedItem.url, card.url);
            await beginObservedDetail(options);
            assert.equal(options.browser.getURL(), card.url);
            visits.push(card.id);
            if (pauseOnHeld && card === held) {
                await options.onPartial({ reason: 'partial', avantDataPending: true, avantPanelLoading: true,
                    avantDetailProgress: { phase: 'loading', missingFields: ['vendas'] }, anuncios: [] });
                return waitForDetailAbort(options.signal);
            }
            const individual = { ...card, vendas: sales[index], media_mensal: sales[index] === 0 ? 0 : index + 1,
                data_criacao: '04/03/2025', dataCriacaoFonte: 'avantpro_dom_estruturado', avant_detail_observed: true };
            return { reason: 'complete', avantDataLoaded: true, anuncios: [individual] };
        });
        Object.assign(h.runner.collector, { AVANT_METRICS_VERSION: shared.AVANT_METRICS_VERSION,
            hasAvantDetailData: shared.hasAvantDetailData });
        return h;
    };
    let h = create(true);
    try {
        await h.runner.start();
        await untilDetail(() => visits.includes(held.id));
        assert.equal(h.vendors.size, 0, 'the four complete-looking cards cannot publish their storefront');
        await h.runner.stop('paused'); await h.runner.task;
        const paused = h.saved(), savedItems = paused.checkpoint.sellerCollection.result.anuncios;
        assert.deepEqual(visits, cards.slice(0, 2).map(card => card.id));
        assert.equal(savedItems.find(item => item.id === cards[0].id).avant_detail_observed, true);
        for (const item of savedItems.filter(item => item.id !== cards[0].id)) {
            assert.notEqual(item.avant_detail_observed, true, 'an unopened or loading panel cannot confirm an offer');
        }
        h = create(false);
        h.restoreCheckpoint(paused);
        await h.runner.resume(paused.id); await h.runner.task;
        assert.equal(h.saved().status, 'completed');
        assert.deepEqual(visits, [cards[0].id, held.id, ...cards.slice(1).map(card => card.id)],
            'resume reopens the interrupted panel and then visits every remaining offer once');
        const publication = h.vendors.get('id:111').anuncios;
        assert.equal(publication.length, cards.length);
        for (const [index, card] of cards.entries()) {
            const item = publication.find(row => row.id === card.id);
            assert.deepEqual([item.titulo, item.vendas, item.data_criacao, item.avant_detail_observed, item.rankable],
                [card.titulo, sales[index], '04/03/2025', true, true]);
        }
    } finally {
        if (h.runner.task) await h.runner.stop('cancelled');
        await h.runner.task;
    }
}

async function parallelDetailsOnlyRetryMissing() {
    const ids = Array.from({ length: 10 }, (_, index) => `MLB10000004${String(index).padStart(2, '0')}`);
    const listing = ids.map((id, index) => salesListing(id, index === 0 ? { vendas: 0, media_mensal: 0, rankable: true } : {}));
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listing), reason: 'avant_data_incomplete', incomplete: true }),
        { detailRetryDelaysMs: undefined });
    const browsers = parallelDetailBrowsers(h);
    const attempts = new Map(), activeBrowsers = new Set();
    let peak = 0;
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id, attempt = (attempts.get(id) || 0) + 1;
        attempts.set(id, attempt);
        assert(!activeBrowsers.has(options.browser), 'one worker cannot navigate two advertisements at once');
        activeBrowsers.add(options.browser); peak = Math.max(peak, activeBrowsers.size);
        await options.browser.navigate(options.url);
        await detailDelay(2);
        assert.equal(options.browser.getURL(), options.url, 'each concurrent navigation keeps its own document');
        activeBrowsers.delete(options.browser);
        const available = id !== ids[2] && (id !== ids[1] || attempt >= 2);
        return { anuncios: available ? [panelListing(id, { vendas: id === ids[0] ? 0 : 50,
            media_mensal: id === ids[0] ? 0 : 5, rankable: true })] : [] };
    });
    await h.runner.start(); await h.runner.task;
    assert.equal(peak, 8, 'at most eight advertisements are consulted together even when more are pending');
    assert.equal(browsers.length, 8, 'the main browser and seven auxiliary browsers service the entire queue');
    assert.equal(attempts.get(ids[0]), 1, 'the panel confirms zero values once and leaves the retry queue');
    assert.equal(attempts.get(ids[1]), 2, 'a recovered advertisement leaves all later retry rounds');
    assert.equal(attempts.get(ids[2]), 3, 'only a still missing advertisement reaches the third consultation');
    for (const id of ids.slice(3)) assert.equal(attempts.get(id), 1);
    assert.equal(h.vendors.get('id:111').anuncios.length, listing.length);
    assert.equal(h.saved().status, 'completed_partial');
    assert(h.events.some(event => /Reconsultando apenas falhas temporarias.*consultados: [01] de 1 nesta tentativa/.test(event.job.progress.detail)),
        'retry progress describes only the remaining advertisements');
    assert(browsers.slice(1).every(browser => browser.finishes.includes('completed_partial')));
}

async function completeCardRemainsPendingWithoutPanel() {
    const [enrichmentId, pendingId] = ['MLB1000000461', 'MLB1000000462'];
    const listings = [
        salesListing(enrichmentId, { avant_metrics_version: 3, vendas: 188, media_mensal: 5,
            media_mensal_rotulo: 'ritmo atual', rankable: true }),
        salesListing(pendingId)
    ];
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listings), reason: 'avant_data_incomplete', incomplete: true }),
        { detailRetryDelaysMs: undefined });
    parallelDetailBrowsers(h);
    const attempts = [];
    withDetailCollector(h, async ({ expectedItem }) => {
        attempts.push(expectedItem.id);
        return { reason: 'timeout', anuncios: [] };
    });
    h.runner.collector.AVANT_METRICS_VERSION = 3;

    await h.runner.start(); await h.runner.task;

    assert.equal(attempts.filter(id => id === enrichmentId).length, 3);
    assert.equal(attempts.filter(id => id === pendingId).length, 3);
    const published = h.vendors.get('id:111').anuncios.find(item => item.id === enrichmentId);
    assert.equal(published.rankable, false);
    assert.equal(published.media_vendas_mensal, null);
}

async function stalledAvantPanelRemainsPendingAndRetryable() {
    const [stalledId, recoveredId] = ['MLB1000000471', 'MLB1000000472'];
    const listings = [salesListing(stalledId), salesListing(recoveredId)];
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listings), reason: 'avant_data_incomplete', incomplete: true }),
        { detailRetryDelaysMs: undefined });
    const attempts = new Map();
    withDetailCollector(h, async ({ expectedItem }) => {
        const id = expectedItem.id;
        const attempt = (attempts.get(id) || 0) + 1;
        attempts.set(id, attempt);
        if (id === recoveredId && attempt === 2) {
            return { reason: 'complete', anuncios: [panelListing(id, { avant_metrics_version: 3,
                avant_detail_observed: true, vendas: 188, media_mensal: 5, rankable: true })] };
        }
        return { reason: 'timeout', avantPanelLoading: true, anuncios: [panelListing(id, { avant_metrics_version: 3 })] };
    });
    h.runner.collector.AVANT_METRICS_VERSION = 3;

    await h.runner.start(); await h.runner.task;

    assert.equal(attempts.get(stalledId), 3, 'a stalled panel remains eligible for transient retries');
    assert.equal(attempts.get(recoveredId), 2, 'a successful retry leaves the queue');
    const published = new Map(h.vendors.get('id:111').anuncios.map(item => [item.id, item]));
    assert.equal(published.get(stalledId).rankable, false);
    assert.match(published.get(stalledId).erro, /painel do Avant Pro ainda estava carregando/);
    assert.equal(published.get(recoveredId).rankable, true);
    assert.equal(published.get(recoveredId).erro, '');
    assert(h.events.some(event => /painel do Avant ainda carregando ao encerrar a consulta: [12]/.test(event.job.progress.detail)));
}

async function parallelDetailsPauseKeepsOutOfOrderAttempts() {
    const ids = Array.from({ length: 6 }, (_, index) => `MLB10000005${String(index).padStart(2, '0')}`);
    const listing = ids.map(id => salesListing(id)), releases = [], firstCalls = [];
    const create = () => harness(avantFlowPages(), async () => ({ anuncios: copy(listing), reason: 'avant_data_incomplete', incomplete: true }));
    const h = create(); parallelDetailBrowsers(h);
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id;
        firstCalls.push(id);
        await options.browser.navigate(options.url);
        if (id === ids[1]) return { anuncios: [] };
        if (id === ids[2]) return { anuncios: [panelListing(id, { vendas: 20, media_mensal: 2, rankable: true })] };
        // Deliberately ignore abort to prove late callbacks cannot mutate state.
        await new Promise(resolve => releases.push(resolve));
        const late = { anuncios: [panelListing(id, { vendas: 999, media_mensal: 99, rankable: true })] };
        options.onPartial(late);
        return late;
    });
    await h.runner.start();
    await untilDetail(() => {
        const collection = h.saved().checkpoint.sellerCollection;
        return collection && collection.completedIndices?.includes(1) && collection.result.anuncios[2].rankable;
    });
    await h.runner.stop('paused'); await h.runner.task;
    const paused = h.saved(), privateCollection = copy(paused.checkpoint.sellerCollection);
    assert.equal(privateCollection.index, 0, 'the contiguous cursor never jumps past the first interrupted detail');
    assert(privateCollection.completedIndices.includes(1), 'a completed but unavailable consultation is persisted outside the cursor');
    releases.forEach(release => release());
    await detailDelay(2);
    assert.deepEqual(h.saved().checkpoint.sellerCollection, privateCollection, 'late workers cannot change a paused checkpoint');
    const restarted = create(), resumedCalls = [];
    restarted.restoreCheckpoint(paused); parallelDetailBrowsers(restarted);
    withDetailCollector(restarted, async options => {
        resumedCalls.push(options.expectedItem.id);
        return { anuncios: [panelListing(options.expectedItem.id, { vendas: 30, media_mensal: 3, rankable: true })] };
    });
    await restarted.runner.resume('run-1'); await restarted.runner.task;
    assert(!resumedCalls.includes(ids[1]), 'an unsuccessful detail already attempted in this round is not repeated on resume');
    assert(!resumedCalls.includes(ids[2]), 'a detail completed out of order is not repeated on resume');
    assert.deepEqual([...resumedCalls].sort(), [ids[0], ...ids.slice(3)].sort());
    assert.equal(restarted.vendors.get('id:111').anuncios.find(item => item.id === ids[2]).vendas, 20);
}

async function parallelDetailsLoginUsesBlockedBrowser() {
    const ids = Array.from({ length: 9 }, (_, index) => `MLB10000006${String(index).padStart(2, '0')}`);
    const h = harness(avantFlowPages(), async () => ({ anuncios: ids.map(id => salesListing(id)), incomplete: true }));
    const browsers = parallelDetailBrowsers(h), authBrowsers = [];
    const factory = h.runner.createDetailBrowser;
    h.runner.createDetailBrowser = index => {
        const browser = factory(index);
        browser.ensureAvantSession = async () => { authBrowsers.push(browser); return { authenticated: false, attempted: true }; };
        return browser;
    };
    const calls = [];
    withDetailCollector(h, async options => {
        calls.push(options.expectedItem.id);
        await options.browser.navigate(options.url);
        if (options.expectedItem.id === ids[1]) {
            await detailDelay(1);
            return { authRequired: true, reason: 'avant_login_required', anuncios: [] };
        }
        return waitForDetailAbort(options.signal);
    });
    await h.runner.start(); await h.runner.task;
    assert.equal(h.saved().status, 'waiting_login');
    assert.equal(h.runner.loginBrowser, browsers[1], 'show-browser can select the worker which needs authentication');
    assert.deepEqual(authBrowsers, [browsers[1]], 'Avant recovery is attempted only inside the blocked worker');
    assert.equal(calls.length, 8, 'the ninth advertisement stays queued when login is required');
    assert.equal(h.saved().checkpoint.sellerCollection.index, 0);
    assert(browsers.slice(1).every(browser => browser.stops >= 1), 'login stops every sibling browser');
    assert.equal(h.vendors.size, 0, 'an interrupted seller cannot publish a premature result');
}

async function parallelDetailTimeoutOnlyStopsItsBrowser() {
    const ids = Array.from({ length: 6 }, (_, index) => `MLB10000007${String(index).padStart(2, '0')}`);
    const h = harness(avantFlowPages(), async () => ({ anuncios: ids.map(id => salesListing(id)), incomplete: true }), { detailTimeoutMs: 15 });
    const browsers = parallelDetailBrowsers(h), calls = [];
    withDetailCollector(h, async options => {
        calls.push(options.expectedItem.id);
        await options.browser.navigate(options.url);
        if (options.expectedItem.id === ids[0]) return waitForDetailAbort(options.signal);
        await detailDelay(1);
        return { anuncios: [panelListing(options.expectedItem.id, { vendas: 60, media_mensal: 6, rankable: true })] };
    });
    await h.runner.start(); await h.runner.task;
    assert.equal(calls.length, 6, 'a timed-out consultation does not prevent the remaining advertisements');
    assert.equal(h.stopped(), 1, 'only the timed-out main browser is stopped');
    assert(browsers.slice(1).every(browser => browser.stops === 0), 'healthy concurrent browsers keep running');
    const ads = h.vendors.get('id:111').anuncios;
    assert.equal(ads.filter(item => item.rankable).length, 5);
    assert.equal(h.saved().status, 'completed_partial');
}


function unprovedCatalogListing(id, metrics = {}) {
    return salesListing(id, { url: `${base}/fixture/p/MLB9999999?wid=${id}`, catalogo: true, avant_metrics_version: 3,
        vendas: 100, media_mensal: 5, data_criacao: '01/01/2020', vendas_rotulo: 'vendidos',
        dataCriacaoFonte: 'avantpro_dom_estruturado', status: 'catalogo_sem_evidencia_vendedor',
        ...metrics });
}

async function catalogDetailsAreConsultedOnceWithoutInventingRank() {
    const listing = Array.from({ length: 48 }, (_, index) => unprovedCatalogListing('MLB' + (1000000800 + index)));
    const calls = [], delays = [];
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listing), incomplete: true, reason: 'avant_data_incomplete' }),
        { detailRetryDelaysMs: undefined, wait: async ms => { if (ms >= 5000) delays.push(ms); } });
    parallelDetailBrowsers(h);
    withDetailCollector(h, async options => {
        calls.push(options.expectedItem.id);
        await options.browser.navigate(options.url);
        return { anuncios: [unprovedCatalogListing(options.expectedItem.id)], reason: 'avant_data_incomplete', incomplete: true };
    });
    await h.runner.start(); await h.runner.task;
    assert.equal(calls.length, 48, '48 catalog cards receive one individual detail consultation, never 144 repeated visits');
    assert.equal(new Set(calls).size, 48, 'every incomplete catalog card still receives its first individual consultation');
    assert.deepEqual(delays, [], 'terminal catalog evidence does not schedule automatic backoff rounds');
    const publication = h.vendors.get('id:111');
    assert.equal(publication.anuncios.length, 48);
    assert(publication.anuncios.every(item => item.vendas == null && item.media_mensal == null), 'catalog aggregates cannot be attributed to the seller');
    assert(publication.anuncios.every(item => item.rankable === false && item.rank === null), 'aggregate catalog metrics cannot become seller rankings');
    assert.equal(h.saved().status, 'completed_partial');
    assert(h.events.some(event => /consultados: 48 de 48 nesta tentativa; validados: 0; pendentes: 48; sem reconsulta automatica: 48/.test(event.job.progress.detail)),
        'progress separates completed consultations, validated advertisements and items that cannot be automatically retried');
    assert(h.events.every(event => !JSON.stringify(event).includes('detailRetryState')), 'private retry decisions stay outside renderer progress events');
}

async function mixedDetailsOnlyRetryTransientFailures() {
    const ids = Array.from({ length: 6 }, (_, index) => 'MLB' + (1000000900 + index));
    const listing = [unprovedCatalogListing(ids[0]), salesListing(ids[1]), salesListing(ids[2]), salesListing(ids[3]),
        salesListing(ids[4], { vendas: 0, media_mensal: 0, rankable: true }), unprovedCatalogListing(ids[5])];
    const calls = [], attempts = new Map(), delays = [];
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listing), incomplete: true, reason: 'avant_data_incomplete' }),
        { detailRetryDelaysMs: undefined, wait: async ms => { if (ms >= 5000) delays.push(ms); } });
    parallelDetailBrowsers(h);
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id;
        calls.push(id); attempts.set(id, (attempts.get(id) || 0) + 1);
        await options.browser.navigate(options.url);
        if (id === ids[0]) return { anuncios: [unprovedCatalogListing(id)], reason: 'avant_data_incomplete' };
        if (id === ids[1]) return { anuncios: [panelListing(id, { seller_id: '222', seller_perfil_url: `${base}/perfil/222`,
            seller_confirmed: true, vendas: 999, media_mensal: 999, rankable: true, status: 'analisado' })], reason: 'complete' };
        if (id === ids[2]) return { anuncios: [], reason: 'no_listings_detected' };
        if (id === ids[5]) return { anuncios: [unprovedCatalogListing(id, { vendas_rotulo: 'vendas do anuncio', avant_seller_id: '111',
            avant_detail_observed: true, rankable: true, status: 'analisado' })], reason: 'complete' };
        return { anuncios: [panelListing(id, { vendas: 20, media_mensal: 2, rankable: true, status: 'analisado' })], reason: 'complete' };
    });
    await h.runner.start(); await h.runner.task;
    assert.deepEqual(ids.map(id => attempts.get(id) || 0), [1, 1, 3, 1, 1, 1],
        'catalog and conflicting sellers stop after one final detail; only the empty response retries three times');
    assert.deepEqual(delays, [5000, 15000]);
    const ads = new Map(h.vendors.get('id:111').anuncios.map(item => [item.id, item]));
    assert.equal(ads.get(ids[0]).rankable, false);
    assert.equal(ads.get(ids[1]).vendas, null, 'another seller cannot overwrite the original advertisement');
    assert.equal(ads.get(ids[1]).rankable, false);
    assert.equal(ads.get(ids[5]).rankable, true, 'an individual detail may establish evidence that was missing from its catalog card');
    assert(h.events.some(event => /Reconsultando apenas falhas temporarias.*consultados: [01] de 1 nesta tentativa/.test(event.job.progress.detail)),
        'later progress counts only the transient failure');
}

async function missingAvantEvidenceRemainsRetryable() {
    const variants = [
        { name: 'catalog without widget', metrics: { vendas: null, media_mensal: null, data_criacao: '',
            vendasFonte: '', media_mensal_fonte: '', dataCriacaoFonte: '' } },
        { name: 'catalog with only sales', metrics: { vendas: 100, media_mensal: null, data_criacao: '',
            media_mensal_fonte: '', dataCriacaoFonte: '' } },
        { name: 'catalog with unproven metric source', metrics: { vendasFonte: '', media_mensal_fonte: '', dataCriacaoFonte: '' } },
        { name: 'unconfirmed seller without widget', metrics: { catalogo: false, status: 'vendedor_nao_confirmado',
            seller_id: '', seller_perfil_url: '', seller_confirmed: false, vendas: null, media_mensal: null,
            data_criacao: '', vendasFonte: '', media_mensal_fonte: '', dataCriacaoFonte: '' } },
        { name: 'missing identity without explicit contradiction', metrics: { catalogo: false, status: 'sem_dados_avant',
            seller_id: '', seller_perfil_url: '', seller_confirmed: true, vendas: null, media_mensal: null,
            data_criacao: '', vendasFonte: '', media_mensal_fonte: '', dataCriacaoFonte: '' } },
        { name: 'unreadable seller profile without metrics', metrics: { catalogo: false, status: 'vendedor_nao_confirmado',
            seller_id: '', seller_perfil_url: `${base}/perfil/bad%ZZ`, seller_confirmed: false, vendas: null, media_mensal: null,
            data_criacao: '', vendasFonte: '', media_mensal_fonte: '', dataCriacaoFonte: '' } },
        { name: 'matching numeric seller with another profile alias', metrics: { catalogo: false, status: 'sem_dados_avant',
            seller_id: '111', seller_perfil_url: `${base}/perfil/store-brand-alias`, seller_confirmed: true, vendas: null,
            media_mensal: null, data_criacao: '', vendasFonte: '', media_mensal_fonte: '', dataCriacaoFonte: '' } }
    ];
    for (const variant of variants) {
        const id = 'MLB1000001301', delays = [];
        const h = harness(avantFlowPages(), async () => ({ anuncios: [unprovedCatalogListing(id)], incomplete: true,
            reason: 'avant_data_incomplete' }), { detailRetryDelaysMs: undefined,
            wait: async ms => { if (ms >= 5000) delays.push(ms); } });
        let attempts = 0;
        withDetailCollector(h, async () => ++attempts === 1
            ? { anuncios: [unprovedCatalogListing(id, variant.metrics)], reason: 'avant_data_incomplete', incomplete: true }
            : { anuncios: [unprovedCatalogListing(id, { vendas_rotulo: 'vendas do anuncio', avant_seller_id: '111',
                avant_detail_observed: true, rankable: true, status: 'analisado' })], reason: 'complete' });
        await h.runner.start(); await h.runner.task;
        assert.equal(attempts, 2, `${variant.name} cannot permanently reject a detail before Avant evidence is available`);
        assert.deepEqual(delays, [5000]);
        assert.equal(h.vendors.get('id:111').anuncios[0].rankable, true, `${variant.name} can recover from a later full observation`);
        assert.equal(h.saved().status, 'completed');
    }
}

async function explicitSellerConflictsStopWithoutMetrics() {
    const variants = [
        { seller_id: '222', seller_perfil_url: '', seller_confirmed: true },
        { seller_id: '222', seller_perfil_url: `${base}/perfil/bad%ZZ`, seller_confirmed: true },
        { avant_seller_id: '222', seller_confirmed: true },
        { seller_id: '', seller_perfil_url: `${base}/perfil/another-seller`, seller_confirmed: false },
        { seller_id: '111', seller_perfil_url: `${base}/pagina/foreign?seller_id=111`, seller_confirmed: false },
        { seller_identity_conflict: true, seller_confirmed: false }
    ];
    for (const identity of variants) {
        const id = 'MLB1000001302', delays = [];
        const pages = avantFlowPages();
        if (identity.seller_perfil_url?.includes('/pagina/')) {
            const owner = { ...seller('111'), perfilUrl: `${base}/pagina/expected` };
            pages[`${base}/product-a`] = owner;
            pages[owner.perfilUrl] = owner;
            pages[owner.allAdsUrl] = owner;
        }
        const h = harness(pages, async () => ({ anuncios: [salesListing(id)], incomplete: true,
            reason: 'avant_data_incomplete' }), { detailRetryDelaysMs: undefined,
            wait: async ms => { if (ms >= 5000) delays.push(ms); } });
        let attempts = 0;
        withDetailCollector(h, async () => {
            attempts += 1;
            return { anuncios: [salesListing(id, { ...identity, status: 'vendedor_nao_confirmado',
                vendasFonte: '', media_mensal_fonte: '', titulo: 'Foreign seller title' })], reason: 'avant_data_incomplete' };
        });
        await h.runner.start(); await h.runner.task;
        assert.equal(attempts, 1, 'an explicit seller contradiction stops repeated consultations even before metrics arrive');
        assert.deepEqual(delays, []);
        const ad = h.vendors.get('id:111').anuncios[0];
        assert.equal(ad.vendas, null);
        assert.notEqual(ad.titulo, 'Foreign seller title', 'conflicting seller evidence never merges into the expected offer');
        assert.equal(ad.rankable, false);
        assert.equal(h.saved().status, 'completed_partial');
    }
}

async function terminalDetailDecisionsSurviveRestartPublicationAndNewGeneration() {
    const blockedId = 'MLB1000001001', interruptedId = 'MLB1000001002';
    const listing = [unprovedCatalogListing(blockedId), salesListing(interruptedId)];
    const create = () => {
        const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listing), incomplete: true, reason: 'avant_data_incomplete' }),
            { detailRetryDelaysMs: undefined });
        const api = h.runner.api;
        h.runner.api = async (method, path, body) => {
            if (method === 'GET' && path.endsWith('/vendedores')) return { items: [...h.vendors.values()].map(value => ({
                ...copy(value.seller), seller_key: value.seller.key, pending: value.anuncios.filter(item => item.rankable !== true).length
            })) };
            if (method === 'GET' && path.includes('/ranking?')) {
                const query = new URL(path, base).searchParams;
                const ads = h.vendors.get(query.get('seller_key'))?.anuncios || [];
                const offset = Number(query.get('offset'));
                return { items: copy(ads.slice(offset, offset + 100)), total: ads.length, revision: 1 };
            }
            return api(method, path, body);
        };
        return h;
    };
    const h = create(), calls = [];
    let entered;
    const interrupted = new Promise(resolve => { entered = resolve; });
    withDetailCollector(h, async options => {
        const id = options.expectedItem.id; calls.push(id);
        await options.browser.navigate(options.url);
        if (id === blockedId) return { anuncios: [unprovedCatalogListing(id)], reason: 'avant_data_incomplete' };
        entered(); return waitForDetailAbort(options.signal);
    });
    await h.runner.start(); await interrupted;
    await h.runner.stop('paused'); await h.runner.task;
    assert.deepEqual(calls, [blockedId, interruptedId]);
    const restarted = create(), resumedCalls = [];
    restarted.restoreCheckpoint(h.saved());
    withDetailCollector(restarted, async options => {
        resumedCalls.push(options.expectedItem.id);
        return { anuncios: [panelListing(options.expectedItem.id, { vendas: 20, media_mensal: 2, rankable: true, status: 'analisado' })], reason: 'complete' };
    });
    await restarted.runner.resume('run-1'); await restarted.runner.task;
    assert.deepEqual(resumedCalls, [interruptedId], 'restart does not consult a catalog whose final detail was already rejected in this generation');
    assert.equal(restarted.saved().status, 'completed_partial');
    const publication = restarted.vendors.get('id:111');
    const normalized = publication.anuncios.map(item => item.id === blockedId ? { ...item, status: 'pending', rankable: false,
        erro: 'Dados pendentes', seller_confirmed: undefined, vendas_rotulo: '' } : item);
    const savedSeller = { ...publication.seller, seller_key: 'id:111', pending: 1 };
    const published = create(), publishedCalls = [];
    historicResearch(published, [savedSeller], new Map([['id:111', normalized]]));
    published.restoreCheckpoint({ ...restarted.saved(), status: 'paused' });
    withDetailCollector(published, async options => {
        publishedCalls.push(options.expectedItem.id);
        return { anuncios: [unprovedCatalogListing(options.expectedItem.id)], reason: 'avant_data_incomplete' };
    });
    await published.runner.resume('run-1'); await published.runner.task;
    assert.deepEqual(publishedCalls, [], 'publication that normalizes ad status to pending cannot erase the saved retry decision');
    assert.equal(published.saved().checkpoint.salesRecoveryPending, true, 'a skipped automatic retry remains visibly pending');
    const priorGeneration = published.saved().generation || 0;
    await published.runner.recoverIncomplete('run-1', published.saved().revision); await published.runner.task;
    assert.equal(published.saved().generation, priorGeneration + 1);
    assert.deepEqual(publishedCalls, [blockedId], 'an explicit recovery generation permits one fresh individual consultation');
    assert.equal(published.vendors.get('id:111').anuncios.find(item => item.id === blockedId).rankable, false,
        'fresh manual consultation still cannot promote catalog totals without seller-specific proof');
}


async function newGenerationReopensInterruptedExhaustedCollection() {
    const completeId = 'MLB1000001201', blockedId = 'MLB1000001202';
    const listing = [salesListing(completeId, { vendas: 0, media_mensal: 0, rankable: true }), unprovedCatalogListing(blockedId)];
    const h = harness(avantFlowPages(), async () => ({ anuncios: copy(listing), incomplete: true, reason: 'avant_data_incomplete' }),
        { detailRetryDelaysMs: undefined });
    const api = h.runner.api, calls = [];
    let failPublication = true;
    h.runner.api = async (method, path, body) => {
        if (method === 'PUT' && !body.individual && path.includes('/vendedores/') && failPublication) {
            failPublication = false;
            throw new Error('Fixture publication temporarily unavailable');
        }
        return api(method, path, body);
    };
    withDetailCollector(h, async options => {
        calls.push(options.expectedItem.id);
        if (options.expectedItem.id === completeId) return { anuncios: [panelListing(completeId,
            { vendas: 0, media_mensal: 0, rankable: true })], reason: 'complete' };
        return { anuncios: [unprovedCatalogListing(options.expectedItem.id)], reason: 'avant_data_incomplete' };
    });
    await h.runner.start(); await h.runner.task;
    assert.deepEqual(calls, [completeId, blockedId]);
    assert.equal(h.vendors.size, 0, 'failed publication retains an unpublished seller collection');
    assert.equal(h.saved().status, 'completed_partial');
    const exhausted = h.saved();
    assert(exhausted.checkpoint.sellerCollection, 'the complete-but-unpublished detail cursor survives publication failure');
    exhausted.checkpoint.sellerCollection.index = listing.length;
    exhausted.checkpoint.sellerCollection.detailRound = 2;
    h.restoreCheckpoint(exhausted);
    await h.runner.recoverIncomplete('run-1', h.saved().revision); await h.runner.task;
    assert.deepEqual(calls, [completeId, blockedId, blockedId], 'manual generation resets an old exhausted cursor while keeping completed advertisements excluded');
    const publication = h.vendors.get('id:111');
    assert(publication, 'the recovered unpublished seller can now publish its preserved collection');
    assert.equal(publication.anuncios.length, listing.length);
    assert.equal(publication.anuncios.find(item => item.id === completeId).rankable, true);
    assert.equal(publication.anuncios.find(item => item.id === blockedId).rankable, false);
}

async function oldSellerBlocksRecheckOnlyPendingDirectOffers() {
    const ids = Array.from({ length: 7 }, (_, i) => 'MLB' + (1000001420 + i));
    const sellerKey = 'id:111', owner = { ...seller('111'), id: '111', seller_key: sellerKey };
    const oldAds = [
        salesListing(ids[0]), salesListing(ids[1]), unprovedCatalogListing(ids[2]),
        salesListing(ids[3], { avant_seller_id: '222' }), salesListing(ids[4], { url: salesListing(ids[0]).url }),
        panelListing(ids[5], { vendas: 99, media_mensal: 3, rankable: true }), salesListing(ids[6])
    ];
    const h = harness(avantFlowPages());
    historicResearch(h, [owner], new Map([[sellerKey, oldAds]]));
    const saved = h.saved();
    saved.checkpoint.salesRecoverySellerKeys = [sellerKey];
    saved.checkpoint.detailRetryState = { version: 1, generation: 0,
        blocked: Object.fromEntries(ids.slice(0, 6).map(id => [JSON.stringify([sellerKey, 'id:' + id]), 'seller_not_confirmed'])) };
    h.restoreCheckpoint(saved);
    let beforePublication;
    const api = h.runner.api;
    h.runner.api = (method, path, body) => {
        if (method === 'PUT' && path.includes('/vendedores/')) beforePublication = h.saved();
        return api(method, path, body);
    };
    const calls = [];
    withDetailCollector(h, async ({ expectedItem: { id } }) => {
        calls.push(id);
        return { anuncios: [panelListing(id, { vendas: 31, media_mensal: 2, rankable: id === ids[0],
            seller_confirmed: id === ids[0], status: id === ids[0] ? 'analisado' : 'vendedor_nao_confirmado' })] };
    });
    await h.runner.resume(saved.id); await h.runner.task;
    assert.deepEqual(calls, [ids[0], ids[1], ids[6]], 'reopen eligible legacy decisions and the pending ad without prior individual proof');
    const ads = h.vendors.get(sellerKey).anuncios;
    assert.equal(ads.find(ad => ad.id === ids[0]).rankable, true);
    assert.equal(ads.find(ad => ad.id === ids[1]).rankable, false);
    assert.equal(ads.find(ad => ad.id === ids[5]).vendas, 99);
    assert.equal(ads.length, oldAds.length);
    const interrupted = harness(avantFlowPages());
    historicResearch(interrupted, [owner], new Map([[sellerKey, oldAds]]));
    interrupted.restoreCheckpoint({ ...beforePublication, status: 'paused' });
    const repeated = [];
    withDetailCollector(interrupted, async ({ expectedItem }) => { repeated.push(expectedItem.id); return { anuncios: [] }; });
    await interrupted.runner.resume(saved.id); await interrupted.runner.task;
    assert.deepEqual(repeated, [], 'an interrupted publication resumes without consulting any offer twice');
    assert.equal(interrupted.vendors.get(sellerKey).anuncios.find(ad => ad.id === ids[0]).rankable, true);
    const next = harness(avantFlowPages());
    historicResearch(next, [owner], new Map([[sellerKey, ads]]));
    const checkpoint = h.saved();
    checkpoint.checkpoint.salesRecoverySellerKeys = [sellerKey];
    next.restoreCheckpoint({ ...checkpoint, status: 'paused' });
    const afterRestart = [];
    withDetailCollector(next, async ({ expectedItem }) => { afterRestart.push(expectedItem.id); return { anuncios: [] }; });
    await next.runner.resume(saved.id); await next.runner.task;
    assert.deepEqual(afterRestart, [], 'the revised seller check survives process restart even after inconclusive evidence');
}

async function partialAndTimedOutCatalogEvidenceCanStillRecover() {
    for (const mode of ['elapsed-timeout', 'timeout-result', 'partial-result', 'page-changed', 'foreign-item-result']) {
        const id = 'MLB1000001101', attempts = [], delays = [];
        const h = harness(avantFlowPages(), async () => ({ anuncios: [salesListing(id)], incomplete: true, reason: 'avant_data_incomplete' }),
            { detailTimeoutMs: 20, detailRetryDelaysMs: undefined, wait: async ms => { if (ms >= 5000) delays.push(ms); } });
        withDetailCollector(h, async options => {
            attempts.push(options.expectedItem.id);
            await beginObservedDetail(options);
            if (attempts.length === 1) {
                const partial = { anuncios: [unprovedCatalogListing(mode === 'foreign-item-result' ? 'MLB9999999999' : id)], incomplete: true,
                    reason: mode === 'timeout-result' ? 'timeout' : mode === 'page-changed' ? 'page_changed' : mode === 'foreign-item-result' ? 'avant_data_incomplete' : 'partial' };
                if (mode === 'elapsed-timeout') { options.onPartial(partial); return waitForDetailAbort(options.signal); }
                return partial;
            }
            return { anuncios: [unprovedCatalogListing(id, { vendas_rotulo: 'vendas do anuncio', avant_seller_id: '111',
                avant_detail_observed: true, rankable: true, status: 'analisado' })], reason: 'complete' };
        });
        await h.runner.start(); await h.runner.task;
        assert.equal(attempts.length, 2, `${mode} cannot establish a permanent catalog rejection`);
        assert.deepEqual(delays, [5000]);
        assert.equal(h.vendors.get('id:111').anuncios[0].rankable, true, `${mode} can recover on a later final detail`);
    }
    const id = 'MLB1000001102';
    const login = harness(avantFlowPages(), async () => ({ anuncios: [salesListing(id)], incomplete: true, reason: 'avant_data_incomplete' }),
        { detailRetryDelaysMs: undefined });
    let loginAttempts = 0;
    withDetailCollector(login, async () => ++loginAttempts === 1
        ? { authRequired: true, reason: 'avant_login_required', anuncios: [unprovedCatalogListing(id)] }
        : { reason: 'complete', anuncios: [panelListing(id, { vendas: 10, media_mensal: 1, rankable: true })] });
    await login.runner.start(); await login.runner.task;
    assert.equal(login.saved().status, 'waiting_login');
    await login.runner.resume('run-1'); await login.runner.task;
    assert.equal(loginAttempts, 2, 'login cannot persist a terminal catalog rejection from an unauthenticated response');
    assert.equal(login.vendors.get('id:111').anuncios[0].rankable, true);
}

async function manualChromeOpenPausesWithoutLosingScope() {
    const category = { key: 'fixture', nome: 'Fixture', url: 'https://lista.mercadolivre.com.br/fixture/' };
    const h = harness({ [category.url]: { empty: true } });
    h.runner.browser.prepare = async () => {
        throw Object.assign(new Error('profile in use'), { code: 'research_chrome_manual_open' });
    };
    await h.runner.start(category);
    await h.runner.task;
    assert.equal(h.saved().status, 'paused');
    assert.match(h.saved().message, /Feche.*Chrome.*Retomar/);
    assert.deepEqual(h.saved().checkpoint.scope.category, category);
    assert.deepEqual(h.visited, [], 'collection must not navigate while manual login owns the profile');
    h.runner.browser.prepare = async () => {};
    await h.runner.resume(h.saved().id);
    await h.runner.task;
    assert.equal(h.saved().status, 'completed');
    assert.deepEqual(h.visited, [category.url]);
}

(async () => {
    await savedCategoryRanksEachOfferBeforeTheStoreAndContinuesToBatteries();
    await internationalSeedsDoNotExcludeUnprovenSellers();
    await confirmedForeignCountryRequiresTheSameSellerAtEachStep();
    await confirmedForeignSellerInDetailStopsOnlyItsOwnWork();
    await internationalDetailKeepsOtherOffersAndTheResumeCursor();
    await nextDetailBatchWaitsForEveryOpenPanel();
    await automaticDetailRetryKeepsTheOtherOffersOpen();
    await tabCleanupPausesCategoryPaginationUntilResume();
    await exhaustedAvantOfferStaysPendingAfterResume();
    await confirmedLowerBoundReplacesAnEarlierExactCount();
    await manualChromeOpenPausesWithoutLosingScope();
    await catalogDetailsAreConsultedOnceWithoutInventingRank();
    await mixedDetailsOnlyRetryTransientFailures();
    await missingAvantEvidenceRemainsRetryable();
    await explicitSellerConflictsStopWithoutMetrics();
    await terminalDetailDecisionsSurviveRestartPublicationAndNewGeneration();
    await oldSellerBlocksRecheckOnlyPendingDirectOffers();
    await newGenerationReopensInterruptedExhaustedCollection();
    await partialAndTimedOutCatalogEvidenceCanStillRecover();
    await parallelDetailsOnlyRetryMissing();
    await completeCardRemainsPendingWithoutPanel();
    await stalledAvantPanelRemainsPendingAndRetryable();
    await parallelDetailsPauseKeepsOutOfOrderAttempts();
    await parallelDetailsLoginUsesBlockedBrowser();
    await parallelDetailTimeoutOnlyStopsItsBrowser();
    await refrigerationRecoveryContinuesAfterMissingDepartmentFilters();
    await agriculturalRecoveryContinuesAfterDepartmentMismatch();
    await lateCategoryFiltersAndSharedFailure();
    await recoverOnlyIncompleteAndFailedSeeds();
    await pauseAndResumeIncompleteRecovery();
    await recoveryPreservesInterruptedSellerCollection();
    await legacyIncompleteCategoryIdentity();
    await categoryAndSellerFlow(); await pauseAndResume(); await waitingLoginAndRetries(); await recoveredJob(); await landingAndJavaScriptPagination(); await atomicPublicationRecovery();
    await selectedCategoryScope(); await categoryRedirectScope(); await startDoesNotResumeAnotherScope();
    await categoryNavigationSettles();
    await officialTaxonomyScope();
    await motorcycleChassisHandles();
    await publishedSkateBrakeListingReachesItsSeller();
    await publishedHuntingPartsListingUsesTheExactCategory();
    await deniedCategoryListingDistinguishesLoginFromAnAccessDenial();
    await leafAccessDenialPersistsBeforeOpeningTheNextCategory();
    await visibleResumePreservesTheAutomotiveCategoryCursor();
    await resumeHeavyVehicleHeatersFromHomeDenial();
    await recoveredCategoryListingIsRevalidatedBeforeReuse();
    await categoryEntryFailureTriesAnIndependentOfficialRoute();
    await gateAutomationParts();
    await nauticalOfficialNavigation();
    await officialDirectoryAndRescueSettles();
    await progressWarningAndRestart();
    await pauseDuringPublication();
    await automaticAvantLoginAndFreshDocument();
    await automaticAvantDocumentReloadRecovery();
    await discoveryDoesNotRequireAvantControls();
    await automaticAvantRecoveryDuringCollection();
    await automaticAvantFailuresPreserveProgress();
    await mlChallengesNeverTriggerAvantLogin();
    await automaticAvantAbortAndOwnership();
    await automaticAvantLoginForSellerNames();
    await individualPanelsVerifyEveryCompleteCard();
    await automaticMissingDetailsRetryUntilComplete();
    await automaticMissingDetailsKeepEvidenceAndStopAtLimit();
    await automaticMissingDetailsPauseDuringBackoff();
    await automaticMissingDetailsPauseDuringLaterRound();
    await automaticMissingDetailsLoginPreservesRetryRound();
    await completeSalesAndMonthlyDetails();
    await detailTimeoutPreservesPartialAndContinues();
    await detailNavigationDoesNotConsumeCollectionBudget();
    await loadingOfferKeepsItsTabAndCursor();
    await detailOwnTimeoutKeepsObservedMetricsWithoutCatalogRank();
    await timedOutLatestPartialRespectsIdentityAndTerminalVetoes();
    await pauseAfterPartialPreservesOriginalAndCursor();
    await loginAfterPartialKeepsTheDetailPending();
    await terminalInvalidResultCannotMergeEarlierAnnouncements();
    await navigationTimeoutIsBoundedAndClearsOldPartial();
    await pauseAndResumeSalesDetails();
    await salesDetailLoginKeepsCursor();
    await legacySalesRecoveryKeepsAllSavedPages();
    await legacyUnavailableSellerPreservesAdsAndContinues();
    await reprocessPublishedAvantMetrics();
    await legacyPartialSalesRequireTheirOwnProvenance();
    await freshCompleteDetailReplacesUnconfirmedOptionalMetrics();
    await retryPublishedPendingAfterVersionTwo();
    await interruptedPublishedRoundKeepsItsDetailCursor();
    await failedSavedProfileRetriesOnNextRound();
    await recoveryPreservesRealCategoryWarnings();
    await publishedRecoveryWaitsForUnpublishedDetailCheckpoint();
    await interruptedUnpublishedSellerFailurePreservesItsCheckpoint();
    console.log('Pesquisa de Mercado runner: official taxonomy, categories, dedup, background, pause, recovery, progress warnings and retries OK');
})().catch(err => { console.error(err); process.exitCode = 1; });
