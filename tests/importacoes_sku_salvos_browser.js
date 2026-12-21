'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const root = path.resolve(process.env.JK_SKU_TEST_SOURCE_ROOT || path.join(__dirname, '..'));
const origin = 'http://127.0.0.1:8137';
const canonicalKey = 'importacoes:GET:/api/medias-compras/listas-pedidos/A';

function gate() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function lista(id = 'A', quantidade = 2) {
    return {
        id, nome_lista: 'Pedido ' + id, loja: 'Loja ' + id, store_id: 'store-' + id, dolar_hoje: 5,
        itens: [{
            SKU: '001', Quantidade: quantidade, 'Valor unidade': 10, 'Valor total': quantidade * 10,
            'M3 individual': 0.1, Produto: 'Produto salvo ' + id, NCM: '00000001',
            Link: 'https://produto.test/' + id, II: 10, IPI: 5, PIS: 2, COFINS: 3,
            'ST Minas': 'Não', 'ST Paraíba': 'Não', analise_simulacao_importacao_sku: { margens: {} },
        }],
    };
}

function completo(id = 'A', quantidade = 9, overrides = {}) {
    return { lista: lista(id, quantidade), _cache: {
        estado: 'ready', stale: false, atualizando: false, completo: true, retry_after_ms: 0, ...overrides,
    } };
}

function detalheCompacto(id = 'A', somenteSalvos = false, overrides = {}) {
    const { itens: [item], ...order } = lista(id, somenteSalvos ? 2 : 9);
    return {
        success: true, lista: { ...order, analise_concorrentes_fontes_versao: 7 }, item,
        rateio: { total_usd: item['Valor total'], total_m3: item.Quantidade * .1,
            m3_completo: true, valor_por_m3: 100 },
        cadastro: somenteSalvos ? null : { store_id: order.store_id, sku: '001', nome: 'Cadastro ' + id,
            ncm: '00000001', 'M3 individual': .1, custo: '11.25' },
        fiscal: null, fiscal_pronto: !somenteSalvos, revisao: 'custos-' + id,
        revisao_fontes_custo: id.toLowerCase().repeat(64),
        anuncios_identidade: { seller_id: 'seller-store-' + id, site_id: 'MLB', fontes_versao: 7 }, ...overrides,
    };
}

function aguardando() {
    return { status: 202, body: { success: true, dados: null, _cache: {
        estado: 'waiting', stale: true, atualizando: true, completo: false, retry_after_ms: 1000,
    } } };
}

function fontesFinanceiras(id = 'A') {
    return {
        anuncios_versao: 2,
        anuncios_loja_store_id: 'store-' + id, anuncios_loja_nome: 'Loja ' + id,
        anuncios_loja_seller_id: 'seller-store-' + id, anuncios_loja_site_id: 'MLB', fontes_versao: 7,
        consultado_em_ms: Date.now(),
        anuncios_loja_fonte: 'loja_lista_sku',
        concorrentes: { concorrente_1: 'https://produto.mercadolivre.com.br/MLB-1234567890' },
        concorrentes_valores: { concorrente_1: id === 'A' ? 'R$ 200,00' : 'R$ 250,00' },
        concorrentes_mlb: { concorrente_1: id === 'A'
            ? 'https://produto.mercadolivre.com.br/MLB-9876543210'
            : 'https://produto.mercadolivre.com.br/MLB-8765432109' },
        concorrentes_preco: { concorrente_1: id === 'A' ? 'R$ 300,00' : 'R$ 350,00' },
    };
}

function margemSimulada(custo, preco) {
    return ((preco - custo - preco * .1 - preco * .15 - 8) * 100) / preco;
}

function respostaFinanceira(payload, margemPropria = null, storeId = 'store-A') {
    const dados = preco => ({
        preco_venda: preco, item_id_loja: payload.anuncios_loja.concorrente_1, financeiro_exato: true,
        variation_id: payload.variacoes_anuncios_loja?.concorrente_1 || null,
        loja: 'Loja ' + storeId.slice(-1), store_id: storeId, seller_id: 'seller-' + storeId, site_id: 'MLB',
        fonte_custo: payload.fonte_custo, custo_unitario: payload.custo_unitario,
        imposto_valor: preco * .1, tarifa_ml: preco * .15, frete_ml: 8,
        valor_liquido: preco - payload.custo_unitario - preco * .1 - preco * .15 - 8,
        margem_percentual: margemSimulada(payload.custo_unitario, preco),
    });
    return { analise_concorrentes: {
        fonte_custo: payload.fonte_custo, custo_unitario: payload.custo_unitario, store_id: storeId,
        fontes_versao: payload.fontes_versao,
        revisao_fontes_custo: payload.revisao_fontes_custo, assinatura_calculo: payload.assinatura_calculo,
        margens: { concorrente_1: dados(payload.precos_concorrentes.concorrente_1) },
        margens_anuncios_loja: { concorrente_1: { ...dados(payload.precos_anuncios_loja.concorrente_1),
            ...(margemPropria === null ? {} : { margem_percentual: margemPropria }) } },
    } };
}

function opcoesFinanceiras(overrides = {}) {
    return {
        holdPrices: true,
        complement: ({ pathname, url }) => pathname === '/api/medias-compras/concorrentes-links'
            ? fontesFinanceiras(url.searchParams.get('lista_id')) : undefined,
        patch: ({ payload, pathname }) => respostaFinanceira(payload, null, pathname.includes('/B/') ? 'store-B' : 'store-A'),
        ...overrides,
    };
}

async function aguardarMargens(env) {
    await env.page.waitForFunction(() => {
        const custo = ultimoValorUnitarioProduto;
        const margem = preco => ((preco - custo - preco * .1 - preco * .15 - 8) * 100) / preco;
        const propria = getNumber(document.getElementById('vMlb1').textContent);
        const mercado = getNumber(document.getElementById('vConcorrente1').textContent);
        return custo !== null && document.getElementById('cacheSkuStatus').textContent === 'Dados atualizados.'
            && document.getElementById('vMargemMlb1').textContent === 'Margem: ' + fmtPct(margem(propria))
            && document.getElementById('vMargemConcorrente1').textContent === 'Margem: ' + fmtPct(margem(mercado));
    });
}

async function aguardarMargensCompactas(env) {
    await env.page.waitForFunction(() => contextoDetalheSku?.compactoConfirmado
        && contextoDetalheSku?.consultaOfertasCompactas?.financeiroCompleto
        && /^Margem: .+%/.test(document.getElementById('vMargemMlb1').textContent)
        && /^Margem: .+%/.test(document.getElementById('vMargemConcorrente1').textContent));
}

async function waitUntil(predicate, message) {
    for (let attempt = 0; attempt < 500; attempt++) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(message || 'Condição da fixture não atingida.');
}

