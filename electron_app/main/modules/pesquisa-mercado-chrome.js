'use strict';

const path = require('node:path');
const { mercadoLivreAuthScript, mercadoLivreRouteAuthReason } = require('../../../static/pesquisa-mercado/page-scripts');
const { pageScript } = require('./pesquisa-mercado-avant-auth');
const { isManualChromeRunning } = require('./pesquisa-mercado-chrome-manual');
const { assertMarketplaceNavigation, publicMarketplacePage } = require('./pesquisa-mercado-runner');

const EXTENSION_ID = 'jdefnfmbnchmnjkcknaadaddgjbgephh';
const STORE = 'https://chromewebstore.google.com/detail/avantpro-ml/' + EXTENSION_ID;
const HOME = 'https://www.mercadolivre.com.br/';
const STARTUP_TAB_URLS = new Set(['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/']);
const RELEASE_MEDIA = 'jk-pesquisa-mercado:release-recommendation-media';
const TAB_CLOSE_TIMEOUT_MS = 5000;
const TAB_CLEANUP_PENDING = 'research_chrome_cleanup_pending';
const manualBrowsers = new Map();

function activeManualBrowser(profileDir) {
    const entry = manualBrowsers.get(profileDir);
    return entry && (!entry.child || isManualChromeRunning(entry.child)) ? entry : null;
}

