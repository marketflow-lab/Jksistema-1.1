'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const rowSelector = '#tblResultado tbody tr[data-jk-virtual-row]';
const sku = index => 'SKU-' + String(index).padStart(5, '0');
const skuLegado = 'sku-legado-02';

async function settle(page, frames = 6) {
  await page.evaluate(frames => new Promise(resolve => {
    const tick = () => --frames <= 0 ? resolve() : requestAnimationFrame(tick);
    requestAnimationFrame(tick);
  }), frames);
}

async function fixture(browser, count, { adiarFotos = false, respeitarCancelamento = false, relogio = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [], exports = [], savedHidden = [];
  page.on('pageerror', error => errors.push(error.message));
  if (relogio) await page.clock.install();
  await page.addInitScript(({ adiarFotos, respeitarCancelamento }) => {
    localStorage.setItem('access_token', 'synthetic-token');
    localStorage.setItem('user_data', JSON.stringify({ client_id: 'tenant-virtual', username: 'synthetic-user' }));
    if (!adiarFotos) return;
    const nativo = fetch.bind(window);
    const chamadas = [], respostas = new Map(), falhas = new Map(), invalidacoes = [];
    addEventListener('jk:cache-persistente-invalidado', event => invalidacoes.push(event.detail));
    window.fetch = (input, init = {}) => {
      if (new URL(input, location.href).pathname !== '/api/medias-compras/visao/fotos') return nativo(input, init);
      const chamada = {
        id: chamadas.length, metodo: init.method, body: JSON.parse(init.body),
        auth: new Headers(init.headers).get('authorization'), cancelada: init.signal.aborted,
        montados: [...document.querySelectorAll('#tblResultado [data-jk-virtual-row]')].map(row => row.dataset.virtualKey),
      };
      chamadas.push(chamada);
      init.signal.addEventListener('abort', () => {
        chamada.cancelada = true;
        if (respeitarCancelamento && falhas.has(chamada.id)) {
          falhas.get(chamada.id)(new DOMException('Synthetic abort', 'AbortError'));
          respostas.delete(chamada.id);
          falhas.delete(chamada.id);
        }
      });
      // O transporte de teste ainda pode entregar a resposta após o cancelamento.
      return new Promise((resolve, reject) => {
        respostas.set(chamada.id, resolve);
        falhas.set(chamada.id, reject);
      });
    };
    window.__fotos = {
      chamadas, invalidacoes,
      pendentes: () => [...respostas.keys()],
      responder(id, body, status = 200) {
        respostas.get(id)({ ok: status === 200, status, json: async () => body });
        respostas.delete(id);
        falhas.delete(id);
      },
    };
  }, { adiarFotos, respeitarCancelamento });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/medias_compras.html') {
      let html = fs.readFileSync(path.join(root, 'static/medias_compras.html'), 'utf8');
      if (!html.includes('/medias_compras/tabela-virtual.js')) html = html.replace(
        /(<script[^>]+src="\/medias_compras\/tabela\.js[^>]*><\/script>)/,
        '<script src="/medias_compras/tabela-virtual.js"></script>$1');
      return route.fulfill({ contentType: 'text/html', body: html });
    }
    if (url.pathname.startsWith('/medias_compras/')) return route.fulfill({
      contentType: url.pathname.endsWith('.css') ? 'text/css' : 'application/javascript',
      body: fs.readFileSync(path.join(root, 'static', url.pathname.slice(1))),
    });
    if (adiarFotos && url.pathname === '/cache-persistente.js') return route.fulfill({
      contentType: 'application/javascript', body: fs.readFileSync(path.join(root, 'static/cache-persistente.js')),
    });
    if (url.pathname === '/auth.js') return route.fulfill({ contentType: 'application/javascript',
      body: 'window.verificarSessao=()=>true;window.obterAuthHeaders=()=>({Authorization:"Bearer synthetic-token","X-Client-ID":"tenant-virtual"});' +
        (adiarFotos ? 'window.JKAuthenticatedMedia={normalizarUrlFotoCadastro:foto=>foto,ehUrlProtegidaCadastro:foto=>foto.startsWith("/api/cadastro/")};' : '') });
    if (url.pathname === '/foto.gif') return route.fulfill({
      contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    });
    if (url.pathname === '/api/lojas') return json([{ nome: 'Loja de teste', store_id: 'store-virtual' }]);
    if (url.pathname.endsWith('/listas-pedidos')) return json({ listas: [] });
    if (url.pathname.endsWith('/preferencias-skus-ocultos')) {
      if (route.request().method() === 'PUT') savedHidden.push(route.request().postDataJSON());
      return json({ store_id: url.searchParams.get('store_id'), skus_ocultos: [] });
    }
    if (url.pathname.endsWith('/visao')) {
      const months = Number(url.searchParams.get('meses') || 12);
      const columns = Array.from({ length: months }, (_, i) => ({ key: `2026-${String(i + 1).padStart(2, '0')}` }));
      const storeId = url.searchParams.get('store_id') || '';
      const skusIniciais = adiarFotos ? [sku(1), skuLegado, 'X'.repeat(257)] : [];
      if (adiarFotos) assert.strictEqual(url.searchParams.get('fotos'), 'adiadas');
      return json({
        ...(adiarFotos ? { fotos_adiadas: true, _cache: {
          estado: 'ready', versao: storeId + ':' + months, politica_fotos: 'politica-1', completo: true,
        } } : {}),
        colunas_meses: columns, itens: Array.from({ length: count }, (_, i) => ({
        ...(adiarFotos ? { foto: '' } : {}),
        sku: skusIniciais[i] ?? sku(i + 1), titulo_anuncio: i % 7 === 0 ? 'Descricao longa com muitas palavras '.repeat(10) : 'Produto curto',
        aviso_sem_venda: i % 5 === 0 ? 'Sem venda no periodo' : '', vendas_mensais: {}, total_vendas_periodo: 12,
        media_mensal: 2, saldo_atual_estoque: 4, estoque_em_transito: 5,
        estoque_em_transito_listas: [{ lista_id: 'lista-teste', nome_lista: 'Lista de teste', quantidade: 5 }],
        posicao_estoque: 9, compra_sugerida: 3,
      })) });
    }
    if (url.pathname.endsWith('/gerar-lista-sugestao')) {
      assert.strictEqual(route.request().method(), 'POST');
      exports.push(route.request().postDataJSON());
      return json({ file_id: 'synthetic-export' });
    }
    if (url.pathname.includes('/download/')) return route.fulfill({ contentType: 'application/octet-stream', body: 'synthetic' });
    if (url.pathname.startsWith('/api/')) throw new Error('Unexpected API ' + url.pathname);
    return route.fulfill({ contentType: 'application/javascript', body: '' });
  });
  await page.goto('http://jk.test/medias_compras.html');
  await page.waitForFunction(count => document.querySelector('#tblResultado').dataset.totalRows === String(count)
    && document.querySelector('#status').textContent === '', count);
  if (!adiarFotos) {
    await page.locator('#lojaBotoes .loja-btn').last().click();
    await page.waitForFunction(() => document.querySelector('#status').textContent === '');
    await settle(page);
  }
  return { context, page, errors, exports, savedHidden };
}

