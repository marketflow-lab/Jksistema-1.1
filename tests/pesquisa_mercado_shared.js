'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ranking = require('../static/pesquisa-mercado/shared-ranking');
const collector = require('../static/pesquisa-mercado/shared-collector');
const scripts = require('../static/pesquisa-mercado/page-scripts');
const { searchRankingSource } = require('./helpers/favoritos_search_ranking_sources');

const now = Date.parse('2026-10-05T12:00:00Z');
const created = new Date(now - 30.4375 * 86400000).toISOString();
assert.equal(ranking.calculateMetrics({ vendas: 100, data_criacao: created, media_mensal: 999 }, now).media, 100);
assert.equal(ranking.calculateMetrics({ vendas: 100, media_mensal: '7,5' }, now).media, 7.5);
assert.equal(ranking.calculateMetrics({ vendas: null, data_criacao: created, media_mensal: 4 }, now).media, 4);
assert.equal(ranking.calculateMetrics({ vendas: 1, data_criacao: new Date(now + 86400000).toISOString(), media_mensal: 3 }, now).media, 3);
assert.equal(collector.isComplete({ vendas: null, media_mensal: 4, rankable: true }, now), false, 'media sozinha nao representa coleta completa');
assert.equal(collector.isComplete({ vendas: 0, media_mensal: 0, rankable: true }, now), true, 'zeros informados continuam completos');
assert.equal(collector.isComplete({ vendas: 100, data_criacao: created, rankable: true }, now), true, 'total e data permitem media calculada');
assert.equal(collector.isComplete({ vendas: 100, media_mensal: 4, rankable: false }, now), false, 'seller ou catalogo bloqueado nao completa');
const derived = collector.finalizeListings([{ vendas: 100, data_criacao: created, vendasFonte: 'avantpro_dom_estruturado', rankable: true }], now)[0];
assert.equal(derived.media_vendas_mensal, 100);
assert.equal(derived.media_mensal_fonte, 'calculado_vendas_dias_avantpro');
assert.equal(derived.media_vendas_mensal_fonte, derived.media_mensal_fonte);
assert.equal(collector.finalizeListings([{ vendas: null, media_mensal: 4, rankable: true }], now)[0].rank, null);

const panelItem = { avant_metrics_version: 3, vendas: 188, vendas_rotulo: 'vendas estimadas', vendas_limite_inferior: '+100',
    data_criacao: '23/11/2026', media_mensal: 8, media_mensal_fonte: 'avantpro_dom_estruturado', rankable: true };
const oneDayLater = new Date(2026, 10, 24).getTime();
assert.equal(collector.AVANT_METRICS_VERSION, panelItem.avant_metrics_version);
const direct = collector.finalizeListings([panelItem], oneDayLater)[0];
assert.equal(direct.media_vendas_mensal, 8);
assert.equal(direct.media_vendas_mensal_fonte, 'avantpro_dom_estruturado');
assert.equal(ranking.calculateMetrics({ ...panelItem, data_criacao: 'mar/2024 (aprox.)' }, now).dataCriacao, null);
assert.equal(collector.isComplete({ ...panelItem, media_mensal: null, ritmo_atual: 15 }, oneDayLater), false);
assert.equal(collector.isComplete({ ...panelItem, vendas: null, vendas_exibicao: '+100' }, oneDayLater), false);

const ranked = ranking.rankListings([
    { id: 'unknown', vendas: 999999, media_mensal: 9999, rankable: false },
    { id: 'b', vendas: 50, media_mensal: 10, posicao: 2, ordem_coleta: 2 },
    { id: 'a', vendas: 60, media_mensal: 10, posicao: 3, ordem_coleta: 1 },
    { id: 'c', vendas: 20, media_mensal: 20, posicao: 9 }
], now);
assert.deepEqual(ranked.map(item => [item.id, item.rank]), [['c', 1], ['a', 2], ['b', 3], ['unknown', null]]);

function compareRealFavoritosRanking() {
    const root = path.resolve(__dirname, '..');
    class FrozenDate extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    }
    const legacyContext = vm.createContext({
        console, Date: FrozenDate, FavoritosV2: { browser: {} },
        // No ignored listings in this fixture; calculation, source validation and sorting are real.
        filtrarAnunciosIgnoradosRanking: items => items.filter(Boolean)
    });
    legacyContext.window = legacyContext;
    legacyContext.globalThis = legacyContext;
    for (const relative of ['static/pesquisa-mercado/shared-ranking.js', 'static/favoritos/v2/browser/browser-ui.js']) {
        vm.runInContext(fs.readFileSync(path.join(root, relative), 'utf8'), legacyContext, { filename: relative });
    }
    const legacySource = fs.readFileSync(path.join(root, 'static/favoritos/ranking.js'), 'utf8');
    const salesStart = legacySource.indexOf('function parseNumeroVendas(');
    const salesEnd = legacySource.indexOf('function formatarVendasAvantPro(', salesStart);
    assert.ok(salesStart >= 0 && salesEnd > salesStart, 'bloco real de validacao de fontes de Favoritos disponivel');
    vm.runInContext(legacySource.slice(salesStart, salesEnd), legacyContext, { filename: 'favoritos-ranking-sales.js' });
    vm.runInContext(searchRankingSource(root), legacyContext, { filename: 'favoritos-search-ranking-components.js' });

    const monthsAgo = months => new Date(now - months * 30.4375 * 86400000).toISOString();
    const input = [
        { id: 'collection-b', vendas: 50, media_mensal: 10, posicao: 8 },
        { id: 'later-position', vendas: 50, media_mensal: 10, posicao: 9 },
        { id: 'higher-sales', vendas: 60, media_mensal: 10, posicao: 10 },
        { id: 'higher-average', vendas: 5, media_mensal: 11, posicao: 20 },
        { id: 'earlier-position', vendas: 50, data_criacao: monthsAgo(5), media_mensal: 999, posicao: 1 },
        { id: 'historical-average', vendas: 100, data_criacao: monthsAgo(10), media_mensal: 999, posicao: 30 },
        { id: 'collection-a', vendas: 50, media_mensal: 10, posicao: 8 },
        { id: 'missing-date-direct-average', vendas: 900, media_mensal: '7,5', posicao: 1 },
        { id: 'zero-sales', vendas: 0, data_criacao: monthsAgo(1), posicao: 1 },
        { id: 'missing-date-and-average', vendas: 90, posicao: 1 }
    ].map((item, index) => ({ ...item, vendasFonte: 'avantpro_dom', media_mensal_fonte: 'avantpro_dom', ordem_coleta: index }));
    const plain = value => JSON.parse(JSON.stringify(value));
    const metric = value => ({ vendas: value.vendas, media: value.media, meses: value.meses, dataCriacao: value.dataCriacao && value.dataCriacao.toISOString() });
    for (const item of input) {
        assert.deepStrictEqual(
            metric(legacyContext.calcularMetricasMediaVendas(plain(item))),
            metric(ranking.calculateMetrics(plain(item), now)),
            'mesmas metricas nas interfaces reais para ' + item.id
        );
    }
    const favorites = legacyContext.FavoritosV2.searchRanking.publicApi.ranking.ordenarAnunciosFavoritosRanking(plain(input), '');
    const market = ranking.rankListings(plain(input), now);
    const expectedIds = ['higher-average', 'historical-average', 'higher-sales', 'earlier-position', 'collection-b', 'collection-a', 'later-position', 'missing-date-direct-average', 'zero-sales', 'missing-date-and-average'];
    assert.deepStrictEqual(Array.from(favorites, item => item.id), expectedIds, 'Favoritos desempata por vendas, posicao e ordem de coleta');
    assert.deepStrictEqual(market.map(item => item.id), expectedIds, 'Pesquisa de Mercado conserva a mesma ordem');
    const rankedMetrics = items => Array.from(items, item => ({ id: item.id, media: item.media_vendas_mensal, meses: item.meses_desde_criacao }));
    assert.deepStrictEqual(rankedMetrics(favorites), rankedMetrics(market), 'interfaces reais retornam ordem e medias identicas');
    assert.deepStrictEqual(input.map(item => item.id), ['collection-b', 'later-position', 'higher-sales', 'higher-average', 'earlier-position', 'historical-average', 'collection-a', 'missing-date-direct-average', 'zero-sales', 'missing-date-and-average'], 'cada interface recebeu copia independente');

    // Source policy remains owned by Favoritos; PM's stricter seller/Avant checks happen before ranking.
    assert.equal(legacyContext.calcularMetricasMediaVendas({ vendas: 80, vendasFonte: 'unknown' }).vendas, null);
    assert.equal(legacyContext.calcularMetricasMediaVendas({ vendas: 80, vendasFonte: 'api_item_vendas' }).vendas, 80);
    assert.equal(legacyContext.calcularMetricasMediaVendas({ vendas: '1.000', vendasFonte: 'avantpro_dom' }).vendas, 1000);
    console.log('Favoritos x Pesquisa de Mercado: interfaces reais, relogio fixo, empates e datas ausentes OK');
}
compareRealFavoritosRanking();

