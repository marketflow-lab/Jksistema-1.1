const pesquisaMercadoRunnerModule = require(path.join(__dirname, 'electron_app', 'main', 'modules', 'pesquisa-mercado-runner.js'));
const pesquisaMercadoAvantModule = require(path.join(__dirname, 'electron_app', 'main', 'modules', 'pesquisa-mercado-avant-auth.js'));
const pesquisaMercadoTaxonomyModule = require(path.join(__dirname, 'electron_app', 'main', 'modules', 'pesquisa-mercado-taxonomy.js'));
const pesquisaMercadoTaxonomy = new pesquisaMercadoTaxonomyModule.TaxonomyService({
    cachePath: path.join(app.getPath('userData'), 'public-mlb-taxonomy-v1.json')
});
const pesquisaMercadoUsesChrome = process.env.JK_PESQUISA_MERCADO_BROWSER !== 'electron';
let pesquisaMercadoChrome = null;
let pesquisaMercadoCategoryRouteStore = null;
let pesquisaMercadoChromeOwner = '';
let pesquisaMercadoChromeToken = '';
let pesquisaMercadoCoordinator = null;
let pesquisaMercadoWindow = null;
const pesquisaMercadoDetailBrowsers = new Set();
const pesquisaMercadoMediaDeferrals = new Map();
let pesquisaMercadoMediaToken = 0;
ipcMain.on('jk-pesquisa-mercado:recommendation-media-state', event => {
    const contents = event.sender;
    const state = pesquisaMercadoMediaDeferrals.get(contents);
    event.returnValue = state && !contents.isDestroyed() && event.senderFrame && event.senderFrame === contents.mainFrame
        ? state : null;
});
let pesquisaMercadoBrowserJobId = '';
let pesquisaMercadoAuthToken = '';
let pesquisaMercadoAvantEmail = '';
let pesquisaMercadoAvantContext = 0;
let pesquisaMercadoAvantSession = null;
let pesquisaMercadoQuitting = false;
let pesquisaMercadoCommandQueue = Promise.resolve();
let pesquisaMercadoCategoriesToken = '';
let pesquisaMercadoCategoryChoices = new Map();
let pesquisaMercadoCategorySnapshot = null;
let pesquisaMercadoCategoryChildren = new Map();
let pesquisaMercadoCategoryLastUrl = '';
let pesquisaMercadoNavigationStatus = null;

function rememberPesquisaMercadoCategories(items) {
    const result = [];
    const seen = new Set();
    for (const raw of items || []) {
        const category = pesquisaMercadoRunnerModule.normalizeCategory({ key: raw.key, nome: raw.nome, url: raw.url });
        if (!category || seen.has(category.key)) continue;
        seen.add(category.key);
        pesquisaMercadoCategoryChoices.set(category.key, category);
        result.push(category);
    }
    return result;
}

function knownPesquisaMercadoCategory(raw) {
    const category = pesquisaMercadoRunnerModule.normalizeCategory(raw);
    const known = category && pesquisaMercadoCategoryChoices.get(category.key);
    if (!known || known.url !== category.url || known.nome !== category.nome) throw new Error('Escolha uma categoria ou subcategoria na lista do Mercado Livre.');
    return { ...known };
}

