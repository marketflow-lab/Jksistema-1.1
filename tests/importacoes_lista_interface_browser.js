
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const host = 'http://jk.test/importacoes.html';
const previewDirectory = process.env.JK_LISTA_INTERFACE_PREVIEW_DIR;
const leafletDirectory = process.env.JK_TEST_LEAFLET_FILES;
const mmsiFoto = '249369000';
const fotoNavio = {
  imo: '9811000',
  imagem_url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a1/Navio_sintetico.webp/640px-Navio_sintetico.webp',
  arquivo_url: 'https://commons.wikimedia.org/wiki/File:Navio_sintetico.webp',
  autor: 'Autor sintético',
  licenca: 'CC BY-SA 4.0',
  licenca_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
};
const stores = [
  { nome: 'Loja Águas', store_id: 'store-a' },
  { nome: 'Loja Serra', store_id: 'store-b' },
];
const suppliers = [
  { id: 'supplier-a', nome_empresa: 'Fornecedor Ágata' },
  { id: 'supplier-b', nome_empresa: 'Fornecedor Beta' },
];
const nationalizers = [
  { id: 'nationalizer-a', nome_empresa: 'Despacho Íris' },
  { id: 'nationalizer-b', nome_empresa: 'Despacho Beta' },
];

function fixture() {
  const base = {
    status: 'Analisando orçamento', loja: stores[0].nome, store_id: stores[0].store_id,
    fornecedor_id: suppliers[0].id, supplier: suppliers[0].nome_empresa,
    nacionalizador_id: nationalizers[0].id, nacionalizador: nationalizers[0].nome_empresa,
    order_date: '2026-10-05', total_itens: 2, total_quantidade: 40, total_m3: 0.1, total_usd: 200,
    created_at: '2026-10-05T12:00:00Z', updated_at: '2026-10-09T12:00:00Z',
    itens: [{ SKU: 'SYN-001', Quantidade: 40, 'Valor unidade': 5, 'Valor total': 200 }],
  };
  return {
    lists: [
      { ...structuredClone(base), id: 'alpha', nome_lista: 'Pedido Águas', numero_invoice: 'INV-ALPHA' },
      { ...structuredClone(base), id: 'beta', nome_lista: 'Pedido Horizonte', numero_invoice: 'INV-BETA',
        supplier: suppliers[1].nome_empresa, fornecedor_id: suppliers[1].id,
        nacionalizador: nationalizers[1].nome_empresa, nacionalizador_id: nationalizers[1].id },
      { ...structuredClone(base), id: 'gamma', nome_lista: 'Pedido Serra', numero_invoice: 'INV-GAMMA',
        loja: stores[1].nome, store_id: stores[1].store_id },
      { ...structuredClone(base), id: 'excluded', nome_lista: 'Pedido já aprovado', numero_invoice: 'INV-EXCLUDED',
        status: 'Aprovado' },
      { ...structuredClone(base), id: 'merged', nome_lista: 'Origem já unida', numero_invoice: 'INV-MERGED',
        unida_em_lista_id: 'alpha', unida_em_lista_nome: 'Pedido Águas' },
    ],
    updates: [], deletions: [], detailReads: [], fotosConsultadas: [], unexpected: [], routeErrors: [], putGates: {},
    blocosSatelite: [], sateliteIndisponivel: false, globosSolicitados: 0,
  };
}

const json = (route, data, status = 200) => route.fulfill({
  status, contentType: 'application/json', body: JSON.stringify(data),
});

