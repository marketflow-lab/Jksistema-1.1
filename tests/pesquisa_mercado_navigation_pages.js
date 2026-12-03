'use strict';
const assert = require('assert/strict');
const { normalizeCategory, PesquisaMercadoRunner } = require('../electron_app/main/modules/pesquisa-mercado-runner');
const { OfficialCategoryNavigation, CategoryNavigationError, officialCategoryMoreUrl, categoryBasePath, neutralCategoryPage } = require('../electron_app/main/modules/pesquisa-mercado-category-navigation');
const node = (key, nome, url = `https://lista.mercadolivre.com.br/_CatId_${key}`) => ({ key, nome, url });
const navigation = options => new OfficialCategoryNavigation({ ancestry: [], children: {}, normalize: normalizeCategory,
    read: async () => { throw new Error('Unexpected navigation'); }, ...options });
const cycling = 'https://lista.mercadolivre.com.br/esportes-fitness/ciclismo/';
const parent = cycling + 'pecas/*_NoIndex_True';
const expected = node('MLB122156', 'Coroas');
const href = cycling + 'pecas/coroas/_NoIndex_True';
for (const suffix of ['', '*', '*_NoIndex_True', '*_Desde_49_NoIndex_True', '_NoIndex_True_Desde_49']) {
    assert(neutralCategoryPage(cycling + 'pecas/coroas/', cycling + 'pecas/coroas/' + suffix));
}
for (const suffix of ['keyword_NoIndex_True', '*_Desde_49_NoIndex_True?q=coroa', '*_NoIndex_True_NoIndex_True', '../outra/', '*_OrderId_PRICE']) {
    assert.equal(neutralCategoryPage(cycling + 'pecas/coroas/', cycling + 'pecas/coroas/' + suffix), false, suffix);
}
assert(neutralCategoryPage(cycling + 'pecas/coroas/*_Desde_49_NoIndex_True', cycling + 'pecas/coroas/*_Desde_97_NoIndex_True'));
const nav = navigation();
const identified = node(expected.key, 'Coroas de transmissao', href);
assert.equal(nav.route(identified, expected, parent)?.url, href, 'a matching official category ID survives a renamed public label');
assert.equal(categoryBasePath(new URL(parent).pathname), '/esportes-fitness/ciclismo/pecas');
assert.equal(nav.route({ ...identified, key: 'MLB999' }, expected, parent), null);
assert.equal(nav.route({ ...identified, key: 'mlb999' }, expected, parent), null);
assert.equal(nav.route({ ...identified, key: expected.key.toLowerCase() }, expected, parent)?.key, expected.key);
assert.equal(nav.route({ ...identified, key: href }, expected, parent), null, 'an untyped renamed link cannot establish identity');
const named = { key: href, nome: expected.nome, url: href };
assert.equal(nav.route(named, expected, parent)?.url, href);
assert.equal(nav.choose([named, identified], expected, parent).key, expected.key, 'a typed ID is authoritative over a name-only candidate');
assert.throws(() => nav.choose([named, { ...named, key: href + '/', url: href + '/' }], expected, parent), error => error.code === 'category_link_ambiguous');
for (const suffix of ['_NoIndex_False', '_OrderId_PRICE', '_Desde_49', '_PriceRange_10-20', '_SHIPPING_FREE', '_BRAND_123', '_ITEM_CONDITION_NEW', '_Container_ALL']) {
    assert.equal(nav.route({ ...identified, url: cycling + 'pecas/coroas/' + suffix }, expected, parent), null, suffix);
}
for (const url of [cycling + 'pecas/coroas/?q=coroas', cycling + 'pecas/coroas/$query', cycling + 'pecas/coroas/%24query',
    cycling + 'pecas/*_NoIndex_True', cycling + 'pecas/_CATEGORY_MLB999']) {
    assert.equal(nav.route({ ...identified, url }, expected, parent), null, 'an ID cannot authorize another scope or an unresolved query template');
}

const machinery = node('MLB1514', 'Maquinaria Agrícola', 'https://lista.mercadolivre.com.br/agro/maquinaria-agricola/*_NoIndex_True');
const otherMachines = node('MLB271602', 'Outras Máquinas');
const legacyMachines = { ...otherMachines, url: 'https://lista.mercadolivre.com.br/agro/maquinas-ferramentas/outras/*_NoIndex_True' };
assert.equal(nav.route(legacyMachines, otherMachines, machinery.url)?.url, legacyMachines.url,
    'an exact observed category ID can retain its legacy path after the parent path changes');
assert.equal(nav.route({ ...legacyMachines, key: 'MLB260601' }, otherMachines, machinery.url), null,
    'a homonymous category in the vehicle tree cannot supply the agricultural category');
assert.equal(nav.route({ ...legacyMachines, key: legacyMachines.url }, otherMachines, machinery.url), null,
    'a name-only candidate outside the parent path cannot establish the legacy relationship');
assert.equal(nav.route({ ...legacyMachines, url: legacyMachines.url.replace('lista.', 'servicos.') }, otherMachines, machinery.url), null,
    'an exact ID cannot authorize a change of listing hostname');
assert.equal(nav.route({ ...legacyMachines, url: legacyMachines.url.replace('/outras/', '/outras/_CATEGORY_MLB260601/') }, otherMachines, machinery.url), null,
    'a conflicting category ID in the emitted path remains invalid');

const more = parent + '_FiltersAvailableSidebar?filter=category';
assert.equal(officialCategoryMoreUrl(more, parent), more);
assert.equal(officialCategoryMoreUrl(more, cycling + 'pecas/'), '', 'expansion is tied to the actual wildcard document');
for (const value of [more + '&sort=price_asc', more + '&filter=category', more.replace('filter=category', 'filter=brand'),
    more.replace('lista.mercadolivre.com.br', 'example.invalid'), more.replace('/pecas/', '/outras/'),
    more.replace('https://', 'https://user:password@'), more + '#category', parent + '?filter=category']) {
    assert.equal(officialCategoryMoreUrl(value, parent), '');
}
assert.equal(nav.route({ key: more, nome: 'Mostrar mais', url: more }, { key: 'MLB999', nome: 'Mostrar mais' }, parent), null,
    'the category expansion control is never a child category');

async function expandedCategoryPages() {
    const root = node('MLB1276', 'Esportes e Fitness');
    const scope = node('MLB1292', 'Ciclismo');
    const parts = node('MLB1934', 'Peças');
    const crown = node('MLB122156', 'Coroas');
    const rootLink = node(root.key, 'Esportes e Fitness', 'https://www.mercadolivre.com.br/c/esportes-fitness');
    const cyclingDocument = cycling + '*_NoIndex_True';
    const cyclingMore = cyclingDocument + '_FiltersAvailableSidebar?filter=category';
    const partsUrl = cycling + 'pecas/_NoIndex_True';
    const partsDocument = cycling + 'pecas/*_NoIndex_True';
    const partsMore = partsDocument + '_FiltersAvailableSidebar?filter=category';
    const partsLink = node(parts.key, 'Peças para bicicleta', partsUrl);
    const crownLink = node(crown.key, 'Coroas para transmissao', href);
    const reads = [];
    const pages = {
        'https://www.mercadolivre.com.br/categorias': { categoryTree: [{ ...rootLink, children: [node(scope.key, scope.nome, cycling)] }] },
        [cycling]: { url: cyclingDocument, categories: [], categoryFilterMoreUrl: cyclingMore },
        [cyclingMore]: { url: cyclingMore, categories: [partsLink] },
        [partsUrl]: { url: partsDocument, categories: [], categoryFilterMoreUrl: partsMore },
        [partsMore]: { url: partsMore, categories: [crownLink] }
    };
    const resolver = navigation({ ancestry: [root, scope], children: { [scope.key]: [parts], [parts.key]: [crown], [crown.key]: [] },
        read: async (url, purpose, key, requested) => {
            reads.push({ url, purpose, key, requested: requested?.key || '' });
            assert(pages[url], 'every navigation must use an observed fixture href');
            return pages[url];
        } });
    assert.equal(await resolver.resolve(crown.key), href);
    assert.deepEqual(reads.map(item => item.purpose), ['index', 'navigation', 'category-options', 'navigation', 'category-options']);
    assert.deepEqual(reads.filter(item => item.purpose === 'category-options').map(item => item.key), [scope.key, parts.key]);
    assert.equal(await resolver.resolve(crown.key), href);
    assert.equal(reads.length, 5, 'resolved routes are reused without reopening the category expansion');
    assert(reads.every(item => !new URL(item.url).search || new URL(item.url).search === '?filter=category'));

    let expanded = false;
    const unsafe = navigation({ ancestry: [root, scope], children: { [scope.key]: [parts], [parts.key]: [] }, read: async (url, purpose) => {
        if (purpose === 'index') return pages['https://www.mercadolivre.com.br/categorias'];
        if (purpose === 'category-options') { expanded = true; throw new Error('Unsafe expansion'); }
        return { url: cyclingDocument, categories: [], categoryFilterMoreUrl: cyclingMore + '&q=pecas' };
    } });
    await assert.rejects(unsafe.resolve(parts.key), error => error.code === 'category_link_missing');
    assert.equal(expanded, false);
}
async function homonymousAlignmentPartsRequireOfficialIds() {
    const base = 'https://lista.mercadolivre.com.br/fixture/ajuste-de-queda/';
    const parent = node('MLB458077', 'Peças de Ajuste de Queda', base);
    const arm = node('MLB458079', 'Braços', base + 'a/');
    const bush = node('MLB458084', 'Buchas', base + 'b/');
    const otherBush = node('MLB458146', 'Buchas', base + 'c/');
    const more = base + '_FiltersAvailableSidebar?filter=category';
    const named = link => ({ ...link, key: link.url });
    const names = [named(bush), named(otherBush)];
    const fixture = (collapsed, expanded) => {
        const requests = [];
        const resolver = navigation({ ancestry: [parent], children: { [parent.key]: [arm, bush] },
            read: async (url, purpose, parentKey) => {
                requests.push(url);
                assert.equal(parentKey, parent.key);
                if (purpose === 'navigation' && url === base) return { url, categoryFilterMoreUrl: more, ...collapsed };
                assert.equal(purpose, 'category-options');
                assert.equal(url, more);
                return { url, ...expanded };
            } });
        resolver.routes.set(parent.key, base);
        return { resolver, requests };
    };
    const confirmed = fixture({ categories: names }, { categories: [arm, otherBush, bush] });
    assert.equal(await confirmed.resolver.resolve(bush.key), bush.url);
    assert.equal(await confirmed.resolver.resolve(arm.key), arm.url);
    assert.deepEqual(confirmed.requests, [base, more], 'both exact child identities come from the verified parent and modal');
    const ambiguous = error => error.code === 'category_link_ambiguous' && error.navigationDependencyKey === bush.key;
    for (const expanded of [
        { categories: [named(bush)] },
        { categories: [otherBush] },
        { categories: [bush, { ...bush, url: base + 'another/' }] },
        { categories: [named(bush)], categoryConflictingRouteIds: [bush.key] }
    ]) {
        const h = fixture({ categories: names }, expanded);
        await assert.rejects(h.resolver.resolve(bush.key), ambiguous);
        assert.deepEqual(h.requests, [base, more]);
    }
    for (const collapsed of [
        { categories: [bush, { ...bush, url: base + 'conflicting/' }] },
        { categories: names, categoryConflictingRouteIds: [bush.key] },
        { categories: names, categoryFilterMoreUrl: base + 'other/_FiltersAvailableSidebar?filter=category' }
    ]) {
        const h = fixture(collapsed, { categories: [bush] });
        await assert.rejects(h.resolver.resolve(bush.key), ambiguous);
        assert.deepEqual(h.requests, [base], 'a contradictory official ID or an unrelated expansion cannot be overridden');
    }
    const refreshed = fixture({ categories: [named(bush)] }, { categories: [bush] });
    refreshed.resolver.links.set(parent.key, names);
    assert.equal(await refreshed.resolver.resolve(bush.key), bush.url);
    assert.deepEqual(refreshed.requests, [base, more], 'a partial refresh cannot turn previously ambiguous names into proof');
}

