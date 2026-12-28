'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { expect } = require('@playwright/test');
const { environment, origin, gate, unit } = require('./importacoes_custos_revisoes_browser');

(async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const { context, lista, item, state } = await environment(browser, true);
        const pedidos = [];
        let pendente;
        item.NCM = '8529.10.90';
        item['Frete Internacional'] = 450;
        lista.itens[1].NCM = '87089990';
        lista.itens[1]['Frete Internacional'] = 117;
        lista.itens.push({ SKU: 'ZERO', Quantidade: 0 });
        await context.route('**/simulador-importacao.css', route => route.fulfill({
            path: path.resolve(__dirname, '../static/simulador-importacao.css')
        }));
        await context.route('**/api/simulador/importacao/calcular', async route => {
            const req = route.request();
            assert.equal(req.method(), 'POST');
            assert.equal(req.headers().authorization, 'Bearer synthetic');
            const dados = req.postDataJSON();
            pedidos.push(dados);
            if (pendente) await pendente.promise;
            const itens = dados.itens.map(i => ({
                ...i, tarifa: { ii: 16, ipi: 0, pis: 2.1, cofins: 9.65, icms: 1.75, fonte: 'Dados de teste' },
                unitario: i.sku === '47' ? 28.55 : 41.91,
                st: 0, tributos: 50, total: 150,
            })).reverse();
            await route.fulfill({ json: {
                itens, totais: { tributos: 100, st: 0, total: 300, mercadoria: 160, logistica: 20, outras: 20 },
                avisos: [], parcial: false
            } }).catch(() => {});
        });
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        await page.goto(origin + '/importacoes_lista.html?lista_id=A');
        const custo = sku => page.locator('tr[data-sku="' + sku + '"] [data-col-key="custo_ncm"]');
        const abrir = page.locator('#simularNcm');
        const status = page.locator('#situacaoNcm');
        await expect(unit(page)).toContainText('R$');
        const anterior = await unit(page).innerText();
        await abrir.click();
        await expect(custo('47')).toContainText('28,55');
        await expect(custo('385-4')).toContainText('41,91');
        await expect(custo('ZERO')).toHaveText('—');
        await expect(status).toContainText('Custo estimado');
        assert.equal(pedidos[0].itens.length, 2);
        assert.equal(pedidos[0].itens[0].unitario_usd, 3);
        assert.equal(pedidos[0].itens[0].ncm, '85291090');
        assert.equal(pedidos[0].itens[1].mva, 71.78);
        assert.equal(pedidos[0].parametros.frete_usd, 20.56);
        assert.equal(pedidos[0].parametros.cambio_pago, 5.4);
        assert.equal(await unit(page).innerText(), anterior);

        await custo('47').locator('button').click();
        await expect(page.locator('#painelNcm')).toBeVisible();
        await expect(page.locator('.lote-detalhe')).toContainText('Valor aduaneiro');
        assert.equal(context.pages().length, 1);
        assert.equal(new URL(page.url()).pathname, '/importacoes_lista.html');
        await page.locator('#loteCampos [name=frete_usd]').fill('132,50');
        await page.locator('#loteCampos [name=armazenagem]').fill('500');
        await page.locator('#loteItens [name=quantidade]').first().fill('160');
        await expect(custo('47')).toHaveText('—');
        await page.locator('#lote button[type=submit]').click();
        await expect(page.locator('#loteResultado')).toBeVisible();
        assert.equal(pedidos[1].parametros.frete, 715.5);
        assert.equal(pedidos[1].parametros.armazenagem, 500);
        assert.equal(pedidos[1].itens[0].quantidade, 160);
        await page.locator('#fecharNcm').click();
        await expect(page.locator('tr[data-sku="47"] .quantidade-sku')).toHaveValue('150');
        await expect(status).not.toContainText('frete internacional incompleto');
        await page.locator('#ajustarNcm').click();
        await page.locator('#restaurarNcm').click();
        await expect(page.locator('#loteItens [name=quantidade]').first()).toHaveValue('150');
        await expect(page.locator('#loteCampos [name=frete_usd]')).toHaveValue('20,56');
        await page.locator('#fecharNcm').click();
        await abrir.click();
        await expect(custo('47')).toContainText('28,55');

        // Um recarregamento da lista com outro preço precisa invalidar a resposta que ainda está em voo.
        pendente = gate();
        await abrir.click();
        await expect.poll(() => pedidos.length).toBe(4);
        item['Valor unidade'] = 3.5;
        item['Valor total'] = 525;
        await page.evaluate(() => carregarDetalheLista());
        await expect(custo('47')).toHaveText('—');
        const retorno = page.waitForResponse(r => r.url().endsWith('/simulador/importacao/calcular'));
        pendente.resolve();
        await retorno;
        await expect(status).toContainText('mudaram');
        await expect(custo('47')).toHaveText('—');
        await abrir.click();
        await expect(custo('47')).toContainText('28,55');
        assert.equal(pedidos.at(-1).itens[0].unitario_usd, 3.5);
        await page.locator('#ajustarNcm').click();
        await page.evaluate(() => window.dispatchEvent(new Event('jk-tenant-changed')));
        await expect(page.locator('#painelNcm')).toBeHidden();
        await expect(page.locator('#tbodyLista tr[data-sku]')).toHaveCount(0);
        await expect(page.locator('#loteItens [name=sku]').first()).toHaveValue('');
        assert.deepEqual(state.errors, []);
        console.log('Simulador NCM na lista OK · custo por SKU, frete, ajustes, preço alterado, resposta tardia e troca de cliente.');
    } finally {
        await browser.close();
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