async function installRoutes(page, state) {
  await page.route('**/*', async route => {
    try {
      const request = route.request();
      const url = new URL(request.url());
      const pathname = url.pathname;
      const method = request.method();
      if (url.hostname === 'economia.awesomeapi.com.br') {
        return json(route, { USDBRL: { bid: '5.0', create_date: '2026-10-09 08:30:00' } });
      }
      if (url.hostname === 'fonts.googleapis.com' && method === 'GET') {
        return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
      }
      if (url.href === fotoNavio.imagem_url && method === 'GET') {
        assert.strictEqual(request.headers().referer, undefined);
        return route.fulfill({ path: path.join(root, 'static/assets/importacoes-embarque.webp') });
      }
      if (url.origin === 'https://www.openstreetmap.org' && pathname === '/export/embed.html' && method === 'GET') {
        assert.strictEqual(url.searchParams.get('marker'), '-23.95,-46.31');
        return route.fulfill({ contentType: 'text/html', body: '<p>Mapa AIS sintético</p>' });
      }
      if (url.origin === 'https://cdn.jsdelivr.net' && pathname.startsWith('/npm/leaflet@1.9.4/dist/')) {
        if (leafletDirectory && /\/leaflet\.(js|css)$/.test(pathname)) {
          return route.fulfill({
            path: path.join(leafletDirectory, path.basename(pathname)),
            headers: { 'access-control-allow-origin': '*' },
          });
        }
        return route.abort();
      }
      if (leafletDirectory && url.origin === 'https://tile.openstreetmap.org') {
        return route.fulfill({ contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#abd3dd"/></svg>' });
      }
      if (leafletDirectory && url.origin === 'https://tiles.maps.eox.at') {
        const bloco = pathname.match(/^\/wmts\/1\.0\.0\/s2cloudless_3857\/default\/g\/(\d+)\/\d+\/\d+\.jpg$/);
        assert(bloco, 'Apenas o mosaico 2016 é autorizado para o mapa do JK.');
        state.blocosSatelite.push(Number(bloco[1]));
        if (state.sateliteIndisponivel) return route.abort();
        return route.fulfill({ contentType: 'image/svg+xml', headers: { 'access-control-allow-origin': '*' },
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#183841"/></svg>' });
      }
      if (url.origin !== 'http://jk.test') {
        state.unexpected.push(method + ' external request');
        return route.abort();
      }
      if (pathname === '/importacoes.html') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8',
          body: fs.readFileSync(path.join(root, 'static', 'importacoes.html')) });
      }
      if (pathname === '/assets/importacoes-bandeiras.svg' || pathname === '/assets/importacoes-embarque.webp'
          || pathname === '/assets/importacoes-cabecalho.webp') {
        return route.fulfill({ path: path.join(root, 'static', pathname.slice(1)) });
      }
      if (pathname === '/importacoes-globo-ais.js') {
        state.globosSolicitados++;
        return route.fulfill({ path: path.join(root, 'static', 'importacoes-globo-ais.js') });
      }
      if (pathname === '/importacoes_lista.html') {
        return route.fulfill({ status: 200, contentType: 'text/html',
          body: '<!doctype html><html><body>Destino sintético da lista.</body></html>' });
      }
      if (pathname === '/auth.js') {
        return route.fulfill({ status: 200, contentType: 'application/javascript',
          body: 'window.verificarSessao=()=>true;window.obterAuthHeaders=()=>({Authorization:"Bearer synthetic-interface"});' });
      }
      if (pathname === '/cache-persistente.js') return route.fulfill({ status: 200,
        contentType: 'application/javascript', body: fs.readFileSync(path.join(root, 'static', 'cache-persistente.js')) });
      if (/^\/medias_compras\/[a-z0-9_-]+\.(?:js|css)$/i.test(pathname)) {
        return route.fulfill({ status: 200,
          contentType: pathname.endsWith('.css') ? 'text/css' : 'application/javascript',
          body: fs.readFileSync(path.join(root, 'static', pathname.slice(1))) });
      }
      if (pathname === '/ia-sidebar.js' || pathname === '/favicon.ico') {
        return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
      }
      if (pathname.startsWith('/api/')) {
        assert.strictEqual(request.headers().authorization, 'Bearer synthetic-interface');
      }
      if (pathname === '/api/lojas' && method === 'GET') return json(route, stores);
      if (pathname === '/api/cadastro/fornecedores' && method === 'GET') return json(route, suppliers);
      if (pathname === '/api/cadastro/nacionalizadores' && method === 'GET') return json(route, nationalizers);
      if (pathname === '/api/importacoes/rastreamento/navio/foto') {
        assert.strictEqual(method, 'GET');
        const imo = url.searchParams.get('imo');
        assert(['1234567', fotoNavio.imo].includes(imo));
        state.fotosConsultadas.push(imo);
        return json(route, { foto: imo === fotoNavio.imo ? fotoNavio : null });
      }
      if (pathname === '/api/importacoes/rastreamento/rota') {
        assert.strictEqual(method, 'GET');
        assert.strictEqual(url.searchParams.get('origem'), 'Salvador');
        assert.strictEqual(url.searchParams.get('destino'), 'Santos');
        const vias = url.searchParams.getAll('via');
        assert.deepStrictEqual(vias, state.aisIndisponivel ? [] : ['-23.6,-46.2', '-23.95,-46.31', '-20.1,-43.2']);
        const pontos = vias.map(via => {
          const [latitude, longitude] = via.split(',').map(Number);
          return { latitude, longitude };
        });
        const origem = { nome: 'Salvador', codigo: 'BRSSA', latitude: -12.96, longitude: -38.51 };
        const destino = { nome: 'Santos', codigo: 'BRSSZ', latitude: -23.96, longitude: -46.34 };
        return json(route, { rota: {
          origem, destino, fonte: 'Rota sintética', ancorada_em_ais: pontos.length > 0,
          indice_ultima_posicao: pontos.length ? pontos.length : null,
          pontos: [origem, ...pontos, destino],
        } });
      }
      if (pathname === '/api/importacoes/rastreamento/navio') {
        assert.strictEqual(method, 'GET');
        assert.strictEqual(url.searchParams.get('mmsi'), mmsiFoto);
        assert.strictEqual(url.searchParams.get('imo'), null);
        assert.strictEqual(url.searchParams.get('mapa'), '1');
        if (state.aisIndisponivel) return json(route, { detail: { codigo: 'posicao_verificavel_indisponivel' } }, 503);
        return json(route, {
          provider: { nome: 'AIS sintético' },
          navio: { nome: 'Navio sintético', mmsi: mmsiFoto, imo: fotoNavio.imo },
          comparacao_destino: { porto_jk: { nome: 'Santos', codigo: 'BRSSZ' } },
          trecho_destino: { referencia: 'posicao_estimada', distancia_mn: 496 },
          posicao: { latitude: -23.95, longitude: -46.31, atualizada_em_utc: '2026-08-26T14:00:00Z' },
          trajeto: [
            { latitude: -23.59, longitude: -46.18, atualizada_em_utc: '2026-08-26T02:59:59Z' },
            { latitude: -23.6, longitude: -46.2, atualizada_em_utc: '2026-08-26T03:00:00Z' },
          ],
          posicao_estimada: {
            provider: { id: 'wingo', nome: 'Wingo Marine' },
            velocidade_nos: 15.5,
            latitude: -20.1, longitude: -43.2, atualizada_em_utc: '2026-09-05T01:53:00Z', raio_metros: 1800,
          },
        });
      }
      if (pathname === '/api/medias-compras/listas-pedidos' && method === 'GET') {
        return json(route, { listas: structuredClone(state.lists) });
      }
      const match = pathname.match(/^\/api\/medias-compras\/listas-pedidos\/([^/]+)$/);
      if (match) {
        const list = state.lists.find(row => row.id === decodeURIComponent(match[1]));
        assert(list, 'Requisição deve usar uma lista sintética conhecida.');
        if (method === 'GET') {
          state.detailReads.push(list.id);
          return json(route, { lista: structuredClone(list) });
        }
        if (method === 'PUT') {
          const payload = request.postDataJSON();
          const keys = Object.keys(payload);
          assert.strictEqual(keys.length, 1, 'Edição deve enviar somente um campo.');
          const field = keys[0];
          assert(['nome_lista', 'numero_invoice', 'loja', 'fornecedor_id', 'nacionalizador_id', 'order_date'].includes(field));
          state.updates.push({ id: list.id, payload });
          const pendingGate = state.putGates[field];
          delete state.putGates[field];
          if (pendingGate) await pendingGate;
          Object.assign(list, payload);
          if (field === 'fornecedor_id') {
            const supplier = suppliers.find(row => row.id === payload[field]);
            assert(supplier, 'Fornecedor deve pertencer ao cadastro sintético.');
            list.supplier = supplier.nome_empresa;
          }
          if (field === 'nacionalizador_id') {
            const nationalizer = nationalizers.find(row => row.id === payload[field]);
            assert(nationalizer || !payload[field], 'Nacionalizador deve pertencer ao cadastro sintético.');
            list.nacionalizador = nationalizer?.nome_empresa || '';
          }
          if (field === 'loja') {
            const store = stores.find(row => row.nome === payload[field]);
            assert(store, 'Loja deve pertencer à fixture.');
            list.store_id = store.store_id;
          }
          return json(route, { success: true, lista: structuredClone(list) });
        }
        if (method === 'DELETE') {
          state.deletions.push(list.id);
          return json(route, { success: true });
        }
      }
      state.unexpected.push(method + ' ' + pathname);
      return json(route, { detail: 'Unexpected synthetic request' }, 404);
    } catch (error) {
      state.routeErrors.push(error.message);
      return route.abort();
    }
  });
}

function card(page, id) {
  return page.locator('#listaWrap div.lista-item').filter({
    has: page.locator('[data-invoice-lista-id="' + id + '"]'),
  });
}
async function waitCount(page, count) {
  await page.waitForFunction(expected => document.querySelectorAll('#listaWrap .lista-item').length === expected, count);
}
async function storeFilter(page, name) {
  await page.locator('#lojaFiltroListas button').filter({ hasText: name }).click();
}
async function closed(page, id, selector, text) {
  await page.waitForFunction(({ id, selector, text }) => {
    const row = [...document.querySelectorAll('#listaWrap .lista-item')]
      .find(item => item.querySelector('[data-invoice-lista-id="' + id + '"]'));
    const field = row?.querySelector(selector);
    return field && !field.querySelector('input') && field.textContent.includes(text) &&
      field.getAttribute('aria-busy') !== 'true';
  }, { id, selector, text });
}

async function testTabs(page) {
  const pedidos = page.getByRole('tab', { name: 'Pedidos', exact: true });
  const embarques = page.getByRole('tab', { name: 'Embarques', exact: true });
  const painelPedidos = page.locator('#pedidosImportacoes');
  const painelEmbarques = page.locator('#painelEmbarquesImportacoes');
  const cartoes = page.locator('#embarquesWrap .embarque-item');
  const busca = page.locator('#buscarListasImportacoes');
  const statusContagem = page.locator('#status', { hasText: 'Total exibido:' });
  const statusCache = page.locator('#cacheImportacoesStatus', { hasText: 'Dados atualizados.' });

  await waitCount(page, 3);
  await statusContagem.waitFor();
  await statusCache.waitFor();
  assert.strictEqual(await pedidos.getAttribute('aria-selected'), 'true');
  assert(await painelPedidos.isVisible());
  assert(await painelEmbarques.isHidden());
  assert.strictEqual(await page.locator('#embarqueDestaque').count(), 0, 'Cada embarque deve aparecer somente em seu cartão.');

  await busca.fill('inv-gamma');
  await waitCount(page, 1);
  const url = page.url();
  await embarques.click();
  assert.strictEqual(page.url(), url, 'Trocar de aba não deve navegar para outra seção da página.');
  assert.strictEqual(await embarques.getAttribute('aria-selected'), 'true');
  assert(await painelPedidos.isHidden());
  assert(await painelEmbarques.isVisible());
  assert(await busca.isHidden());
  assert(await page.locator('#lojaFiltroListas').isHidden());
  assert(await page.locator('#btnOrganizarEmbarque').isVisible());
  assert(await page.locator('#btnAtualizar').isVisible());
  assert(await page.locator('#btnImportarPedidoMenu').isHidden());
  assert(await page.locator('.importacao-monitor').isHidden());
  assert(await statusContagem.isHidden());
  assert(await statusCache.isVisible());
  assert.strictEqual(await cartoes.count(), 2);
  const comRota = cartoes.filter({ has: page.getByRole('heading', { level: 3, name: 'Ningbo → Santos', exact: true }) });
  const semRota = cartoes.filter({ has: page.getByRole('heading', { level: 3, name: 'Embarque sem rota', exact: true }) });
  assert(await comRota.isVisible());
  assert(await semRota.isVisible());
  assert(await comRota.getByText('Embarque Sintético', { exact: true }).isVisible());
  assert.match(await comRota.innerText(), /Chegada prevista\s+03\/12\/2026/);
  assert.match(await semRota.innerText(), /Chegada prevista\s+A confirmar/);
  assert.strictEqual(await comRota.locator('.embarque-card-metragem').innerText(), '0,20 m³');
  assert.strictEqual(await semRota.locator('.embarque-card-metragem').innerText(), '0,10 m³');

  await page.locator('#fxValue').filter({ hasText: '5,00' }).waitFor();
  const resumo = await comRota.innerText();
  assert.match(resumo, /\b2 listas?\b|Listas\s*:?\s*2\b/i);
  assert.match(resumo, /\b80\b/);
  assert.match(resumo, /US\$\s*400,00/);
  assert.match(resumo, /R\$\s*2\.000,00/);
  assert(await comRota.getByText('INV-ALPHA', { exact: true }).isVisible());
  assert(await comRota.getByText('INV-GAMMA', { exact: true }).isVisible());
  assert(await semRota.getByText('INV-BETA', { exact: true }).isVisible());
  assert.strictEqual(await semRota.getByText('INV-ALPHA', { exact: true }).count(), 0);
  for (const cartao of [comRota, semRota]) {
    for (const acao of ['rastrear-carga', 'rastrear-navio', 'editar', 'excluir']) {
      assert(await cartao.locator('button[data-acao="' + acao + '"]').isVisible(), 'Ação disponível no cartão: ' + acao);
    }
    assert(await cartao.getByRole('button', { name: /^Ver embarque\b/ }).isVisible());
  }
  assert(await comRota.locator('button[data-acao="mapa-navio"]').isVisible());
  assert(await comRota.locator('button[data-acao="mapa-navio"]').isEnabled());
  const mapaInvalido = semRota.locator('button[data-acao="mapa-navio"]');
  assert(await mapaInvalido.isVisible());
  assert(await mapaInvalido.isDisabled(), 'IMO inválido não disponibiliza mapa.');

  const foto = await comRota.locator('figure').boundingBox();
  const campos = await comRota.locator('.meta-invoice, .embarque-meta-rastreamento, .meta-brl, [data-acao="mapa-navio"]')
    .evaluateAll(elementos => elementos.map(elemento => elemento.getBoundingClientRect().toJSON()));
  assert(foto && campos.every(campo => campo.right <= foto.x + 1 && campo.top >= foto.y - 1 &&
    campo.bottom <= foto.y + foto.height + 1), 'Os dados e as ações do embarque devem ficar ao lado da foto.');

  if (previewDirectory) {
    await cartoes.locator('.embarque-card-foto img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
    await page.screenshot({ path: path.join(previewDirectory, 'importacoes-aba-embarques.png'), fullPage: true });
  }
  const viewport = page.viewportSize();
  await page.setViewportSize({ ...viewport, width: 375 });
  const cartoesCortados = await cartoes.evaluateAll(elementos => elementos.some(elemento =>
    elemento.scrollWidth > elemento.clientWidth + 1 || elemento.getBoundingClientRect().right > window.innerWidth));
  assert.strictEqual(cartoesCortados, false, 'Os cartões devem caber na tela estreita.');
  if (previewDirectory) {
    await page.screenshot({ path: path.join(previewDirectory, 'importacoes-aba-embarques-375.png'), fullPage: true });
  }
  await page.setViewportSize(viewport);

  await semRota.getByRole('button', { name: /^Ver embarque\b/ }).click();
  assert.strictEqual(await page.locator('#embarqueDetalheTitulo').innerText(), 'Embarque sem rota');
  await page.locator('#btnVoltarEmbarque').click();
  assert(await semRota.isVisible());
  await embarques.focus();
  await page.keyboard.press('ArrowLeft');
  assert.strictEqual(await pedidos.getAttribute('aria-selected'), 'true');
  assert(await pedidos.evaluate(tab => document.activeElement === tab));
  assert(await painelEmbarques.isHidden());
  assert.strictEqual(await busca.inputValue(), 'inv-gamma');
  await waitCount(page, 1);

  await page.keyboard.press('End');
  assert(await painelEmbarques.isVisible());
  assert(await embarques.evaluate(tab => document.activeElement === tab));
  await page.keyboard.press('Home');
  assert(await painelPedidos.isVisible());
  assert(await page.locator('#btnImportarPedidoMenu').isVisible());
  await busca.fill('');
  await waitCount(page, 3);
}

async function testFotoEMapaAis(page, state) {
  const cartoes = page.locator('#embarquesWrap .embarque-item');
  const embarque = cartoes.filter({ has: page.getByText('Embarque sem rota', { exact: true }) });
  await page.getByRole('tab', { name: 'Embarques', exact: true }).click();
  await embarque.getByRole('button', { name: 'Editar', exact: true }).click();
  await page.locator('#inputImoEmbarque').fill('');
  await page.locator('#inputMmsiEmbarque').fill(mmsiFoto);
  await page.locator('#inputPolEmbarque').fill('Salvador');
  await page.locator('#inputPodEmbarque').fill('Santos');
  await page.locator('#inputEtdEmbarque').fill('26/08/2026');
  await page.locator('#btnModalConfirmar').click();
  await page.locator('#modalEmbarque').waitFor({ state: 'hidden' });
  assert.strictEqual(await embarque.locator('figcaption').innerText(), 'Imagem ilustrativa');
  await page.clock.setFixedTime(new Date('2026-09-05T07:22:00Z'));
  await embarque.getByRole('button', { name: 'Ver mapa AIS', exact: true }).click();

  const painelPosicao = page.locator('#embarquePosicaoApi');
  const chegada = painelPosicao.locator('[data-chegada-calculada]');
  await chegada.waitFor();
  assert.match(await chegada.innerText(), /Previsão de chegada · Santos/);
  assert.deepStrictEqual(await chegada.locator('.posicao-api-valor').allTextContents(), [
    '06/09/2026, 06:53', '1 dia, 2h 31min', '496 milhas náuticas', '15,5 nós',
  ]);
  if (previewDirectory) {
    await chegada.screenshot({ path: path.join(previewDirectory, 'chegada-calculada.png') });
  }
  if (leafletDirectory) {
    const mapa = painelPosicao.locator('.leaflet-container');
    const areaEstimada = mapa.locator('path[stroke-dasharray="6 4"]');
    const linhaRota = mapa.locator('path.trecho-restante');
    const linhaPercorrida = mapa.locator('path.trecho-percorrido');
    const linhaHistorico = mapa.locator('path.trecho-trilhaAis');
    const posicaoConfirmada = mapa.locator('.leaflet-tooltip:has([aria-label*="Sinal AIS confirmado"])');
    const posicaoEstimada = mapa.locator('.leaflet-tooltip:has([aria-label*="Posição estimada"])');
    await areaEstimada.waitFor({ state: 'attached' });
    await linhaRota.waitFor({ state: 'attached' });
    await linhaPercorrida.waitFor({ state: 'attached' });
    await linhaHistorico.waitFor({ state: 'attached' });
    await posicaoConfirmada.waitFor();
    await posicaoEstimada.waitFor();
    assert.match(await posicaoConfirmada.innerText(), /^Navio sintético\s+há 9 dias, 17h 22min$/);
    assert.match(await posicaoEstimada.innerText(), /^Navio sintético\s+há 5h 29min$/);
    assert.strictEqual(await linhaPercorrida.getAttribute('stroke'), '#37dec5');
    assert.strictEqual(await linhaPercorrida.getAttribute('stroke-dasharray'), null);
    assert.strictEqual(await linhaRota.getAttribute('stroke-dasharray'), '6 5');
    assert.strictEqual(await linhaHistorico.getAttribute('stroke-dasharray'), '1 5');
    assert(await mapa.evaluate(elemento => {
      const linhaAnterior = elemento.querySelector('.trecho-percorrido');
      const linhaRestante = elemento.querySelector('.trecho-restante');
      const area = elemento.querySelector('path[stroke-dasharray="6 4"]').getBBox();
      const fim = linhaAnterior.getPointAtLength(linhaAnterior.getTotalLength());
      const inicio = linhaRestante.getPointAtLength(0);
      return Math.hypot(fim.x - inicio.x, fim.y - inicio.y) < 1 &&
        Math.hypot(fim.x - area.x - area.width / 2, fim.y - area.y - area.height / 2) < 1;
    }), 'Os dois traços se encontram no marcador mais recente.');
    const lerRotulos = () => mapa.evaluate(elemento => {
      const limites = elemento.getBoundingClientRect();
      const rotulos = [...elemento.querySelectorAll('.leaflet-tooltip')];
      return rotulos.every(rotulo => {
        const posicao = rotulo.getBoundingClientRect();
        return posicao.left >= limites.left && posicao.right <= limites.right &&
          posicao.top >= limites.top && posicao.bottom <= limites.bottom;
      }) && rotulos.some(rotulo => rotulo.textContent === 'Origem · Salvador') &&
        rotulos.some(rotulo => rotulo.textContent === 'Destino · Santos');
    });
    assert(await lerRotulos(), 'Origem, navio e destino estão enquadrados ao abrir.');
    const satelite = painelPosicao.getByRole('button', { name: 'Satélite', exact: true });
    const imagensPadrao = mapa.locator('img.leaflet-tile-loaded[src*="tile.openstreetmap.org"]');
    const imagensSatelite = mapa.locator('img.leaflet-tile-loaded[src*="tiles.maps.eox.at"]');
    await imagensSatelite.first().waitFor();
    await painelPosicao.locator('[data-mapa-satelite][aria-pressed="true"]').waitFor();
    assert(state.blocosSatelite.length > 0);
    assert.strictEqual(await imagensPadrao.count(), 0, 'O satélite abre como mapa padrão.');
    const tracadoInicial = await linhaRota.getAttribute('d');
    const centroInicial = await page.evaluate(() => mapaAisAtivo.getCenter());
    const zoomInicial = await page.evaluate(() => mapaAisAtivo.getZoom());

    await satelite.click();
    await imagensPadrao.first().waitFor();
    state.sateliteIndisponivel = true;
    await satelite.click();
    await painelPosicao.getByRole('status').filter({ hasText: 'Imagens de satélite indisponíveis.' }).waitFor();
    assert.strictEqual(await satelite.getAttribute('aria-pressed'), 'false');
    assert(await imagensPadrao.first().isVisible(), 'Falha do satélite preserva o mapa padrão.');

    state.sateliteIndisponivel = false;
    await satelite.click();
    await imagensSatelite.first().waitFor();
    await painelPosicao.locator('[data-mapa-satelite][aria-pressed="true"]').waitFor();
    assert.strictEqual(await imagensPadrao.count(), 0, 'Carrega somente a base selecionada.');
    assert(await mapa.getByRole('link', { name: 'EOxCloudless' }).isVisible());
    assert.deepStrictEqual(await page.evaluate(() => mapaAisAtivo.getCenter()), centroInicial);
    assert.strictEqual(await linhaRota.getAttribute('d'), tracadoInicial);
    assert(await posicaoConfirmada.isVisible());
    assert(await posicaoEstimada.isVisible());

    await page.evaluate(() => mapaAisAtivo.setZoom(18, { animate: false }));
    await mapa.locator('img.leaflet-tile-loaded[src*="/default/g/14/"]').first().waitFor();
    assert(state.blocosSatelite.every(zoom => zoom <= 14));
    await page.evaluate(zoom => mapaAisAtivo.setZoom(zoom, { animate: false }), zoomInicial);
    await satelite.click();
    await imagensPadrao.first().waitFor();
    assert.strictEqual(await satelite.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(await imagensSatelite.count(), 0);
    assert.strictEqual(state.globosSolicitados, 0);
    const centroAntesDoGlobo = await page.evaluate(() => mapaAisAtivo.getCenter());
    await painelPosicao.getByRole('button', { name: 'Globo 3D', exact: true }).click();
    const globo = painelPosicao.locator('[data-mapa-globo]');
    await globo.locator('.jk-globo-ais[data-estado="satelite"] canvas').waitFor();
    assert(await mapa.isHidden(), 'O globo assume a área do mapa.');
    assert(await satelite.isHidden(), 'Os controles da camada plana ficam ocultos no globo.');
    assert.strictEqual(state.globosSolicitados, 1);
    await painelPosicao.getByRole('button', { name: 'Voltar ao mapa 2D' }).click();
    assert(await globo.isHidden());
    assert.strictEqual(await globo.locator('canvas').count(), 0);
    assert(await linhaRota.isVisible());
    assert.deepStrictEqual(await page.evaluate(() => mapaAisAtivo.getCenter()), centroAntesDoGlobo);

    const raioInicial = await areaEstimada.evaluate(caminho => caminho.getBBox().width);
    await painelPosicao.getByRole('button', { name: 'Ver área estimada' }).click();
    await page.waitForFunction(() => document.querySelector('.leaflet-container path[stroke-dasharray="6 4"]').getBBox().width > 150);
    await painelPosicao.getByRole('button', { name: 'Ver as duas posições' }).click();
    assert(await areaEstimada.evaluate((caminho, inicial) => caminho.getBBox().width <= inicial + 2, raioInicial));
    const limites = await mapa.boundingBox();
    for (const rotulo of [posicaoConfirmada, posicaoEstimada]) {
      const posicao = await rotulo.boundingBox();
      assert(posicao.x >= limites.x && posicao.y >= limites.y);
      assert(posicao.x + posicao.width <= limites.x + limites.width);
      assert(posicao.y + posicao.height <= limites.y + limites.height);
    }
    await painelPosicao.getByRole('button', { name: 'Ver rota completa' }).click();
    assert(await lerRotulos());
  } else {
    await painelPosicao.locator('iframe').waitFor();
    assert(await painelPosicao.getByRole('button', { name: 'Satélite', includeHidden: true }).isHidden());
    assert(await painelPosicao.getByRole('button', { name: 'Ver área estimada', includeHidden: true }).isHidden());
    assert(await painelPosicao.getByRole('button', { name: 'Ver rota completa', includeHidden: true }).isHidden());
  }
  assert.match(await painelPosicao.innerText(), /Rota marítima estimada/);
  assert.match(await painelPosicao.innerText(), /Traçado passa pelos sinais AIS deste embarque/);
  assert.match(await painelPosicao.innerText(), /Salvador → Santos/);
  assert.match(await painelPosicao.innerText(), /Navio sintético/);
  assert.match(await painelPosicao.innerText(), /Wingo Marine/);
  assert.match(await painelPosicao.innerText(), /1,8 km/);
  assert.match(await painelPosicao.getByRole('link', { name: 'Abrir ponto estimado no mapa' }).getAttribute('href'), /mlat=-20\.1&mlon=-43\.2/);
  assert.match(await painelPosicao.getByRole('link', { name: 'Abrir posição confirmada no mapa' }).getAttribute('href'), /mlat=-23\.95&mlon=-46\.31/);
  const fotoDetalhe = page.locator('#embarqueDetalheFoto');
  await fotoDetalhe.locator('img[alt="Foto do navio IMO ' + fotoNavio.imo + '"]').waitFor();
  assert.strictEqual(await fotoDetalhe.getByRole('link', { name: fotoNavio.autor }).getAttribute('href'), fotoNavio.arquivo_url);
  assert.strictEqual(await fotoDetalhe.getByRole('link', { name: fotoNavio.licenca }).getAttribute('href'), fotoNavio.licenca_url);
  assert.strictEqual(await painelPosicao.locator('figure').count(), 0);
  assert(await painelPosicao.evaluate(painel => {
    const estilo = getComputedStyle(painel);
    const larguraDisponivel = painel.clientWidth - parseFloat(estilo.paddingLeft) - parseFloat(estilo.paddingRight);
    const mapa = painel.querySelector('.posicao-api-mapa-embutido');
    return Math.abs(mapa.getBoundingClientRect().width - larguraDisponivel) <= 1;
  }), 'O mapa AIS deve usar toda a largura do painel.');
  state.aisIndisponivel = true;
  await page.locator('[data-detalhe-acao="mapa-navio"]').click();
  await painelPosicao.getByRole('link', { name: 'Abrir mapa público do navio' }).waitFor();
  assert.match(await painelPosicao.innerText(), /Rota marítima estimada/);
  assert.match(await painelPosicao.innerText(), /sem confirmação/);
  assert.strictEqual(await chegada.count(), 0, 'A projeção anterior some quando não há posição confirmada.');
  assert.strictEqual(await painelPosicao.locator('figure').count(), 0);
  assert(await fotoDetalhe.locator('img[alt="Foto do navio IMO ' + fotoNavio.imo + '"]').isVisible());
  if (leafletDirectory) {
    await painelPosicao.locator('path.trecho-indefinido').waitFor({ state: 'attached' });
    assert.strictEqual(await painelPosicao.locator('path.trecho-percorrido, path.trecho-trilhaAis').count(), 0);
  }

  await page.locator('#btnVoltarEmbarque').click();
  await embarque.locator('img[alt="Foto do navio IMO ' + fotoNavio.imo + '"]').waitFor();
  assert.strictEqual(await cartoes.first().locator('figcaption').innerText(), 'Imagem ilustrativa');
  assert.strictEqual(state.fotosConsultadas.filter(imo => imo === fotoNavio.imo).length, 1,
    'O cartão e o detalhe compartilham a consulta da foto do IMO confirmado.');
  await page.getByRole('tab', { name: 'Pedidos', exact: true }).click();
}

async function testSearchAndStoreFilters(page, state) {
  await waitCount(page, 3);
  assert.strictEqual(await card(page, 'merged').count(), 0, 'Originais unidas não aparecem como pedidos ativos.');
  const statusContagem = page.locator('#status');
  await storeFilter(page, 'Todas as lojas');
  assert.strictEqual(await statusContagem.innerText(), 'Total exibido: 3 lista(s).');
  const before = state.updates.length;
  const filters = await page.locator('#lojaFiltroListas').innerText();
  const boarding = await page.locator('#embarquesWrap').innerText();
  const search = page.locator('#buscarListasImportacoes');
  for (const [term, expected] of [['AGUAS', 2], ['inv-beta', 1], ['agata', 2], ['iris', 2], ['impossivel', 0]]) {
    await search.fill(term);
    await waitCount(page, expected);
    assert.strictEqual(await statusContagem.innerText(), 'Total exibido: ' + expected + ' lista(s).');
    assert.strictEqual(await page.locator('#lojaFiltroListas').innerText(), filters, 'Busca não altera contagens das lojas.');
    assert.strictEqual(await page.locator('#embarquesWrap').innerText(), boarding, 'Busca não altera embarques.');
  }
  await search.fill('inv-gamma');
  await storeFilter(page, stores[0].nome);
  await waitCount(page, 0);
  assert.strictEqual(await statusContagem.innerText(), 'Total exibido: 0 lista(s) | Loja: ' + stores[0].nome + '.');
  await storeFilter(page, 'Todas as lojas');
  await waitCount(page, 1);
  assert.strictEqual(await statusContagem.innerText(), 'Total exibido: 1 lista(s).');
  await search.fill('');
  await waitCount(page, 3);
  assert.strictEqual(await statusContagem.innerText(), 'Total exibido: 3 lista(s).');
  assert.strictEqual(state.updates.length, before, 'Busca e filtros não salvam dados.');
  assert.deepStrictEqual(state.deletions, []);
}

async function testSixEditors(page, state) {
  const url = page.url();
  const fields = [
    { selector: '.nome-lista', field: 'nome_lista', value: 'Pedido Renomeado', display: 'Pedido Renomeado' },
    { selector: '[data-invoice-pill]', field: 'numero_invoice', value: 'INV-EDITADA', display: 'INV-EDITADA' },
    { selector: '[data-loja-pill]', field: 'loja', value: stores[1].nome, display: stores[1].nome },
    { selector: '[data-fornecedor-pill]', field: 'fornecedor_id', value: suppliers[1].nome_empresa,
      payload: suppliers[1].id, display: suppliers[1].nome_empresa },
    { selector: '[data-nacionalizador-pill]', field: 'nacionalizador_id', value: nationalizers[1].nome_empresa,
      payload: nationalizers[1].id, display: nationalizers[1].nome_empresa },
    { selector: '[data-order-date-pill]', field: 'order_date', value: '2026-10-12', display: '12/10/2026' },
  ];
  for (const field of fields) {
    const before = state.updates.length;
    let control = card(page, 'alpha').locator(field.selector);
    await control.click();
    assert.strictEqual(await card(page, 'alpha').locator('input').count(), 0, 'Clique simples não edita ' + field.field);
    assert.strictEqual(page.url(), url, 'Clique no campo não abre a lista.');
    await control.dblclick();
    let input = card(page, 'alpha').locator('input');
    await input.waitFor({ state: 'visible' });
    await input.fill(field.value);
    await input.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#listaWrap .lista-item input'));
    assert.strictEqual(state.updates.length, before, 'Escape não salva ' + field.field);
    control = card(page, 'alpha').locator(field.selector);
    await control.dblclick();
    input = card(page, 'alpha').locator('input');
    await input.waitFor({ state: 'visible' });
    if (field.field.endsWith('_id')) {
      await input.waitFor({ state: 'visible' });
      await page.waitForFunction(() => document.querySelector('#listaWrap .lista-item input')?.dataset.cadastroCarregado === '1');
    }
    await input.fill(field.value);
    await input.press('Enter');
    await closed(page, 'alpha', field.selector, field.display);
    assert.strictEqual(state.updates.length, before + 1, 'Enter e blur produzem um PUT para ' + field.field);
    assert.deepStrictEqual(state.updates.at(-1), { id: 'alpha', payload: { [field.field]: field.payload || field.value } });
    assert.strictEqual(page.url(), url, 'Salvar o campo não pode abrir o detalhe.');
  }
  const search = page.locator('#buscarListasImportacoes');
  await search.fill('renomeado');
  await waitCount(page, 1);
  assert.strictEqual(await card(page, 'alpha').locator('.nome-lista').innerText(), 'Pedido Renomeado');
  await search.fill('pedido aguas');
  await waitCount(page, 0);
  await search.fill('');
  await waitCount(page, 3);
  assert.strictEqual(await card(page, 'alpha').locator('.nome-lista').innerText(), 'Pedido Renomeado',
    'Filtrar não pode recuperar o nome antigo do cache.');
  await page.reload();
  await waitCount(page, 3);
  assert.strictEqual(await card(page, 'alpha').locator('.nome-lista').innerText(), 'Pedido Renomeado');
}

async function testSearchDuringSave(page, state) {
  for (const edit of [
    { field: 'nome_lista', selector: '.nome-lista', value: 'Pedido Renomeado Pendente', term: 'pendente' },
    { field: 'numero_invoice', selector: '[data-invoice-pill]', value: 'INV-ASSINCRONA', term: 'assincrona' },
  ]) {
    let release;
    state.putGates[edit.field] = new Promise(resolve => { release = resolve; });
    const before = state.updates.length;
    await card(page, 'alpha').locator(edit.selector).dblclick();
    const input = card(page, 'alpha').locator('input');
    await input.fill(edit.value);
    await input.press('Enter');
    await page.waitForFunction(() => document.querySelector('#listaWrap .lista-item input')?.disabled);
    const currentEditor = await input.elementHandle();
    await page.locator('#buscarListasImportacoes').fill(edit.term);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await currentEditor.evaluate(element => element.isConnected),
      'Buscar durante PUT não pode desmontar o editor de ' + edit.field);
    release();
    await waitCount(page, 1);
    await closed(page, 'alpha', edit.selector, edit.value);
    assert.match(await page.locator('#status').innerText(), /atualizado com sucesso\./,
      'A busca pendente deve manter a confirmação da edição de ' + edit.field);
    assert.strictEqual(state.updates.length, before + 1, 'Busca durante PUT deve compartilhar a edição pendente.');
    assert.deepStrictEqual(state.updates.at(-1), { id: 'alpha', payload: { [edit.field]: edit.value } });
    await page.locator('#buscarListasImportacoes').fill('');
    await waitCount(page, 3);
  }
}

async function testMenuAndNavigation(page, state) {
  const row = card(page, 'alpha');
  const currentName = state.lists.find(list => list.id === 'alpha').nome_lista;
  const trigger = row.locator('[data-menu-lista]');
  const menu = page.locator('#menuListaImportacoes');
  const before = state.updates.length;
  await trigger.click();
  await menu.waitFor({ state: 'visible' });
  assert.strictEqual(await trigger.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.strictEqual(await trigger.getAttribute('aria-expanded'), 'false');
  await trigger.click();
  await page.locator('#buscarListasImportacoes').click();
  await menu.waitFor({ state: 'hidden' });
  await trigger.click();
  await menu.locator('[data-menu-editar]').click();
  const input = card(page, 'alpha').locator('.nome-lista-input');
  await input.waitFor({ state: 'visible' });
  await input.fill('Nome cancelado no menu');
  await input.press('Escape');
  assert.strictEqual(state.updates.length, before, 'Editar pelo menu e cancelar não pode salvar.');
  assert.strictEqual(await card(page, 'alpha').locator('.nome-lista').innerText(), currentName);
  await trigger.click();
  const confirmation = page.waitForEvent('dialog');
  const deleteClick = menu.locator('[data-menu-excluir]').click();
  const dialog = await confirmation;
  assert.strictEqual(dialog.type(), 'confirm');
  assert(dialog.message().includes(currentName), 'Excluir deve mostrar o nome atual.');
  await dialog.dismiss();
  await deleteClick;
  assert.deepStrictEqual(state.deletions, [], 'Cancelar confirmação não emite DELETE.');
  await trigger.click();
  await menu.locator('[data-menu-abrir]').click();
  await page.waitForURL('**/importacoes_lista.html?lista_id=alpha');
  await page.goto(host);
  await waitCount(page, 3);
  await card(page, 'beta').locator('[data-abrir-lista]').click();
  await page.waitForURL('**/importacoes_lista.html?lista_id=beta');
  assert.strictEqual(state.updates.length, before, 'Menu e navegação não salvam dados.');
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(() => {
      if (location.origin !== 'http://jk.test') return;
      localStorage.setItem('jk_embarques_importacoes', JSON.stringify([
        { id: 'synthetic-boarding', nome: 'Embarque Sintético', lista_ids: ['alpha', 'gamma'],
          porto_origem: 'Ningbo', porto_destino: 'Santos', eta: '2026-12-03', numero_imo: '1234567' },
        { id: 'synthetic-no-route', nome: 'Embarque sem rota', lista_ids: ['beta'], numero_imo: '1234568' },
      ]));
    });
    const state = fixture();
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await installRoutes(page, state);
    await page.goto(host);
    if (previewDirectory) {
      fs.mkdirSync(previewDirectory, { recursive: true });
      await waitCount(page, 3);
      await page.screenshot({ path: path.join(previewDirectory, 'importacoes-real-desktop.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 900 });
      await page.screenshot({ path: path.join(previewDirectory, 'importacoes-real-mobile.png'), fullPage: true });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        'Interface deve caber no viewport móvel.');
      await page.setViewportSize({ width: 375, height: 900 });
      await page.screenshot({ path: path.join(previewDirectory, 'importacoes-real-mobile-375.png'), fullPage: true });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Interface deve caber em 375 px.');
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await testTabs(page);
    console.log('PASS abas e embarques: dois cartões, dados e ações, abertura, teclado e filtros preservados.');
    await testFotoEMapaAis(page, state);
    console.log('PASS foto e mapa AIS: MMSI exato, IMO confirmado, crédito e foto restrita ao embarque identificado.');
    await testSearchAndStoreFilters(page, state);
    console.log('PASS busca: acentos, campos, filtros de loja, contagens e zero mutações.');
    await testSixEditors(page, state);
    console.log('PASS edições: seis duplos cliques, Escape/Enter, payloads isolados, nome no cache e recarga.');
    await testSearchDuringSave(page, state);
    console.log('PASS busca durante PUT: nome e Invoice preservam editor, cache atualizado e um envio.');
    await testMenuAndNavigation(page, state);
    console.log('PASS menu: abrir/fechar, Escape, clique externo, editar/cancelar, confirmação e navegação.');
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(state.routeErrors, []);
    assert.deepStrictEqual(state.unexpected, [], 'Todos os requests devem ficar na fixture sintética.');
    console.log('Importações interface da lista: OK; nenhuma API real ou aplicação instalada acessada.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