function runnerFixture(pages, selected) {
    let current = '', polls = 0;
    const visited = [];
    const runner = new PesquisaMercadoRunner({ api: async () => { throw new Error('Navigation fixtures cannot use a backend'); },
        collector: {}, wait: async () => {}, pageScripts: { discoveryScript: () => 'discovery' },
        browser: { async navigate(url) { current = url; visited.push(url); }, getURL: () => current,
            getNavigationStatus: () => ({ url: current, statusCode: 200 }),
            async executeJavaScript() {
                polls += 1;
                const fixture = pages[current];
                assert(fixture, 'runner navigation must use an observed fixture route');
                return { url: current, readyState: 'complete', ...(typeof fixture === 'function' ? fixture(polls) : fixture) };
            } } });
    runner.controller = new AbortController();
    runner.checkpoint = { scope: { category: selected }, currentCategory: selected, officialTaxonomy: { children: { [selected.key]: [] } } };
    return { runner, visited, polls: () => polls };
}

async function loadedDepartmentCanUseItsDirectoryGroup() {
    const index = 'https://www.mercadolivre.com.br/categorias';
    const root = node('MLB1574', 'Casa, Móveis e Decoração', 'https://www.mercadolivre.com.br/c/casa-moveis-e-decoracao');
    const child = node('MLB7069', 'Segurança para Casa'), sibling = node('MLB999', 'Outro');
    const link = node(child.key, child.nome, 'https://lista.mercadolivre.com.br/fixture/seguranca/');
    const siblingLink = node(sibling.key, sibling.nome, 'https://lista.mercadolivre.com.br/fixture/outro/');
    const group = { ...root, key: root.url, children: [link, siblingLink] };
    const fixture = ({ department = {}, directory = {}, destination = {}, siblings = [child, sibling], status = {} } = {}) => {
        const h = runnerFixture({ [root.url]: department, [index]: { categoryTree: [group], ...directory },
            [link.url]: { categoryDocumentIdentity: true, effectiveCategoryId: child.key, anuncios: [{ id: 'leaf-offer' }], ...destination } }, child);
        const children = { [root.key]: siblings, [child.key]: [], [sibling.key]: [] };
        h.runner.checkpoint.officialTaxonomy = { ancestry: [root, child], children };
        h.runner.officialNavigation = navigation({ ancestry: [root, child], children, read: (...args) => h.runner.read(...args) });
        h.runner.discoverOfficialCategoryRoute = async () => null;
        h.runner.browser.getNavigationStatus = () => {
            const url = h.runner.browser.getURL();
            return { url, statusCode: 200, ...status[url] };
        };
        return h;
    };
    const good = fixture();
    assert.deepEqual((await good.runner.readCategory(child)).anuncios, [{ id: 'leaf-offer' }]);
    assert.deepEqual(good.visited, [root.url, index, link.url]);
    assert.equal(await good.runner.officialNavigation.resolve(sibling.key), siblingLink.url);
    assert.equal(good.visited.filter(url => url === index).length, 1, 'the whole navigation session shares one directory read');
    const original = fixture({ department: { categories: [link] } });
    assert.equal(await original.runner.officialNavigation.resolve(child.key), link.url);
    assert.deepEqual(original.visited, [root.url], 'a working department filter does not need the directory');
    const wrongDestination = fixture({ destination: { categoryDocumentIdentity: true, effectiveCategoryId: sibling.key } });
    await assert.rejects(wrongDestination.runner.readCategory(child), error => error.code === 'category_scope_mismatch');
    const named = { ...link, key: link.url }, homonym = { ...sibling, nome: child.nome };
    for (const id of ['', sibling.key, child.key]) {
        const leafOnly = fixture({ directory: { categoryTree: [{ ...group, children: [named] }] },
            destination: { categoryDocumentIdentity: !!id, effectiveCategoryId: id } });
        delete leafOnly.runner.checkpoint.officialTaxonomy.children[root.key];
        const resolve = leafOnly.runner.officialNavigation.resolve(child.key);
        if (id === child.key) assert.equal(await resolve, link.url);
        else {
            await assert.rejects(resolve, error => error.code === 'category_filters_unavailable');
            assert(!leafOnly.runner.officialNavigation.routes.has(child.key), 'an unverifiable name-only candidate cannot enter the route cache');
        }
        assert.equal(leafOnly.visited.filter(url => url === index).length, 1);
    }
    const proof = fixture({ siblings: [child, homonym], directory: { categoryTree: [{ ...group, children: [named, link] }] } });
    assert.equal(await proof.runner.officialNavigation.resolve(child.key), link.url, 'the official child ID disambiguates the observed name');
    for (const options of [
        { directory: { categoryTree: [{ ...group, url: root.url + '-outro' }] } },
        { directory: { categoryTree: [{ ...group, key: sibling.key }] } },
        { directory: { categoryTree: [group, group] } },
        { directory: { categoryTree: [group, { ...group, url: root.url + '-outro' }] } },
        { directory: { categoryTree: [{ ...group, children: [] }, { ...group, nome: 'Outro', url: root.url + '-outro' }] } },
        { directory: { categoryTree: [{ ...group, children: [link, { ...link, url: siblingLink.url }] }] } },
        { siblings: [child, homonym], directory: { categoryTree: [{ ...group, children: [named] }] } },
        { directory: { categoryTree: [] } },
        { directory: { url: root.url } },
        { status: { [index]: { statusCode: 500 } } }
    ]) {
        const h = fixture(options);
        await assert.rejects(h.runner.officialNavigation.resolve(child.key), error =>
            error.code === 'category_filters_unavailable' && error.categoryPage.url === root.url);
        assert.deepEqual(h.visited, [root.url, index], 'failed index evidence preserves the original department error');
    }
    for (const options of [
        { department: { categoryIdentityConflict: true } }, { department: { effectiveCategoryId: sibling.key } },
        { department: { categoryContext: { key: sibling.key } } }, { department: { url: root.url + '-outro' } },
        { status: { [root.url]: { statusCode: 500 } } }, { status: { [root.url]: { statusCode: 0 } } },
        { status: { [root.url]: { didNotCommit: true } } }, { status: { [root.url]: { url: index } } },
        { department: { authRequired: true } }, { status: { [root.url]: { statusCode: 403 } } }, { status: { [root.url]: { statusCode: 429 } } }
    ]) {
        const h = fixture(options);
        await assert.rejects(h.runner.officialNavigation.resolve(child.key));
        assert(h.visited.every(url => url === root.url), 'the directory requires a completed, accessible document for this exact department');
    }
    for (const code of [403, 429]) {
        const h = fixture({ status: { [index]: { statusCode: code } } });
        await assert.rejects(h.runner.readCategory(child), error => {
            assert.equal(error.status, code);
            assert.deepEqual(error.initialFailure, { categoryKey: child.key, code: 'category_filters_unavailable', dependencyKey: root.key });
            return true;
        });
        assert.deepEqual(h.visited, [root.url, index]);
    }
    const unavailable = fixture({ directory: { categoryTree: [] } });
    for (const node of [child, sibling]) await assert.rejects(unavailable.runner.officialNavigation.resolve(node.key),
        error => error.code === 'category_filters_unavailable');
    assert.equal(unavailable.visited.filter(url => url === index).length, 1, 'a failed directory is not retried for each sibling');
    const login = fixture({ directory: { authRequired: true } });
    await assert.rejects(login.runner.officialNavigation.resolve(child.key), error => error.waitingLogin === true);
    assert.deepEqual(login.visited, [root.url, index]);
    const cancelled = fixture();
    cancelled.runner.browser.navigate = async url => { cancelled.visited.push(url); throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); };
    await assert.rejects(cancelled.runner.officialNavigation.resolve(child.key), error => error.name === 'AbortError');
    assert.deepEqual(cancelled.visited, [root.url]);
}

async function rejectedGroupRouteSurvivesADeniedDepartment() {
    const home = 'https://www.mercadolivre.com.br/';
    const root = node('MLB777701', 'Departamento', home + 'c/departamento');
    const leaf = node('MLB777702', 'Categoria');
    const cached = 'https://lista.mercadolivre.com.br/fixture-departamento/';
    const h = runnerFixture({ [root.url]: {} }, leaf);
    h.runner.checkpoint.officialTaxonomy = { ancestry: [root], children: { [root.key]: [leaf], [leaf.key]: [] } };
    h.runner.categoryRouteStore = { get: async ids => ids.at(-1) === root.key ? cached : null, forget: async () => {} };
    h.runner.browser.getNavigationStatus = () => {
        const url = h.runner.browser.getURL();
        return { url, statusCode: url === cached ? 404 : 403 };
    };
    await assert.rejects(h.runner.readCategory(leaf), error => {
        assert.equal(error.publicUrl, home);
        assert.deepEqual(error.initialFailure, { categoryKey: leaf.key, code: 'category_not_found', dependencyKey: root.key, status: 404 });
        return true;
    });
    assert.deepEqual(h.visited, [cached, root.url, home]);
}

