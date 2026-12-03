'use strict';

const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { create, discoveryScript } = require('../static/pesquisa-mercado/page-scripts');
const { confirmedSellerCountry } = require('../electron_app/main/modules/pesquisa-mercado-seller-country');

async function main() {
    const sellerId = '123456', itemId = 'MLB10000077';
    const item = account => ({ id: itemId, seller_id: sellerId, seller: account });
    const account = { id: Number(sellerId), country_id: 'CN' };
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        const profile = 'https://lista.mercadolivre.com.br/_CustId_' + sellerId;
        const header = '<main><h1 class="ui-pdp-title">Produto</h1><a class="ui-pdp-seller__link" href="' + profile + '">Vendedor</a></main>';
        await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: header }));
        await page.goto('https://produto.mercadolivre.com.br/MLB-10000077-produto');
        const stateTag = (id, state) => '<script type="application/json" id="' + id + '">' + JSON.stringify(state) + '</script>';
        async function country(html) {
            await page.setContent(header + html);
            const result = await page.evaluate(discoveryScript());
            assert.equal(result.sellerId, sellerId);
            return confirmedSellerCountry(sellerId, result.sellerCountryEvidence);
        }
        const current = stateTag('__PRELOADED_STATE__', { item: item(account) });
        assert.equal(await country(current), 'CN');
        const { snapshotScript } = create({ renderAvantScript: () => '(() => { window.avantReads += 1; return []; })()' });
        const detail = { seller: { id: sellerId }, detail: true, expectedItem: { id: itemId } };
        const snapshot = opts => page.evaluate(snapshotScript(opts));
        await page.evaluate(() => { window.avantReads = 0; });
        const checked = await snapshot({ ...detail, checkSellerCountry: true });
        assert.deepEqual(checked.sellerCountryEvidence, { sellerId, countryId: 'CN' });
        assert.equal(await page.evaluate(() => window.avantReads), 0, 'confirmed account returns before the Avant extractor');
        assert.equal((await snapshot(detail)).sellerCountryEvidence, undefined);
        assert.equal(await page.evaluate(() => window.avantReads), 1, 'ordinary metric reads still run the extractor');
        assert.equal((await snapshot({ ...detail, expectedItem: { id: 'MLB99999999' }, checkSellerCountry: true })).sellerCountryEvidence, undefined);
        assert.equal((await snapshot({ ...detail, seller: { id: '999999' }, checkSellerCountry: true })).sellerCountryEvidence, undefined);
        const local = stateTag('__NEXT_DATA__', { props: { pageProps: { initialState: {
            item: { id: itemId, seller_id: sellerId }, seller: { id: sellerId, country_id: 'BR' } } } } });
        assert.equal(await country(local), 'BR');
        assert.equal(await country(current + local), '', 'conflicting country declarations');
        for (const state of [
            { item: { id: itemId, seller: { id: sellerId }, shipping: { country_id: 'CN' } }, user: { country_id: 'CN' } },
            { recommendations: [{ item: item(account) }] },
            { item: { ...item(account), id: 'MLB99999999' } },
            { item: item({ ...account, id: 999999 }) },
            { item: item({ ...account, country_id: 'ZZ' }) }
        ]) assert.equal(await country(stateTag('__PRELOADED_STATE__', state)), '');
        assert.equal(await country('<section class="recommendations">' + current + '</section>'), '');
        await page.goto(profile);
        const nordic = { appProps: { pageProps: { initialState: { seller: account } } } };
        assert.equal(await country('<script type="application/json" id="__NORDIC_RENDERING_CTX__">_n.ctx.r = '
            + JSON.stringify(nordic) + ';</script>'), 'CN');
        await page.goto('https://lista.mercadolivre.com.br/refrigeracao/?seller_id=' + sellerId);
        assert.equal(await country(stateTag('__PRELOADED_STATE__', { seller: account })), '', 'seller filter on another page');
        await page.goto('https://mercadolivre.com.br.example.invalid/MLB-10000077-produto');
        await page.setContent(header + current);
        assert.equal((await snapshot({ ...detail, checkSellerCountry: true })).sellerCountryEvidence, undefined, 'unrelated host');
        assert.equal(confirmedSellerCountry('999999', { sellerId, countryId: 'CN' }), '');
    } finally { await browser.close(); }
}

main().then(() => console.log('Pesquisa de Mercado: pais da conta do vendedor OK'))
    .catch(error => { console.error(error); process.exitCode = 1; });