async function environment(browser, options = {}) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const state = {
        calls: [], complements: [], patches: [], previas: [], errors: [], pending: [],
        backgroundById: {}, phase: 'waiting',
    };
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => state.errors.push(error.message));
    await context.addInitScript(({ testOrigin, fastRequestTimeout, ignoreBackgroundAbort, holdPrices }) => {
        if (location.origin !== testOrigin) return;
        if (!localStorage.getItem('user_data')) {
            localStorage.setItem('user_data', JSON.stringify({ client_id: 'tenant-A', username: 'tester' }));
            localStorage.setItem('permissions', JSON.stringify({ medias_compras: true, vendas: true }));
            localStorage.setItem('access_token', 'synthetic');
        }
        if (ignoreBackgroundAbort) {
            const originalFetch = window.fetch.bind(window);
            window.fetch = (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input.url, location.href);
                if (url.pathname.endsWith('/listas-pedidos/A') && url.searchParams.get('cache_mode') === 'stale') {
                    // Reproduce a response that wins the race with cancellation.
                    const { signal: _signal, ...request } = init || {};
                    return originalFetch(input, request);
                }
                return originalFetch(input, init);
            };
        }
        if (holdPrices) {
            window.fixturePrices = [];
            window.releasePrices = count => window.fixturePrices.splice(0, count ?? window.fixturePrices.length)
                .forEach(item => item.resolve({ price: 999, original_price: 1000 }));
            window.electronAPI = { getMlBrowserItemInfo: (itemId, url) => new Promise(resolve => {
                window.fixturePrices.push({ itemId, url, resolve });
            }) };
        }
        const original = window.setTimeout.bind(window);
        // Keep the timeout tests fast without racing the ordinary intercepted requests.
        window.setTimeout = (callback, delay, ...args) => original(callback,
            fastRequestTimeout && [5000, 20000, 120000].includes(delay) ? 500 : [1000, 2000].includes(delay) ? 25 : delay, ...args);
    }, { testOrigin: origin, fastRequestTimeout: Boolean(options.fastRequestTimeout),
        ignoreBackgroundAbort: Boolean(options.ignoreBackgroundAbort), holdPrices: Boolean(options.holdPrices) });
    const json = (route, result) => route.fulfill({
        status: result?.status || 200, contentType: 'application/json',
        body: JSON.stringify(result?.body ?? result),
    }).catch(() => {});
    await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        const pathname = url.pathname;
        try {
            if (url.hostname === 'economia.awesomeapi.com.br') return json(route, { USDBRL: { bid: '5', timestamp: '1' } });
            if (url.hostname === 'fonts.googleapis.com') return route.fulfill({ contentType: 'text/css', body: '' });
            assert.strictEqual(url.origin, origin, 'Nenhuma requisição pode sair das fixtures.');
            if (pathname === '/seed.html') return route.fulfill({
                contentType: 'text/html', body: '<!doctype html><script src="/cache-persistente.js"></script>',
            });
            if (pathname.startsWith('/medias_compras/')) return route.fulfill({
                status: 200, contentType: 'application/javascript',
                body: fs.readFileSync(path.join(root, 'static', pathname.slice(1))) });
            if (pathname === '/importacoes_sku.html' || pathname === '/cache-persistente.js') return route.fulfill({
                contentType: pathname.endsWith('.html') ? 'text/html' : 'application/javascript',
                body: fs.readFileSync(path.join(root, 'static', pathname.slice(1))),
            });
            if (pathname === '/auth.js') return route.fulfill({
                contentType: 'application/javascript',
                body: 'window.verificarSessao=()=>true;window.obterAuthHeaders=()=>({Authorization:"Bearer synthetic"});',
            });
            const skuRoute = pathname.match(/^\/api\/medias-compras\/listas-pedidos\/([AB])\/skus\/001$/);
            if (skuRoute) {
                if (!options.compact) return json(route, { status: 404, body: { detail: 'Not Found' } });
                const id = skuRoute[1];
                if (url.searchParams.get('validar_margem') === 'true') {
                    if (!options.validarMargem) return json(route, { status: 404, body: { detail: 'Not Found' } });
                    state.calls.push({ id, kind: 'compact-validation', method: route.request().method() });
                    return json(route, await options.validarMargem({ id, state }));
                }
                const saved = url.searchParams.get('somente_salvos') === 'true';
                state.calls.push({ id, kind: saved ? 'compact-saved' : 'compact', method: route.request().method() });
                const result = typeof options.compact === 'function'
                    ? await options.compact({ id, saved, state, page }) : detalheCompacto(id, saved);
                return json(route, result);
            }
            const match = pathname.match(/^\/api\/medias-compras\/listas-pedidos\/([AB])$/);
            if (match) {
                const id = match[1];
                if (options.editarPreco && route.request().method() === 'PUT') {
                    return json(route, await options.editarPreco(id, route.request().postDataJSON()));
                }
                const kind = url.searchParams.get('somente_salvos') === 'true' ? 'saved'
                    : url.searchParams.get('cache_mode') === 'stale' ? 'background' : 'blocking';
                const call = { id, kind, method: route.request().method() };
                state.calls.push(call);
                assert.strictEqual(call.method, 'GET');
                if (kind === 'blocking') return json(route, { status: 500, body: { detail: 'GET pesado sem query proibido nesta regressão' } });
                if (kind === 'background') state.backgroundById[id] = (state.backgroundById[id] || 0) + 1;
                const handler = options[kind];
                const result = handler ? await handler({ id, state, index: state.backgroundById[id], page })
                    : kind === 'saved' ? { lista: lista(id) } : completo(id);
                return json(route, result);
            }
            const base = pathname.match(/^\/api\/medias-compras\/listas-pedidos\/([AB])\/base-custos$/);
            if (base && !options.versionedCosts) return json(route, { status: 404, body: { detail: 'Legacy fixture' } });
            if (base) return json(route, { lista: { id: base[1], store_id: 'store-' + base[1] },
                revisao: base[1].toLowerCase().repeat(64), revisoes_sku: { '001': base[1].toLowerCase().repeat(64) } });
            if (pathname.endsWith('/analise-concorrentes/previa')) {
                assert.strictEqual(route.request().method(), 'POST');
                const payload = route.request().postDataJSON();
                assert.deepStrictEqual(payload.precos_concorrentes, {});
                state.previas.push(payload);
                const resposta = respostaFinanceira(payload, null, pathname.includes('/B/') ? 'store-B' : 'store-A');
                resposta.analise_concorrentes.margens = {};
                return json(route, resposta);
            }
            if (pathname.endsWith('/analise-concorrentes')) {
                assert.strictEqual(route.request().method(), 'PATCH');
                const call = { pathname, payload: route.request().postDataJSON() };
                assert.strictEqual(call.payload.fonte_custo, 'simulacao_importacao_sku');
                assert(Number.isFinite(call.payload.custo_unitario) && call.payload.custo_unitario > 0,
                    'A simulação exige o custo unitário válido do painel.');
                state.patches.push(call);
                if (options.patch) return json(route, await options.patch({ ...call, state }));
                return json(route, { analise_concorrentes: {
                    fonte_custo: call.payload.fonte_custo, custo_unitario: call.payload.custo_unitario,
                    revisao_fontes_custo: call.payload.revisao_fontes_custo, assinatura_calculo: call.payload.assinatura_calculo,
                    store_id: pathname.includes('/B/') ? 'store-B' : 'store-A',
                    margens: {}, margens_anuncios_loja: {},
                } });
            }
            if (pathname.startsWith('/api/')) {
                const costs = pathname.match(/^\/api\/cadastro\/lojas\/(store-[AB])\/produtos$/);
                if (costs && url.searchParams.get('view') === 'costs') {
                    if (url.searchParams.get('somente_revisao') === 'true') return json(route,
                        { store_id: costs[1], revisao: 'cadastro-' + costs[1] });
                    return route.fulfill({ status: 200, contentType: 'application/json',
                        headers: { 'X-JK-Custos-Revisao': 'cadastro-' + costs[1] },
                        body: JSON.stringify([{ store_id: costs[1], sku: '001', custo: options.compact ? '11.25' : '999' }]) });
                }
                if (url.searchParams.get('somente_proprios') === 'true' && !options.proprios) {
                    return json(route, { status: 404, body: { detail: 'Not Found' } });
                }
                state.complements.push(pathname);
                if (pathname === '/api/medias-compras/concorrentes-links') {
                    assert.strictEqual(url.searchParams.get('anuncios_da_lista'), 'true',
                        'A tela pede anúncios exclusivamente da loja da lista.');
                }
                if (options.complement) {
                    const custom = await options.complement({ pathname, state, url });
                    if (custom !== undefined) return json(route, custom);
                }
                const product = pathname.match(/^\/api\/cadastro\/lojas\/(store-[AB])\/produtos\/001$/);
                if (product) return json(route, { produto: {
                    store_id: product[1], sku: '001', nome: 'Cadastro ' + product[1],
                    ncm: '00000002', 'M3 individual': 0.1, custo: '999', imposto: '10',
                } });
                if (/^\/api\/cadastro\/lojas\/store-[AB]\/produtos$/.test(pathname)) return json(route, []);
                if (pathname === '/api/impostos/produtos') return json(route, { produtos: [] });
                if (pathname === '/api/medias-compras/concorrentes-links') return json(route, {
                    anuncios_loja_store_id: 'store-' + url.searchParams.get('lista_id'),
                    anuncios_loja_nome: 'Loja ' + url.searchParams.get('lista_id'), anuncios_loja_fonte: 'loja_lista_sku',
                    concorrentes: {}, concorrentes_mlb: {}, concorrentes_preco: {},
                    concorrentes_valores: { concorrente_1: 'R$ 200,00' },
                });
                throw new Error('Endpoint fora da fixture: ' + pathname);
            }
            return route.fulfill({ contentType: 'application/javascript', body: '' });
        } catch (error) {
            state.errors.push(error.message);
            return route.abort().catch(() => {});
        }
    });
    return {
        page, context, state,
        async close() {
            state.pending.forEach(item => item.resolve());
            await context.close();
        },
    };
}

async function open(env, id = 'A') {
    await env.page.goto(origin + '/importacoes_sku.html?lista_id=' + id + '&sku=001');
}

async function visibleSaved(env, quantity = '2') {
    await env.page.waitForFunction(expected =>
        document.getElementById('vSku').textContent === '001'
        && document.getElementById('vQtd').textContent === expected, quantity);
}

async function seed(env, full = false, snapshotVersion = 3) {
    await env.page.goto(origin + '/seed.html');
    await env.page.evaluate(async ({ data, full, key, snapshotVersion }) => {
        const options = { tags: ['importacoes', 'vendas'] };
        const ok = await JKCachePersistente.salvar(key, { lista: data }, options);
        if (!ok) throw new Error('A fixture não conseguiu salvar o cache canônico.');
        if (!full) return;
        const snapshot = {
            versao: snapshotVersion, anunciosDaLista: snapshotVersion >= 2,
            lista: data, cadastro: { tituloPt: 'Cadastro salvo', ncm: '00000001', m3Individual: 0.1 },
            mapaM3: [['001', 0.1]], impostos: [], cotacao: 5, custoPendente: false,
            concorrentes: { links: {}, valores: { concorrente_1: 'R$ 200,00' }, mlb: {}, preco: {},
                storeId: 'store-A', lojaNome: 'Loja A', fonte: 'loja_lista_sku' },
            precosOfertas: {},
        };
        if (!await JKCachePersistente.salvar('importacoes:SKU:A:001', snapshot, options)) {
            throw new Error('A fixture não conseguiu salvar o snapshot completo.');
        }
    }, { data: lista(), full, key: canonicalKey, snapshotVersion });
}

function verifyCalls(env) {
    assert.strictEqual(env.state.calls.filter(call => call.kind === 'blocking').length, 0,
        'A abertura do SKU não deve executar o GET completo que bloqueia na fila.');
    assert.deepStrictEqual(env.state.errors, [], 'Nenhum erro de página nem acesso externo.');
}

async function run(browser, name, options, check) {
    if (process.env.JK_SKU_TEST_CASE && !name.includes(process.env.JK_SKU_TEST_CASE)) return;
    const env = await environment(browser, options);
    try {
        await check(env);
        verifyCalls(env);
        console.log('OK: ' + name);
    } finally {
        await env.close();
    }
}