async function persistentCategoryRoutesRequireFreshDocuments() {
    const dep = node('MLB990001', 'Departamento', 'https://www.mercadolivre.com.br/c/departamento');
    const group = node('MLB990002', 'Grupo'), leaf = node('MLB990003', 'Folha');
    const groupUrl = 'https://lista.mercadolivre.com.br/fixture/grupo/', leafUrl = groupUrl + 'folha/';
    const stale = 'https://lista.mercadolivre.com.br/fixture/anterior/';
    const groupIds = [dep.key, group.key], leafIds = [...groupIds, leaf.key];
    const records = new Map(), changes = [];
    const store = {
        async get(ids) { return records.get(ids.join('/')); },
        async put(ids, url) { records.set(ids.join('/'), url); changes.push(['put', ...ids, url]); },
        async forget(ids, url) { if (records.get(ids.join('/')) === url) records.delete(ids.join('/')); changes.push(['forget', ...ids, url]); }
    };
    const doc = (key, values) => ({ categoryDocumentIdentity: true, effectiveCategoryId: key, ...values });
    const pages = {
        [dep.url]: { categories: [{ ...group, url: groupUrl }] },
        [groupUrl]: doc(group.key, { categories: [{ ...leaf, url: leafUrl }] }),
        [leafUrl]: doc(leaf.key, { anuncios: [{ id: 'leaf-offer' }] })
    };
    const fixture = (extra = {}, statusFor = () => 200) => {
        const h = runnerFixture({ ...pages, ...extra }, leaf);
        h.runner.checkpoint.officialTaxonomy = { ancestry: [dep, group, leaf], children: { [leaf.key]: [] } };
        h.runner.categoryRouteStore = store;
        h.runner.browser.getNavigationStatus = () => ({ url: h.runner.browser.getURL(), statusCode: statusFor(h.runner.browser.getURL()) });
        return h;
    };
    const learn = fixture();
    assert.deepEqual((await learn.runner.readCategory(leaf)).anuncios, [{ id: 'leaf-offer' }]);
    assert.deepEqual(learn.visited, [dep.url, groupUrl, leafUrl]);
    assert.deepEqual(changes, [['put', ...groupIds, groupUrl], ['put', ...leafIds, leafUrl]]);
    const warm = fixture();
    assert.deepEqual((await warm.runner.readCategory(leaf)).anuncios, [{ id: 'leaf-offer' }]);
    assert.deepEqual(warm.visited, [leafUrl], 'the verified cached leaf is the collecting document');
    records.delete(leafIds.join('/'));
    const warmGroup = fixture();
    await warmGroup.runner.readCategory(leaf);
    assert.deepEqual(warmGroup.visited, [groupUrl, leafUrl], 'verified parent filters are consumed without reopening the page');
    const marked = leafUrl + '_NoIndex_True?original_category_landing=true';
    const markerDocument = doc(leaf.key, { url: marked, categoryContext: { key: leaf.key, baseUrl: leafUrl },
        anuncios: [{ id: 'marked-offer' }] });
    const redirected = page => {
        const h = fixture({ [leafUrl]: page }), requested = h.runner.browser.getURL;
        h.runner.browser.getURL = () => requested() === leafUrl ? marked : requested();
        h.runner.discoverOfficialCategoryRoute = async () => null;
        return h;
    };
    records.delete(leafIds.join('/'));
    const firstLanding = redirected(markerDocument);
    assert.deepEqual((await firstLanding.runner.readCategory(leaf)).anuncios, [{ id: 'marked-offer' }]);
    assert.equal(records.get(leafIds.join('/')), marked);
    const reusedLanding = fixture({ [marked]: markerDocument });
    assert.deepEqual((await reusedLanding.runner.readCategory(leaf)).anuncios, [{ id: 'marked-offer' }]);
    assert.deepEqual(reusedLanding.visited, [marked]);
    const missingId = fixture({ [marked]: { ...markerDocument, categoryDocumentIdentity: false, effectiveCategoryId: '' } });
    missingId.runner.prepareOfficialNavigation();
    assert.equal(await missingId.runner.readKnownCategory(leaf.key), null, 'the public context alone cannot supply offers from a marked URL');
    const changedId = fixture({ [marked]: { ...markerDocument, effectiveCategoryId: group.key } });
    assert.deepEqual((await changedId.runner.readCategory(leaf)).anuncios, [{ id: 'leaf-offer' }]);
    assert.deepEqual(changedId.visited, [marked, groupUrl, leafUrl]);
    for (const context of [null, { key: leaf.key, baseUrl: groupUrl }]) {
        records.delete(leafIds.join('/'));
        const unconfirmed = redirected({ ...markerDocument, categoryContext: context });
        await assert.rejects(unconfirmed.runner.readCategory(leaf), error => error.code === 'category_scope_mismatch');
        assert.equal(records.has(leafIds.join('/')), false, 'a category filter on a keyword search does not prove the listing base');
    }
    for (const status of [200, 404, 500]) {
        records.set(leafIds.join('/'), stale); changes.length = 0;
        const h = fixture({ [stale]: doc(group.key, { anuncios: [{ id: 'ancestor-offer' }] }) }, url => url === stale ? status : 200);
        assert.deepEqual((await h.runner.readCategory(leaf)).anuncios, [{ id: 'leaf-offer' }]);
        assert.deepEqual(h.visited, [stale, groupUrl, leafUrl]);
        assert.deepEqual(changes.filter(row => row[0] === 'forget'), status === 500 ? [] : [['forget', ...leafIds, stale]]);
    }
    for (const status of [401, 403, 429]) {
        records.set(leafIds.join('/'), stale); changes.length = 0;
        const h = fixture({ [stale]: doc(leaf.key, { anuncios: [{ id: 'ignored' }] }) }, url => url === stale ? status : 200);
        await assert.rejects(h.runner.readCategory(leaf), error => error.status === status);
        assert.deepEqual(h.visited, [stale]); assert.deepEqual(changes, []);
    }
    const login = fixture({ [stale]: { authRequired: true } });
    await assert.rejects(login.runner.readCategory(leaf), error => error.waitingLogin === true);
    assert.deepEqual(login.visited, [stale]);
    records.set(leafIds.join('/'), leafUrl);
    const repeated = fixture({}, url => url === leafUrl ? 500 : 200);
    repeated.runner.discoverOfficialCategoryRoute = async () => null;
    await assert.rejects(repeated.runner.readCategory(leaf), error => error.code === 'category_load_timeout');
    assert.equal(repeated.visited.filter(url => url === leafUrl).length, 1,
        'a 500 page with apparent offers cannot be reused by rediscovery or trigger an immediate duplicate visit');
    for (const url of ['https://lista.mercadolivre.com.br/_CustId_123', leafUrl + '_Desde_49', leafUrl + '?q=folha']) {
        records.set(leafIds.join('/'), url);
        const h = fixture(); await h.runner.readCategory(leaf);
        assert.deepEqual(h.visited, [groupUrl, leafUrl], 'a seller, search or pagination URL cannot become a cached category entry');
    }
    const faulty = fixture();
    const unavailable = async () => { throw new Error('Disk unavailable'); };
    faulty.runner.categoryRouteStore = { get: unavailable, put: unavailable, forget: unavailable };
    assert.deepEqual((await faulty.runner.readCategory(leaf)).anuncios, [{ id: 'leaf-offer' }]);
    assert.deepEqual(faulty.visited, [dep.url, groupUrl, leafUrl]);
    const baby = node('MLB1384', 'Bebês', 'https://www.mercadolivre.com.br/c/bebes'), playpen = node('MLB40563', 'Cercadinho');
    const published = 'https://lista.mercadolivre.com.br/bebes/cercadinho/';
    const cold = runnerFixture({ [published]: doc(playpen.key, { anuncios: [{ id: 'confirmed-offer' }] }) }, playpen);
    cold.runner.checkpoint.officialTaxonomy = { ancestry: [baby, playpen], children: { [playpen.key]: [] } };
    cold.runner.categoryRouteStore = store;
    assert.deepEqual((await cold.runner.readCategory(playpen)).anuncios, [{ id: 'confirmed-offer' }]);
    assert.deepEqual(cold.visited, [published]); assert.equal(records.get(baby.key + '/' + playpen.key), published);
    const hub = { categoryTrends: true, categoryDocumentIdentity: false, categoryContext: { key: group.key, baseUrl: groupUrl },
        categoryNavigationHub: { version: 1, url: groupUrl, canonical: groupUrl, heading: group.nome },
        categories: [{ ...leaf, url: leafUrl }], anuncios: [{ id: 'promotion' }] };
    records.clear(); changes.length = 0;
    const seedGroup = fixture({ [groupUrl]: hub });
    assert.deepEqual((await seedGroup.runner.readCategory(leaf)).anuncios, [{ id: 'leaf-offer' }]);
    assert.equal(records.get(groupIds.join('/')), groupUrl, 'normal navigation can learn a hub with a confirmed context and child');
    records.delete(leafIds.join('/'));
    const viaHub = fixture({ [groupUrl]: hub });
    assert.deepEqual((await viaHub.runner.readCategory(leaf)).anuncios, [{ id: 'leaf-offer' }]);
    assert.deepEqual(viaHub.visited, [groupUrl, leafUrl]);
    const hubOnly = fixture({ [groupUrl]: hub });
    hubOnly.runner.prepareOfficialNavigation();
    const edge = await hubOnly.runner.readKnownCategory(group.key, leaf);
    assert.deepEqual(edge.categoryTrendsChild, { parentKey: group.key, key: leaf.key, url: leafUrl });
    assert.deepEqual(edge.anuncios, []); assert.equal(edge.categoryDocumentIdentity, false);
    assert.equal(hubOnly.polls(), 2);
    assert.equal(await hubOnly.runner.readKnownCategory(group.key), null, 'group recommendations never become leaf offers');
    for (const patch of [
        { categoryContext: null },
        { categoryNavigationHub: { ...hub.categoryNavigationHub, heading: 'Outro grupo' } },
        { categoryNavigationHub: { ...hub.categoryNavigationHub, canonical: groupUrl + 'outro/' } },
        { categoryConflictingRouteIds: [leaf.key] },
        { categories: [{ ...leaf, url: leafUrl, key: leafUrl }] } // untyped and siblings unknown
    ]) {
        const rejected = fixture({ [groupUrl]: { ...hub, ...patch } });
        rejected.runner.prepareOfficialNavigation();
        assert.equal(await rejected.runner.readKnownCategory(group.key, leaf), null);
    }
}

async function runnerTrendsTransition() {
    const source = cycling + 'pecas/coroas/';
    const browse = source + '*_NoIndex_True';
    const selected = node('MLB122156', 'Coroas', source);
    const recommendations = Array.from({ length: 6 }, (_, index) => ({ id: 'recommendation-' + index }));
    const listings = Array.from({ length: 48 }, (_, index) => ({ id: 'scoped-result-' + index }));
    const trends = { anuncios: recommendations, categoryTrends: true, categoryDocumentIdentity: false, categoryIdentityConflict: false,
        categoryBrowse: { key: selected.key, nome: selected.nome, url: browse } };
    const h = runnerFixture({ [source]: trends, [browse]: { anuncios: listings, effectiveCategoryId: selected.key,
        categoryDocumentIdentity: true, categoryIdentityConflict: false } }, selected);
    h.runner.browser.ensureAvantSession = async () => ({
        authenticated: false, attempted: false, reason: 'avant_ranking_login_not_shown'
    });
    const result = await h.runner.read(source);
    assert.equal(result.anuncios.length, 48, 'six Trends recommendations never become the selected category listing');
    assert.equal(result.categoryDocumentIdentity, true);
    assert.equal(result.effectiveCategoryId, selected.key);
    assert.deepEqual(h.visited, [source, browse], 'one observed category template transition reaches a proven document');

    let loginChecks = 0;
    const requiresLogin = runnerFixture({
        [source]: () => loginChecks ? trends : { ...trends, categoryBrowse: null },
        [browse]: { anuncios: listings, effectiveCategoryId: selected.key, categoryDocumentIdentity: true }
    }, selected);
    requiresLogin.runner.browser.ensureAvantSession = async ({ rankingOnly }) => {
        assert.equal(rankingOnly, true);
        assert.deepEqual(requiresLogin.visited, [source], 'the category must remain open during login');
        loginChecks += 1;
        return { authenticated: true, attempted: true };
    };
    assert.equal((await requiresLogin.runner.read(source)).anuncios.length, 48,
        'read the fresh ranking after login before following its listing link');
    assert.deepEqual(requiresLogin.visited, [source, browse]);
    assert.equal(loginChecks, 1);

    const manualLogin = runnerFixture({ [source]: trends }, selected);
    manualLogin.runner.browser.ensureAvantSession = async () => ({
        authenticated: false, attempted: false, reason: 'avant_manual_login_required'
    });
    await assert.rejects(manualLogin.runner.read(source), { waitingLogin: true });
    assert.deepEqual(manualLogin.visited, [source], 'manual authentication keeps the ranking available');

    for (const proof of [
        { effectiveCategoryId: selected.key, categoryDocumentIdentity: false },
        { effectiveCategoryId: 'MLB999', categoryDocumentIdentity: true },
        { effectiveCategoryId: selected.key, categoryDocumentIdentity: true, categoryIdentityConflict: true },
        { effectiveCategoryId: selected.key, categoryDocumentIdentity: true,
            categoryBrowse: { key: selected.key, nome: selected.nome, url: browse + '/another-transition' } }
    ]) {
        const blocked = runnerFixture({ [source]: trends, [browse]: { anuncios: listings, ...proof } }, selected);
        await assert.rejects(blocked.runner.read(source), error => ['category_load_timeout', 'category_scope_mismatch'].includes(error.code));
        assert(blocked.visited.every(url => url === source || url === browse));
        assert.equal(blocked.visited.filter(url => url === source).length, 1, 'destination retries cannot repeat the Trends transition');
        assert(blocked.visited.filter(url => url === browse).length <= 3, 'the destination retains the production retry limit');
    }
    for (const invalidBrowse of [
        { key: 'MLB999', nome: selected.nome, url: browse },
        { key: selected.key, nome: selected.nome, url: browse + '?q=coroas' }
    ]) {
        const blocked = runnerFixture({ [source]: { ...trends, categoryBrowse: invalidBrowse } }, selected);
        await assert.rejects(blocked.runner.read(source), error => ['category_load_timeout', 'category_scope_mismatch'].includes(error.code),
            'an invalid Trends transition cannot make its recommendation cards eligible as category results');
        assert(blocked.visited.every(url => url === source));
    }
    const noBrowse = runnerFixture({ [source]: { ...trends, categoryBrowse: null } }, selected);
    await assert.rejects(noBrowse.runner.read(source), error => error.code === 'category_load_timeout',
        'Trends without a confirmed transition still cannot publish its six recommendation cards');
}