function fakeBrowser({ count = 121, lazy = true, delayed = true, login = false, absent = false, changed = false } = {}) {
    let clock = 0, scans = 0, scrolled = 0, clicked = 0;
    const url = 'https://lista.mercadolivre.com.br/_CustId_123456';
    return {
        now: () => clock,
        wait: async ms => { clock += ms; },
        getURL: () => url,
        navigate() { throw new Error('A coleta da primeira pagina nao pode navegar.'); },
        async executeJavaScript(code) {
            if (code.includes('/*pm:prepare*/')) return true;
            if (code.includes('/*pm:scroll*/')) { scrolled += 1; return {}; }
            if (code.includes('/*pm:avant-click*/')) { clicked += 1; return { clicked: clicked <= 2 ? 1 : 0, eligiblePending: 0 }; }
            assert.ok(code.includes('/*pm:snapshot*/'));
            scans += 1;
            const visible = lazy && scrolled < 2 ? 20 : count;
            return { url: changed ? url + '_Desde_51' : url, height: visible * 40, atBottom: !lazy || scrolled >= 2, authRequired: login,
                anuncios: Array.from({ length: visible }, (_, index) => ({ id: 'MLB' + (1000000 + index), vendas: 20, vendasFonte: 'avantpro_dom', media_mensal: 4, media_mensal_fonte: 'avantpro_dom', rankable: !absent && (!delayed || clicked >= 2), status: 'sem_dados_avant' })) };
        },
        get scans() { return scans; }
    };
}

function slowAvantLazyBrowser() {
    let clock = 0, visible = 1, clicked = 0, firstClickVisible = null;
    const url = 'https://lista.mercadolivre.com.br/_CustId_123456';
    return {
        now: () => clock,
        wait: async ms => { clock += ms; },
        getURL: () => url,
        navigate() { throw new Error('A coleta nunca deve navegar para a segunda pagina.'); },
        async executeJavaScript(code) {
            if (code.includes('/*pm:prepare*/')) return true;
            if (code.includes('/*pm:scroll*/')) {
                if (!code.includes('const y=0;')) visible = Math.min(121, visible + 1);
                return {};
            }
            if (code.includes('/*pm:avant-click*/')) {
                if (firstClickVisible === null) firstClickVisible = visible;
                clock += 4500;
                clicked += 1;
                return { clicked: 1, eligiblePending: 121 - clicked };
            }
            assert.ok(code.includes('/*pm:snapshot*/'));
            return { url, height: visible * 100, atBottom: visible === 121 && clicked === 0,
                anuncios: Array.from({ length: visible }, (_, index) => ({
                    id: 'MLB' + (2000000 + index), rankable: index < clicked,
                    vendas: index < clicked ? 20 : null, vendasFonte: index < clicked ? 'avantpro_dom' : '',
                    media_mensal: index < clicked ? 4 : null, media_mensal_fonte: index < clicked ? 'avantpro_dom' : '',
                    status: index < clicked ? 'analisado' : 'sem_dados_avant'
                })) };
        },
        get firstClickVisible() { return firstClickVisible; }
    };
}

async function testPartialAvantObservations() {
    const url = 'https://produto.mercadolivre.com.br/MLB-1000000-fixture';
    const observed = { id: 'MLB1000000', url, seller_id: '123456', seller_confirmed: true, avant_metrics_version: 3,
        vendas: 188, vendas_rotulo: 'vendas estimadas', vendas_exibicao: '188', vendas_limite_inferior: '+100',
        media_mensal: 5, media_vendas_mensal: 5, media_mensal_rotulo: 'vendas mensais', media_vendas_mensal_exibicao: '5/Mês',
        data_criacao: 'mar/2024 (aprox.)', rankable: true, status: 'analisado' };
    const partial = { id: observed.id, url, seller_id: observed.seller_id, seller_confirmed: true, avant_metrics_version: 3,
        media_mensal: 5, media_vendas_mensal: 5, media_mensal_rotulo: 'vendas mensais', media_vendas_mensal_exibicao: '5/Mês',
        vendas: null, rankable: false, status: 'sem_quantidade_avant' };
    async function collect(frames, detail = true) {
        let reads = 0, clock = 0;
        const opts = { url, expectedItem: detail ? { id: observed.id } : null, now: () => clock, wait: async ms => { clock += ms; },
            settleMs: 20, missingWaitMs: 40, pollMs: 10, browser: { navigate: async () => {}, getURL: () => url,
                executeJavaScript: async code => code.includes('/*pm:snapshot*/')
                    ? { url, atBottom: true, height: 100, anuncios: [frames[Math.min(reads++, frames.length - 1)]] } : {} } };
        return (detail ? collector.collectDetail(opts) : collector.collectFirstPage(opts));
    }
    for (const detail of [false, true]) {
        const result = await collect([observed, partial], detail);
        assert.equal(result.com_dados_avant, 1, 'a partial rendering must not erase a confirmed reading for the same seller');
        const [item] = result.anuncios;
        assert.deepEqual([item.vendas, item.media_vendas_mensal, item.data_criacao, item.vendas_limite_inferior], [188, 5, observed.data_criacao, '+100']);
    }
    for (const latest of [
        { ...partial, vendas_exibicao: '+100', vendas_limite_inferior: '+100' },
        { ...partial, media_mensal: null, media_vendas_mensal: null, media_vendas_mensal_exibicao: '' },
        { ...partial, media_mensal: 8, media_vendas_mensal: 8, media_vendas_mensal_exibicao: '8/Mês' },
        { ...partial, data_criacao: 'jan/2025 (aprox.)' },
        { ...partial, seller_id: '654321' },
        { ...partial, seller_confirmed: false, status: 'vendedor_nao_confirmado' },
        { ...partial, catalogo: true, status: 'catalogo_sem_evidencia_vendedor' },
    ]) {
        const result = await collect([observed, latest]);
        assert.equal(result.com_dados_avant, 0, 'an explicit replacement or changed seller must win over an earlier reading');
        assert.equal(result.anuncios[0].vendas, null);
    }
    const otherSeller = await collect([{ ...observed, avant_metrics_version: undefined },
        { ...partial, avant_metrics_version: undefined, seller_id: '654321' }]);
    assert.equal(otherSeller.anuncios[0].vendas_exibicao, undefined, 'legacy reads must not inherit fields from a different seller');
}

