'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const host = 'http://jk.test/medias_compras.html';

async function fixture(browser, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(options => {
    const tenant = 'tenant-performance';
    localStorage.setItem('user_data', JSON.stringify({ client_id: tenant, username: 'synthetic-user' }));
    localStorage.setItem('access_token', 'synthetic-token');
    localStorage.setItem('medias_compras_skus_ocultos_' + tenant, '["SKU-SHARED"]');
    const nativeFetch = window.fetch.bind(window);
    const calls = [], plans = new Map(), pending = new Map(), flashes = [];
    const stores = [{ nome: 'Loja A', store_id: 'store-a' }, { nome: 'Loja B', store_id: 'store-b' }];
    const hidden = { 'store-a': ['SKU-A'], 'store-b': ['SKU-B'] };
    const item = sku => ({ sku, titulo_anuncio: sku, vendas_mensais: {}, total_vendas_periodo: 4,
      media_mensal: 1, saldo_atual_estoque: 5, estoque_em_transito: 0, posicao_estoque: 5, compra_sugerida: 0 });
    const summary = store => ({ id: store || 'all', nome_lista: 'Pedido ' + (store || 'all'), loja: store,
      store_id: store, itens: [], skus: [], total_itens: 0 });
    const plan = (key, value) => { const queue = plans.get(key) || []; queue.push(value); plans.set(key, queue); };
    if (options.holdInit) plan('stores', { phase: 'fetch' });
    if (options.fail) plan(options.fail, { status: 503 });
    new MutationObserver(() => {
      const state = window.JKMedias?.state;
      if (state?.abaAtual !== 'lista') return;
      const text = document.querySelector('#tblResultado tbody')?.textContent || '';
      const forbidden = hidden[state.storeIdSelecionado]?.find(sku => text.includes(sku));
      if (forbidden) flashes.push([state.storeIdSelecionado, forbidden]);
    }).observe(document, { subtree: true, childList: true, characterData: true });
    window.fetch = async (input, init = {}) => {
      const url = new URL(String(input), location.href);
      if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init);
      const headers = new Headers(init.headers);
      if (headers.get('authorization') !== 'Bearer synthetic-token' || headers.get('x-client-id') !== tenant) throw new Error('Missing synthetic tenant/auth');
      const method = init.method || 'GET';
      const store = url.searchParams.get('store_id') || '';
      const prefs = url.pathname === '/api/medias-compras/preferencias-skus-ocultos';
      if (!['GET', 'PATCH', 'DELETE'].includes(method) && !(prefs && method === 'PUT')) throw new Error('Unexpected mutation');
      let key, body;
      if (method === 'PATCH' && url.pathname.endsWith('/status')) { key = 'status'; body = { lista: { ...summary('store-a'), status: 'Pedido Aprovado' } }; }
      else if (method === 'DELETE' && url.pathname.endsWith('/store-a')) { key = 'delete'; body = { success: true }; }
      else if (url.pathname === '/api/lojas') { key = 'stores'; body = stores; }
      else if (prefs) {
        key = 'prefs:' + method + ':' + store;
        if (!stores.some(s => s.store_id === store && s.nome === url.searchParams.get('loja'))) {
          calls.push({ key, invalidScope: true });
          throw new Error('Preferências sem loja válida');
        }
        body = { store_id: store, skus_ocultos: hidden[store] };
      }
      else if (url.pathname.endsWith('/visao')) { key = 'view:' + store + ':' + url.searchParams.get('meses'); body = { colunas_meses: [], itens: ['SKU-VISIBLE', 'SKU-A', 'SKU-B', 'SKU-SHARED'].map(item) }; }
      else if (url.pathname.endsWith('/listas-pedidos')) { key = 'summaries:' + store; body = { listas: [summary(store)] }; }
      else throw new Error('Unexpected API: ' + url.pathname);
      const selected = (plans.get(key) || []).shift() || {};
      const call = { index: calls.length, key, aborted: false, finished: false, hasSignal: !!init.signal };
      calls.push(call);
      const wait = () => new Promise((resolve, reject) => pending.set(call.index, { resolve, reject }));
      init.signal?.addEventListener('abort', () => {
        call.aborted = true;
        if (!selected.ignoreAbort && pending.has(call.index)) {
          pending.get(call.index).reject(new DOMException('Synthetic abort', 'AbortError'));
          pending.delete(call.index);
        }
      });
      if (selected.phase === 'fetch') await wait();
      if (prefs && method === 'PUT' && !selected.status) {
        hidden[store] = JSON.parse(init.body).skus_ocultos;
        body.skus_ocultos = hidden[store];
      }
      return { ok: (selected.status || 200) < 400, status: selected.status || 200, headers: new Headers(),
        json: async () => {
          if (selected.phase === 'body') await wait();
          call.finished = true;
          return selected.body || body;
        } };
    };
    window.__performanceHarness = { calls, flashes, hidden, plan,
      release(index, error) {
        const current = pending.get(index);
        if (!current) throw new Error('No pending request ' + index);
        pending.delete(index);
        if (error) current.reject(new Error(error)); else current.resolve();
      }, pending: () => [...pending.keys()] };
  }, options);
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://jk.test') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    if (url.pathname === '/medias_compras.html') return route.fulfill({ status: 200, contentType: 'text/html', body: fs.readFileSync(path.join(root, 'static/medias_compras.html'), 'utf8') });
    if (url.pathname.startsWith('/medias_compras/')) return route.fulfill({ status: 200, contentType: url.pathname.endsWith('.css') ? 'text/css' : 'application/javascript', body: fs.readFileSync(path.join(root, 'static', url.pathname.slice(1)), 'utf8') });
    if (url.pathname === '/auth.js') return route.fulfill({ status: 200, contentType: 'application/javascript', body: 'window.verificarSessao=()=>true;window.obterAuthHeaders=()=>({Authorization:"Bearer synthetic-token","X-Client-ID":"tenant-performance"});' });
    return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
  });
  await page.goto(host);
  if (!options.holdInit) await ready(page);
  return { page, context, errors };
}
async function ready(page) { await page.waitForFunction(() => document.querySelector('#status').textContent === '' && document.querySelector('#tblResultado tbody').textContent.includes('SKU-VISIBLE')); }
async function settle(page) { await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); }
async function calls(page, prefix) { return page.evaluate(prefix => __performanceHarness.calls.filter(call => call.key.startsWith(prefix)), prefix); }
async function plan(page, key, value) { await page.evaluate(({ key, value }) => __performanceHarness.plan(key, value), { key, value }); }
async function release(page, index, error) { await page.evaluate(({ index, error }) => __performanceHarness.release(index, error), { index, error }); await settle(page); }
async function store(page, name) { await page.locator('#lojaBotoes button').filter({ hasText: 'Loja ' + name }).click(); }
async function lists(page) { await page.locator('#btnAbaListasPedidos').click(); await page.locator('.lista-item').waitFor(); }
async function assertClean(test) {
  assert.deepStrictEqual(test.errors, []);
  assert.deepStrictEqual(await test.page.evaluate(() => __performanceHarness.flashes), []);
  assert.deepStrictEqual((await calls(test.page, 'prefs:')).filter(call => call.invalidScope), []);
}