async function runnerExpandedOptionsWaitForDestination() {
    const selected = node('MLB1934', 'Peças', cycling + 'pecas/_NoIndex_True');
    const modal = cycling + 'pecas/*_NoIndex_True_FiltersAvailableSidebar?filter=category';
    const stale = node('MLB999', 'Outra categoria', cycling + 'outra/');
    const wanted = node('MLB122156', 'Coroas', href);
    for (const [purpose, url] of [['navigation', selected.url], ['category-options', modal]]) {
        const conflicts = runnerFixture({ [url]: { categoryDocumentIdentity: true, effectiveCategoryId: selected.key,
            categories: [], categoryConflictingRouteIds: [wanted.key] } }, selected);
        const document = await conflicts.runner.read(url, purpose, selected.key, wanted);
        assert.throws(() => nav.choosePage(document, wanted, selected.url), { code: 'category_link_ambiguous' },
            'conflicting links in the intended document survive filtering and remain distinguishable from missing links');
    }
    const h = runnerFixture({ [modal]: poll => poll === 1
        ? { url: cycling, categories: [stale], readyState: 'complete' }
        : poll === 2 ? { categories: [stale], readyState: 'loading' }
        : { categories: [wanted], readyState: 'complete' } }, selected);
    const result = await h.runner.read(modal, 'category-options', selected.key, wanted);
    assert.deepEqual(result.categories, [wanted], 'an old document or a loading modal cannot supply the expanded category list');
    assert(h.polls() >= 3);
    assert.deepEqual(h.visited, [modal]);
    const conflict = runnerFixture({ [modal]: { categories: [wanted], categoryDocumentIdentity: true,
        effectiveCategoryId: 'MLB999' } }, selected);
    await assert.rejects(conflict.runner.read(modal, 'category-options', selected.key, wanted),
        error => error.code === 'category_scope_mismatch' && error.categoryPage.effectiveCategoryId === 'MLB999',
        'an explicitly different parent cannot supply the expanded list and remains available as error evidence');
}

async function observedMissingRoutesStayCandidates() {
    const parts = node('MLB1934', 'Peças');
    const elastomer = node('MLB122194', 'Elastômeros');
    const parentUrl = cycling + 'pecas/';
    const candidateUrl = parentUrl + 'elastomeros/*_NoIndex_True';
    const resolver = navigation({ ancestry: [parts, elastomer], children: { [parts.key]: [elastomer], [elastomer.key]: [] } });
    resolver.routes.set(parts.key, parentUrl);
    assert.equal(await resolver.resolve(elastomer.key), candidateUrl, 'a verified public permalink can recover an omitted child after its parent is resolved');
    const currentLink = node(elastomer.key, elastomer.nome, parentUrl + 'current-elastomeros/');
    const fresh = navigation({ ancestry: [parts, elastomer], children: { [parts.key]: [elastomer], [elastomer.key]: [] } });
    fresh.routes.set(parts.key, parentUrl); fresh.links.set(parts.key, [currentLink]);
    assert.equal(await fresh.resolve(elastomer.key), currentLink.url, 'current observed parent links take priority over the fallback candidate');
    const wrong = navigation({ ancestry: [parts, elastomer], children: { [parts.key]: [elastomer], [elastomer.key]: [] },
        read: async url => ({ url, categories: [] }) });
    wrong.routes.set(parts.key, cycling + 'another-branch/');
    await assert.rejects(wrong.resolve(elastomer.key), error => error.code === 'category_link_missing', 'a remembered candidate cannot cross the resolved parent');
    const h = runnerFixture({ [candidateUrl]: { anuncios: [{ id: 'unproven' }], categoryDocumentIdentity: false, effectiveCategoryId: '' } }, elastomer);
    await assert.rejects(h.runner.read(candidateUrl), error => error.code === 'category_load_timeout', 'a remembered URL alone never proves a category');
    const bareUrl = parentUrl + 'elastomeros/';
    const discovered = runnerFixture({ [bareUrl]: { anuncios: [{ id: 'unproven' }], categoryDocumentIdentity: false, effectiveCategoryId: '' } }, elastomer);
    discovered.runner.checkpoint.officialTaxonomy.ancestry = [parts, elastomer];
    discovered.runner.officialCategoryUrl = async () => { throw Object.assign(new Error('Missing link'), { code: 'category_link_missing' }); };
    discovered.runner.discoverOfficialCategoryRoute = async () => ({ ...elastomer, url: bareUrl });
    await assert.rejects(discovered.runner.readCategory(elastomer), error => error.code === 'category_load_timeout',
        'a newly discovered bare route must also prove its document category before returning seeds');

    const keywordUrl = bareUrl + 'only-a-keyword_NoIndex_True';
    for (const discoveredRoute of [false, true]) {
        const redirected = runnerFixture({ [bareUrl]: { url: keywordUrl, anuncios: [{ id: 'subset' }],
            categoryDocumentIdentity: true, effectiveCategoryId: elastomer.key,
            categoryContext: { key: elastomer.key, baseUrl: bareUrl } } }, elastomer);
        redirected.runner.checkpoint.officialTaxonomy.ancestry = [parts, elastomer];
        redirected.runner.officialCategoryUrl = async () => {
            if (discoveredRoute) throw Object.assign(new Error('Missing link'), { code: 'category_link_missing' });
            return bareUrl;
        };
        redirected.runner.discoverOfficialCategoryRoute = async () => ({ ...elastomer, url: bareUrl });
        await assert.rejects(redirected.runner.readCategory(elastomer), error => error.code === 'category_scope_mismatch',
            'a matching category ID cannot turn a keyword redirect into a complete official category');
    }
}

async function observedLegacyPathRequiresDestinationIdentity() {
    const children = { [machinery.key]: [otherMachines], [otherMachines.key]: [] };
    for (const identity of [otherMachines.key, 'MLB260601']) {
        const h = runnerFixture({
            [machinery.url]: { categoryDocumentIdentity: true, effectiveCategoryId: machinery.key,
                categories: [legacyMachines], anuncios: [{ id: 'parent-item' }] },
            [legacyMachines.url]: { categoryDocumentIdentity: true, effectiveCategoryId: identity,
                categoryContext: { key: identity, nome: otherMachines.nome, baseUrl: legacyMachines.url.replace('*_NoIndex_True', '') },
                anuncios: [{ id: 'leaf-item' }] }
        }, otherMachines);
        h.runner.checkpoint.officialTaxonomy = { ancestry: [machinery, otherMachines], children };
        h.runner.officialNavigation = navigation({ ancestry: [machinery, otherMachines], children,
            read: (...args) => h.runner.read(...args) });
        h.runner.officialNavigation.routes.set(machinery.key, machinery.url);
        h.runner.discoverOfficialCategoryRoute = async () => null;
        if (identity === otherMachines.key) {
            const page = await h.runner.readCategory(otherMachines);
            assert.equal(page.effectiveCategoryId, otherMachines.key);
            assert.deepEqual(h.visited, [machinery.url, legacyMachines.url],
                'the real emitted link reaches the destination without guessing a slug or searching by title');
        } else {
            h.runner.tryCategoryItemScope = async () => null;
            await assert.rejects(h.runner.readCategory(otherMachines), error => error.code === 'category_scope_mismatch',
                'an observed ID-coupled legacy link cannot publish a different destination category');
        }
    }
}

async function staticHubOnlySuppliesObservedChildLinks() {
    const hub = node('MLB1292', 'Ciclismo', cycling), child = node('MLB1934', 'Peças');
    const emitted = { key: cycling + 'pecas/', nome: child.nome, url: cycling + 'pecas/' };
    const descriptor = { version: 1, url: cycling, canonical: cycling, heading: hub.nome };
    const fixture = patch => {
        const value = { categoryTrends: true, categoryDocumentIdentity: false, effectiveCategoryId: '',
            categoryNavigationHub: descriptor, categories: [emitted], anuncios: [{ id: 'recommendation-only' }] };
        const h = runnerFixture({ [cycling]: poll => typeof patch === 'function' ? patch(value, poll) : { ...value, ...patch } }, child);
        const children = { [hub.key]: [child], [child.key]: [] };
        h.runner.checkpoint.officialTaxonomy = { ancestry: [hub, child], children };
        h.runner.officialNavigation = navigation({ ancestry: [hub, child], children });
        return h;
    };
    const valid = fixture();
    const result = await valid.runner.read(cycling, 'navigation', hub.key, child);
    assert.equal(valid.polls(), 2, 'static hub links require two stable reads');
    assert.equal(result.categoryDocumentIdentity, false, 'following a child href never promotes the hub into a category document');
    assert.equal(result.effectiveCategoryId, '', 'the frozen parent ID is never assigned to metadata-free HTML');
    assert.deepEqual(result.categories, [emitted]);
    const changing = fixture((value, poll) => ({ ...value, categoryNavigationHub: poll === 2 ? { ...descriptor, heading: 'Outro hub' } : descriptor }));
    await changing.runner.read(cycling, 'navigation', hub.key, child);
    assert.equal(changing.polls(), 4, 'an inconsistent read resets stability');
    for (const [description, patch] of [
        ['different heading', { categoryNavigationHub: { ...descriptor, heading: child.nome } }],
        ['different canonical', { categoryNavigationHub: { ...descriptor, canonical: cycling + 'outros/' } }],
        ['unknown descriptor field', { categoryNavigationHub: { ...descriptor, categoryId: hub.key } }],
        ['keyword redirect', { url: cycling + 'apenas-uma-busca', categoryNavigationHub: { ...descriptor, url: cycling + 'apenas-uma-busca', canonical: cycling + 'apenas-uma-busca' } }],
        ['conflicting document ID', { categoryDocumentIdentity: true, effectiveCategoryId: 'MLB999' }],
        ['conflicting advisory ID', { categoryContext: { key: 'MLB999', baseUrl: cycling } }],
        ['conflicting advisory route', { categoryContext: { key: hub.key, baseUrl: cycling + 'outros/' } }],
        ['identity conflict', { categoryIdentityConflict: true }],
        ['Mercado Livre login', { authRequired: true }],
        ['Avant login', { avantAuthRequired: true }],
        ['loading document', { readyState: 'loading' }],
        ['wrong child ID', { categories: [{ ...emitted, key: 'MLB999' }] }],
        ['untyped external branch', { categories: [{ ...emitted, key: cycling + 'fora/pecas/', url: 'https://lista.mercadolivre.com.br/fora/pecas/' }] }],
        ['ambiguous child', { categories: [emitted, { ...emitted, key: cycling + 'pecas-2/', url: cycling + 'pecas-2/' }] }]
    ]) {
        const blocked = fixture(patch);
        await assert.rejects(blocked.runner.read(cycling, 'navigation', hub.key, child), undefined, description);
    }
    const unrelated = fixture();
    unrelated.runner.officialNavigation.parents.set(child.key, 'MLB999');
    await assert.rejects(unrelated.runner.read(cycling, 'navigation', hub.key, child),
        'a matching label cannot establish a relationship outside the frozen taxonomy');
    for (const purpose of ['category', 'category-transport']) {
        const blocked = fixture();
        await assert.rejects(blocked.runner.read(cycling, purpose, hub.key, child),
            'a navigation hub cannot make recommendation cards into a category listing');
    }
    const verificationUrl = 'https://www.mercadolivre.com.br/captcha/wall/logged?go_url=https%3A%2F%2Flista.mercadolivre.com.br%2Fcategoria';
    const verification = fixture({ url: verificationUrl, authRequired: true, authReason: 'ml_verification_required', categoryNavigationHub: null });
    verification.runner.browser.getURL = () => verificationUrl;
    await assert.rejects(verification.runner.read(cycling, 'navigation', hub.key, child),
        error => error.waitingLogin === true && error.message === 'ml_verification_required',
        'a CAPTCHA redirect preserves the manual waiting_login flow instead of becoming an incomplete category');
    assert.equal(verification.polls(), 1, 'the verification wall stops category retries immediately');
}