async function testDetailObservationHooks() {
    const url = 'https://produto.mercadolivre.com.br/MLB-1000000-fixture';
    const target = { id: 'MLB1000000', url, seller_id: '123456', seller_confirmed: true,
        vendas: 100, vendasFonte: 'avantpro_dom_estruturado', media_mensal: 5,
        media_mensal_fonte: 'avantpro_dom_estruturado', rankable: true, status: 'analisado' };
    const pending = { ...target, vendas: null, media_mensal: null, rankable: false, status: 'sem_quantidade_avant' };
    const conflict = { ...target, seller_id: '999999', seller_confirmed: false, rankable: false,
        status: 'vendedor_nao_confirmado', erro: 'Identidade divergente.' };
    const frames = [[{ ...target, id: 'MLB9999999', vendas: 999999 }, pending], [target], [conflict]];
    let clock = 0, reads = 0, navigationComplete = false;
    const events = [], observations = [];
    const browser = {
        getURL: () => url,
        navigate: async () => { events.push('navigate'); clock += 3500; },
        executeJavaScript: async code => {
            assert.equal(navigationComplete, true, 'nenhum script pode rodar antes do hook de navegacao concluida');
            if (code.includes('/*pm:snapshot*/')) {
                events.push('snapshot');
                const anuncios = frames[Math.min(reads++, frames.length - 1)];
                return { url, height: 100, atBottom: true, anuncios };
            }
            events.push(code.includes('/*pm:prepare*/') ? 'prepare' : 'control');
            return {};
        }
    };
    const result = await collector.collectDetail({ browser, url, expectedItem: { id: target.id }, now: () => clock,
        wait: async ms => { clock += ms; }, settleMs: 20, missingWaitMs: 40, pollMs: 10,
        onNavigationStart: async () => { await Promise.resolve(); events.push('start'); },
        onNavigationComplete: async () => { await Promise.resolve(); events.push('complete'); navigationComplete = true; },
        onPartial: async partial => { await Promise.resolve(); events.push('partial'); observations.push(JSON.parse(JSON.stringify(partial))); }
    });
    assert.deepEqual(events.slice(0, 6), ['start', 'navigate', 'complete', 'prepare', 'control', 'snapshot']);
    assert.ok(observations.length >= 3, 'cada snapshot observado deve produzir um parcial atualizado');
    assert.ok(observations.every(item => item.reason === 'partial' && item.primeira_pagina === false && item.total === 1));
    assert.ok(observations.every(item => item.anuncios[0].id === target.id), 'parcial aplica expectedItem antes do callback');
    assert.equal(observations[0].anuncios[0].rank, null);
    assert.equal(observations[1].anuncios[0].media_vendas_mensal, 5, 'parcial usa o resultado normalizado pelo ranking');
    assert.equal(observations[1].anuncios[0].rank, 1);
    assert.equal(observations[1].com_dados_avant, 1);
    const last = observations.at(-1);
    assert.equal(last.anuncios[0].status, 'vendedor_nao_confirmado');
    assert.equal(last.anuncios[0].rankable, false, 'identidade contraditoria substitui o parcial confirmado anterior');
    assert.equal(last.anuncios[0].rank, null);
    assert.equal(last.incompletos, 1);
    assert.equal(result.anuncios[0].rankable, false);
    assert.ok(last.elapsedMs < clock && last.elapsedMs < 3500, 'elapsed do coletor conta somente a etapa depois da navegacao');

    const noNavigation = fakeBrowser({ count: 1, lazy: false, delayed: false });
    let started = 0, completed = 0;
    await collector.collectDetail({ browser: noNavigation, now: noNavigation.now, wait: noNavigation.wait,
        settleMs: 20, pollMs: 10, onNavigationStart: () => { started += 1; }, onNavigationComplete: () => { completed += 1; } });
    assert.equal(started, 0, 'sem url nao inicia uma navegacao ficticia');
    assert.equal(completed, 1, 'sem url inicia o orcamento de coleta da pagina atual');

    for (const hook of ['onNavigationStart', 'onNavigationComplete', 'onPartial']) {
        const controller = new AbortController();
        let navigated = 0, executed = 0, waited = 0, published = 0;
        const cancellationBrowser = {
            getURL: () => url,
            navigate: async () => { navigated += 1; },
            executeJavaScript: async code => {
                executed += 1;
                return code.includes('/*pm:snapshot*/') ? { url, height: 100, atBottom: true, anuncios: [target] } : {};
            }
        };
        const hooks = { [hook]: async () => { published += 1; controller.abort(); } };
        await assert.rejects(collector.collectDetail({ browser: cancellationBrowser, url, signal: controller.signal,
            wait: async () => { waited += 1; }, ...hooks }), { name: 'AbortError' });
        assert.equal(published, 1);
        assert.equal(navigated, hook === 'onNavigationStart' ? 0 : 1);
        assert.equal(executed, hook === 'onPartial' ? 3 : 0, 'cancelamento no hook impede a proxima etapa');
        assert.equal(waited, 0, 'cancelamento no parcial impede espera ou clique subsequente');
    }

    for (const [frame, reason] of [[null, 'invalid_page_result'],
        [{ url, authRequired: true, anuncios: [target] }, 'ml_login_required'],
        [{ url, avantAuthRequired: true, anuncios: [target] }, 'avant_login_required'],
        [{ url: url + '-outra', anuncios: [target] }, 'page_changed']]) {
        let scan = 0;
        const invalidations = [];
        const rejectedBrowser = { getURL: () => url, executeJavaScript: async code => code.includes('/*pm:snapshot*/')
            ? scan++ === 0 ? { url, height: 100, atBottom: true, anuncios: [target] } : frame : {} };
        const rejected = await collector.collectDetail({ browser: rejectedBrowser,
            onPartial: partial => { invalidations.push(partial); }, wait: async () => {} });
        assert.equal(invalidations.length, 2, 'observacao confirmada e depois invalidada pelo proximo snapshot');
        assert.equal(invalidations[0].reason, 'partial');
        assert.equal(invalidations[0].com_dados_avant, 1);
        assert.equal(invalidations[1].reason, reason, 'caller recebe motivo que veta reutilizar observacao anterior');
        assert.equal(invalidations[1].authRequired, reason.endsWith('login_required'));
        assert.deepEqual(invalidations[1], rejected, 'invalidacao usa o mesmo resultado final de compatibilidade');
    }

    let blockedClock = 0;
    const blockedObservations = [];
    const blockedQueueBrowser = { getURL: () => url, executeJavaScript: async code => {
        if (code.includes('/*pm:snapshot*/')) return { url, height: 100, atBottom: true, anuncios: [pending] };
        return code.includes('/*pm:avant-click*/') ? { loginBlocked: true } : {};
    } };
    const queueLogin = await collector.collectDetail({ browser: blockedQueueBrowser, now: () => blockedClock,
        wait: async ms => { blockedClock += ms; }, settleMs: 20, pollMs: 10,
        onPartial: partial => { blockedObservations.push(partial); } });
    assert.equal(queueLogin.reason, 'avant_login_required');
    assert.equal(blockedObservations.at(-1).authRequired, true, 'login detectado pela fila tambem invalida observacoes anteriores');
    assert.equal(blockedObservations.at(-1).reason, 'avant_login_required');

    let catalogClock = 0, lastCatalog;
    const catalog = { ...target, catalogo: true, rankable: false, status: 'catalogo_sem_evidencia_vendedor',
        erro: 'O catalogo nao comprovou vendas deste vendedor.' };
    const catalogBrowser = { getURL: () => url, executeJavaScript: async code => code.includes('/*pm:snapshot*/')
        ? { url, height: 100, atBottom: true, anuncios: [catalog] } : {} };
    await collector.collectDetail({ browser: catalogBrowser, now: () => catalogClock, wait: async ms => { catalogClock += ms; },
        settleMs: 20, pollMs: 10, missingWaitMs: 40, onPartial: partial => { lastCatalog = partial; } });
    assert.equal(lastCatalog.anuncios[0].vendas, 100, 'parcial conserva valores observados do catalogo');
    assert.equal(lastCatalog.anuncios[0].media_vendas_mensal, 5);
    assert.equal(lastCatalog.anuncios[0].rankable, false, 'parcial nao afrouxa prova de vendedor no catalogo');
    assert.equal(lastCatalog.anuncios[0].rank, null);
    console.log('Pesquisa de Mercado: hooks de navegacao, parcial filtrado, conflito, catalogo e cancelamento OK');
}