async function loadPesquisaMercadoCategories(runner, payload) {
    if (runner.task) throw new Error('Pause ou encerre a pesquisa antes de consultar outras categorias.');
    if (runner.namesTask) throw new Error('Aguarde ou interrompa a recuperacao dos nomes antes de consultar outras categorias.');
    const { parentCategory, forceRefresh = false, query } = payload;
    if (typeof forceRefresh !== 'boolean') throw new Error('Atualizacao de categorias invalida.');
    const searching = Object.prototype.hasOwnProperty.call(payload, 'query');
    if (searching && (typeof query !== 'string' || query.length > 120 || query.trim().length < 2
        || parentCategory != null || forceRefresh
        || Object.keys(payload).some(key => !['authToken', 'parentCategory', 'forceRefresh', 'query'].includes(key)))) {
        throw new Error('Busca de categoria invalida.');
    }
    const parent = parentCategory == null ? null : knownPesquisaMercadoCategory(parentCategory);
    const snapshot = await pesquisaMercadoTaxonomy.load({ forceRefresh });
    if (pesquisaMercadoQuitting) throw new Error('O aplicativo esta encerrando.');
    if (snapshot !== pesquisaMercadoCategorySnapshot) {
        const previous = Array.from(pesquisaMercadoCategoryChoices.keys(), key => snapshot.get(key)).filter(Boolean);
        pesquisaMercadoCategoryChoices.clear();
        rememberPesquisaMercadoCategories(previous);
        pesquisaMercadoCategorySnapshot = snapshot;
    }
    if (searching) {
        const { paths, total } = snapshot.search(query);
        return {
            paths: paths.map(categoryPath => {
                const registeredPath = rememberPesquisaMercadoCategories(categoryPath);
                if (registeredPath.length !== categoryPath.length) throw new Error('O caminho oficial da categoria nao esta disponivel.');
                return registeredPath;
            }),
            total
        };
    }
    const selected = parent ? snapshot.get(parent.key) : null;
    if (parent && !selected) throw new Error('Esta categoria deixou de estar disponivel. Atualize a lista desde Todas as categorias.');
    if (selected) rememberPesquisaMercadoCategories([selected]);
    const items = rememberPesquisaMercadoCategories(snapshot.children(selected && selected.key));
    return { items, parentCategory: selected, complete: snapshot.complete,
        updatedAt: snapshot.updatedAt, summary: snapshot.summary, childCounts: snapshot.childCounts(items.map(item => item.key)) };
}

function pesquisaMercadoBackendRequest(method, pathname, body, token = pesquisaMercadoAuthToken) {
    return new Promise((resolve, reject) => {
        const value = String(token || '').trim();
        if (!value || value.length > 16384) {
            const err = new Error('Faca login no JK Sistema para pesquisar.');
            err.status = 401;
            reject(err);
            return;
        }
        if (!/^\/api\/pesquisa-mercado\//.test(pathname) && !(method === 'GET' && pathname === '/api/auth/me')) {
            return reject(new Error('Rota de pesquisa invalida.'));
        }
        const payload = body === undefined ? '' : JSON.stringify(body);
        const headers = { Accept: 'application/json', Authorization: /^bearer /i.test(value) ? value : `Bearer ${value}` };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const request = http.request({ hostname: '127.0.0.1', port: JK_LOCAL_BACKEND_PORT,
            path: pathname, method, headers, timeout: 30000 }, response => {
            let data = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
                data += chunk;
                if (data.length > 64 * 1024 * 1024) request.destroy(new Error('Resposta de pesquisa excede o tamanho permitido.'));
            });
            response.on('error', reject);
            response.on('end', () => {
                let parsed;
                try { parsed = data ? JSON.parse(data) : {}; }
                catch (_err) { return reject(new Error('O backend retornou uma resposta de pesquisa invalida.')); }
                if (response.statusCode >= 200 && response.statusCode < 300) return resolve(parsed);
                const err = new Error(typeof parsed.detail === 'string' ? parsed.detail : 'Nao foi possivel atualizar a pesquisa.');
                err.status = response.statusCode;
                reject(err);
            });
        });
        request.on('error', reject);
        request.on('timeout', () => request.destroy(new Error('Tempo esgotado ao gravar a pesquisa.')));
        request.end(payload);
    });
}

function createPesquisaMercadoBrowserWindow(title, onNavigation, onClosed) {
    if (pesquisaMercadoQuitting) throw new Error('O aplicativo esta encerrando.');
    const worker = new BrowserWindow({ width: 1280, height: 900, show: false,
        title, backgroundColor: '#ffffff',
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
            preload: path.join(__dirname, 'electron_app', 'main', 'modules', 'pesquisa-mercado-media-preload.js'),
            userAgent: ML_BROWSER_USER_AGENT, session: getMlSession() }
    });
    worker.setMenuBarVisibility(false);
    worker.webContents.setUserAgent(ML_BROWSER_USER_AGENT);
    worker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Closing the auxiliary window only hides it, preserving the active job.
    worker.on('close', event => { if (!pesquisaMercadoQuitting) { event.preventDefault(); worker.hide(); } });
    const contents = worker.webContents;
    worker.on('closed', () => {
        pesquisaMercadoMediaDeferrals.delete(contents);
        onClosed();
    });
    worker.webContents.on('did-navigate', (_event, url, statusCode) => {
        onNavigation(Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? { url, statusCode } : null);
    });
    worker.webContents.on('will-navigate', (event, url) => {
        if (!isAllowedFavoritosWorkerUrl(url)) event.preventDefault();
    });
    worker.webContents.on('will-redirect', (event, url) => {
        if (!isAllowedFavoritosWorkerUrl(url)) event.preventDefault();
    });
    try { registerEmbeddedMlBrowserDownloadGuard(worker.webContents); } catch (_err) {}
    return worker;
}

