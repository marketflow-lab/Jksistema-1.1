'use strict';

const { departmentPermalink } = require('./pesquisa-mercado-category-navigation');
const HOME_URL = 'https://www.mercadolivre.com.br/';
const SEARCH_ACTION = 'https://www.mercadolivre.com.br/jm/search';
const ID = /^MLB\d+$/;
const label = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const navigationContextChanged = error => /execution context was destroyed|cannot find context with specified id|context.*(?:destroyed|invalidated)/i.test(String(error && error.message || ''));

function entryPageKey(url) {
    return String(url || '').replace(/^https:\/\/www\.mercadolivre\.com\.br\//, 'https://mercadolivre.com.br/').replace(/\/$/, '');
}

function publicUrl(value) {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || !/(^|\.)mercadolivre\.com\.br$/i.test(url.hostname)
            || url.username || url.password || url.port && url.port !== '443'
            || [...url.searchParams.keys()].some(key => /token|password|senha|secret|authorization|api[_-]?key|cookie/i.test(key))) return '';
        url.hash = '';
        for (const key of ['tracking_id', 'position', 'polycard_client', 'sid', 'reco_id', 'searchVariation']) url.searchParams.delete(key);
        url.searchParams.sort();
        return url.href;
    } catch (_error) { return ''; }
}

function itemUrl(value, expectedId) {
    const normalized = publicUrl(value);
    if (!normalized) return '';
    const url = new URL(normalized), ids = new Set();
    if (!/\/MLB-\d+(?:-|\/|$)|\/(?:p|up)\/MLBU?\d+(?:\/|$)/i.test(url.pathname)) return '';
    for (const match of url.pathname.matchAll(/\/(MLB-\d+)(?=-|\/|$)/g)) ids.add(match[1].replace('-', ''));
    for (const key of ['wid', 'item_id']) for (const id of url.searchParams.getAll(key)) {
        if (!ID.test(id)) return '';
        ids.add(id);
    }
    if (ids.size > 1 || expectedId && ids.size && !ids.has(expectedId)) return '';
    return { url: normalized, id: ids.size === 1 ? [...ids][0] : '' };
}

function submitObservedSearch(term, action) {
    const forms = [...document.forms].filter(form => form.action === action && form.method.toLowerCase() === 'get');
    const matches = forms.map(form => ({ form, input: form.querySelector('input[name="as_word"]') }))
        .filter(({ form, input }) => input && !input.disabled && ['text', 'search'].includes(input.type)
            && typeof form.requestSubmit === 'function'
            && ![...form.elements].some(element => element.name && element.name !== 'as_word'
                && !element.disabled && !['submit', 'button'].includes(element.type)
                && !(element.type === 'radio' && (!element.checked || element.name === 'navigations-options'))));
    if (matches.length !== 1) return false;
    const { form, input } = matches[0];
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, term);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    form.requestSubmit();
    return true;
}

function publicBreadcrumbs() {
    let containers = [...document.querySelectorAll('.andes-breadcrumb')];
    if (!containers.length) containers = [...document.querySelectorAll('.ui-pdp-breadcrumb')];
    containers = containers.filter(node => !containers.some(other => other !== node && other.contains(node)));
    return {
        url: location.href,
        canonical: document.querySelector('link[rel="canonical"]')?.href || '',
        groups: containers.slice(0, 4).map(container => [...container.querySelectorAll('a[href]')].slice(0, 40)
            .map(anchor => ({ nome: (anchor.textContent || '').replace(/\s+/g, ' ').trim(), url: anchor.href })))
    };
}

function categoryUrl(value) {
    const normalized = publicUrl(value);
    if (!normalized) return '';
    const url = new URL(normalized);
    let path;
    try { path = decodeURIComponent(url.pathname); } catch (_error) { return ''; }
    if (url.hostname !== 'lista.mercadolivre.com.br' || url.search || path === '/'
        || /\*|\$query|(?:^|\/)_[^/]+|_(?:Desde|NoIndex|OrderId|DisplayType|CustId|SellerId)_|\/MLB-\d+|\/(?:p|up|perfil|loja)(?:\/|$)/i.test(path)) return '';
    return normalized;
}

