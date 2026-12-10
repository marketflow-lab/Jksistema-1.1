'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const previewDirectory = process.env.JK_PACKING_PREVIEW_DIR;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const lists = ['empty', 'ready', 'fallback', 'legacy', 'error', 'upload-error', 'cancel', 'delete'].map(id => ({
  id, nome_lista: id === 'empty' ? 'Lista <img src=x onerror="window.__packingXss=1">' : 'Pedido sintético ' + id,
  loja: 'Loja sintética', store_id: 'synthetic-store', status: 'Analisando orçamento',
  supplier: 'Fornecedor sintético', fornecedor_id: 'supplier-a', nacionalizador: 'Empresa sintética',
  numero_invoice: id === 'legacy' ? '' : 'INV-' + id.toUpperCase(), order_date: '2026-10-05',
  packing_list_ready: !['empty', 'upload-error', 'cancel'].includes(id),
  packing_list_documento_id: id === 'delete' ? 'a'.repeat(32) : '',
  total_itens: 1, total_quantidade: 2, total_m3: 0.03, total_usd: 20,
  itens: [{ SKU: 'SYN-001', Quantidade: 2, 'Valor unidade': 10, 'Valor total': 20 }],
}));
const packingReady = Object.fromEntries(lists.map(list => [list.id, list.packing_list_ready && list.id !== 'fallback']));
const state = { deletions: [], confirmDelete: false, failDelete: false, downloads: [], uploads: [], updates: [], alerts: [], errors: [], routeErrors: [], chooserCount: 0,
  downloadGate: null, uploadGate: null, putGate: null, failUpload: false, failPUT: false };
const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const button = (page, id) => page.locator('[data-packing-list][data-packing-lista-id="' + id + '"]');
const modal = page => page.locator('dialog.packing-list-dialog');
const input = page => modal(page).locator('input[type=file]');
const file = { name: 'synthetic-packing.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from('PK synthetic packing') };
async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) { assert(Date.now() < deadline, 'A operação sintética excedeu o tempo esperado'); await new Promise(resolve => setTimeout(resolve, 20)); }
}

async function assertPackingAppearance(page, id, expectedState) {
  const appearance = await button(page, id).evaluate(element => {
    const style = getComputedStyle(element);
    const parseColors = value => [...value.matchAll(/rgba?\(([^)]+)\)/g)]
      .map(match => match[1].split(',').map(Number));
    return {
      background: parseColors(style.backgroundImage === 'none' ? style.backgroundColor : style.backgroundImage),
      border: parseColors(style.borderTopColor)[0],
      borderWidth: parseFloat(style.borderTopWidth),
      title: element.title,
    };
  });
  const isExpectedColor = ([red, green, blue, alpha = 1]) => alpha > 0 && (expectedState === 'ready'
    ? green > red && green > blue
    : blue > red && blue > green);
  const description = id + ': ' + (expectedState === 'ready' ? 'documento confirmado deve aparecer verde' : 'sem confirmação deve aparecer azul');
  assert(appearance.background.length > 0 && appearance.background.every(isExpectedColor),
    description + ' no fundo: ' + JSON.stringify(appearance.background));
  assert(appearance.borderWidth > 0 && appearance.border && isExpectedColor(appearance.border),
    description + ' na borda: ' + JSON.stringify(appearance.border));
  const expectedTitle = { ready: 'Baixar Packing List', missing: 'Incluir Packing List', unknown: 'Abrir Packing List' };
  assert.strictEqual(appearance.title, expectedTitle[expectedState], id + ': ação deve acompanhar a confirmação do documento');
}

async function assertDocumentButtonsFit(page) {
  for (const selector of ['[data-commercial-invoice]', '[data-packing-list]']) {
    const buttons = page.locator(selector);
    assert(await buttons.count() > 0, 'A lista deve manter os dois tipos de documento');
    for (const element of await buttons.all()) {
      assert(await element.isVisible(), 'Botão de documento deve permanecer visível');
      const dimensions = await element.evaluate(button => {
        const bounds = button.getBoundingClientRect();
        return { x: bounds.x, right: bounds.right, height: bounds.height,
          contentFits: button.scrollWidth <= button.clientWidth + 1, viewport: window.innerWidth };
      });
      assert(dimensions.height >= 32, 'Botão de documento deve oferecer área de clique destacada');
      assert(dimensions.x >= 0 && dimensions.right <= dimensions.viewport + 1 && dimensions.contentFits,
        'Texto e botão de documento devem caber na tela: ' + JSON.stringify(dimensions));
    }
  }
}