function detailGeometryBrowser(options = {}) {
    let clock = 0, reads = 0, clicks = 0, nextScrolls = 0, firstClickAt = null, navigations = 0;
    const id = 'MLB1000000311';
    const url = 'https://www.mercadolivre.com.br/fixture/p/MLB9999999?wid=' + id;
    const item = { id, url, catalogo: !!options.catalogue, seller_id: '123456',
        seller_perfil_url: 'https://www.mercadolivre.com.br/perfil/FIXTURE', seller_confirmed: true,
        vendas: 100, media_mensal: 5, vendasFonte: 'avantpro_dom_estruturado',
        media_mensal_fonte: 'avantpro_dom_estruturado', data_criacao: '',
        rankable: !options.catalogue, status: options.catalogue ? 'catalogo_sem_evidencia_vendedor' : 'analisado',
        vendas_rotulo: options.catalogue ? 'vendidos' : 'vendas do anuncio', ...options.item };
    const browser = {
        now: () => clock,
        wait: async ms => { clock += ms; },
        getURL: () => url,
        async navigate() { navigations += 1; },
        async executeJavaScript(code) {
            if (code.includes('/*pm:snapshot*/')) {
                reads += 1;
                const height = options.height === 'steady' ? 1000
                    : options.height === 'after-five' && reads <= 5 ? 1000 : 1000 + reads % 2;
                const avantDetailLoading = !!options.panelLoading && clock < (options.completeAfterMs ?? Infinity);
                const dataAfterMs = options.dataAfterMs ?? options.completeAfterMs ?? (options.panelLoading ? Infinity : 0);
                const pending = clock < dataAfterMs || options.delayed && clicks === 0;
                const observed = pending ? { ...item, vendas: null, media_mensal: null,
                    rankable: false, status: 'sem_dados_avant' } : { ...item };
                return { url, height, atBottom: options.atBottom !== false, empty: !!options.empty,
                    avantDetailLoading, ...(avantDetailLoading ? { avantLoadingOffer: { id, url } } : {}),
                    anuncios: clock < (options.titleAfterMs || 0) ? [] : [observed] };
            }
            if (code.includes('/*pm:avant-click*/')) {
                if (firstClickAt === null) firstClickAt = clock;
                clicks += 1;
                return { clicked: options.delayed && clicks === 1 ? 1 : 0, eligiblePending: 0 };
            }
            if (code.includes('/*pm:scroll*/') && !code.includes('const y=0;')) nextScrolls += 1;
            return {};
        },
        get counts() { return { reads, clicks, nextScrolls, firstClickAt, navigations }; }
    };
    return { browser, item, url, id };
}