async function navigationChildLinksDoNotReplaceDocumentIdentity() {
    const hub = node('MLB1292', 'Ciclismo', cycling + '*_NoIndex_True');
    const child = node('MLB1934', 'Peças', cycling + 'pecas/*_NoIndex_True');
    // Public Ciclismo failure: five valid filters were already visible while
    // its own document ID and listing had not finished arriving.
    const filters = [node('MLB6790', 'Acessórios', cycling + 'acessorios/*_NoIndex_True'),
        node('MLB459679', 'Bicicletas', cycling + 'bicicletas/*_NoIndex_True'),
        node('MLB439159', 'Bicicletas Ergométricas', cycling + 'bicicletas-ergometricas/*_NoIndex_True'),
        child, node('MLB1935', 'Roupas', cycling + 'roupas/*_NoIndex_True')];
    const partial = { categoryDocumentIdentity: false, effectiveCategoryId: '', categoryIdentityConflict: false,
        categoryContext: { key: hub.key, nome: hub.nome, baseUrl: cycling }, categories: filters, anuncios: [] };
    const children = { [hub.key]: [child], [child.key]: [] };
    const fixture = (patch = {}, source = hub.url) => {
        const h = runnerFixture({ [source]: poll => typeof patch === 'function' ? patch(partial, poll) : { ...partial, ...patch } }, child);
        h.runner.checkpoint.officialTaxonomy = { ancestry: [hub, child], children };
        h.runner.officialNavigation = navigation({ ancestry: [hub, child], children, read: (...args) => h.runner.read(...args) });
        h.runner.officialNavigation.routes.set(hub.key, source);
        return h;
    };
    for (const [source, transition] of [[hub.url, false], [cycling, true]]) {
        const h = fixture({}, source);
        assert.equal(h.runner.officialNavigation.choose(filters, child, source).url, child.url);
        await assert.rejects(h.runner.read(source, 'navigation', hub.key, child, transition), error =>
            error.code === 'category_load_timeout' && error.name === 'CategoryNavigationError' && error.categoryUnavailable
            && error.navigationDependencyKey === hub.key && error.categoryPage.effectiveCategoryId === ''
            && error.categoryPage.categoryDocumentIdentity === false && error.categoryPage.categories.length === 5,
        'an observed child cannot supply the still-missing parent document identity');
        assert.equal(h.polls(), 34);
        assert.deepEqual(h.visited, [source], 'the typed timeout does not introduce three internal retries');
    }
    const eventual = fixture((page, poll) => poll <= 34 ? page : { ...page, categoryDocumentIdentity: true,
        effectiveCategoryId: hub.key, anuncios: [{ id: 'confirmed-parent-item' }] });
    assert.equal(await eventual.runner.officialNavigation.resolve(child.key), child.url);
    assert.equal(eventual.polls(), 36, 'the second parent read must independently settle its own ID');
    assert.deepEqual(eventual.visited, [hub.url, hub.url], 'the existing resolver gets one additional attempt');
    const stalled = fixture();
    await assert.rejects(stalled.runner.officialNavigation.resolve(child.key), error => error.code === 'category_load_timeout');
    assert.equal(stalled.polls(), 68);
    assert.deepEqual(stalled.visited, [hub.url, hub.url], 'persistent missing identity remains bounded to two resolver attempts');

    for (const [description, categories] of [
        ['missing child', filters.filter(item => item.key !== child.key)],
        ['ambiguous child', [child, { ...child, url: cycling + 'pecas-alternativas/*_NoIndex_True' }]],
        ['conflicting child ID', [{ ...child, key: 'MLB999' }]],
        ['conflicting child path ID', [{ ...child, url: cycling + 'pecas/_CATEGORY_MLB999/*_NoIndex_True' }]]
    ]) {
        const h = fixture({ categories });
        await assert.rejects(h.runner.read(hub.url, 'navigation', hub.key, child), error =>
            error.code === 'category_link_missing' && error.categoryPage.categories.length === categories.length, description);
        assert.deepEqual(h.visited, [hub.url], description + ' cannot acquire a new retry');
    }
    const unscoped = fixture({}, cycling);
    const bareNavigation = await unscoped.runner.read(cycling, 'navigation', hub.key, child);
    assert.equal(bareNavigation.categoryDocumentIdentity, false,
        'ordinary bare-route child navigation retains its existing behavior without inventing an own ID');
    assert.deepEqual(unscoped.visited, [cycling]);
    const wrongDocument = fixture({ categoryDocumentIdentity: true, effectiveCategoryId: 'MLB999' });
    await assert.rejects(wrongDocument.runner.read(hub.url, 'navigation', hub.key, child), error => error.code === 'category_scope_mismatch');
    assert.deepEqual(wrongDocument.visited, [hub.url], 'a different own ID must not become a timeout retry');
    const conflict = fixture({ categoryIdentityConflict: true });
    await assert.rejects(conflict.runner.read(hub.url, 'navigation', hub.key, child), error => error.code !== 'category_load_timeout');
    const auth = fixture({ authRequired: true });
    await assert.rejects(auth.runner.read(hub.url, 'navigation', hub.key, child), error => error.waitingLogin === true);
    assert.equal(auth.polls(), 1);
    const blocked = fixture();
    blocked.runner.browser.getNavigationStatus = () => ({ url: hub.url, statusCode: 403 });
    await assert.rejects(blocked.runner.read(hub.url, 'navigation', hub.key, child), error => error.code === 'marketplace_http_403' && error.status === 403);
    assert.equal(blocked.polls(), 0, 'a confirmed HTTP block stops the runner before reading the document');
}

async function cachedSiblingLinksSurviveFailedRefresh() {
    const hub = node('MLB1292', 'Ciclismo', cycling);
    const known = node('MLB1934', 'Peças', cycling + 'pecas/*_NoIndex_True');
    const wanted = node('MLB1935', 'Roupas', cycling + 'roupas/*_NoIndex_True');
    const children = { [hub.key]: [known, wanted], [known.key]: [], [wanted.key]: [] };
    for (const ambiguous of [false, true]) for (const failure of ['filters', 'auth', 'access']) {
        const previous = [known, ...(ambiguous ? [wanted, { ...wanted, url: cycling + 'roupas-alternativas/*_NoIndex_True' }] : [])];
        const refreshed = [wanted];
        let reads = 0, failRefresh = true;
        const error = failure === 'auth' ? Object.assign(new Error('Manual login required'), { waitingLogin: true })
            : new CategoryNavigationError(failure === 'access' ? 'category_access_denied' : 'category_filters_unavailable', hub.key);
        if (failure === 'access') error.status = 403;
        const resolver = navigation({ ancestry: [hub], children, read: async (url, purpose, key, expected) => {
            reads += 1;
            assert.equal(url, hub.url); assert.equal(purpose, 'navigation'); assert.equal(key, hub.key); assert.equal(expected.key, wanted.key);
            if (failRefresh) throw error;
            return { url, categories: refreshed, categoryDocumentIdentity: false, effectiveCategoryId: '' };
        } });
        resolver.routes.set(hub.key, hub.url); resolver.links.set(hub.key, previous);
        assert.equal(resolver.choose(previous, known, hub.url).url, known.url);
        await assert.rejects(resolver.resolve(wanted.key), actual => actual === error,
            'missing/ambiguous siblings must retain the refresh failure, including login and HTTP blocks');
        const failedReads = failure === 'filters' ? 2 : 1;
        assert.equal(reads, failedReads, 'auth/access errors interrupt immediately; loading retains the existing retry bound');
        assert.equal(resolver.links.get(hub.key), previous, 'failed refresh must preserve previously observed sibling links');
        assert.equal(resolver.routes.has(wanted.key), false, 'a failed refresh cannot resolve the missing sibling');
        assert.equal(await resolver.resolve(known.key), known.url);
        assert.equal(reads, failedReads, 'an unresolved sibling with a known href needs no repeated parent request');
        failRefresh = false;
        assert.equal(await resolver.resolve(wanted.key), wanted.url);
        assert.equal(reads, failedReads + 1, 'a later explicit retry still refreshes the missing or ambiguous child');
        assert.equal(resolver.links.get(hub.key), refreshed, 'a validated refresh replaces the old list without merging aliases');
    }
}

async function neutralLandingMustProveTheLeaf() {
    const brakeUrl = cycling + 'pecas/freios/';
    const brakes = node('MLB9888', 'Freios', brakeUrl);
    const landing = brakeUrl + 'kits-cabos-cambios/';
    const wildcard = landing + '*_NoIndex_True';
    const kits = node('MLB459353', 'Kits de cabos e câmbios', wildcard);
    const parentPage = { categoryDocumentIdentity: true, effectiveCategoryId: brakes.key,
        categoryContext: { key: brakes.key, baseUrl: brakeUrl }, anuncios: [{ id: 'mixed-parent-item' }], categoryItems: [] };
    const leafPage = { categoryDocumentIdentity: true, effectiveCategoryId: kits.key,
        categoryContext: { key: kits.key, baseUrl: landing }, anuncios: [{ id: 'confirmed-leaf-item' }] };
    const fixture = pages => {
        const h = runnerFixture({ [wildcard]: parentPage, [brakeUrl]: parentPage, ...pages }, kits);
        const children = { [brakes.key]: [kits], [kits.key]: [] };
        h.runner.checkpoint.officialTaxonomy = { ancestry: [brakes, kits], children };
        h.runner.officialNavigation = navigation({ ancestry: [brakes, kits], children });
        h.runner.officialNavigation.routes.set(brakes.key, brakeUrl); h.runner.officialNavigation.routes.set(kits.key, wildcard);
        h.runner.discoverOfficialCategoryRoute = async () => null;
        return h;
    };
    const recovered = fixture({ [landing]: leafPage });
    recovered.runner.discoverOfficialCategoryRoute = async () => assert.fail('a confirmed neutral landing needs no keyword discovery');
    const page = await recovered.runner.readCategory(kits);
    assert.equal(page.effectiveCategoryId, kits.key);
    assert.deepEqual(recovered.visited, [wildcard, landing], 'only the exact observed neutral suffix is removed before extensive probes');

    let transitioning;
    transitioning = fixture({ [landing]: { categoryTrends: true, categoryBrowse: { key: kits.key, url: wildcard }, categoryDocumentIdentity: false, anuncios: [] },
        [wildcard]: () => transitioning.visited.filter(url => url === wildcard).length === 1 ? parentPage : leafPage });
    assert.equal((await transitioning.runner.readCategory(kits)).effectiveCategoryId, kits.key);
    assert.deepEqual(transitioning.visited, [wildcard, landing, wildcard], 'a landing may use only its emitted, ID-coupled Trends template');

    const wrong = fixture({ [landing]: parentPage });
    let primary;
    const read = wrong.runner.read.bind(wrong.runner);
    wrong.runner.read = async (...args) => { try { return await read(...args); } catch (error) { if (!primary) primary = error; throw error; } };
    wrong.runner.discoverOfficialCategoryRoute = async () => ({ ...kits, url: landing });
    await assert.rejects(wrong.runner.readCategory(kits), error => error === primary && error.categoryPage.effectiveCategoryId === brakes.key,
        'a neutral spelling cannot turn parent results into the requested leaf or discard the primary mismatch');
    assert.equal(wrong.visited.filter(url => url === landing).length, 1, 'discovery cannot repeat a normalized route already rejected');
    assert.deepEqual(wrong.visited, [wildcard, landing, brakeUrl]);

    for (const source of [landing, wildcard + '?q=kits', landing + 'keyword_NoIndex_True']) {
        const h = fixture({ [source]: parentPage });
        h.runner.officialCategoryUrl = async () => source;
        await assert.rejects(h.runner.readCategory(kits), error => error.code === 'category_scope_mismatch');
        assert.equal(h.visited.filter(url => url === source).length, 1, 'bare, query and keyword routes cannot produce another normalized guess');
        assert(h.visited.every(url => url === source || url === brakeUrl));
    }
    for (const kind of ['auth', 'access', 'abort']) {
        const h = fixture({ [landing]: { ...leafPage, ...(kind === 'auth' ? { authRequired: true } : {}) } });
        if (kind === 'access') h.runner.browser.getNavigationStatus = () => ({ url: h.runner.browser.getURL(), statusCode: h.runner.browser.getURL() === landing ? 403 : 200 });
        if (kind === 'abort') { const navigate = h.runner.browser.navigate; h.runner.browser.navigate = async url => { await navigate(url); if (url === landing) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); }; }
        await assert.rejects(h.runner.readCategory(kits), error => kind === 'auth' ? error.waitingLogin === true
            : kind === 'access' ? error.code === 'marketplace_http_403' && error.status === 403 : error.name === 'AbortError');
        assert.deepEqual(h.visited, [wildcard, landing], 'a security or cancellation barrier stops before ancestor probes');
    }
}