async function testConsolidatedInit(browser) {
  const test = await fixture(browser, { holdInit: true });
  try {
    await test.page.waitForFunction(() => __performanceHarness.calls.some(call => call.key === 'stores'), null, { timeout: 700 });
    assert.strictEqual((await calls(test.page, 'view:')).length, 0);
    await release(test.page, 0);
    await ready(test.page);
    assert.strictEqual((await calls(test.page, 'view:')).length, 1);
    assert.strictEqual((await calls(test.page, 'prefs:')).length, 0);
    assert.strictEqual(await test.page.locator('#tblResultado [data-jk-virtual-row]').count(), 4);
    assert.strictEqual(await test.page.locator('#tblResultado [data-jk-action="ocultar-sku"]:enabled').count(), 0);
    await assertClean(test);
  } finally { await test.context.close(); }
  const failed = await fixture(browser, { fail: 'stores' });
  try { assert.strictEqual((await calls(failed.page, '')).length, 2); await assertClean(failed); }
  finally { await failed.context.close(); }
}
async function testStoreInteractionGate(browser) {
  const test = await fixture(browser);
  try {
    await plan(test.page, 'prefs:GET:store-a', { phase: 'fetch' });
    await store(test.page, 'A'); await test.page.locator('#btnPeriodo12').click(); await settle(test.page);
    assert.strictEqual((await calls(test.page, 'view:store-a:')).length, 0, 'Store/period clicks must await preferences.');
    const pending = await calls(test.page, 'prefs:GET:store-a');
    assert.strictEqual(pending.length, 1);
    await release(test.page, pending[0].index); await ready(test.page);
    assert.strictEqual((await calls(test.page, 'view:store-a:12')).length, 1);
    await assertClean(test);
  } finally { await test.context.close(); }
}
async function testLatePreferences(browser) {
  const test = await fixture(browser);
  const { page } = test;
  try {
    await plan(page, 'prefs:GET:store-a', { phase: 'body', ignoreAbort: true });
    await store(page, 'A');
    await page.waitForFunction(() => __performanceHarness.pending().length === 1);
    const old = (await calls(page, 'prefs:GET:store-a'))[0];
    await store(page, 'B'); await ready(page);
    await release(page, old.index);
    assert.strictEqual((await calls(page, 'view:store-a:')).length, 0, 'A resposta atrasada não deve iniciar a visão da loja anterior.');
    assert.strictEqual(await page.locator('#tblResultado [data-virtual-key="SKU-A"]').count(), 1);
    assert.strictEqual(await page.locator('#tblResultado [data-virtual-key="SKU-B"]').count(), 0);
    await page.locator('#btnAbaOcultados').click();
    assert.deepStrictEqual(await page.locator('#tblResultado [data-jk-virtual-row] td:first-child').allTextContents(), ['SKU-B']);
    await assertClean(test);
  } finally { await test.context.close(); }
}
async function testHiddenSkusPerStore(browser) {
  const test = await fixture(browser);
  const { page } = test;
  const row = page.locator('#tblResultado [data-virtual-key="SKU-SHARED"]');
  const alerts = [];
  page.on('dialog', dialog => {
    alerts.push(dialog.message());
    return alerts.length === 1 ? dialog.dismiss() : dialog.accept();
  });
  const hide = async () => {
    await row.locator('[data-jk-action="ocultar-sku"]').click();
    await row.waitFor({ state: 'detached' });
  };
  try {
    await store(page, 'A'); await ready(page);
    await row.locator('[data-jk-action="ocultar-sku"]').click();
    assert.match(alerts[0], /SKU-SHARED.*Loja A/);
    assert.match(alerts[0], /5 un\. em estoque físico/);
    assert.strictEqual(await row.count(), 1, 'Cancelar deve manter o SKU na tabela.');
    assert.strictEqual((await calls(page, 'prefs:PUT:')).length, 0, 'Cancelar não grava preferências.');
    await hide();
    await page.waitForFunction(() => __performanceHarness.hidden['store-a'].includes('SKU-SHARED'));
    await store(page, 'B'); await ready(page);
    assert.strictEqual(await row.count(), 1, 'Ocultar na loja A deve manter o SKU na loja B.');
    await hide();
    assert.match(alerts.at(-1), /SKU-SHARED.*Loja B/);
    await page.locator('#lojaBotoes button').filter({ hasText: 'Todas as lojas' }).click(); await ready(page);
    assert.strictEqual(await row.count(), 1, 'O consolidado deve exibir até os SKUs ocultos nas duas lojas.');
    await store(page, 'A'); await ready(page);
    assert.strictEqual(await row.count(), 0);
    await page.locator('#btnAbaOcultados').click();
    await row.locator('[data-jk-action="reexibir-sku"]').click();
    await row.waitFor({ state: 'detached' });
    assert.strictEqual(alerts.length, 3, 'Reexibir deve dispensar a confirmação.');
    await page.locator('#btnAbaLista').click(); await row.waitFor();
    await store(page, 'B'); await ready(page);
    assert.strictEqual(await row.count(), 0, 'Reexibir na loja A deve preservar a ocultação da loja B.');
    assert.deepStrictEqual(await page.evaluate(() => __performanceHarness.hidden), {
      'store-a': ['SKU-A'], 'store-b': ['SKU-B', 'SKU-SHARED'],
    });
    await assertClean(test);
  } finally { await test.context.close(); }
}
async function testAvisoPedidosOcultacao(browser) {
  const test = await fixture(browser);
  const { page } = test;
  const alerts = [];
  page.on('dialog', dialog => {
    alerts.push(dialog.message());
    return dialog.dismiss();
  });
  const hide = sku => page.locator('#tblResultado [data-jk-action="ocultar-sku"][data-sku="' + sku + '"]').click();
  try {
    await plan(page, 'view:store-a:6', { body: { colunas_meses: [], itens: [
      { sku: 'SKU-VISIBLE', saldo_atual_estoque: 0, estoque_em_transito: 0, compra_sugerida: 20 },
      { sku: '8', saldo_atual_estoque: 99 },
      { sku: '008', saldo_atual_estoque: -4, estoque_em_transito: 10, transito_confirmado: 3, transito_em_analise_quantidade: 0 },
      { sku: '009', saldo_atual_estoque: 0, transito_confirmado: 0, transito_em_analise_quantidade: 7 },
      { sku: '010', saldo_atual_estoque: 0, estoque_em_transito: 10, transito_confirmado: 0, transito_em_analise_quantidade: 0 },
    ] } });
    await store(page, 'A'); await ready(page);
    await hide('008');
    assert.match(alerts[0], /SKU 008.*Loja A/);
    assert.match(alerts[0], /3 un\. a receber/);
    assert.doesNotMatch(alerts[0], /10 un\.|estoque físico/);
    await hide('009');
    assert.match(alerts[1], /7 un\..*análise/);
    assert.strictEqual((await calls(page, 'prefs:PUT:')).length, 0);
    await hide('010');
    await hide('SKU-VISIBLE');
    assert.strictEqual(alerts.length, 2, 'Pedido recebido ou sugestão de compra não exigem aviso.');
    assert.deepStrictEqual(await page.evaluate(() => __performanceHarness.hidden['store-a']), ['SKU-A', '010', 'SKU-VISIBLE']);
    await assertClean(test);
  } finally { await test.context.close(); }
}
async function testPendingStoreSave(browser) {
  const test = await fixture(browser);
  const { page } = test;
  const row = page.locator('#tblResultado [data-virtual-key="SKU-SHARED"]');
  try {
    await store(page, 'A'); await ready(page);
    await plan(page, 'prefs:PUT:store-a', { phase: 'fetch' });
    page.once('dialog', dialog => dialog.accept());
    await row.locator('[data-jk-action="ocultar-sku"]').click();
    await page.waitForFunction(() => __performanceHarness.pending().length === 1);
    const saving = (await calls(page, 'prefs:PUT:store-a'))[0];
    await store(page, 'B'); await ready(page);
    assert.strictEqual(await row.count(), 1);
    await store(page, 'A'); await settle(page);
    assert.strictEqual((await calls(page, 'prefs:GET:store-a')).length, 1, 'Reabrir a loja deve aguardar a gravação pendente.');
    await release(page, saving.index); await ready(page);
    assert.strictEqual(await row.count(), 0);
    await store(page, 'B'); await ready(page);
    await plan(page, 'prefs:GET:store-a', { status: 503 });
    await store(page, 'A'); await ready(page);
    assert.strictEqual(await row.count(), 0, 'Em falha de rede, a última lista confirmada deve ser da loja A.');
    assert.strictEqual(await page.locator('#tblResultado [data-virtual-key="SKU-B"]').count(), 1);
    assert.strictEqual(await page.locator('#tblResultado [data-jk-action="ocultar-sku"]:enabled').count(), 0);
    await assertClean(test);
  } finally { await test.context.close(); }
}
async function testLateMutationRefreshesCurrentStore(browser) {
  for (const action of ['status', 'delete']) {
    const test = await fixture(browser);
    try {
      await lists(test.page); await store(test.page, 'A');
      await test.page.locator('.lista-item').filter({ hasText: 'Pedido store-a' }).waitFor();
      await plan(test.page, action, { phase: 'fetch' });
      await test.page.evaluate(action => {
        window.confirm = () => true;
        if (action === 'status') void atualizarStatusListaPedido('store-a', 'Pedido Aprovado');
        else void excluirListaPedido('store-a', 'Pedido A', 'Lista gerada');
      }, action); await settle(test.page);
      const mutation = (await calls(test.page, action)).at(-1);
      await plan(test.page, 'summaries:store-b', { phase: 'body', ignoreAbort: true });
      await store(test.page, 'B'); await settle(test.page);
      const previous = (await calls(test.page, 'summaries:store-b')).at(-1);
      assert.strictEqual(await test.page.locator('.lista-item').count(), 0, 'Previous store cards must not remain clickable while loading another store.');
      assert.strictEqual(await test.page.evaluate(() => listasPedidosResumo.length), 0);
      await release(test.page, mutation.index);
      await test.page.locator('.lista-item').filter({ hasText: 'Pedido store-b' }).waitFor();
      await release(test.page, previous.index);
      assert.deepStrictEqual(await test.page.evaluate(() => listasPedidosResumo.map(item => item.store_id)), ['store-b']);
      assert(!(await test.page.locator('#statusListaPedido').innerText()).startsWith('Carregando'));
      await assertClean(test);
    } finally { await test.context.close(); }
  }
}
async function testActiveTab(browser) {
  const test = await fixture(browser);
  try {
    await lists(test.page);
    const before = (await calls(test.page, 'view:')).length;
    await store(test.page, 'A');
    await test.page.locator('.lista-item').filter({ hasText: 'Pedido store-a' }).waitFor();
    await test.page.locator('#btnPeriodo12').click(); await settle(test.page);
    assert.strictEqual((await calls(test.page, 'view:')).length, before, 'Lists must not load hidden view.');
    await test.page.locator('#btnAbaLista').click(); await ready(test.page);
    assert.strictEqual((await calls(test.page, 'view:store-a:12')).length, 1);
    await test.page.locator('#btnAbaOcultados').click(); await settle(test.page);
    assert.strictEqual((await calls(test.page, 'view:')).length, before + 1);
    assert.deepStrictEqual(test.errors, []);
  } finally { await test.context.close(); }
}
async function testNoOldScopeFlash(browser) {
  const test = await fixture(browser);
  try {
    await lists(test.page); await store(test.page, 'A');
    await test.page.locator('.lista-item').filter({ hasText: 'Pedido store-a' }).waitFor();
    await plan(test.page, 'view:store-a:6', { phase: 'body', ignoreAbort: true });
    await test.page.locator('#btnAbaLista').click(); await settle(test.page);
    assert(!(await test.page.locator('#tblResultado tbody').textContent()).includes('SKU-VISIBLE'), 'Previous store must not appear under the new filter.');
    assert.strictEqual(await test.page.evaluate(() => itensVisaoAtual.length), 0, 'Purchase actions must not use rows from the previous store.');
    const pending = (await calls(test.page, 'view:store-a:6')).at(-1);
    await release(test.page, pending.index); await ready(test.page);
    await plan(test.page, 'view:store-a:6', { phase: 'body', ignoreAbort: true });
    await store(test.page, 'A'); await settle(test.page);
    const sameScope = (await calls(test.page, 'view:store-a:6')).at(-1);
    assert(sameScope.index > pending.index, 'Clicking current store after completion must still allow a fresh read.');
    assert((await test.page.locator('#tblResultado tbody').textContent()).includes('SKU-VISIBLE'), 'Same-scope refresh should preserve visible rows.');
    await release(test.page, sameScope.index); await ready(test.page);
    await assertClean(test);
  } finally { await test.context.close(); }
}
async function testDedupe(browser) {
  const test = await fixture(browser);
  try {
    const before = (await calls(test.page, 'view:')).length;
    await plan(test.page, 'view::6', { phase: 'body', ignoreAbort: true });
    await test.page.evaluate(() => { void carregarVisao(6); void carregarVisao(6); void carregarVisao(6); });
    await settle(test.page);
    const pending = await calls(test.page, 'view:');
    assert.strictEqual(pending.length, before + 1, 'Same view must share pending work.');
    await release(test.page, pending.at(-1).index); await ready(test.page);
    await lists(test.page);
    const count = (await calls(test.page, 'summaries:')).length;
    await plan(test.page, 'summaries:', { phase: 'body', ignoreAbort: true });
    await test.page.evaluate(() => { void carregarListasPedidos(); void carregarListasPedidos(); void carregarListasPedidos(); });
    await settle(test.page);
    const summaries = await calls(test.page, 'summaries:');
    assert.strictEqual(summaries.length, count + 1, 'Same summary must share pending work.');
    assert.strictEqual(await test.page.locator('.lista-item').count(), 1, 'Same-scope refresh should preserve cards.');
    await release(test.page, summaries.at(-1).index);
    await assertClean(test);
  } finally { await test.context.close(); }
}
async function testSummaryRace(browser) {
  for (const phase of ['fetch', 'body', 'error']) {
    const test = await fixture(browser);
    try {
      await lists(test.page);
      await plan(test.page, 'summaries:store-a', { phase: phase === 'fetch' ? 'fetch' : 'body', ignoreAbort: true });
      await store(test.page, 'A'); await settle(test.page);
      const old = (await calls(test.page, 'summaries:store-a')).at(-1);
      await store(test.page, 'B');
      await test.page.locator('.lista-item').filter({ hasText: 'Pedido store-b' }).waitFor();
      const status = await test.page.locator('#statusListaPedido').innerText();
      await release(test.page, old.index, phase === 'error' ? 'Old failure' : undefined);
      assert.strictEqual(await test.page.evaluate(() => storeIdSelecionado), 'store-b');
      assert.deepStrictEqual(await test.page.evaluate(() => listasPedidosResumo.map(item => item.store_id)), ['store-b']);
      assert.strictEqual(await test.page.locator('#statusListaPedido').innerText(), status);
      assert.strictEqual((await calls(test.page, 'summaries:store-a')).at(-1).aborted, true);
      await assertClean(test);
    } finally { await test.context.close(); }
  }
}
async function testForceRefresh(browser) {
  const test = await fixture(browser);
  try {
    await lists(test.page);
    await plan(test.page, 'summaries:', { phase: 'body', ignoreAbort: true, body: { listas: [{ id: 'old', nome_lista: 'Old summary', itens: [] }] } });
    await test.page.evaluate(() => { void carregarListasPedidos(); }); await settle(test.page);
    const old = (await calls(test.page, 'summaries:')).at(-1);
    await test.page.evaluate(() => carregarListasPedidos(true));
    await release(test.page, old.index);
    assert.deepStrictEqual(await test.page.evaluate(() => listasPedidosResumo.map(item => item.id)), ['all']);
    assert.strictEqual((await calls(test.page, 'summaries:')).at(-2).aborted, true);
    await assertClean(test);
  } finally { await test.context.close(); }
}
async function testCancelViewAndInitNavigation(browser) {
  const test = await fixture(browser);
  try {
    await plan(test.page, 'view::6', { phase: 'body', ignoreAbort: true });
    await test.page.evaluate(() => { void carregarVisao(6); }); await settle(test.page);
    const old = (await calls(test.page, 'view:')).at(-1);
    await lists(test.page);
    assert.strictEqual((await calls(test.page, 'view:')).at(-1).aborted, true);
    await release(test.page, old.index);
    assert.strictEqual(await test.page.evaluate(() => abaAtual), 'listas_pedidos');
    await assertClean(test);
  } finally { await test.context.close(); }
  const initial = await fixture(browser, { holdInit: true });
  try {
    await initial.page.waitForFunction(() => __performanceHarness.calls.length === 1);
    await lists(initial.page); await initial.page.locator('#btnPeriodo12').click();
    await release(initial.page, 0);
    assert.strictEqual((await calls(initial.page, 'view:')).length, 0);
    await initial.page.locator('#btnAbaLista').click(); await ready(initial.page);
    assert.strictEqual((await calls(initial.page, 'view::12')).length, 1);
    await assertClean(initial);
  } finally { await initial.context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  let failures = 0;
  try {
    for (const test of [testConsolidatedInit, testStoreInteractionGate, testLatePreferences, testHiddenSkusPerStore, testAvisoPedidosOcultacao, testPendingStoreSave, testActiveTab, testNoOldScopeFlash, testDedupe, testSummaryRace, testForceRefresh, testLateMutationRefreshesCurrentStore, testCancelViewAndInitNavigation]) {
      try { await test(browser); console.log('PASS ' + test.name); }
      catch (error) { failures++; console.error('FAIL ' + test.name + ': ' + error.message); }
    }
  } finally { await browser.close(); }
  if (failures) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