function ensurePesquisaMercadoBrowser() {
    if (pesquisaMercadoQuitting) throw new Error('O aplicativo esta encerrando.');
    if (pesquisaMercadoWindow && !pesquisaMercadoWindow.isDestroyed()) return pesquisaMercadoWindow;
    const worker = createPesquisaMercadoBrowserWindow('Pesquisa de Mercado - coleta',
        status => { pesquisaMercadoNavigationStatus = status; },
        () => { if (pesquisaMercadoWindow === worker) { pesquisaMercadoWindow = null; pesquisaMercadoBrowserJobId = ''; pesquisaMercadoNavigationStatus = null; } });
    pesquisaMercadoWindow = worker;
    return worker;
}

function pesquisaMercadoBrowserAdapter(detailIndex = 0) {
    const detail = Number.isInteger(detailIndex) && detailIndex >= 1 && detailIndex < pesquisaMercadoRunnerModule.MAX_CONCURRENT_DETAILS;
    if (detailIndex !== 0 && !detail) throw new Error('Tarefa de pesquisa invalida.');
    let detailWindow = null, detailNavigationStatus = null, detailSession = null, disposed = false;
    const currentWindow = () => {
        const worker = detail ? detailWindow : pesquisaMercadoWindow;
        return worker && !worker.isDestroyed() ? worker : null;
    };
    const setNavigationStatus = status => {
        if (detail) detailNavigationStatus = status;
        else pesquisaMercadoNavigationStatus = status;
    };
    const ensureWindow = () => {
        if (disposed || pesquisaMercadoQuitting) throw new Error('O navegador da pesquisa foi encerrado.');
        if (!detail) return ensurePesquisaMercadoBrowser();
        if (!currentWindow()) {
            detailWindow = createPesquisaMercadoBrowserWindow(`Pesquisa de Mercado - tarefa ${detailIndex + 1}`,
                setNavigationStatus, () => { detailWindow = null; detailNavigationStatus = null; detailSession = null; });
        }
        return detailWindow;
    };
    const adapter = {
        deferRecommendationMedia(url, itemId) {
            const contents = ensureWindow().webContents;
            const state = { token: ++pesquisaMercadoMediaToken, itemId, url };
            pesquisaMercadoMediaDeferrals.set(contents, state);
            return () => {
                if (pesquisaMercadoMediaDeferrals.get(contents) !== state) return;
                pesquisaMercadoMediaDeferrals.delete(contents);
                if (!contents.isDestroyed()) {
                    try { contents.send('jk-pesquisa-mercado:release-recommendation-media', state.token); } catch (_error) {}
                }
            };
        },
        async prepare() {
            if (pesquisaMercadoQuitting) throw new Error('O aplicativo esta encerrando.');
            // The main browser prepares the shared session before details start.
            if (!detail) {
                await restaurarSessaoAvantProAntesDeAbrirNavegador('before-pesquisa-mercado-start', {});
                if (pesquisaMercadoQuitting) throw new Error('O aplicativo esta encerrando.');
                await ensureChromeExtensionsForMlSession();
            }
            ensureWindow();
        },
        getURL() {
            const worker = currentWindow();
            return worker ? worker.webContents.getURL() : '';
        },
        getNavigationStatus() {
            const status = detail ? detailNavigationStatus : pesquisaMercadoNavigationStatus;
            return status && status.url === adapter.getURL() ? { ...status } : null;
        },
        isLoading() {
            const worker = currentWindow();
            return !!(worker && worker.webContents.isLoadingMainFrame());
        },
        async navigate(url, signal) {
            if (!pesquisaMercadoRunnerModule.allowedUrl(url)) throw new Error('Link fora do Mercado Livre.');
            const worker = ensureWindow();
            if (signal && signal.aborted) { const err = new Error('Pesquisa interrompida.'); err.name = 'AbortError'; throw err; }
            setNavigationStatus(null);
            let timer;
            let abort;
            const interrupted = new Promise((_resolve, reject) => {
                const fail = message => {
                    worker.webContents.stop();
                    const err = new Error(message);
                    err.name = signal && signal.aborted ? 'AbortError' : 'TimeoutError';
                    if (err.name === 'TimeoutError') err.code = 'category_load_timeout';
                    reject(err);
                };
                timer = setTimeout(() => fail('Tempo esgotado ao abrir a pagina.'), 35000);
                abort = () => fail('Pesquisa interrompida.');
                if (signal) signal.addEventListener('abort', abort, { once: true });
            });
            try {
                await Promise.race([worker.loadURL(url), interrupted]);
                if (!detail) pesquisaMercadoBrowserJobId = String(pesquisaMercadoCoordinator && (pesquisaMercadoCoordinator.namesJobId
                    || pesquisaMercadoCoordinator.job && pesquisaMercadoCoordinator.job.id) || '');
            }
            finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', abort); }
        },
        async executeJavaScript(code) {
            const worker = ensureWindow();
            if (!isAllowedFavoritosWorkerUrl(worker.webContents.getURL())) throw new Error('Pagina de coleta nao permitida.');
            let timer;
            try {
                return await Promise.race([
                    worker.webContents.executeJavaScript(String(code), true),
                    new Promise((_resolve, reject) => { timer = setTimeout(() => {
                        const err = new Error('Tempo esgotado ao ler os dados.');
                        err.name = 'TimeoutError'; err.code = 'category_load_timeout';
                        reject(err);
                    }, 12000); })
                ]);
            } finally { clearTimeout(timer); }
        },
        async ensureAvantSession(options = {}) {
            let session = detail ? detailSession : pesquisaMercadoAvantSession;
            if (!session) {
                session = new pesquisaMercadoAvantModule.AvantSession({
                    getContents: () => { const worker = currentWindow(); return worker ? worker.webContents : null; },
                    getEmail: () => pesquisaMercadoAvantEmail,
                    getContext: () => pesquisaMercadoAvantContext
                });
                if (detail) detailSession = session;
                else pesquisaMercadoAvantSession = session;
            }
            return session.ensure(options);
        },
        stop() { const worker = currentWindow(); if (worker) worker.webContents.stop(); },
        show() {
            const worker = currentWindow();
            if (!worker) return false;
            worker.show(); worker.focus();
            return true;
        },
        destroy() {
            if (!detail || disposed) return;
            disposed = true;
            const worker = currentWindow();
            if (worker) worker.destroy();
            detailSession = null;
            pesquisaMercadoDetailBrowsers.delete(adapter);
        },
        async finish(status) {
            if (detail) {
                if (status !== 'waiting_login' || !pesquisaMercadoCoordinator || pesquisaMercadoCoordinator.loginBrowser !== adapter) adapter.destroy();
            } else {
                const worker = currentWindow();
                if (worker && status !== 'waiting_login') worker.hide();
            }
        }
    };
    if (detail) pesquisaMercadoDetailBrowsers.add(adapter);
    return adapter;
}