async function testDetailStabilityIgnoresWholePageGeometry() {
    for (const geometry of [
        { height: 'oscillating', atBottom: true },
        { height: 'steady', atBottom: false },
        { height: 'after-five', atBottom: true }
    ]) {
        for (const catalogue of [false, true]) {
            const { browser, id, url } = detailGeometryBrowser({ ...geometry, catalogue });
            const result = await collector.collectDetail({ browser, url, expectedItem: { id },
                now: browser.now, wait: browser.wait, timeoutMs: 30000, missingWaitMs: 15000 });
            assert.equal(result.reason, catalogue ? 'avant_data_incomplete' : 'complete',
                `${geometry.height}/${geometry.atBottom}/${catalogue}: page geometry cannot turn a stable detail into a timeout`);
            assert(result.elapsedMs < 30000, 'the detail finishes within its existing thirty second collection budget');
            assert.equal(result.anuncios.length, 1);
            assert.equal(result.anuncios[0].vendas, 100);
            assert.equal(result.anuncios[0].media_vendas_mensal, 5);
            assert.equal(result.anuncios[0].rankable, !catalogue, 'a final catalog observation still cannot become seller-specific proof');
            assert.equal(result.anuncios[0].rank, catalogue ? null : 1);
            assert.equal(browser.counts.nextScrolls, 0, 'a single-item detail never scrolls to materialize the entire page');
            if (catalogue) assert(result.elapsedMs >= 15000, 'an incomplete panel retains the bounded wait for missing seller proof');
        }
    }

    const delayed = detailGeometryBrowser({ height: 'oscillating', atBottom: false, delayed: true });
    const result = await collector.collectDetail({ browser: delayed.browser, url: delayed.url,
        expectedItem: { id: delayed.id }, now: delayed.browser.now, wait: delayed.browser.wait,
        timeoutMs: 30000, missingWaitMs: 15000 });
    assert.equal(result.reason, 'complete');
    assert(delayed.browser.counts.clicks >= 1, 'a delayed Avant panel is still triggered');
    assert(delayed.browser.counts.firstClickAt < 1500, 'the first detail click does not wait for page-bottom or page-height stability');
    assert.equal(delayed.browser.counts.nextScrolls, 0);
    assert.equal(result.anuncios[0].rankable, true);

    const misleadingEmpty = detailGeometryBrowser({ height: 'oscillating', atBottom: false,
        empty: true, completeAfterMs: 3000 });
    const recovered = await collector.collectDetail({ browser: misleadingEmpty.browser, url: misleadingEmpty.url,
        expectedItem: { id: misleadingEmpty.id }, now: misleadingEmpty.browser.now, wait: misleadingEmpty.browser.wait,
        timeoutMs: 30000, missingWaitMs: 15000 });
    assert.equal(recovered.reason, 'complete', 'unrelated empty-page text cannot end an individual detail before Avant data arrives');
    assert(recovered.elapsedMs >= 3000 && recovered.elapsedMs < 30000, 'the detail waits for the delayed panel within its existing budget');
    assert.equal(recovered.anuncios[0].vendas, 100);
    assert.equal(recovered.anuncios[0].media_vendas_mensal, 5);
    assert.equal(recovered.anuncios[0].rankable, true);
    console.log('Pesquisa de Mercado detail: dynamic height, no bottom, delayed panel and final catalog evidence OK');
}

async function testDetailPanelLoadingKeepsItsCollectionBudget() {
    for (const completeAfterMs of [18000, undefined]) {
        const fixture = detailGeometryBrowser({ panelLoading: true, completeAfterMs });
        const partials = [];
        const result = await collector.collectDetail({ browser: fixture.browser, url: fixture.url,
            expectedItem: { id: fixture.id }, now: fixture.browser.now, wait: fixture.browser.wait,
            timeoutMs: 30000, missingWaitMs: 15000, onPartial: partial => { partials.push(partial); } });
        assert(partials.some(partial => partial.avantPanelLoading && partial.elapsedMs >= 15000));
        assert.equal(fixture.browser.counts.clicks, 0, 'the collector does not click a panel that is already loading');
        if (completeAfterMs) {
            assert.equal(result.reason, 'complete');
            assert.equal(result.avantPanelLoading, undefined, 'finished values clear the loading marker');
            assert.deepEqual([result.anuncios[0].vendas, result.anuncios[0].media_vendas_mensal], [100, 5]);
        } else {
            assert.equal(result.reason, 'timeout');
            assert.equal(result.avantPanelLoading, true);
            assert.equal(result.anuncios[0].rankable, false);
            assert(result.elapsedMs >= 30000 && result.elapsedMs < 30500, 'the ordinary timeout bounds a stalled panel');
        }
    }
}

async function testDetailWaitsForTheExpectedAvantPanel() {
    const panelEndsAt = 180000, missingWaitMs = 15000, settleMs = 1500, pollMs = 500;
    const collect = (fixture, options = {}) => collector.collectDetail({ browser: fixture.browser, url: fixture.url,
        expectedItem: { id: fixture.id }, waitForLoadingPanel: true, timeoutMs: 30000,
        missingWaitMs, settleMs, pollMs, now: fixture.browser.now,
        wait: async ms => {
            await fixture.browser.wait(ms);
            assert(fixture.browser.now() <= panelEndsAt + 30000, 'a cleared panel must eventually finish');
        }, ...options });

    const ready = detailGeometryBrowser({ panelLoading: true, completeAfterMs: panelEndsAt, dataAfterMs: 0 });
    let readyWhileLoading = false;
    const complete = await collect(ready, { onPartial: partial => {
        if (partial.elapsedMs >= 120000 && partial.avantPanelLoading && partial.anuncios[0]?.rankable) readyWhileLoading = true;
    } });
    assert(readyWhileLoading, 'the loading state is reported even when provisional values can already rank');
    assert.equal(complete.reason, 'complete');
    assert(complete.elapsedMs >= panelEndsAt + settleMs && complete.elapsedMs < panelEndsAt + settleMs + 2 * pollMs);
    assert.equal(complete.avantPanelLoading, undefined);
    assert.deepEqual([complete.anuncios[0].vendas, complete.anuncios[0].media_vendas_mensal], [100, 5]);

    const earlyPanel = detailGeometryBrowser({ panelLoading: true, completeAfterMs: panelEndsAt, titleAfterMs: panelEndsAt });
    let waitingBeforeTitle = false;
    const afterTitle = await collect(earlyPanel, { onPartial: partial => {
        if (partial.elapsedMs > 30000 && !partial.anuncios.length && partial.avantLoadingOffer?.id === earlyPanel.id) waitingBeforeTitle = true;
    } });
    assert(waitingBeforeTitle, 'the exact offer can be waiting even before its product row exists');
    assert.equal(afterTitle.reason, 'complete');

    const missing = detailGeometryBrowser({ panelLoading: true, completeAfterMs: panelEndsAt, dataAfterMs: Infinity });
    const incomplete = await collect(missing);
    assert.equal(incomplete.reason, 'avant_data_incomplete');
    assert(incomplete.elapsedMs >= panelEndsAt + missingWaitMs && incomplete.elapsedMs < panelEndsAt + missingWaitMs + 2 * pollMs,
        'a panel that clears without data gets the full wait for missing metrics');
    assert.equal(incomplete.avantPanelLoading, undefined);
    assert.deepEqual([incomplete.anuncios[0].vendas, incomplete.anuncios[0].media_vendas_mensal, incomplete.anuncios[0].rankable],
        [null, null, false]);

    const stuck = detailGeometryBrowser({ panelLoading: true });
    const controller = new AbortController();
    await assert.rejects(collect(stuck, { signal: controller.signal, onPartial: partial => {
        if (partial.avantPanelLoading && partial.elapsedMs >= 120000) controller.abort();
    } }), { name: 'AbortError' });
    assert.equal(stuck.browser.now(), 120000, 'cancelling an active loader ends collection immediately');

    const other = detailGeometryBrowser({ panelLoading: true });
    const unmatched = await collect(other, { expectedItem: { id: 'MLB1000000312' }, onPartial: partial => {
        assert.equal(partial.avantPanelLoading, undefined, 'another offer cannot signal that the target is loading');
    } });
    assert.equal(unmatched.reason, 'no_listings_detected');
    assert.deepEqual(unmatched.anuncios, []);
    assert(unmatched.elapsedMs <= 30000, 'a loader on another offer cannot extend the ordinary deadline');
}