async function scrollTo(page, fraction) {
  await page.evaluate(fraction => {
    const wrap = document.getElementById('secaoTabelaPrincipal');
    wrap.scrollTop = (wrap.scrollHeight - wrap.clientHeight) * fraction;
  }, fraction);
  await settle(page);
}

async function visibleAnchor(page) {
  return page.evaluate(() => {
    const root = document.getElementById('secaoTabelaPrincipal');
    const top = root.getBoundingClientRect().top + root.clientTop + document.querySelector('#tblResultado thead').getBoundingClientRect().height;
    const rows = [...document.querySelectorAll('#tblResultado [data-jk-virtual-row]')];
    const row = rows.find(row => row.getBoundingClientRect().bottom > top + 0.5);
    return row && { key: row.dataset.virtualKey, offset: row.getBoundingClientRect().top - top };
  });
}

async function testEdicaoEOcultacaoPreservamRolagem(browser) {
  const f = await fixture(browser, 432);
  const { page } = f;
  const obterRolagem = () => page.evaluate(() => {
    const wrap = document.getElementById('secaoTabelaPrincipal');
    return { horizontal: wrap.scrollLeft, pagina: window.scrollY, topoTabela: wrap.getBoundingClientRect().top };
  });
  const linha = codigo => page.locator(`${rowSelector}[data-virtual-key="${codigo}"]`);

  try {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await scrollTo(page, 0.5);
    await page.evaluate(() => {
      const wrap = document.getElementById('secaoTabelaPrincipal');
      wrap.scrollLeft = wrap.scrollWidth;
    });
    const alvo = await visibleAnchor(page);
    const numeroSku = Number(alvo.key.slice(4));
    const editado = sku(numeroSku + 1);
    const rolagemAntesDeAbrir = await obterRolagem();
    assert(rolagemAntesDeAbrir.pagina > 0 && rolagemAntesDeAbrir.horizontal > 0, 'a página e a tabela devem estar roladas');
    await linha(editado).locator('.compra-sugerida-editavel').click();
    const input = linha(editado).locator('.compra-sugerida-input');
    await input.fill('73');
    const antesDeEditar = await visibleAnchor(page);
    assert.strictEqual(antesDeEditar.key, alvo.key, 'abrir a edição mantém o mesmo SKU no topo visível');
    assert.deepStrictEqual(await obterRolagem(), rolagemAntesDeAbrir, 'abrir a edição mantém a posição da tabela');
    await input.press('Enter');
    await settle(page);
    const depoisDeEditar = await visibleAnchor(page);
    assert.strictEqual(depoisDeEditar.key, antesDeEditar.key, 'confirmar a edição mantém o mesmo SKU no topo visível');
    assert(Math.abs(depoisDeEditar.offset - antesDeEditar.offset) < 3, 'confirmar a edição mantém o deslocamento da linha');
    assert.deepStrictEqual(await obterRolagem(), rolagemAntesDeAbrir, 'confirmar a edição mantém a posição da tabela');
    assert.strictEqual(await linha(editado).locator('.compra-sugerida-editavel').textContent(), '73');

    const ocultar = linha(depoisDeEditar.key).locator('[data-jk-action="ocultar-sku"]');
    await ocultar.scrollIntoViewIfNeeded();
    const antesDeOcultar = await visibleAnchor(page);
    assert.strictEqual(antesDeOcultar.key, depoisDeEditar.key);
    const rolagemAntesDeOcultar = await obterRolagem();
    let aviso;
    page.once('dialog', dialog => {
      aviso = dialog.message();
      return dialog.accept();
    });
    await ocultar.click();
    assert.match(aviso, /4 un\. em estoque físico/);
    assert.match(aviso, /5 un\..*pedidos/);
    await settle(page);
    const depoisDeOcultar = await visibleAnchor(page);
    assert.strictEqual(depoisDeOcultar.key, editado, 'ocultar o primeiro SKU visível mantém a posição na linha seguinte');
    assert(Math.abs(depoisDeOcultar.offset - antesDeOcultar.offset) < 3, 'ocultar o SKU mantém o deslocamento da linha seguinte');
    const rolagemDepoisDeOcultar = await obterRolagem();
    assert.strictEqual(rolagemDepoisDeOcultar.horizontal, rolagemAntesDeOcultar.horizontal, 'ocultar o SKU mantém a posição horizontal');
    assert(Math.abs(rolagemDepoisDeOcultar.topoTabela - rolagemAntesDeOcultar.topoTabela) < 2, 'ocultar o SKU mantém a altura da tabela na janela');
    assert.strictEqual(await linha(antesDeOcultar.key).count(), 0);
    assert(f.savedHidden.some(item => item.skus_ocultos.includes(antesDeOcultar.key)));
    assert.deepStrictEqual(f.errors, []);
    console.log('PASS edição da sugestão e ocultação de SKU mantêm a posição da tabela');
  } finally { await f.context.close(); }
}