async function preparePesquisaMercadoChromeOwner(token) {
    if (!pesquisaMercadoUsesChrome || pesquisaMercadoChromeToken === token && pesquisaMercadoChrome) return;
    const { success, user_data: user } = await pesquisaMercadoBackendRequest('GET', '/api/auth/me', undefined, token);
    if (success !== true || typeof user?.client_id !== 'string' || !user.client_id.trim()
        || typeof user.username !== 'string' || !user.username.trim()) {
        throw new Error('Identidade da sessao do JK indisponivel para abrir o Chrome.');
    }

    const owner = require('node:crypto').createHash('sha256')
        .update(JSON.stringify([user.client_id.trim(), user.username.trim()])).digest('hex');
    if (owner !== pesquisaMercadoChromeOwner) {
        if (pesquisaMercadoCoordinator?.task || pesquisaMercadoCoordinator?.namesTask) {
            throw new Error('Uma pesquisa de outra sessao ainda esta em execucao.');
        }
        await pesquisaMercadoChrome?.close();
        const modules = path.join(__dirname, 'electron_app', 'main', 'modules');
        const { createChromeResearchSession } = require(path.join(modules, 'pesquisa-mercado-chrome.js'));
        const { createCategoryRouteStore } = require(path.join(modules, 'pesquisa-mercado-category-route-store.js'));
        const { launchManualChrome } = require(path.join(modules, 'pesquisa-mercado-chrome-manual.js'));
        const { createMediaScript } = require(path.join(modules, 'pesquisa-mercado-media-preload.js'));
        const profileDir = path.join(app.getPath('userData'), 'pesquisa-mercado-chrome', owner);
        pesquisaMercadoChrome = createChromeResearchSession({
            profileDir,
            allowedUrl: pesquisaMercadoRunnerModule.allowedUrl,
            createMediaScript,
            launchManualChrome: options => launchManualChrome({ ...options, executableCandidates: chromeExecutableCandidates }),
            getChromium: () => (app.isPackaged
                ? require(path.join(process.resourcesPath, 'app.asar', 'node_modules', 'playwright-core'))
                : require('playwright-core')).chromium
        });
        pesquisaMercadoCategoryRouteStore = createCategoryRouteStore({ filePath: path.join(profileDir, 'jk-category-routes-v1.json') });
        pesquisaMercadoCoordinator = null;
        pesquisaMercadoChromeOwner = owner;
    }
    pesquisaMercadoChromeToken = token;
}