async function testResearchExcludesInternationalCardsBeforeAvant() {
    const shopUrl = 'https://lista.mercadolivre.com.br/_CustId_123456';
    const foreign = { id: 'MLB1000000313', url: 'https://produto.mercadolivre.com.br/MLB-1000000313-intl',
        internationalOffer: true, rankable: false };
    const local = { id: 'MLB1000000314', titulo: 'Produto importado com envio nacional', rankable: false };

    async function collect(rows, options = {}, countryId = '') {
        const url = options.detail ? foreign.url : shopUrl;
        const clicks = [], countryChecks = [];
        let elapsed = 0, snapshot = 0;
        const browser = {
            getURL: () => url,
            executeJavaScript: async code => code === 'snapshot' ? {
                url, readyState: 'complete', sellerId: '123456', atBottom: true, height: 600, anuncios: rows(snapshot++, clicks.length),
                ...(countryChecks.at(-1) && countryId ? { sellerCountryEvidence: { sellerId: '123456', countryId } } : {}),
                avantDetailLoading: options.detail === true
            } : { clicked: 0 }
        };
        const pageScripts = { prepareScript: () => 'prepare', scrollScript: () => 'scroll',
            snapshotScript: options => { countryChecks.push(options.checkSellerCountry); return 'snapshot'; },
            clickAvantScript: ({ pending }) => {
                clicks.push(pending.map(item => item.id));
                return 'click';
            } };
        const result = await collector.collectFirstPage({
            browser, pageScripts, excludeInternational: true, timeoutMs: 1000, settleMs: 20,
            now: () => elapsed, pollMs: 10, ...options,
            wait: async ms => { elapsed += ms; assert(elapsed <= 1000, 'an intentional exclusion must finish'); }
        });
        return { result, clicks, countryChecks };
    }

    const mixed = await collect((snapshot, clickCount) => [
        snapshot === 1 ? foreign : { ...foreign, internationalOffer: undefined },
        clickCount ? { ...local, ...panelItem } : local
    ]);
    assert.deepEqual(mixed.result.anuncios.map(item => item.id), [local.id]);
    assert.equal(mixed.result.internationalExcluded, 1);
    assert.equal(mixed.result.incomplete, false);
    assert(mixed.clicks.length > 0);
    assert(mixed.clicks.every(pending => pending.length === 1 && pending[0] === local.id));

    const foreignOnly = await collect(() => [foreign]);
    assert.deepEqual(foreignOnly.result.anuncios, []);
    assert.equal(foreignOnly.result.incomplete, false);
    assert.equal(foreignOnly.result.internationalExcluded, 1);
    assert.deepEqual(foreignOnly.clicks, []);

    const detail = await collect(() => [foreign], { detail: true, expectedItem: foreign,
        waitForLoadingPanel: true, waitForAvantData: true });
    assert.equal(detail.result.reason, 'international_offer');
    assert.equal(detail.result.incomplete, false);
    assert.deepEqual(detail.clicks, []);

    const excludeSeller = snapshot => snapshot.sellerCountryEvidence?.countryId === 'CN';
    const foreignSeller = await collect(() => [local], { detail: true, expectedItem: local, waitForAvantData: true, excludeSeller }, 'CN');
    assert.equal(foreignSeller.result.reason, 'international_seller');
    assert.deepEqual(foreignSeller.result.anuncios, []);
    assert.equal(foreignSeller.result.incomplete, false);
    assert.deepEqual(foreignSeller.clicks, [], 'a confirmed seller stops the collector before Avant interaction');
    const domestic = await collect((_snapshot, clicks) => [clicks ? { ...local, ...panelItem } : local], { excludeSeller }, 'BR');
    assert.equal(domestic.result.anuncios.length, 1);
    assert(domestic.clicks.length > 0);
    assert.deepEqual(domestic.countryChecks.filter(Boolean), [true], 'the native account document is checked once across Avant polls');
}

async function testDetailWaitsForAllThreeAvantFields() {
    const fixture = detailGeometryBrowser({ item: { ...panelItem, data_criacao: 'mar/2024 (aprox.)',
        media_mensal_rotulo: 'vendas mensais' } });
    const observed = fixture.item;
    const pendingTimes = [];
    const progressByTime = new Map();
    let firstProgress;
    const readyAt = 6100;
    const collect = (snapshotAt, onPartial, signal) => {
        let elapsed = 0;
        const browser = { getURL: () => fixture.url, navigate: async () => {},
            executeJavaScript: async code => code.includes('/*pm:snapshot*/')
                ? { url: fixture.url, atBottom: true, ...snapshotAt(elapsed) } : {} };
        return collector.collectDetail({ browser, url: fixture.url, expectedItem: { id: fixture.id, url: fixture.url },
            waitForLoadingPanel: true, waitForAvantData: true, timeoutMs: 1000, missingWaitMs: 300, settleMs: 200,
            now: () => elapsed, pollMs: 100, onPartial, signal, wait: async ms => {
                elapsed += ms;
                assert(elapsed <= readyAt + 1000, 'a complete panel or cancellation must end the wait');
            } });
    };
    const provisional = { ...observed, vendas: 25, media_mensal: 5 };
    const result = await collect(elapsed => {
        let row = observed;
        if (elapsed < 500) row = provisional;
        else if (elapsed < 2700) row = { id: fixture.id, url: fixture.url, rankable: false };
        else if (elapsed < 3700) row = provisional; // The old numbers are still cached while the widget rebuilds.
        else if (elapsed < 4200) row = { ...observed, avant_metrics_version: undefined };
        else if (elapsed < 4700) row = { ...observed, data_criacao: '' };
        else if (elapsed < 5200) row = { ...observed, media_mensal: null, rankable: false };
        const differentOffer = { ...observed, id: 'MLB1000000312' };
        if (elapsed >= 500 && elapsed < 1200) return { anuncios: [differentOffer], avantDetailLoading: true, avantDetailMissingFields: ['vendas'] };
        let missing = null;
        if (elapsed >= 2700 && elapsed < 3700) missing = ['vendas', 'data_criacao'];
        if (elapsed >= 4200 && elapsed < 4700) missing = ['data_criacao'];
        if (elapsed >= 4700 && elapsed < 5200) missing = ['media_mensal'];
        if (elapsed >= 5200) missing = [];
        return { anuncios: [row, differentOffer], avantDetailMissingFields: missing, avantDetailDataRead: elapsed < 500 || elapsed >= 3700,
            avantDetailLoading: elapsed < 500 || elapsed >= 5200 && elapsed < readyAt };
    }, partial => {
        firstProgress ||= partial.avantDetailProgress;
        progressByTime.set(partial.elapsedMs, partial.avantDetailProgress);
        if (partial.avantDataPending) pendingTimes.push(partial.elapsedMs);
        assert(partial.anuncios.every(item => item.id === fixture.id), 'a neighboring offer cannot supply the metrics');
    });
    for (const elapsed of [1200, 2500, 3100, 4000, 4500, 5000]) {
        assert(pendingTimes.includes(elapsed), 'waiting for Avant data must be reported at ' + elapsed + ' ms');
    }
    assert(result.elapsedMs >= readyAt, 'wait for the loader to clear even after the last required field appears');
    assert.deepEqual(firstProgress, { phase: 'checking_offer', missingFields: [] }, 'before the first observation the panel state is unknown');
    for (const [at, phase, missingFields] of [
        [800, 'checking_offer', []], [2000, 'waiting_panel', []],
        [3100, 'missing_fields', ['vendas', 'data_criacao']], [4500, 'missing_fields', ['data_criacao']],
        [5000, 'missing_fields', ['media_mensal']], [5500, 'loading', []], [readyAt, 'confirming', []]
    ]) assert.deepEqual(progressByTime.get(at), { phase, missingFields }, 'only current observations of the expected offer at ' + at);
    assert.equal(result.reason, 'complete');
    assert(!result.avantDataPending);
    assert.deepEqual([result.anuncios[0].vendas, result.anuncios[0].data_criacao, result.anuncios[0].media_vendas_mensal],
        [188, 'mar/2024 (aprox.)', 8]);

    const controller = new AbortController();
    const missingSales = { ...observed, vendas: null, vendas_limite_inferior: '', vendas_exibicao: '', rankable: false };
    await assert.rejects(collect(() => ({ anuncios: [missingSales] }), partial => {
        if (partial.elapsedMs >= 1800 && partial.avantDataPending) controller.abort();
    }, controller.signal), { name: 'AbortError' });

    const catalog = { ...missingSales, catalogo: true, status: 'catalogo_sem_evidencia_vendedor',
        vendas_limite_inferior: '+100', vendas_exibicao: '+100' };
    const lowerBound = await collect(() => ({ anuncios: [catalog] }));
    assert.equal(lowerBound.reason, 'avant_data_incomplete', 'the displayed lower bound completes observation without attribution');
    assert(!lowerBound.avantDataPending);
    assert.deepEqual([lowerBound.anuncios[0].vendas, lowerBound.anuncios[0].vendas_limite_inferior,
        lowerBound.anuncios[0].rankable, lowerBound.anuncios[0].rank], [null, '+100', false, null]);
}