function retryAfterMilliseconds(value) {
    if (typeof value !== 'string') return;
    let text = value.trim();
    if (/^\d+$/.test(text)) {
        const milliseconds = Number(text) * 1000;
        return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
    }
    const now = Date.now();
    // Normalize the two historical HTTP-date formats to IMF-fixdate, always in UTC.
    const legacy = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(text);
    if (legacy) {
        const [, weekday, day, month, shortYear, clock] = legacy;
        const horizon = new Date(now);
        horizon.setUTCFullYear(horizon.getUTCFullYear() + 50);
        let year = Math.floor(horizon.getUTCFullYear() / 100) * 100 + Number(shortYear);
        if (Date.parse(`${day} ${month} ${year} ${clock} GMT`) > horizon.getTime()) year -= 100;
        text = `${weekday.slice(0, 3)}, ${day} ${month} ${year} ${clock} GMT`;
    } else {
        const asctime = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( [1-9]|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(text);
        if (asctime) {
            const [, weekday, month, day, clock, year] = asctime;
            text = `${weekday}, ${day.trim().padStart(2, '0')} ${month} ${year} ${clock} GMT`;
        }
    }
    // Date.parse also accepts fractions and malformed dates. Require an actual HTTP date.
    if (text.length !== 29) return;
    const date = new Date(text);
    if (!Number.isFinite(date.getTime()) || date.toUTCString() !== text) return;
    return Math.max(0, date.getTime() - now);
}

function interrupted() {
    return Object.assign(new Error('Pesquisa interrompida.'), { name: 'AbortError' });
}

function browserClosed() {
    return Object.assign(new Error('O Chrome da pesquisa foi fechado. Retome para continuar.'), {
        code: 'research_browser_closed', waitingLogin: true
    });
}

function chromeFailure(error) {
    if (error?.waitingLogin || error?.name === 'AbortError' || ['research_browser_closed', 'research_chrome_unavailable', 'research_chrome_manual_open', 'category_load_timeout', TAB_CLEANUP_PENDING].includes(error?.code)) return error;
    if (/target.*closed|browser.*closed|page crashed/i.test(String(error?.message))) return browserClosed();
    return Object.assign(new Error('Não foi possível acessar o Google Chrome da pesquisa.'), { code: 'research_chrome_unavailable' });
}

function loginRequired(reason) {
    const message = reason === 'avant_extension_missing' ? 'Instale o Avantpro ML no Chrome da pesquisa e retome.'
        : reason === 'ml_verification_required' ? 'Conclua a verificação do Mercado Livre no Chrome da pesquisa.'
        : 'Conclua o login no Chrome da pesquisa.';
    return Object.assign(new Error(message), { code: reason, waitingLogin: true });
}

function createChromeResearchSession({ profileDir, allowedUrl, getChromium, createMediaScript, launchManualChrome }) {
    if (!profileDir || !path.isAbsolute(profileDir) || typeof allowedUrl !== 'function') {
        throw new Error('Configuração do perfil de pesquisa inválida.');
    }
    let context = null, manual = false, collectVisible = false, preview = null;
    let epoch = 0, nextMediaToken = 0;
    let startPage = null, checkedContext = null, lostContext = false;
    const closing = new WeakSet();
    const retiredTabs = new Map();
    let transition = Promise.resolve();
    const serialize = action => {
        const work = transition.then(action);
        transition = work.catch(() => {});
        return work;
    };

    function retirePage(page) {
        if (!page) return Promise.resolve();
        if (page.isClosed()) {
            retiredTabs.delete(page);
            return Promise.resolve();
        }
        const pending = retiredTabs.get(page);
        if (pending) return pending;

        let timer;
        const attempt = page.close().catch(() => {}).finally(() => {
            if (page.isClosed()) retiredTabs.delete(page);
            else if (retiredTabs.has(page)) retiredTabs.set(page, null);
        });
        // Retain the reference on failure or while Chrome still owes a close.
        const wait = new Promise(resolve => { timer = setTimeout(resolve, TAB_CLOSE_TIMEOUT_MS); });
        const released = Promise.race([attempt, wait]).finally(() => clearTimeout(timer));
        retiredTabs.set(page, released);
        return released;
    }

    async function retirePendingPages() {
        const pending = [...retiredTabs.keys()];
        await Promise.all(pending.map(retirePage));
        return pending.every(page => page.isClosed());
    }

    async function waitForFreeTab() {
        if (!await retirePendingPages()) {
            throw Object.assign(new Error('O Chrome ainda está fechando uma aba da pesquisa. Clique em Retomar para tentar novamente.'), {
                code: TAB_CLEANUP_PENDING
            });
        }
    }

    function collectionUrl(url) {
        return allowedUrl(url) && !mercadoLivreRouteAuthReason(new URL(url).pathname);
    }

    function retireBackgroundPopup(popup) {
        // Some Chromium builds emit popup before even the initial URL is ready.
        const inspect = () => {
            const url = popup.url();
            if (!url || STARTUP_TAB_URLS.has(url)) return;
            popup.off('framenavigated', onNavigation);
            if (publicMarketplacePage(url)) void retirePage(popup);
        };
        const onNavigation = frame => { if (frame === popup.mainFrame()) inspect(); };
        popup.on('framenavigated', onNavigation);
        inspect();
    }

    async function checkExtension(active) {
        const origin = 'chrome-extension://' + EXTENSION_ID + '/';
        if (active.serviceWorkers().some(worker => worker.url() === origin + 'background.js')) return;
        // An installed MV3 worker can be idle. Confirm its packaged manifest independently.
        const probe = await active.newPage();
        try {
            const response = await probe.goto(origin + 'manifest.json', { waitUntil: 'commit', timeout: 7000 });
            if (response && response.ok() && response.url() === origin + 'manifest.json') {
                const manifest = await response.json();
                if (manifest.manifest_version === 3 && manifest.version && manifest.background?.service_worker) return;
            }
        } catch (error) {
            if (active !== context || probe.isClosed()) throw closing.has(active) ? interrupted() : browserClosed();
        } finally { await retirePage(probe); }
        throw loginRequired('avant_extension_missing');
    }

    async function closeContext() {
        const old = context;
        if (old) {
            closing.add(old);
            try { await old.close(); } catch (error) { throw chromeFailure(error); }
        }
        if (context === old) { context = null; preview = null; retiredTabs.clear(); }
    }

    async function open(visible, forResearch = true) {
        if (activeManualBrowser(profileDir)) {
            throw Object.assign(new Error('Feche a janela do Chrome dedicada ao login e clique em Retomar.'), {
                code: 'research_chrome_manual_open'
            });
        }
        if (lostContext) throw browserClosed();
        if (context && manual === visible) {
            if (forResearch && checkedContext !== context) {
                await checkExtension(context);
                checkedContext = context;
            }
            return context;
        }
        await closeContext();
        let active;
        try {
            const chromium = await (getChromium ? getChromium() : require('playwright-core').chromium);
            active = await chromium.launchPersistentContext(profileDir, {
                channel: 'chrome', headless: !visible, viewport: null, acceptDownloads: false,
                // Preserve Chrome's popup protection and reuse its usual startup page.
                ignoreDefaultArgs: ['--disable-extensions', '--disable-popup-blocking', 'about:blank']
            });
        } catch (error) {
            const busy = /processsingleton|profile.{0,30}(?:in use|em uso)|singletonlock/i.test(error.message);
            throw Object.assign(new Error(busy ? 'O perfil da pesquisa está aberto em outro processo do Chrome.'
                : 'Não foi possível iniciar o Google Chrome da pesquisa. Verifique se o Chrome está instalado.'),
            { code: 'research_chrome_unavailable' });
        }
        context = active;
        manual = visible;
        // Reuse a lone startup tab without touching a set of restored tabs.
        const initial = active.pages();
        startPage = initial.length === 1 && STARTUP_TAB_URLS.has(initial[0].url()) ? initial[0] : null;
        active.on('close', () => {
            if (active !== context) return;
            if (!closing.has(active)) { lostContext = true; collectVisible = false; }
            context = null; preview = null; startPage = null; checkedContext = null;
            retiredTabs.clear();
        });
        try {
            if (forResearch) { await checkExtension(active); checkedContext = active; }
            return active;
        } catch (error) {
            if (context === active) await closeContext();
            throw error;
        }
    }

    function prepare() {
        return serialize(async () => { lostContext = false; await open(collectVisible); }).catch(error => { throw chromeFailure(error); });
    }

    function takeStartPage() {
        const first = startPage;
        startPage = null;
        return first && !first.isClosed() && STARTUP_TAB_URLS.has(first.url()) ? first : null;
    }

    function availablePreview() {
        // Give up ownership for reuse if the user navigated this tab.
        if (preview && (preview.page.isClosed() || preview.page.url() !== preview.openedUrl)) preview = null;
        return preview;
    }

    function reusablePreview(current) {
        if (!current) return false;
        const { openedUrl, failed } = current;
        return failed
            ? openedUrl === 'chrome-error://chromewebdata/' || !!publicMarketplacePage(openedUrl)
            : collectionUrl(openedUrl);
    }

    function show(url = HOME, options = {}) {
        if (url !== STORE && !allowedUrl(url)) return Promise.reject(new Error('Endereço de configuração inválido.'));
        epoch++;
        return serialize(async () => {
            lostContext = false;
            const active = await open(true, false);
            const current = availablePreview();
            const sameTarget = current && (current.requestedUrl === url || current.openedUrl === url);
            const canNavigate = reusablePreview(current);
            const alreadyOpened = sameTarget && (!current.failed || !canNavigate);
            const reusable = sameTarget || canNavigate;
            const useForJob = options.collectVisible === true && url !== STORE;
            if (!reusable) await waitForFreeTab();
            const page = reusable ? current.page : takeStartPage() || await active.newPage();
            let openedUrl;
            try {
                if (!alreadyOpened) await page.goto(url, { waitUntil: 'commit', timeout: 35000 });
                openedUrl = page.url();
                if (STARTUP_TAB_URLS.has(openedUrl)) throw new Error('O Chrome não abriu o endereço da pesquisa.');
                await page.bringToFront();
            } catch (error) {
                if (!page.isClosed()) {
                    const failedUrl = page.url();
                    if (STARTUP_TAB_URLS.has(failedUrl)) {
                        if (preview?.page === page) preview = null;
                        await retirePage(page);
                    } else {
                        // Keep a committed error visible for inspection and reuse its tab on retry.
                        preview = { page, requestedUrl: url, openedUrl: failedUrl, failed: true };
                    }
                }
                throw error;
            }
            collectVisible = useForJob;
            preview = { page, requestedUrl: url, openedUrl };
            return true;
        }).catch(error => { throw chromeFailure(error); });
    }

    function showManual(url = HOME) {
        if (url !== STORE && !allowedUrl(url)) return Promise.reject(new Error('Endereço de configuração inválido.'));
        epoch++;
        return serialize(async () => {
            const current = activeManualBrowser(profileDir);
            if (current) {
                if (current.url === url) return current.ready;
                const action = url === STORE ? 'Configurar Avant Pro no Chrome' : 'Mostrar navegador';
                throw Object.assign(new Error(`A janela manual do Chrome da pesquisa foi aberta para outro endereço. Feche essa janela e clique em ${action}.`),
                    { code: 'research_chrome_manual_open' });
            }
            const entry = { url, child: null };
            const release = () => {
                if (manualBrowsers.get(profileDir) === entry) manualBrowsers.delete(profileDir);
            };
            // A new session for the same owner can arrive while Chrome is still starting.
            manualBrowsers.set(profileDir, entry);
            entry.ready = closeContext().then(async () => {
                collectVisible = false;
                lostContext = false;
                entry.child = await launchManualChrome({ profileDir, url });
                entry.child.once('exit', release);
                return true;
            }).catch(error => { release(); throw error; });
            return entry.ready;
        }).catch(error => { throw chromeFailure(error); });
    }

    function close() {
        epoch++;
        return serialize(async () => { collectVisible = false; lostContext = false; await closeContext(); });
    }

    function createPage({ detail = false } = {}) {
        let tab = null, status = null, loading = false, revision = 0, documentVersion = 0, moving = null;
        let lastUrl = HOME, media = null, lostPage = false, interruptPanelRead = null, currentEvaluation = null;
        const live = () => tab && !tab.isClosed() ? tab : null;
        const getURL = () => live()?.url() || '';
        const getNavigationStatus = () => status && (status.didNotCommit || status.url === getURL()) ? { ...status } : null;
        const verify = (owner, generation) => {
            if (owner !== revision || generation !== epoch) throw interrupted();
            if (lostContext || lostPage) throw browserClosed();
        };
        function discard() {
            revision++;
            interruptPanelRead?.(interrupted());
            currentEvaluation = null;
            const old = tab;
            tab = null; moving = null; status = null; loading = false; lostPage = false;
            if (media) media.release();
            return retirePage(old);
        }

        async function getPage(owner, generation, { prepareOnly = false } = {}) {
            verify(owner, generation);
            if (live() && (!manual || collectVisible)) return tab;
            return serialize(async () => {
                verify(owner, generation);
                if (live() && (!manual || collectVisible)) return tab;
                const active = await open(collectVisible);
                verify(owner, generation);
                // Preparing the worker validates Chrome and Avant without opening
                // an empty tab. The first navigation already has its destination.
                if (prepareOnly) return null;
                await waitForFreeTab();
                verify(owner, generation);
                let page;
                const available = collectVisible && !detail && availablePreview();
                if (reusablePreview(available)) {
                    page = available.page;
                    preview = null;
                } else page = takeStartPage() || await active.newPage();
                if (owner !== revision || generation !== epoch) {
                    await retirePage(page);
                    throw interrupted();
                }
                tab = page;
                if (!manual) {
                    // In the headless context, popups from this worker are auxiliary.
                    // The visible context can also have user clicks on a worker tab.
                    page.on('popup', retireBackgroundPopup);
                }
                const mainNavigation = request => {
                    try { return request.isNavigationRequest() && request.frame() === page.mainFrame(); }
                    catch (_error) { return false; }
                };
                page.on('request', request => {
                    if (tab === page && mainNavigation(request)) {
                        loading = true; status = null;
                    }
                });
                page.on('response', response => {
                    const request = response.request();
                    if (tab === page && mainNavigation(request)) {
                        status = { url: response.url(), statusCode: response.status() };
                        if (status.statusCode === 429 && allowedUrl(status.url)) {
                            const delay = retryAfterMilliseconds(response.headers()['retry-after']);
                            if (delay !== undefined) status.retryAfterMs = delay;
                        }
                        if (interruptPanelRead && [403, 429].includes(status.statusCode) && getNavigationStatus()) {
                            interruptPanelRead(new Error('Documento da pesquisa bloqueado.'));
                        }
                    }
                });
                page.on('framenavigated', frame => {
                    if (tab !== page || frame !== page.mainFrame()) return;
                    documentVersion++;
                    currentEvaluation = null;
                    interruptPanelRead?.(new Error('Documento da pesquisa alterado.'));
                });
                page.on('load', () => { if (tab === page) loading = false; });
                const onLose = () => {
                    if (tab !== page) return;
                    if (!closing.has(active)) lostPage = true;
                    tab = null; status = null; loading = false;
                    currentEvaluation = null;
                    interruptPanelRead?.(lostPage ? browserClosed() : interrupted());
                };
                page.on('close', onLose);
                page.on('crash', () => {
                    if (tab !== page) return;
                    onLose();
                    void retirePage(page);
                });
                return page;
            }).catch(error => { throw chromeFailure(error); });
        }

        function routeReason(url) {
            if (!allowedUrl(url)) throw new Error('Página de coleta fora do Mercado Livre.');
            return mercadoLivreRouteAuthReason(new URL(url).pathname);
        }

        async function navigate(url, signal, options = {}) {
            if (!allowedUrl(url)) throw new Error('Link fora do Mercado Livre.');
            if (signal?.aborted) throw interrupted();
            if (moving) void discard();
            if (!routeReason(url)) lastUrl = url;
            const owner = revision, generation = epoch, ticket = {};
            moving = ticket;
            const stop = () => { if (moving === ticket) void discard(); };
            signal?.addEventListener('abort', stop, { once: true });
            try {
                const page = await getPage(owner, generation);
                verify(owner, generation);
                const pending = media;
                if (pending && createMediaScript && pending.url === url) {
                    const script = await page.addInitScript({ content: createMediaScript(pending.state) });
                    if (pending === media) pending.script = script;
                    else await script.dispose();
                }
                verify(owner, generation);
                loading = true; status = null;
                await page.goto(url, { timeout: 35000, waitUntil: options.waitForAvantPanel === true ? 'domcontentloaded' : 'load' });
                verify(owner, generation);
                const actual = page.url();
                const reason = routeReason(actual);
                if (reason) throw loginRequired(reason);
            } catch (error) {
                verify(owner, generation);
                // Chromium rejects an empty 403/429 body after reporting its HTTP response.
                // Close the old document and retain only the confirmed top-level response.
                if (moving === ticket && /net::ERR_HTTP_RESPONSE_CODE_FAILURE\b/.test(error.message)
                    && status && [403, 429].includes(status.statusCode) && allowedUrl(status.url)) {
                    const blocked = { ...status, didNotCommit: true };
                    const closed = discard();
                    status = blocked;
                    await closed;
                    return;
                }
                if (!error.waitingLogin && moving === ticket) await discard();
                if (error.name === 'TimeoutError') throw Object.assign(new Error('Tempo esgotado ao abrir a página.'), {
                    name: 'TimeoutError', code: 'category_load_timeout'
                });
                if (error.waitingLogin || ['research_chrome_unavailable', 'research_browser_closed', TAB_CLEANUP_PENDING].includes(error.code)) throw error;
                if (/target.*closed|browser.*closed|page crashed/i.test(error.message)) throw browserClosed();
                throw new Error('Não foi possível abrir a página da pesquisa.');
            } finally {
                signal?.removeEventListener('abort', stop);
                if (moving === ticket) { moving = null; loading = false; }
            }
        }

        async function evaluate(code, { inspectLogin = false, waitForPanel = false, signal } = {}) {
            const page = live(), owner = revision, generation = epoch, document = documentVersion;
            verify(owner, generation);
            if (signal?.aborted || !page || (manual && !collectVisible)) throw interrupted();
            if (interruptPanelRead || currentEvaluation?.page === page && currentEvaluation.document === document) {
                throw new Error('Uma leitura do painel ainda está em andamento.');
            }
            const checkHttp = () => assertMarketplaceNavigation({ getURL, getNavigationStatus }, 'product');
            if (waitForPanel) checkHttp();
            const href = page.url(), reason = routeReason(href);
            if (reason) throw loginRequired(reason);
            // Test the document again inside the target frame. A redirect can commit between
            // the URL check above and Chromium scheduling the expression.
            const guard = 'if(window !== window.top || location.href !== ' + JSON.stringify(href)
                + ') throw new Error("Documento da pesquisa alterado.");\n';
            const gate = inspectLogin ? '' : 'const __jkAuth = ' + mercadoLivreAuthScript()
                + '; if (__jkAuth) throw new Error("jk-market-auth:" + __jkAuth);\n';
            let timeout;
            const abort = () => { void discard(); };
            try {
                const interruptedRead = new Promise((_resolve, reject) => {
                    if (waitForPanel) {
                        interruptPanelRead = reject;
                        signal?.addEventListener('abort', abort, { once: true });
                    } else {
                        timeout = setTimeout(() => reject(Object.assign(new Error('Tempo esgotado ao ler a página.'),
                            { name: 'TimeoutError', code: 'category_load_timeout' })), 12000);
                    }
                });
                const ticket = { page, document };
                currentEvaluation = ticket;
                // A renderer can still be evaluating after the ordinary 12 s caller timeout.
                const read = (async () => {
                    try { return await page.evaluate('{\n' + guard + gate + String(code) + '\n}'); }
                    finally { if (currentEvaluation === ticket) currentEvaluation = null; }
                })();
                const value = await Promise.race([interruptedRead, read]);
                verify(owner, generation);
                if (waitForPanel) checkHttp();
                if (page !== live() || page.url() !== href || document !== documentVersion) throw new Error('Documento da pesquisa alterado.');
                return value;
            } catch (error) {
                verify(owner, generation);
                if (waitForPanel) {
                    checkHttp();
                    const current = getURL();
                    const login = allowedUrl(current) && routeReason(current);
                    if (login) throw loginRequired(login);
                }
                const found = String(error.message).match(/jk-market-auth:(ml_login_required|ml_verification_required)/);
                if (found) throw loginRequired(found[1]);
                if (error.code === 'category_load_timeout' || error.name === 'AbortError' || error.waitingLogin) throw error;
                if (/target.*closed|browser.*closed|page crashed/i.test(error.message)) throw browserClosed();
                throw new Error('Não foi possível ler o documento da pesquisa.');
            } finally {
                clearTimeout(timeout);
                if (waitForPanel) {
                    interruptPanelRead = null;
                    signal?.removeEventListener('abort', abort);
                }
            }
        }

        async function ensureAvantSession({ signal, rankingOnly = false, force = false } = {}) {
            const end = Date.now() + (rankingOnly ? 900 : 4500);
            do {
                if (signal?.aborted) throw interrupted();
                const probe = await evaluate(pageScript('probe', rankingOnly), { inspectLogin: true });
                if (probe?.state === 'authenticated') return { authenticated: true, attempted: false };
                if (probe?.state === 'ml_login') return { authenticated: false, attempted: false, reason: probe.reason };
                if (['logged_out', 'login_form', 'untrusted_form'].includes(probe?.state)) {
                    return { authenticated: false, attempted: false, reason: 'avant_login_required' };
                }
                if (!force && !rankingOnly) return { collectionAllowed: true, attempted: false };
                await new Promise(resolve => setTimeout(resolve, 200));
            } while (Date.now() < end);
            return { authenticated: false, attempted: false,
                reason: force ? 'avant_login_required' : 'avant_ranking_login_not_shown' };
        }

        function deferRecommendationMedia(url, itemId) {
            if (!createMediaScript || !allowedUrl(url)) return;
            if (media) media.release();
            const token = ++nextMediaToken;
            const pending = { url, state: { url, itemId, token }, script: null, release() {
                if (media !== pending) return;
                media = null;
                if (pending.script) void pending.script.dispose().catch(() => {});
                const page = live();
                const href = page?.url();
                if (page && (!manual || collectVisible) && allowedUrl(href) && !routeReason(href)) {
                    void page.evaluate(({ event, token, href }) => {
                        if (window === window.top && location.href === href) window.dispatchEvent(new CustomEvent(event, { detail: token }));
                    }, { event: RELEASE_MEDIA, token, href }).catch(() => {});
                }
            } };
            media = pending;
            return pending.release;
        }

        return {
            prepare: async (options = {}) => {
                if (!detail) {
                    lostContext = false;
                    lostPage = false;
                    if (typeof options.collectVisible === 'boolean') {
                        collectVisible = options.collectVisible;
                        await prepare();
                    }
                }
                await getPage(revision, epoch, { prepareOnly: true });
            },
            navigate, executeJavaScript: code => evaluate(code),
            inspectMercadoLivreAuth: () => evaluate(mercadoLivreAuthScript(), { inspectLogin: true }),
            readLoadingPanel: (code, signal) => evaluate(code, { waitForPanel: true, signal }),
            ensureAvantSession, deferRecommendationMedia, getURL, getResumeURL: () => lastUrl,
            isLoading: () => loading,
            getNavigationStatus,
            stop: () => { void discard(); }, destroy: discard, close: discard,
            finish: async state => {
                if (state !== 'waiting_login' || detail) await discard();
                await retirePendingPages();
            },
            show: () => show(lastUrl, { collectVisible: true })
        };
    }

    return { prepare, createPage, show, showManual, close };
}

module.exports = { createChromeResearchSession };