function pesquisaMercadoBrowserJob(job, checkpoint = job.checkpoint) {
    const { id, status, revision, counters, message, created_at, updated_at } = job;
    const access = pesquisaMercadoRunnerModule.marketplacePause(job, checkpoint);
    return { job: { id, status, revision, counters, message, created_at, updated_at,
        ...(access ? { marketplaceAccess: access } : {}) } };
}

async function showPesquisaMercadoChrome(runner, purpose, response) {
    if (runner.namesTask) throw new Error('Aguarde a recuperacao dos nomes antes de abrir o Chrome.');
    if (purpose === 'setup') {
        if (runner.task) throw new Error('Pause a pesquisa antes de configurar o Avant Pro.');
        await pesquisaMercadoChrome.showManual('https://chromewebstore.google.com/detail/avantpro-ml/jdefnfmbnchmnjkcknaadaddgjbgephh');
        return { success: true };
    }
    if (purpose === 'categories') {
        if (runner.task) throw new Error('A pesquisa esta usando este navegador.');
        if (!pesquisaMercadoCategoryLastUrl) throw new Error('Carregue as categorias antes de abrir o navegador.');
        await pesquisaMercadoChrome.showManual(pesquisaMercadoCategoryLastUrl);
        return { success: true };
    }
    const job = response?.job;
    if (!job || purpose !== 'names'
        && !['running', 'paused', 'waiting_login', 'interrupted', 'completed_partial', 'failed'].includes(job.status)) {
        throw new Error('Inicie ou retome uma pesquisa para abrir seu navegador.');
    }
    const currentJob = runner.job?.id === job.id;
    // The pause releases task tabs. Keep their last public destinations, then check the final checkpoint.
    const liveTargets = currentJob ? [runner.loginBrowser?.getResumeURL(), runner.browser.getURL(), runner.browser.getResumeURL()] : [];
    const wasRunning = !!runner.task;
    if (wasRunning) {
        if (purpose === 'names' || !currentJob) throw new Error('A pesquisa esta usando este navegador.');
        await runner.stop('paused');
        await runner.task;
    }
    const checkpoint = wasRunning ? runner.checkpoint : job.checkpoint;
    let latest = wasRunning ? runner.job : job;
    pesquisaMercadoRunnerModule.assertMarketplaceRetryAllowed(checkpoint);
    const page = checkpoint?.page;
    const blocked = checkpoint?.marketplaceAccess?.status === 403;
    const blockedUrl = blocked && pesquisaMercadoRunnerModule.publicMarketplacePage(checkpoint.marketplaceAccess.url);
    const candidates = [
        ...liveTargets,
        page?.anuncios?.[Number(page.index || 0)]?.url,
        page?.url,
        checkpoint?.currentCategory?.url
    ];
    const home = 'https://www.mercadolivre.com.br/';
    const homeDenied = blockedUrl === home || blockedUrl === 'https://mercadolivre.com.br/';
    const reviewCategory = !purpose && latest.status === 'paused' && homeDenied && checkpoint.marketplaceAccess.stage === 'category'
        ? await runner.categoryReviewTarget(checkpoint) : null;
    const target = reviewCategory?.url || blockedUrl || candidates.map(pesquisaMercadoRunnerModule.publicMarketplacePage)
        .find(value => value && value !== home && !/_CatId_|[?&]category_id=/i.test(value)) || home;
    if (purpose === 'names' || job.status === 'waiting_login' || latest.status === 'waiting_login' || blocked) {
        await pesquisaMercadoChrome.showManual(target);
    } else {
        await pesquisaMercadoChrome.show(target, { collectVisible: true });
    }
    if (purpose !== 'names' && checkpoint?.collectVisible !== true) {
        const saved = await pesquisaMercadoBackendRequest('PATCH', `/api/pesquisa-mercado/jobs/${encodeURIComponent(job.id)}/checkpoint`,
            { collect_visible: true, generation: Number(latest.generation || 0) });
        latest = saved.job;
        if (currentJob && runner.job?.id === job.id && runner.checkpoint) runner.checkpoint.collectVisible = true;
    }
    const result = pesquisaMercadoBrowserJob(latest, latest.checkpoint || checkpoint);
    if (reviewCategory) result.reviewCategoryName = reviewCategory.nome;
    return result;
}