async function navigateUsingStableTrendsChildLinks() {
    const parts = node('MLB1934', 'Peças', cycling + 'pecas/');
    const base = parts.url + 'kits-motor/', wildcard = base + '*_NoIndex_True';
    const hub = node('MLB417791', 'Kits de Motor', wildcard);
    const child = node('MLB420386', 'Kits Elétricos', base + 'eletricos/');
    const sibling = node('MLB420395', 'Kits a Combustão', base + 'combustao/');
    const parentPage = { categoryDocumentIdentity: true, effectiveCategoryId: parts.key,
        categoryContext: { key: parts.key, baseUrl: parts.url }, anuncios: [{ id: 'ancestor-item' }] };
    const trends = { categoryTrends: true, categoryDocumentIdentity: false, effectiveCategoryId: '',
        categoryContext: { key: hub.key, baseUrl: base }, categoryBrowse: { key: hub.key, url: wildcard }, categories: [child, sibling],
        anuncios: [{ id: 'group-recommendation' }] };
    const fixture = (patch = {}) => {
        const h = runnerFixture({ [wildcard]: parentPage, [base]: poll => typeof patch === 'function' ? patch(trends, poll) : { ...trends, ...patch },
            [child.url]: { categoryDocumentIdentity: true, effectiveCategoryId: child.key, anuncios: [{ id: 'leaf-item' }] },
            [sibling.url]: { categoryDocumentIdentity: true, effectiveCategoryId: sibling.key, anuncios: [{ id: 'sibling-item' }] } }, child);
        const children = { [parts.key]: [hub], [hub.key]: [child, sibling], [child.key]: [], [sibling.key]: [] };
        h.runner.checkpoint.officialTaxonomy = { ancestry: [parts, hub, child], children };
        h.runner.officialNavigation = navigation({ ancestry: [parts, hub, child], children, read: (...args) => h.runner.read(...args) });
        h.runner.officialNavigation.routes.set(parts.key, parts.url); h.runner.officialNavigation.routes.set(hub.key, wildcard);
        h.runner.discoverOfficialCategoryRoute = async () => null;
        return h;
    };
    const valid = fixture();
    const page = await valid.runner.readCategory(node(child.key, child.nome));
    assert.equal(page.effectiveCategoryId, child.key, 'the destination still proves its own leaf identity');
    assert.deepEqual(valid.visited, [wildcard, base, child.url], 'the fallback follows one neutral landing and its observed child without reopening the failed wildcard');
    assert.equal(valid.runner.officialNavigation.links.get(hub.key)[0].key, child.key);
    assert.equal(trends.categoryDocumentIdentity, false); assert.equal(trends.effectiveCategoryId, '', 'Trends never receives the frozen parent ID as document proof');
    assert.equal(await valid.runner.officialNavigation.resolve(sibling.key), sibling.url);
    assert.deepEqual(valid.visited, [wildcard, base, child.url, base], 'the sibling must prove its own link on the working landing');
    const ordinaryDocument = fixture({ categoryTrends: false, categoryBrowse: null, categoryDocumentIdentity: true, effectiveCategoryId: hub.key });
    assert.equal(await ordinaryDocument.runner.officialNavigation.resolve(child.key), child.url,
        'the fallback also retains normal navigation when a real parent document proves its own ID');
    let reads = 0;
    const changing = fixture(value => ({ ...value, categories: ++reads === 2 ? [{ ...child, url: base + 'alternative/' }] : [child, sibling] }));
    assert.equal(await changing.runner.officialNavigation.resolve(child.key), child.url);
    assert.equal(reads, 4, 'an inconsistent child href resets the two-read stability guard');
    for (const [description, patch] of [
        ['missing child', { categories: [sibling] }],
        ['ambiguous child', { categories: [child, { ...child, url: base + 'alternative/' }] }],
        ['conflicting child ID', { categories: [{ ...child, key: 'MLB999' }] }],
        ['different context ID', { categoryContext: { key: parts.key, baseUrl: base } }],
        ['different context route', { categoryContext: { key: hub.key, baseUrl: parts.url } }],
        ['different browse ID', { categoryBrowse: { key: parts.key, url: wildcard } }],
        ['different browse route', { categoryBrowse: { key: hub.key, url: parts.url + '*_NoIndex_True' } }],
        ['conflicting own ID', { categoryDocumentIdentity: true, effectiveCategoryId: 'MLB999' }],
        ['identity conflict', { categoryIdentityConflict: true }],
        ['ordinary incomplete document', { categoryTrends: false, categoryBrowse: null }]
    ]) {
        const h = fixture(patch);
        await assert.rejects(h.runner.officialNavigation.resolve(child.key), error => error.code === 'category_scope_mismatch'
            && error.categoryPage.url === wildcard && error.categoryPage.effectiveCategoryId === parts.key, description);
        assert.deepEqual(h.visited, [wildcard, base], description + ' preserves the primary failure instead of forcing its wildcard');
    }
    const unrelatedAncestor = fixture();
    const execute = unrelatedAncestor.runner.browser.executeJavaScript;
    unrelatedAncestor.runner.browser.executeJavaScript = async (...args) => {
        const page = await execute(...args);
        return page.url === wildcard ? { ...page, effectiveCategoryId: 'MLB999', categoryContext: { key: 'MLB999', baseUrl: parts.url } } : page;
    };
    await assert.rejects(unrelatedAncestor.runner.officialNavigation.resolve(child.key), error => error.code === 'category_scope_mismatch');
    assert.deepEqual(unrelatedAncestor.visited, [wildcard], 'an unrelated own ID cannot authorize the parent landing fallback');
    for (const kind of ['auth', 'access', 'abort']) {
        const h = fixture(kind === 'auth' ? { authRequired: true } : {});
        if (kind === 'access') h.runner.browser.getNavigationStatus = () => ({ url: h.runner.browser.getURL(), statusCode: h.runner.browser.getURL() === base ? 403 : 200 });
        if (kind === 'abort') { const navigate = h.runner.browser.navigate; h.runner.browser.navigate = async url => { await navigate(url); if (url === base) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); }; }
        await assert.rejects(h.runner.officialNavigation.resolve(child.key), error => kind === 'auth' ? error.waitingLogin === true
            : kind === 'access' ? error.code === 'marketplace_http_403' && error.status === 403 : error.name === 'AbortError');
        assert.deepEqual(h.visited, [wildcard, base]);
    }
    const ordinary = fixture();
    ordinary.runner.officialNavigation.routes.set(hub.key, base);
    const offers = await ordinary.runner.readCategory(node(child.key, child.nome));
    assert.deepEqual(offers.anuncios, [{ id: 'leaf-item' }]);
    assert.deepEqual(ordinary.visited, [base, child.url], 'the observed child takes precedence over the generic listing of its group');
    const namedChild = { ...child, key: child.url };
    const named = fixture({ categories: [namedChild, sibling] });
    const edge = await named.runner.read(base, 'navigation', hub.key, child);
    assert.equal(named.polls(), 2);
    assert.deepEqual(edge.categoryTrendsChild, { parentKey: hub.key, key: child.key, url: child.url });
    assert.deepEqual(edge.categories, [namedChild], 'only the requested child has proved a stable link');
    const withoutIdentity = named.runner.browser.executeJavaScript;
    named.runner.browser.executeJavaScript = async () => ({ ...await withoutIdentity(), categoryDocumentIdentity: false, effectiveCategoryId: '' });
    await assert.rejects(named.runner.read(child.url), error => error.code === 'category_load_timeout',
        'the child route must confirm its own category ID even when the URL is a neutral landing');
    const homonym = { ...sibling, nome: child.nome };
    const partial = fixture({ categories: [namedChild] });
    partial.runner.checkpoint.officialTaxonomy.children[hub.key] = [child, homonym];
    for (const h of [partial, fixture({ categories: [sibling] }), fixture({ categories: [namedChild, homonym] })]) {
        await assert.rejects(h.runner.read(base, 'navigation', hub.key, child), error => error.code === 'category_scope_mismatch');
        assert.deepEqual(h.visited, [base, wildcard], 'without proof navigation still checks the emitted generic listing');
    }
    const typed = fixture({ categories: [child, homonym] });
    typed.runner.checkpoint.officialTaxonomy.children[hub.key] = [child, homonym];
    assert.deepEqual((await typed.runner.read(base, 'navigation', hub.key, child)).categories, [child]);
    const unstable = fixture((page, poll) => ({ ...page, categories: [{ ...child, url: base + 'alternative-' + poll + '/' }] }));
    await assert.rejects(unstable.runner.read(base, 'navigation', hub.key, child), error => error.code === 'category_scope_mismatch');
    assert.deepEqual(unstable.visited, [base, wildcard], 'a changing link cannot exhaust the normal wildcard option');
    const strict = fixture();
    await assert.rejects(strict.runner.read(base, 'category-transport', hub.key, { ...child, preferTrendsChildren: true }),
        error => error.code === 'category_scope_mismatch', 'the private navigation flag cannot verify a parent listing');
    const nextUrl = child.url + '_Desde_49';
    const saved = { categoryKey: child.key, url: child.url, nextUrl, hasNext: true };
    const alias = node(child.key, child.nome);
    for (const proven of [false, true]) {
        const resumed = runnerFixture({ [nextUrl]: { categoryDocumentIdentity: proven, effectiveCategoryId: proven ? child.key : '',
            anuncios: [{ id: 'next-offer' }] } }, alias);
        const result = resumed.runner.nextCategoryPage(saved);
        if (proven) assert.equal((await result).effectiveCategoryId, child.key);
        else await assert.rejects(result, error => error.code === 'category_load_timeout', 'a fresh process still verifies the next leaf document');
    }
}

