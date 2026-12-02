'use strict';

const assert = require('assert');
const createBridge = require('../static/pesquisa-mercado/shell-bridge.js');

async function main() {
    const events = new Map();
    const messages = [];
    const commands = [];
    const categoryCalls = [];
    const browserCalls = [];
    const namesCalls = [];
    const recoveryCalls = [];
    const resumeCalls = [];
    const statusCalls = [];
    const pauseCalls = [];
    const category = { key: 'MLB-FERRAMENTAS', nome: 'Ferramentas', url: 'https://lista.mercadolivre.com.br/ferramentas' };
    let progress;
    let unsubscribed = false;
    const source = { postMessage: (value, origin) => messages.push({ value, origin }) };
    const otherModule = { postMessage: value => messages.push(value) };
    const tab = { url: 'http://127.0.0.1:8001/pesquisa_mercado.html' };
    const window = { addEventListener: (name, callback) => events.set(name, callback), removeEventListener: name => events.delete(name) };
    const dispose = createBridge(window, {
        appUrl: 'http://127.0.0.1:8001/dashboard.html',
        findTabBySource: target => target === source ? { tab } : target === otherModule ? { tab: { url: 'http://127.0.0.1:8001/favoritos.html' } } : null,
        getApi: () => ({
            resumePesquisaMercadoJob: async payload => { resumeCalls.push(payload); return { job: { id: payload.jobId } }; },
            getPesquisaMercadoJobStatus: async payload => { statusCalls.push(payload); return { job: null }; },
            pausePesquisaMercadoJob: async payload => { pauseCalls.push(payload); return { success: true }; },
            refreshPesquisaMercadoNames: async payload => { namesCalls.push(payload); return { updated: 1, pending: 0 }; },
            recoverPesquisaMercadoIncomplete: async payload => { recoveryCalls.push(payload); return { job: { id: payload.jobId } }; },
            startPesquisaMercadoJob: async payload => { commands.push(payload); return { job: { id: 'job-1' } }; },
            getPesquisaMercadoCategories: async payload => {
                categoryCalls.push(payload);
                if (payload.query) return { paths: [[category]], total: 1 };
                return { items: [], parentCategory: payload.parentCategory || null };
            },
            showPesquisaMercadoBrowser: async payload => { browserCalls.push(payload); return { success: true }; },
            onPesquisaMercadoProgress: callback => { progress = callback; return () => { unsubscribed = true; }; }
        })
    });
    const send = (action, payload = {}, origin = 'http://127.0.0.1:8001', target = source) => events.get('message')({
        origin, source: target, data: { channel: 'jk-pesquisa-mercado-command', requestId: 'pm-123-1', action, payload }
    });
    await send('start', { authToken: 'fixture-token' }, 'https://evil.example');
    await send('start', { authToken: 'fixture-token' }, 'http://127.0.0.1:8001', otherModule);
    await send('start', { authToken: 'fixture-token' }, 'http://127.0.0.1:8001', {});
    assert.strictEqual(commands.length, 0, 'origem externa, outros módulos e fontes desconhecidas não podem controlar pesquisa');
    await send('executeJavaScript', { authToken: 'fixture-token' });
    assert.strictEqual(commands.length, 0, 'somente comandos explícitos são permitidos');
    await send('start', { authToken: 'fixture-token' });
    assert.strictEqual(commands.length, 0, 'pesquisa exige categoria selecionada');
    await send('start', { authToken: 'fixture-token', category: { ...category, script: 'untrusted()' }, code: 'untrusted()', arbitrary: true });
    assert.strictEqual(commands.length, 0, 'payload com campos extras é rejeitado pelo schema fechado');
    await send('start', { authToken: 'fixture-token', category });
    assert.deepStrictEqual(commands, [{ authToken: 'fixture-token', category }], 'payload válido preserva categoria');
    assert.deepStrictEqual(messages.at(-1), { origin: 'http://127.0.0.1:8001', value: {
        channel: 'jk-pesquisa-mercado-result', requestId: 'pm-123-1', result: { job: { id: 'job-1' } }
    } });
    await send('start', { authToken: 'fixture-token', category: { ...category, url: 'https://evil.example/' } });
    assert.strictEqual(commands.length, 1, 'categoria de host externo é rejeitada');
    await send('categories', { authToken: 'fixture-token', arbitrary: true });
    await send('categories', { authToken: 'fixture-token', parentCategory: { ...category, code: 'untrusted()' } });
    assert.strictEqual(categoryCalls.length, 0, 'campos extras no comando ou categoria são rejeitados');
    await send('categories', { authToken: 'fixture-token' });
    await send('categories', { authToken: 'fixture-token', parentCategory: category });
    await send('categories', { authToken: 'fixture-token', parentCategory: category, forceRefresh: true });
    await send('categories', { authToken: 'fixture-token', forceRefresh: false });
    assert.deepStrictEqual(categoryCalls, [{ authToken: 'fixture-token' }, { authToken: 'fixture-token', parentCategory: category },
        { authToken: 'fixture-token', parentCategory: category, forceRefresh: true }, { authToken: 'fixture-token', forceRefresh: false }]);
    for (const forceRefresh of ['true', 1, null, [], {}]) await send('categories', { authToken: 'fixture-token', forceRefresh });
    await send('start', { authToken: 'fixture-token', category, forceRefresh: true });
    assert.strictEqual(commands.length, 1, 'refresh só é permitido em categories');
    assert.strictEqual(categoryCalls.length, 4, 'refresh exige booleano');
    await send('categories', { authToken: 'fixture-token', parentCategory: { ...category, key: '' } });
    assert.strictEqual(categoryCalls.length, 4, 'categoria incompleta não é encaminhada');
    const query = '  FeRRaMeNTas  ';
    await send('categories', { authToken: 'fixture-token', query });
    assert.deepStrictEqual(categoryCalls.at(-1), { authToken: 'fixture-token', query });
    assert.deepStrictEqual(messages.at(-1).value.result, { paths: [[category]], total: 1 });
    for (const invalid of [null, undefined, 5, [], {}, '', ' a ', ' '.repeat(119) + 'ab']) {
        await send('categories', { authToken: 'fixture-token', query: invalid });
    }
    await send('categories', { authToken: 'fixture-token', query, parentCategory: category });
    await send('categories', { authToken: 'fixture-token', query, forceRefresh: true });
    await send('categories', { authToken: 'fixture-token', query }, 'https://evil.example');
    await send('categories', { authToken: 'fixture-token', query }, 'http://127.0.0.1:8001', otherModule);
    await send('start', { authToken: 'fixture-token', category, query });
    assert.strictEqual(categoryCalls.length, 5, 'busca preserva as restrições de origem, tamanho e argumentos');
    assert.strictEqual(commands.length, 1, 'busca fica restrita ao comando de categorias');
    await send('browser', { authToken: 'fixture-token', purpose: 'categories', jobId: 'old-job', code: 'untrusted()' });
    assert.strictEqual(browserCalls.length, 0, 'schema do navegador rejeita campos extras');
    await send('browser', { authToken: 'fixture-token', purpose: 'categories' });
    assert.deepStrictEqual(browserCalls, [{ authToken: 'fixture-token', purpose: 'categories' }], 'login de categorias pode abrir navegador antes de criar pesquisa');
    await send('browser', { authToken: 'fixture-token', purpose: 'arbitrary' });
    assert.strictEqual(browserCalls.length, 1, 'finalidade de navegador usa allowlist');
    await send('refresh-names', { authToken: 'fixture-token', jobId: 'saved-job' }, 'https://evil.example');
    await send('refresh-names', { authToken: 'fixture-token', jobId: 'saved-job' }, 'http://127.0.0.1:8001', otherModule);
    await send('refresh-names', { authToken: 'fixture-token', jobId: 'saved-job', code: 'untrusted()' });
    await send('refresh-names', { authToken: 'fixture-token' });
    assert.strictEqual(namesCalls.length, 0, 'recuperacao exige origem, modulo, job e schema fechado');
    await send('refresh-names', { authToken: 'fixture-token', jobId: 'saved-job' });
    assert.deepStrictEqual(namesCalls, [{ authToken: 'fixture-token', jobId: 'saved-job' }]);
    for (const payload of [
        { authToken: 'fixture-token', expectedRevision: 4 },
        { authToken: 'fixture-token', jobId: 'saved-job' },
        { authToken: 'fixture-token', jobId: 'saved-job', expectedRevision: '4' },
        { authToken: 'fixture-token', jobId: 'saved-job', expectedRevision: -1 },
        { authToken: 'fixture-token', jobId: 'saved-job', expectedRevision: 4, checkpoint: {} }
    ]) await send('recover-incomplete', payload);
    await send('recover-incomplete', { authToken: 'fixture-token', jobId: 'saved-job', expectedRevision: 4 }, 'https://evil.example');
    assert.strictEqual(recoveryCalls.length, 0, 'recuperação exige origem, pesquisa, revisão inteira e schema fechado');
    await send('recover-incomplete', { authToken: 'fixture-token', jobId: 'saved-job', expectedRevision: 4, avantLoginEmail: 'operator@example.test' });
    assert.deepStrictEqual(recoveryCalls, [{ authToken: 'fixture-token', expectedRevision: 4, avantLoginEmail: 'operator@example.test', jobId: 'saved-job' }]);
    await send('browser', { authToken: 'fixture-token', purpose: 'names' });
    assert.strictEqual(browserCalls.length, 1, 'login de nomes exige pesquisa explicita');
    await send('browser', { authToken: 'fixture-token', purpose: 'names', jobId: 'saved-job' });
    assert.deepStrictEqual(browserCalls.at(-1), { authToken: 'fixture-token', purpose: 'names', jobId: 'saved-job' });
    await send('start', { authToken: 'fixture-token', category, avantLoginEmail: 'operator@example.test' });
    assert.deepStrictEqual(commands.at(-1), { authToken: 'fixture-token', avantLoginEmail: 'operator@example.test', category });
    await send('resume', { authToken: 'fixture-token', jobId: 'saved-job', avantLoginEmail: 'operator@example.test' });
    assert.deepStrictEqual(resumeCalls.at(-1), { authToken: 'fixture-token', avantLoginEmail: 'operator@example.test', jobId: 'saved-job' });
    const visibleResume = { authToken: 'fixture-token', jobId: 'saved-job', collectVisible: true };
    await send('resume', visibleResume);
    assert.deepStrictEqual(resumeCalls.at(-1), visibleResume);
    const accepted = resumeCalls.length;
    for (const collectVisible of [false, 'true', 1, null]) await send('resume', { ...visibleResume, collectVisible });
    await send('resume', { authToken: 'fixture-token', collectVisible: true });
    await send('resume', visibleResume, 'https://evil.example');
    assert.strictEqual(resumeCalls.length, accepted);
    await send('refresh-names', { authToken: 'fixture-token', jobId: 'saved-job', avantLoginEmail: 'operator@example.test' });
    assert.deepStrictEqual(namesCalls.at(-1), { authToken: 'fixture-token', avantLoginEmail: 'operator@example.test', jobId: 'saved-job' });
    const beforeInvalidEmail = commands.length;
    for (const avantLoginEmail of [null, 4, {}, [], '', 'invalid', 'operator@example.test\n', 'x@example.test<script>',
        `${'a'.repeat(65)}@example.test`, `.operator@example.test`, 'two..dots@example.test', `${'a'.repeat(254)}@example.test`]) {
        await send('start', { authToken: 'fixture-token', category, avantLoginEmail });
    }
    assert.strictEqual(commands.length, beforeInvalidEmail, 'email inválido ou injeção não é encaminhado');
    const beforeForbiddenEmail = { status: statusCalls.length, pause: pauseCalls.length, browser: browserCalls.length, categories: categoryCalls.length };
    await send('status', { authToken: 'fixture-token', avantLoginEmail: 'operator@example.test' });
    await send('pause', { authToken: 'fixture-token', jobId: 'saved-job', avantLoginEmail: 'operator@example.test' });
    await send('browser', { authToken: 'fixture-token', jobId: 'saved-job', avantLoginEmail: 'operator@example.test' });
    await send('categories', { authToken: 'fixture-token', avantLoginEmail: 'operator@example.test' });
    assert.deepStrictEqual({ status: statusCalls.length, pause: pauseCalls.length, browser: browserCalls.length, categories: categoryCalls.length }, beforeForbiddenEmail,
        'email não amplia os schemas de status, pause, browser ou categories');
    await send('subscribe');
    progress({ job: { id: 'job-1', revision: 1 } });
    assert.strictEqual(messages.at(-1).value.channel, 'jk-pesquisa-mercado-progress');
    await send('unsubscribe');
    const previous = messages.length;
    progress({ job: { id: 'job-1', revision: 2 } });
    assert.strictEqual(messages.length, previous, 'sair do módulo só remove a assinatura de progresso');
    await send('subscribe');
    tab.url = 'http://127.0.0.1:8001/dashboard.html';
    const beforeRedirect = messages.length;
    progress({ job: { id: 'job-1' } });
    assert.strictEqual(messages.length, beforeRedirect, 'tab que mudou de módulo deixa de receber dados');
    dispose();
    assert.strictEqual(unsubscribed, true);
    assert.strictEqual(events.has('message'), false);
    console.log('Pesquisa de Mercado shell bridge: origem, tab, allowlist e eventos OK');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