async function testLargeTable(browser, count) {
  const f = await fixture(browser, count);
  const { page } = f;
  try {
    assert.strictEqual(await page.evaluate(() => itensVisaoAtual.length), count, 'all records remain available to business operations');
    assert((await page.locator(rowSelector).count()) < Math.min(70, count), 'DOM must remain bounded even below the former 60-item threshold');
    const heights = await page.locator(rowSelector).evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
    assert(Math.max(...heights) - Math.min(...heights) > 30, 'fixture exercises variable row heights');
    await scrollTo(page, 1);
    await page.locator(`${rowSelector}[data-virtual-key="${sku(count)}"]`).waitFor();
    assert((await page.locator(rowSelector).count()) < 70, 'last window stays bounded');
    assert(await page.evaluate(() => {
      const wrap = document.getElementById('secaoTabelaPrincipal');
      const last = document.querySelector('#tblResultado [data-jk-virtual-row]:last-child');
      return last && last.getBoundingClientRect().bottom <= wrap.getBoundingClientRect().bottom + 2;
    }), 'last product can be reached at the end of the continuous scroll');

    await page.evaluate(() => {
      const th = document.querySelector('#headRow th[data-col-key="titulo_anuncio"]');
      aplicarLarguraColunaPorIndice(Number(th.dataset.colIndex), 200);
    });
    await settle(page, 10);
    assert(await page.evaluate(() => {
      const wrap = document.getElementById('secaoTabelaPrincipal');
      const last = document.querySelector('#tblResultado [data-jk-virtual-row]:last-child');
      return last && wrap.scrollHeight - wrap.clientHeight - wrap.scrollTop < 2
        && last.getBoundingClientRect().bottom <= wrap.getBoundingClientRect().bottom + 2;
    }), 'resizing at the bottom keeps the last product visible instead of a spacer');

    await scrollTo(page, 0.5);
    const before = await visibleAnchor(page);
    await page.evaluate(() => {
      const th = document.querySelector('#headRow th[data-col-key="titulo_anuncio"]');
      aplicarLarguraColunaPorIndice(Number(th.dataset.colIndex), 500);
    });
    await settle(page, 10);
    const after = await visibleAnchor(page);
    assert.strictEqual(after.key, before.key, 'column resize preserves visible anchor SKU');
    assert(Math.abs(after.offset - before.offset) < 3, 'column resize preserves anchor offset');
    await page.evaluate(() => document.getElementById('secaoTabelaPrincipal').classList.add('hidden'));
    await settle(page, 3);
    await page.evaluate(() => document.getElementById('secaoTabelaPrincipal').classList.remove('hidden'));
    await settle(page);
    const afterHidden = await visibleAnchor(page);
    assert.strictEqual(afterHidden.key, after.key, 'hidden containers must not reset the last measured anchor');
    assert(Math.abs(afterHidden.offset - after.offset) < 3, 'showing the table restores the anchor offset');
    await page.setViewportSize({ width: 960, height: 650 });
    await settle(page);
    assert((await page.locator(rowSelector).count()) < 70);
    await scrollTo(page, 1);
    await page.locator(`${rowSelector}[data-virtual-key="${sku(count)}"]`).waitFor();

    await scrollTo(page, 0);
    const button = page.locator(`${rowSelector}[data-virtual-key="${sku(1)}"] .compra-sugerida-editavel`);
    await button.click();
    const input = page.locator('.compra-sugerida-input');
    await input.fill('73');
    await scrollTo(page, 1);
    assert.strictEqual(await input.inputValue(), '73', 'scroll must not destroy an active edit');
    assert(await input.evaluate(el => el === document.activeElement), 'active edit retains focus');
    await page.locator(`${rowSelector}[data-virtual-key="${sku(count)}"]`).waitFor();
    await input.evaluate(el => el.blur());
    await settle(page);
    assert.deepStrictEqual(await page.evaluate(() => obterQuantidadesSugeridasEditadas()), { [sku(1)]: 73 });
    assert.strictEqual(await page.locator('.compra-sugerida-input').count(), 0);
    assert((await page.locator(rowSelector).count()) < 70, 'unfocused row is released');

    await page.locator('#pesquisaSkuInput').fill(sku(count));
    await settle(page);
    assert.strictEqual(await page.locator(rowSelector).count(), 1, 'search reaches records absent from DOM');
    page.once('dialog', dialog => dialog.accept());
    await page.locator(`${rowSelector} [data-jk-action="ocultar-sku"]`).click();
    await page.locator('#btnAbaOcultados').click();
    await settle(page);
    assert.strictEqual(await page.locator(rowSelector).count(), 1, 'hidden tab retains the matching SKU');
    await page.locator(`${rowSelector} [data-jk-action="reexibir-sku"]`).click();
    await page.locator('#btnAbaLista').click();
    await page.locator('#pesquisaSkuInput').fill('');
    await settle(page);
    assert.strictEqual(await page.evaluate(() => itensVisaoAtual.length), count);
    assert(f.savedHidden.some(item => item.skus_ocultos.includes(sku(count))));
    await page.evaluate(() => baixarListaSugestaoExcel());
    assert.strictEqual(f.exports.length, 1);
    assert.strictEqual(f.exports[0].store_id, 'store-virtual');
    assert.deepStrictEqual(f.exports[0].quantidades_sugeridas, { [sku(1)]: 73 }, 'export includes edits outside rendered window');
    assert.deepStrictEqual(f.exports[0].hidden_skus, [], 'a restored SKU is included again');

    await page.locator('#pesquisaSkuInput').fill(sku(count));
    page.once('dialog', dialog => dialog.accept());
    await page.locator(`${rowSelector} [data-jk-action="ocultar-sku"]`).click();
    await page.locator('[data-jk-action="baixar-sugestao"]').click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('gerada com sucesso'));
    assert.strictEqual(f.exports.length, 2);
    assert.deepStrictEqual(f.exports[1].hidden_skus, [sku(count)]);
    await page.locator('#pesquisaSkuInput').fill('');

    await page.evaluate(() => {
      skusOcultosSet = new Set(itensVisaoAtual.map(item => item.sku));
      selecionarAba('ocultados');
    });
    await settle(page);
    assert((await page.locator(rowSelector).count()) < 70, 'hidden tab is also virtualized');
    await scrollTo(page, 1);
    await page.locator(`${rowSelector}[data-virtual-key="${sku(count)}"]`).waitFor();
    const parity = await page.locator(rowSelector).evaluateAll(rows => rows.every(row =>
      row.classList.contains(Number(row.dataset.virtualIndex) % 2 === 0 ? 'linha-impar' : 'linha-par')));
    assert(parity, 'striping follows logical position, not spacer position');
    assert.deepStrictEqual(f.errors, []);
    console.log(`PASS virtualizacao ${count} produtos: heights, end, resize, edit, search, hidden, export`);
  } finally { await f.context.close(); }
}