(async () => {
    const browser = await chromium.launch({ headless: true,
        ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
            ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : { channel: 'chrome' }) });
    try {
        await run(browser, 'custo calculado na lista aparece no SKU antes da rede e permanece salvo durante a validação', {
            compact: async ({ id, saved, state }) => {
                if (!saved) {
                    const pending = gate();
                    state.pending.push(pending);
                    await pending.promise;
                }
                return detalheCompacto(id, saved);
            },
        }, async env => {
            await seed(env);
            await env.page.addScriptTag({ content: fs.readFileSync(path.join(root, 'static/medias_compras/importacoes-cache-custos.js'), 'utf8') });
            await env.page.evaluate(async () => {
                const contexto = JKCachePersistente.contexto();
                const revisao = 'a'.repeat(64);
                await JKCachePersistente.salvar('importacoes:calculados:v1:base:store-A:A', {
                    versao: 1, lista: { id: 'A', store_id: 'store-A' }, revisao,
                    itens: [{ SKU: '001' }], rateio: {}, revisoes_sku: { '001': revisao },
                }, { contexto, tags: ['custos_importacao'] });
                await JKImportacoesCacheCustos.calcular({ listaId: 'A', storeId: 'store-A', sku: '001', contexto,
                    entradas: { quantidade: 2, totalUsd: 20, cotacao: 5 }, revisao,
                    calcular: () => ({ custoUnitario: 12.34, custoTotal: 24.68, despesasNacionais: 1 }),
                });
            });
            await open(env);
            await env.page.waitForFunction(() => document.getElementById('vValorUnitarioProduto').textContent.includes('12,34'));
            assert.strictEqual(await env.page.evaluate(() => custoComplementosPendente), true,
                'A cópia é exibida imediatamente, mas não autoriza publicar margem sem validar as fontes.');
            await waitUntil(() => env.state.pending.length > 0);
            env.state.pending.forEach(pending => pending.resolve());
            await env.page.waitForFunction(() => custoSimuladoDisponivel() && ultimoValorUnitarioProduto !== 12.34);
        });
        await run(browser, 'todos os anúncios usam sua variação no detalhe e no pedido de margem', opcoesFinanceiras({
            proprios: true,
            compact: ({ id, saved }) => detalheCompacto(id, saved),
            complement: ({ pathname, url, state }) => {
                if (pathname !== '/api/medias-compras/concorrentes-links') return undefined;
                const fonte = { ...fontesFinanceiras(url.searchParams.get('lista_id')), fontes_versao: 7,
                    anuncios_loja_seller_id: 'seller-store-A', anuncios_loja_site_id: 'MLB', consultado_em_ms: Date.now(),
                    anuncios_loja: [], anuncios_loja_variacoes: {}, anuncios_loja_status: {} };
                for (let numero = 1; numero <= (state.phase === 'fewer' ? 2 : 8); numero++) {
                    const chave = 'concorrente_' + numero;
                    const itemId = 'MLB' + (9000000000 + numero);
                    const variationId = numero === 7 ? null : String(8000000000 + numero);
                    const preco = numero === 7 ? null : 200 + numero;
                    const status = numero === 8 ? 'paused' : 'active';
                    const url = 'https://produto.mercadolivre.com.br/' + itemId + (variationId ? '?variation=' + variationId : '');
                    fonte.concorrentes_mlb[chave] = url;
                    fonte.concorrentes_preco[chave] = preco;
                    fonte.anuncios_loja_variacoes[chave] = variationId;
                    fonte.anuncios_loja_status[chave] = status;
                    fonte.anuncios_loja.push({ chave, item_id: itemId, variation_id: variationId, sku: '001',
                        url, preco, status, motivo_preco_indisponivel: preco === null ? 'Preço pendente da variação.' : null });
                }
                return fonte;
            },
            patch: ({ payload }) => {
                const resposta = respostaFinanceira(payload);
                resposta.analise_concorrentes.margens_anuncios_loja = Object.fromEntries(
                    Object.entries(payload.precos_anuncios_loja).map(([chave, preco]) => [chave, {
                        ...resposta.analise_concorrentes.margens_anuncios_loja.concorrente_1,
                        preco_venda: preco, margem_percentual: 25, item_id_loja: payload.anuncios_loja[chave],
                        variation_id: payload.variacoes_anuncios_loja[chave],
                    }]),
                );
                return resposta;
            },
        }), async env => {
            await open(env);
            await env.page.waitForFunction(() => document.getElementById('vMargemMlb8')?.textContent.includes('%'));
            assert.strictEqual(await env.page.locator('.analysis-offer.own a').count(), 8);
            assert.strictEqual(await env.page.locator('.analysis-variation').count(), 7);
            assert.strictEqual(await env.page.locator('#lblMlb8 a').getAttribute('href'),
                'https://produto.mercadolivre.com.br/MLB9000000008?variation=8000000008');
            assert.match(await env.page.locator('#lblMlb8').textContent(), /Pausado/);
            assert.strictEqual(await env.page.locator('#vMlb7').textContent(), '-');
            assert.strictEqual(await env.page.locator('#vMargemMlb7').textContent(), 'Margem: -');
            const payload = env.state.patches[0].payload;
            assert.strictEqual(Object.keys(payload.anuncios_loja).length, 8);
            assert.strictEqual(Object.keys(payload.precos_anuncios_loja).length, 7);
            assert.strictEqual(payload.variacoes_anuncios_loja.concorrente_8, '8000000008');
            assert.strictEqual(payload.precos_anuncios_loja.concorrente_8, 208);
            assert.strictEqual(payload.revisao_fontes_custo, 'a'.repeat(64));
            assert.match(payload.assinatura_calculo, /^[a-f0-9]{64}$/,
                'A identidade da variação acompanha a revisão e a assinatura do custo compartilhado.');
            assert.strictEqual(await env.page.evaluate(() => window.fixturePrices.some(item => item.itemId.startsWith('MLB900'))), false,
                'O enriquecimento público não deve trocar a promoção pela de outra variação.');
            if (process.env.JK_SKU_ADS_SCREENSHOT) {
                await env.page.setViewportSize({ width: 1680, height: 1050 });
                await env.page.screenshot({ path: process.env.JK_SKU_ADS_SCREENSHOT, fullPage: true });
            }
            await env.page.evaluate(() => {
                contextoDetalheSku.ultimasMargensConfirmadas = {};
                const alterada = JSON.parse(JSON.stringify(ultimaAnaliseConcorrentes));
                alterada.margens_anuncios_loja.concorrente_8.variation_id = '9999999999';
                aplicarAnaliseConcorrentes(alterada, contextoDetalheSku.ofertasCompactas);
            });
            assert.strictEqual(await env.page.locator('#vMargemMlb8').textContent(), 'Margem: -');
            env.state.phase = 'fewer';
            await env.page.evaluate(async () => {
                const links = await buscarLinksConcorrentes('001', contextoDetalheSku, true);
                aplicarLinksCacheSku(links);
            });
            assert.strictEqual(await env.page.locator('.analysis-offer.own a').count(), 2);
            assert.strictEqual(await env.page.locator('#lblMlb8').count(), 0,
                'Uma nova consulta com menos anúncios deve remover os cartões anteriores.');
        });

        await run(browser, 'margens próprias e Mercado ficam prontas antes das promoções opcionais', opcoesFinanceiras(), async env => {
            await open(env);
            await aguardarMargens(env);
            assert.strictEqual(await env.page.locator('.analysis-offer.own .analysis-offer-role').first().textContent(), 'Loja A');
            assert.match(await env.page.locator('#vMargemMlb1').getAttribute('title'), /Custo unitário simulado/);
            assert.strictEqual(await env.page.evaluate(() => contextoDetalheSku.listaPronta.store_id), 'store-A');
            await env.page.waitForFunction(() => window.fixturePrices.length === 2);
            assert.strictEqual(env.state.patches.length, 1);
            assert.strictEqual(env.state.patches[0].payload.precos_anuncios_loja.concorrente_1, 300);
            assert.strictEqual(env.state.patches[0].payload.precos_concorrentes.concorrente_1, 200);
            assert.strictEqual(env.state.patches[0].payload.custo_unitario, await env.page.evaluate(() => ultimoValorUnitarioProduto),
                'O pedido usa o custo arredondado exibido no painel.');
            const salvo = await env.page.evaluate(async () => (await JKCachePersistente.ler('importacoes:SKU:A:001'))?.dados);
            assert.strictEqual(salvo.versao, 3);
            assert.strictEqual(salvo.lista.itens[0].analise_simulacao_importacao_sku.custo_unitario,
                env.state.patches[0].payload.custo_unitario,
                'Snapshot financeiro completo não aguarda o IPC de promoções.');
            if (process.env.JK_SKU_MARGIN_SCREENSHOT) {
                await env.page.setViewportSize({ width: 1680, height: 1050 });
                await env.page.locator('.analysis-comparison-card').first().scrollIntoViewIfNeeded();
                await env.page.screenshot({ path: process.env.JK_SKU_MARGIN_SCREENSHOT });
            }
            await env.page.evaluate(() => window.releasePrices());
            await env.page.waitForFunction(() => !document.getElementById('vPromoMlb1').hidden
                && !document.getElementById('vPromoConcorrente1').hidden);
            assert.strictEqual(await env.page.locator('#vMlb1').textContent(), await env.page.evaluate(() => fmtBRL(300)));
            assert.strictEqual(await env.page.locator('#vConcorrente1').textContent(), await env.page.evaluate(() => fmtBRL(200)));
            await env.page.waitForFunction(async () => (await JKCachePersistente.ler('importacoes:SKU:A:001'))
                ?.dados.precosOfertas['mlb:1'].temPromocao === true);
            assert.strictEqual(env.state.patches.length, 1, 'Metadados promocionais não causam uma segunda mutação financeira.');
            await aguardarMargens(env);
            await env.page.evaluate(() => { window.fixtureAnaliseExata = JSON.parse(JSON.stringify(ultimaAnaliseConcorrentes)); });
            for (const change of ['financeiro_exato', 'item_id_loja', 'preco_venda', 'custo_unitario', 'fonte_custo', 'store_id']) {
                await env.page.evaluate(change => {
                    const analise = JSON.parse(JSON.stringify(window.fixtureAnaliseExata));
                    analise.margens_anuncios_loja.concorrente_1[change] = change === 'financeiro_exato' ? false
                        : change === 'item_id_loja' ? 'MLB1111111111'
                            : change === 'store_id' ? 'store-JK'
                                : change === 'fonte_custo' ? 'cadastro_sku_loja' : 999;
                    aplicarAnaliseConcorrentes(analise);
                }, change);
                assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -',
                    'Margem própria exige anúncio, preço, custo simulado e loja correspondentes.');
                assert.strictEqual(await env.page.locator('#vMargemConcorrente1').textContent(), await env.page.evaluate(() =>
                    'Margem: ' + fmtPct(((200 - ultimoValorUnitarioProduto - 20 - 30 - 8) * 100) / 200)));
            }
        });

        await run(browser, 'anúncios de outra loja são rejeitados antes de enviar a simulação', opcoesFinanceiras({
            complement: ({ pathname }) => pathname === '/api/medias-compras/concorrentes-links'
                ? fontesFinanceiras('B') : undefined,
        }), async env => {
            await open(env);
            await env.page.waitForFunction(() => document.getElementById('erro').textContent.includes('complementares'));
            await env.page.waitForFunction(() => controladoresDetalheSku.size === 0);
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro store-A');
            assert.strictEqual(await env.page.locator('#lblMlb1 a').count(), 0);
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -');
            assert.strictEqual(env.state.patches.length, 0, 'A loja B não substitui os anúncios da lista A.');
        });

        await run(browser, 'cotação financeira de outra loja não aparece na simulação', opcoesFinanceiras({
            patch: ({ payload }) => respostaFinanceira(payload, null, 'store-B'),
        }), async env => {
            await open(env);
            await waitUntil(() => env.state.patches.length === 1);
            await env.page.evaluate(() => contextoDetalheSku.complementos?.analise);
            await env.page.waitForFunction(() => controladoresDetalheSku.size === 0);
            assert.strictEqual(env.state.patches.length, 1);
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -');
            assert.strictEqual(await env.page.locator('#vMargemConcorrente1').textContent(), 'Margem: -');
        });

        await run(browser, 'cache legado de anúncios JK preserva custo e descarta ofertas e margens antigas', opcoesFinanceiras({
            saved: async ({ state }) => {
                const pending = gate(); state.pending.push(pending);
                await pending.promise;
                return { lista: lista() };
            },
            background: () => aguardando(),
        }), async env => {
            await seed(env, true, 1);
            await env.page.evaluate(async () => {
                const key = 'importacoes:SKU:A:001';
                const data = (await JKCachePersistente.ler(key)).dados;
                data.concorrentes = { links: {}, valores: { concorrente_1: 'R$ 200,00' },
                    mlb: { concorrente_1: 'https://produto.mercadolivre.com.br/MLB-1111111111' },
                    preco: { concorrente_1: 'R$ 300,00' }, storeId: 'store-JK', lojaNome: 'JK Peças' };
                data.lista.itens[0].analise_concorrentes = { fonte_custo: 'cadastro_sku_loja', custo_unitario: 50,
                    margens: { concorrente_1: { item_id_loja: 'MLB1111111111', store_id: 'store-JK',
                        financeiro_exato: true, preco_venda: 200, custo_unitario: 50, margem_percentual: 99 } },
                    margens_anuncios_loja: { concorrente_1: { item_id_loja: 'MLB1111111111', store_id: 'store-JK',
                        financeiro_exato: true, preco_venda: 300, custo_unitario: 50, margem_percentual: 99 } } };
                await JKCachePersistente.salvar(key, data, { tags: ['importacoes', 'vendas'] });
            });
            await open(env);
            await env.page.waitForFunction(() => document.getElementById('vCustoTotalProduto').textContent !== '-');
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro salvo');
            assert.strictEqual(await env.page.locator('#lblMlb1 a').count(), 0);
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -');
            assert.strictEqual(await env.page.locator('#vMargemConcorrente1').textContent(), 'Margem: -');
            assert.strictEqual(env.state.patches.length, 0, 'O cache anterior não autoriza reaproveitar a análise de JK.');
            env.state.pending.forEach(item => item.resolve());
            await waitUntil(() => env.state.patches.length === 1);
            await env.page.evaluate(() => contextoDetalheSku.complementos?.analise);
            assert.strictEqual(env.state.patches[0].payload.custo_unitario,
                await env.page.evaluate(() => ultimoValorUnitarioProduto));
            assert.strictEqual(await env.page.locator('#lblMlb1').textContent(), 'MLB9876543210');
            assert.notStrictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: 99,00%');
        });

        const calculoAntigo = gate(), gravacao = gate(), recalculo = gate();
        let gravacoes = 0;
        await run(browser, 'valor em dólar salva enquanto o custo anterior está pendente e recalcula após o recibo', {
            compact: async ({ id, saved }) => {
                const dados = detalheCompacto(id, saved);
                const valor = gravacoes ? 3 : 1.5;
                Object.assign(dados.item, { Quantidade: 50, 'Valor unidade': valor, 'Valor total': valor * 50 });
                dados.rateio.total_usd = valor * 50;
                if (!saved) await (gravacoes ? recalculo : calculoAntigo).promise;
                return dados;
            },
            editarPreco: async (id, { preco_sku }) => {
                ++gravacoes;
                await gravacao.promise;
                return { success: true, preco_sku: { ...preco_sku, total_usd: 150 } };
            },
        }, async env => {
            const { page, state } = env;
            state.pending.push(calculoAntigo, gravacao, recalculo);
            await open(env);
            await visibleSaved(env, '50');
            const consultas = () => state.calls.filter(call => call.kind === 'compact').length;
            await page.locator('#vDolar').click();
            const editor = page.locator('.kv.preco-usd input');
            await editor.fill('3');
            await editor.press('Enter');
            await waitUntil(() => gravacoes === 1);
            assert.strictEqual(await editor.count(), 0);
            assert.strictEqual(await page.locator('#vDolar').textContent(), '$3.00');
            assert.strictEqual(await page.locator('#vValorTotalDolar').textContent(), '$75.00');
            assert.strictEqual(consultas(), 1);
            gravacao.resolve();
            await waitUntil(() => consultas() === 2);
            calculoAntigo.resolve();
            assert.strictEqual(await page.locator('#vValorTotalDolar').textContent(), '$150.00');
            assert.match(await page.locator('#cacheSkuStatus').textContent(), /Preço salvo/);
            recalculo.resolve();
            await page.waitForFunction(() => contextoDetalheSku?.compactoConfirmado);
            assert.strictEqual(await page.locator('#vDolar').textContent(), '$3.00');
            assert.strictEqual(gravacoes, 1);
        });

        let precoAtual = 1.15;
        const precosEnviados = [];
        await run(browser, 'valor em dólar edita apenas o preço do SKU e atualiza totais e custo', {
            compact: ({ id, saved }) => {
                const dados = detalheCompacto(id, saved);
                Object.assign(dados.item, { Quantidade: 30, 'Valor unidade': precoAtual, 'Valor total': precoAtual * 30 });
                dados.rateio = { total_usd: precoAtual * 30, total_m3: 3, m3_completo: true, valor_por_m3: precoAtual * 10 };
                dados.revisao = 'preco-' + precoAtual;
                return dados;
            },
            editarPreco: (id, payload) => {
                assert.strictEqual(id, 'A');
                assert.deepStrictEqual(Object.keys(payload), ['preco_sku']);
                const preco = payload.preco_sku;
                assert.deepStrictEqual(preco, { sku: '001', store_id: 'store-A', valor_anterior_usd: precoAtual,
                    valor_unitario_usd: preco.valor_unitario_usd });
                precosEnviados.push(preco.valor_unitario_usd);
                if (preco.valor_unitario_usd === 9) return { status: 409, body: { detail: 'O preço mudou.' } };
                precoAtual = preco.valor_unitario_usd;
                return { success: true, preco_sku: { ...preco, total_usd: precoAtual * 30 } };
            },
        }, async env => {
            const { page } = env;
            await open(env);
            await page.waitForFunction(() => contextoDetalheSku?.compactoConfirmado);
            const custo = await page.locator('#vValorUnitarioProduto').textContent();
            const card = page.locator('[data-card-id="kv_valor_dolar"]');
            const input = card.locator('input');
            await card.click();
            assert.strictEqual(await input.inputValue(), '1.15');
            await input.fill('8.10');
            await input.press('Escape');
            await card.press('Enter');
            await input.fill('-3');
            await input.press('Enter');
            assert.deepStrictEqual(precosEnviados, []);
            await input.fill('2,45');
            if (process.env.JK_SKU_PRICE_SCREENSHOT) {
                await page.locator('.kv-grid').first().screenshot({ path: process.env.JK_SKU_PRICE_SCREENSHOT });
            }
            await input.press('Enter');
            await page.waitForFunction(() => contextoDetalheSku?.compactoConfirmado
                && contextoDetalheSku.dadosCompactos.item['Valor unidade'] === 2.45);
            assert.strictEqual(await page.locator('#vValorTotalDolar').textContent(), '$73.50');
            assert.match(await page.locator('#vValorTotalBrl').textContent(), /367,50/);
            assert.notStrictEqual(await page.locator('#vValorUnitarioProduto').textContent(), custo);
            await page.locator('#vDolar').click();
            await input.fill('1.75');
            await page.locator('#vQtd').click();
            await page.waitForFunction(() => contextoDetalheSku?.compactoConfirmado
                && contextoDetalheSku.dadosCompactos.item['Valor unidade'] === 1.75);
            await card.click();
            await input.fill('9');
            await input.press('Enter');
            await page.getByText('O preço mudou.', { exact: true }).waitFor();
            assert.strictEqual(await page.locator('#vDolar').textContent(), '$1.75');
            assert.deepStrictEqual(precosEnviados, [2.45, 1.75, 9]);
        });

        await run(browser, 'alterar proporção invalida a margem antiga e usa o novo custo simulado', opcoesFinanceiras({
            patch: async ({ payload, state }) => {
                if (state.patches.length === 1) return respostaFinanceira(payload);
                const pending = gate(); state.pending.push(pending);
                await pending.promise;
                return respostaFinanceira(payload);
            },
        }), async env => {
            await open(env);
            await aguardarMargens(env);
            const custoAnterior = env.state.patches[0].payload.custo_unitario;
            await env.page.locator('.kv.prop').dblclick();
            await env.page.locator('.prop-input').fill('80');
            await env.page.locator('.prop-input').press('Enter');
            await waitUntil(() => env.state.patches.length === 2);
            const custoAtual = await env.page.evaluate(() => ultimoValorUnitarioProduto);
            assert.notStrictEqual(custoAtual, custoAnterior);
            assert.strictEqual(env.state.patches[1].payload.custo_unitario, custoAtual);
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -');
            assert.strictEqual(await env.page.locator('#vMargemConcorrente1').textContent(), 'Margem: -');
            env.state.pending.forEach(item => item.resolve());
            await env.page.waitForFunction(() => document.getElementById('vMargemMlb1').textContent !== 'Margem: -'
                && document.getElementById('vMargemConcorrente1').textContent !== 'Margem: -');
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), await env.page.evaluate(() =>
                'Margem: ' + fmtPct(((300 - ultimoValorUnitarioProduto - 30 - 45 - 8) * 100) / 300)));
        });

        await run(browser, 'promoção antiga não altera o SKU depois de navegar para outra lista', opcoesFinanceiras(), async env => {
            await open(env);
            await aguardarMargens(env);
            await env.page.waitForFunction(() => window.fixturePrices.length === 2);
            await env.page.evaluate(() => { history.replaceState({}, '', '?lista_id=B&sku=001'); return carregarDetalheSku(); });
            await aguardarMargens(env);
            await env.page.waitForFunction(() => window.fixturePrices.length === 4);
            await env.page.evaluate(() => window.releasePrices(2));
            await env.page.waitForTimeout(80);
            assert.strictEqual(await env.page.locator('#vMlb1').textContent(), await env.page.evaluate(() => fmtBRL(350)));
            assert.strictEqual(await env.page.locator('#vConcorrente1').textContent(), await env.page.evaluate(() => fmtBRL(250)));
            assert.strictEqual(await env.page.locator('#vPromoMlb1').isHidden(), true);
            assert.strictEqual(env.state.patches.length, 2);
        });

        for (const change of ['auth', 'revision']) {
            await run(browser, 'promoção tardia respeita mudança de ' + change, opcoesFinanceiras(), async env => {
                await open(env);
                await aguardarMargens(env);
                await env.page.waitForFunction(() => window.fixturePrices.length === 2);
                await env.page.evaluate(async change => {
                    if (change === 'auth') window.dispatchEvent(new CustomEvent('jk-auth-changed'));
                    else await JKCachePersistente.invalidar(['importacoes']);
                    window.releasePrices();
                }, change);
                await env.page.waitForTimeout(100);
                if (change === 'auth') assert.strictEqual(await env.page.locator('.layout > *').count(), 0);
                else {
                    assert.strictEqual(await env.page.locator('#vPromoMlb1').isHidden(), true);
                    assert.strictEqual(await env.page.evaluate(async () => (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true);
                }
                assert.strictEqual(env.state.patches.length, 1);
            });
        }

        for (const failure of ['receipt', 'timeout']) {
            await run(browser, 'análise com ' + failure + ' não publica margem nem snapshot completo', opcoesFinanceiras({
                fastRequestTimeout: failure === 'timeout',
                patch: async ({ payload, state }) => {
                    const pending = gate(); state.pending.push(pending);
                    await pending.promise;
                    return respostaFinanceira(payload);
                },
            }), async env => {
                await open(env);
                await waitUntil(() => env.state.patches.length === 1);
                if (failure === 'receipt') {
                    await env.page.evaluate(() => JKCachePersistente.invalidar(['importacoes']));
                    env.state.pending[0].resolve();
                }
                await env.page.waitForFunction(() => contextoDetalheSku.podeSalvar === false
                    && !/Calculando|Consultando/.test(document.getElementById('cacheSkuStatus').textContent));
                assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -');
                assert.strictEqual(await env.page.evaluate(() => window.fixturePrices.length), 0);
                assert.strictEqual(await env.page.evaluate(async () => (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true);
            });
        }

        await run(browser, 'mudança do preço ignora análise cujo recibo perdeu a revisão', opcoesFinanceiras({
            patch: async ({ payload, state }) => {
                if (state.patches.length === 1) return respostaFinanceira(payload);
                const pending = gate(); state.pending.push(pending);
                await pending.promise;
                return respostaFinanceira(payload, 77);
            },
        }), async env => {
            await open(env);
            await aguardarMargens(env);
            await env.page.evaluate(() => {
                aplicarDetalhePrecoOferta('mlb', 1, { precoAtual: 301, precoCheio: null, temPromocao: false });
                void salvarAnaliseConcorrentes('A', '001').catch(() => {});
            });
            await waitUntil(() => env.state.patches.length === 2);
            await env.page.evaluate(() => JKCachePersistente.invalidar(['importacoes']));
            env.state.pending[0].resolve();
            await env.page.waitForFunction(() => contextoDetalheSku.podeSalvar === false);
            assert.notStrictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: 77,00%');
            assert.strictEqual(await env.page.evaluate(async () => (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true);
        });

        await run(browser, 'dados salvos antes da fila; waiting/refreshing/ready; edição preservada', {
            background: ({ state }) => state.phase === 'waiting' ? aguardando()
                : state.phase === 'refreshing' ? completo('A', 88, { estado: 'refreshing', stale: true, atualizando: true, retry_after_ms: 1000 })
                    : completo(),
        }, async env => {
            await open(env);
            await waitUntil(() => env.state.calls.some(call => call.kind === 'saved'),
                'A tela não consultou somente_salvos=true antes de aguardar a fila.');
            await visibleSaved(env);
            await waitUntil(() => env.state.backgroundById.A > 0);
            await env.page.waitForFunction(() => document.getElementById('vTituloPt').textContent === 'Cadastro store-A'
                && document.getElementById('vCustoTotalProduto').textContent !== '-');
            await waitUntil(() => env.state.patches.length === 1);
            assert(env.state.complements.includes('/api/cadastro/lojas/store-A/produtos/001'),
                'Cadastro individual começa antes do recálculo da lista.');
            assert.strictEqual(await env.page.evaluate(async () =>
                (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true,
            'Prévia autorizada não publica um snapshot completo antes do resultado atual.');
            await env.page.locator('.kv.prop').dblclick();
            await env.page.locator('.prop-input').fill('77');
            await env.page.evaluate(() => { window.fixtureEditor = document.querySelector('.prop-input'); });
            const before = env.state.backgroundById.A;
            env.state.phase = 'refreshing';
            await waitUntil(() => env.state.backgroundById.A > before);
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '2', 'Resultado stale não substitui os dados salvos atuais.');
            assert.strictEqual(env.state.patches.length, 1, 'Resultado stale não repete a mesma análise financeira.');
            env.state.phase = 'ready';
            await waitUntil(() => env.state.patches.length === 1);
            await env.page.waitForFunction(() => controladoresDetalheSku.size === 0);
            assert.strictEqual(await env.page.locator('#erro').textContent(), '', 'O PATCH confirmado não pode invalidar o próprio carregamento.');
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '9');
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro store-A');
            assert.notStrictEqual(await env.page.locator('#vCustoTotalProduto').textContent(), '-');
            assert.strictEqual(await env.page.evaluate(() => document.querySelector('.prop-input') === window.fixtureEditor
                && document.activeElement === window.fixtureEditor), true);
            assert.strictEqual(await env.page.locator('.prop-input').inputValue(), '77');
            await env.page.locator('.prop-input').press('Escape');
        });

        await run(browser, 'falha do cálculo preserva os dados salvos', {
            background: () => ({ status: 500, body: { detail: 'Cálculo indisponível na fixture' } }),
        }, async env => {
            await open(env);
            await visibleSaved(env);
            await env.page.waitForFunction(() => /não foi possível|indispon|tentar/i.test(
                document.getElementById('cacheSkuStatus').textContent + document.getElementById('erro').textContent));
            await env.page.waitForFunction(() => document.getElementById('vTituloPt').textContent === 'Cadastro store-A');
            await waitUntil(() => env.state.patches.length === 1);
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '2');
            assert.strictEqual(await env.page.evaluate(async () =>
                (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true);
        });

        await run(browser, 'leitura salva falha, resultado pronto recupera a abertura', {
            saved: () => ({ status: 500, body: { detail: 'Snapshot indisponível na fixture' } }),
        }, async env => {
            await open(env);
            await waitUntil(() => env.state.patches.length === 1);
            await env.page.waitForFunction(() => controladoresDetalheSku.size === 0);
            assert.strictEqual(await env.page.locator('#erro').textContent(), '', 'O PATCH confirmado não pode invalidar o próprio carregamento.');
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '9');
            assert.strictEqual(await env.page.locator('#erro').textContent(), '');
        });

        await run(browser, 'prazo da leitura salva não impede o resultado pronto', {
            fastRequestTimeout: true,
            saved: async ({ state }) => {
                const pending = gate();
                state.pending.push(pending);
                await pending.promise;
                return { lista: lista('A', 88) };
            },
        }, async env => {
            await open(env);
            await waitUntil(() => env.state.patches.length === 1);
            await env.page.waitForFunction(() => controladoresDetalheSku.size === 0);
            assert.strictEqual(await env.page.locator('#erro').textContent(), '', 'O PATCH confirmado não pode invalidar o próprio carregamento.');
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '9');
        });

        await run(browser, '202 e falha preservam custo completo e cache anterior', {
            background: ({ state }) => state.phase === 'waiting' ? aguardando()
                : ({ status: 500, body: { detail: 'Atualização indisponível' } }),
        }, async env => {
            await seed(env, true);
            await open(env);
            await env.page.waitForFunction(() => document.getElementById('vCustoTotalProduto').textContent !== '-');
            const custo = await env.page.locator('#vCustoTotalProduto').textContent();
            await waitUntil(() => env.state.backgroundById.A > 0);
            await env.page.evaluate(() => contextoDetalheSku.complementos?.analise);
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro salvo');
            assert.strictEqual(await env.page.locator('#vCustoTotalProduto').textContent(), custo);
            assert.strictEqual(await env.page.evaluate(async key =>
                (await JKCachePersistente.ler(key))?.dados.lista.itens[0].Quantidade, canonicalKey), 2);
            await waitUntil(() => env.state.patches.length === 1);
            assert(env.state.complements.includes('/api/cadastro/lojas/store-A/produtos/001'));
            env.state.phase = 'fail';
            await env.page.waitForFunction(() => /não foi possível|indispon/i.test(
                document.getElementById('cacheSkuStatus').textContent + document.getElementById('erro').textContent));
            assert.strictEqual(await env.page.locator('#vCustoTotalProduto').textContent(), custo);
        });

        for (const status of [401, 403]) {
            await run(browser, status + ' na consulta salva remove cache visível', {
                saved: () => ({ status, body: { detail: 'Acesso negado na fixture' } }),
                background: () => completo('A', 88),
            }, async env => {
                await seed(env, true);
                await open(env);
                await env.page.waitForFunction(() => document.querySelector('.layout').children.length === 0);
                assert.strictEqual(env.state.patches.length, 0);
            });
        }

        await run(browser, '403 no acompanhamento impede repovoamento por cache', {
            background: () => ({ status: 403, body: { detail: 'Permissão revogada' } }),
            complement: async ({ state }) => {
                const pending = gate(); state.pending.push(pending);
                await pending.promise;
                return undefined;
            },
        }, async env => {
            await seed(env, true);
            await open(env);
            await env.page.waitForFunction(() => document.querySelector('.layout').children.length === 0);
            env.state.pending.forEach(item => item.resolve());
            await env.page.waitForLoadState('networkidle');
            assert.strictEqual(env.state.patches.length, 0);
            assert.strictEqual(await env.page.locator('.layout .card').count(), 0,
                'Complementos iniciados antes do 403 não repovoam o SKU.');
        });

        for (const lateStatus of [200, 403]) {
            await run(browser, 'troca de lista ignora resposta anterior ' + lateStatus, {
                ignoreBackgroundAbort: true,
                complement: async ({ pathname, state }) => {
                    if (pathname !== '/api/cadastro/lojas/store-A/produtos/001') return undefined;
                    const pending = gate(); state.pending.push(pending);
                    await pending.promise;
                    return undefined;
                },
                background: async ({ id, state }) => {
                    if (id !== 'A') return completo(id, 7);
                    const pending = gate();
                    state.pending.push(pending);
                    await pending.promise;
                    return lateStatus === 403 ? { status: 403, body: { detail: 'Negação antiga de A' } } : completo('A', 88);
                },
            }, async env => {
                await open(env);
                await visibleSaved(env);
                await waitUntil(() => env.state.backgroundById.A > 0);
                const anteriores = env.state.patches.length;
                await env.page.evaluate(() => {
                    history.replaceState({}, '', '?lista_id=B&sku=001');
                    void carregarDetalheSku();
                });
                await waitUntil(() => env.state.patches.some(item => item.pathname.includes('/B/')));
                env.state.pending.forEach(item => item.resolve());
                await env.page.waitForFunction(() => controladoresDetalheSku.size === 0);
                assert.strictEqual(await env.page.locator('#erro').textContent(), '', 'Resposta antiga não pode invalidar o carregamento atual.');
                await env.page.waitForLoadState('networkidle');
                assert.strictEqual(await env.page.locator('#vQtd').textContent(), '7');
                assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro store-B');
                assert(env.state.patches.slice(anteriores).every(item => item.pathname.includes('/B/')),
                    'A análise autorizada antes da navegação pode existir; respostas antigas não iniciam outra em A.');
            });
        }

        await run(browser, 'revisão alterada rejeita cálculo iniciado antes da edição', {
            complement: async ({ state }) => {
                const pending = gate(); state.pending.push(pending);
                await pending.promise;
                return undefined;
            },
            background: async ({ state }) => {
                const pending = gate();
                state.pending.push(pending);
                await pending.promise;
                return completo('A', 88);
            },
        }, async env => {
            await open(env);
            await visibleSaved(env);
            await waitUntil(() => env.state.backgroundById.A > 0);
            const anteriores = env.state.patches.length;
            await env.page.evaluate(() => JKCachePersistente.invalidar(['importacoes']));
            env.state.pending.forEach(item => item.resolve());
            await env.page.waitForLoadState('networkidle');
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '2');
            assert.strictEqual(env.state.patches.length, anteriores, 'Resultado anterior à revisão não inicia nova análise.');
        });

        await run(browser, 'troca de cliente limpa dados e ignora a resposta pendente', {
            complement: async ({ state }) => {
                const pending = gate(); state.pending.push(pending);
                await pending.promise;
                return undefined;
            },
            background: async ({ state }) => {
                const pending = gate();
                state.pending.push(pending);
                await pending.promise;
                return completo('A', 88);
            },
        }, async env => {
            await open(env);
            await visibleSaved(env);
            await waitUntil(() => env.state.backgroundById.A > 0);
            const anteriores = env.state.patches.length;
            await env.page.evaluate(() => {
                localStorage.setItem('user_data', JSON.stringify({ client_id: 'tenant-B', username: 'tester' }));
                window.dispatchEvent(new CustomEvent('jk-tenant-changed'));
            });
            env.state.pending.forEach(item => item.resolve());
            await env.page.waitForLoadState('networkidle');
            assert.strictEqual(await env.page.locator('.layout .card').count(), 0);
            assert.strictEqual(env.state.patches.length, anteriores, 'Resposta do cliente anterior não inicia outra análise.');
        });

        await run(browser, 'resposta pronta de outra lista não substitui os dados autorizados', {
            background: () => completo('B', 88),
        }, async env => {
            await open(env);
            await visibleSaved(env);
            await env.page.waitForLoadState('networkidle');
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '2');
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro store-A');
            assert.strictEqual(env.state.patches.length, 1);
            assert(env.state.patches.every(patch => patch.pathname.includes('/A/')),
                'Resultado inválido de B não desvia a análise autorizada da lista A.');
            assert.strictEqual(await env.page.evaluate(async () =>
                (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true);
        });

        for (const failure of ['fiscal 500', 'fiscal timeout', 'concorrentes 500']) {
            await run(browser, 'cache básico encerra a atualização com falha ' + failure, {
                fastRequestTimeout: failure.endsWith('timeout'),
                complement: async ({ pathname, state }) => {
                    if (failure.startsWith('fiscal') && pathname === '/api/medias-compras/concorrentes-links') {
                        return {
                            anuncios_loja_store_id: 'store-A', anuncios_loja_nome: 'Loja A', anuncios_loja_fonte: 'loja_lista_sku',
                            concorrentes: { concorrente_1: 'https://produto.mercadolivre.com.br/MLB-1234567890' },
                            concorrentes_valores: { concorrente_1: 'R$ 200,00' },
                        };
                    }
                    const target = failure.startsWith('fiscal') ? '/api/impostos/produtos' : '/api/medias-compras/concorrentes-links';
                    if (pathname !== target) return undefined;
                    if (failure.endsWith('timeout')) {
                        const pending = gate();
                        state.pending.push(pending);
                        await pending.promise;
                    }
                    return { status: 500, body: { detail: 'Complemento indisponível' } };
                },
            }, async env => {
                await seed(env);
                await open(env);
                await env.page.waitForFunction(() => document.getElementById('erro').textContent.includes('complementares'));
                await env.page.waitForFunction(() => controladoresDetalheSku.size === 0
                    && document.getElementById('cacheSkuStatus').textContent.includes('Não foi possível'));
                assert.doesNotMatch(await env.page.locator('#cacheSkuStatus').textContent(), /Atualizando|Consultando preços/);
                assert.strictEqual(await env.page.locator('#vQtd').textContent(), '9');
                assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro store-A');
                if (failure.startsWith('fiscal')) {
                    assert.strictEqual(await env.page.locator('#vCustoTotalProduto').textContent(), '-');
                    assert.strictEqual(await env.page.locator('#lblConcorrente1 a').getAttribute('href'),
                        'https://produto.mercadolivre.com.br/MLB-1234567890');
                    assert.strictEqual(await env.page.locator('#vConcorrente1').textContent(),
                        await env.page.evaluate(() => fmtBRL(200)),
                    'Falha fiscal preserva links e preços válidos dos concorrentes.');
                }
                assert.strictEqual(env.state.patches.length, 0,
                    'Sem custo simulado completo ou anúncios válidos, nenhuma análise financeira é enviada.');
                assert.strictEqual(await env.page.evaluate(async () =>
                    (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true,
                'Falha complementar não publica um snapshot completo parcial.');
            });
        }

        await run(browser, 'falha complementar encerra a atualização e preserva o snapshot completo', {
            complement: ({ pathname }) => pathname === '/api/impostos/produtos'
                ? { status: 500, body: { detail: 'Fiscal indisponível' } } : undefined,
        }, async env => {
            await seed(env, true);
            await open(env);
            await env.page.waitForFunction(() => document.getElementById('cacheSkuStatus').textContent.includes('Algumas informações não puderam'));
            await env.page.evaluate(() => contextoDetalheSku.complementos?.analise);
            assert.doesNotMatch(await env.page.locator('#cacheSkuStatus').textContent(), /Atualizando|Consultando preços/);
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '2');
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro salvo');
            assert.notStrictEqual(await env.page.locator('#vCustoTotalProduto').textContent(), '-');
            assert.strictEqual(env.state.patches.length, 1, 'Uma simulação completa preservada continua sendo a base exibida.');
            assert.strictEqual(env.state.patches[0].payload.fonte_custo, 'simulacao_importacao_sku');
            assert.strictEqual(env.state.patches[0].payload.custo_unitario,
                await env.page.evaluate(() => ultimoValorUnitarioProduto), 'Falha de atualização não troca o custo simulado por cadastro.');
            assert.strictEqual(await env.page.evaluate(async () =>
                (await JKCachePersistente.ler('importacoes:SKU:A:001'))?.dados.lista.itens[0].Quantidade), 2);
        });

        await run(browser, 'revisão alterada durante complementos impede cadastro e análise antigos', {
            complement: async ({ pathname, state }) => {
                if (pathname !== '/api/cadastro/lojas/store-A/produtos/001') return undefined;
                const pending = gate();
                state.pending.push(pending);
                await pending.promise;
                return { produto: { store_id: 'store-A', sku: '001', nome: 'Cadastro antigo indevido',
                    ncm: '00000002', 'M3 individual': 0.1 } };
            },
        }, async env => {
            await open(env);
            await visibleSaved(env, '9');
            await waitUntil(() => env.state.pending.length > 0);
            await env.page.evaluate(() => JKCachePersistente.invalidar(['importacoes']));
            env.state.pending.forEach(item => item.resolve());
            await env.page.waitForLoadState('networkidle');
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Produto salvo A');
            assert.strictEqual(await env.page.locator('#vCustoTotalProduto').textContent(), '-');
            assert.strictEqual(env.state.patches.length, 0, 'Cadastro concluído após a revisão não autoriza análise antiga.');
        });

        await run(browser, 'fiscal indisponível mantém margens pendentes sem recorrer ao cadastro', opcoesFinanceiras({
            background: () => aguardando(),
            complement: ({ pathname, url }) => pathname === '/api/impostos/produtos'
                ? { status: 500, body: { detail: 'Fiscal indisponível na fixture' } }
                : pathname === '/api/medias-compras/concorrentes-links'
                    ? fontesFinanceiras(url.searchParams.get('lista_id')) : undefined,
        }), async env => {
            await open(env);
            await waitUntil(() => env.state.complements.includes('/api/impostos/produtos'));
            await env.page.evaluate(async () => {
                await contextoDetalheSku.complementos?.previa;
                await contextoDetalheSku.complementos?.analise;
            });
            await waitUntil(() => env.state.backgroundById.A > 1);
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '2');
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro store-A');
            assert.strictEqual(await env.page.locator('#vCustoTotalProduto').textContent(), '-');
            assert.strictEqual(env.state.patches.length, 0, 'Cadastro disponível não substitui o custo simulado ausente.');
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -');
            assert.strictEqual(await env.page.locator('#vMargemConcorrente1').textContent(), 'Margem: -');
            assert.strictEqual(await env.page.evaluate(async () =>
                (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true,
            'O custo fiscal incompleto não gera um snapshot financeiro completo.');
        });

        await run(browser, 'conflito financeiro antecipado permite nova tentativa com a lista pronta', opcoesFinanceiras({
            background: ({ state }) => state.phase === 'waiting' ? aguardando() : completo(),
            patch: ({ payload, state }) => state.patches.length === 1
                ? { status: 409, body: { detail: 'A lista mudou durante o cálculo financeiro.' } }
                : respostaFinanceira(payload),
        }), async env => {
            await open(env);
            await waitUntil(() => env.state.patches.length === 1);
            await env.page.waitForFunction(() => document.getElementById('erro').textContent.includes('mudou'));
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -');
            assert.strictEqual(await env.page.evaluate(async () =>
                (await JKCachePersistente.ler('importacoes:SKU:A:001')) === null), true,
            'Conflito não publica uma análise nem um snapshot completo.');
            env.state.phase = 'ready';
            await aguardarMargens(env);
            assert.strictEqual(env.state.patches.length, 2, 'A lista pronta permite uma nova tentativa após o conflito conhecido.');
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '9');
            assert.strictEqual(await env.page.locator('#erro').textContent(), '', 'Nova análise válida encerra o erro transitório.');
            const snapshot = await env.page.evaluate(async () => (await JKCachePersistente.ler('importacoes:SKU:A:001'))?.dados);
            assert.strictEqual(snapshot.lista.itens[0].Quantidade, 9);
            assert.strictEqual(snapshot.lista.itens[0].analise_simulacao_importacao_sku.custo_unitario,
                env.state.patches[1].payload.custo_unitario);
        });

        await run(browser, 'prazo total encerra acompanhamento sem esvaziar o SKU', {
            background: () => aguardando(),
        }, async env => {
            await env.page.clock.install();
            await open(env);
            await visibleSaved(env);
            await waitUntil(() => env.state.backgroundById.A > 0);
            await env.page.evaluate(async () => {
                await contextoDetalheSku.complementos?.analise;
                await contextoDetalheSku.complementos?.previa;
            });
            await env.page.clock.fastForward(121000);
            await env.page.waitForFunction(() => /não foi possível|tempo|pendente|tentar/i.test(
                document.getElementById('cacheSkuStatus').textContent + document.getElementById('erro').textContent));
            const before = env.state.backgroundById.A;
            await env.page.clock.fastForward(20000);
            assert.strictEqual(env.state.backgroundById.A, before, 'Acompanhamento deve parar depois do prazo global.');
            assert.strictEqual(await env.page.locator('#vQtd').textContent(), '2');
            assert.strictEqual(env.state.patches.length, 1, 'O custo simulado válido permite análise durante a fila da lista.');
        });
        await run(browser, 'consulta compacta atualiza o custo da cópia sem esperar anúncios', {
            compact: ({ id, saved, state }) => {
                const body = detalheCompacto(id, saved);
                if (state.phase === 'new-rate') {
                    body.lista.exchange_rate = 5.75;
                    body.revisao += '-changed';
                }
                return body;
            },
            complement: async ({ pathname, state }) => {
                if (pathname !== '/api/medias-compras/concorrentes-links') return undefined;
                if (state.phase === 'new-rate') {
                    const pendente = gate();
                    state.pending.push(pendente);
                    await pendente.promise;
                }
                return { status: 502, body: { detail: 'Anúncios indisponíveis' } };
            },
        }, async env => {
            await open(env);
            await waitUntil(() => env.page.evaluate(async () =>
                Boolean((await JKCachePersistente.ler('importacoes:SKU:A:001:custo'))?.dados)),
                'A cópia do custo deve estar salva antes de reabrir o SKU.');
            const custoAnterior = await env.page.locator('#vValorUnitarioProduto').textContent();
            assert.notStrictEqual(custoAnterior, '-');
            env.state.phase = 'new-rate';
            await open(env);
            await waitUntil(() => env.state.pending.length > 0);
            await env.page.waitForFunction(custo => {
                const atual = document.getElementById('vValorUnitarioProduto').textContent;
                return atual !== '-' && atual !== custo;
            }, custoAnterior);
            assert.strictEqual(await env.page.locator('#vDolarCompra').textContent(), 'R$ 5,75');
            assert.strictEqual(env.state.patches.length, 0);
            env.state.pending.forEach(item => item.resolve());
            await env.page.waitForFunction(() =>
                /indispon|possível/i.test(document.getElementById('analiseSkuStatus').textContent));
            assert.notStrictEqual(await env.page.locator('#vValorUnitarioProduto').textContent(), '-');
            assert(env.state.calls.every(call => call.kind.startsWith('compact')));
            assert(!env.state.complements.some(pathname => pathname.includes('/api/cadastro/') || pathname.includes('/api/impostos/')));
        });

        await run(browser, 'consulta compacta recupera conflito e fila sem perder os dados salvos', {
            compact: async ({ id, saved, state }) => {
                if (saved) return detalheCompacto(id, true);
                const tentativa = state.calls.filter(call => call.kind === 'compact').length;
                if (tentativa === 1) {
                    const pendente = gate();
                    state.pending.push(pendente);
                    await pendente.promise;
                    return { status: 409, body: { detail: { code: 'sources_changing', message: 'Fontes em atualização.' } } };
                }
                if (tentativa === 2) return { status: 503, body: { detail: 'Há consultas em andamento.' } };
                return detalheCompacto(id);
            },
        }, async env => {
            await open(env);
            await visibleSaved(env);
            assert.strictEqual(await env.page.locator('#vValorUnitarioProduto').textContent(), '-');
            await waitUntil(() => env.state.pending.length === 1);
            env.state.pending[0].resolve();
            await visibleSaved(env, '9');
            await env.page.waitForFunction(() => document.getElementById('vValorUnitarioProduto').textContent !== '-');
            assert.strictEqual(env.state.calls.filter(call => call.kind === 'compact').length, 3);
            assert.strictEqual(env.state.calls.filter(call => call.kind === 'compact-saved').length, 1);
            assert(env.state.calls.every(call => call.kind.startsWith('compact')));
        });

        await run(browser, 'consulta compacta limita novas tentativas após timeout', {
            fastRequestTimeout: true,
            compact: async ({ id, saved, state }) => {
                if (saved) return detalheCompacto(id, true);
                const pendente = gate();
                state.pending.push(pendente);
                await pendente.promise;
                return detalheCompacto(id);
            },
        }, async env => {
            await open(env);
            await visibleSaved(env);
            await env.page.waitForFunction(() => document.getElementById('cacheSkuStatus').textContent
                === 'Exibindo os dados salvos. Não foi possível atualizar agora.');
            assert.strictEqual(env.state.calls.filter(call => call.kind === 'compact').length, 4);
            assert(env.state.calls.every(call => call.kind.startsWith('compact')));
            await visibleSaved(env);
        });

        const instante = new Date('2026-11-04T12:00:00Z').getTime();
        await run(browser, 'cache financeiro reaproveita em 61s e renova tarifas após 15 minutos', opcoesFinanceiras({
            compact: ({ id, saved, state }) => detalheCompacto(id, saved, { revisao: 'detalhe-' + state.phase }),
            complement: ({ pathname, state }) => pathname === '/api/medias-compras/concorrentes-links'
                ? { ...fontesFinanceiras(), consultado_em_ms: instante + (state.phase === '61s' ? 61000
                    : state.phase === '901s' ? 901000 : 0) } : undefined,
        }), async env => {
            await env.page.clock.setFixedTime(new Date(instante));
            await open(env);
            await aguardarMargensCompactas(env);
            await waitUntil(() => env.page.evaluate(async () => Boolean((await JKImportacoesCacheMargens.ler({
                listaId: 'A', storeId: 'store-A', sku: '001' }))?.analise)));
            const inicial = await env.page.evaluate(() => JKImportacoesCacheMargens.ler({ listaId: 'A', storeId: 'store-A', sku: '001' }));
            env.state.phase = '61s';
            await env.page.clock.setFixedTime(new Date(instante + 61000));
            await open(env);
            await aguardarMargensCompactas(env);
            assert.strictEqual(env.state.patches.length, 1, 'Mesmos insumos após 61s não repetem o financeiro.');
            assert.strictEqual(env.state.previas.length, 0);
            const renovada = await env.page.evaluate(() => JKImportacoesCacheMargens.ler({ listaId: 'A', storeId: 'store-A', sku: '001' }));
            assert.strictEqual(renovada.calculadoEm, inicial.calculadoEm, 'Conferir preço não rejuvenesce a tarifa.');
            assert.strictEqual(env.state.complements.filter(path => path.endsWith('/concorrentes-links')).length, 2);
            env.state.phase = '901s';
            await env.page.clock.setFixedTime(new Date(instante + 901000));
            await open(env);
            await aguardarMargensCompactas(env);
            assert.strictEqual(env.state.patches.length, 2, 'Tarifa e frete externos têm renovação própria.');
        });

        await run(browser, 'cache financeiro compartilhado da lista e análise do servidor dispensam PATCH no SKU',
            opcoesFinanceiras({ compact: true }), async env => {
            await open(env);
            await aguardarMargensCompactas(env);
            await waitUntil(() => env.page.evaluate(async () => Boolean((await JKImportacoesCacheMargens.ler({
                listaId: 'A', storeId: 'store-A', sku: '001' }))?.analise)));
            const registro = await env.page.evaluate(() => JKImportacoesCacheMargens.ler({ listaId: 'A', storeId: 'store-A', sku: '001' }));
            registro.analise.atualizado_em = new Date(registro.calculadoEm).toISOString();
            for (const origemRegistro of ['lista', 'servidor']) {
                const second = await environment(browser, opcoesFinanceiras({ compact: ({ id, saved }) => {
                    const dados = detalheCompacto(id, saved);
                    if (origemRegistro === 'servidor') dados.item.analise_simulacao_importacao_sku = registro.analise;
                    return dados;
                } }));
                try {
                    await second.page.goto(origin + '/seed.html');
                    await second.page.addScriptTag({ url: origin + '/medias_compras/importacoes-cache-margens.js' });
                    if (origemRegistro === 'lista') await second.page.evaluate(async registro => {
                        await JKImportacoesCacheMargens.salvar({ listaId: 'A', storeId: 'store-A', sku: '001', ...registro });
                        if (await JKCachePersistente.ler('importacoes:SKU:A:001:analise:store-A'))
                            throw new Error('A fixture da lista não pode criar cache privado do SKU.');
                    }, registro);
                    await open(second);
                    await aguardarMargensCompactas(second);
                    assert.strictEqual(second.state.patches.length, 0, origemRegistro + ': resultado compatível já existe.');
                    assert.strictEqual(second.state.previas.length, 0);
                    if (origemRegistro === 'lista') assert.strictEqual(second.state.complements
                        .filter(path => path.endsWith('/concorrentes-links')).length, 0, 'Fontes recentes também são compartilhadas.');
                    verifyCalls(second);
                } finally { await second.close(); }
            }
        });

        await run(browser, 'cache financeiro invalida revisão fiscal e variação mesmo com custo igual', opcoesFinanceiras({
            compact: ({ id, saved, state }) => detalheCompacto(id, saved, {
                revisao_fontes_custo: (state.phase === 'waiting' ? 'a' : 'b').repeat(64),
                anuncios_identidade: { seller_id: 'seller-store-A', site_id: 'MLB',
                    fontes_versao: state.phase === 'variacao' ? 8 : 7 },
            }),
            complement: ({ pathname, state }) => pathname === '/api/medias-compras/concorrentes-links'
                ? { ...fontesFinanceiras(), fontes_versao: state.phase === 'variacao' ? 8 : 7,
                    anuncios_loja_variacoes: state.phase === 'variacao' ? { concorrente_1: '12345' } : {} }
                : undefined,
        }), async env => {
            await open(env);
            await aguardarMargensCompactas(env);
            const anterior = env.state.patches[0].payload;
            env.state.phase = 'imposto';
            await open(env);
            await aguardarMargensCompactas(env);
            assert.strictEqual(env.state.patches.length, 2);
            assert.strictEqual(env.state.patches[1].payload.custo_unitario, anterior.custo_unitario);
            assert.strictEqual(env.state.patches[1].payload.assinatura_calculo, anterior.assinatura_calculo);
            assert.notStrictEqual(env.state.patches[1].payload.revisao_fontes_custo, anterior.revisao_fontes_custo);
            env.state.phase = 'variacao';
            await open(env);
            await aguardarMargensCompactas(env);
            assert.strictEqual(env.state.patches.length, 3);
            assert.strictEqual(env.state.patches[2].payload.variacoes_anuncios_loja.concorrente_1, '12345');
        });

        await run(browser, 'cache financeiro indisponível permite calcular sem armazenar',
            opcoesFinanceiras({ compact: true }), async env => {
            await env.context.addInitScript(() => { indexedDB.open = () => { throw new Error('Cache indisponível na fixture'); }; });
            await open(env);
            await aguardarMargensCompactas(env);
            assert.strictEqual(env.state.patches.length, 1);
        });

        await run(browser, 'cache financeiro autorizado não permanece visível após 403', opcoesFinanceiras({
            compact: ({ id, saved, state }) => state.phase === 'denied'
                ? { status: 403, body: { detail: 'Acesso revogado' } } : detalheCompacto(id, saved),
        }), async env => {
            await open(env);
            await aguardarMargensCompactas(env);
            await waitUntil(() => env.page.evaluate(async () => Boolean((await JKImportacoesCacheMargens.ler({
                listaId: 'A', storeId: 'store-A', sku: '001' }))?.analise)));
            env.state.phase = 'denied';
            await open(env);
            await env.page.waitForFunction(() => document.querySelector('.layout').children.length === 0);
            assert.strictEqual(env.state.patches.length, 1);
            assert.match(await env.page.locator('#cacheSkuStatus').textContent(), /negad|revogad|expirad/i);
        });

        await run(browser, 'cache financeiro sincroniza somente o SKU afetado sem recarregar detalhes',
            opcoesFinanceiras({ compact: true }), async env => {
            await open(env);
            await aguardarMargensCompactas(env);
            await env.page.waitForFunction(() => !contextoDetalheSku.atualizacaoMargensCompacta);
            const chamadas = env.state.calls.length;
            const fontes = env.state.complements.length;
            const patches = env.state.patches.length;
            const margemOriginal = await env.page.locator('#vMargemMlb1').textContent();
            await env.page.evaluate(async () => {
                const opcoes = { listaId: 'A', storeId: 'store-A', sku: '001' };
                const salvo = await JKImportacoesCacheMargens.ler(opcoes);
                window.fixtureRegistroMargem = salvo;
                window.dispatchEvent(new CustomEvent('jk:cache-persistente-invalidado', {
                    detail: { tags: ['analises_importacao'], origem: 'storage', revogado: false },
                }));
                await JKImportacoesCacheMargens.salvar({ ...opcoes, ...salvo, sku: '002' });
            });
            await env.page.waitForTimeout(300);
            assert.strictEqual(env.state.calls.length, chamadas, 'Outro SKU não relê o detalhe compacto.');
            assert.strictEqual(env.state.complements.length, fontes, 'Outro SKU não consulta fontes.');
            assert.strictEqual(env.state.patches.length, patches);
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), margemOriginal);
            assert.strictEqual(await env.page.evaluate(() => analiseComplementosPronta), true);

            await env.page.evaluate(async () => {
                const salvo = structuredClone(window.fixtureRegistroMargem);
                salvo.analise.margens_anuncios_loja.concorrente_1.margem_percentual = 42;
                await JKImportacoesCacheMargens.salvar({ listaId: 'A', storeId: 'store-A', sku: '001', ...salvo });
            });
            await env.page.waitForFunction(() => document.getElementById('vMargemMlb1').textContent === 'Margem: 42,00%');
            assert.strictEqual(env.state.calls.length, chamadas);
            assert.strictEqual(env.state.patches.length, patches, 'A análise compatível da outra aba já está pronta.');

            await env.page.evaluate(async () => {
                const salvo = structuredClone(window.fixtureRegistroMargem);
                salvo.calculadoEm = Date.now() - 901000;
                await JKImportacoesCacheMargens.salvar({ listaId: 'A', storeId: 'store-A', sku: '001', ...salvo });
            });
            await env.page.waitForFunction(() => /^Última margem: .+%/.test(document.getElementById('vMargemMlb1').textContent));
            await env.page.evaluate(() => window.dispatchEvent(new CustomEvent('jk:cache-persistente-invalidado', {
                detail: { tags: ['analises_importacao'], origem: 'storage', revogado: true },
            })));
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(), 'Margem: -',
                'Revogação mantém a limpeza imediata das ofertas.');
        });

        await run(browser, 'cache financeiro aplica resposta que cruzou 61s e confere preços em segundo plano', opcoesFinanceiras({
            compact: true,
            complement: async ({ pathname, state }) => {
                if (pathname !== '/api/medias-compras/concorrentes-links') return undefined;
                if (state.patches.length) {
                    const pendente = gate(); state.pending.push(pendente); await pendente.promise;
                }
                return { ...fontesFinanceiras(), consultado_em_ms: instante };
            },
            patch: async ({ payload, state }) => {
                const pendente = gate(); state.pending.push(pendente); await pendente.promise;
                return respostaFinanceira(payload);
            },
        }), async env => {
            await env.page.clock.setFixedTime(new Date(instante));
            await open(env);
            await waitUntil(() => env.state.patches.length === 1 && env.state.pending.length === 1);
            await env.page.clock.setFixedTime(new Date(instante + 61000));
            env.state.pending[0].resolve();
            await env.page.waitForFunction(() => /^Última margem: .+%/.test(document.getElementById('vMargemMlb1').textContent));
            await waitUntil(() => env.state.pending.length === 2);
            assert.strictEqual(env.state.patches.length, 1);
            const salvo = await env.page.evaluate(() => JKImportacoesCacheMargens.ler({ listaId: 'A', storeId: 'store-A', sku: '001' }));
            assert(salvo?.analise, 'O resultado válido permanece salvo enquanto a conferência está pendente.');
            assert.strictEqual(salvo.calculadoEm, instante + 61000);
        });

        await run(browser, 'consulta compacta reaproveita análise válida e expira margem sem perder preço', opcoesFinanceiras({
            compact: ({ id, saved, state }) => {
                const dados = detalheCompacto(id, saved);
                if (state.phase === 'different-seller') dados.anuncios_identidade.seller_id = 'seller-new';
                return dados;
            },
            complement: ({ pathname, state, url }) => {
                if (pathname !== '/api/medias-compras/concorrentes-links') return undefined;
                if (state.phase === 'fail' || state.phase === 'different-seller') {
                    return { status: 502, body: { detail: 'Anúncios indisponíveis' } };
                }
                const resposta = { ...fontesFinanceiras(url.searchParams.get('lista_id')), fontes_versao: 7,
                    anuncios_loja_seller_id: 'seller-store-A', anuncios_loja_site_id: 'MLB',
                    consultado_em_ms: state.phase === 'changed' ? instante + 61000 : instante };
                if (state.phase === 'changed') resposta.concorrentes_preco.concorrente_1 = 'R$ 330,00';
                return resposta;
            },
        }), async env => {
            await env.page.clock.setFixedTime(new Date(instante));
            await open(env);
            const margem = env.page.locator('#vMargemMlb1');
            await waitUntil(() => env.page.evaluate(async () =>
                Boolean((await JKCachePersistente.ler('importacoes:SKU:A:001:analise:store-A'))?.dados?.analise)),
                'A análise inicial deve estar salva antes de reabrir o SKU.');
            await env.page.waitForFunction(() => document.getElementById('vMargemMlb1').textContent.includes('%'));
            const primeiraMargem = await margem.textContent();
            assert.strictEqual(env.state.patches.length, 1);

            await open(env);
            await env.page.waitForFunction(() => document.getElementById('vMargemMlb1').textContent.includes('%')
                && /^Preços consultados/.test(document.getElementById('analiseSkuStatus').textContent));
            assert.strictEqual(await margem.textContent(), primeiraMargem);
            assert.strictEqual(env.state.patches.length, 1, 'Reabrir uma análise válida não deve gerar novo PATCH.');

            env.state.phase = 'fail';
            await env.page.clock.setFixedTime(new Date(instante + 61000));
            await open(env);
            await env.page.waitForFunction(() =>
                /indispon|possível|salv/i.test(document.getElementById('analiseSkuStatus').textContent)
                && document.getElementById('vMlb1').textContent.includes('300')
                && /^Última margem: .+%/.test(document.getElementById('vMargemMlb1').textContent));
            assert.strictEqual(env.state.patches.length, 1);

            env.state.phase = 'changed';
            await open(env);
            await env.page.waitForFunction(() => /^Margem: .+%/.test(document.getElementById('vMargemMlb1').textContent));
            assert.strictEqual(env.state.patches.length, 2);
            assert.strictEqual(env.state.patches[1].payload.precos_anuncios_loja.concorrente_1, 330);
            await waitUntil(() => env.page.evaluate(async () =>
                (await JKCachePersistente.ler('importacoes:SKU:A:001:analise:store-A'))?.dados?.analise
                    ?.margens_anuncios_loja?.concorrente_1?.preco_venda === 330),
                'A cópia da análise deve conter o preço renovado.');

            env.state.phase = 'different-seller';
            await open(env);
            await env.page.waitForFunction(() =>
                /indispon/i.test(document.getElementById('analiseSkuStatus').textContent));
            assert.strictEqual(await margem.textContent(), 'Margem: -');
            assert.strictEqual(await env.page.locator('#vMlb1').textContent(), '-');
            assert.strictEqual(env.state.patches.length, 2);
        });

        await run(browser, 'consulta compacta renova anúncios vencidos com o detalhe aberto', opcoesFinanceiras({
            compact: true,
            complement: ({ pathname, state }) => {
                if (pathname !== '/api/medias-compras/concorrentes-links') return undefined;
                if (state.phase === 'fail') return { status: 502, body: { detail: 'Fonte indisponível' } };
                return { ...fontesFinanceiras(), fontes_versao: 7, anuncios_loja_seller_id: 'seller-store-A',
                    anuncios_loja_site_id: 'MLB', consultado_em_ms: instante };
            },
        }), async env => {
            await env.page.clock.install({ time: new Date(instante) });
            await open(env);
            await env.page.waitForFunction(() => document.getElementById('vMargemMlb1').textContent.includes('%')
                && /^Preços consultados/.test(document.getElementById('analiseSkuStatus').textContent));
            env.state.phase = 'fail';
            await env.page.clock.fastForward(61000);
            await env.page.waitForFunction(() => /indispon/i.test(document.getElementById('analiseSkuStatus').textContent));
            assert.strictEqual(env.state.complements.filter(pathname => pathname.endsWith('/concorrentes-links')).length, 2);
            assert.match(await env.page.locator('#vMargemMlb1').textContent(), /^Última margem: .+%/);
            assert.notStrictEqual(await env.page.locator('#vMlb1').textContent(), '-');
            assert.notStrictEqual(await env.page.locator('#vValorUnitarioProduto').textContent(), '-');
            assert.strictEqual(env.state.patches.length, 1);
        });

        await run(browser, 'margem compacta mantém os cartões compatíveis enquanto atualiza', opcoesFinanceiras({
            compact: true,
            complement: async ({ pathname, state }) => {
                if (pathname !== '/api/medias-compras/concorrentes-links') return undefined;
                const renovando = state.phase === 'renovar';
                if (renovando) {
                    const espera = gate();
                    state.pending.push(espera);
                    await espera.promise;
                }
                const fontes = { ...fontesFinanceiras(), fontes_versao: 7,
                    anuncios_loja_seller_id: 'seller-store-A', anuncios_loja_site_id: 'MLB',
                    consultado_em_ms: instante + (renovando ? 61000 : 0) };
                if (renovando) fontes.concorrentes_preco.concorrente_1 = 'R$ 330,00';
                return fontes;
            },
            patch: async ({ payload, state }) => {
                if (state.phase === 'renovar') {
                    const espera = gate();
                    state.pending.push(espera);
                    await espera.promise;
                }
                const resposta = respostaFinanceira(payload);
                if (state.phase === 'renovar') {
                    resposta.analise_concorrentes.margens.concorrente_1 = {
                        financeiro_exato: false, motivo_indisponivel: 'Frete indisponível nesta consulta',
                    };
                }
                return resposta;
            },
        }), async env => {
            await env.page.clock.install({ time: new Date(instante) });
            await open(env);
            const propria = env.page.locator('#vMargemMlb1');
            const mercado = env.page.locator('#vMargemConcorrente1');
            await env.page.waitForFunction(() =>
                /^Margem: .+%/.test(document.getElementById('vMargemMlb1').textContent)
                && /^Margem: .+%/.test(document.getElementById('vMargemConcorrente1').textContent));
            const valorAnterior = (await propria.textContent()).replace('Margem: ', '');
            env.state.phase = 'renovar';
            await env.page.clock.fastForward(61000);
            await waitUntil(() => env.state.pending.length === 1);
            assert.strictEqual(await propria.textContent(), 'Última margem: ' + valorAnterior);
            assert.match(await mercado.textContent(), /^Última margem: .+%/);
            env.state.pending[0].resolve();
            await waitUntil(() => env.state.pending.length === 2);
            assert.strictEqual(await propria.textContent(), 'Margem: -', 'Preço alterado exige outro cálculo no cartão afetado.');
            assert.match(await mercado.textContent(), /^Última margem: .+%/);
            env.state.pending[1].resolve();
            await env.page.waitForFunction(() => /^Margem: .+%/.test(document.getElementById('vMargemMlb1').textContent));
            assert.strictEqual(env.state.patches.length, 2);
            assert.notStrictEqual(await propria.textContent(), 'Margem: ' + valorAnterior);
            assert.match(await mercado.textContent(), /^Última margem: .+%/);
            assert.match(await mercado.getAttribute('title'), /Frete indisponível nesta consulta/);
        });

        await run(browser, 'margem compacta exibe a prévia própria antes dos concorrentes', opcoesFinanceiras({
            compact: true, proprios: true,
            complement: async ({ pathname, state, url }) => {
                if (pathname !== '/api/medias-compras/concorrentes-links') return undefined;
                const fontes = { ...fontesFinanceiras(), fontes_versao: 7,
                    anuncios_loja_seller_id: 'seller-store-A', anuncios_loja_site_id: 'MLB' };
                if (url.searchParams.get('somente_proprios') === 'true') {
                    return { ...fontes, concorrentes: {}, concorrentes_valores: {} };
                }
                const espera = gate();
                state.pending.push(espera);
                await espera.promise;
                return fontes;
            },
        }), async env => {
            await open(env);
            await env.page.waitForFunction(() => /^Margem: .+%/.test(document.getElementById('vMargemMlb1').textContent));
            assert.strictEqual(await env.page.locator('#vMargemConcorrente1').textContent(), 'Margem: -');
            assert.strictEqual(env.state.previas.length, 1);
            assert.strictEqual(env.state.patches.length, 0, 'A prévia é somente leitura.');
            env.state.pending[0].resolve();
            await env.page.waitForFunction(() => /^Margem: .+%/.test(document.getElementById('vMargemConcorrente1').textContent));
            assert.strictEqual(env.state.patches.length, 1);
        });

        await run(browser, 'margem compacta valida a cópia sem esperar a consulta completa', opcoesFinanceiras({
            compact: async ({ id, saved, state }) => {
                if (!saved && state.phase === 'reabrir') {
                    const espera = gate();
                    state.pending.push(espera);
                    await espera.promise;
                }
                return detalheCompacto(id, saved, { revisao_fontes_margem: 'fontes-atuais' });
            },
            validarMargem: ({ id }) => ({ revisao_fontes_margem: 'fontes-atuais',
                anuncios_identidade: detalheCompacto(id).anuncios_identidade }),
            complement: ({ pathname }) => pathname === '/api/medias-compras/concorrentes-links'
                ? { ...fontesFinanceiras(), fontes_versao: 7,
                    anuncios_loja_seller_id: 'seller-store-A', anuncios_loja_site_id: 'MLB' } : undefined,
        }), async env => {
            await open(env);
            await waitUntil(() => env.page.evaluate(async () =>
                Boolean((await JKCachePersistente.ler('importacoes:SKU:A:001:analise:store-A'))?.dados?.analise)),
                'A análise inicial deve estar salva antes de reabrir o SKU.');
            const margemSalva = await env.page.locator('#vMargemMlb1').textContent();
            assert.match(margemSalva, /^Margem: .+%/);
            env.state.phase = 'reabrir';
            await open(env);
            await env.page.waitForFunction(() =>
                !contextoDetalheSku.listaAtualizada
                && /^Última margem: .+%/.test(document.getElementById('vMargemMlb1').textContent));
            assert.strictEqual(await env.page.locator('#vMargemMlb1').textContent(),
                margemSalva.replace(/^Margem:/, 'Última margem:'));
            assert.strictEqual(env.state.calls.filter(call => call.kind === 'compact-validation').length, 1);
            assert.strictEqual(env.state.patches.length, 1);
            env.state.pending[0].resolve();
            await env.page.waitForFunction(() =>
                contextoDetalheSku.listaAtualizada
                && /^Margem: .+%/.test(document.getElementById('vMargemMlb1').textContent));
        });

        await run(browser, 'consulta compacta descarta resposta de uma loja que o usuário deixou', {
            compact: async ({ id, saved, state }) => {
                if (id !== 'A' || saved) return detalheCompacto(id, saved);
                const pendente = gate();
                state.pending.push(pendente);
                await pendente.promise;
                return { status: 403, body: { detail: 'Negação antiga de A' } };
            },
        }, async env => {
            await open(env);
            await visibleSaved(env);
            await env.page.evaluate(() => {
                history.replaceState({}, '', '?lista_id=B&sku=001');
                void carregarDetalheSku();
            });
            await env.page.waitForFunction(() =>
                document.getElementById('vTituloPt').textContent === 'Cadastro B'
                && document.getElementById('vValorUnitarioProduto').textContent !== '-');
            env.state.pending.forEach(item => item.resolve());
            await env.page.waitForLoadState('networkidle');
            assert.strictEqual(await env.page.locator('#vTituloPt').textContent(), 'Cadastro B');
            assert.strictEqual(await env.page.locator('#erro').textContent(), '');
        });

        console.log('SKU: dados salvos, fila em segundo plano, cache, prazos e isolamento: OK');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