async function routes(page) {
  await page.route('**/*', async route => {
    const request = route.request();
    try {
      const url = new URL(request.url());
      const pathname = url.pathname;
      if (url.origin !== 'http://jk.test') {
        if (url.hostname === 'economia.awesomeapi.com.br') return json(route, { USDBRL: { bid: '5.00' } });
        return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
      }
      if (pathname === '/importacoes.html') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(root, 'static', 'importacoes.html')) });
      if (pathname === '/auth.js') return route.fulfill({ status: 200, contentType: 'application/javascript', body: 'window.verificarSessao=()=>true;window.obterAuthHeaders=()=>({Authorization:"Bearer synthetic"});' });
      if (pathname.startsWith('/medias_compras/')) return route.fulfill({ status: 200, contentType: pathname.endsWith('.css') ? 'text/css' : 'application/javascript', body: fs.readFileSync(path.join(root, 'static', pathname.slice(1))) });
      if (pathname.startsWith('/api/')) assert.strictEqual(request.headers().authorization, 'Bearer synthetic');
      if (pathname === '/api/lojas') return json(route, [{ nome: 'Loja sintética', store_id: 'synthetic-store' }]);
      if (pathname === '/api/cadastro/fornecedores') return json(route, [{ id: 'supplier-a', nome_empresa: 'Fornecedor sintético' }]);
      if (pathname === '/api/cadastro/nacionalizadores') return json(route, []);
      if (pathname === '/api/medias-compras/listas-pedidos') return json(route, { listas: structuredClone(lists) });
      const packing = pathname.match(/^\/api\/medias-compras\/listas-pedidos\/([^/]+)\/packing-list(\/importar-excel)?$/);
      if (packing) {
        const id = decodeURIComponent(packing[1]);
        const list = lists.find(item => item.id === id);
        assert(list, 'Packing deve pertencer a uma lista sintética');
        if (packing[2]) {
          assert.strictEqual(request.method(), 'POST');
          assert(request.headers()['content-type'].startsWith('multipart/form-data; boundary='));
          assert(request.postDataBuffer().includes(Buffer.from('name="file"')));
          assert(request.postDataBuffer().includes(Buffer.from('filename="synthetic-packing.xlsx"')));
          state.uploads.push(id);
          const gate = state.uploadGate;
          const fail = state.failUpload;
          state.failUpload = false;
          if (gate) await gate;
          if (fail) return json(route, { detail: 'Planilha sintética inválida' }, 400);
          packingReady[id] = true;
          list.packing_list_documento_id = 'b'.repeat(32);
          list.packing_list_ready = true;
          return json(route, { success: true, packing_list_ready: true, lista: structuredClone(list) });
        }
        if (request.method() === 'DELETE') {
          state.deletions.push([id, url.searchParams.get('documento_id')]);
          if (state.failDelete) return json(route, { detail: 'Falha ao excluir documento sintético' }, 503);
          if (url.searchParams.get('documento_id') !== list.packing_list_documento_id) {
            return json(route, { detail: 'O Packing List foi substituído' }, 409);
          }
          packingReady[id] = false;
          Object.assign(list, { packing_list_ready: false, packing_list_documento_id: '', packing_list_totais: null,
            m3_fonte: 'lista', total_m3: 0.03 });
          return json(route, { success: true, packing_list_ready: false, lista: structuredClone(list) });
        }
        assert.strictEqual(request.method(), 'GET');
        state.downloads.push({ id, invoice: list.numero_invoice, date: list.order_date });
        if (state.downloadGate) await state.downloadGate;
        if (!packingReady[id]) {
          list.packing_list_ready = false;
          return json(route, { detail: 'Packing List não incluído' }, 404);
        }
        if (id === 'error') return json(route, { detail: 'Erro sintético real no documento' }, 503);
        return route.fulfill({ status: 200, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          headers: { 'Content-Disposition': 'attachment; filename="packing_list_synthetic.xlsx"' }, body: Buffer.from('PK synthetic document') });
      }
      const detail = pathname.match(/^\/api\/medias-compras\/listas-pedidos\/([^/]+)$/);
      if (detail) {
        const list = lists.find(item => item.id === decodeURIComponent(detail[1]));
        assert(list);
        if (request.method() === 'GET') {
          assert.strictEqual(url.searchParams.get('somente_salvos'), 'true', 'Preflight deve consultar apenas os dados salvos');
          return json(route, { lista: { ...structuredClone(list), packing_list_ready: packingReady[list.id] } });
        }
        assert.strictEqual(request.method(), 'PUT');
        const payload = request.postDataJSON();
        assert.strictEqual(Object.keys(payload).length, 1, 'Salvamento deve enviar apenas o campo editado');
        state.updates.push({ id: list.id, payload });
        const gate = state.putGate;
        const fail = state.failPUT;
        state.failPUT = false;
        if (gate) await gate;
        if (fail) return json(route, { detail: 'Falha sintética no salvamento' }, 503);
        Object.assign(list, payload);
        return json(route, { lista: structuredClone(list) });
      }
      if (pathname.startsWith('/api/')) return json(route, {});
      if (pathname.startsWith('/importacoes_lista.html')) throw new Error('Packing List abriu o detalhe indevidamente');
      return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    } catch (error) {
      if (request.failure()) return;
      state.routeErrors.push(error.message);
      return json(route, { detail: error.message }, 500);
    }
  });
}