async function testFotosAdiadas(browser) {
  const total = 430;
  const f = await fixture(browser, total, { adiarFotos: true });
  const { page } = f;
  const primeiraLinha = page.locator(rowSelector + '[data-virtual-key="' + sku(1) + '"]');
  const ultimaLinha = page.locator(rowSelector + '[data-virtual-key="' + sku(total) + '"]');
  const esperarLote = async (codigo, storeId, desde = 0) => {
    for (;;) {
      const handle = await page.waitForFunction(([storeId, desde]) =>
        __fotos.chamadas.find(item => item.id >= desde && item.body.store_id === storeId
          && !item.cancelada && __fotos.pendentes().includes(item.id)), [storeId, desde]);
      const lote = await handle.jsonValue();
      if (lote.body.skus.includes(codigo)) return lote;
      await responder(lote, {});
      desde = lote.id + 1;
    }
  };
  const responder = (lote, fotos, { politica = 'politica-1', status = 200 } = {}) => page.evaluate(
    ([id, fotos, politica_fotos, status]) => __fotos.responder(id, { fotos, politica_fotos }, status),
    [lote.id, fotos, politica, status]);
  const cancelada = lote => page.evaluate(id => __fotos.chamadas[id].cancelada, lote.id);

  try {
    const primeira = await esperarLote(sku(1), '');
    assert.strictEqual(primeira.metodo, 'POST');
    assert.strictEqual(primeira.auth, 'Bearer synthetic-token');
    assert.strictEqual(primeira.body.loja, '__todas');
    assert(primeira.body.skus.length <= 64 && primeira.body.skus.length < total);
    assert(primeira.body.skus.every(codigo => primeira.montados.includes(codigo) && codigo.length <= 256));
    assert.strictEqual(new Set(primeira.body.skus).size, primeira.body.skus.length);
    assert(primeira.body.skus.includes(skuLegado), 'a referência usa a mesma grafia do SKU legado');
    assert.strictEqual(await primeiraLinha.locator('img').count(), 0);
    await primeiraLinha.locator('.compra-sugerida-editavel').click();
    const input = primeiraLinha.locator('.compra-sugerida-input');
    await input.fill('17');
    await responder(primeira, { [sku(1)]: 'http://jk.test/foto.gif' });
    await page.waitForFunction(() => document.querySelector('#tblResultado .foto-sku')?.naturalWidth > 0);
    assert.strictEqual(await input.inputValue(), '17');
    assert(await input.evaluate(el => el === document.activeElement));
    const fotoCarregada = primeiraLinha.locator('.foto-sku');
    const ampliacao = page.locator('#balaoFotoListaPedido');
    await fotoCarregada.scrollIntoViewIfNeeded();
    await settle(page);
    await fotoCarregada.hover();
    await ampliacao.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#balaoFotoListaPedido img')?.naturalWidth > 0);
    assert.strictEqual(await ampliacao.locator('img').getAttribute('src'), 'http://jk.test/foto.gif',
      'A foto recebida depois da montagem da linha também deve ampliar ao passar o mouse');
    assert((await ampliacao.boundingBox()).width > (await fotoCarregada.boundingBox()).width * 3);
    assert(await input.evaluate(el => el === document.activeElement), 'Ampliar a foto não deve tirar o foco da edição');
    await page.keyboard.press('Enter');
    await ampliacao.waitFor({ state: 'hidden' });
    await settle(page);
    assert.strictEqual(await page.evaluate(codigo => __fotos.chamadas.filter(item => item.body.skus.includes(codigo)).length, sku(1)), 1);

    assert.deepStrictEqual(await page.evaluate(() => __fotos.invalidacoes), [], 'o lote POST é somente leitura');
    await page.evaluate(() => window.dispatchEvent(new Event('jk:cadastro-operation-finished')));
    await ampliacao.waitFor({ state: 'hidden' });
    const anterior = await esperarLote(sku(1), '', primeira.id + 1);
    await page.locator('#lojaBotoes .loja-btn').last().click();
    const loja = await esperarLote(sku(1), 'store-virtual', anterior.id + 1);
    assert.strictEqual(loja.body.loja, 'Loja de teste');
    assert(await cancelada(anterior), 'trocar a loja cancela o lote da visão anterior');
    await responder(anterior, { [sku(1)]: 'http://jk.test/foto.gif?origem=atrasada' });
    await settle(page);
    assert.strictEqual(await primeiraLinha.locator('img').count(), 0);
    await responder(loja, { [sku(1)]: '/api/cadastro/foto-arquivo/foto-loja.png' });
    const fotoLoja = primeiraLinha.locator('img[data-jk-auth-src="/api/cadastro/foto-arquivo/foto-loja.png"]');
    await fotoLoja.waitFor();
    assert(await fotoLoja.getAttribute('data-jk-photo-revision'));

    await scrollTo(page, 1);
    const falha = await esperarLote(sku(total), 'store-virtual', loja.id + 1);
    assert(falha.body.skus.every(codigo => falha.montados.includes(codigo)));
    assert(!falha.body.skus.includes(sku(1)));
    await responder(falha, {}, { status: 503 });
    await settle(page);
    assert.strictEqual(await ultimaLinha.locator('.foto-empty').textContent(), '—');
    assert.strictEqual(await page.evaluate(codigo => __fotos.chamadas.filter(item => item.body.skus.includes(codigo)).length, sku(total)), 1);

    await scrollTo(page, 0);
    await scrollTo(page, 1);
    const novaMontagem = await esperarLote(sku(total), 'store-virtual', falha.id + 1);
    await page.locator('#btnAbaListasPedidos').click();
    assert(await cancelada(novaMontagem), 'abrir lista cancela as fotos da visão');
    await responder(novaMontagem, { [sku(total)]: 'http://jk.test/foto.gif?origem=aba-antiga' });
    await settle(page);
    assert.strictEqual(await page.locator('#tblResultado img').count(), 0);
    await page.locator('#btnAbaLista').click();
    await scrollTo(page, 0);
    const politica = await esperarLote(sku(1), 'store-virtual', novaMontagem.id + 1);
    await responder(politica, { [sku(1)]: 'http://jk.test/foto.gif?origem=politica-antiga' }, { politica: 'politica-2' });
    await settle(page);
    assert.strictEqual(await primeiraLinha.locator('img').count(), 0);
    assert.strictEqual(await primeiraLinha.locator('.compra-sugerida-editavel').textContent(), '3');

    await page.locator('[data-jk-action="periodo"][data-periodo="3"]').click();
    const sessao = await esperarLote(sku(1), 'store-virtual', politica.id + 1);
    await page.evaluate(() => {
      localStorage.setItem('access_token', 'other-synthetic-session');
      window.dispatchEvent(new Event('jk-auth-changed'));
    });
    assert(await cancelada(sessao), 'a mudança de sessão cancela as fotos antigas');
    await responder(sessao, { [sku(1)]: 'http://jk.test/foto.gif?origem=sessao-antiga' });
    await settle(page);
    assert.strictEqual(await page.locator('#tblResultado img').count(), 0);
    assert.deepStrictEqual(f.errors, []);
    console.log('PASS fotos de Médias após a tabela, com lote, edição, virtualização, loja, aba, política e sessão');
  } finally { await f.context.close(); }
}