async function recoverSharedAlignmentParent() {
    const suspension = node('MLB22648', 'Suspensão e Direção');
    const alignment = node('MLB458077', 'Peças de Ajuste de Queda');
    const arm = node('MLB458079', 'Braços'), bushing = node('MLB458084', 'Buchas');
    const base = 'https://lista.mercadolivre.com.br/acessorios-veiculos/pecas-carros-caminhonetes/suspensao-direcao/';
    const group = base + 'pecas-ajuste-queda/';
    const routes = [{ ...arm, url: group + 'bracos/' }, { ...bushing, url: group + 'buchas/' }];
    const children = { [alignment.key]: [arm, bushing], [arm.key]: [], [bushing.key]: [] };
    const ancestry = [node('MLB5672', 'Acessórios para Veículos'), node('MLB22693', 'Peças de Carros e Caminhonetes'), suspension, alignment];
    const setup = (parentId, status = 200) => {
        const h = runnerFixture({
            [base]: { categoryDocumentIdentity: true, effectiveCategoryId: suspension.key,
                categories: [node('MLB123', 'Outro ramo', base + 'outro/')] },
            [group]: { categoryDocumentIdentity: true, effectiveCategoryId: parentId, categories: routes },
            ...Object.fromEntries(routes.map(item => [item.url, { categoryDocumentIdentity: true,
                effectiveCategoryId: item.key, anuncios: [{ id: item.key + '-item' }] }]))
        }, alignment);
        h.runner.checkpoint.officialTaxonomy = { children, ancestry };
        h.runner.officialNavigation = navigation({ ancestry, children, read: (...args) => h.runner.read(...args) });
        h.runner.officialNavigation.routes.set(suspension.key, base);
        h.runner.browser.getNavigationStatus = () => ({ url: h.runner.browser.getURL(), statusCode: h.runner.browser.getURL() === group ? status : 200 });
        const discoveries = [];
        h.runner.discoverOfficialCategoryRoute = async (target, _error, ids) => {
            discoveries.push(target.key);
            if (target.key !== alignment.key) return null;
            assert.deepEqual(new Set(ids), new Set([arm.key, bushing.key]));
            return { ...alignment, url: group };
        };
        return { ...h, discoveries };
    };
    const good = setup(alignment.key);
    for (const leaf of [arm, bushing]) {
        good.runner.checkpoint.currentCategory = leaf;
        const result = await good.runner.readCategory(leaf);
        assert.equal(result.effectiveCategoryId, leaf.key);
        assert.deepEqual(result.anuncios, [{ id: leaf.key + '-item' }]);
    }
    assert.deepEqual(good.discoveries, [alignment.key], 'one confirmed parent serves both siblings');
    assert.deepEqual(good.visited, [base, group, ...routes.map(item => item.url)]);
    const wrong = setup('MLB458146');
    for (const leaf of [arm, bushing]) {
        wrong.runner.checkpoint.currentCategory = leaf;
        await assert.rejects(wrong.runner.readCategory(leaf), error => error.code === 'category_link_missing');
    }
    assert.equal(wrong.runner.officialNavigation.routes.has(alignment.key), false, 'a document from another branch cannot be cached');
    assert.deepEqual(wrong.discoveries, [alignment.key, arm.key, bushing.key]);
    const denied = setup(alignment.key, 403);
    await assert.rejects(denied.runner.readCategory(arm), error => error.code === 'marketplace_http_403');
    assert.deepEqual(denied.discoveries, [alignment.key], 'access denial stops discovery immediately');
}

async function observedListingCtaRequiresTheOfficialLeaf() {
    const source = 'https://lista.mercadolivre.com.br/fixture/folha/';
    const browse = source + '_NoIndex_True?original_category_landing=true';
    const leaf = node('MLB990188', 'Folha', source);
    const context = { key: leaf.key, baseUrl: source };
    const trends = { categoryTrends: true, categoryContext: context, listingUrl: browse, anuncios: [{ id: 'carousel' }] };
    const document = { categoryDocumentIdentity: true, effectiveCategoryId: leaf.key, categoryContext: context,
        anuncios: [{ id: 'confirmed-offer' }], listingUrl: source + 'outra-lista/' };
    const fixture = (start = trends, end = document) => runnerFixture({ [source]: start, [browse]: end }, leaf);
    const read = h => h.runner.read(source, 'category-route', leaf.key);
    const good = fixture();
    const results = await read(good);
    assert.deepEqual(results.anuncios, document.anuncios);
    assert.equal(results.listingUrl, '', 'a confirmed first page completes this transition');
    assert.deepEqual(good.visited, [source, browse]);

    for (const change of [
        { categoryContext: null }, { categoryContext: { ...context, key: 'MLB999' } },
        { categoryContext: { ...context, baseUrl: source + 'irmas/' } }, { categoryIdentityConflict: true },
        { categoryNotFound: true }, { categoryBrowse: { key: 'MLB999', url: source + '*_NoIndex_True' } },
        { listingUrl: browse + '&q=parte' }, { listingUrl: browse + '#ofertas' }, { listingUrl: source + '_Desde_49_NoIndex_True' },
        { listingUrl: source + 'extra/_NoIndex_True?original_category_landing=true' }
    ]) {
        const h = fixture({ ...trends, ...change });
        await assert.rejects(read(h));
        assert.deepEqual(h.visited, [source]);
    }
    const group = fixture();
    group.runner.checkpoint.officialTaxonomy.children[leaf.key] = [node('MLB990189', 'Filha')];
    await assert.rejects(read(group));
    assert.deepEqual(group.visited, [source], 'the direct call to collect all offers is limited to leaves');

    for (const end of [trends, { ...document, categoryDocumentIdentity: false }, { ...document, effectiveCategoryId: 'MLB999' },
        { ...document, categoryContext: null }, { ...document, categoryContext: { ...context, baseUrl: source + 'termo/' } },
        { ...document, anuncios: [], empty: false }]) {
        const h = fixture(trends, end);
        await assert.rejects(read(h));
        assert.deepEqual(h.visited, [source, browse], 'unproven destinations supply no offers and cannot trigger another CTA');
    }
    const denied = fixture();
    denied.runner.browser.getNavigationStatus = () => ({ url: denied.runner.browser.getURL(), statusCode: denied.runner.browser.getURL() === browse ? 403 : 200 });
    await assert.rejects(read(denied), error => error.status === 403);
    assert.deepEqual(denied.visited, [source, browse]);

    const template = source + '*_NoIndex_True';
    const parent = node('MLB990180', 'Grupo', 'https://lista.mercadolivre.com.br/fixture/');
    const both = { ...trends, categoryBrowse: { key: leaf.key, url: template } };
    const parentDocument = { categoryDocumentIdentity: true, effectiveCategoryId: parent.key,
        categoryContext: { key: parent.key, baseUrl: parent.url }, anuncios: [{ id: 'outside-leaf' }] };
    function dual(templateDocument, status = 200, actualTemplateUrl = template, start = both) {
        const h = runnerFixture({ [source]: start, [template]: { url: actualTemplateUrl, ...templateDocument }, [browse]: document }, leaf);
        h.runner.checkpoint.officialTaxonomy.ancestry = [parent, leaf];
        const browser = h.runner.browser, current = browser.getURL;
        browser.getURL = () => current() === template ? actualTemplateUrl : current();
        browser.getNavigationStatus = () => ({ url: browser.getURL(), statusCode: current() === template ? status : 200 });
        return h;
    }
    const first = dual(document);
    assert.deepEqual((await read(first)).anuncios, document.anuncios);
    assert.deepEqual(first.visited, [source, template]);
    for (const h of [dual(parentDocument), dual(parentDocument, 200, parent.url), dual({}), dual({}, 404)]) {
        assert.deepEqual((await read(h)).anuncios, document.anuncios);
        assert.deepEqual(h.visited, [source, template, browse], 'only the two links published for this leaf can be tried');
    }
    for (const start of [{ ...both, listingUrl: browse + '&q=termo' },
        { ...both, categoryBrowse: { key: parent.key, url: template } },
        { ...both, categoryBrowse: { key: leaf.key, url: parent.url + '*_NoIndex_True' } }]) {
        const h = dual(document, 200, template, start);
        await assert.rejects(read(h));
        assert.deepEqual(h.visited, [source], 'conflicting evidence cannot select either link');
    }
    for (const h of [dual({}, 401), dual({}, 403), dual({}, 429), dual({}, 500),
        dual({ authRequired: true, authReason: 'ml_login_required' }), dual({ ...document, anuncios: [] }),
        dual({ ...document, categoryIdentityConflict: true }), dual(parentDocument, 200, parent.url + 'outra-pagina/')]) {
        await assert.rejects(read(h));
        assert.deepEqual(h.visited, [source, template]);
    }
    const cancelled = dual({});
    const navigate = cancelled.runner.browser.navigate;
    cancelled.runner.browser.navigate = async (url, signal) => {
        await navigate(url, signal);
        if (url === template) cancelled.runner.controller.abort();
    };
    await assert.rejects(read(cancelled), error => error.name === 'AbortError');
    assert.deepEqual(cancelled.visited, [source, template]);
    const changed = dual(parentDocument);
    const browser = changed.runner.browser, current = browser.getURL, execute = browser.executeJavaScript.bind(browser);
    let leftTemplate = false;
    browser.getURL = () => leftTemplate ? parent.url : current();
    browser.executeJavaScript = async script => {
        const page = await execute(script);
        if (current() === template) { leftTemplate = true; return { ...page, url: parent.url }; }
        return page;
    };
    await assert.rejects(read(changed));
    assert.deepEqual(changed.visited, [source, template], 'leaving the committed template while it is being read stops the transition');
}