async function download(page, id) {
  const event = page.waitForEvent('download');
  await button(page, id).click();
  const result = await event;
  assert.strictEqual(result.suggestedFilename(), 'packing_list_synthetic.xlsx');
  await page.waitForFunction(id => !document.querySelector('[data-packing-lista-id="' + id + '"]').disabled, id);
  await assertPackingAppearance(page, id, 'ready');
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, acceptDownloads: true });
    page.on('pageerror', error => state.errors.push(error.message));
    page.on('dialog', async dialog => {
      state.alerts.push(dialog.message());
      if (dialog.type() === 'confirm' && state.confirmDelete) await dialog.accept();
      else await dialog.dismiss();
    });
    page.on('filechooser', () => { state.chooserCount++; });
    let downloadEvents = 0;
    page.on('download', () => { downloadEvents++; });
    await page.addInitScript(() => localStorage.setItem('importacoes_lista_resumo_editavel', JSON.stringify({ legacy: { numero_invoice: 'INV-LEGACY-LOCAL' } })));
    await routes(page);
    await page.goto('http://jk.test/importacoes.html');
    await button(page, 'empty').waitFor();
    const originalURL = page.url();
    for (const id of ['ready', 'fallback', 'legacy', 'error']) await assertPackingAppearance(page, id, 'ready');
    for (const id of ['empty', 'upload-error', 'cancel']) await assertPackingAppearance(page, id, 'missing');
    await assertDocumentButtonsFit(page);
    if (previewDirectory) {
      fs.mkdirSync(previewDirectory, { recursive: true });
      await page.screenshot({ path: path.join(previewDirectory, 'documentos-lista-desktop.png'), fullPage: true });
    }

    // Empty state, accessible modal, explicit chooser, cancellation and keyboard activation.
    await button(page, 'empty').click();
    await modal(page).waitFor({ state: 'visible' });
    assert.strictEqual(await modal(page).locator('h2').textContent(), 'Incluir Packing List');
    assert.strictEqual(await input(page).getAttribute('accept'), '.xlsx');
    assert.strictEqual(state.chooserCount, 0, 'O modal não pode disparar filepicker automaticamente');
    assert.strictEqual(await page.evaluate(() => window.__packingXss), undefined);
    assert((await modal(page).textContent()).includes('<img src=x'));
    if (previewDirectory) { fs.mkdirSync(previewDirectory, { recursive: true }); await page.screenshot({ path: path.join(previewDirectory, 'packing-incluir-desktop.png') }); }
    await modal(page).locator('[data-packing-list-cancelar]').click();
    assert.strictEqual(state.uploads.length, 0);
    await button(page, 'empty').press('Enter');
    await modal(page).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await modal(page).waitFor({ state: 'detached' });
    console.log('Packing List: modal acessível, cancelamento e nenhuma navegação/filepicker automático: OK');

    // Invalid file, single upload, no automatic download, following click downloads.
    await button(page, 'empty').click();
    await input(page).setInputFiles({ ...file, name: 'invalid.txt' });
    assert.strictEqual(await modal(page).locator('[data-packing-list-enviar]').isDisabled(), true);
    await input(page).setInputFiles(file);
    const uploadGate = deferred(); state.uploadGate = uploadGate.promise;
    await modal(page).locator('form').evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
    await until(() => state.uploads.length === 1);
    assert.strictEqual(await modal(page).locator('[data-packing-list-enviar]').isDisabled(), true);
    uploadGate.resolve(); state.uploadGate = null;
    await modal(page).waitFor({ state: 'detached' });
    assert.strictEqual(downloadEvents, 0);
    await assertPackingAppearance(page, 'empty', 'ready');
    await download(page, 'empty');
    assert.strictEqual(state.downloads.at(-1).id, 'empty');
    assert.strictEqual(state.uploads.length, 1);
    console.log('Packing List: upload multipart único e download somente no próximo clique: OK');

    // Stale ready flag/404 enters the same modal; real errors preserve download button.
    await button(page, 'fallback').click();
    await modal(page).waitFor({ state: 'visible' });
    await assertPackingAppearance(page, 'fallback', 'missing');
    await modal(page).locator('[data-packing-list-cancelar]').click();
    await button(page, 'error').click();
    await until(() => state.alerts.includes('Erro sintético real no documento'));
    assert.strictEqual(await modal(page).count(), 0);
    assert.strictEqual(await button(page, 'error').isDisabled(), false);
    await assertPackingAppearance(page, 'error', 'ready');
    console.log('Packing List: 404 abre inclusão; erro real permanece erro: OK');

    // Upload error remains reviewable and permits retry.
    await button(page, 'upload-error').click(); await input(page).setInputFiles(file);
    state.failUpload = true;
    await modal(page).locator('[data-packing-list-enviar]').click();
    await page.waitForFunction(() => document.querySelector('[data-packing-list-status]')?.textContent.includes('Planilha sintética inválida'));
    assert.strictEqual(await modal(page).locator('[data-packing-list-enviar]').isDisabled(), false);
    await assertPackingAppearance(page, 'upload-error', 'missing');
    const eventsBeforeRetry = downloadEvents;
    await modal(page).locator('[data-packing-list-enviar]').click();
    await modal(page).waitFor({ state: 'detached' });
    assert.strictEqual(downloadEvents, eventsBeforeRetry);
    await assertPackingAppearance(page, 'upload-error', 'ready');
    console.log('Packing List: falha de upload e retry sem download automático: OK');

    // A cancelled request may finish server-side; the next click checks its current state.
    await button(page, 'cancel').click(); await input(page).setInputFiles(file);
    const cancelGate = deferred(); state.uploadGate = cancelGate.promise;
    const uploadsBeforeCancel = state.uploads.length;
    await modal(page).locator('[data-packing-list-enviar]').click();
    await until(() => state.uploads.length === uploadsBeforeCancel + 1);
    await modal(page).locator('[data-packing-list-cancelar]').click();
    await modal(page).waitFor({ state: 'detached' });
    await assertPackingAppearance(page, 'cancel', 'unknown');
    cancelGate.resolve(); state.uploadGate = null;
    await until(() => packingReady.cancel);
    await assertPackingAppearance(page, 'cancel', 'unknown');
    await download(page, 'cancel');
    console.log('Packing List: cancelamento ativo e consulta posterior ao servidor: OK');

    // Pending invoice/date saves finish before the document request.
    for (const [field, selector, value] of [
      ['numero_invoice', '[data-invoice-pill][data-invoice-lista-id="ready"]', 'INV-CURRENT'],
      ['order_date', '[data-order-date-pill][data-lista-order-date-id="ready"]', '2026-10-17'],
    ]) {
      const gate = deferred(); state.putGate = gate.promise;
      await page.locator('#listaWrap ' + selector).dblclick();
      const editor = page.locator('#listaWrap ' + selector + ' input');
      await editor.fill(value); await editor.press('Enter');
      await until(() => state.updates.some(update => update.id === 'ready' && update.payload[field] === value));
      const before = state.downloads.length;
      const result = page.waitForEvent('download');
      await button(page, 'ready').click();
      assert.strictEqual(state.downloads.length, before);
      gate.resolve(); state.putGate = null; await result;
      assert.strictEqual(state.downloads.at(-1)[field === 'order_date' ? 'date' : 'invoice'], value);
      await page.waitForFunction(() => !document.querySelector('[data-packing-lista-id="ready"]').disabled);
    }
    await download(page, 'legacy');
    assert.strictEqual(state.downloads.at(-1).invoice, 'INV-LEGACY-LOCAL');
    assert(state.updates.some(update => update.id === 'legacy' && update.payload.numero_invoice === 'INV-LEGACY-LOCAL'));
    console.log('Packing List: aguarda invoice/data e persiste invoice legado antes de gerar: OK');

    // Duplicate clicks and failed saves never generate duplicate/stale documents.
    const gate = deferred(); state.downloadGate = gate.promise;
    const before = state.downloads.length;
    const result = page.waitForEvent('download');
    await button(page, 'ready').evaluate(element => { element.click(); element.click(); });
    await until(() => state.downloads.length === before + 1);
    gate.resolve(); state.downloadGate = null; await result;
    await page.waitForFunction(() => !document.querySelector('[data-packing-lista-id="ready"]').disabled);
    assert.strictEqual(state.downloads.length, before + 1);
    const failGate = deferred(); state.putGate = failGate.promise; state.failPUT = true;
    await page.locator('#listaWrap [data-invoice-lista-id="ready"]').dblclick();
    const editor = page.locator('#listaWrap [data-invoice-lista-id="ready"] input');
    await editor.fill('INV-FAILED'); await editor.press('Enter');
    await until(() => state.updates.some(update => update.payload.numero_invoice === 'INV-FAILED'));
    const countBeforeFailure = state.downloads.length;
    await button(page, 'ready').click();
    failGate.resolve(); state.putGate = null;
    await until(() => state.alerts.some(message => message.includes('Salve o número da Invoice antes de gerar o Packing List')));
    assert.strictEqual(state.downloads.length, countBeforeFailure);
    await assertPackingAppearance(page, 'ready', 'ready');
    await editor.press('Escape');
    console.log('Packing List: duplo clique e falha de salvamento protegidos: OK');

    // Only the green button offers document deletion. The standard row menu remains separate.
    const packingMenu = page.locator('#menuListaImportacoes');
    const deleteAction = packingMenu.getByRole('menuitem', { name: 'Excluir Packing List', exact: true });
    const target = button(page, 'delete');
    const targetRow = page.locator('#listaWrap .lista-item').filter({ has: target });
    const downloadsBeforeDelete = state.downloads.length;
    const initialCount = await page.locator('#listaWrap [data-packing-list]').count();
    await button(page, 'fallback').click({ button: 'right' });
    assert(await packingMenu.isHidden());
    const size = await target.boundingBox();
    await target.click({ button: 'right', position: { x: size.width - 12, y: size.height - 3 } });
    assert.deepStrictEqual(await packingMenu.getByRole('menuitem').allTextContents(), ['Excluir Packing List']);
    assert.strictEqual(state.downloads.length, downloadsBeforeDelete);
    if (previewDirectory) {
      const box = await target.boundingBox();
      const menuBox = await packingMenu.boundingBox();
      const left = Math.max(0, Math.min(box.x, menuBox.x) - 18);
      const top = Math.max(0, Math.min(box.y, menuBox.y) - 18);
      await page.screenshot({ path: path.join(previewDirectory, 'excluir-packing-list.png'),
        clip: { x: left, y: top, width: Math.min(1440, Math.max(box.x + box.width, menuBox.x + menuBox.width) + 18) - left,
          height: Math.max(box.y + box.height, menuBox.y + menuBox.height) + 18 - top } });
    }
    await page.keyboard.press('Escape');
    assert(await target.evaluate(el => document.activeElement === el));
    await target.click({ button: 'right' });
    await deleteAction.click();
    assert(state.alerts.at(-1).includes('Pedido sintético delete'));
    assert.strictEqual(state.deletions.length, 0, 'Cancelar não exclui o arquivo');
    await assertPackingAppearance(page, 'delete', 'ready');
    state.confirmDelete = true;
    state.failDelete = true;
    await target.click({ button: 'right' }); await deleteAction.click();
    await until(() => state.alerts.includes('Falha ao excluir documento sintético'));
    await assertPackingAppearance(page, 'delete', 'ready');
    state.failDelete = false;
    // Another client replaces the document between opening the menu and confirming.
    await target.click({ button: 'right' });
    lists.find(item => item.id === 'delete').packing_list_documento_id = 'c'.repeat(32);
    await deleteAction.click();
    await until(() => state.alerts.includes('O Packing List foi substituído'));
    await page.waitForFunction(() => todasListasCache.find(item => item.id === 'delete').packing_list_documento_id === 'c'.repeat(32));
    assert.strictEqual(packingReady.delete, true);
    await target.click({ button: 'right' }); await deleteAction.click();
    await until(() => !packingReady.delete);
    await page.waitForFunction(() => document.querySelector('[data-packing-lista-id="delete"]').title === 'Incluir Packing List');
    await assertPackingAppearance(page, 'delete', 'missing');
    assert.deepStrictEqual(state.deletions, [['delete', 'a'.repeat(32)], ['delete', 'a'.repeat(32)], ['delete', 'c'.repeat(32)]]);
    assert.strictEqual(await page.locator('#listaWrap [data-packing-list]').count(), initialCount);
    assert.strictEqual(await targetRow.locator('[data-commercial-invoice], [data-etiquetas]').count(), 2);
    assert((await targetRow.innerText()).includes('Packing List não anexado'));
    await target.click({ button: 'right' }); assert(await packingMenu.isHidden());
    await target.click(); await input(page).setInputFiles(file);
    await modal(page).locator('[data-packing-list-enviar]').click();
    await modal(page).waitFor({ state: 'detached' });
    await assertPackingAppearance(page, 'delete', 'ready');
    assert.strictEqual(state.downloads.length, downloadsBeforeDelete);
    state.confirmDelete = false;
    console.log('Packing List: menu restrito ao anexo, cancelamento, falha, exclusão e novo upload: OK');

    await page.setViewportSize({ width: 390, height: 844 });
    await assertPackingAppearance(page, 'empty', 'ready');
    await assertPackingAppearance(page, 'fallback', 'missing');
    await assertDocumentButtonsFit(page);
    if (previewDirectory) await page.screenshot({ path: path.join(previewDirectory, 'documentos-lista-mobile.png'), fullPage: true });
    await button(page, 'fallback').click(); await modal(page).waitFor({ state: 'visible' });
    const bounds = await modal(page).boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= 390, 'Modal deve caber na tela móvel');
    if (previewDirectory) await page.screenshot({ path: path.join(previewDirectory, 'packing-incluir-mobile.png') });
    await modal(page).locator('[data-packing-list-cancelar]').click();
    assert.strictEqual(page.url(), originalURL);
    assert.strictEqual(state.chooserCount, 0);
    assert.deepStrictEqual(state.errors, []);
    assert.deepStrictEqual(state.routeErrors, []);
    console.log('Packing List: cenários de navegador aprovados; todas as requisições simuladas.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