async function testDetailBrowserMethodsWhileAvantLoads() {
    for (const optIn of [true, false]) {
        const fixture = detailGeometryBrowser({ panelLoading: true, completeAfterMs: 3000 });
        const browser = fixture.browser, execute = browser.executeJavaScript.bind(browser);
        const reads = [], actions = [], navigations = [];
        browser.navigate = async (...args) => { navigations.push(args); };
        const read = async (method, code) => {
            const value = await execute(code);
            if (code.includes('/*pm:snapshot*/')) reads.push({ method, loading: value.avantDetailLoading });
            else actions.push(method);
            return value;
        };
        browser.executeJavaScript = code => read('default', code);
        browser.readLoadingPanel = code => read('loadingPanel', code);
        const signal = new AbortController().signal;
        const result = await collector.collectDetail({ browser, url: fixture.url, expectedItem: { id: fixture.id }, signal,
            ...(optIn ? { waitForLoadingPanel: true } : {}), now: browser.now, wait: browser.wait, pollMs: 500, settleMs: 1500 });
        assert.equal(result.reason, 'complete');
        assert.deepEqual(navigations, [optIn ? [fixture.url, signal, { waitForAvantPanel: true }] : [fixture.url, signal]]);
        assert.deepEqual([...new Set(actions)], ['default'], 'normal page actions keep the standard JavaScript reader');
        assert.deepEqual(reads[0], { method: 'default', loading: true }, 'the first panel observation uses the standard reader');
        assert(reads.some(entry => !entry.loading), 'both flows observed the loader clearing');
        for (let index = 1; index < reads.length; index++) {
            assert.equal(reads[index].method, optIn && reads[index - 1].loading ? 'loadingPanel' : 'default',
                'the dedicated reader is used only after a confirmed loading observation in the opted-in flow');
        }
        assert.deepEqual(reads.at(-1), { method: 'default', loading: false }, 'stable values return to the standard reader');
    }
}

async function testStableCatalogDetailDoesNotScheduleThreeVisits(differentSeller = false, deniedWhileReading = false) {
    const { PesquisaMercadoRunner } = require('../electron_app/main/modules/pesquisa-mercado-runner');
    const fixture = detailGeometryBrowser({ height: 'oscillating', atBottom: false, catalogue: true,
        item: { avant_metrics_version: 3, data_criacao: 'mar/2024 (aprox.)',
            dataCriacaoFonte: 'avantpro_dom_estruturado', media_mensal_rotulo: 'vendas mensais' } });
    const seller = { key: 'id:123456', id: '123456', nome: 'Fixture Seller',
        perfilUrl: 'https://www.mercadolivre.com.br/perfil/FIXTURE' };
    if (differentSeller) {
        const execute = fixture.browser.executeJavaScript.bind(fixture.browser);
        fixture.browser.executeJavaScript = async code => code.includes('/*pm:snapshot*/')
            ? { url: fixture.url, readyState: 'complete', avantDetailDataRead: false, anuncios: [],
                avantDetailSellerMismatch: { itemId: fixture.id, sellerId: '888888' } } : execute(code);
    }
    if (deniedWhileReading) fixture.browser.getNavigationStatus = () => ({
        statusCode: fixture.browser.now() >= 1000 ? 403 : 200, url: fixture.url
    });
    const waits = [];
    let runner;
    const clockedCollector = { ...collector, collectDetail: options => collector.collectDetail({ ...options, now: fixture.browser.now }) };
    runner = new PesquisaMercadoRunner({ browser: fixture.browser, collector: clockedCollector, pageScripts: scripts,
        wait: async ms => { waits.push(ms); await fixture.browser.wait(ms); },
        api: async (_method, _route, body) => ({ job: { ...runner.job,
            status: body?.status || runner.job.status, revision: runner.job.revision + 1 } }) });
    runner.job = { id: 'fixture-stable-detail', status: 'running', revision: 0, generation: 0,
        counters: { categories: 0, pages: 0, sellers: 0, ads: 0, pending: 0 } };
    runner.checkpoint = { progress: {}, incompleteCategories: [] };
    runner.controller = new AbortController();
    // This integration isolates collection and retry policy from category navigation.
    runner.read = async () => ({});
    const consultation = runner.complementSellerListings(seller,
        { anuncios: [fixture.item], reason: 'avant_data_incomplete', incomplete: true },
        'https://lista.mercadolivre.com.br/_CustId_123456');
    if (deniedWhileReading) {
        await assert.rejects(consultation, error => error.code === 'marketplace_http_403');
        assert.deepEqual(runner.detailRetryState().blocked, {});
        return;
    }
    const result = await consultation;
    assert.equal(fixture.browser.counts.navigations, 1, 'the real collector supplies a final catalog result after one individual visit');
    assert(!waits.includes(5000) && !waits.includes(15000), 'a final structural proof failure does not enter retry backoff');
    assert.equal(result.reason, 'avant_data_incomplete');
    assert.equal(result.anuncios[0].vendas, null, 'aggregate catalog sales do not belong to the selected offer');
    assert.equal(result.anuncios[0].media_vendas_mensal, null);
    assert.equal(result.anuncios[0].rankable, false, 'preventing repeated visits does not relax catalog provenance');
    assert.equal(result.anuncios[0].rank, null);
    if (differentSeller) {
        assert.match(result.anuncios[0].erro, /diferente do vendedor pesquisado/);
        assert.equal(runner.detailRetryState().blocked[runner.detailRetryKey(seller, fixture.item)], 'seller_not_confirmed');
    }
}