function getPesquisaMercadoCoordinator() {
    if (pesquisaMercadoCoordinator) return pesquisaMercadoCoordinator;
    const sharedDir = path.join(__dirname, 'static', 'pesquisa-mercado');
    pesquisaMercadoCoordinator = new pesquisaMercadoRunnerModule.PesquisaMercadoRunner({
        api: pesquisaMercadoBackendRequest,
        taxonomy: pesquisaMercadoTaxonomy,
        categoryRouteStore: pesquisaMercadoCategoryRouteStore,
        browser: pesquisaMercadoChrome ? pesquisaMercadoChrome.createPage() : pesquisaMercadoBrowserAdapter(),
        createDetailBrowser: index => pesquisaMercadoChrome
            ? pesquisaMercadoChrome.createPage({ detail: true }) : pesquisaMercadoBrowserAdapter(index),
        pageScripts: require(path.join(sharedDir, 'page-scripts.js')),
        collector: require(path.join(sharedDir, 'shared-collector.js')),
        emit: payload => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pesquisa-mercado:progress', payload);
        }
    });
    return pesquisaMercadoCoordinator;
}

function destroyPesquisaMercadoDetailBrowsers() {
    for (const browser of [...pesquisaMercadoDetailBrowsers]) browser.destroy();
    if (pesquisaMercadoCoordinator) pesquisaMercadoCoordinator.loginBrowser = null;
}

function pesquisaMercadoCommand(event, action, payload = {}) {
    assertTrustedFavoritosIpcSender(event, `pesquisa-mercado:${action}`);
    if ((action === 'pause' || action === 'cancel') && pesquisaMercadoCoordinator && pesquisaMercadoCoordinator.namesTask
        && String(payload.jobId || '') === pesquisaMercadoCoordinator.namesJobId) {
        // Abort only the name lookup; the original research status is preserved.
        return pesquisaMercadoBackendRequest('GET', `/api/pesquisa-mercado/jobs/${encodeURIComponent(payload.jobId)}`, undefined, payload.authToken).then(() => {
            pesquisaMercadoCoordinator.cancelNameRecovery();
            return pesquisaMercadoCoordinator.namesTask;
        });
    }
    const command = pesquisaMercadoCommandQueue.then(() => executePesquisaMercadoCommand(action, payload));
    pesquisaMercadoCommandQueue = command.catch(() => {});
    return command;
}