async function verifyPublishedRefrigerationLeaf(leaf, slug) {
    const department = node('MLB5726', 'Eletrodomésticos', 'https://www.mercadolivre.com.br/c/eletrodomesticos');
    const ancestry = [department, node('MLB1576', 'Refrigeração'), node('MLB438215', 'Peças e Acessórios'), leaf];
    const entry = 'https://lista.mercadolivre.com.br/eletrodomesticos/refrigeracao/pecas-acessorios/' + slug + '/';
    const browse = entry + '_NoIndex_True?original_category_landing=true';
    const fixture = (document, resultPage) => {
        const h = runnerFixture({ [department.url]: { categories: [], categoryFilterPresent: false },
            'https://lista.mercadolivre.com.br/eletrodomesticos/refrigeracao/pecas-acessorios/': {},
            'https://www.mercadolivre.com.br/categorias': { categoryTree: [{ ...department, children: [] }] },
            [entry]: document, [browse]: resultPage }, leaf);
        h.runner.checkpoint.officialTaxonomy = { ancestry, children: { [leaf.key]: [] } };
        h.runner.discoverOfficialCategoryRoute = async () => null;
        return h;
    };
    const trends = { categoryTrends: true, categoryDocumentIdentity: false,
        categoryContext: { key: leaf.key, baseUrl: entry }, anuncios: [{ id: 'carousel-only' }] };
    const noListing = fixture(trends);
    await assert.rejects(noListing.runner.readCategory(leaf), error => error.code === 'category_filters_unavailable');
    assert.equal(noListing.visited[0], entry, 'the published refrigeration leaf is tried even when the department cannot supply a route');

    const listing = { categoryDocumentIdentity: true, effectiveCategoryId: leaf.key,
        categoryContext: { key: leaf.key, baseUrl: entry }, anuncios: [{ id: 'scoped-listing-offer' }] };
    const confirmed = fixture(listing);
    assert.deepEqual((await confirmed.runner.readCategory(leaf)).anuncios, listing.anuncios);
    assert.deepEqual(confirmed.visited, [entry]);
    const fromLanding = fixture({ ...trends, listingUrl: browse }, listing);
    assert.deepEqual((await fromLanding.runner.readCategory(leaf)).anuncios, listing.anuncios);
    assert.deepEqual(fromLanding.visited, [entry, browse], 'Ver tudo opens the full list without consulting the department');
    const blockedList = fixture({ ...trends, listingUrl: browse }, listing);
    const browser = blockedList.runner.browser;
    browser.getNavigationStatus = () => ({ url: browser.getURL(), statusCode: browser.getURL() === browse ? 403 : 200 });
    await assert.rejects(blockedList.runner.readCategory(leaf), error => error.status === 403);
    assert.deepEqual(blockedList.visited, [entry, browse], 'a denied full list never publishes carousel ads');
    const homonym = fixture({ ...listing, effectiveCategoryId: 'MLB191717', categoryContext: { key: 'MLB191717', baseUrl: entry } });
    homonym.runner.prepareOfficialNavigation();
    assert.equal(await homonym.runner.readKnownCategory(leaf.key), null, 'the same name in another branch is not this leaf');
    const otherBranch = fixture(listing);
    otherBranch.runner.checkpoint.officialTaxonomy.ancestry = [department, node('MLB191717', leaf.nome), leaf];
    otherBranch.runner.prepareOfficialNavigation();
    assert.equal(await otherBranch.runner.readKnownCategory(leaf.key), null);
    assert.deepEqual(otherBranch.visited, [], 'only the complete published taxonomy path selects this entry');
    const denied = fixture(listing);
    denied.runner.browser.getNavigationStatus = () => ({ url: denied.runner.browser.getURL(), statusCode: 403 });
    await assert.rejects(denied.runner.readCategory(leaf), error => error.status === 403);
    assert.deepEqual(denied.visited, [entry], 'an access denial ends the attempt');
}

async function heavyVehicleHeatersUseThePublishedEntryForTheSavedJob() {
    const root = node('MLB5672', 'Acessórios para Veículos', 'https://www.mercadolivre.com.br/c/acessorios-para-veiculos');
    const heavyVehicles = node('MLB438364', 'Acessórios de Linha Pesada');
    const interior = node('MLB412365', 'Acessórios de Interior');
    const heaters = node('MLB456396', 'Aquecedores');
    const entry = 'https://lista.mercadolivre.com.br/acessorios-caminhoes-interior-aquecedores/';
    function fixture(document) {
        const h = runnerFixture({ [entry]: document }, heaters);
        Object.assign(h.runner.checkpoint, {
            categories: [], scope: { category: interior }, officialTaxonomy: {
                updatedAt: '2026-12-03T00:00:00Z', ancestry: [root, heavyVehicles, interior],
                children: { [interior.key]: [heaters], [heaters.key]: [] }
            }
        });
        return h;
    }
    const listing = { categoryDocumentIdentity: true, effectiveCategoryId: heaters.key,
        categoryContext: { key: heaters.key, baseUrl: entry }, anuncios: [{ id: 'truck-heater-offer' }] };
    const good = fixture(listing);
    assert.deepEqual(await good.runner.categoryReviewTarget(good.runner.checkpoint), { key: heaters.key, nome: heaters.nome, url: entry });
    assert.deepEqual((await good.runner.readCategory(heaters)).anuncios, listing.anuncios);
    assert.deepEqual(good.visited, [entry], 'resuming the interior group opens its current leaf directly');

    const homonym = node('MLB990711', 'Aquecedores');
    for (const document of [
        { ...listing, effectiveCategoryId: homonym.key, categoryContext: { key: homonym.key, baseUrl: entry } },
        { categoryTrends: true, categoryContext: listing.categoryContext, anuncios: [{ id: 'carousel-card' }] }
    ]) {
        const h = fixture(document);
        h.runner.prepareOfficialNavigation();
        assert.equal(await h.runner.readKnownCategory(heaters.key), null);
        assert.deepEqual(h.visited, [entry]);
    }
    const otherBranch = fixture(listing);
    otherBranch.runner.checkpoint.officialTaxonomy.ancestry = [root, node('MLB990712', 'Outra linha'), interior];
    otherBranch.runner.prepareOfficialNavigation();
    assert.equal(await otherBranch.runner.readKnownCategory(heaters.key), null);
    assert.deepEqual(otherBranch.visited, [], 'a different taxonomy path cannot select the truck heaters entry');
}

async function refrigerationGroupProvidesAnObservedChildRoute() {
    const root = node('MLB5726', 'Eletrodomésticos', 'https://www.mercadolivre.com.br/c/eletrodomesticos');
    const group = node('MLB438215', 'Peças e Acessórios');
    const filter = node('MLB271905', 'Filtros'), other = node('MLB271907', 'Dobradiças');
    const groupUrl = 'https://lista.mercadolivre.com.br/eletrodomesticos/refrigeracao/pecas-acessorios/';
    // Only the group is in the published map. The child href comes from this fixture document.
    const childUrl = groupUrl + 'link-publicado-na-fixture/';
    const groupDocument = { categoryTrends: true, categoryContext: { key: group.key, baseUrl: groupUrl },
        categoryNavigationHub: { version: 1, url: groupUrl, canonical: groupUrl, heading: group.nome },
        categories: [{ key: childUrl, nome: filter.nome, url: childUrl }], anuncios: [{ id: 'group-carousel' }] };
    const childDocument = { categoryDocumentIdentity: true, effectiveCategoryId: filter.key,
        categoryContext: { key: filter.key, baseUrl: childUrl }, anuncios: [{ id: 'filter-offer' }] };
    function fixture(parent, child) {
        const h = runnerFixture({ [groupUrl]: parent, [childUrl]: child, [root.url]: {},
            'https://www.mercadolivre.com.br/categorias': { categoryTree: [{ ...root, children: [] }] } }, filter);
        h.runner.checkpoint.scope.category = group;
        h.runner.checkpoint.officialTaxonomy = { ancestry: [root, node('MLB1576', 'Refrigeração'), group],
            children: { [group.key]: [filter, other], [filter.key]: [], [other.key]: [] } };
        h.runner.discoverOfficialCategoryRoute = async () => null;
        return h;
    }
    const good = fixture(groupDocument, childDocument);
    assert.deepEqual((await good.runner.readCategory(filter)).anuncios, childDocument.anuncios);
    assert.deepEqual(good.visited, [groupUrl, childUrl]);
    const wrongGroup = fixture({ ...groupDocument, categoryContext: { key: 'MLB1576', baseUrl: groupUrl } }, childDocument);
    await assert.rejects(wrongGroup.runner.readCategory(filter));
    assert.equal(wrongGroup.visited.includes(childUrl), false);
    const wrongChild = fixture(groupDocument, { ...childDocument, effectiveCategoryId: other.key });
    await assert.rejects(wrongChild.runner.readCategory(filter));
    assert.equal(wrongChild.visited.includes(childUrl), true);
}

async function agriculturalPartsGroupOpensTheRequestedChild() {
    const root = node('MLB271599', 'Agro', 'https://www.mercadolivre.com.br/c/agro');
    const group = node('MLB442351', 'Peças Maquinaria Agrícola');
    const feeders = node('MLB457205', 'Alimentadores'), batteries = node('MLB442384', 'Baterias');
    const groupUrl = 'https://lista.mercadolivre.com.br/agro/pecas-maquinaria-agricola/';
    const wildcard = groupUrl + '*_NoIndex_True';
    // Deliberately different from the label: only the href on the group can select this offer list.
    const feederUrl = groupUrl + 'link-observado-fixture/';
    const groupDocument = { categoryTrends: true, categoryContext: { key: group.key, baseUrl: groupUrl },
        categoryBrowse: { key: group.key, url: wildcard }, categories: [{ ...feeders, url: feederUrl }],
        anuncios: [{ id: 'unrelated-group-promotion' }] };
    const ancestor = { categoryDocumentIdentity: true, effectiveCategoryId: root.key, anuncios: [{ id: 'unrelated-agro-offer' }] };
    const leaf = { categoryDocumentIdentity: true, effectiveCategoryId: feeders.key, anuncios: [{ id: 'feeder-offer' }] };
    function fixture(parent, target = leaf) {
        const h = runnerFixture({ [groupUrl]: parent, [feederUrl]: target, [wildcard]: ancestor, [root.url]: ancestor,
            'https://www.mercadolivre.com.br/categorias': { categoryTree: [{ ...root, children: [] }] } }, feeders);
        h.runner.checkpoint.scope.category = group;
        h.runner.checkpoint.officialTaxonomy = { ancestry: [root, group],
            children: { [group.key]: [feeders, batteries], [feeders.key]: [], [batteries.key]: [] } };
        h.runner.discoverOfficialCategoryRoute = async () => null;
        return h;
    }
    const good = fixture(groupDocument);
    assert.deepEqual((await good.runner.readCategory(feeders)).anuncios, leaf.anuncios);
    assert.deepEqual(good.visited, [groupUrl, feederUrl], 'use the observed child before the group wildcard can redirect to Agro');
    const badTarget = fixture(groupDocument, ancestor);
    await assert.rejects(badTarget.runner.readCategory(feeders));
    assert(badTarget.visited.includes(feederUrl), 'even an exact parent link needs the correct destination');
    const wrongParent = fixture({ ...groupDocument, categoryContext: { ...groupDocument.categoryContext, key: root.key } });
    await assert.rejects(wrongParent.runner.readCategory(feeders));
    assert(!wrongParent.visited.includes(feederUrl), 'an Agro landing must not supply child offers');
    const denied = fixture(groupDocument);
    denied.runner.browser.getNavigationStatus = () => ({ url: denied.runner.browser.getURL(), statusCode: 403 });
    denied.runner.prepareOfficialNavigation();
    await assert.rejects(denied.runner.readKnownCategory(group.key, feeders), error => error.status === 403);
    assert.deepEqual(denied.visited, [groupUrl], 'a denied group response cannot authorize its child');
}

(async () => {
    await agriculturalPartsGroupOpensTheRequestedChild();
    await heavyVehicleHeatersUseThePublishedEntryForTheSavedJob();
    await refrigerationGroupProvidesAnObservedChildRoute();
    await observedListingCtaRequiresTheOfficialLeaf();
    await verifyPublishedRefrigerationLeaf(node('MLB271848', 'Borrachas'), 'borrachas');
    await verifyPublishedRefrigerationLeaf(node('MLB455782', 'Capas para Freezers'), 'capas-freezers');
    await verifyPublishedRefrigerationLeaf(node('MLB271907', 'Dobradiças'), 'dobradicas');
    await persistentCategoryRoutesRequireFreshDocuments();
    await rejectedGroupRouteSurvivesADeniedDepartment();
    await loadedDepartmentCanUseItsDirectoryGroup();
    await recoverSharedAlignmentParent();
    await expandedCategoryPages();
    await homonymousAlignmentPartsRequireOfficialIds();
    await runnerTrendsTransition();
    await runnerExpandedOptionsWaitForDestination();
    await observedMissingRoutesStayCandidates();
    await observedLegacyPathRequiresDestinationIdentity();
    await staticHubOnlySuppliesObservedChildLinks();
    await navigationChildLinksDoNotReplaceDocumentIdentity();
    await cachedSiblingLinksSurviveFailedRefresh();
    await neutralLandingMustProveTheLeaf();
    await navigateUsingStableTrendsChildLinks();
    console.log('Pesquisa de Mercado navigation: observed NoIndex routes, category IDs, safe expanded filters and proven Trends transitions OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
