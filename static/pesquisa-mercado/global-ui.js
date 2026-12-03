(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && module.exports) module.exports = factory;
    else factory(root);
})(typeof window !== 'undefined' ? window : null, function createPesquisaMercadoUI(window) {
    'use strict';
    const document = window.document;
    const el = name => document.getElementById(`pm-global-${name}`);
    if (!el('start')) return null;

    const modes = ['manual', 'global', 'history', 'consolidated'];
    const pageSize = 100;
    const categoryCommandTimeout = 3 * (35000 + 15000) + 30000;
    const emptyTaxonomy = () => ({ trail: [], parent: null, selected: null, items: [], search: null, loaded: false,
        loading: false, authRequired: false, error: false, summary: null, updatedAt: '', childCounts: {}, requestId: 0, message: 'Escolha uma categoria ou subcategoria para iniciar a pesquisa.' });
    const state = {
        activeJob: null, scopeCategory: null, mode: 'manual', taxonomy: emptyTaxonomy(), tab: 'geral', query: '', category: '', seller: '', sellers: [],
        offsets: { geral: 0, vendedor: 0 }, rankings: { geral: null, vendedor: null },
        disposed: false, busy: false, generation: 0, commandSerial: 0
    };
    const pending = new Map();
    const deletedJobs = new Set();
    let unsubscribe = null;
    let polling = null;
    const consultationRows = new Map();
    let consultationClock = null;
    let debounce = null;
    let taxonomySearchTimer = null;
    let refreshTask = null;
    let refreshRequested = false;
    let pageEditor = null;
    let paginationSignature = '';
    let reconcilingPagination = false;
    let synchronizeTask = null;
    let sessionToken = window.localStorage.getItem('access_token') || '';
    const avantEmailStoragePrefix = 'jkPesquisaMercadoAvantEmail:v1:';
    let avantIdentity = avantConfigurationIdentity(sessionToken);
    let chromeResearch = false;
    const elements = {};
    for (const name of ['start', 'pause', 'resume', 'cancel', 'browser', 'refresh-names', 'recover-incomplete', 'incomplete', 'incomplete-list', 'incomplete-count', 'recovery-progress', 'status', 'status-panel', 'status-detail', 'status-warning', 'category-current', 'detail-consultations', 'detail-list',
        'categories-count', 'pages-count', 'sellers-count', 'ads-count', 'pending-count', 'search',
        'category', 'tab-geral', 'tab-vendedor', 'sellers', 'seller-search', 'seller-list', 'seller-label',
        'body', 'empty', 'count', 'first', 'previous', 'next', 'last', 'page', 'pagination', 'page-numbers', 'page-error', 'scope', 'taxonomy-refresh', 'taxonomy-breadcrumb',
        'taxonomy-list', 'taxonomy-message', 'taxonomy-browser', 'taxonomy-selection', 'taxonomy-summary', 'taxonomy-updated',
        'taxonomy-search', 'taxonomy-clear-search', 'avant-email', 'avant-email-note', 'avant-setup', 'avant-legacy']) elements[name] = el(name);

    function avantConfigurationIdentity(token) {
        if (!token) return '';
        try {
            const user = JSON.parse(window.localStorage.getItem('user_data') || 'null');
            const parts = token.split('.');
            if (!user || parts.length !== 3) return '';
            const claims = JSON.parse(decodeURIComponent(Array.from(window.atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')))
                .map(character => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')));
            if (typeof user.client_id !== 'string' || typeof user.username !== 'string'
                || typeof claims.client_id !== 'string' || typeof claims.sub !== 'string') return '';
            const client = user.client_id.trim();
            const username = user.username.trim();
            if (!client || !username || client.length > 200 || username.length > 200
                || /[\u0000-\u001f\u007f]/.test(client + username)
                || client !== claims.client_id.trim() || username !== claims.sub.trim()) return '';
            // Claims bind the local preference to its owner; backend verification still authorizes every command.
            return avantEmailStoragePrefix + encodeURIComponent(JSON.stringify([client, username]));
        } catch (_error) { return ''; }
    }
    function validAvantEmail(value) {
        return typeof value === 'string' && value.length <= 254 && value === value.trim()
            && /^(?=.{1,64}@)[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value)
            && !value.startsWith('.') && !value.includes('..') && !value.includes('.@');
    }
    function restoreAvantConfiguration() {
        if (!elements['avant-email']) return;
        let saved = '';
        if (sessionToken && avantIdentity) {
            try { saved = window.localStorage.getItem(avantIdentity) || ''; } catch (_error) {}
        }
        elements['avant-email'].value = validAvantEmail(saved) ? saved : '';
        elements['avant-email'].setCustomValidity('');
    }
    function saveAvantConfiguration() {
        if (!elements['avant-email']) return '';
        const value = elements['avant-email'].value.trim();
        if (value && !validAvantEmail(value)) {
            elements['avant-email'].setCustomValidity('Informe um e-mail válido do Avant Pro.');
            throw new Error('Informe um e-mail válido do Avant Pro para o login automático.');
        }
        elements['avant-email'].setCustomValidity('');
        elements['avant-email'].value = value;
        if (sessionToken && avantIdentity) {
            try {
                if (value) window.localStorage.setItem(avantIdentity, value);
                else window.localStorage.removeItem(avantIdentity);
            } catch (_error) { /* A sessão atual pode usar o valor mesmo sem armazenamento local. */ }
        }
        return value;
    }

    const photoPreview = createPhotoPreview();
    const safeText = value => String(value == null ? '' : value);
    const sellerLabel = item => window.PesquisaMercadoCore ? window.PesquisaMercadoCore.nomeVendedorParaExibicao(item) : safeText(item.vendedor || item.nome || item.seller_key || 'Nome pendente');
    const escaped = value => safeText(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
    const number = value => value !== null && value !== '' && Number.isFinite(Number(value))
        ? Number(value).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) : '—';
    function metricText(display, value, label) {
        const main = display || number(value);
        return escaped(main) + (display && label ? `<small>${escaped(label)}</small>` : '');
    }
    function salesText(item) {
        const display = item.vendas_exibicao || item.vendas_limite_inferior;
        const limit = item.vendas_limite_inferior;
        const label = [item.vendas_rotulo, limit && limit !== display ? `Limite inferior: ${limit}` : ''].filter(Boolean).join(' · ');
        return metricText(display, item.vendas, label);
    }
    function monthlyText(item) {
        const value = metricText(item.media_vendas_mensal_exibicao, item.media_vendas_mensal, item.media_mensal_rotulo);
        return item.media_mensal_fonte === 'calculado_vendas_dias_avantpro'
            ? value + '<small>Cálculo antigo · aguardando reconsulta</small>' : value;
    }
    function safeUrl(value, image) {
        try {
            const url = new URL(safeText(value));
            if (url.protocol !== 'https:') return '';
            const allowed = image ? /(^|\.)(mlstatic\.com|mercadolivre\.com\.br)$/i : /(^|\.)mercadolivre\.com\.br$/i;
            return allowed.test(url.hostname) ? url.href : '';
        } catch (_error) { return ''; }
    }
    function formatDate(value) {
        const raw = safeText(value).trim();
        const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
        return iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : raw || '—';
    }
    function formatPrice(value) {
        return typeof value === 'number' && Number.isFinite(value)
            ? value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : safeText(value) || '—';
    }
    function createPhotoPreview() {
        let preview = null;
        let activeButton = null;
        const listeners = [];
        function listen(target, type, callback, options) {
            target.addEventListener(type, callback, options);
            listeners.push(() => target.removeEventListener(type, callback, options));
        }
        function hide() {
            if (activeButton) activeButton.removeAttribute('aria-describedby');
            activeButton = null;
            if (preview) { preview.hidden = true; preview.replaceChildren(); }
        }
        function photoButton(target) {
            const button = target && target.closest && target.closest('.pm-global-photo-trigger');
            return button && elements.body.contains(button) ? button : null;
        }
        function show(button) {
            const thumbnail = button && button.querySelector('.pm-global-photo');
            const source = thumbnail && safeUrl(thumbnail.currentSrc || thumbnail.src, true);
            if (!source || !button.isConnected || (thumbnail.complete && !thumbnail.naturalWidth)) return;
            if (activeButton === button) return;
            hide();
            const margin = 12;
            const width = document.documentElement.clientWidth;
            const height = document.documentElement.clientHeight;
            const size = Math.min(320, width - margin * 2, height - margin * 2);
            if (size < 64) return;
            if (!preview) {
                preview = document.createElement('div');
                preview.id = 'pm-global-photo-preview';
                preview.className = 'pm-global-photo-preview';
                preview.setAttribute('role', 'tooltip');
                preview.hidden = true;
                document.body.appendChild(preview);
            }
            activeButton = button;
            const image = document.createElement('img');
            image.alt = button.getAttribute('aria-label') || 'Foto ampliada do anúncio';
            image.referrerPolicy = 'no-referrer';
            image.onload = () => {
                if (activeButton !== button || preview.firstElementChild !== image) return;
                if (!button.isConnected || !button.getClientRects().length) { hide(); return; }
                const rect = button.getBoundingClientRect();
                let left = rect.right + margin;
                if (left + size > width - margin) left = rect.left - size - margin;
                left = Math.max(margin, Math.min(left, width - size - margin));
                const top = Math.max(margin, Math.min(rect.top + (rect.height - size) / 2, height - size - margin));
                Object.assign(preview.style, { width: `${size}px`, height: `${size}px`, left: `${left}px`, top: `${top}px` });
                button.setAttribute('aria-describedby', preview.id);
                preview.hidden = false;
            };
            image.onerror = () => { if (activeButton === button && preview.firstElementChild === image) hide(); };
            preview.replaceChildren(image);
            image.src = source;
        }
        const enter = event => {
            if (event.pointerType === 'touch') return;
            const button = photoButton(event.target);
            if (button && !button.contains(event.relatedTarget)) show(button);
        };
        const leave = event => {
            const button = photoButton(event.target);
            if (button && button === activeButton && !button.contains(event.relatedTarget)) hide();
        };
        listen(elements.body, 'pointerover', enter);
        listen(elements.body, 'pointerout', leave);
        listen(elements.body, 'focusin', event => show(photoButton(event.target)));
        listen(elements.body, 'focusout', leave);
        listen(elements.body, 'click', event => show(photoButton(event.target)));
        listen(document, 'pointerdown', event => { if (activeButton && !activeButton.contains(event.target)) hide(); });
        listen(document, 'keydown', event => { if (event.key === 'Escape') hide(); });
        listen(document, 'visibilitychange', () => { if (document.visibilityState !== 'visible') hide(); });
        listen(window, 'scroll', hide, true);
        listen(window, 'resize', hide);
        listen(window, 'blur', hide);
        return { hide, dispose() { hide(); listeners.forEach(remove => remove()); if (preview) preview.remove(); } };
    }
    function userErrorMessage(error) {
        const message = typeof error === 'string' ? error : error && typeof error.message === 'string'
            ? error.message : 'Não foi possível concluir a operação.';
        return message.replace(/^Error invoking remote method ['"]pesquisa-mercado:(?:categories|start|status|resume|pause|cancel|show-browser|refresh-names|recover-incomplete)['"]:\s*(?:Error:\s*)?/, '');
    }
    const incompleteCategories = job => Array.isArray(job && job.incompleteCategories) ? job.incompleteCategories
        : Array.isArray(job && job.checkpoint && job.checkpoint.incompleteCategories) ? job.checkpoint.incompleteCategories : [];
    const salesRecoveryPending = job => !!job && (job.salesRecoveryPending === true || !!job.checkpoint && job.checkpoint.salesRecoveryPending === true);
    function canRecover(job) {
        if (!job) return false;
        if (job.legacyAvantMetricsPending === true && ['completed', 'completed_partial', 'failed', 'cancelled'].includes(job.status)) return true;
        return ['completed_partial', 'failed'].includes(job.status) && (Number(job.incompleteCount) > 0 || incompleteCategories(job).length > 0 || salesRecoveryPending(job));
    }
    function recoveryLabel(job) {
        if (job && job.legacyAvantMetricsPending) return 'Reconsultar métricas do Avant';
        return incompleteCategories(job).length || Number(job && job.incompleteCount) > 0
            ? 'Tentar categorias incompletas novamente' : 'Tentar dados pendentes novamente';
    }
    function scopeName(job) {
        const checkpoint = job && job.checkpoint || {};
        const path = job && job.scopePath || checkpoint.officialTaxonomy && checkpoint.officialTaxonomy.ancestry || checkpoint.scope && checkpoint.scope.path;
        const names = Array.isArray(path) ? path.map(item => safeText(typeof item === 'string' ? item : item && (item.nome || item.name)).trim()).filter(Boolean) : [];
        return names.length ? names.join(' → ') : safeText(state.scopeCategory && state.scopeCategory.nome);
    }
    const incompleteReason = item => window.PesquisaMercadoCore?.descreverFalhaCategoria?.(item) || 'Motivo anterior desconhecido.';
    function renderIncomplete(job) {
        const items = incompleteCategories(job);
        if (elements['incomplete-count']) elements['incomplete-count'].textContent = number(Number.isSafeInteger(job && job.incompleteCount) ? job.incompleteCount : items.length);
        if (elements.incomplete) elements.incomplete.hidden = !items.length;
        if (elements['incomplete-list']) elements['incomplete-list'].innerHTML = items.map(item => `<li><strong>${escaped(typeof item === 'string' ? item : item && (item.nome || item.key) || 'Categoria')}</strong>: ${escaped(incompleteReason(item))}</li>`).join('');
        const recovery = job && (job.recovery || job.checkpoint && job.checkpoint.recovery);
        if (elements['recovery-progress']) {
            const total = recovery && (Array.isArray(recovery.categoryKeys) ? recovery.categoryKeys.length : recovery.total);
            elements['recovery-progress'].hidden = !Number.isSafeInteger(total);
            elements['recovery-progress'].textContent = Number.isSafeInteger(total) ? `Recuperação das categorias: ${number(Math.min(total, Math.max(0, Number(recovery.index) || 0)))} de ${number(total)} verificadas nesta tentativa.` : '';
        }
    }
    function categoryChoice(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)
            || Object.keys(value).some(key => !['key', 'nome', 'url'].includes(key))
            || typeof value.key !== 'string' || typeof value.nome !== 'string' || typeof value.url !== 'string') return null;
        const key = safeText(value.key).trim();
        const nome = safeText(value.nome).trim();
        const url = safeUrl(value.url, false);
        return key && nome && url ? { key, nome, url } : null;
    }
    function electronApi() {
        try { if (window.electronAPI) return window.electronAPI; } catch (_error) {}
        try { if (window.top !== window && window.top.electronAPI) return window.top.electronAPI; } catch (_error) {}
        return null;
    }
    function currentSession() {
        const current = window.localStorage.getItem('access_token') || '';
        const identity = avantConfigurationIdentity(current);
        if (current !== sessionToken || identity !== avantIdentity) {
            sessionToken = current;
            avantIdentity = identity;
            restoreAvantConfiguration();
            deletedJobs.clear();
            state.activeJob = null;
            renderConsultations(null);
            state.namesLogin = false;
            state.scopeCategory = null;
            state.taxonomy = emptyTaxonomy();
            resetTaxonomySearch();
            state.seller = '';
            state.sellers = [];
            state.query = '';
            state.category = '';
            state.offsets = { geral: 0, vendedor: 0 };
            state.rankings = { geral: null, vendedor: null };
            state.generation += 1;
            elements.search.value = '';
            elements.category.innerHTML = '<option value="">Todas as categorias</option>';
            for (const name of ['categories', 'pages', 'sellers', 'ads', 'pending']) elements[`${name}-count`].textContent = '0';
            elements['category-current'].textContent = 'Aguardando categoria';
            renderScope();
            renderActiveResearch();
            renderTaxonomy();
            renderSellers();
            renderRanking();
            renderControls();
            renderIncomplete(null);
            showMessage(current ? 'Recuperando a pesquisa desta sessão.' : 'Entre no JK Sistema para consultar a pesquisa.', !current);
        }
        return current;
    }
    function shellSend(action, payload) {
        if (!window.top || window.top === window) throw new Error('Abra a Pesquisa de Mercado no aplicativo JK Sistema.');
        const requestId = `pm-${Date.now()}-${++state.commandSerial}`;
        return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
                pending.delete(requestId);
                reject(new Error('O aplicativo não respondeu ao comando da pesquisa.'));
            }, action === 'refresh-names' ? 180000 : action === 'categories' ? categoryCommandTimeout : 45000);
            pending.set(requestId, { resolve, reject, timer });
            window.top.postMessage({ channel: 'jk-pesquisa-mercado-command', requestId, action, payload }, '*');
        });
    }
    const methods = {
        start: 'startPesquisaMercadoJob', status: 'getPesquisaMercadoJobStatus', pause: 'pausePesquisaMercadoJob',
        resume: 'resumePesquisaMercadoJob', cancel: 'cancelPesquisaMercadoJob', browser: 'showPesquisaMercadoBrowser',
        categories: 'getPesquisaMercadoCategories', 'refresh-names': 'refreshPesquisaMercadoNames',
        'recover-incomplete': 'recoverPesquisaMercadoIncomplete'
    };
    async function invoke(action, extras = {}) {
        const authToken = currentSession();
        if (!authToken) throw new Error('Entre no JK Sistema para consultar a pesquisa.');
        const payload = { authToken };
        if (state.activeJob && ['pause', 'resume', 'cancel', 'browser'].includes(action) && !['categories', 'setup'].includes(extras.purpose)) payload.jobId = state.activeJob.id;
        if (extras.jobId) payload.jobId = extras.jobId;
        if (action === 'resume' && payload.jobId === state.activeJob?.id && resumesCategoryInVisibleChrome(state.activeJob)) {
            payload.collectVisible = true;
        }
        if (action === 'recover-incomplete') payload.expectedRevision = extras.expectedRevision;
        if (action === 'refresh-names' && !payload.jobId && state.activeJob) payload.jobId = state.activeJob.id;
        if (action === 'start') payload.category = categoryChoice(extras.category);
        if (action === 'categories' && extras.parentCategory) payload.parentCategory = categoryChoice(extras.parentCategory);
        if (action === 'categories' && extras.forceRefresh === true) payload.forceRefresh = true;
        if (action === 'categories' && extras.query) payload.query = extras.query;
        if (action === 'browser' && ['categories', 'names', 'setup'].includes(extras.purpose)) payload.purpose = extras.purpose;
        if (!chromeResearch && ['start', 'resume', 'refresh-names', 'recover-incomplete'].includes(action)) {
            const email = saveAvantConfiguration();
            if (email) payload.avantLoginEmail = email;
        }
        const api = electronApi();
        const result = api && typeof api[methods[action]] === 'function'
            ? await api[methods[action]](payload) : await shellSend(action, payload);
        if (currentSession() !== authToken) throw new Error('A sessão mudou. Recuperando a pesquisa atual.');
        if (action === 'status' && chromeResearch !== (result?.browser === 'chrome')) {
            chromeResearch = result?.browser === 'chrome';
            renderControls();
        }
        if (result && result.success === false) throw new Error(result.error || result.message || 'Não foi possível executar o comando.');
        return result;
    }
    async function request(path) {
        const authToken = currentSession();
        if (!authToken) throw new Error('Entre no JK Sistema para consultar a pesquisa.');
        const response = await window.fetch(`/api/pesquisa-mercado${path}`, {
            headers: { Authorization: `Bearer ${authToken}` }, cache: 'no-store'
        });
        if (!response.ok) {
            if (response.status === 401 || response.status === 403) throw new Error('A sessão do JK Sistema precisa ser renovada.');
            throw new Error('Não foi possível consultar os resultados da pesquisa.');
        }
        const data = await response.json();
        if (currentSession() !== authToken) throw new Error('A sessão mudou. Recuperando a pesquisa atual.');
        return data;
    }
    function showMessage(message, error) {
        if (state.activeJob) {
            elements['status-warning'].textContent = message;
            elements['status-warning'].hidden = !message;
            elements['status-warning'].classList.toggle('error', !!error);
            return;
        }
        elements.status.classList.remove("success");
        elements.status.textContent = message;
        elements.status.classList.toggle('error', !!error);
        elements['status-panel'].dataset.state = 'idle';
        elements['status-detail'].textContent = '';
        elements['status-warning'].textContent = '';
        elements['status-warning'].hidden = true;
        elements['status-warning'].classList.remove('error');
    }
    const authPauses = {
        avant_extension_missing: { title: 'Avant Pro precisa ser instalado',
            detail: 'Clique em Configurar Avant Pro no Chrome, instale a extensão, vincule a conta e clique em Retomar.' },
        ml_login_required: { title: 'Acesso ao Mercado Livre pendente',
            detail: 'Abra o navegador da pesquisa, confira a solicitação do Mercado Livre e clique em Retomar.' },
        ml_verification_required: { title: 'Verificação do Mercado Livre pendente',
            detail: 'Conclua a verificação de segurança no navegador da pesquisa e clique em Retomar.' },
        avant_login_required: { title: 'Login do Avant Pro pendente',
            detail: 'Entre no Avant Pro pelo navegador da pesquisa e clique em Retomar.' }
    };

    function resumesCategoryInVisibleChrome(job) {
        const access = job?.marketplaceAccess || job?.checkpoint?.marketplaceAccess;
        return chromeResearch && job?.status === 'paused' && access?.status === 403 && access.stage === 'category';
    }

    function marketplacePauseDetail(job, detail, message) {
        if (job.status !== 'paused') return '';
        const access = job.marketplaceAccess || job.checkpoint?.marketplaceAccess;
        const reason = detail || message;
        if (access?.status === 429 || /^Mercado Livre retornou HTTP 429\b/i.test(reason)) {
            return /^Mercado Livre retornou HTTP 429\b/i.test(reason) ? reason
                : 'O Mercado Livre retornou HTTP 429. Aguarde o prazo de nova consulta antes de retomar.';
        }
        if (access?.status !== 403 && !/^Mercado Livre retornou HTTP 403\b/i.test(reason)) return '';
        // Only the desktop projection carries a URL checked against the public marketplace routes.
        const url = safeUrl(job.marketplaceAccess?.url);
        let pageKind = '';
        if (/^https:\/\/(?:www\.)?mercadolivre\.com\.br\/categorias\/?$/.test(url)) pageKind = 'categoryIndex';
        if (/^https:\/\/(?:www\.)?mercadolivre\.com\.br\/$/.test(url)) pageKind = 'home';
        const resumeLabel = resumesCategoryInVisibleChrome(job) ? 'Retomar no Chrome visível' : 'Retomar';
        const next = chromeResearch ? `Confira o acesso em Mostrar navegador. Se a janela manual do Chrome estiver aberta, feche-a antes de clicar em ${resumeLabel}.`
            : 'Confira o acesso em Mostrar navegador e clique em Retomar.';
        return `${window.PesquisaMercadoCore.descreverPausaHttp(403, access?.stage, pageKind)} ${next}${url ? ' O endereço consultado foi ' + url : ''}`;
    }

    const consultationPhases = { opening: 'Abrindo anúncio', checking_offer: 'Verificando a oferta',
        waiting_panel: 'Aguardando o painel do Avant Pro', loading: 'Carregando dados do Avant Pro',
        missing_fields: 'Aguardando os campos pendentes', confirming: 'Confirmando os dados', failed: 'Falha na consulta' };
    const consultationFields = { vendas: 'vendas', data_criacao: 'data de criação', media_mensal: 'média mensal de vendas' };

    function consultationDuration(seconds) {
        return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
    }

    function tickConsultations() {
        const now = Date.now();
        for (const row of consultationRows.values()) {
            const seconds = Math.max(0, Math.floor((now - row.startedAt) / 1000));
            const label = `${consultationDuration(seconds)} desde o início`;
            if (row.time.textContent !== label) row.time.textContent = label;
            const remaining = row.retryAt === null ? null : Math.ceil((row.retryAt - now) / 1000);
            const next = remaining === null ? '' : remaining > 0 ? `Reconsulta automática em ${consultationDuration(remaining)}` : 'Aguardando reconsulta automática';
            if (row.next.textContent !== next) row.next.textContent = next;
            row.next.hidden = remaining === null;
        }
    }

    function newConsultationRow() {
        const item = document.createElement('li');
        const title = document.createElement('strong');
        const time = document.createElement('span');
        const info = document.createElement('span');
        const error = document.createElement('span');
        const next = document.createElement('span');
        time.className = 'pm-detail-summary';
        info.className = 'pm-detail-info pm-detail-summary';
        error.className = 'pm-detail-error';
        next.className = 'pm-detail-info pm-detail-summary';
        item.append(title, time, info, error, next);
        return { item, title, time, info, error, next };
    }

    function renderConsultations(job) {
        const list = elements['detail-list'];
        if (!list) return;
        const active = job?.status === 'running' && Array.isArray(job.detailConsultations) ? job.detailConsultations : [];
        const seen = new Set();
        for (const detail of active) {
            if (!detail || !Object.hasOwn(consultationPhases, detail.phase) || !Number.isSafeInteger(detail.key)
                || !Number.isSafeInteger(detail.startedAt) || seen.has(detail.key)) continue;
            seen.add(detail.key);
            let row = consultationRows.get(detail.key);
            if (!row) {
                row = newConsultationRow();
                consultationRows.set(detail.key, row);
                list.append(row.item);
            }
            row.startedAt = detail.startedAt;
            row.retryAt = Number.isSafeInteger(detail.retryAt) ? detail.retryAt : null;
            const fields = (Array.isArray(detail.missingFields) ? detail.missingFields : []).filter(key => Object.hasOwn(consultationFields, key));
            const title = [detail.adId, detail.title].filter(Boolean).join(' · ') || 'Anúncio';
            const info = [`Tentativa ${detail.attempt}`, consultationPhases[detail.phase],
                fields.length ? 'Faltam ' + fields.map(key => consultationFields[key]).join(', ') : ''].filter(Boolean).join(' · ');
            const error = safeText(detail.error);
            if (row.title.textContent !== title) row.title.textContent = title;
            if (row.info.textContent !== info) row.info.textContent = info;
            if (row.error.textContent !== error) row.error.textContent = error;
            row.error.hidden = !error;
        }
        for (const [id, row] of consultationRows) {
            if (!seen.has(id)) { row.item.remove(); consultationRows.delete(id); }
        }
        elements['detail-consultations'].hidden = !consultationRows.size;
        if (consultationRows.size) {
            tickConsultations();
            if (consultationClock === null) consultationClock = window.setInterval(tickConsultations, 1000);
        } else if (consultationClock !== null) {
            window.clearInterval(consultationClock);
            consultationClock = null;
        }
    }

    function renderStatus(job) {
        const labels = { queued: 'Preparando a pesquisa', running: 'O sistema está pesquisando', pausing: 'Pausando a pesquisa',
            paused: 'Pesquisa pausada', waiting_login: 'Aguardando login', interrupted: 'Pesquisa interrompida',
            completed: 'Pesquisa concluída', completed_partial: 'Pesquisa concluída com pendências',
            cancelled: 'Pesquisa cancelada', failed: 'Pesquisa interrompida por uma falha' };
        const details = { queued: 'Preparando o navegador e a categoria selecionada.',
            running: 'A pesquisa continua em segundo plano. Os resultados serão atualizados durante a coleta.',
            pausing: 'Salvando o progresso para pausar a pesquisa.', paused: 'O progresso foi salvo. Clique em Retomar para continuar.',
            waiting_login: 'Conclua o login solicitado no navegador e clique em Retomar.', interrupted: 'O progresso foi preservado. Clique em Retomar para continuar.',
            completed: 'A pesquisa terminou. Os resultados estão disponíveis nos rankings abaixo.',
            completed_partial: 'A pesquisa terminou. Consulte as pendências e as categorias incompletas nos resultados.',
            cancelled: 'Os resultados já consultados permanecem disponíveis.', failed: 'O progresso foi preservado. Consulte os motivos e tente as categorias incompletas novamente.' };
        const checkpoint = job.checkpoint || {};
        const progress = job.progress || checkpoint.progress || {};
        const active = ['running', 'queued', 'pausing'].includes(job.status);
        const message = safeText(job.message);
        const legacyWarning = active && /^Alguns an[uú]ncios ficaram sem dados suficientes do Avant/i.test(message);
        let warning = safeText(progress.warning || (legacyWarning ? message : ''));
        const pendingCategory = incompleteCategories(job).findLast(item => typeof item?.code === 'string'
            && item.code.startsWith('category_') && (warning ? item.motivo === warning
                : ['failed', 'completed_partial'].includes(job.status)));
        if (pendingCategory) warning = [pendingCategory.nome, incompleteReason(pendingCategory)].filter(Boolean).join('. ');
        if (!warning && Number((job.counters || {}).pending) > 0) warning = 'Existem anúncios sem dados suficientes ou com falhas de consulta.';
        if (!warning && salesRecoveryPending(job)) warning = 'Existem dados de vendas pendentes de uma nova consulta ao Avant Pro.';
        if (warning && job.status === 'running') warning += ' A pesquisa continua.';
        const detail = active ? safeText(progress.detail || (legacyWarning ? '' : message))
            : progress.phase === job.status ? safeText(progress.detail) : '';
        const authReason = detail || message;
        const authPause = job.status === 'waiting_login' && Object.hasOwn(authPauses, authReason) ? authPauses[authReason] : null;
        elements['status-panel'].dataset.state = safeText(job.status || 'idle');
        elements.status.textContent = authPause?.title || labels[job.status] || 'Acompanhando a pesquisa';
        elements.status.classList.toggle('error', job.status === 'failed');
        elements.status.classList.toggle('success', job.status === 'completed');
        const finalDetail = authPause?.detail || marketplacePauseDetail(job, detail, message)
            || detail || details[job.status] || 'Acompanhando o progresso salvo.';
        const access = job.marketplaceAccess || checkpoint.marketplaceAccess;
        const firstFailure = access?.stage === 'category' && (job.status === 'paused' && [403, 429].includes(access.status)
            || job.status === 'waiting_login' && access.status === 403 && ['ml_login_required', 'ml_verification_required'].includes(authReason))
            && window.PesquisaMercadoCore.descreverFalhaInicialCategoria(access?.initialFailure, job.currentCategory || checkpoint.currentCategory);
        elements['status-detail'].textContent = firstFailure ? `${firstFailure} ${finalDetail}` : finalDetail;
        elements['status-warning'].textContent = warning;
        elements['status-warning'].hidden = !warning;
        elements['status-warning'].classList.remove('error');
        renderIncomplete(job);
    }
    function isActive(job) {
        return !!job && ['queued', 'running', 'pausing', 'paused', 'waiting_login'].includes(job.status);
    }
    function renderControls() {
        const deleting = window.__jkPesquisaMercadoHistory && window.__jkPesquisaMercadoHistory.state.history.deleteBusy;
        const status = state.activeJob ? state.activeJob.status : '';
        const running = ['queued', 'running', 'pausing'].includes(status);
        const resumable = ['paused', 'waiting_login', 'interrupted', 'failed'].includes(status) && !canRecover(state.activeJob);
        const taxonomy = state.taxonomy;
        const taxonomyDisabled = !sessionToken || state.busy || taxonomy.loading || isActive(state.activeJob);
        if (elements['avant-setup']) {
            elements['avant-setup'].hidden = !chromeResearch;
            elements['avant-setup'].disabled = !sessionToken || state.busy || running;
        }
        if (elements['avant-legacy']) elements['avant-legacy'].hidden = chromeResearch;
        if (elements['avant-email']) elements['avant-email'].disabled = !sessionToken || state.busy || running;
        elements.start.disabled = taxonomyDisabled || !taxonomy.selected || taxonomy.authRequired || taxonomy.error || !!taxonomy.search;
        elements.pause.disabled = state.busy || !running;
        elements.resume.textContent = resumesCategoryInVisibleChrome(state.activeJob) ? 'Retomar no Chrome visível' : 'Retomar';
        elements.resume.disabled = state.busy || !!deleting || !resumable;
        elements.cancel.disabled = state.busy || !!deleting || !(isActive(state.activeJob) || resumable);
        elements.browser.textContent = chromeResearch && running ? 'Pausar e abrir Chrome' : 'Mostrar navegador';
        elements.browser.disabled = !sessionToken || state.busy || !!deleting || !(isActive(state.activeJob) || resumable || ['completed_partial', 'failed'].includes(status) || state.namesLogin);
        if (elements['recover-incomplete']) {
            elements['recover-incomplete'].hidden = !canRecover(state.activeJob);
            elements['recover-incomplete'].disabled = !sessionToken || state.busy || !!deleting || !canRecover(state.activeJob);
            elements['recover-incomplete'].textContent = recoveryLabel(state.activeJob);
        }
        if (elements['refresh-names']) elements['refresh-names'].disabled = !sessionToken || state.busy || !!deleting || !state.activeJob || ['queued', 'running', 'pausing', 'waiting_login'].includes(status) || state.taxonomy.loading;
        elements['taxonomy-refresh'].disabled = taxonomyDisabled;
        elements['taxonomy-search'].disabled = taxonomyDisabled;
        elements['taxonomy-clear-search'].disabled = taxonomyDisabled;
        elements['taxonomy-browser'].disabled = !sessionToken || state.busy || isActive(state.activeJob);
        for (const button of elements['taxonomy-list'].querySelectorAll('button')) button.disabled = taxonomyDisabled;
        for (const button of elements['taxonomy-breadcrumb'].querySelectorAll('button')) button.disabled = taxonomyDisabled;
        window.dispatchEvent(new window.CustomEvent('jk-pesquisa-mercado-operation-change'));
    }
    function renderScope() {
        elements.scope.textContent = state.scopeCategory ? `Escopo da pesquisa: ${scopeName(state.activeJob)}`
            : state.activeJob ? 'Escopo da pesquisa: execução anterior.' : 'Nenhuma pesquisa iniciada.';
    }
    function taxonomySearchMessage(search) {
        if (search.query.length < 2) return 'Digite pelo menos dois caracteres para buscar categorias.';
        if (search.pending) return 'Buscando categorias…';
        if (search.error) return search.error;
        if (!search.total) return 'Nenhuma categoria encontrada. Tente outro nome.';
        if (search.total > search.paths.length) return `Mostrando ${number(search.paths.length)} de ${number(search.total)} categorias. Digite mais para refinar a busca.`;
        return search.total === 1 ? '1 categoria encontrada. Selecione para abrir.'
            : `${number(search.total)} categorias encontradas. Selecione para abrir.`;
    }

    function renderTaxonomy() {
        const taxonomy = state.taxonomy;
        const search = taxonomy.search;
        const list = elements['taxonomy-list'];
        const breadcrumbNav = elements['taxonomy-breadcrumb'];
        list.innerHTML = '';
        list.classList.toggle('is-searching', !!search);
        list.setAttribute('aria-label', search ? 'Resultados da busca de categorias' : 'Categorias disponíveis');
        elements['taxonomy-clear-search'].hidden = !search;
        breadcrumbNav.hidden = !!search;
        breadcrumbNav.innerHTML = '';
        const breadcrumb = (name, category, trail, current) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = name;
            if (current) button.setAttribute('aria-current', 'page');
            button.addEventListener('click', () => loadTaxonomy(category, trail));
            breadcrumbNav.appendChild(button);
        };
        breadcrumb('Todas as categorias', null, [], !taxonomy.parent);
        taxonomy.trail.forEach((category, index) => {
            const separator = document.createElement('span');
            separator.textContent = '›';
            separator.setAttribute('aria-hidden', 'true');
            breadcrumbNav.appendChild(separator);
            breadcrumb(category.nome, category, taxonomy.trail.slice(0, index + 1), index === taxonomy.trail.length - 1);
        });
        const paths = search ? search.paths : taxonomy.items.map(category => taxonomy.trail.concat(category));
        for (const trail of paths) {
            const category = trail.at(-1);
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'pm-taxonomy-item';
            const name = document.createElement('span');
            name.textContent = category.nome;
            const detail = document.createElement('span');
            if (search) {
                const path = trail.map(item => item.nome).join(' › ');
                button.classList.add('pm-taxonomy-result');
                button.setAttribute('aria-label', `Selecionar ${path}`);
                name.className = 'pm-taxonomy-result-name';
                detail.className = 'pm-taxonomy-result-path';
                detail.textContent = path;
            } else {
                button.setAttribute('aria-label', `Selecionar ${category.nome} e ver subcategorias`);
                detail.className = 'pm-taxonomy-count';
                const children = taxonomy.childCounts[category.key];
                detail.textContent = children === 0 ? 'Último nível' : `${number(children)} subcategorias`;
            }
            button.append(name, detail);
            button.addEventListener('click', async () => {
                if (taxonomy !== state.taxonomy || search !== taxonomy.search) return;
                await loadTaxonomy(category, trail);
                if (search && !state.disposed && taxonomy === state.taxonomy && document.activeElement === document.body) {
                    const current = taxonomy.selected?.key === category.key && breadcrumbNav.querySelector('[aria-current="page"]');
                    (current || elements['taxonomy-search']).focus({ preventScroll: true });
                }
            });
            list.appendChild(button);
        }
        const message = isActive(state.activeJob) ? 'A seleção de uma nova categoria fica disponível ao concluir ou cancelar esta pesquisa.'
            : taxonomy.loading ? 'Carregando categorias do Mercado Livre…' : search ? taxonomySearchMessage(search) : taxonomy.message;
        elements['taxonomy-summary'].textContent = taxonomy.summary
            ? `Árvore oficial: ${number(taxonomy.summary.rootCount)} categorias principais · ${number(taxonomy.summary.subcategoryCount)} subcategorias · até ${number(taxonomy.summary.maxDepth)} níveis.` : '';
        elements['taxonomy-updated'].textContent = taxonomy.updatedAt
            ? `Atualizada em ${new Date(taxonomy.updatedAt).toLocaleString('pt-BR')}` : '';
        elements['taxonomy-message'].textContent = message;
        elements['taxonomy-message'].classList.toggle('error', search ? !!search.error : taxonomy.error);
        list.setAttribute('aria-busy', taxonomy.loading || search?.pending ? 'true' : 'false');
        elements['taxonomy-browser'].hidden = !taxonomy.authRequired;
        elements['taxonomy-refresh'].textContent = taxonomy.loaded ? 'Atualizar lista' : 'Carregar categorias';
        elements['taxonomy-selection'].textContent = search ? 'Escolha uma categoria nos resultados para iniciar a pesquisa.'
            : taxonomy.selected ? `Selecionada: ${taxonomy.trail.map(category => category.nome).join(' › ')}. A pesquisa inclui suas subcategorias.`
                : 'Nenhuma categoria selecionada.';
        renderControls();
    }
    function resetTaxonomySearch() {
        window.clearTimeout(taxonomySearchTimer);
        state.taxonomy.search = null;
        elements['taxonomy-search'].value = '';
    }

    async function searchTaxonomy(taxonomy, search) {
        const isCurrent = () => !state.disposed && state.taxonomy === taxonomy && taxonomy.search === search;
        currentSession();
        if (!isCurrent()) return;
        try {
            const result = await invoke('categories', { query: search.query });
            if (!isCurrent()) return;
            const invalid = 'Não foi possível ler os resultados da busca. Tente novamente.';
            if (!Array.isArray(result?.paths) || result.paths.length > 40
                || !Number.isSafeInteger(result.total) || result.total < result.paths.length
                || (result.total > 0 && !result.paths.length)) throw new Error(invalid);
            const paths = result.paths.map(path => Array.isArray(path) ? path.map(categoryChoice) : []);
            if (paths.some(path => !path.length || path.some(category => !category)
                || new Set(path.map(category => category.key)).size !== path.length)
                || new Set(paths.map(path => path.at(-1).key)).size !== paths.length) throw new Error(invalid);
            search.paths = paths;
            search.total = result.total;
        } catch (error) {
            if (isCurrent()) search.error = userErrorMessage(error);
        } finally {
            if (isCurrent()) {
                search.pending = false;
                renderTaxonomy();
            }
        }
    }

    function taxonomySearchChanged() {
        currentSession();
        const input = elements['taxonomy-search'];
        if (state.disposed || state.mode !== 'global' || input.disabled) return;
        const taxonomy = state.taxonomy;
        const query = input.value.trim();
        if (!query) {
            resetTaxonomySearch();
            renderTaxonomy();
            return;
        }
        window.clearTimeout(taxonomySearchTimer);
        const search = { query, paths: [], total: 0, pending: query.length >= 2, error: '' };
        taxonomy.search = search;
        renderTaxonomy();
        if (search.pending) taxonomySearchTimer = window.setTimeout(() => searchTaxonomy(taxonomy, search), 250);
    }

    async function loadTaxonomy(parentCategory = null, trail = [], forceRefresh = false) {
        const requestedTaxonomy = state.taxonomy;
        const search = requestedTaxonomy.search;
        if (synchronizeTask) await synchronizeTask;
        currentSession();
        const taxonomy = state.taxonomy;
        if (state.disposed || taxonomy.search !== search || ((parentCategory || forceRefresh) && taxonomy !== requestedTaxonomy)
            || state.mode !== 'global' || !sessionToken || isActive(state.activeJob) || state.busy || taxonomy.loading) return;
        resetTaxonomySearch();
        const requestId = ++taxonomy.requestId;
        taxonomy.loading = true;
        taxonomy.error = false;
        taxonomy.authRequired = false;
        renderTaxonomy();
        try {
            const result = await invoke('categories', { parentCategory, forceRefresh });
            if (state.disposed || state.taxonomy !== taxonomy || taxonomy.requestId !== requestId) return;
            if (result && result.authRequired) {
                taxonomy.authRequired = true;
                taxonomy.error = true;
                taxonomy.message = result.reason || 'Conclua o login no navegador e depois recarregue as categorias.';
                return;
            }
            const incomplete = 'Não foi possível carregar a árvore completa de categorias. Clique em Atualizar lista para tentar novamente.';
            const summary = result && result.summary;
            const counts = result && result.childCounts;
            if (!result || result.complete !== true || !Array.isArray(result.items)
                || !summary || !['total', 'rootCount', 'subcategoryCount', 'maxDepth'].every(key => Number.isSafeInteger(summary[key]) && summary[key] >= 0)
                || summary.rootCount < 1 || summary.maxDepth < 1 || summary.total !== summary.rootCount + summary.subcategoryCount
                || typeof result.updatedAt !== 'string' || !Number.isFinite(Date.parse(result.updatedAt))
                || !counts || typeof counts !== 'object' || Array.isArray(counts)) throw new Error(incomplete);
            const selected = categoryChoice(result.parentCategory);
            if (parentCategory ? !selected || selected.key !== parentCategory.key : result.parentCategory !== null) {
                throw new Error('A categoria retornada não corresponde à seleção. Recarregue a lista.');
            }
            const categories = result.items.map(categoryChoice);
            if (categories.some(category => !category) || new Set(categories.map(category => category.key)).size !== categories.length
                || categories.some(category => !Object.prototype.hasOwnProperty.call(counts, category.key)
                    || !Number.isSafeInteger(counts[category.key]) || counts[category.key] < 0 || counts[category.key] > summary.total)
                || !selected && categories.length !== summary.rootCount) throw new Error(incomplete);
            taxonomy.parent = selected;
            taxonomy.selected = selected;
            taxonomy.trail = selected ? trail.slice(0, -1).concat(selected) : [];
            taxonomy.items = categories;
            taxonomy.summary = summary;
            taxonomy.updatedAt = result.updatedAt;
            taxonomy.childCounts = counts;
            taxonomy.loaded = true;
            taxonomy.message = selected ? taxonomy.items.length
                ? 'Pesquise na categoria selecionada ou escolha uma das subcategorias abaixo.'
                : 'Esta categoria é o último nível da árvore oficial. Clique em pesquisar para iniciar.'
                : taxonomy.items.length ? 'Escolha uma categoria ou subcategoria para iniciar a pesquisa.'
                    : 'Nenhuma categoria foi encontrada. Atualize a lista para tentar novamente.';
        } catch (error) {
            if (state.taxonomy === taxonomy && taxonomy.requestId === requestId && !state.disposed) {
                taxonomy.error = true;
                taxonomy.message = userErrorMessage(error);
            }
        } finally {
            if (state.taxonomy === taxonomy && taxonomy.requestId === requestId && !state.disposed) {
                taxonomy.loading = false;
                renderTaxonomy();
            }
        }
    }
    function changeMode(mode) {
        photoPreview.hide();
        if (!modes.includes(mode) || state.disposed) return;
        cancelPageEditing();
        state.mode = mode;
        for (const value of modes) {
            const active = value === mode;
            const button = document.getElementById(`pm-mode-${value}`);
            button.setAttribute('aria-selected', active ? 'true' : 'false');
            button.tabIndex = active ? 0 : -1;
            document.getElementById(`pm-panel-${value}`).hidden = !active;
        }
        window.dispatchEvent(new window.CustomEvent('jk-pesquisa-mercado-mode-change', { detail: { mode } }));
        if (mode === 'global' && !state.taxonomy.loaded && !state.taxonomy.loading) loadTaxonomy();
    }
    function renderActiveResearch() {
        const bar = document.getElementById('pm-active-research');
        if (!bar) return;
        const job = state.activeJob;
        bar.hidden = !isActive(job);
        if (!isActive(job)) return;
        const labels = { paused: 'Pesquisa pausada', waiting_login: 'Pesquisa aguardando login' };
        document.getElementById('pm-active-research-label').textContent = labels[job.status] || 'Pesquisa em andamento';
        document.getElementById('pm-active-research-detail').textContent =
            `${scopeName(job) || 'Pesquisa geral no ML'} · ${number(job.counters && job.counters.ads || 0)} anúncios salvos`;
    }
    function clearJob() {
        renderConsultations(null);
        state.activeJob = null; state.namesLogin = false; state.scopeCategory = null;
        state.seller = ''; state.sellers = []; state.offsets = { geral: 0, vendedor: 0 };
        state.rankings = { geral: null, vendedor: null }; state.generation += 1;
        elements.category.innerHTML = '<option value="">Todas as categorias</option>'; state.category = '';
        for (const name of ['categories', 'pages', 'sellers', 'ads', 'pending']) elements[`${name}-count`].textContent = '0';
        elements['category-current'].textContent = 'Aguardando categoria';
        renderScope(); renderActiveResearch(); renderSellers(); renderRanking(); renderTaxonomy();
        renderIncomplete(null);
        showMessage('Escolha uma categoria para iniciar uma pesquisa.');
    }
    const onJobDeleted = event => {
        const jobId = event.detail && event.detail.jobId;
        if (state.disposed || !jobId) return;
        currentSession(); deletedJobs.add(jobId);
        if (state.activeJob && state.activeJob.id === jobId) clearJob();
    };
    window.addEventListener('jk-pesquisa-mercado-job-deleted', onJobDeleted);
    const onDeleteChange = () => { if (!state.disposed) renderControls(); };
    window.addEventListener('jk-pesquisa-mercado-history-delete-change', onDeleteChange);
    const canDeleteJob = () => !state.busy && !state.namesBusy && !state.disposed;
    window.__jkPesquisaMercadoCanDeleteJob = canDeleteJob;
    function updateJob(raw) {
        const job = raw && Object.prototype.hasOwnProperty.call(raw, 'job') ? raw.job : raw;
        if (!job || !job.id) {
            if (raw && Object.prototype.hasOwnProperty.call(raw, 'job') && raw.job === null && state.activeJob) { clearJob(); return true; }
            return false;
        }
        if (deletedJobs.has(job.id)) return false;
        if (state.activeJob && state.activeJob.id === job.id && Number(job.revision) < Number(state.activeJob.revision)) return false;
        const changed = !state.activeJob || state.activeJob.id !== job.id || state.activeJob.revision !== job.revision;
        if (!state.activeJob || state.activeJob.id !== job.id) {
            renderConsultations(null);
            state.namesLogin = false;
            state.offsets = { geral: 0, vendedor: 0 };
            state.rankings = { geral: null, vendedor: null };
            state.seller = '';
            state.generation += 1;
            state.scopeCategory = null;
        }
        const wasActive = isActive(state.activeJob);
        const active = isActive(job);
        state.activeJob = job;
        if (active && !wasActive && state.taxonomy.search) resetTaxonomySearch();
        const scopeCategory = categoryChoice(job.scopeCategory || job.checkpoint && job.checkpoint.scope && job.checkpoint.scope.category);
        if (scopeCategory) state.scopeCategory = scopeCategory;
        renderScope();
        renderActiveResearch();
        if (active !== wasActive) renderTaxonomy();
        const counters = job.counters || {};
        for (const name of ['categories', 'pages', 'sellers', 'ads', 'pending']) elements[`${name}-count`].textContent = number(counters[name] || 0);
        const checkpoint = job.checkpoint || {};
        const currentCategory = job.currentCategory || checkpoint.currentCategory || checkpoint.category || checkpoint.category_name;
        const categoryName = typeof currentCategory === 'object' && currentCategory
            ? safeText(currentCategory.nome || currentCategory.name || currentCategory.categoria) : safeText(currentCategory);
        elements['category-current'].textContent = categoryName ? `Categoria atual: ${categoryName}` : 'Aguardando categoria';
        renderStatus(job);
        renderConsultations(job);
        renderControls();
        return changed;
    }
    function renderSellers() {
        const query = elements['seller-search'].value.trim().toLocaleLowerCase('pt-BR');
        const sellers = state.sellers.filter(seller => `${sellerLabel(seller)} ${seller.seller_key}`.toLocaleLowerCase('pt-BR').includes(query));
        elements['seller-list'].innerHTML = '';
        for (const seller of sellers) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `pm-global-seller${seller.seller_key === state.seller ? ' selected' : ''}`;
            button.setAttribute('aria-pressed', seller.seller_key === state.seller ? 'true' : 'false');
            button.textContent = `${sellerLabel(seller)}${seller.ads != null ? ` · ${number(seller.ads)} anúncios` : ''}`;
            button.addEventListener('click', () => {
                cancelPageEditing();
                state.seller = seller.seller_key;
                state.offsets.vendedor = 0;
                state.rankings.vendedor = null;
                state.generation += 1;
                renderSellers();
                renderRanking();
                refresh();
            });
            elements['seller-list'].appendChild(button);
        }
        if (!sellers.length) {
            const note = document.createElement('p');
            note.className = 'pm-global-note';
            note.textContent = state.sellers.length ? 'Nenhum vendedor corresponde à busca.' : 'Os vendedores aparecerão após a primeira coleta.';
            elements['seller-list'].appendChild(note);
        }
        const selected = state.sellers.find(seller => seller.seller_key === state.seller);
        elements['seller-label'].textContent = selected ? sellerLabel(selected) : 'Selecione um vendedor para ver seu ranking.';
    }
    function announcementStatus(item, ranked) {
        if (ranked) return { label: 'Analisado', title: '' };
        const reason = safeText(item.erro);
        const exhausted = 'O Avant Pro não confirmou os dados após 3 tentativas.';
        if (reason.includes(exhausted)) return { label: exhausted, title: reason === exhausted ? '' : reason };
        const normalized = reason.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');
        const catalogueProofMissing = item.status === 'catalogo_sem_evidencia_vendedor'
            || normalized.includes('vendas de catalogo sem identificacao especifica do vendedor')
            || normalized.includes('o catalogo nao apresentou vendas avant pro comprovadas para este vendedor')
            || normalized.includes('o catalogo nao comprovou vendas deste vendedor');
        return catalogueProofMissing ? {
            label: 'Anuncio de catálogo',
            title: 'Vendas de catalogo sem identificacao especifica do vendedor. A origem dos dados anteriores deste anuncio precisa ser confirmada em uma nova coleta completa.'
        } : { label: reason || item.status || 'Aguardando dados do Avant', title: '' };
    }
    function pagination() {
        const data = state.rankings[state.tab];
        const rawTotal = Number(data && data.total);
        const total = Number.isSafeInteger(rawTotal) && rawTotal > 0 ? rawTotal : 0;
        return {
            page: Math.floor(state.offsets[state.tab] / pageSize) + 1,
            pages: Math.max(1, Math.ceil(total / pageSize)),
            available: !!state.activeJob && total > 0 && (state.tab !== 'vendedor' || !!state.seller)
        };
    }
    function clearPageError() {
        elements['page-error'].hidden = true;
        elements['page-error'].textContent = '';
        if (pageEditor) pageEditor.input.removeAttribute('aria-invalid');
    }
    function createPageButton(page, current, button = document.createElement('button')) {
        button.type = 'button';
        button.className = 'btn pm-global-page-number';
        button.dataset.page = safeText(page);
        button.textContent = safeText(page);
        button.setAttribute('aria-label', `Página ${page}`);
        button.disabled = !current.available;
        if (page === current.page) {
            button.setAttribute('aria-current', 'page');
            button.setAttribute('aria-describedby', 'pm-global-page-help');
        } else {
            button.removeAttribute('aria-current');
            button.removeAttribute('aria-describedby');
        }
        return button;
    }
    function cancelPageEditing(focusCurrent = false) {
        if (!pageEditor) return;
        const input = pageEditor.input;
        pageEditor = null;
        // Preserve the other buttons so a click made while editing still reaches its target.
        const current = pagination();
        const button = createPageButton(current.page, current);
        input.replaceWith(button);
        clearPageError();
        if (focusCurrent) renderPagination(true);
    }
    function renderPagination(focusCurrent = false) {
        const current = pagination();
        elements.page.textContent = `Página ${current.page} de ${current.pages}`;
        elements.first.disabled = elements.previous.disabled = !current.available || current.page <= 1;
        elements.last.disabled = elements.next.disabled = !current.available || current.page >= current.pages;
        if (pageEditor) {
            if (pageEditor.generation !== state.generation || pageEditor.tab !== state.tab
                || pageEditor.seller !== (state.tab === 'vendedor' ? state.seller : '') || !current.available) cancelPageEditing();
        }
        const signature = `${current.page}:${current.pages}:${current.available}`;
        if (signature !== paginationSignature) {
            const focusedPage = elements['page-numbers'].contains(document.activeElement) && document.activeElement.dataset.page;
            const focusedEditor = pageEditor && document.activeElement === pageEditor.input;
            const selection = focusedEditor ? [pageEditor.input.selectionStart, pageEditor.input.selectionEnd] : null;
            const start = Math.max(2, Math.min(current.page - 2, current.pages - 5));
            const pages = [1];
            if (start > 2) pages.push(null);
            for (let page = start; page < Math.min(start + 5, current.pages); page++) pages.push(page);
            if (start + 5 < current.pages) pages.push(null);
            if (current.pages > 1) pages.push(current.pages);
            const nodes = pages.map(page => {
                if (page !== null) {
                    if (pageEditor && page === current.page) return pageEditor.input;
                    return createPageButton(page, current,
                        elements['page-numbers'].querySelector(`button[data-page="${page}"]`) || undefined);
                }
                const ellipsis = document.createElement('span');
                ellipsis.className = 'pm-global-page-ellipsis';
                ellipsis.textContent = '…';
                ellipsis.setAttribute('aria-hidden', 'true');
                return ellipsis;
            });
            // Reconcile in place so live totals preserve the editor and the other click targets.
            reconcilingPagination = true;
            try {
                let cursor = elements['page-numbers'].firstChild;
                for (const node of nodes) {
                    if (node === cursor) cursor = cursor.nextSibling;
                    else elements['page-numbers'].insertBefore(node, cursor);
                }
                while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
            } finally { reconcilingPagination = false; }
            if (focusedEditor && pageEditor) {
                pageEditor.input.focus({ preventScroll: true });
                pageEditor.input.setSelectionRange(...selection);
            }
            paginationSignature = signature;
            if (focusedPage) focusCurrent = true;
        }
        if (focusCurrent) elements['page-numbers'].querySelector('[aria-current="page"]').focus({ preventScroll: true });
    }
    function navigatePage(page, focusCurrent = false) {
        if (state.disposed) return;
        currentSession();
        const current = pagination();
        if (!current.available || !Number.isSafeInteger(page)) return;
        page = Math.min(current.pages, Math.max(1, page));
        cancelPageEditing();
        if (page === current.page) { renderPagination(focusCurrent); return; }
        state.offsets[state.tab] = (page - 1) * pageSize;
        state.generation += 1;
        renderPagination(focusCurrent);
        refresh();
    }
    function startPageEditing(button) {
        if (state.disposed || pageEditor || !button.matches('[aria-current="page"]') || !pagination().available) return;
        const input = document.createElement('input');
        input.type = 'text';
        input.inputMode = 'numeric';
        input.enterKeyHint = 'go';
        input.className = 'pm-global-page-editor';
        input.value = safeText(pagination().page);
        input.setAttribute('aria-label', 'Página desejada');
        input.setAttribute('aria-describedby', 'pm-global-page-help pm-global-page-error');
        input.autocomplete = 'off';
        pageEditor = { input, generation: state.generation, tab: state.tab, seller: state.tab === 'vendedor' ? state.seller : '' };
        button.replaceWith(input);
        input.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                cancelPageEditing(true);
            } else if (event.key === 'Enter') {
                event.preventDefault();
                const value = input.value.trim();
                const page = Number(value);
                const current = pagination();
                if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(page) || page < 1 || page > current.pages) {
                    elements['page-error'].textContent = `Digite um número de página entre 1 e ${current.pages}.`;
                    elements['page-error'].hidden = false;
                    input.setAttribute('aria-invalid', 'true');
                    return;
                }
                navigatePage(page, true);
            }
        });
        input.addEventListener('input', clearPageError);
        input.addEventListener('blur', () => {
            if (!reconcilingPagination && pageEditor && pageEditor.input === input) cancelPageEditing();
        });
        input.focus({ preventScroll: true });
        input.select();
    }
    function renderRanking() {
        photoPreview.hide();
        const data = state.rankings[state.tab];
        const rows = data && Array.isArray(data.items) ? data.items : [];
        elements.body.innerHTML = rows.map(item => {
            const ranked = Number.isInteger(item.rank) && item.rank > 0;
            const status = announcementStatus(item, ranked);
            const statusTitle = status.title ? ` title="${escaped(status.title)}"` : '';
            const image = safeUrl(item.imagem, true);
            const url = safeUrl(item.url, false);
            return `<tr><td class="rank-cell">${ranked ? item.rank : ''}</td>` +
                `<td>${image ? `<button class="pm-global-photo-trigger" type="button" aria-label="Ampliar foto de ${escaped(item.titulo || 'anúncio sem título')}"><img class="pm-global-photo" src="${escaped(image)}" alt="" loading="lazy" referrerpolicy="no-referrer"></button>` : '—'}</td>` +
                `<td class="title-cell">${escaped(item.titulo || 'Anúncio sem título')}<small>${escaped(item.id)}</small></td>` +
                `<td>${escaped(sellerLabel(item))}</td><td>${escaped(formatPrice(item.preco))}</td>` +
                `<td class="sales-cell">${salesText(item)}</td><td>${escaped(formatDate(item.data_criacao))}</td>` +
                `<td class="monthly-cell">${monthlyText(item)}</td><td>${url ? `<a class="link" href="${escaped(url)}" target="_blank" rel="noopener noreferrer">Abrir</a>` : '—'}</td>` +
                `<td><span class="status-chip${ranked ? '' : ' warning'}"${statusTitle}>${escaped(status.label)}</span></td></tr>`;
        }).join('');
        const total = data ? Number(data.total) || 0 : 0;
        elements.empty.hidden = rows.length > 0;
        elements.empty.textContent = state.tab === 'vendedor' && !state.seller
            ? 'Selecione um vendedor para ver seu ranking.' : state.activeJob
                ? 'Nenhum anúncio disponível para estes filtros.' : 'Inicie uma pesquisa para consultar os rankings.';
        elements.count.textContent = `${number(total)} anúncio(s)`;
        renderPagination();
    }
    async function loadRankings() {
        if (!state.activeJob || state.disposed) return;
        const jobId = state.activeJob.id;
        const generation = state.generation;
        const base = `/jobs/${encodeURIComponent(jobId)}`;
        const [sellers, categories] = await Promise.all([request(`${base}/vendedores?include_collecting=true`), request(`${base}/categorias`)]);
        if (state.disposed || generation !== state.generation || !state.activeJob || jobId !== state.activeJob.id) { refreshRequested = true; return; }
        state.sellers = Array.isArray(sellers.items) ? sellers.items : [];
        if (state.seller && !state.sellers.some(seller => seller.seller_key === state.seller)) state.seller = '';
        if (!state.seller && state.sellers.length) state.seller = state.sellers[0].seller_key;
        const selectedCategory = state.category;
        elements.category.innerHTML = '<option value="">Todas as categorias</option>';
        for (const category of Array.isArray(categories.items) ? categories.items : []) {
            const name = typeof category === 'string' ? category : category.categoria || category.name;
            if (!name) continue;
            const option = document.createElement('option');
            option.value = name;
            option.textContent = `${name}${category.status === 'incomplete' ? ' (incompleta)' : ''}`;
            elements.category.appendChild(option);
        }
        elements.category.value = selectedCategory;
        renderSellers();
        const tabs = ['geral', 'vendedor'];
        const results = await Promise.all(tabs.map(async tab => {
            if (tab === 'vendedor' && !state.seller) return { items: [], total: 0 };
            const params = new URLSearchParams({ offset: safeText(state.offsets[tab]), limit: safeText(pageSize), q: state.query, category: state.category });
            if (tab === 'vendedor') params.set('seller_key', state.seller);
            return request(`${base}/ranking?${params}`);
        }));
        if (state.disposed || generation !== state.generation || !state.activeJob || jobId !== state.activeJob.id) { refreshRequested = true; return; }
        tabs.forEach((tab, index) => { state.rankings[tab] = results[index]; });
        let correctedOffset = false;
        tabs.forEach((tab, index) => {
            const total = Number(results[index].total);
            const pages = Number.isSafeInteger(total) && total > 0 ? Math.ceil(total / pageSize) : 1;
            const lastOffset = (pages - 1) * pageSize;
            if (state.offsets[tab] > lastOffset) { state.offsets[tab] = lastOffset; correctedOffset = true; }
        });
        if (correctedOffset) { state.generation += 1; renderPagination(); refreshRequested = true; return; }
        renderRanking();
    }
    function refresh() {
        if (state.disposed) return Promise.resolve();
        refreshRequested = true;
        if (refreshTask) return refreshTask;
        refreshTask = (async () => {
            while (refreshRequested && !state.disposed) {
                refreshRequested = false;
                const generation = state.generation;
                try { await loadRankings(); } catch (error) { if (!state.disposed && generation === state.generation) showMessage(userErrorMessage(error), true); }
            }
        })().finally(() => { refreshTask = null; });
        return refreshTask;
    }
    async function refreshNames(jobId) {
        if (state.busy || state.disposed || window.__jkPesquisaMercadoHistory && window.__jkPesquisaMercadoHistory.state.history.deleteBusy) throw new Error('Aguarde a operação atual.');
        if (!jobId) throw new Error('Escolha uma pesquisa salva.');
        state.busy = state.namesBusy = true; renderControls();
        try {
            const result = await invoke('refresh-names', { jobId });
            if (state.disposed) return result;
            if (state.activeJob && state.activeJob.id === jobId) {
                state.namesLogin = !!result.requiresLogin;
                updateJob(result); await refresh();
            }
            window.dispatchEvent(new window.CustomEvent('jk-pesquisa-mercado-names-updated', { detail: { jobId } }));
            return result;
        } finally { state.busy = state.namesBusy = false; if (!state.disposed) renderControls(); }
    }
    window.__jkPesquisaMercadoRefreshNames = refreshNames;
    window.__jkPesquisaMercadoNamesBrowser = jobId => invoke('browser', { jobId, purpose: 'names' });
    async function recoverIncomplete(jobId, expectedRevision) {
        if (state.busy || state.disposed || window.__jkPesquisaMercadoHistory && window.__jkPesquisaMercadoHistory.state.history.deleteBusy) throw new Error('Aguarde a operação atual.');
        if (!jobId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('Atualize a pesquisa antes de tentar novamente.');
        state.busy = true; renderControls();
        try {
            const result = await invoke('recover-incomplete', { jobId, expectedRevision });
            if (state.disposed) return result;
            updateJob(result); await refresh();
            window.dispatchEvent(new window.CustomEvent('jk-pesquisa-mercado-recovered', { detail: { jobId } }));
            return result;
        } finally { state.busy = false; if (!state.disposed) renderControls(); }
    }
    window.__jkPesquisaMercadoRecoverIncomplete = recoverIncomplete;
    window.__jkPesquisaMercadoDiagnosticBrowser = jobId => invoke('browser', { jobId });
    async function command(action) {
        if (state.busy || state.disposed || window.__jkPesquisaMercadoHistory && window.__jkPesquisaMercadoHistory.state.history.deleteBusy) return;
        currentSession();
        if (action === 'recover-incomplete') {
            if (!canRecover(state.activeJob)) return;
            try { await recoverIncomplete(state.activeJob.id, state.activeJob.revision); }
            catch (error) { if (!state.disposed) showMessage(userErrorMessage(error), true); }
            return;
        }
        if (action === 'refresh-names') {
            showMessage('Consultando os nomes das lojas…');
            try {
                const result = await refreshNames(state.activeJob && state.activeJob.id);
                showMessage(result.message || `${number(result.updated || 0)} nomes atualizados. ${number(result.pending || 0)} nomes pendentes.`, !!result.requiresLogin);
            } catch (error) { if (!state.disposed) showMessage(userErrorMessage(error), true); }
            return;
        }
        if (action === 'browser' && state.namesLogin) {
            try { await invoke('browser', { purpose: 'names' }); }
            catch (error) { showMessage(userErrorMessage(error), true); }
            return;
        }
        if (action === 'start' && (state.taxonomy.error || state.taxonomy.search)) return;
        if (action === 'start' && (!state.taxonomy.selected || state.taxonomy.authRequired)) {
            state.taxonomy.message = 'Escolha uma categoria ou subcategoria para iniciar a pesquisa.';
            state.taxonomy.error = true;
            renderTaxonomy();
            return;
        }
        if (action === 'start' && (isActive(state.activeJob) || state.taxonomy.loading)) return;
        state.busy = true;
        renderControls();
        try {
            const selected = state.taxonomy.selected;
            const result = await invoke(action, action === 'start' ? { category: selected } : {});
            if (state.disposed) return;
            if (action === 'browser') {
                if (result?.job) await synchronize();
            } else {
                const changed = updateJob(result);
                if (changed) await refresh();
                else await synchronize();
            }
            const reviewCategory = action === 'browser' && typeof result?.reviewCategoryName === 'string' ? result.reviewCategoryName.trim() : '';
            if (reviewCategory && !state.disposed && state.activeJob?.status === 'paused' && state.activeJob.id === result.job?.id) {
                showMessage(`O Chrome abriu ${reviewCategory} para conferência.`);
            }
        } catch (error) { if (!state.disposed) showMessage(userErrorMessage(error), true); }
        finally { state.busy = false; if (!state.disposed) renderControls(); }
    }
    function synchronize() {
        if (state.disposed || state.namesBusy) return Promise.resolve();
        if (synchronizeTask) return synchronizeTask;
        synchronizeTask = (async () => {
            try {
                currentSession();
                const generation = state.generation, token = sessionToken;
                const api = electronApi();
                const latest = (api && typeof api.getPesquisaMercadoJobStatus === 'function') || window.top !== window
                    ? await invoke('status') : await request('/jobs/latest');
                if (state.disposed || generation !== state.generation || currentSession() !== token) return;
                if (updateJob(latest)) await refresh();
                else if (latest && latest.job == null && !state.activeJob) renderControls();
            } catch (error) { if (!state.disposed) showMessage(userErrorMessage(error), true); }
        })().finally(() => { synchronizeTask = null; });
        return synchronizeTask;
    }
    function receiveProgress(payload) {
        if (state.disposed) return;
        currentSession();
        const job = payload && payload.job;
        if (!state.activeJob) { if (sessionToken) synchronize(); return; }
        if (!job || job.id !== state.activeJob.id) return;
        if (updateJob(payload)) refresh();
    }
    function onMessage(event) {
        if (event.source !== window.top) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.channel === 'jk-pesquisa-mercado-progress') receiveProgress(data.payload);
        if (data.channel === 'jk-pesquisa-mercado-result') {
            const item = pending.get(data.requestId);
            if (!item) return;
            pending.delete(data.requestId);
            window.clearTimeout(item.timer);
            if (data.error) item.reject(new Error(data.error)); else item.resolve(data.result);
        }
    }
    function changeTab(tab) {
        cancelPageEditing();
        state.tab = tab;
        elements['tab-geral'].setAttribute('aria-selected', tab === 'geral' ? 'true' : 'false');
        elements['tab-vendedor'].setAttribute('aria-selected', tab === 'vendedor' ? 'true' : 'false');
        elements['tab-geral'].tabIndex = tab === 'geral' ? 0 : -1;
        elements['tab-vendedor'].tabIndex = tab === 'vendedor' ? 0 : -1;
        elements.sellers.hidden = tab !== 'vendedor';
        elements['seller-label'].hidden = tab !== 'vendedor';
        document.getElementById('pm-global-ranking-panel').setAttribute('aria-labelledby', `pm-global-tab-${tab}`);
        renderRanking();
    }
    function filtersChanged() {
        photoPreview.hide();
        cancelPageEditing();
        state.query = elements.search.value.trim();
        state.category = elements.category.value;
        state.offsets = { geral: 0, vendedor: 0 };
        state.generation += 1;
        renderPagination();
        window.clearTimeout(debounce);
        debounce = window.setTimeout(refresh, 250);
    }
    elements['avant-setup']?.addEventListener('click', async () => {
        state.busy = true;
        renderControls();
        try {
            await invoke('browser', { purpose: 'setup' });
            showMessage('No Chrome da pesquisa, instale o Avant Pro, entre no Mercado Livre e vincule a conta. Feche essa janela antes de iniciar ou retomar no JK.');
        } catch (error) {
            if (!state.disposed) showMessage(userErrorMessage(error), true);
        } finally {
            state.busy = false;
            if (!state.disposed) renderControls();
        }
    });
    for (const action of ['start', 'pause', 'resume', 'cancel', 'browser', 'refresh-names', 'recover-incomplete']) if (elements[action]) elements[action].addEventListener('click', () => command(action));
    elements['taxonomy-search'].addEventListener('input', taxonomySearchChanged);
    elements['taxonomy-clear-search'].addEventListener('click', () => {
        resetTaxonomySearch();
        renderTaxonomy();
        elements['taxonomy-search'].focus();
    });
    elements['taxonomy-refresh'].addEventListener('click', () => loadTaxonomy(state.taxonomy.parent, state.taxonomy.trail, true));
    elements['taxonomy-browser'].addEventListener('click', async () => {
        if (state.busy || isActive(state.activeJob) || state.disposed) return;
        state.busy = true;
        renderControls();
        try {
            await invoke('browser', { purpose: 'categories' });
            if (!state.disposed) {
                state.taxonomy.message = 'Conclua o login no navegador e clique em Carregar categorias ou Atualizar lista.';
                renderTaxonomy();
            }
        } catch (error) {
            if (!state.disposed) { state.taxonomy.message = userErrorMessage(error); state.taxonomy.error = true; renderTaxonomy(); }
        } finally { state.busy = state.namesBusy = false; if (!state.disposed) renderControls(); }
    });
    const followActive = document.getElementById('pm-active-research-follow');
    if (followActive) followActive.addEventListener('click', () => changeMode('global'));
    window.__jkPesquisaMercadoChangeMode = changeMode;
    for (const mode of modes) {
        const button = document.getElementById(`pm-mode-${mode}`);
        button.addEventListener('click', () => changeMode(mode));
        button.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const index = modes.indexOf(mode);
            const next = event.key === 'Home' ? modes[0] : event.key === 'End' ? modes[modes.length - 1]
                : modes[(index + (event.key === 'ArrowRight' ? 1 : -1) + modes.length) % modes.length];
            changeMode(next);
            document.getElementById(`pm-mode-${next}`).focus();
        });
    }
    for (const tab of ['geral', 'vendedor']) {
        elements[`tab-${tab}`].addEventListener('click', () => changeTab(tab));
        elements[`tab-${tab}`].addEventListener('keydown', event => {
            if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
                event.preventDefault();
                const next = event.key === 'Home' ? 'geral' : event.key === 'End' ? 'vendedor' : tab === 'geral' ? 'vendedor' : 'geral';
                changeTab(next);
                elements[`tab-${next}`].focus();
            }
        });
    }
    elements.search.addEventListener('input', filtersChanged);
    elements.category.addEventListener('change', filtersChanged);
    elements['seller-search'].addEventListener('input', renderSellers);
    if (elements['avant-email']) {
        elements['avant-email'].addEventListener('input', () => elements['avant-email'].setCustomValidity(''));
        elements['avant-email'].addEventListener('change', () => {
            currentSession();
            try { saveAvantConfiguration(); }
            catch (error) { showMessage(userErrorMessage(error), true); elements['avant-email'].reportValidity(); }
        });
    }
    for (const name of ['first', 'previous', 'next', 'last']) elements[name].addEventListener('click', () => {
        const current = pagination();
        navigatePage(name === 'first' ? 1 : name === 'last' ? current.pages : current.page + (name === 'next' ? 1 : -1));
    });
    elements['page-numbers'].addEventListener('click', event => {
        const button = event.target.closest('button[data-page]');
        if (button && !button.disabled && Number(button.dataset.page) !== pagination().page) navigatePage(Number(button.dataset.page));
    });
    elements['page-numbers'].addEventListener('dblclick', event => {
        const button = event.target.closest('button[aria-current="page"]');
        if (button && !button.disabled) { event.preventDefault(); startPageEditing(button); }
    });
    elements['page-numbers'].addEventListener('keydown', event => {
        if (['Enter', 'F2'].includes(event.key) && event.target.matches('button[aria-current="page"]')) {
            event.preventDefault();
            startPageEditing(event.target);
        }
    });
    window.addEventListener('message', onMessage);
    const onStorage = event => {
        if (event.key === avantIdentity) { restoreAvantConfiguration(); return; }
        if (event.key !== 'access_token' && event.key !== 'user_data' && event.key !== null) return;
        currentSession();
        if (sessionToken) synchronize();
    };
    window.addEventListener('storage', onStorage);
    const api = electronApi();
    if (api && typeof api.onPesquisaMercadoProgress === 'function') unsubscribe = api.onPesquisaMercadoProgress(receiveProgress);
    else if (window.top !== window) {
        shellSend('subscribe', {}).catch(() => {});
        unsubscribe = () => window.top.postMessage({ channel: 'jk-pesquisa-mercado-command', requestId: `pm-${Date.now()}-${++state.commandSerial}`, action: 'unsubscribe', payload: {} }, '*');
    }
    function dispose() {
        renderConsultations(null);
        cancelPageEditing();
        photoPreview.dispose();
        state.disposed = true;
        if (window.__jkPesquisaMercadoChangeMode === changeMode) delete window.__jkPesquisaMercadoChangeMode;
        if (window.__jkPesquisaMercadoRefreshNames === refreshNames) { delete window.__jkPesquisaMercadoRefreshNames; delete window.__jkPesquisaMercadoNamesBrowser; }
        if (window.__jkPesquisaMercadoRecoverIncomplete === recoverIncomplete) { delete window.__jkPesquisaMercadoRecoverIncomplete; delete window.__jkPesquisaMercadoDiagnosticBrowser; }
        if (typeof unsubscribe === 'function') unsubscribe();
        window.clearInterval(polling);
        window.clearTimeout(debounce);
        window.clearTimeout(taxonomySearchTimer);
        window.removeEventListener('message', onMessage);
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('jk-pesquisa-mercado-job-deleted', onJobDeleted);
        window.removeEventListener('jk-pesquisa-mercado-history-delete-change', onDeleteChange);
        if (window.__jkPesquisaMercadoCanDeleteJob === canDeleteJob) delete window.__jkPesquisaMercadoCanDeleteJob;
        for (const item of pending.values()) {
            window.clearTimeout(item.timer);
            item.reject(new Error('A tela foi fechada.'));
        }
        pending.clear();
    }
    window.addEventListener('beforeunload', dispose);
    restoreAvantConfiguration();
    renderControls();
    renderTaxonomy();
    renderScope();
    renderActiveResearch();
    renderRanking();
    synchronize();
    polling = window.setInterval(synchronize, 15000);
    return { state, refresh, synchronize, receiveProgress, changeTab, changeMode, loadTaxonomy, dispose };
});