function routeFromQueryFilter(page, currentUrl, expected) {
    const normalized = publicUrl(currentUrl);
    if (!normalized) return { route: null, ambiguous: false };
    const source = new URL(normalized), query = [...source.searchParams.entries()], match = source.pathname.match(/^\/([^/]+)\/?$/);
    if (source.hostname !== 'lista.mercadolivre.com.br' || !match
        || query.length && (query.length !== 1 || query[0][0] !== 'sb' || query[0][1] !== 'all_mercadolibre')) return { route: null, ambiguous: false };
    let term;
    try { term = decodeURIComponent(match[1]); } catch (_error) { return { route: null, ambiguous: false }; }
    if (!term || /[/*]|\$query|(?:^|_)\w+_|^_/i.test(term)) return { route: null, ambiguous: false };
    const suffix = match[1] + '_NoIndex_True', routes = new Map();
    for (const node of Array.isArray(page.categories) ? page.categories.slice(0, 1000) : []) {
        if (!node || node.key !== expected.key || label(node.nome) !== label(expected.nome)) continue;
        const href = publicUrl(node.url);
        if (!href) continue;
        const filtered = new URL(href);
        if (filtered.hostname !== source.hostname || filtered.search || !filtered.pathname.endsWith('/' + suffix)) continue;
        // The filter supplies the entire category path. Remove only the exact
        // observed query component; no category slug is derived from its name.
        filtered.pathname = filtered.pathname.slice(0, -suffix.length);
        const candidate = categoryUrl(filtered.href);
        if (candidate) routes.set(candidate, { key: expected.key, nome: expected.nome, url: candidate });
    }
    return { route: routes.size === 1 ? [...routes.values()][0] : null, ambiguous: routes.size > 1 };
}

function routeFromBreadcrumbs(snapshot, expected, ancestors) {
    const routes = new Map();
    for (const group of Array.isArray(snapshot.groups) ? snapshot.groups.slice(0, 4) : []) {
        if (!Array.isArray(group)) continue;
        for (let index = 0; index < Math.min(group.length, 40); index += 1) {
            const node = group[index];
            if (!node || label(node.nome) !== label(expected.nome)) continue;
            const candidate = categoryUrl(node.url);
            if (!candidate || index === 0) continue;
            const target = new URL(candidate), targetPath = target.pathname.replace(/\/+$/, '');
            let previousPath = '', previousLabelIndex = -1, valid = true;
            for (const [ancestorIndex, ancestor] of group.slice(0, index).entries()) {
                const rootHref = publicUrl(ancestor && ancestor.url), rootUrl = rootHref && new URL(rootHref);
                if (ancestorIndex === 0 && rootUrl && ['www.mercadolivre.com.br', 'mercadolivre.com.br'].includes(rootUrl.hostname)
                    && !rootUrl.search && /^\/c\/[^/]+\/?$/.test(rootUrl.pathname)) {
                    const knownRoot = publicUrl(ancestors[0].url), text = label(ancestor.nome);
                    const exactRoot = knownRoot && entryPageKey(knownRoot) === entryPageKey(rootHref);
                    if (text !== label(ancestors[0].nome) && !(exactRoot && /^(?:\.{3}|…)$/.test(text))
                        || knownRoot && new URL(knownRoot).pathname.startsWith('/c/') && !exactRoot) { valid = false; break; }
                    previousLabelIndex = 0;
                    continue;
                }
                const href = categoryUrl(ancestor && ancestor.url);
                if (!href) { valid = false; break; }
                const parsed = new URL(href), path = parsed.pathname.replace(/\/+$/, '');
                if (parsed.origin !== target.origin || !targetPath.startsWith(path + '/')
                    || previousPath && !path.startsWith(previousPath + '/')) { valid = false; break; }
                previousPath = path;
                const text = label(ancestor.nome);
                if (!text || /^(?:\.{3}|…)$/.test(text)) continue;
                const position = ancestors.findIndex((entry, offset) => offset > previousLabelIndex && label(entry.nome) === text);
                if (position < 0) { valid = false; break; }
                previousLabelIndex = position;
            }
            if (valid) routes.set(candidate, { key: expected.key, nome: expected.nome, url: candidate });
        }
    }
    return { route: routes.size === 1 ? [...routes.values()][0] : null, ambiguous: routes.size > 1 };
}

function exactSeeds(page, categoryIds) {
    const categories = new Map(), urls = new Map();
    for (const item of Array.isArray(page.categoryItems) ? page.categoryItems.slice(0, 1000) : []) {
        if (!item || !ID.test(item.id || '') || !ID.test(item.categoryId || '')) continue;
        if (!categories.has(item.id)) categories.set(item.id, item.categoryId);
        else if (categories.get(item.id) !== item.categoryId) categories.set(item.id, '');
    }
    for (const item of Array.isArray(page.anuncios) ? page.anuncios.slice(0, 1000) : []) {
        if (!item || !categoryIds.has(categories.get(item.id))) continue;
        const target = itemUrl(item.url, item.id);
        if (!target || target.id !== item.id) continue;
        if (!urls.has(item.id)) urls.set(item.id, item.url);
        else if (publicUrl(urls.get(item.id)) !== target.url) urls.set(item.id, '');
    }
    return [...urls].filter(([, url]) => url).slice(0, 3).map(([id, url]) => ({ id, url }));
}

const noRoute = Object.freeze({ outcome: 'unconfirmed', route: null });
const ambiguous = Object.freeze({ outcome: 'ambiguous', route: null });

async function discoverCategoryRouteResult({ browser, scripts, expected, ancestry, seedCategoryIds = [], useHomeSearch = false,
    deniedEntryUrl = '', wait, signal, assertNavigation }) {
    if (!expected || !ID.test(expected.key || '') || typeof expected.nome !== 'string' || !expected.nome.trim() || expected.nome.length > 400
        || !Array.isArray(ancestry) || !ancestry.length || ancestry.length > 32
        || ancestry.some(node => !node || !ID.test(node.key || '') || typeof node.nome !== 'string' || !node.nome.trim())
        || new Set(ancestry.map(node => node.key)).size !== ancestry.length) return noRoute;
    const ancestors = ancestry.at(-1).key === expected.key ? ancestry.slice(0, -1) : ancestry;
    if (!ancestors.length || ancestors.some(node => node.key === expected.key)) return noRoute;
    // A parent breadcrumb can also be observed on an item in a confirmed child.
    // These items supply navigation evidence only and never enter the ranking.
    const categoryIds = new Set([expected.key, ...seedCategoryIds.filter(key => ID.test(key))]);
    const parentName = ancestors.at(-1).nome;
    // Use the published search form. The public directory is unnecessary for a search.
    const searchEntry = useHomeSearch === true ? HOME_URL : departmentPermalink(ancestors[0].url) || HOME_URL;
    const entryKey = entryPageKey(searchEntry);
    const domainName = (ancestors[1] || ancestors[0]).nome;
    const contextualTerm = names => {
        const seen = new Set();
        return names.map(name => name.replace(/\s+/g, ' ').trim()).filter(name => {
            const key = label(name);
            if (seen.has(key)) return false;
            seen.add(key); return true;
        }).join(' ');
    };
    // A broad parent label (for example, Freios) can leave the requested
    // domain. Both bounded queries retain the leaf and its taxonomy context.
    const terms = [...new Map([contextualTerm([expected.nome, parentName, domainName]), contextualTerm([expected.nome, domainName])]
        .filter(term => term.length <= 800).map(term => [label(term), term])).values()];
    const controller = new AbortController();
    const abortError = () => Object.assign(new Error('Descoberta de categoria interrompida.'), { name: 'AbortError' });
    const timeoutError = () => Object.assign(new Error('Tempo de descoberta de categoria esgotado.'), { discoveryTimedOut: true });
    const forwardAbort = () => controller.abort();
    signal?.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), 60000);
    const check = () => { if (signal?.aborted) throw abortError(); if (controller.signal.aborted) throw timeoutError(); };
    const step = async operation => {
        check();
        let rejectAbort;
        const interrupted = new Promise((_resolve, reject) => { rejectAbort = () => reject(signal?.aborted ? abortError() : timeoutError()); controller.signal.addEventListener('abort', rejectAbort, { once: true }); });
        try { const result = await Promise.race([Promise.resolve().then(operation), interrupted]); check(); return result; }
        finally { controller.signal.removeEventListener('abort', rejectAbort); }
    };
    const pause = () => step(() => wait ? wait(350, controller.signal) : new Promise(resolve => setTimeout(resolve, 350)));
    const checkAccess = () => {
        assertNavigation?.();
        const status = browser.getNavigationStatus?.();
        if (!status || ![401, 403, 429].includes(status.statusCode)) return;
        const url = publicUrl(status.url);
        if (!url || !status.didNotCommit && url !== publicUrl(browser.getURL())) return;
        if (status.statusCode === 401) {
            throw Object.assign(new Error('ml_login_required'), { waitingLogin: true, reason: 'ml_login_required', status: 401 });
        }
        throw Object.assign(new Error('O Mercado Livre bloqueou temporariamente a pagina de descoberta.'), {
            code: 'category_access_denied', categoryUnavailable: true, navigationDependencyKey: expected.key, status: status.statusCode
        });
    };
    const assertPageAccess = page => {
        if (page?.authRequired || page?.avantAuthRequired) {
            const reason = page.authReason || (page.authRequired ? 'ml_login_required' : 'avant_login_required');
            throw Object.assign(new Error(reason), { waitingLogin: true, reason });
        }
    };
    const pageState = async () => {
        checkAccess();
        let page;
        try { page = await step(() => browser.executeJavaScript(scripts.discoveryScript())); }
        catch (error) { if (navigationContextChanged(error)) return { page: {}, url: '', settled: false }; throw error; }
        checkAccess();
        if (!page || typeof page !== 'object') return { page: {}, url: '', settled: false };
        assertPageAccess(page);
        const actual = publicUrl(browser.getURL()), observed = publicUrl(page.url);
        return { page, url: actual, settled: !!actual && actual === observed && page.readyState !== 'loading'
            && !(typeof browser.isLoading === 'function' && browser.isLoading()) };
    };
    try {
        check();
        if (useHomeSearch === true) {
            const current = browser.getURL();
            const deniedEntry = publicUrl(deniedEntryUrl);
            const deniedResponse = deniedEntry && browser.getNavigationStatus?.();
            const isDeniedEntry = response => response?.statusCode === 403 && publicUrl(response.url) === deniedEntry;
            // A committed 403 page can still display a verification request.
            if (isDeniedEntry(deniedResponse) && (deniedResponse.didNotCommit || publicUrl(current) === deniedEntry)
                && entryPageKey(deniedEntry) !== entryKey) {
                if (!deniedResponse.didNotCommit) {
                    const page = await step(() => browser.executeJavaScript(scripts.discoveryScript()));
                    if (publicUrl(browser.getURL()) !== deniedEntry || !isDeniedEntry(browser.getNavigationStatus?.())) {
                        checkAccess();
                        return noRoute;
                    }
                    if (publicUrl(page?.url) === deniedEntry) assertPageAccess(page);
                }
                await step(() => browser.navigate(searchEntry, controller.signal));
            } else if (current && current !== 'about:blank' && entryPageKey(current) !== entryKey) {
                checkAccess();
                if (!publicUrl(current) || !(await pageState()).settled) return noRoute;
            }
        }
        let seeds = [];
        for (const term of terms.slice(0, 2)) {
            checkAccess();
            if (entryPageKey(browser.getURL()) !== entryKey) await step(() => browser.navigate(searchEntry, controller.signal));
            let submitted = false;
            for (let poll = 0; poll < 20; poll += 1) {
                await pause();
                const state = await pageState();
                if (!state.settled) continue;
                if (entryPageKey(state.url) !== entryKey) return noRoute;
                try { submitted = await step(() => browser.executeJavaScript(`(${submitObservedSearch.toString()})(${JSON.stringify(term)},${JSON.stringify(SEARCH_ACTION)})`)); }
                catch (error) {
                    if (!navigationContextChanged(error)) throw error;
                    // requestSubmit may replace its own execution context. Do
                    // not submit twice; require the result document to settle.
                    submitted = true;
                }
                if (submitted) break;
            }
            if (!submitted) return noRoute;
            let previous = '', stable = 0, searchUrl = '';
            for (let poll = 0; poll < 24; poll += 1) {
                await pause();
                const state = await pageState();
                if (!state.settled || entryPageKey(state.url) === entryKey) { previous = ''; stable = 0; continue; }
                if (new URL(state.url).hostname !== 'lista.mercadolivre.com.br') return noRoute;
                if (searchUrl && searchUrl !== state.url) return noRoute;
                searchUrl = state.url;
                if (state.page.categoryConflictingRouteIds?.includes(expected.key)) return ambiguous;
                const filtered = routeFromQueryFilter(state.page, state.url, expected);
                if (filtered.ambiguous) return ambiguous;
                const found = exactSeeds(state.page, categoryIds), signature = JSON.stringify([state.url, filtered.route, found]);
                stable = signature === previous ? stable + 1 : 1; previous = signature;
                if (filtered.route && stable >= 2) return { outcome: 'candidate', route: filtered.route };
                if (found.length && stable >= 2) { seeds = found; break; }
            }
            if (seeds.length) break;
        }
        const routes = new Map();
        for (const seed of seeds.slice(0, 3)) {
            await step(() => browser.navigate(seed.url, controller.signal));
            let previous = '', stable = 0, openedUrl = '';
            for (let poll = 0; poll < 24; poll += 1) {
                await pause();
                const state = await pageState();
                if (!state.settled) { previous = ''; stable = 0; continue; }
                const opened = itemUrl(state.url, seed.id);
                if (!opened) return noRoute;
                if (openedUrl && openedUrl !== state.url) return noRoute;
                openedUrl = state.url;
                const snapshot = await step(() => browser.executeJavaScript(`(${publicBreadcrumbs.toString()})()`));
                if (publicUrl(snapshot.url) !== state.url || publicUrl(browser.getURL()) !== state.url) return noRoute;
                const canonical = itemUrl(snapshot.canonical, seed.id);
                if (!canonical || !opened.id && !canonical.id) return noRoute;
                const breadcrumb = routeFromBreadcrumbs(snapshot, expected, ancestors);
                if (breadcrumb.ambiguous) return ambiguous;
                const candidate = breadcrumb.route, signature = JSON.stringify([state.url, candidate]);
                stable = signature === previous ? stable + 1 : 1; previous = signature;
                if (candidate && stable >= 2) { routes.set(candidate.url, candidate); break; }
            }
        }
        // Only an observed route is returned. The caller must validate its final
        // document ID with read(); keyword search results never become results.
        if (routes.size === 1) return { outcome: 'candidate', route: [...routes.values()][0] };
        return routes.size ? ambiguous : noRoute;
    } catch (error) {
        if (signal?.aborted) throw abortError();
        if (error.waitingLogin || error.code === 'marketplace_http_403' || error.code === 'marketplace_http_429') throw error;
        assertNavigation?.();
        if (error.discoveryTimedOut || controller.signal.aborted) return { outcome: 'timeout', route: null };
        if (['category_access_denied', 'research_chrome_cleanup_pending'].includes(error.code)) throw error;
        if (error.code === 'category_load_timeout' || error.name === 'TimeoutError') return { outcome: 'timeout', route: null };
        return noRoute;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forwardAbort);
    }
}

async function discoverCategoryRoute(options) {
    return (await discoverCategoryRouteResult(options)).route;
}

module.exports = { discoverCategoryRoute, discoverCategoryRouteResult };