async function testFotosRecuperamSemRemontarLinhas(browser) {
  const f = await fixture(browser, 50, { adiarFotos: true, respeitarCancelamento: true, relogio: true });
  const { page } = f;
  const chamadas = () => page.evaluate(() => __fotos.chamadas);
  const responder = (id, status) => page.evaluate(([id, status]) => __fotos.responder(id, {
    fotos: { 'SKU-00001': 'http://jk.test/foto.gif' }, politica_fotos: 'politica-1',
  }, status), [id, status]);
  try {
    await page.waitForFunction(() => __fotos.chamadas.length === 1);
    await page.evaluate(() => { window.__linhaFotoOriginal = document.querySelector('[data-jk-medias-foto="SKU-00001"]').closest('tr'); });
    await responder(0, 503);
    await settle(page);
    assert.strictEqual((await chamadas()).length, 1, 'falha transitória não cria repetição imediata');
    await page.clock.fastForward(2200);
    await page.waitForFunction(() => __fotos.chamadas.length === 2);
    assert.strictEqual(await page.evaluate(() => __fotos.chamadas.filter(c => !c.cancelada && __fotos.pendentes().includes(c.id)).length), 1);
    await page.clock.fastForward(16000);
    assert.strictEqual((await chamadas())[1].cancelada, false, 'o lote tolera mais de 15 segundos de fila');
    await page.clock.fastForward(45000);
    await page.waitForFunction(() => __fotos.chamadas[1].cancelada);
    await page.clock.fastForward(5200);
    await page.waitForFunction(() => __fotos.chamadas.length === 3);
    await responder(2, 200);
    await page.waitForFunction(() => document.querySelector('[data-jk-medias-foto="SKU-00001"] img')?.naturalWidth > 0);
    assert(await page.evaluate(() => __linhaFotoOriginal === document.querySelector('[data-jk-medias-foto="SKU-00001"]').closest('tr')),
      'a foto volta na mesma linha, sem rolar, trocar filtros ou reabrir a tela');
    assert.deepStrictEqual(f.errors, []);
    console.log('PASS fotos recuperam de 503 e timeout na mesma linha, com uma requisição por vez');
  } finally { await f.context.close(); }
}