async function testDetailWaitsForStableSellerMismatch() {
    const id = 'MLB1000000311', url = 'https://www.mercadolivre.com.br/catalogo/p/MLB9999999?wid=' + id;
    const proof = { itemId: id, sellerId: '888888' };
    async function collect(observations) {
        let reads = 0, clock = 0;
        const browser = { getURL: () => url, executeJavaScript: async code => {
            if (!code.includes('/*pm:snapshot*/')) return {};
            assert(reads < observations.length, 'the last observation should end collection');
            return { url, readyState: 'complete', anuncios: [], ...observations[reads++] };
        } };
        return collector.collectDetail({ browser, seller: { id: '123456' }, expectedItem: { id, url }, waitForLoadingPanel: true,
            waitForAvantData: true, now: () => clock, wait: async ms => { clock += ms; }, pollMs: 50, settleMs: 100 });
    }
    const other = { avantDetailSellerMismatch: proof };
    for (const interruption of [
        {}, { avantDetailSellerMismatch: { ...proof, sellerId: '777777' } },
        { avantDetailSellerMismatch: { ...proof, itemId: 'MLB2000000331' } },
        { ...other, avantDetailLoading: true }, { ...other, seller_identity_conflict: true }
    ]) {
        const result = await collect([other, other, interruption, other, other, other]);
        assert.equal(result.reason, 'confirmed_seller_mismatch');
        assert.equal(result.elapsedMs, 250, 'a different, absent or unsettled observation resets the stability window');
        assert.equal(result.avantDataLoaded, false);
        assert.deepEqual(result.anuncios, []);
    }
    const login = await collect([other, other, { ...other, avantAuthRequired: true }]);
    assert.equal(login.reason, 'avant_login_required');
    const changed = await collect([other, other, { ...other, avantDetailIdentityConflict: true }]);
    assert.equal(changed.reason, 'offer_identity_mismatch');
}

async function run() {
    await testPartialAvantObservations();
    await testDetailObservationHooks();
    await testDetailStabilityIgnoresWholePageGeometry();
    await testDetailPanelLoadingKeepsItsCollectionBudget();
    await testDetailWaitsForTheExpectedAvantPanel();
    await testDetailWaitsForAllThreeAvantFields();
    await testResearchExcludesInternationalCardsBeforeAvant();
    await testDetailBrowserMethodsWhileAvantLoads();
    await testStableCatalogDetailDoesNotScheduleThreeVisits();
    await testStableCatalogDetailDoesNotScheduleThreeVisits(true);
    await testStableCatalogDetailDoesNotScheduleThreeVisits(true, true);
    await testDetailWaitsForStableSellerMismatch();
    const fake = fakeBrowser();
    let updates = 0;
    const result = await collector.collectFirstPage({ browser: fake, now: fake.now, wait: fake.wait, settleMs: 20, pollMs: 10, onProgress: () => { updates += 1; } });
    assert.equal(result.anuncios.length, 121, 'todos os cards da primeira pagina, inclusive apos lazy loading');
    assert.equal(result.incomplete, false);
    assert.equal(result.reason, 'complete');
    assert.equal(result.anuncios[0].media_vendas_mensal, 4);
    assert.equal(result.anuncios[120].rank, 121);
    assert.ok(updates > 2, 'dados atrasados do Avant precisam ser aguardados');
    const slow = slowAvantLazyBrowser();
    const partial = await collector.collectFirstPage({ browser: slow, now: slow.now, wait: slow.wait, timeoutMs: 180000 });
    assert.equal(slow.firstClickVisible, 121, 'toda a primeira pagina deve estar materializada antes do primeiro clique Avant');
    assert.equal(partial.anuncios.length, 121, 'cliques de 4,5 segundos nao podem impedir a descoberta dos 121 cards lazy');
    assert.equal(partial.reason, 'timeout');
    assert.equal(partial.incomplete, true);
    assert.ok(partial.com_dados_avant > 0 && partial.incompletos > 0, 'prazo preserva tanto dados obtidos quanto cards pendentes');
    assert.ok(partial.anuncios.filter(item => !item.rankable).every(item => item.rank === null), 'pendentes nao recebem posicao no ranking');
    const absent = fakeBrowser({ count: 3, lazy: false, absent: true });
    const incomplete = await collector.collectFirstPage({ browser: absent, now: absent.now, wait: absent.wait, settleMs: 20, missingWaitMs: 40, pollMs: 10 });
    assert.equal(incomplete.reason, 'avant_data_incomplete');
    assert.equal(incomplete.incomplete, true);
    assert.ok(incomplete.anuncios.every(item => !item.rankable));
    const login = fakeBrowser({ login: true });
    assert.equal((await collector.collectFirstPage({ browser: login, now: login.now, wait: login.wait })).authRequired, true);
    const changed = fakeBrowser({ changed: true });
    assert.equal((await collector.collectFirstPage({ browser: changed, now: changed.now, wait: changed.wait })).reason, 'page_changed');
    const wrongItem = fakeBrowser({ count: 1, lazy: false, delayed: false });
    const wrongDetail = await collector.collectDetail({ browser: wrongItem, expectedItem: { id: 'MLB9999999' }, now: wrongItem.now, wait: wrongItem.wait, settleMs: 20, missingWaitMs: 40, pollMs: 10 });
    assert.equal(wrongDetail.anuncios.length, 0, 'complemento nao aceita dados de outro anuncio');
    const abortAfterNavigation = new AbortController();
    let afterNavigationReads = 0;
    await assert.rejects(collector.collectDetail({ browser: {
        navigate: async () => abortAfterNavigation.abort(),
        getURL: () => 'https://produto.mercadolivre.com.br/MLB-1000000-fixture',
        executeJavaScript: async () => { afterNavigationReads += 1; return {}; }
    }, url: 'https://produto.mercadolivre.com.br/MLB-1000000-fixture', signal: abortAfterNavigation.signal }), { name: 'AbortError' });
    assert.equal(afterNavigationReads, 0, 'cancelamento durante navigate impede scripts de complemento');
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(collector.collectFirstPage({ browser: fakeBrowser(), signal: abort.signal }), { name: 'AbortError' });
    for (const code of [scripts.discoveryScript(), scripts.snapshotScript({ seller: { id: '123456' } }), scripts.clickAvantScript(), scripts.prepareScript()]) new Function('return ' + code);
    console.log('Pesquisa de Mercado: ranking compartilhado, 121 cards, lazy load, dados atrasados, login e cancelamento OK');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