async function executePesquisaMercadoCommand(action, payload) {
    if (pesquisaMercadoQuitting) throw new Error('O aplicativo esta encerrando; a pesquisa sera preservada.');
    if (!['start', 'status', 'resume', 'pause', 'cancel', 'show-browser', 'categories', 'refresh-names', 'recover-incomplete'].includes(action)) throw new Error('Comando de pesquisa desconhecido.');
    if (Object.hasOwn(payload, 'collectVisible') && (action !== 'resume' || !pesquisaMercadoUsesChrome
        || payload.collectVisible !== true || typeof payload.jobId !== 'string' || !payload.jobId || payload.jobId.length > 128)) {
        throw new Error('A opção de retomar no Chrome visível é inválida.');
    }
    if (action === 'recover-incomplete' && (Object.keys(payload).some(key => !['authToken', 'jobId', 'expectedRevision', 'avantLoginEmail'].includes(key))
        || typeof payload.jobId !== 'string' || !payload.jobId || payload.jobId.length > 128
        || !Number.isSafeInteger(payload.expectedRevision) || payload.expectedRevision < 0)) throw new Error('Atualize a pesquisa antes de tentar novamente.');
    const configAction = ['start', 'resume', 'refresh-names', 'recover-incomplete'].includes(action);
    const hasAvantEmail = Object.prototype.hasOwnProperty.call(payload, 'avantLoginEmail');
    const avantEmail = hasAvantEmail ? pesquisaMercadoAvantModule.normalizeEmail(payload.avantLoginEmail) : '';
    if (hasAvantEmail && (!configAction || !avantEmail)) throw new Error('E-mail do Avant Pro invalido.');
    const token = String(payload.authToken || '').trim();
    if (action === 'show-browser' && payload.purpose != null
        && !['categories', 'names', 'setup'].includes(payload.purpose)) throw new Error('Finalidade do navegador invalida.');
    await preparePesquisaMercadoChromeOwner(token);
    const runner = getPesquisaMercadoCoordinator();
    const jobId = String(payload.jobId || (payload.purpose !== 'setup' && runner.job?.id) || '');
    if (runner.task && payload.jobId && runner.job.id !== jobId) throw new Error('Outra pesquisa ja esta em execucao neste aplicativo.');
    let authorizedLatest, authorizedJob;
    // Validate ownership using the new token before replacing the active request context.
    if (runner.task && runner.job) {
        await pesquisaMercadoBackendRequest('GET', `/api/pesquisa-mercado/jobs/${encodeURIComponent(runner.job.id)}`, undefined, token);
    } else if (runner.namesTask && runner.namesJobId) {
        await pesquisaMercadoBackendRequest('GET', `/api/pesquisa-mercado/jobs/${encodeURIComponent(runner.namesJobId)}`, undefined, token);
    } else {
        authorizedLatest = await pesquisaMercadoBackendRequest('GET', '/api/pesquisa-mercado/jobs/latest', undefined, token);
    }
    if (action === 'recover-incomplete' || action === 'show-browser' && !['categories', 'setup'].includes(payload.purpose) && jobId) {
        authorizedJob = await pesquisaMercadoBackendRequest('GET', `/api/pesquisa-mercado/jobs/${encodeURIComponent(jobId)}`, undefined, token);
    }
    if (pesquisaMercadoAuthToken !== token && !runner.task && !runner.namesTask) {
        destroyPesquisaMercadoDetailBrowsers();
        pesquisaMercadoAvantEmail = '';
        pesquisaMercadoAvantContext += 1;
        pesquisaMercadoAvantSession = null;
    }
    if (configAction && !runner.task && !runner.namesTask) {
        destroyPesquisaMercadoDetailBrowsers();
        if (pesquisaMercadoAvantEmail !== avantEmail) {
            pesquisaMercadoAvantContext += 1;
            pesquisaMercadoAvantSession = null;
        }
        pesquisaMercadoAvantEmail = avantEmail;
    }
    pesquisaMercadoAuthToken = token;
    if (pesquisaMercadoCategoriesToken !== token) {
        pesquisaMercadoCategoriesToken = token;
        pesquisaMercadoCategoryChoices.clear();
        pesquisaMercadoCategoryChildren.clear();
        pesquisaMercadoCategoryLastUrl = '';
    }
    if (action === 'categories') return loadPesquisaMercadoCategories(runner, payload);
    if (action === 'start') return runner.start(knownPesquisaMercadoCategory(payload.category), authorizedLatest?.job?.checkpoint);
    if (action === 'status') {
        const result = await runner.status(payload.jobId || '');
        return pesquisaMercadoUsesChrome ? { ...result, browser: 'chrome' } : result;
    }
    if (action === 'resume') return runner.resume(jobId, { collectVisible: payload.collectVisible === true });
    if (action === 'recover-incomplete') return runner.recoverIncomplete(jobId, payload.expectedRevision);
    if (action === 'refresh-names') return runner.refreshNames(jobId);
    if (action === 'pause' || action === 'cancel') {
        if (!jobId) return { job: null };
        if (!runner.task || !runner.job || runner.job.id !== jobId) {
            const response = await pesquisaMercadoBackendRequest('GET', `/api/pesquisa-mercado/jobs/${encodeURIComponent(jobId)}`);
            runner.job = response.job;
            runner.checkpoint = response.job.checkpoint;
        }
        return runner.stop(action === 'cancel' ? 'cancelled' : 'paused');
    }
    if (action === 'show-browser') {
        const browserResponse = authorizedJob || authorizedLatest;
        if (payload.purpose !== 'setup') pesquisaMercadoRunnerModule.assertMarketplaceRetryAllowed(browserResponse?.job?.checkpoint);
        if (pesquisaMercadoChrome) {
            return showPesquisaMercadoChrome(runner, payload.purpose,
                browserResponse || (runner.job?.id === jobId ? { job: runner.job } : null));
        }
        if (payload.purpose === 'setup') throw new Error('O perfil do Chrome nao esta habilitado.');
        if (payload.purpose === 'categories') {
            if (runner.task) throw new Error('A pesquisa esta usando este navegador.');
            if (!pesquisaMercadoCategoryLastUrl) throw new Error('Carregue as categorias antes de abrir o navegador.');
            await runner.browser.prepare();
            const worker = ensurePesquisaMercadoBrowser();
            if (!worker.webContents.getURL()) await runner.browser.navigate(pesquisaMercadoCategoryLastUrl);
            worker.show(); worker.focus();
            return { success: true };
        }
        const response = authorizedJob || (jobId ? await pesquisaMercadoBackendRequest('GET', `/api/pesquisa-mercado/jobs/${encodeURIComponent(jobId)}`) : authorizedLatest);
        if (!response || !response.job || payload.purpose !== 'names' && !['running', 'paused', 'waiting_login', 'interrupted', 'completed_partial', 'failed'].includes(response.job.status)) throw new Error('Inicie ou retome uma pesquisa para abrir seu navegador.');
        if (payload.purpose === 'names') {
            if (runner.task || runner.namesTask) throw new Error('A pesquisa esta usando este navegador.');
            await runner.browser.prepare();
            const worker = ensurePesquisaMercadoBrowser();
            if (!worker.webContents.getURL()) await runner.browser.navigate('https://www.mercadolivre.com.br/');
            worker.show(); worker.focus();
            return { success: true };
        }
        if (runner.namesTask) throw new Error('A pesquisa esta usando este navegador.');
        if (response.job.status === 'waiting_login' && runner.job && runner.job.id === response.job.id
            && runner.loginBrowser && typeof runner.loginBrowser.show === 'function' && runner.loginBrowser.show()) {
            return pesquisaMercadoBrowserJob(response.job);
        }
        const hadBrowser = pesquisaMercadoWindow && !pesquisaMercadoWindow.isDestroyed();
        const changedJob = pesquisaMercadoBrowserJobId !== response.job.id;
        if (!hadBrowser) await runner.browser.prepare();
        const worker = ensurePesquisaMercadoBrowser();
        if (!hadBrowser || changedJob || !worker.webContents.getURL()) {
            const checkpoint = response.job.checkpoint || {};
            const page = checkpoint.page || {};
            const seed = (page.anuncios || [])[Number(page.index || 0)];
            const candidates = [seed && seed.url, page.url, checkpoint.currentCategory && checkpoint.currentCategory.url];
            const target = candidates.find(value => pesquisaMercadoRunnerModule.allowedUrl(value) && !/_CatId_|[?&]category_id=/i.test(value));
            await runner.browser.navigate(target || 'https://www.mercadolivre.com.br/categorias');
        }
        pesquisaMercadoBrowserJobId = response.job.id;
        worker.show(); worker.focus();
        return pesquisaMercadoBrowserJob(response.job);
    }
    throw new Error('Comando de pesquisa desconhecido.');
}

async function persistPesquisaMercadoBeforeQuit() {
    pesquisaMercadoQuitting = true;
    if (pesquisaMercadoCoordinator) { pesquisaMercadoCoordinator.cancelNameRecovery(); pesquisaMercadoCoordinator.browser.stop(); }
    await pesquisaMercadoCommandQueue;
    const runner = pesquisaMercadoCoordinator;
    try {
        if (runner && runner.task) await runner.stop('paused');
    } finally {
        pesquisaMercadoAuthToken = '';
        pesquisaMercadoAvantEmail = '';
        pesquisaMercadoAvantContext += 1;
        pesquisaMercadoAvantSession = null;
        pesquisaMercadoCategoriesToken = '';
        pesquisaMercadoCategoryChoices.clear();
        pesquisaMercadoCategoryChildren.clear();
        destroyPesquisaMercadoDetailBrowsers();
        if (pesquisaMercadoWindow && !pesquisaMercadoWindow.isDestroyed()) pesquisaMercadoWindow.destroy();
        await pesquisaMercadoChrome?.close();
        pesquisaMercadoChrome = null;
        pesquisaMercadoChromeOwner = '';
        pesquisaMercadoChromeToken = '';
    }
}