async function testFotosLimitamRetentativasECancelamEspera(browser) {
  const f = await fixture(browser, 50, { adiarFotos: true, respeitarCancelamento: true, relogio: true });
  const { page } = f;
  const falhar = id => page.evaluate(id => __fotos.responder(id, {}, 503), id);
  try {
    await page.waitForFunction(() => __fotos.chamadas.length === 1);
    const intervalos = [2200, 5200, 10200];
    for (let tentativa = 0; tentativa < intervalos.length; tentativa++) {
      await falhar(tentativa);
      await settle(page);
      await page.clock.fastForward(intervalos[tentativa]);
      await page.waitForFunction(total => __fotos.chamadas.length === total, tentativa + 2);
    }
    await falhar(3);
    await settle(page);
    await page.clock.fastForward(600000);
    await settle(page);
    assert.strictEqual(await page.evaluate(() => __fotos.chamadas.length), 4, 'falha persistente encerra as retentativas');
    await page.evaluate(() => window.dispatchEvent(new Event('jk:cadastro-operation-finished')));
    await page.waitForFunction(() => __fotos.chamadas.length === 5);
    await falhar(4);
    await settle(page);
    await page.evaluate(() => {
      localStorage.setItem('access_token', 'another-synthetic-session');
      window.dispatchEvent(new Event('jk-auth-changed'));
    });
    await page.clock.fastForward(60000);
    await settle(page);
    assert.strictEqual(await page.evaluate(() => __fotos.chamadas.length), 5, 'troca de sessão cancela também o reenvio agendado');
    assert.deepStrictEqual(f.errors, []);
    console.log('PASS fotos limitam reenvios e cancelam retentativa ao mudar sessão');
  } finally { await f.context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    await testEdicaoEOcultacaoPreservamRolagem(browser);
    await testFotosAdiadas(browser);
    await testFotosRecuperamSemRemontarLinhas(browser);
    await testFotosLimitamRetentativasECancelamEspera(browser);
    await testLargeTable(browser, 50);
    await testLargeTable(browser, 432);
    await testLargeTable(browser, 2000);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
