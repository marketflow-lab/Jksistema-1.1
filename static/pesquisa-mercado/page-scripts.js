(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && module.exports) module.exports = factory(null, require);
    else root.PesquisaMercadoPageScripts = factory(root, null);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, nodeRequire) {
    'use strict';
    let nodeRegistry;

    function defaultRender(name, params) {
        if (root && root.FavoritosV2 && root.FavoritosV2.browser.pageScripts) {
            return root.FavoritosV2.browser.pageScripts.render(name, params);
        }
        if (!nodeRequire) throw new Error('Scripts do Avant Pro indisponiveis.');
        if (!nodeRegistry) {
            // These are the same versioned templates used by Favoritos, not page input.
            const fs = nodeRequire('fs'), path = nodeRequire('path'), vm = nodeRequire('vm');
            const context = { window: {} };
            const directory = path.join(__dirname, '..', 'favoritos', 'v2', 'browser', 'page-scripts');
            for (const file of ['runtime.js', 'template-bundle-06.js', 'template-bundle-09.js', 'template-bundle-10.js']) {
                vm.runInNewContext(fs.readFileSync(path.join(directory, file), 'utf8'), context, { filename: file, timeout: 1000 });
            }
            nodeRegistry = context.window.FavoritosV2.browser.pageScripts;
        }
        return nodeRegistry.render(name, params);
    }

    function mercadoLivreRouteAuthReason(pathname) {
        if (/\/(?:captcha|account-verification|challenge)(?:\/|$)/i.test(pathname)) return 'ml_verification_required';
        return /\/login(?:\/|$)/i.test(pathname) ? 'ml_login_required' : '';
    }

    function visibleAuthControl(node) {
        if (node.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        if (typeof node.checkVisibility === 'function') {
            return node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        }
        const style = getComputedStyle(node);
        return style.visibility === 'visible' && Number(style.opacity) > 0;
    }

    function readMercadoLivreAuth(routeAuthReason, visible) {
        if (location.protocol !== 'https:' || !/(^|\.)mercadolivre\.com\.br$/i.test(location.hostname)) return '';
        const routeReason = routeAuthReason(location.pathname);
        if (routeReason) return routeReason;
        const rendered = selector => Array.from(document.querySelectorAll(selector))
            .some(node => !node.closest('[class*="avantpro" i], [id*="avantpro" i]') && visible(node));
        if (rendered('[data-testid="captcha"], iframe[src*="captcha" i]')) return 'ml_verification_required';
        if (rendered('#login_user_form, input[type="password"], form[action*="login" i]')) return 'ml_login_required';
        const body = document.body;
        // A redirect response can arrive as HTTP 200 at the original URL.
        // Recognize the response without following or returning its destination.
        if (!body || document.querySelector('main') || body.children.length !== 1 || body.firstElementChild.tagName !== 'P') return '';
        const text = String(body.innerText || body.textContent || '').replace(/\s+/g, ' ').trim();
        if (text.length > 2000 || !/^Found\. Redirecting to https:\/\//i.test(text)) return '';
        const paragraph = body.firstElementChild, links = paragraph.querySelectorAll('a[href]');
        if (links.length > 1 || Array.from(paragraph.querySelectorAll('*')).some(element => element.tagName !== 'A')) return '';
        try {
            const target = new URL(text.replace(/^Found\. Redirecting to\s+/i, ''));
            if (target.protocol === 'https:' && target.hostname === 'www.mercadolivre.com.br'
                && !target.username && !target.password && (!target.port || target.port === '443')
                && /^\/captcha(?:\/|$)/i.test(target.pathname)
                && (!links.length || new URL(links[0].href).href === target.href)) return 'ml_verification_required';
        } catch (_error) {}
        return '';
    }

    const mercadoLivreAuthScript = () => '(' + readMercadoLivreAuth.toString() + ')('
        + mercadoLivreRouteAuthReason.toString() + ',' + visibleAuthControl.toString() + ')';

    function normalizeMarketplaceLink(url) {
        const fragment = url.hash.slice(1);
        let offerSelectors = new URLSearchParams(fragment).getAll('wid');
        if (!offerSelectors.length && fragment) {
            try { offerSelectors = new URLSearchParams(decodeURIComponent(fragment)).getAll('wid'); } catch (_error) {}
        }
        for (const value of offerSelectors) {
            const wid = value.toUpperCase();
            if (/^MLB\d{6,}$/.test(wid) && !url.searchParams.getAll('wid').some(item => item.toUpperCase() === wid)) {
                url.searchParams.append('wid', wid);
            }
        }
        url.hash = '';
        for (const key of ['tracking_id', 'position', 'polycard_client', 'sid', 'reco_id', 'searchVariation']) url.searchParams.delete(key);
        return url.href;
    }

    // Self contained: serialized into the Mercado Livre renderer. Never follows pagination.
    function readPage(mlAuthReason, visibleAuthControl, normalizeMarketplaceLink, options) {
        const clean = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
        const norm = value => clean(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const nodes = (selector, scope) => Array.from((scope || document).querySelectorAll(selector));
        const absolute = value => {
            if (!clean(value)) return '';
            try {
                const url = new URL(value, location.href);
                if (url.protocol !== 'https:' || !/(^|\.)mercadolivre\.com\.br$/i.test(url.hostname)) return '';
                return normalizeMarketplaceLink(url);
            } catch (_error) { return ''; }
        };
        const vehicleStockUrl = value => {
            const candidate = absolute(value);
            if (!candidate) return '';
            const parsed = new URL(candidate);
            return parsed.hostname === 'lista.mercadolivre.com.br' && !parsed.username && !parsed.password
                && (!parsed.port || parsed.port === '443') && !parsed.search
                && /^\/veiculos\/_CustId_\d+\/?$/.test(parsed.pathname) ? candidate : '';
        };
        const sellerPageUrl = value => {
            const candidate = absolute(value);
            if (!candidate) return '';
            const parsed = new URL(candidate);
            const slug = parsed.pathname.match(/^\/pagina\/([\w-]+)\/?$/i);
            return slug && /^(?:www|lista)\.mercadolivre\.com\.br$/.test(parsed.hostname)
                && !parsed.username && !parsed.password && !parsed.port
                ? 'https://www.mercadolivre.com.br/pagina/' + slug[1].toLowerCase() : '';
        };
        const identity = value => {
            const url = absolute(value);
            const ids = new Set();
            for (const match of url.matchAll(/_(?:CustId|SellerId)_(\d+)/gi)) ids.add(match[1]);
            if (url) for (const [key, id] of new URL(url).searchParams) if (/^(?:seller_id|cust_?id)$/i.test(key) && /^\d+$/.test(id)) ids.add(id);
            if (ids.size > 1) return { id: '', perfilUrl: '', store: false, conflict: true };
            const match = ids.size ? [null, [...ids][0]] : null;
            const sellerPage = url && new URL(url).pathname.startsWith('/pagina/') && sellerPageUrl(url);
            if (sellerPage) return { id: match ? match[1] : '', perfilUrl: sellerPage, store: false };
            const profile = url.match(/^(https:\/\/[^/]+\/perfil\/[^/?#]+)/i);
            const store = url.match(/^https:\/\/[^/]+\/loja\/([^/?#]+)/i);
            if (store) return { id: '', claimedId: match && match[1], perfilUrl: 'https://www.mercadolivre.com.br/loja/' + store[1].toLowerCase(), store: true };
            return { id: match ? match[1] : '', perfilUrl: profile ? profile[1].replace(/\/$/, '') : (match ? vehicleStockUrl(url) || 'https://lista.mercadolivre.com.br/_CustId_' + match[1] : ''), store: false };
        };
        const offerId = value => {
            const match = clean(value).match(/^MLB-?(\d{6,})$/i);
            return match ? 'MLB' + match[1] : '';
        };
        const catalogId = value => {
            try {
                const path = new URL(value, location.href).pathname;
                return (path.match(/\/p\/(MLB\d+)(?:\/|$)/i)?.[1] || '').toUpperCase();
            } catch (_error) { return ''; }
        };
        const catalogOfferFromAddress = (value, catalog) => {
            const params = new URL(value, location.href).searchParams;
            const selected = [...params.getAll('wid'), ...params.getAll('item_id')];
            for (const filters of params.getAll('pdp_filters')) {
                for (const filter of filters.split(/[|,;]/)) {
                    if (/^item_id:/i.test(filter)) selected.push(filter.slice('item_id:'.length));
                }
            }
            const ids = new Set(selected.map(offerId));
            const conflict = ids.has('') || ids.has(catalog) || ids.size > 1;
            return { id: conflict ? '' : [...ids][0] || '', conflict };
        };
        const productId = (value, element) => {
            const explicit = clean(element && (element.getAttribute('data-item-id') || element.getAttribute('data-id')));
            const raw = clean(value);
            const catalog = catalogId(raw);
            if (catalog) {
                const selected = catalogOfferFromAddress(raw, catalog);
                const cardItem = offerId(explicit);
                return selected.conflict ? '' : selected.id || (cardItem === catalog ? '' : cardItem);
            }
            const match = raw.match(/[?&](?:wid|item_id)=(MLB\d{6,})(?:[&#]|$)/i)
                || explicit.match(/\b(MLB-?\d{6,})\b/i)
                || raw.match(/\b(MLB-\d{6,})\b/i);
            return match ? match[1].replace('-', '').toUpperCase() : '';
        };
        const isProduct = value => /\/MLB-\d{6,}|\/(?:p|up)\/MLB|[?&](?:wid|item_id)=MLB/i.test(value);
        const firstLink = (scope, selector) => nodes(selector, scope).find(item => absolute(item.getAttribute('href')));
        // A page transition briefly has neither main nor body. Read an empty
        // document safely while the coordinator waits for the new listing.
        const content = document.querySelector('main') || document.body || document;
        const url = absolute(location.href);
        if (url && !mlAuthReason) {
            for (const alert of nodes('.avantpro-alert-dialog__wrapper')) {
                const cta = alert.querySelector('.avantpro-alert-dialog__footer .avantpro-admin-modal-btn');
                const title = norm(alert.querySelector('.avantpro-alert-dialog__header-title')?.textContent);
                const subscriptionOffer = /^(?:assinar|assine|quero assinar)\b/.test(norm(cta?.textContent))
                    || (/\b(?:plano|assinatura)\b/.test(title) && /\bdesconto\b|\d\s*%\s*(?:off|de desconto)\b/.test(title));
                if (!subscriptionOffer) continue;
                const close = alert.querySelector('.avantpro-alert-dialog__header button.avt-dialog-close-icon');
                if (close && !close.disabled && visibleAuthControl(close)) close.click();
            }
        }
        const mlVerificationRequired = mlAuthReason === 'ml_verification_required';
        // Read only category identity for this listing. Product/recommendation
        // category IDs and available_filters must never prove a redirect scope.
        let categoryIdentityConflict = false, categoryDocumentIdentity = false, categoryContext = null;
        const categoryTrends = !!document.querySelector('[class*="ui-category-trends"]');
        let trendsRouteConflict = false;
        const setCategoryContext = (selected, baseUrl) => {
            if (categoryTrends && categoryContext && (categoryContext.key !== selected.key || categoryContext.baseUrl !== baseUrl)) trendsRouteConflict = true;
            categoryContext = { key: selected.key, nome: selected.nome, baseUrl };
        };
        let categoryStructuredNavigation = null, categoryBrowse = null, categoryFilterMoreUrl = '', categoryItems = [];
        const structuredCategories = new Map(), categoryConflictingRouteIds = new Set();
        const categoryUrlsById = new Map(), categoryIdsByUrl = new Map();
        const rememberTypedRoute = category => {
            const { key, url } = category;
            const previousUrl = categoryUrlsById.get(key), previousId = categoryIdsByUrl.get(url);
            if (previousUrl && previousUrl !== url) categoryConflictingRouteIds.add(key);
            if (previousId && previousId !== key) {
                categoryConflictingRouteIds.add(previousId);
                categoryConflictingRouteIds.add(key);
            }
            categoryUrlsById.set(key, url);
            categoryIdsByUrl.set(url, key);
        };
        const categoryExpansionUrls = new Set();
        const categoryExpansionUrl = value => {
            if (typeof value !== 'string' || value.length > 4000 || /[\\\u0000-\u0020]/.test(value)) return '';
            try {
                const current = new URL(url), more = new URL(value, url);
                if (more.protocol !== 'https:' || more.origin !== current.origin || more.username || more.password || more.hash
                    || current.username || current.password || more.port && more.port !== '443'
                    || !/(^|\.)mercadolivre\.com\.br$/i.test(more.hostname)) return '';
                const query = [...more.searchParams];
                if (query.length !== 1 || query[0][0] !== 'filter' || query[0][1] !== 'category'
                    || !/_FiltersAvailableSidebar\/?$/.test(more.pathname)
                    || more.pathname.replace(/_FiltersAvailableSidebar\/?$/, '').replace(/\/+$/, '') !== current.pathname.replace(/\/+$/, '')) return '';
                return more.href;
            } catch (_error) { return ''; }
        };
        const rememberCategoryExpansion = value => {
            const target = categoryExpansionUrl(value);
            if (target) categoryExpansionUrls.add(target);
            categoryFilterMoreUrl = categoryExpansionUrls.size === 1 ? [...categoryExpansionUrls][0] : '';
        };
        const assignedJson = (text, pattern) => {
            if (text.length > 8 * 1024 * 1024) return null;
            const match = text.match(pattern);
            if (!match) return null;
            const start = match.index + match[0].length;
            if (text[start] !== '{') return null;
            let depth = 0, quoted = false, escaped = false;
            for (let index = start; index < text.length; index += 1) {
                const char = text[index];
                if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; }
                else if (char === '"') quoted = true;
                else if (char === '{') depth += 1;
                else if (char === '}' && --depth === 0) {
                    try { return JSON.parse(text.slice(start, index + 1)); } catch (_error) { return null; }
                }
            }
            return null;
        };
        const effectiveCategoryId = (() => {
            if (mlVerificationRequired || isProduct(url) || currentListingIsSeller()) return '';
            const evidence = new Set(), documentEvidence = new Set();
            const add = (value, fromDocument = false) => {
                if (typeof value !== 'string' || !/^MLB\d+$/.test(value)) return;
                evidence.add(value);
                if (fromDocument) documentEvidence.add(value);
            };
            function currentListingIsSeller() { const seller = identity(url); return !!(seller.id || seller.perfilUrl); }
            try {
                const parsed = new URL(url);
                for (const match of decodeURIComponent(parsed.pathname).matchAll(/_(?:CatId|CATEGORY)_(MLB\d+)(?=_|\/|$)/gi)) add(match[1].toUpperCase());
                for (const [key, value] of parsed.searchParams) if (/^(?:category|category_id|categoryid)$/i.test(key)) add(value.toUpperCase());
            } catch (_error) {}
            for (const element of nodes('meta[name="category_id"], meta[property="category_id"], main[data-category-id]')) add(element.getAttribute('content') || element.getAttribute('data-category-id'), true);
            const inspect = state => {
                if (!state || typeof state !== 'object' || Array.isArray(state)) return;
                add(state.category_id, true); add(state.categoryId, true);
                if (Array.isArray(state.filters)) {
                    for (const filter of state.filters) {
                        if (!filter || filter.id !== 'category' || !Array.isArray(filter.values) || filter.values.length !== 1) continue;
                        add(filter.values[0] && filter.values[0].id, true);
                    }
                }
            };
            const inspectDocumentState = state => {
                if (!state || typeof state !== 'object') return;
                const initial = state.initialState, props = state.props && state.props.pageProps;
                for (const source of [state, state.pageState, state.search, initial, initial && initial.pageState,
                    initial && initial.search, initial && initial.pageState && initial.pageState.search,
                    props, props && props.initialState, props && props.initialState && props.initialState.pageState]) inspect(source);
            };
            for (const script of nodes('script#__PRELOADED_STATE__, script#__NEXT_DATA__').slice(0, 12)) {
                const text = script.textContent || '';
                if (text.length > 8 * 1024 * 1024) continue;
                try { inspectDocumentState(JSON.parse(text)); } catch (_error) {}
            }
            // ML may serialize the same state as an assignment. Parse its JSON
            // literal; never execute script text or walk arbitrary nested data.
            for (const script of nodes('script:not([src])').slice(0, 40)) {
                const text = script.textContent || '';
                inspectDocumentState(assignedJson(text, /(?:window\.)?__PRELOADED_STATE__\s*=\s*/));
            }
            const nordicPageProps = [];
            for (const script of nodes('script#__NORDIC_RENDERING_CTX__').slice(0, 4)) {
                // Nordic appProps are serialized JSON followed by runtime code.
                // Read only its initial literal and known pageProps path. Optional
                // search_filters and trend/recommendation payloads are not applied filters.
                const state = assignedJson(script.textContent || '', /^\s*_n\.ctx\.r\s*=\s*/);
                if (state && state.appProps && typeof state.appProps === 'object' && !Array.isArray(state.appProps)) {
                    inspectDocumentState({ props: state.appProps });
                    if (state.appProps.pageProps && typeof state.appProps.pageProps === 'object') nordicPageProps.push(state.appProps.pageProps);
                }
            }
            // Nordic's RSC transport is a JSON string carrying extended JSON.
            // Undefined/NaN and opaque rendering references have no category
            // authority. Keep them absent rather than execute or guess a decoder.
            const rscParts = [];
            let rscBytes = 0;
            for (const script of nodes('script:not([src])').slice(0, 128)) {
                const text = script.textContent || '';
                if (text.length > 8 * 1024 * 1024) continue;
                const match = text.match(/^\s*_n\.ctx\.s\["nr"\]\.q\(\s*/);
                if (!match || text[match[0].length] !== '"') continue;
                const start = match[0].length;
                let escaped = false;
                for (let end = start + 1; end < text.length; end += 1) {
                    if (escaped) { escaped = false; continue; }
                    if (text[end] === '\\') { escaped = true; continue; }
                    if (text[end] !== '"') continue;
                    try {
                        const part = JSON.parse(text.slice(start, end + 1));
                        if (typeof part === 'string' && rscBytes + part.length <= 8 * 1024 * 1024) { rscParts.push(part); rscBytes += part.length; }
                    } catch (_error) {}
                    break;
                }
            }
            const extendedJson = text => {
                let result = '', quoted = false, escaped = false, references = 0;
                for (let index = 0; index < text.length; index += 1) {
                    const char = text[index];
                    if (quoted) {
                        result += char;
                        if (escaped) escaped = false;
                        else if (char === '\\') escaped = true;
                        else if (char === '"') quoted = false;
                    } else if (char === '"') { quoted = true; result += char; }
                    else {
                        const token = ['@', '$', 'N', 'u'].includes(char) && text.slice(index).match(/^(?:@[0-9]+|\$[0-9]+|NaN|u)(?=[\s,}\]]|$)/);
                        if (token) {
                            if (++references > 2048) return null;
                            result += 'null'; index += token[0].length - 1;
                        } else result += char;
                    }
                }
                try { return JSON.parse(result); } catch (_error) { return null; }
            };
            const coupledCategory = value => {
                if (!value || typeof value !== 'object') return null;
                const key = value.id === 'category' ? value.value : value.id || value.value;
                if (typeof key !== 'string' || key.length > 500 || !/^MLB\d+$/.test(key)) return null;
                const nome = clean(value.name || value.text), target = absolute(value.permalink || value.url);
                if (!nome || nome.length > 400 || !target || target.length > 4000) return null;
                const parsed = new URL(target);
                if (parsed.search || parsed.username || parsed.password || parsed.port && parsed.port !== '443'
                    || identity(target).id || identity(target).perfilUrl || isProduct(target)) return null;
                return { key, nome, url: target };
            };
            const availableCategory = value => {
                if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
                const key = value.id === 'category' ? value.value : value.id || value.value;
                const raw = value.permalink || value.url;
                if (typeof key !== 'string' || !/^MLB\d+$/.test(key) || typeof raw !== 'string' || raw.length > 4000 || /[\\\u0000-\u0020]/.test(raw)) return null;
                try {
                    const target = new URL(raw, url);
                    if (target.hash) {
                        const params = new URLSearchParams(decodeURIComponent(target.hash.slice(1)));
                        const allowed = new Set(['applied_filter_id', 'applied_filter_name', 'applied_filter_order', 'applied_value_id', 'applied_value_name',
                            'applied_value_order', 'applied_value_results', 'is_custom', 'view_more_flag']);
                        if ([...params.keys()].some(name => !allowed.has(name)) || params.getAll('applied_filter_id').length !== 1
                            || params.get('applied_filter_id') !== 'category' || params.getAll('applied_value_id').length !== 1
                            || params.get('applied_value_id') !== key) return null;
                        target.hash = '';
                    }
                    return coupledCategory({ id: key, name: value.name || value.text, permalink: target.href });
                } catch (_error) { return null; }
            };
            const appendAvailable = filters => {
                for (const filter of Array.isArray(filters) ? filters.slice(0, 128) : []) {
                    if (!filter || filter.id !== 'category') continue;
                    rememberCategoryExpansion(filter.url);
                    for (const group of [filter.values, filter.expanded_values]) {
                        for (const value of Array.isArray(group) ? group.slice(0, 1000) : []) {
                            const category = availableCategory(value);
                            if (!category || category.url.includes('$query')) continue;
                            rememberTypedRoute(category);
                            structuredCategories.set(category.key, category);
                        }
                    }
                }
            };
            const itemCategories = new Map();
            const inspectCategoryItems = results => {
                for (const result of Array.isArray(results) ? results.slice(0, 1000) : []) {
                    const metadata = result && result.polycard && result.polycard.metadata;
                    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
                        || typeof metadata.id !== 'string' || !/^MLB\d+$/.test(metadata.id)
                        || typeof metadata.category_id !== 'string' || !/^MLB\d+$/.test(metadata.category_id)) continue;
                    if (!itemCategories.has(metadata.id)) itemCategories.set(metadata.id, metadata.category_id);
                    else if (itemCategories.get(metadata.id) !== metadata.category_id) itemCategories.set(metadata.id, '');
                }
            };
            if (categoryTrends) for (const props of nordicPageProps) {
                const initial = props.initialState;
                if (!initial || typeof initial !== 'object' || !Array.isArray(initial.search_filters) || !Array.isArray(props.categories)) continue;
                const selectedOptions = initial.search_filters.filter(value => value && value.id === 'category');
                const emittedOptions = props.categories.filter(value => value && value.id === 'category');
                if (selectedOptions.length !== 1 || emittedOptions.length !== 1) continue;
                const option = selectedOptions[0];
                const selected = coupledCategory({ ...option, id: option.value });
                const searchTemplate = absolute(initial.search_filter && initial.search_filter.permalink);
                const emittedTemplate = absolute(emittedOptions[0].permalink);
                if (!selected || selected.url !== searchTemplate || !emittedTemplate) continue;
                const search = new URL(searchTemplate), emitted = new URL(emittedTemplate);
                if (!/\/\$query$/.test(search.pathname) || !/\/\$query_NoIndex_True$/.test(emitted.pathname)
                    || emitted.search || emitted.username || emitted.password || emitted.port && emitted.port !== '443') continue;
                const base = new URL(search.href); base.pathname = base.pathname.slice(0, -'$query'.length);
                const emittedBase = emitted.pathname.slice(0, -'$query_NoIndex_True'.length);
                const canonical = absolute(initial.canonical_info && initial.canonical_info.canonical);
                const sameBase = target => {
                    if (!target) return false;
                    const parsed = new URL(target);
                    return !parsed.search && parsed.origin === base.origin && parsed.pathname.replace(/\/+$/, '') === base.pathname.replace(/\/+$/, '');
                };
                if (!sameBase(url) || !sameBase(canonical) || !Array.isArray(initial.breadcrumb)) continue;
                const breadcrumb = initial.breadcrumb.at(-1);
                if (!breadcrumb || norm(breadcrumb.text) !== norm(selected.nome) || !sameBase(absolute(breadcrumb.url))) continue;
                const emittedId = emittedOptions[0].value;
                if (emitted.origin !== base.origin || emittedBase !== base.pathname || /^MLB\d+$/.test(emittedId) && emittedId !== selected.key) {
                    trendsRouteConflict = true;
                    continue;
                }
                // This is an observed form template, not a category document.
                // Retain its emitted NoIndex suffix and substitute only its
                // explicit query placeholder; the runner must verify the next document.
                categoryBrowse = { key: selected.key, nome: selected.nome, url: emitted.href.replace('$query', '*') };
            }
            for (const props of nordicPageProps) {
                const initial = props.initialState;
                if (!initial || typeof initial !== 'object' || Array.isArray(initial)) continue;
                inspectCategoryItems(initial.results);
                const components = initial.sidebar && Array.isArray(initial.sidebar.components) ? initial.sidebar.components.slice(0, 128) : [];
                const breadcrumbs = [], breadcrumbComponents = [];
                appendAvailable(initial.available_filters);
                for (const component of components) {
                    if (!component || typeof component !== 'object') continue;
                    if (component.type === 'APPLIED_FILTERS') inspect({ filters: component.filters });
                    if (component.type === 'AVAILABLE_FILTERS') appendAvailable(component.filters);
                    if (component.type !== 'BREADCRUMB') continue;
                    breadcrumbComponents.push(component);
                    for (const node of Array.isArray(component.nodes) ? component.nodes.slice(0, 32) : []) {
                        const target = absolute(node && node.url), nome = clean(node && node.text);
                        if (target && target.length <= 4000 && nome && nome.length <= 400 && !new URL(target).search
                            && !new URL(target).username && !new URL(target).password && !isProduct(target) && !identity(target).perfilUrl) breadcrumbs.push({ nome, url: target });
                    }
                }
                categoryStructuredNavigation = { breadcrumbs };
                const options = Array.isArray(initial.search_filters) ? initial.search_filters.filter(option => option && option.id === 'category') : [];
                if (options.length !== 1) continue;
                const option = options[0], selected = coupledCategory({ ...option, id: option.value });
                if (!selected || !/\/\$query\/?$/.test(new URL(selected.url).pathname)
                    || absolute(initial.search_filter && initial.search_filter.permalink) !== selected.url) continue;
                const template = new URL(selected.url);
                template.pathname = template.pathname.replace(/\$query\/?$/, '');
                setCategoryContext(selected, template.href);
                categoryStructuredNavigation.listingTemplate = selected;
                const basePath = template.pathname.replace(/\/+$/, '');
                let decodedBase;
                try { decodedBase = decodeURIComponent(basePath); } catch (_error) { continue; }
                if (/\*|\$query|(?:^|\/)_[^/]+/.test(decodedBase)) continue;
                const exactCategoryBase = target => {
                    if (!target) return false;
                    const parsed = new URL(target), query = [...parsed.searchParams.entries()];
                    if (parsed.origin !== template.origin || parsed.username || parsed.password || parsed.port && parsed.port !== '443'
                        || query.length && (query.length !== 1 || query[0][0] !== 'original_category_landing' || query[0][1] !== 'true')) return false;
                    return parsed.pathname.replace(/\/_NoIndex_True\/?$/, '/').replace(/\/+$/, '') === basePath;
                };
                const component = breadcrumbComponents.length === 1 && breadcrumbComponents[0];
                const label = norm(component && component.label && component.label.text), name = norm(selected.nome);
                const headings = nodes('main h1');
                const ancestorNodes = component && Array.isArray(component.nodes) && component.nodes;
                let previousPath = '';
                const ancestors = ancestorNodes && ancestorNodes.length > 0 && ancestorNodes.length <= 32 && breadcrumbs.length === ancestorNodes.length
                    && breadcrumbs.every((node, index) => {
                        const parsed = new URL(node.url), path = parsed.pathname.replace(/\/+$/, '');
                        if (index === 0 && parsed.hostname === 'www.mercadolivre.com.br' && (!parsed.port || parsed.port === '443')) {
                            let rootPath;
                            try { rootPath = decodeURIComponent(parsed.pathname); } catch (_error) { return false; }
                            return /^\/c\/[^/_*$?#\u0000-\u0020]+\/?$/.test(rootPath);
                        }
                        if (parsed.origin === template.origin && path === basePath) {
                            const rawNode = ancestorNodes[index];
                            const linkedIds = [rawNode && rawNode.id, rawNode && rawNode.key, rawNode && rawNode.category_id].filter(value => typeof value === 'string' && /^MLB\d+$/.test(value));
                            return index === breadcrumbs.length - 1 && norm(node.nome) === name
                                && linkedIds.every(value => value === selected.key) && (!previousPath || path.startsWith(previousPath + '/'));
                        }
                        const valid = !!path && parsed.origin === template.origin && basePath.startsWith(path + '/')
                            && (!previousPath || path.startsWith(previousPath + '/'));
                        previousPath = path;
                        return valid;
                    });
                const listing = !!document.querySelector('main .ui-search-layout');
                const trends = !!document.querySelector('[class*="ui-category-trends"]');
                const cards = Array.isArray(initial.results) && initial.results.some(item => item && typeof item.polycard === 'object' && item.polycard !== null);
                // The root can use www/c and the final linked node can be the
                // selected category itself. Every other node remains an ordered
                // strict ancestor; a child URL cannot borrow its parent's base.
                if (listing && !trends && cards && exactCategoryBase(url) && exactCategoryBase(absolute(initial.canonical_info && initial.canonical_info.canonical))
                    && component && component.html_tag === 'h1' && label && (label === name || label.endsWith(' ' + name))
                    && headings.length === 1 && norm(headings[0].textContent) === label && ancestors) add(selected.key, true);
            }
            for (const line of rscParts.join('').split('\n').slice(0, 2048)) {
                if (!line.startsWith('0:')) continue;
                const state = extendedJson(line.slice(2));
                const optimized = state && state.optimizedResponse;
                if (!optimized || typeof optimized !== 'object' || Array.isArray(optimized)) continue;
                inspectCategoryItems(optimized.results);
                // Applied filters have a different meaning from search options.
                inspect({ filters: optimized.filters });
                const components = optimized.sidebar && Array.isArray(optimized.sidebar.components) ? optimized.sidebar.components : [];
                const breadcrumbs = [];
                appendAvailable(optimized.available_filters);
                for (const component of components.slice(0, 128)) {
                    if (!component || typeof component !== 'object') continue;
                    if (component.type === 'APPLIED_FILTERS') inspect({ filters: component.filters });
                    if (component.type === 'AVAILABLE_FILTERS') appendAvailable(component.filters);
                    if (component.type === 'BREADCRUMB') {
                        // label.text is the searched term, even when it happens
                        // to equal the category name. Only the linked nodes can
                        // establish a category breadcrumb.
                        for (const node of Array.isArray(component.nodes) ? component.nodes.slice(0, 32) : []) {
                            const target = absolute(node && node.url), nome = clean(node && node.text);
                            if (target && target.length <= 4000 && nome && nome.length <= 400 && !new URL(target).search && !new URL(target).username && !new URL(target).password
                                && !isProduct(target) && !identity(target).perfilUrl) breadcrumbs.push({ nome, url: target });
                        }
                    }
                }
                categoryStructuredNavigation = { breadcrumbs };
                const options = Array.isArray(optimized.search_filters) ? optimized.search_filters.filter(option => option && option.id === 'category') : [];
                if (options.length !== 1) continue;
                const option = options[0];
                const selected = coupledCategory({ ...option, id: option.value });
                if (!selected || !/\/\$query\/?$/.test(new URL(selected.url).pathname)) continue;
                const template = new URL(selected.url);
                template.pathname = template.pathname.replace(/\$query\/?$/, '');
                setCategoryContext(selected, template.href);
                categoryStructuredNavigation.listingTemplate = selected;
                const canonical = absolute(optimized.canonical_info && optimized.canonical_info.canonical);
                const inside = target => {
                    if (!target) return false;
                    const parsed = new URL(target), base = template.pathname.replace(/\/+$/, '');
                    return parsed.origin === template.origin && (parsed.pathname.replace(/\/+$/, '') === base || parsed.pathname.startsWith(base + '/'));
                };
                const listing = !!document.querySelector('main .ui-search-layout');
                const trends = !!document.querySelector('[class*="ui-category-trends"]');
                const cards = Array.isArray(optimized.results) && optimized.results.some(item => item && typeof item.polycard === 'object' && item.polycard !== null);
                const lastBreadcrumb = breadcrumbs.at(-1);
                const linkedCategory = lastBreadcrumb && norm(lastBreadcrumb.nome) === norm(selected.nome)
                    && new URL(lastBreadcrumb.url).origin === template.origin
                    && new URL(lastBreadcrumb.url).pathname.replace(/\/+$/, '') === template.pathname.replace(/\/+$/, '');
                if (listing && !trends && cards && canonical && inside(url) && inside(canonical)
                    && new URL(canonical).pathname.replace(/\/+$/, '') === new URL(url).pathname.replace(/\/+$/, '')
                    && linkedCategory) add(selected.key, true);
            }
            categoryItems = [...itemCategories].filter(([, categoryId]) => categoryId).map(([id, categoryId]) => ({ id, categoryId }));
            categoryIdentityConflict = evidence.size > 1;
            categoryDocumentIdentity = documentEvidence.size === 1 && !categoryIdentityConflict;
            return evidence.size === 1 ? [...evidence][0] : '';
        })();
        const bodyText = norm(document.body && (document.body.innerText || document.body.textContent));
        const authRequired = !!mlAuthReason;
        const avantDialog = nodes('[role="dialog"], [class*="avantpro"][class*="modal"], [class*="avantpro"][class*="login"]')
            .some(node => visibleAuthControl(node) && /avant\s*pro|avantpro/.test(norm(node.textContent))
                && /login|entrar|credenciais|seu e.?mail|vincular conta/.test(norm(node.textContent)));
        const cardSelector = '.ui-search-layout__item, .poly-card, .ui-search-result, [data-testid="search-result"], .ui-search-result__wrapper';
        const avantSelector = '[class*="avantpro"], [id*="avantpro"]';
        const excludedMetricArea = '[class*="recommend"], [class*="carousel"], [class*="same-seller"], [class*="eshop"]';
        const otherOfferRows = '.ui-pdp-table__row, .ui-pdp-s-table__row';
        const secondaryOffers = otherOfferRows + ', [class*="other-seller"], [class*="other-offer"], [data-testid*="other-seller"], [data-testid*="other-offer"]';
        const sellerExcluded = [excludedMetricArea, cardSelector, secondaryOffers, avantSelector, '[role="dialog"]',
            '[class*="description"], [data-testid*="description"]'].join(', ');
        const productMain = isProduct(url) ? document.querySelector('main') : null;
        const currentCatalogId = catalogId(url);
        const userProductId = value => {
            const address = absolute(value);
            return address && (new URL(address).pathname.match(/\/up\/(MLBU\d+)(?:\/|$)/i)?.[1] || '').toUpperCase();
        };
        const currentUpId = userProductId(url);
        const catalogAddress = currentCatalogId ? catalogOfferFromAddress(url, currentCatalogId) : null;
        const selectedAddress = catalogAddress || (currentUpId && new URL(url).searchParams.has('wid')
            ? catalogOfferFromAddress(url, currentUpId) : null);
        const sellerNode = node => {
            if (node.closest(sellerExcluded) || productMain && !visibleAuthControl(node)) return false;
            if (!selectedAddress?.id || !node.href) return true;
            const href = absolute(node.getAttribute('href'));
            return !!href && new URL(href).searchParams.getAll('item_id').every(id => offerId(id) === selectedAddress.id);
        };
        // The native report identifies the selected offer and its seller together.
        // A brand's official_store_id or an unrelated product's report cannot identify this account.
        const reportedSellers = new Set();
        if (productMain && selectedAddress?.id && nodes('.ui-pdp-title', productMain).some(sellerNode)) {
            for (const anchor of nodes('a[href*="/ajuda/contact-router"]', productMain).filter(sellerNode)) {
                const label = norm(anchor.innerText || anchor.getAttribute('aria-label'));
                const nativeWindowHint = label === 'denunciar vai abrir em uma nova janela'
                    && anchor.matches('a.ui-vpp-denounce__action') && anchor.closest('.ui-vpp-denounce');
                if (!nativeWindowHint && !/^denunciar(?: (?:este |o )?anuncio)?$/.test(label)) continue;
                const target = new URL(anchor.href);
                if (target.origin !== 'https://www.mercadolivre.com.br' || target.username || target.password
                    || target.pathname !== '/ajuda/contact-router' || target.searchParams.getAll('originTrack').join() !== 'denounce') continue;
                const items = target.searchParams.getAll('item_id'), sellers = target.searchParams.getAll('seller_id');
                if (items.length === 1 && offerId(items[0]) === selectedAddress.id && sellers.length === 1 && /^[1-9]\d*$/.test(sellers[0])) {
                    reportedSellers.add(sellers[0]);
                }
            }
        }
        const officialStore = nodes('a[href*="/loja/"]', content).find(anchor => {
            if (!identity(anchor.getAttribute('href')).store || !sellerNode(anchor)) return false;
            const label = norm([anchor.textContent, anchor.getAttribute('aria-label'), anchor.getAttribute('title')].join(' '));
            const nearbyLabel = norm(anchor.parentElement && anchor.parentElement.textContent);
            return /\bloja\b/.test(label) || (nearbyLabel.length < 160 && /\bloja oficial/.test(nearbyLabel)) || !!anchor.closest('[class*="official-store"], [data-testid*="official-store"]');
        });
        const vehicleSellerLinks = productMain
            && nodes('.ui-pdp-title', productMain).some(sellerNode)
            ? nodes('.ui-vip-seller-profile .ui-vip-profile-info__info-link[href]', productMain)
                .filter(anchor => sellerNode(anchor) && vehicleStockUrl(anchor.getAttribute('href')))
            : [];
        const merchantLinks = productMain
            ? nodes('a.ui-pdp-seller-summary__link[href], .ui-seller-data-header__main-info a[href], .ui-seller-data-footer__container a[href]', productMain)
                .filter(anchor => sellerNode(anchor) && sellerPageUrl(anchor.href))
            : [];
        const merchantIdentities = merchantLinks.map(anchor => identity(anchor.href));
        const merchantLink = merchantLinks.find((_anchor, index) => merchantIdentities[index].id) || merchantLinks[0];
        const headerLinks = nodes('.ui-pdp-seller__link, .ui-pdp-seller__link-trigger, .ui-pdp-seller__header__info-container a[href], .ui-seller-info a[href], .seller-info a[href], [data-testid="seller-info"] a[href]', content)
            .filter(anchor => sellerNode(anchor) && absolute(anchor.getAttribute('href')));
        const headerSeller = headerLinks[0] || merchantLink || vehicleSellerLinks[0] || officialStore;
        const currentIdentity = identity(url);
        const headerIdentity = identity(headerSeller && headerSeller.href);
        const primaryStore = currentIdentity.store ? currentIdentity : (headerIdentity.store ? headerIdentity : null);
        const currentSellerPage = sellerPageUrl(url);
        // A seller's storefront also links its full inventory from the section title.
        // Filtered shelves share the slug but have an extra path segment or query.
        const isSellerInventory = href => {
            if (!href || sellerPageUrl(href) !== currentSellerPage) return false;
            const target = new URL(href);
            return target.hostname === 'lista.mercadolivre.com.br' && !target.search;
        };
        const inventoryLink = currentSellerPage && new URL(url).hostname === 'www.mercadolivre.com.br'
            ? nodes('.section-eshop__title--layout a[href]').find(anchor => norm(anchor.textContent) === 'ver mais'
                && visibleAuthControl(anchor) && isSellerInventory(absolute(anchor.getAttribute('href')))) : null;
        const allAds = nodes('a[href]', content).find(anchor => {
            const label = norm(anchor.textContent);
            if (!/^(?:todos os (?:produtos|anuncios)|(?:ver|veja|ir para)\s+(?:todos?|mais|os|as)?\s*(?:os\s+|as\s+)?(?:anuncios|produtos))/.test(label) || !sellerNode(anchor)) return false;
            const candidate = absolute(anchor.getAttribute('href'));
            if (!candidate) return false;
            if (currentSellerPage) return isSellerInventory(candidate);
            return !primaryStore || identity(candidate).perfilUrl === primaryStore.perfilUrl;
        }) || inventoryLink;
        const allIdentity = identity(allAds && allAds.href);
        const primaryIdentity = currentIdentity.id || currentIdentity.perfilUrl ? currentIdentity : (headerIdentity.id || headerIdentity.perfilUrl ? headerIdentity : allIdentity);
        const nativeHeaders = [primaryIdentity, headerIdentity, ...merchantIdentities, ...headerLinks.map(anchor => identity(anchor.href))];
        const nativeSellerIds = new Set(reportedSellers);
        let buyBoxConflict = false;
        if (reportedSellers.size) {
            for (const box of nodes('.ui-pdp-buybox[data-item-id]', productMain).filter(sellerNode)) {
                if (offerId(box.dataset.itemId) !== selectedAddress.id) buyBoxConflict = true;
                if (box.dataset.sellerId) nativeSellerIds.add(box.dataset.sellerId);
            }
        }
        for (const ref of nativeHeaders) {
            if (ref.id) nativeSellerIds.add(ref.id);
            if (reportedSellers.size && ref.claimedId) nativeSellerIds.add(ref.claimedId);
        }
        const headerConflict = !!selectedAddress?.conflict || !!currentIdentity.conflict || buyBoxConflict
            || nativeHeaders.some(ref => ref.conflict)
            || nativeSellerIds.size > 1
            || new Set([...merchantIdentities, primaryIdentity].map(ref => ref.perfilUrl).filter(p => p && p.includes('/pagina/'))).size > 1
            || vehicleSellerLinks.some(anchor => {
                const candidate = identity(anchor.getAttribute('href'));
                return primaryIdentity.id ? candidate.id !== primaryIdentity.id
                    : !!primaryIdentity.perfilUrl && candidate.perfilUrl !== primaryIdentity.perfilUrl;
            }) || !!(
            currentIdentity.id && headerIdentity.id && currentIdentity.id !== headerIdentity.id
            || currentIdentity.perfilUrl && headerIdentity.perfilUrl && !currentIdentity.id && !headerIdentity.id
                && currentIdentity.perfilUrl.toLowerCase() !== headerIdentity.perfilUrl.toLowerCase());
        const reportedSeller = !headerConflict && reportedSellers.size === 1 ? [...reportedSellers][0] : '';
        const sellerId = primaryIdentity.id || reportedSeller;
        const perfilUrl = reportedSeller && (!primaryIdentity.perfilUrl || primaryIdentity.id !== reportedSeller)
            ? 'https://lista.mercadolivre.com.br/_CustId_' + reportedSeller : primaryIdentity.perfilUrl || '';
        const nameText = value => {
            const name = clean(value), normalized = norm(name);
            return !name || name === sellerId || /^(?:id:)?[\d\s.,_-]+$/.test(normalized)
                || /^(?:(?:ir para|visitar|acessar|ver|conhecer) (?:a |o )?)?(?:loja(?: oficial)?|perfil(?: do vendedor)?|vendedor|todos os (?:produtos|anuncios))$/.test(normalized)
                || /^(?:ver|veja) (?:todos os |mais )?(?:produtos|anuncios)$/.test(normalized)
                || /^(?:nome (?:pendente|nao identificado)|vendedor (?:nao identificado|desconhecido))\b/.test(normalized)
                || /^(?:vendedor|seller|comprar|saiba mais)$/.test(normalized) ? '' : name;
        };
        const nameSelectors = '.ui-pdp-seller__header__title, .ui-pdp-seller__nickname, .ui-seller-data-header__title, .ui-pdp-seller-summary__link, .ui-seller-profile__name, .seller-profile__name, [data-testid="seller-name"], .ui-ms-profile__name, .ui-ms-profile__title';
        const named = nodes(nameSelectors, content).filter(sellerNode)
            .map(node => nameText(node.textContent)).find(Boolean);
        const storeTitle = currentIdentity.store && !isProduct(url) ? nameText((content.querySelector('h1') || {}).textContent) : '';
        const vendedor = headerConflict ? '' : named || nameText(headerSeller && headerSeller.textContent) || storeTitle;
        const sellerFirstPage = (currentIdentity.id || ((currentIdentity.store || currentSellerPage) && new URL(url).hostname === 'lista.mercadolivre.com.br')) && !isProduct(url)
            && !/_Desde_(?:[2-9]\d*|1\d+)|[?&](?:page|offset)=(?:[2-9]\d*|1\d+)/i.test(url);
        const allAdsUrl = absolute(allAds && allAds.getAttribute('href')) || (sellerFirstPage ? url : '');
        const categoryPath = value => {
            try { return new URL(value).pathname.replace(/\/_NoIndex_True\/?$/i, '').replace(/\/$/, ''); } catch (_error) { return ''; }
        };
        let categoryListing = null;
        if (!isProduct(url) && !currentIdentity.id && !currentIdentity.perfilUrl) {
            for (const anchor of nodes('a[href]', content)) {
                if (!/^ver (?:tudo|todos(?: os produtos)?)$/.test(norm(anchor.textContent))) continue;
                if (anchor.closest('[class*="carousel"], [class*="recommend"], [class*="trending"], [data-testid="trends"]')) continue;
                const candidate = absolute(anchor.getAttribute('href'));
                if (!candidate || candidate === url || isProduct(candidate) || new URL(candidate).hostname !== 'lista.mercadolivre.com.br') continue;
                if (categoryTrends && (!visibleAuthControl(anchor) || candidate !== anchor.href
                    || !candidate.endsWith('/_NoIndex_True?original_category_landing=true'))) continue;
                if (categoryPath(candidate) === categoryPath(url)) {
                    categoryListing = anchor;
                    if (!categoryTrends) break;
                } else if (categoryTrends) trendsRouteConflict = true;
            }
        }
        if (trendsRouteConflict) categoryBrowse = null;
        const listingUrl = trendsRouteConflict ? '' : absolute(categoryListing && categoryListing.getAttribute('href'));
        const next = document.querySelector('a[rel="next"], .andes-pagination__button--next a, [data-andes-pagination-control="next"], a.andes-pagination__link[title="Seguinte"], a[aria-label="Seguinte"]');
        const nextDisabled = next && (next.matches('[disabled], [aria-disabled="true"]') || next.closest('[aria-disabled="true"], .andes-pagination__button--disabled'));
        const hasNext = !!(next && !nextDisabled);
        const nextUrl = hasNext ? absolute(next.getAttribute('href')) : '';
        const cards = [];
        const seenElements = new Set();
        // Avant uses structured rows in search results and stat cards in the PDP.
        const avantDetailRoot = '#productInfo.avantpro-in-product-content';
        const excludedOfferArea = excludedMetricArea + ', ' + avantSelector
            + ', [role="dialog"], [class*="other-seller"], [class*="other-offer"], [data-testid*="other-seller"], [data-testid*="other-offer"]'
            + ', [class*="description"], [data-testid*="description"], h1, h2, h3, .poly-component__title, .ui-search-item__title, [data-testid="product-title"]';
        const expectedItem = options?.detail && options.expectedItem;
        const expectedId = offerId(expectedItem?.id);
        const expectedCatalog = expectedId && catalogId(expectedItem.url || '');
        const sameRequestedCatalog = currentCatalogId && currentCatalogId === expectedCatalog;
        // If Mercado Livre drops the offer selector, only the native buy box
        // can establish which offer was rendered. The requested ID is a check.
        const buyBoxItems = sameRequestedCatalog ? new Set(nodes('.ui-pdp-buybox[data-item-id]', content)
            .filter(node => !node.closest(avantSelector + ', ' + excludedMetricArea + ', [role="dialog"], ' + otherOfferRows)
                && visibleAuthControl(node))
            .map(node => offerId(node.getAttribute('data-item-id'))).filter(id => id && id !== currentCatalogId)) : new Set();
        const catalogOfferConflict = catalogAddress?.conflict || currentCatalogId && expectedCatalog && currentCatalogId !== expectedCatalog
            || buyBoxItems.size > 1
            || (buyBoxItems.size > 0 && catalogAddress?.id && !buyBoxItems.has(catalogAddress.id));
        const recoveredOffer = !catalogAddress?.id && !catalogOfferConflict && buyBoxItems.has(expectedId);
        const currentItemId = catalogOfferConflict ? '' : currentCatalogId
            ? catalogAddress.id || (recoveredOffer ? expectedId : '') : productId(url);
        const avantDetailIdentityConflict = !!expectedId && (catalogOfferConflict
            || !!currentItemId && currentItemId !== expectedId
            || buyBoxItems.size === 1 && !buyBoxItems.has(expectedId));
        const expectedSellerId = clean(options && options.seller && (options.seller.id || options.seller.sellerId || options.seller.seller_id));
        const scopedSellerId = sellerId || expectedSellerId;
        const nativeSellerMismatch = reportedSeller && expectedId && currentItemId === expectedId && !avantDetailIdentityConflict
            && (!currentUpId || userProductId(expectedItem.url) === currentUpId)
            && document.readyState === 'complete' && /^[1-9]\d*$/.test(expectedSellerId) && reportedSeller !== expectedSellerId;
        const nativeBadgeBelongs = (node, owner, itemId, seller) => {
            if (node.closest(excludedOfferArea) || !visibleAuthControl(node)) return false;
            const taggedItem = node.closest('[data-item-id]');
            if (taggedItem && owner.contains(taggedItem) && offerId(taggedItem.getAttribute('data-item-id')) !== itemId) return false;
            const taggedSeller = node.closest('[data-seller-id]');
            return !seller || !taggedSeller || !owner.contains(taggedSeller) || clean(taggedSeller.getAttribute('data-seller-id')) === seller;
        };
        const internationalOffer = (() => {
            if (!isProduct(url) || !productMain || authRequired || catalogOfferConflict || avantDetailIdentityConflict
                || headerConflict || expectedSellerId && sellerId && expectedSellerId !== sellerId) return false;
            const buyBox = '.ui-pdp-buybox';
            const excluded = cardSelector + ', ' + excludedOfferArea + ', ' + otherOfferRows;
            const boxes = nodes(buyBox, productMain).filter(box => !box.closest(excluded) && visibleAuthControl(box));
            if (boxes.length !== 1) return false;
            const box = boxes[0];

            // A selected catalog offer can declare its MLB in the native checkout form.
            const declared = box.hasAttribute('data-item-id') ? [offerId(box.getAttribute('data-item-id'))] : [];
            if (box.matches('form#buybox-form')) {
                for (const input of nodes('input[name="item_id"]', box)) {
                    if (input.form === box && !input.closest(excluded)) declared.push(offerId(input.value));
                }
            }
            const offerIds = new Set(declared);
            const boxItem = declared[0] || '';
            if (offerIds.has('') || offerIds.size > 1 || boxItem && currentItemId && boxItem !== currentItemId
                || currentCatalogId && (!currentItemId || boxItem !== currentItemId)) return false;
            const boxSeller = clean(box.getAttribute('data-seller-id'));
            if (boxSeller && scopedSellerId && boxSeller !== scopedSellerId) return false;

            const purchase = box.closest('.ui-pdp--sticky-wrapper-right') || box;
            const shipping = ':is(.andes-badge, [class^="ui-pdp-shipping"], [class*=" ui-pdp-shipping"])';
            const texts = new Set();
            for (const node of nodes('.poly-component__cbt, ' + shipping + ', span, strong, p, summary', purchase)) {
                const owner = node.closest(buyBox);
                const shippingPart = node.closest(shipping);
                const inScope = owner === box || !owner && shippingPart;
                if (!inScope || node.closest(excluded)
                    || !nativeBadgeBelongs(node, purchase, currentItemId || boxItem, scopedSellerId || boxSeller)) continue;
                const text = norm(node.innerText).replace(/:$/, '');
                if (node.matches('.poly-component__cbt') || shippingPart
                    && ['compra internacional', 'frete internacional', 'envio da china'].includes(text)) return true;
                texts.add(text);
            }
            // The short badge alone can also occur in unrelated seller text.
            return texts.has('internacional') && (texts.has('envio da china')
                || texts.has('tributacoes estimadas') && texts.has('imposto de importacao'));
        })();
        const expectedSellerProfile = identity(options && options.seller && (options.seller.perfilUrl || options.seller.seller_perfil_url));
        const namedProfile = value => /^https:\/\/[^/]+\/(?:perfil|loja|pagina)\//i.test(value || '');
        // Avant 7.24 displays a seller profile followed by the link to their listings.
        // Reconcile every observed ID before choosing a link for the runner.
        const sellerProof = (anchors, declaredIds = [], declaredProfile = null) => {
            const identities = Array.from(new Set(anchors.map(anchor => anchor.getAttribute('href'))), identity);
            if (declaredProfile) identities.push(declaredProfile);
            const ids = new Set([...declaredIds, ...identities.map(info => info.id)].filter(Boolean));
            const id = [...ids][0] || '';
            // A storefront query parameter can contradict an ID but cannot establish an account by itself.
            const allIds = new Set([...ids, ...identities.map(info => info.claimedId).filter(Boolean)]);
            const profiles = [...new Set(identities.map(info => info.perfilUrl).filter(namedProfile))];
            const references = [expectedSellerProfile.perfilUrl, perfilUrl].filter(namedProfile);
            const matches = (a, b) => a.toLowerCase() === b.toLowerCase();
            const scopedProfile = references.map(ref => profiles.find(p => matches(ref, p))).find(Boolean);
            // A brand storefront and a seller nickname can refer to the same offer.
            // The same storefront/profile link or an independent matching ID must corroborate them.
            const inconsistentProfiles = ['/perfil/', '/loja/', '/pagina/'].some(type => {
                const observed = profiles.filter(p => p.toLowerCase().includes(type));
                return observed.length && new Set([...observed, ...references.filter(p => p.toLowerCase().includes(type))].map(p => p.toLowerCase())).size > 1;
            });
            const conflict = identities.some(info => info.conflict) || allIds.size > 1 || !!(scopedSellerId && allIds.size && !allIds.has(scopedSellerId))
                || inconsistentProfiles || !!(profiles.length && references.length && !scopedProfile && !(id && id === scopedSellerId));
            const numericLink = identities.find(info => info.id && !namedProfile(info.perfilUrl));
            const profile = scopedProfile || (!references.length && profiles[0]) || (numericLink && numericLink.perfilUrl)
                || (!id && profiles[0]) || '';
            return { id, perfilUrl: profile, conflict };
        };
        const panelDeclaresOffer = root => ['data-item-id', 'data-mlb']
            .some(field => offerId(root?.getAttribute(field)) === currentItemId);
        const rootMatchesDocument = root => {
            const declaredItems = ['data-item-id', 'data-mlb'].map(field => clean(root.getAttribute(field)).replace('-', '').toUpperCase()).filter(Boolean);
            const declaredUp = clean(root.getAttribute('data-user-product-id')).toUpperCase();
            const declaredProduct = clean(root.getAttribute('data-product-id')).toUpperCase();
            const declaredCatalog = clean(root.getAttribute('data-catalog-product-id')).toUpperCase();
            for (const declaredItem of declaredItems) {
                if (/^MLB\d+$/.test(declaredItem) && declaredItem !== currentItemId) return false;
                if (/^MLBU\d+$/.test(declaredItem) && declaredItem !== currentUpId.toUpperCase()) return false;
            }
            if (/^MLBU\d+$/.test(declaredUp) && declaredUp !== currentUpId.toUpperCase()) return false;
            if (/^MLBU\d+$/.test(declaredProduct) && declaredProduct !== currentUpId.toUpperCase()) return false;
            if (/^MLB\d+$/.test(declaredProduct) && ![currentCatalogId.toUpperCase(), currentItemId].includes(declaredProduct)) return false;
            if (/^MLB\d+$/.test(declaredCatalog) && declaredCatalog !== currentCatalogId.toUpperCase()) return false;
            const declaredSeller = clean(root.getAttribute('data-seller-id'));
            const declaredProfileUrl = clean(root.getAttribute('data-seller-profile-url'));
            const declaredProfile = identity(declaredProfileUrl);
            const anchors = nodes('a[href]', root).filter(anchor => !anchor.closest(excludedMetricArea + ', [role="dialog"], aside'));
            if (declaredProfileUrl && !absolute(declaredProfileUrl) || sellerProof(anchors, [declaredSeller], declaredProfile).conflict) return false;
            for (const anchor of anchors) {
                const target = absolute(anchor.getAttribute('href'));
                if (!target) continue;
                const linkedItem = productId(target), linkedUp = (target.match(/\/up\/(MLBU\d+)/i) || [])[1] || '';
                const linkedCatalog = (target.match(/\/p\/(MLB\d+)/i) || [])[1] || '';
                if (linkedItem && currentItemId && linkedItem !== currentItemId) return false;
                if (linkedUp && linkedUp.toUpperCase() !== currentUpId.toUpperCase()) return false;
                if (linkedCatalog && linkedCatalog.toUpperCase() !== currentCatalogId.toUpperCase()) return false;
            }
            return true;
        };
        const modernRootState = (() => {
            if (!isProduct(url)) return { root: null, conflict: false };
            const candidates = nodes(avantDetailRoot, content).filter(root => {
                if (root.closest(cardSelector + ', ' + excludedMetricArea + ', ' + secondaryOffers)) return false;
                const rect = root.getBoundingClientRect(), style = window.getComputedStyle(root);
                if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return false;
                const panel = root.closest('[role="dialog"], aside, [class*="avantpro"][class*="panel"]');
                return !panel || nodes('a[href]', panel).some(anchor => {
                    const target = absolute(anchor.getAttribute('href'));
                    return currentItemId ? productId(target) === currentItemId : target === url;
                });
            });
            if (catalogOfferConflict || sellerId && expectedSellerId && sellerId !== expectedSellerId) {
                // Only login/loading state can be read from the selected offer's panel on a seller mismatch.
                const statusRoot = nativeSellerMismatch && candidates.length === 1 && !candidates[0].closest('aside, [role="dialog"]')
                    && ['data-item-id', 'data-mlb'].every(field => !candidates[0].hasAttribute(field)
                        || offerId(candidates[0].getAttribute(field)) === currentItemId) ? candidates[0] : null;
                return { root: null, statusRoot, conflict: true };
            }
            const matching = candidates.filter(rootMatchesDocument);
            return { root: matching.length === 1 ? matching[0] : null,
                conflict: matching.length > 1 || candidates.length > 0 && matching.length === 0 };
        })();
        const statusRoot = modernRootState.root || modernRootState.statusRoot;
        const avantDetailLogin = statusRoot && nodes('h4', statusRoot).some(title => {
            const panel = title.parentElement;
            return norm(title.textContent) === 'comece a usar o avantpro!' && visibleAuthControl(title)
                && nodes('button', panel).some(button => norm(button.textContent) === 'entrar' && visibleAuthControl(button))
                && nodes('a[href="https://cadastro.avantpro.com.br/ml"]', panel).some(visibleAuthControl);
        });
        const avantAuthRequired = !!(avantDialog || avantDetailLogin || (/(^|\.)avantprocloud\.com\.br$/i.test(location.hostname)
            && location.protocol === 'https:' && (/\/login(?:\/|$)/i.test(location.pathname)
                || nodes('#avantauth-root form').some(visibleAuthControl))));
        const authReason = mlAuthReason || (avantAuthRequired ? 'avant_login_required' : '');
        const sellerCountryEvidence = readSellerCountry();
        if (options?.checkSellerCountry && sellerCountryEvidence) {
            return { url, readyState: document.readyState, sellerId, perfilUrl, sellerCountryEvidence, anuncios: [] };
        }
        const avantDetailLoading = !!(options?.detail && statusRoot
            && nodes('.loader > span', statusRoot).some(label =>
                /^carregando dados avantpro(?:\.{3}|…)?$/.test(norm(label.textContent)) && visibleAuthControl(label)));
        const metricRows = scope => nodes('.avantpro-product-info-row', scope).concat(
            nodes('.avt-rounded-lg.avt-p-3.avt-text-center, .avt-rounded-full.avt-font-semibold', scope)
                .filter(node => !!modernRootState.root && node.closest(avantDetailRoot) === modernRootState.root)
        );
        const metricLabelValue = row => {
            const modernRoot = row.closest(avantDetailRoot);
            if (modernRoot && modernRoot !== modernRootState.root) return null;
            if (row.matches('.avantpro-product-info-row')) {
                const label = row.querySelector('.avantpro-product-info-row-label');
                const value = row.querySelector('.avantpro-product-info-row-value');
                return label ? { label: norm(label.textContent), value: clean(value && value.textContent) } : null;
            }
            if (!modernRoot) return null;
            if (row.matches('.avt-rounded-full')) {
                const value = row.querySelector(':scope > span.avt-min-w-0.avt-flex-1');
                const text = clean(value && value.textContent);
                const sold = text.match(/^(\+?\d[\d.,]*(?:\s*(?:mil|k|mi|milh[aoõ]+es?))?)\s+vendidos?$/i);
                return sold ? { label: 'vendidos', value: sold[1] }
                    : (norm(text) === 'catalogo' ? { label: 'catalogo', value: 'catalogo' } : null);
            }
            const label = row.querySelector(':scope > .avt-mb-1 > span');
            const value = row.querySelector(':scope > .avt-text-base.avt-font-semibold');
            return label ? { label: norm(label.textContent), value: clean(value && value.textContent) } : null;
        };
        const metricNumber = value => {
            let text = clean(value).toLowerCase();
            const matched = text.match(/^(\d[\d.,]*)(?:\s*(mil|k|mi|milh[aoõ]+es?))?$/i);
            if (!matched) return null;
            text = matched[1];
            if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(text)) text = text.replace(/\./g, '').replace(',', '.');
            else if (/^\d+(?:,\d+)?$/.test(text)) text = text.replace(',', '.');
            else if (!/^\d+\.\d{1,2}$/.test(text)) return null;
            const suffix = matched[2] || '';
            const amount = Number(text) * (/^(mil|k)$/i.test(suffix) ? 1000 : (suffix ? 1000000 : 1));
            return Number.isFinite(amount) && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER ? amount : null;
        };
        const metricDate = value => {
            const text = clean(value);
            const br = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s|$)/);
            const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s]|$)/);
            if (!br && !iso) {
                const monthYear = norm(text).match(/^([a-z]+\.?|\d{1,2})\s*(?:\/|(?:\s+de)?\s+)\s*(\d{4})(?:\s*\(aprox\.?\))?$/);
                if (!monthYear || Number(monthYear[2]) < 1900) return '';
                const months = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
                const name = monthYear[1].replace(/\.$/, '');
                const index = /^\d+$/.test(name) ? Number(name) - 1 : months.findIndex(m => m === name || m.slice(0, 3) === name);
                return months[index] ? months[index].slice(0, 3) + '/' + monthYear[2] + ' (aprox.)' : '';
            }
            const year = Number(br ? br[3] : iso[1]), month = Number(br ? br[2] : iso[2]), day = Number(br ? br[1] : iso[3]);
            const date = new Date(Date.UTC(year, month - 1, day));
            if (year < 1900 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
            return String(day).padStart(2, '0') + '/' + String(month).padStart(2, '0') + '/' + year;
        };
        const readMetrics = rows => {
            const modernRoot = modernRootState.root;
            const metrics = { total: null, totalLabel: '', totalText: '', totalPriority: 0, lowerBound: '', lowerBoundPriority: 0,
                estimated: null, estimatedSeen: false, estimatedText: '',
                monthly: null, monthlyLabel: '', monthlyText: '', monthlyHistorical: null, historicalSeen: false, historicalText: '', catalog: false,
                identityConflict: modernRootState.conflict, created: '', createdSeen: false, sellerName: '',
                sellerId: clean(modernRoot && modernRoot.getAttribute('data-seller-id')),
                perfilUrl: absolute(modernRoot && modernRoot.getAttribute('data-seller-profile-url')), rows: 0 };
            for (const row of rows) {
                const pair = metricLabelValue(row);
                if (!pair) continue;
                const { label, value } = pair;
                if (!label) continue;
                metrics.rows += 1;
                if (/^(?:vendas? (?:do|deste) (?:produto|anuncio|item|catalogo)|quantidade vendida|vendas? do vendedor neste anuncio|vendidos?)$/.test(label)) {
                    if (label.includes('catalogo')) metrics.catalog = true;
                    const priority = /(?:anuncio|item)/.test(label) ? 2 : 1;
                    if (value.startsWith('+') && Number.isSafeInteger(metricNumber(value.slice(1)))) {
                        metrics.lowerBound = value;
                        metrics.lowerBoundPriority = priority;
                        continue;
                    }
                    const total = metricNumber(value);
                    if (Number.isSafeInteger(total) && priority >= metrics.totalPriority) {
                        metrics.total = total;
                        metrics.totalLabel = label;
                        metrics.totalText = value;
                        metrics.totalPriority = priority;
                    }
                } else if (label === 'catalogo') metrics.catalog = true;
                else if (/^vendas? estimadas?$/.test(label)) {
                    metrics.estimatedSeen = true;
                    metrics.estimated = metricNumber(value);
                    if (Number.isSafeInteger(metrics.estimated)) metrics.estimatedText = value;
                } else if (/^vendas? mensais$/.test(label)) {
                    metrics.historicalSeen = true;
                    metrics.monthlyHistorical = metricNumber(value.replace(/\s*\/\s*m[eê]s\s*$/i, ''));
                    metrics.historicalText = value;
                } else if (/^ritmo atual(?:\s|\(|$)/.test(label)) {
                    metrics.monthly = metricNumber(value);
                    metrics.monthlyLabel = label;
                    metrics.monthlyText = value;
                } else if (/^(?:anuncio criado em|criado em)$/.test(label)) {
                    metrics.createdSeen = true;
                    metrics.created = metricDate(value);
                } else if (/^(?:nome do )?vendedor$/.test(label)) {
                    metrics.sellerName = value;
                    const anchor = row.querySelector('a[href]');
                    const evidence = identity(anchor && anchor.getAttribute('href'));
                    const conflictingProfile = namedProfile(metrics.perfilUrl) && namedProfile(evidence.perfilUrl)
                        && metrics.perfilUrl.toLowerCase() !== evidence.perfilUrl.toLowerCase();
                    metrics.identityConflict = metrics.identityConflict || !!evidence.conflict || conflictingProfile
                        || !!(metrics.sellerId && evidence.id && metrics.sellerId !== evidence.id);
                    metrics.sellerId = metrics.sellerId || evidence.id;
                    metrics.perfilUrl = metrics.perfilUrl || evidence.perfilUrl;
                }
            }
            return metrics;
        };
        const combineMetrics = (previous, current) => {
            if (!previous || current.identityConflict
                || current.sellerId && sellerId && current.sellerId !== sellerId
                || current.sellerName && previous.sellerName && norm(current.sellerName) !== norm(previous.sellerName)
                || current.sellerId && previous.sellerId && current.sellerId !== previous.sellerId
                || current.perfilUrl && previous.perfilUrl && current.perfilUrl !== previous.perfilUrl) return current;
            const combined = { ...previous, rows: Math.max(previous.rows || 0, current.rows || 0) };
            if (Number.isFinite(current.total) && current.totalPriority >= (previous.totalPriority || 0)) {
                Object.assign(combined, { total: current.total, totalLabel: current.totalLabel, totalPriority: current.totalPriority, totalText: current.totalText });
            } else if (current.lowerBound && current.lowerBoundPriority >= previous.totalPriority && !Number.isFinite(current.total)) {
                Object.assign(combined, { total: null, totalLabel: '', totalPriority: 0, totalText: '' });
            }
            if (current.estimatedSeen) {
                combined.estimatedSeen = true;
                combined.estimated = current.estimated;
                combined.estimatedText = current.estimatedText;
            }
            if (current.monthlyLabel) {
                combined.monthly = current.monthly;
                combined.monthlyLabel = current.monthlyLabel;
                combined.monthlyText = current.monthlyText;
            }
            if (current.historicalSeen) {
                combined.historicalSeen = true;
                combined.monthlyHistorical = current.monthlyHistorical;
                combined.historicalText = current.historicalText;
            }
            if (current.createdSeen) {
                combined.createdSeen = true;
                combined.created = current.created;
            }
            for (const field of ['lowerBound', 'lowerBoundPriority', 'sellerName', 'sellerId', 'perfilUrl']) if (current[field]) combined[field] = current[field];
            if (current.sellerId || current.perfilUrl) combined.identityConflict = !!current.identityConflict;
            combined.catalog = !!(previous.catalog || current.catalog);
            return combined;
        };
        const floatingRows = metricRows(document).filter(row => {
            if (row.closest(cardSelector + ', [class*="recommend"], [class*="carousel"], [class*="same-seller"], [class*="eshop"]')) return false;
            const rect = row.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && window.getComputedStyle(row).visibility !== 'hidden';
        });
        const floatingRowsFor = (id, itemUrl) => floatingRows.filter(row => {
            const panel = row.closest('[role="dialog"], aside, [class*="avantpro"][class*="panel"]');
            if (!panel) return false;
            return nodes('a[href]', panel).some(anchor => {
                const target = absolute(anchor.getAttribute('href'));
                return id ? productId(target) === id : target === itemUrl;
            });
        });
        const detailNodeBelongs = (node, id, itemUrl) => {
            const modernRoot = node.closest(avantDetailRoot);
            if (catalogOfferConflict || recoveredOffer && (!modernRoot || !panelDeclaresOffer(modernRoot))) return false;
            if (modernRoot && modernRoot !== modernRootState.root) return false;
            const panel = node.closest('[role="dialog"], aside, [class*="avantpro"][class*="panel"]');
            if (panel) {
                return nodes('a[href]', panel).some(anchor => {
                    const target = absolute(anchor.getAttribute('href'));
                    return id ? productId(target) === id : target === itemUrl;
                });
            }
            return content.contains(node) && !node.closest(cardSelector + ', [class*="recommend"], [class*="carousel"], [class*="same-seller"], [class*="eshop"]');
        };
        const structuredCache = window.__JK_PM_AVANT_STRUCTURED_CACHE_V3 || (window.__JK_PM_AVANT_STRUCTURED_CACHE_V3 = Object.create(null));
        const currentClick = window.__JK_AVANT_LAST_CARD_CLICKED || {};
        const resolvedKeys = (window.__JK_AVANT_LAST_QUEUE_RESULT || {}).resolvedKeys || [];
        const resultRoot = content.querySelector('.ui-search-layout, [data-testid="search-results"], .ui-search-results') || content;
        nodes(cardSelector, resultRoot).forEach(node => {
            if (node.closest('[class*="recommend"], [class*="carousel"], .ui-recommendations, [class*="ui-category-trends"]')) return;
            const outer = node.closest('.ui-search-layout__item, [data-testid="search-result"]') || node;
            if (seenElements.has(outer)) return;
            seenElements.add(outer);
            cards.push(outer);
        });
        const anuncios = [], known = new Set();
        for (const card of options && options.detail ? [] : cards) {
            const link = nodes('a[href]', card).find(anchor => isProduct(absolute(anchor.getAttribute('href'))));
            if (!link) continue;
            const productUrl = absolute(link.getAttribute('href'));
            const id = productId(productUrl, card);
            const key = id || productUrl;
            if (known.has(key)) continue;
            known.add(key);
            const cardLinks = nodes('a[href]', card).filter(anchor => !anchor.closest(excludedMetricArea));
            const sellerLink = cardLinks.find(anchor => {
                const info = identity(anchor.getAttribute('href'));
                return info.id || info.perfilUrl;
            });
            const enclosingSeller = link.closest('[data-seller-id]');
            const cardIdentity = sellerProof(cardLinks, [clean(card.getAttribute('data-seller-id')),
                enclosingSeller && card.contains(enclosingSeller) && clean(enclosingSeller.getAttribute('data-seller-id'))]);
            const attributedSeller = cardIdentity.id;
            const owner = link.closest(cardSelector);
            const linkedId = productId(productUrl);
            const linkedCatalog = catalogId(productUrl);
            // A catalog card can select its offer by wid; any native ID on the card must agree.
            const internationalCard = owner && card.contains(owner) && !cardIdentity.conflict
                && !link.closest(excludedMetricArea + ', ' + avantSelector) && (!linkedId || !id || id === linkedId)
                && (!linkedCatalog || !!id && !catalogOfferFromAddress(productUrl, linkedCatalog).conflict)
                && [owner, card].every(node => !node.hasAttribute('data-item-id') || !!id && offerId(node.getAttribute('data-item-id')) === id)
                && nodes('.poly-component__cbt', owner).some(node => node.closest(cardSelector) === owner
                    && nativeBadgeBelongs(node, owner, id, attributedSeller));
            const avantRoots = nodes(avantSelector + ', [data-jk-field]', card);
            const avantIdentity = sellerProof(cardLinks.filter(anchor => anchor.closest(avantSelector + ', [data-jk-field]')));
            const localRows = metricRows(card);
            let metrics = readMetrics(localRows);
            const clickedId = clean(currentClick.id || currentClick.mlb).replace('-', '').toUpperCase();
            const capturedCurrent = !!(id && clickedId === id && resolvedKeys.includes('id:' + id));
            metrics = combineMetrics(structuredCache[key], metrics);
            if (capturedCurrent) metrics = combineMetrics(metrics, readMetrics(floatingRowsFor(id, productUrl)));
            if (cardIdentity.conflict || avantIdentity.conflict || metrics.identityConflict) delete structuredCache[key];
            else if (metrics.rows) structuredCache[key] = metrics;
            const image = card.querySelector('img');
            const title = card.querySelector('.poly-component__title, .ui-search-item__title, h2, h3') || link;
            const oldPrice = '.poly-price__old, .andes-money-amount--previous, .andes-money-amount--previous-price, [class*="previous-price"], .price-tag__disabled, s, del';
            const priceScopes = nodes('.poly-price__current, .ui-search-price__second-line', card);
            const priceFractions = priceScopes.flatMap(scope => nodes('.andes-money-amount__fraction, .price-tag-fraction', scope))
                .concat(nodes('.andes-money-amount__fraction, .price-tag-fraction', card));
            const price = priceFractions.find(node => !node.closest(oldPrice));
            const amount = price && (price.closest('.andes-money-amount, .price-tag') || price.parentElement);
            const cents = amount && amount.querySelector('.andes-money-amount__cents, .price-tag-cents');
            const integerPart = price ? Number(clean(price.textContent).replace(/\./g, '').replace(',', '.')) : NaN;
            const centsText = clean(cents && cents.textContent).replace(/\D/g, '');
            const priceValue = Number.isFinite(integerPart) ? integerPart + (centsText ? Number(centsText) / 100 : 0) : null;
            anuncios.push({
                ...(internationalCard ? { internationalOffer: true } : {}),
                id, key, url: productUrl, titulo: clean(title.textContent), imagem: image ? (image.getAttribute('data-src') || image.currentSrc || image.src || '') : '',
                preco: priceValue,
                posicao: anuncios.length + 1, catalogo: /\/p\/MLB/i.test(productUrl) || !!metrics.catalog || /\bcatalogo\b/.test(metrics.totalLabel),
                seller_id: attributedSeller, seller_perfil_url: cardIdentity.perfilUrl,
                vendedor: clean(sellerLink && sellerLink.textContent),
                _avantEvidence: {
                    present: avantRoots.length > 0,
                    sellerId: avantIdentity.id || metrics.sellerId, perfilUrl: avantIdentity.perfilUrl || metrics.perfilUrl,
                    identityConflict: !!(cardIdentity.conflict || avantIdentity.conflict || metrics.identityConflict), sellerMetric: metrics.totalPriority === 2, metrics
                }
            });
        }
        // Item pages are used for discovery and optional explicit detail collection.
        let avantDetailDataRead = false;
        let avantDetailMissingFields = null;
        if (!anuncios.length && isProduct(url) && document.querySelector('.ui-pdp-title, [data-testid="product-title"]')) {
            const title = document.querySelector('.ui-pdp-title, [data-testid="product-title"]');
            const belongsToOffer = node => detailNodeBelongs(node, currentItemId, url);
            const avantRoots = nodes(avantSelector, content).filter(belongsToOffer);
            const proof = sellerProof(nodes('a[href]', content).filter(anchor => anchor.closest(avantSelector) && belongsToOffer(anchor)),
                [clean(modernRootState.root && modernRootState.root.getAttribute('data-seller-id'))],
                identity(modernRootState.root && modernRootState.root.getAttribute('data-seller-profile-url')));
            const detailKey = currentItemId || url;
            const measured = readMetrics(floatingRows.filter(belongsToOffer));
            const measuredMonthly = measured.historicalSeen ? measured.monthlyHistorical : measured.monthly;
            const measuredSales = Number.isFinite(measured.total) || Number.isFinite(measured.estimated) || !!measured.lowerBound;
            avantDetailDataRead = !proof.conflict && !measured.identityConflict
                && measuredSales && !!measured.created && Number.isFinite(measuredMonthly);
            // Report what is visible in this read, before merging values from earlier reads.
            if (options?.detail && !avantDetailIdentityConflict && !headerConflict && !primaryIdentity.conflict
                && !proof.conflict && !measured.identityConflict
                && (measured.rows > 0 || modernRootState.root && belongsToOffer(modernRootState.root))) {
                avantDetailMissingFields = [];
                if (!Number.isSafeInteger(measured.total) && !Number.isSafeInteger(measured.estimated) && !measured.lowerBound) avantDetailMissingFields.push('vendas');
                if (!measured.created) avantDetailMissingFields.push('data_criacao');
                if (!Number.isFinite(measuredMonthly)) avantDetailMissingFields.push('media_mensal');
            }
            const metrics = avantDetailDataRead ? measured : combineMetrics(structuredCache[detailKey], measured);
            if (proof.conflict || metrics.identityConflict) delete structuredCache[detailKey];
            else if (metrics.rows) structuredCache[detailKey] = metrics;
            anuncios.push({ id: currentItemId, key: detailKey, url, titulo: clean(title.textContent), catalogo: !!currentCatalogId || !!metrics.catalog || /\bcatalogo\b/.test(metrics.totalLabel),
                ...(internationalOffer ? { internationalOffer: true } : {}),
                seller_id: sellerId, seller_perfil_url: perfilUrl, vendedor,
                _avantEvidence: { present: avantRoots.length > 0, detailPage: !!(options && options.detail), sellerId: proof.id || metrics.sellerId, perfilUrl: proof.perfilUrl || metrics.perfilUrl, identityConflict: !!(proof.conflict || metrics.identityConflict), sellerMetric: metrics.totalPriority === 2, metrics }
            });
        }
        const categoriesByUrl = new Map();
        const categoryIndexPage = /^\/categorias\/?$/.test(location.pathname);
        const excludedCategoryArea = '[class*="carousel"], [class*="recommend"], [class*="trending"], [data-testid="trends"], [class*="breadcrumb"], [aria-label*="breadcrumb" i], [aria-label*="caminho" i], [data-testid="breadcrumb"], .ui-search-filter-hierarchy--parent, .ui-search-filter-hierarchy--selected';
        const parentCategoryPaths = new Set(nodes('[class*="breadcrumb"] a[href], [aria-label*="breadcrumb" i] a[href], [data-testid="breadcrumb"] a[href]', content)
            .map(anchor => categoryPath(absolute(anchor.getAttribute('href')))));
        const currentCategoryPath = categoryPath(url);
        const containers = categoryIndexPage ? nodes('.categories__container, .categories, .category-list, .categories-list, [data-testid="categories"]', content)
            .filter(group => !group.closest(excludedCategoryArea)) : [];
        let categoryLinks = [];
        for (const group of containers.filter(group => !containers.some(other => other !== group && other.contains(group)))) {
            let links = nodes('a[href]', group);
            if (categoryIndexPage) {
                // Category directories can also list grandchildren. Prefer their
                // highest heading links, then the outermost list level.
                const headingLevel = anchor => {
                    const heading = anchor.closest('h1, h2, h3, h4, h5, h6') || anchor.querySelector('h1, h2, h3, h4, h5, h6');
                    return heading ? Number(heading.tagName.slice(1)) : Infinity;
                };
                const titles = links.filter(anchor => anchor.matches('.categories__title-link') || anchor.closest('.categories__title'));
                const bestHeading = Math.min(Infinity, ...links.map(headingLevel));
                if (titles.length) links = titles;
                else if (Number.isFinite(bestHeading)) links = links.filter(anchor => headingLevel(anchor) === bestHeading);
                else {
                    const listDepth = anchor => {
                        let depth = 0;
                        for (let parent = anchor.parentElement; parent && parent !== group; parent = parent.parentElement) {
                            if (parent.matches('ul, ol')) depth += 1;
                        }
                        return depth;
                    };
                    const shallowest = Math.min(Infinity, ...links.map(listDepth));
                    links = links.filter(anchor => listDepth(anchor) === shallowest);
                }
            }
            categoryLinks = categoryLinks.concat(links);
        }
        // Mercado Livre has many filter groups. Only Category is a tree edge;
        // price, location, shipping and sort links are not child categories.
        const groupSelector = '.ui-search-filter-container, .ui-search-filter-dl, [data-filter-id], [data-testid="category-filter"]';
        const groupKind = group => {
            const filterId = group.getAttribute('data-filter-id');
            if (filterId) return filterId === 'category' ? 'category' : 'other';
            if (group.getAttribute('data-testid') === 'category-filter') return 'category';
            let title = nodes('.ui-search-filter-dt, .ui-search-filter-dt-title, .ui-search-filter-title, h2, h3, legend', group)
                .find(node => node.closest(groupSelector) === group);
            if (!title && group.matches('dl.ui-search-filter-dl')) {
                const terms = nodes(':scope > dt', group);
                if (terms.length > 1) return 'other';
                title = terms[0];
            }
            return title ? (/^categorias?$/.test(norm(title.textContent)) ? 'category' : 'other') : '';
        };
        const groups = nodes(groupSelector, content);
        const belongsToCategoryGroup = (anchor, group) => {
            for (let parent = anchor.parentElement; parent && parent !== group; parent = parent.parentElement) {
                if (parent.matches(groupSelector)) {
                    if (groupKind(parent) === 'other') return false;
                } else if (parent.tagName === 'DL' && parent.querySelector(':scope > dt')) return false;
            }
            return true;
        };
        const categoryModal = /_FiltersAvailableSidebar$/.test(location.pathname)
            && location.search === '?filter=category' && content.querySelector('.ui-search-modal');
        if (categoryModal) categoryLinks.push(...nodes('a.ui-search-search-modal-filter[href]', categoryModal));
        for (const group of groups) {
            if (groupKind(group) === 'category') {
                for (const anchor of nodes('a[href]', group)) {
                    if (anchor.closest(excludedCategoryArea) || !belongsToCategoryGroup(anchor, group)) continue;
                    rememberCategoryExpansion(anchor.getAttribute('href'));
                }
                categoryLinks = categoryLinks.concat(nodes('a[href]', group).filter(anchor => belongsToCategoryGroup(anchor, group)));
            }
        }
        const categoryData = anchor => {
            // The public category index still links this one root through HTTP.
            // Its confirmed HTTPS destination is a category hub, not a global
            // permission to follow HTTP links in listings or seller collection.
            const href = anchor.getAttribute('href');
            let categoryUrl = absolute(categoryIndexPage && href === 'http://www.mercadolivre.com.br/imoveis/'
                ? 'https://www.mercadolivre.com.br/c/imoveis' : href);
            if (categoryModal && categoryUrl) {
                const modalLink = new URL(categoryUrl);
                if (modalLink.search === '?filter=category') { modalLink.search = ''; categoryUrl = modalLink.href; }
            }
            const categoryFilterAnchor = groups.some(group => groupKind(group) === 'category' && group.contains(anchor)
                && belongsToCategoryGroup(anchor, group))
                || categoryModal && categoryModal.contains(anchor) && anchor.matches('a.ui-search-search-modal-filter[href]');
            const nameNode = categoryFilterAnchor && anchor.querySelector('.ui-search-filter-name');
            const name = clean(nameNode ? nameNode.textContent : anchor.textContent);
            const label = norm(name);
            if (anchor.closest(excludedCategoryArea) || anchor.matches('[aria-current="page"], [aria-disabled="true"]')) return null;
            if (categoryExpansionUrl(href)) return null;
            if (/^(?:mostrar (?:mais|menos)|ver (?:tudo|todos(?: os produtos)?|mais)|(?:ver )?todas?(?: as)? categorias|voltar(?:\b.*)?|retornar(?:\b.*)?|pagina anterior|anterior)$/.test(label)) return null;
            if (!categoryUrl || !name || isProduct(categoryUrl) || identity(categoryUrl).id || identity(categoryUrl).perfilUrl || categoryUrl === url) return null;
            let trackedCategoryId = '';
            if (categoryFilterAnchor) {
                try {
                    const raw = new URL(href, url);
                    if (raw.hash) {
                        if (href.length > 4000 || /[\\\u0000-\u0020]/.test(href)) return null;
                        const fragment = decodeURIComponent(raw.hash.slice(1));
                        // Ordinary navigation/tracking fragments carry no ID.
                        // Applied-filter metadata must validate completely;
                        // a conflicting claim cannot fall back to its name.
                        const params = new URLSearchParams(fragment);
                        if ([...params.keys()].some(key => /^applied_(?:filter|value)_/i.test(key))) {
                            const allowed = new Set(['applied_filter_id', 'applied_filter_name', 'applied_filter_order', 'applied_value_id', 'applied_value_name',
                                'applied_value_order', 'applied_value_results', 'is_custom', 'view_more_flag']);
                            if ([...params.keys()].some(key => !allowed.has(key) || params.getAll(key).length !== 1)
                                || params.get('applied_filter_id') !== 'category' || !/^MLB\d+$/.test(params.get('applied_value_id') || '')
                                || params.has('applied_value_name') && norm(params.get('applied_value_name')) !== label) return null;
                            trackedCategoryId = params.get('applied_value_id');
                        }
                    }
                } catch (_error) { return null; }
            }
            const destination = new URL(categoryUrl), candidatePath = categoryPath(categoryUrl);
            if (!(['lista.mercadolivre.com.br', 'imoveis.mercadolivre.com.br', 'servicos.mercadolivre.com.br'].includes(destination.hostname)
                || /^\/(?:c|categorias)\//.test(destination.pathname))) return null;
            if (!candidatePath || candidatePath === '/categorias' || candidatePath === currentCategoryPath || parentCategoryPaths.has(candidatePath)) return null;
            if (!categoryIndexPage && currentCategoryPath.startsWith(candidatePath + '/')) return null;
            if (/_?(?:PriceRange|OrderId|Desde|CustoEnvio|SHIPPING|ITEM_CONDITION|BRAND|LOCATION)_|[?&](?:page|offset|sort|price|shipping|brand|state|city)=/i.test(categoryUrl)) return null;
            const id = categoryUrl.match(/(?:_CATEGORY_|\/)(MLB\d+)/i);
            if (trackedCategoryId && id && id[1].toUpperCase() !== trackedCategoryId) return null;
            return { key: trackedCategoryId || (id ? id[1].toUpperCase() : categoryUrl), nome: name, url: categoryUrl };
        };
        for (const anchor of categoryLinks) {
            const category = categoryData(anchor);
            if (!category) continue;
            const typed = /^MLB\d+$/.test(category.key);
            if (typed) rememberTypedRoute(category);
            if (typed || !categoriesByUrl.has(category.url)) categoriesByUrl.set(category.url, category);
        }
        // Nordic exposes the complete Category filter, including values hidden
        // behind "Mostrar mais". IDs are read together with their own permalinks.
        if (categoryStructuredNavigation) categoryStructuredNavigation.categories = [...structuredCategories.values()]
            .filter(category => !categoryConflictingRouteIds.has(category.key));
        for (const category of categoryStructuredNavigation?.categories || []) {
            const destination = new URL(category.url);
            if (!/^MLB\d+$/.test(category.key) || destination.search || destination.username || destination.password
                || /_(?:Desde|OrderId|PriceRange|SHIPPING|BRAND|ITEM_CONDITION|Container)_/i.test(destination.pathname)) continue;
            categoriesByUrl.set(category.url, category);
        }
        const categories = [...categoriesByUrl.values()].filter(category => !categoryConflictingRouteIds.has(categoryIdsByUrl.get(category.url)));
        // The canonical index exposes both roots and their direct children.
        // /c/... can be a marketing landing; do not infer its tree from carousels.
        const categoryTree = categoryIndexPage ? categories.map(category => ({ ...category, children: [] })) : [];
        if (categoryIndexPage) {
            const seenGroups = new Set();
            for (const group of nodes('.categories__container', content)) {
                const title = group.querySelector('.categories__title-link, .categories__title a[href]');
                const rootCategory = title && categoryData(title);
                const tree = rootCategory && categoryTree.find(category => category.url === rootCategory.url);
                if (!tree) continue;
                if (seenGroups.has(tree.url)) { tree.children = []; continue; }
                seenGroups.add(tree.url);
                const children = new Map();
                for (const anchor of nodes('.categories__list a[href]', group)) {
                    if (anchor.closest('.categories__container') !== group) continue;
                    const child = categoryData(anchor);
                    if (!child || child.url === tree.url) continue;
                    const previous = children.get(child.url);
                    if (previous === null || previous && (previous.key !== child.key || norm(previous.nome) !== norm(child.nome))) {
                        children.set(child.url, null);
                    } else children.set(child.url, child);
                }
                tree.children = [...children.values()].filter(Boolean);
            }
        }
        const categoryIndex = nodes('a[href]').find(anchor => /^(?:ver (?:mais|todas as)|todas as|mais) categorias$/.test(norm(anchor.textContent)) && /\/categorias\/?(?:$|\?)/.test(absolute(anchor.href)));
        const categoriesIndexUrl = absolute(categoryIndex && categoryIndex.href);
        // The ML rescue component marks an unrecognized search route. An ID
        // merely present in that route cannot prove a legitimate empty category.
        const categoryRescue = nodes('.ui-search-rescue .ui-search-rescue__title', content)
            .some(title => !title.closest(excludedCategoryArea) && title.getClientRects().length > 0
                && norm(title.textContent) === 'nao encontramos resultados para a sua busca');
        const categoryHeading = nodes('h1', content).some(heading => clean(heading.textContent)
            && !heading.closest(excludedCategoryArea + ', .ui-search-rescue'));
        const categoryBreadcrumb = nodes('[class*="breadcrumb"] a[href], [aria-label*="breadcrumb" i] a[href], [aria-label*="caminho" i] a[href], [data-testid="breadcrumb"] a[href]', content)
            .some(anchor => {
                const href = absolute(anchor.getAttribute('href'));
                if (!href || isProduct(href) || identity(href).id || identity(href).perfilUrl) return false;
                const parsed = new URL(href), pathname = categoryPath(href);
                return (['lista.mercadolivre.com.br', 'imoveis.mercadolivre.com.br', 'servicos.mercadolivre.com.br'].includes(parsed.hostname)
                    && pathname && pathname !== '/') || (['www.mercadolivre.com.br', 'mercadolivre.com.br'].includes(parsed.hostname)
                    && /^\/(?:c|categorias)\/[^/]+/.test(pathname));
            });
        const categoryNotFound = categoryRescue && anuncios.length === 0 && !isProduct(url)
            && !currentIdentity.id && !currentIdentity.perfilUrl && !authRequired
            && !categoryHeading && !categoryBreadcrumb && !categoryDocumentIdentity;
        const scrolling = document.scrollingElement || document.documentElement || document.body || {};
        const y = Number(window.scrollY || scrolling.scrollTop || 0), height = Number(scrolling.scrollHeight || 0), viewport = Number(window.innerHeight || 800);
        // Some official Trends hubs are static HTML without category metadata.
        // This descriptor authorizes only examining child hrefs; it cannot
        // establish a category ID or make recommendation cards into listings.
        const categoryNavigationHub = (() => {
            if (!categoryTrends || categoryBrowse || categoryDocumentIdentity || categoryIdentityConflict
                || authRequired || avantAuthRequired || currentIdentity.id || currentIdentity.perfilUrl || isProduct(url)) return null;
            const headings = nodes('h1', content).filter(node => !node.closest(excludedCategoryArea));
            const canonicals = nodes('link[rel="canonical"]');
            if (headings.length !== 1 || canonicals.length !== 1) return null;
            const heading = clean(headings[0].textContent);
            if (!heading || heading.length > 400) return null;
            try {
                const current = new URL(location.href), canonical = new URL(canonicals[0].getAttribute('href'), current.href);
                if (current.protocol !== 'https:' || current.hostname !== 'lista.mercadolivre.com.br'
                    || current.username || current.password || current.port && current.port !== '443'
                    || current.search || current.hash || canonical.href !== current.href) return null;
                return { version: 1, url: current.href, canonical: canonical.href, heading };
            } catch (_error) { return null; }
        })();
        function readSellerCountry() {
            if (!url || options && !options.checkSellerCountry || authReason || document.readyState !== 'complete' || headerConflict || primaryIdentity.conflict
                || !/^[1-9]\d*$/.test(sellerId)) return null;
            const address = new URL(location.href);
            if (address.protocol !== 'https:' || address.port || address.username || address.password
                || !/^(?:[a-z0-9-]+\.)*mercadolivre\.com\.br$/i.test(address.hostname)
                || expectedSellerId && expectedSellerId !== sellerId) return null;
            const product = isProduct(url);
            if (product) {
                if (!currentItemId || catalogOfferConflict || avantDetailIdentityConflict) return null;
            } else if (currentIdentity.id !== sellerId
                || !/^\/(?:(?:veiculos\/)?_(?:CustId|SellerId)_\d+|(?:pagina|perfil|loja)\/[\w-]+)\/?$/i.test(address.pathname)) return null;
            const scripts = nodes('script#__PRELOADED_STATE__, script#__NEXT_DATA__, script#__NORDIC_RENDERING_CTX__')
                .filter(script => !script.src && !script.closest(sellerExcluded));
            if (scripts.length > 12) return null;
            const countries = new Set();
            const matchesSeller = value => value === sellerId || Number.isSafeInteger(value) && String(value) === sellerId;
            for (const script of scripts) {
                const text = script.textContent || '';
                if (text.length > 8 * 1024 * 1024) return null;
                let state;
                try {
                    state = script.id === '__NORDIC_RENDERING_CTX__' ? assignedJson(text, /^\s*_n\.ctx\.r\s*=\s*/) : JSON.parse(text);
                } catch (_error) { return null; }
                const props = script.id === '__NORDIC_RENDERING_CTX__' ? state?.appProps?.pageProps : state?.props?.pageProps;
                for (const source of [state, state?.initialState, props, props?.initialState]) {
                    if (!source) continue;
                    const item = source.item;
                    if (product && item?.id !== currentItemId) continue;
                    if (product && item.seller_id != null && !matchesSeller(item.seller_id)) return null;
                    // Read the account of the current offer or inventory owner. Shipping and other offers are separate entities.
                    for (const account of product ? [item.seller, source.seller] : [source.seller]) {
                        if (!account) continue;
                        if (account.id != null && !matchesSeller(account.id)) return null;
                        if (account.country_id == null) continue;
                        if (!matchesSeller(account.id) || typeof account.country_id !== 'string' || !/^[A-Z]{2}$/.test(account.country_id)) return null;
                        countries.add(account.country_id);
                    }
                }
            }
            return countries.size === 1 ? { sellerId, countryId: [...countries][0] } : null;
        }
        return { url, effectiveCategoryId, categoryDocumentIdentity, categoryIdentityConflict, categoryContext, categoryStructuredNavigation, categoryBrowse, categoryFilterMoreUrl, categoryItems,
            categoryTrends, categoryNavigationHub, categoryConflictingRouteIds: [...categoryConflictingRouteIds],
            readyState: document.readyState, categories, categoryTree, categoriesIndexUrl, listingUrl, anuncios, nextUrl, hasNext, perfilUrl, sellerId, vendedor, seller_identity_conflict: !!primaryIdentity.conflict || headerConflict, seller_name_kind: primaryStore && !headerConflict ? 'store_brand' : 'seller', allAdsUrl,
            authRequired, avantAuthRequired, authReason, avantDetailLoading,
            ...(nativeSellerMismatch && !authReason && !avantDetailLoading ? { avantDetailSellerMismatch: { itemId: currentItemId, sellerId: reportedSeller } } : {}),
            ...(sellerCountryEvidence ? { sellerCountryEvidence } : {}),
            ...(internationalOffer ? { internationalOffer: true } : {}),
            ...(options?.detail ? { avantDetailDataRead, avantDetailIdentityConflict, avantDetailMissingFields } : {}),
            ...(avantDetailLoading && isProduct(url) ? { avantLoadingOffer: { id: currentItemId, url } } : {}),
            hasChildren: categories.length > 0, categoryNotFound,
            categoryFilterPresent: groups.some(group => groupKind(group) === 'category'),
            empty: /nao (?:ha|encontramos|temos) (?:anuncios|produtos|resultados)|nenhum (?:anuncio|produto|resultado)/.test(bodyText),
            y, height, viewport, atBottom: y + viewport >= height - 16
        };
    }

    function clickNextCategoryPage(expectedUrl) {
        const canonical = value => {
            try {
                const url = new URL(value, location.href);
                if (url.protocol !== 'https:' || !/(^|\.)mercadolivre\.com\.br$/i.test(url.hostname)) return '';
                url.hash = '';
                for (const key of ['tracking_id', 'position', 'polycard_client', 'sid', 'reco_id', 'searchVariation']) url.searchParams.delete(key);
                return url.href;
            } catch (_error) { return ''; }
        };
        const current = canonical(location.href);
        if (!expectedUrl || !current || current !== canonical(expectedUrl)) return { clicked: false, hasNext: false, reason: 'category_url_mismatch' };
        if (/_CustId_|_SellerId_|[?&](?:seller_id|custid|cust_id)=|\/(?:perfil|loja|pagina|stores?|p|up)\/|\/MLB-\d+/i.test(current)) return { clicked: false, hasNext: false, reason: 'not_category_page' };
        const next = document.querySelector('a[rel="next"], .andes-pagination__button--next a, [data-andes-pagination-control="next"], a.andes-pagination__link[title="Seguinte"], a[aria-label="Seguinte"]');
        if (!next || next.matches('[disabled], [aria-disabled="true"]') || next.closest('[aria-disabled="true"], .andes-pagination__button--disabled')) return { clicked: false, hasNext: false, reason: 'no_next_page' };
        const destination = next.getAttribute('href');
        if (destination && !canonical(destination)) return { clicked: false, hasNext: false, reason: 'invalid_next_url' };
        next.click();
        return { clicked: true, hasNext: true, reason: 'next_clicked' };
    }

    async function withItemLinks(extract) {
        // Favoritos' parser predates #wid links. Preserve that identity while
        // its existing DOM parser runs, then restore the exact original hrefs.
        const changed = [];
        for (const anchor of document.querySelectorAll('a[href*="#"]')) {
            try {
                const original = anchor.getAttribute('href');
                const url = new URL(original, location.href);
                if (url.protocol !== 'https:' || !/(^|\.)mercadolivre\.com\.br$/i.test(url.hostname) || url.searchParams.has('wid')) continue;
                let wid = new URLSearchParams(url.hash.slice(1)).get('wid');
                if (!wid) {
                    try { wid = new URLSearchParams(decodeURIComponent(url.hash.slice(1))).get('wid'); } catch (_error) {}
                }
                if (!/^MLB\d{6,}$/i.test(wid || '')) continue;
                url.searchParams.set('wid', wid.toUpperCase());
                url.hash = '';
                const canonical = url.href;
                anchor.setAttribute('href', canonical);
                changed.push({ anchor, original, canonical });
            } catch (_error) {}
        }
        try { return await extract(); }
        finally {
            for (const item of changed) {
                if (item.anchor.getAttribute('href') === item.canonical) item.anchor.setAttribute('href', item.original);
            }
        }
    }

    function mergeAvant(page, raw, seller) {
        const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const identity = (id, value) => {
            const result = { id: String(id || ''), profile: '', page: '', conflict: false };
            try {
                const url = new URL(value);
                const store = url.pathname.match(/^\/loja\/([^/]+)/i);
                result.profile = store ? 'https://www.mercadolivre.com.br/loja/' + store[1].toLowerCase()
                    : (url.origin + url.pathname.replace(/\/$/, '')).toLowerCase();
                if (url.protocol === 'https:' && !url.username && !url.password && !url.port
                    && /^(?:www|lista)\.mercadolivre\.com\.br$/.test(url.hostname)) {
                    result.page = url.pathname.match(/^\/pagina\/([\w-]+)\/?$/i)?.[1].toLowerCase() || '';
                    if (result.page) {
                        const ids = new Set(result.id ? [result.id] : []);
                        for (const [key, val] of url.searchParams) if (/^(?:seller_id|cust_?id)$/i.test(key) && /^\d+$/.test(val)) ids.add(val);
                        result.conflict = ids.size > 1;
                        result.id = [...ids][0] || '';
                    }
                }
            } catch (_err) { /* An offer may expose only a numeric seller ID. */ }
            return result;
        };
        const expected = identity(String(seller.sellerId || seller.seller_id || seller.id || '').replace(/^seller:/, ''), seller.perfilUrl || seller.seller_perfil_url);
        const { id: wantedId, profile: wantedProfile } = expected;
        const same = (id, url) => {
            const observed = identity(id, url);
            if (expected.conflict || observed.conflict || expected.page && observed.page && expected.page !== observed.page) return false;
            if (wantedId && observed.id) return wantedId === observed.id;
            return !!(expected.page && expected.page === observed.page || wantedProfile && wantedProfile === observed.profile);
        };
        const pageMatches = same(page.sellerId, page.perfilUrl);
        const avant = Array.isArray(raw && raw.anuncios) ? raw.anuncios : [];
        page.anuncios = page.anuncios.map(base => {
            const found = avant.find(item => (base.id && String(item.id || item.mlb).replace('-', '') === base.id) || (item.url && item.url.split('#')[0] === base.url.split('#')[0])) || {};
            const evidence = base._avantEvidence || {};
            const metrics = evidence.metrics || {};
            const idConflict = !!(base.seller_id && wantedId && String(base.seller_id) !== wantedId);
            const directMatches = same(base.seller_id, base.seller_perfil_url);
            const scoped = !page.seller_identity_conflict && !idConflict && (directMatches || ((!base.seller_id && !base.seller_perfil_url) && pageMatches));
            const sellerId = base.seller_id || (scoped ? page.sellerId : '');
            const sellerProfile = base.seller_perfil_url || (scoped ? page.perfilUrl : '');
            const strongNumeric = wantedId && (String(base.seller_id || '') === wantedId || String(evidence.sellerId || '') === wantedId);
            const storeBrand = /\/loja\//.test(wantedProfile) || seller.seller_name_kind === 'store_brand';
            const meaningfulName = value => {
                const text = String(value || '').replace(/\s+/g, ' ').trim();
                const normalized = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
                return !text || text === wantedId || /^(?:id:)?[\d\s.,_-]+$/.test(normalized)
                    || /^(?:(?:ir para|visitar|acessar|ver|conhecer) (?:a |o )?)?(?:loja(?: oficial)?|perfil(?: do vendedor)?|vendedor|todos os (?:produtos|anuncios))$/.test(normalized)
                    || /^(?:ver|veja) (?:todos os |mais )?(?:produtos|anuncios)$/.test(normalized)
                    || /^(?:nome (?:pendente|nao identificado)|vendedor (?:nao identificado|desconhecido))\b/.test(normalized)
                || /^(?:vendedor|seller|comprar|saiba mais)$/.test(normalized) ? '' : text;
            };
            const observedName = meaningfulName(metrics.sellerName) || meaningfulName(found.vendedor);
            const identityConflict = !!evidence.identityConflict || !!((evidence.sellerId || evidence.perfilUrl) && !same(evidence.sellerId, evidence.perfilUrl));
            const targetName = meaningfulName(seller.vendedor || seller.nome);
            const nameConflict = identityConflict || !!(!strongNumeric && !storeBrand && targetName && observedName && norm(targetName) !== norm(observedName));
            const source = 'avantpro_dom_estruturado';
            // A seller-specific count belongs to this offer. Product estimates and
            // public thresholds in the same panel have different meanings.
            const useEstimate = !evidence.sellerMetric && Number.isSafeInteger(metrics.estimated);
            const sales = useEstimate ? metrics.estimated : metrics.total;
            const salesLabel = useEstimate ? 'vendas estimadas' : metrics.totalLabel || (metrics.lowerBound ? 'vendidos' : '');
            const salesText = useEstimate ? metrics.estimatedText : metrics.totalText || metrics.lowerBound || '';
            const monthly = metrics.historicalSeen ? metrics.monthlyHistorical : metrics.monthly;
            const monthlyLabel = metrics.historicalSeen ? 'vendas mensais' : metrics.monthlyLabel || '';
            const monthlyText = metrics.historicalSeen ? metrics.historicalText : metrics.monthlyText || '';
            const validSales = Number.isFinite(sales) && sales >= 0;
            const validMonthly = Number.isFinite(monthly) && monthly >= 0;
            const catalogueProof = !base.catalogo || (evidence.sellerMetric && same(evidence.sellerId, evidence.perfilUrl));
            const rankable = scoped && !nameConflict && catalogueProof && validSales && validMonthly;
            const item = { ...base, vendedor: nameConflict ? '' : observedName || meaningfulName(base.vendedor) || meaningfulName(page.vendedor),
                seller_name_kind: observedName ? 'seller' : page.seller_name_kind || 'seller',
                seller_name_source: observedName ? 'avant' : 'perfil',
                seller_id: sellerId, seller_perfil_url: sellerProfile,
                avant_seller_id: evidence.sellerId || '', avant_seller_perfil_url: evidence.perfilUrl || '',
                seller_confirmed: scoped && !nameConflict, vendas: validSales ? sales : null,
                vendasFonte: validSales ? source : '', vendas_fonte: validSales ? source : '',
                ...(metrics.rows ? { avant_metrics_version: 3 } : {}),
                ...(evidence.detailPage && scoped && !nameConflict && catalogueProof && (validSales || validMonthly || metrics.created || metrics.lowerBound)
                    ? { avant_detail_observed: true } : {}),
                vendas_rotulo: salesLabel, vendas_exibicao: salesText, vendas_limite_inferior: metrics.lowerBound || '',
                vendas_estimadas: Number.isSafeInteger(metrics.estimated) ? metrics.estimated : null,
                media_mensal: validMonthly ? monthly : null, media_vendas_mensal: validMonthly ? monthly : null,
                media_mensal_rotulo: monthlyLabel, media_vendas_mensal_exibicao: monthlyText, media_mensal_fonte: validMonthly ? source : '',
                ritmo_atual: Number.isFinite(metrics.monthly) ? metrics.monthly : null,
                data_criacao: metrics.created || '', dataCriacaoFonte: metrics.created ? source : '',
                rankable, status: rankable ? 'analisado' : (!scoped || nameConflict ? 'vendedor_nao_confirmado' : (!catalogueProof ? 'catalogo_sem_evidencia_vendedor' : (!validSales ? 'sem_quantidade_avant' : 'sem_dados_avant')))
            };
            item.erro = rankable ? '' : (!scoped || nameConflict ? 'Nao foi possivel confirmar que o anuncio pertence ao vendedor pesquisado.' : (!catalogueProof ? 'O catalogo nao apresentou vendas Avant Pro comprovadas para este vendedor.' : (!validSales ? 'O Avant Pro ainda nao apresentou a quantidade de vendas deste anuncio.' : 'O Avant Pro ainda nao apresentou a metrica mensal deste anuncio.')));
            delete item._avantEvidence;
            return item;
        });
        return page;
    }

    async function clickDetailAvant(pending) {
        const item = Array.isArray(pending) && pending[0];
        if (!item) return { clicked: 0, pendingKeys: [] };
        const key = item.id ? 'id:' + item.id : 'url:' + item.url;
        const attempts = window.__JK_PM_AVANT_DETAIL_CLICKS || (window.__JK_PM_AVANT_DETAIL_CLICKS = Object.create(null));
        if ((attempts[key] || 0) >= 3) return { clicked: 0, pendingKeys: [] };
        const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const visible = node => {
            const rect = node.getBoundingClientRect(), style = window.getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const scope = document.querySelector('main') || document.body;
        const controls = Array.from(scope.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], [class*="andes-button"]'));
        const control = controls.find(node => {
            if (!visible(node) || node.matches('[disabled], [aria-disabled="true"]')
                || node.closest('[aria-disabled="true"], [class*="recommend"], [class*="carousel"], [class*="eshop"], [class*="same-seller"], a[href]')) return false;
            const text = normalize([node.textContent, node.value, node.getAttribute('aria-label'), node.getAttribute('title')].join(' '));
            if (/login|entrar|vincular|baixar|download|imagens?|images?|fotos?|photos?|zip|exportar|salvar|gallery|galeria|assinar|suporte/.test(text)) return false;
            return /informacoes?\s+avant|informacoes?\s+avantpro|avantpro\s+info|carregar\s+dados\s+avant|dados\s+avantpro|dados\s+avant\s*pro/.test(text);
        });
        if (!control) return { clicked: 0, pendingKeys: [] };
        attempts[key] = (attempts[key] || 0) + 1;
        control.scrollIntoView({ block: 'center', inline: 'center' });
        control.click();
        await new Promise(resolve => setTimeout(resolve, 160));
        return { clicked: 1, pendingKeys: [key] };
    }

    function create(options) {
        const render = options && options.renderAvantScript || defaultRender;
        const readPageArgs = [mercadoLivreAuthScript(), visibleAuthControl.toString(), normalizeMarketplaceLink.toString()].join(',');
        const discoveryScript = () => '/*pm:discovery*/(' + readPage.toString() + ')(' + readPageArgs + ')';
        const snapshotScript = options => {
            const seller = options && options.seller || {};
            const expectedItem = options && options.detail && options.expectedItem
                ? { id: options.expectedItem.id, url: options.expectedItem.url } : undefined;
            const extract = render('extrair-anuncios-avant-pro-dom-webview-1', { p0: String(Number.MAX_SAFE_INTEGER) }).trim().replace(/;\s*$/, '');
            const checkSellerCountry = options?.checkSellerCountry === true;
            return '/*pm:snapshot*/(async function(){const page=(' + readPage.toString() + ')(' + readPageArgs + ',' + JSON.stringify({ detail: !!options?.detail, seller, expectedItem, checkSellerCountry }) + ');'
                + (checkSellerCountry ? 'if(page.sellerCountryEvidence)return page;' : '')
                + 'const avant=await (' + withItemLinks.toString() + ')(()=>(' + extract + '));return (' + mergeAvant.toString() + ')(page,avant,' + JSON.stringify(seller) + ');})()';
        };
        const clickAvantScript = options => {
            if (options && options.detail) return '/*pm:avant-click*/(' + clickDetailAvant.toString() + ')(' + JSON.stringify(options.pending || []) + ')';
            const script = render('acionar-cards-avant-pro-fila-webview-1', { p0: '1', p1: '3', p2: '4500', p3: 'true', p4: 'true' }).trim().replace(/;\s*$/, '');
            const pending = options && Array.isArray(options.pending) ? options.pending : null;
            const keys = pending && pending.map(item => item.id ? 'id:' + String(item.id).replace('-', '').toUpperCase() : 'url:' + String(item.url || item.key || ''));
            return '/*pm:avant-click*/(async function(){const previous=window.__JK_PM_AVANT_PENDING_KEYS;try{'
                + (keys ? 'window.__JK_PM_AVANT_PENDING_KEYS=Object.fromEntries(' + JSON.stringify(keys) + '.map(key=>[key,true]));' : '')
                + 'return await (' + withItemLinks.toString() + ')(()=>(' + script + '));'
                + '}finally{if(previous===undefined)delete window.__JK_PM_AVANT_PENDING_KEYS;else window.__JK_PM_AVANT_PENDING_KEYS=previous;}})()';
        };
        const scrollScript = target => '/*pm:scroll*/(function(){const el=document.scrollingElement||document.documentElement;const y=' + (target === 'top' ? '0' : 'Math.min(el.scrollHeight, (window.scrollY||el.scrollTop||0)+Math.max(350,window.innerHeight*0.75))') + ';window.scrollTo(0,y);return {y:y,height:el.scrollHeight};})()';
        const prepareScript = () => '/*pm:prepare*/window.__JK_PM_AVANT_STRUCTURED_CACHE_V3=Object.create(null);window.__JK_PM_AVANT_DETAIL_CLICKS=Object.create(null);' + render('coletar-primeira-pagina-favoritos-controlada-1', {});
        const nextCategoryPageScript = expectedUrl => '/*pm:next-category*/(' + clickNextCategoryPage.toString() + ')(' + JSON.stringify(String(expectedUrl || '')) + ')';
        return Object.freeze({ discoveryScript, sellerInfoScript: discoveryScript, snapshotScript, clickAvantScript, scrollScript, prepareScript, nextCategoryPageScript });
    }
    return Object.freeze({ create, mercadoLivreAuthScript, mercadoLivreRouteAuthReason, normalizeMarketplaceLink, ...create() });
});
