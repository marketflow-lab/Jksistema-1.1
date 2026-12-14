'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function fixture(responses) {
  let now = 0, id = 0;
  const timers = new Map(), calls = [], policies = [];
  const context = { console, DOMException, AbortController, URLSearchParams,
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) { const key = ++id; timers.set(key, { callback, at: now + delay }); return key; },
    clearTimeout(key) { timers.delete(key); },
    document: {}, JKAuthenticatedMedia: { atualizarPoliticaRaiz(_, value) { policies.push(value); } },
    JKMedias: { modules: {}, defineModule(name, dependencies, factory) { this.modules[name] = factory({ modules: this.modules }); } },
  };
  context.JKMedias.modules.api = { request: async (url, options) => {
    calls.push({ url, at: now, options });
    const data = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (typeof data === 'function') return data(options, now);
    return { ok: data.status < 400, status: data.status, json: async () => data.body };
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../static/medias_compras/resultados.js'), 'utf8'), context);
  return { api: context.JKMedias.modules.resultados, calls, timers, policies, after: (delay, callback) => context.setTimeout(callback, delay), async run(promise) {
    let done = false, result, error;
    promise.then(value => { done = true; result = value; }, reason => { done = true; error = reason; });
    for (let step = 0; step < 200 && !done; step++) {
      for (let micro = 0; micro < 20; micro++) await Promise.resolve();
      if (done) break;
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) throw new Error('Promise pending without timer');
      timers.delete(next[0]); now = next[1].at; next[1].callback();
    }
    assert(done, 'polling must be bounded');
    assert.strictEqual(timers.size, 0, 'no timer leaks');
    if (error) throw error;
    return result;
  } };
}
const meta = (state, version = 'one') => ({ estado: state, versao: version, stale: state !== 'ready', atualizando: state !== 'ready', gerado_em: '2026-10-16T12:00:00Z' });
const waiting = { status: 202, body: { dados: null, _cache: meta('waiting') } };
const viewOptions = { limiteMs: 300000, avisoAposMs: 30000, limiteRequisicaoMs: 15000, recuperarFontes: true };
const executionA = 'a'.repeat(32), executionB = 'b'.repeat(32);
const executionWaiting = id => ({ status: 202, body: { dados: null, _cache: { ...meta('waiting'), calculo_id: id } } });
const executionSnapshot = (id, extra = {}) => ({ status: 200, body: { itens: [{ sku: 'snapshot' }], _cache: {
  ...meta('ready', 'snapshot'), stale: true, completo: true, snapshot_vendas: true, calculo_id: id, ...extra } } });
const snapshotOptions = { ...viewOptions, permitirSnapshotVendas: true };

(async () => {
  {
    const f = fixture([executionWaiting(executionA), executionSnapshot(executionA)]), received = [];
    const result = await f.run(f.api.acompanharResultado('/view?meses=6', { ...snapshotOptions, receber: value => received.push(value) }));
    assert.strictEqual(result.atual, true);
    assert.strictEqual(result.snapshot, true);
    assert.strictEqual(result.meta.stale, true, 'snapshot must not claim that newer sales were included');
    assert.strictEqual(result.dados._cache.snapshot_vendas, true);
    assert.strictEqual(received.length, 1);
    assert(!f.calls[0].url.includes('calculo_id'));
    assert(f.calls[1].url.endsWith('&calculo_id=' + executionA));
    assert.match(f.api.textoEstadoResultado(result.meta), /Cálculo concluído com as vendas disponíveis na leitura/);
    assert.doesNotMatch(f.api.textoEstadoResultado(result.meta), /Dados atualizados em|Atualizando dados/);
  }
  for (const invalid of ['wrong', 'missing', 'old', 'incomplete', 'running', 'pending-sources']) {
    const mismatch = executionSnapshot(invalid === 'wrong' ? executionB : invalid === 'missing' ? undefined : executionA,
      invalid === 'incomplete' ? { completo: false } : invalid === 'running' ? { atualizando: true } : invalid === 'pending-sources' ? { pendente_fontes: true } : {});
    const responses = invalid === 'old'
      ? [executionWaiting(executionA), executionWaiting(executionB), mismatch, executionSnapshot(executionB)]
      : [executionWaiting(executionA), mismatch, executionSnapshot(executionA)];
    const states = [], f = fixture(responses);
    const result = await f.run(f.api.acompanharResultado('/view', { ...snapshotOptions, estado: value => states.push(value) }));
    assert.strictEqual(f.calls.length, responses.length, invalid + ' snapshot cannot release the current calculation');
    assert.strictEqual(result.snapshot, true);
    assert(!states.slice(0, -1).some(value => value?.snapshot_vendas), invalid + ' snapshot cannot report completion');
  }
  {
    const f = fixture([executionSnapshot(executionA), executionWaiting(executionB), executionSnapshot(executionB)]);
    const result = await f.run(f.api.acompanharResultado('/view', snapshotOptions));
    assert.strictEqual(result.snapshot, true);
    assert.strictEqual(f.calls.length, 3, 'a previous cached snapshot never releases a new load');
    assert(!f.calls[0].url.includes('calculo_id'));
    assert(!f.calls[1].url.includes('calculo_id'), 'an unrequested terminal snapshot cannot establish an execution');
    assert(f.calls[2].url.endsWith('&calculo_id=' + executionB));
    const next = await f.run(f.api.acompanharResultado('/view', { ...snapshotOptions, limiteMs: 1000 }));
    assert.strictEqual(next.atual, false, 'execution receipt is scoped to one load, never reused by a later confirmation');
    assert(f.calls.slice(3).every(call => !call.url.includes('calculo_id')));
  }
  {
    const f = fixture([executionWaiting(executionA), executionSnapshot(executionA)]);
    const result = await f.run(f.api.acompanharResultado('/list', { limiteMs: 2000 }));
    assert.strictEqual(result.atual, false, 'list and legacy consumers do not opt into sales snapshots');
    assert(f.calls.every(call => !call.url.includes('calculo_id')));
  }
  {
    const f = fixture([executionWaiting('invalid'), executionSnapshot('invalid')]);
    const result = await f.run(f.api.acompanharResultado('/view', { ...snapshotOptions, limiteMs: 2000 }));
    assert.strictEqual(result.atual, false);
    assert(f.calls.every(call => !call.url.includes('calculo_id')), 'only canonical calculation ids may be returned to the backend');
  }
  {
    const f = fixture([executionWaiting(executionA), () => new Promise(() => {})]);
    const controller = new AbortController();
    f.after(2000, () => controller.abort());
    await assert.rejects(f.run(f.api.acompanharResultado('/view', { ...snapshotOptions, signal: controller.signal })), error => error.name === 'AbortError');
    assert.strictEqual(f.calls.length, 2);
    assert.strictEqual(f.calls[1].options.signal.aborted, true);
  }
  {
    const old = { itens: [{ sku: 'synthetic', compra_sugerida: 2 }], _cache: meta('refreshing') };
    const f = fixture([{ status: 200, body: old }, waiting, { status: 200, body: { itens: [{ sku: 'synthetic', compra_sugerida: 3 }], _cache: meta('ready', 'two') } }]);
    const received = [];
    const result = await f.run(f.api.acompanharResultado('/view?meses=6', { receber(data) { received.push(data); data.itens[0].compra_sugerida = 99; } }));
    assert.strictEqual(result.atual, true);
    assert.strictEqual(result.dados.itens[0].compra_sugerida, 3, 'working edits cannot mutate shared payload');
    assert.strictEqual(old.itens[0].compra_sugerida, 2);
    assert.strictEqual(received.length, 2, '202 must never be painted as an empty dataset');
    assert(f.calls.every(call => call.url === '/view?meses=6&cache_mode=stale'));
  }
  {
    const f = fixture([waiting]); const states = [];
    const result = await f.run(f.api.acompanharResultado('/list', { receber() { assert.fail('no complete result'); }, estado: (_, pending) => states.push(pending) }));
    assert.strictEqual(result.atual, false); assert.strictEqual(result.pendente, true);
    assert.strictEqual(states.at(-1), true);
    assert.deepStrictEqual(f.calls.map(call => call.at), [0, 1000, 2000, 3000, 4000, 5000, 7000, 9000, 11000, 16000, 21000, 26000, 30000]);
  }
  {
    const f = fixture([{ status: 200, body: { itens: [], _cache: { ...meta('error'), atualizando: false, erro: { code: 'conflict', message: 'temporary' } } } }]);
    const result = await f.run(f.api.acompanharResultado('/view'));
    assert.strictEqual(result.atual, false); assert.strictEqual(f.calls.length, 1);
  }
  {
    const f = fixture([{ status: 403, body: { detail: 'Acesso negado' } }]);
    await assert.rejects(f.run(f.api.acompanharResultado('/view')), /Acesso negado/);
  }
  {
    const f = fixture([{ status: 200, body: { itens: [{ sku: 'legacy' }] } }]);
    const result = await f.run(f.api.acompanharResultado('/view'));
    assert.strictEqual(result.atual, true, 'legacy servers remain compatible');
  }
  {
    const f = fixture([() => new Promise(() => {})]);
    const result = await f.run(f.api.acompanharResultado('/view'));
    assert.strictEqual(result.pendente, true, 'hung transport cannot freeze UI indefinitely');
    assert.strictEqual(f.calls[0].options.signal.aborted, true);
  }
  for (const changed of [false, true]) {
    const old = { itens: [{ sku: 'synthetic' }], _cache: { ...meta('refreshing'), autoridade: 'a', politica_fotos: 'p1' } };
    const next = { ...waiting, body: { dados: null, _cache: { ...meta('waiting'), autoridade: changed ? 'b' : 'a', politica_fotos: 'p2' } } };
    const f = fixture([{ status: 200, body: old }, next]); let unavailable = 0;
    const result = await f.run(f.api.acompanharResultado('/view', {
      receber() { assert.strictEqual(f.policies[0], 'p1', 'policy applied before rendering'); },
      indisponivel(value) { assert.strictEqual(value.autoridade, changed ? 'b' : 'a'); unavailable++; },
    }));
    assert(unavailable > 0);
    assert.strictEqual(result.pendente, true);
    assert.strictEqual(result.dados === null, changed, 'hard invalidation removes previously returned data');
    assert.strictEqual(f.policies.at(-1), 'p2');
  }
  {
    const old = { itens: [{ sku: 'synthetic' }], _cache: { ...meta('refreshing'), autoridade: 'a' } };
    const f = fixture([{ status: 200, body: old }, { status: 202, body: { dados: null, _cache: { ...meta('waiting'), autoridade: 'a', pendente_fontes: true } } },
      { status: 200, body: { ...old, _cache: { ...meta('ready'), autoridade: 'a' } } }]);
    let painted = 0;
    const result = await f.run(f.api.acompanharResultado('/view', { receber() { painted++; } }));
    assert.strictEqual(result.atual, true);
    assert.strictEqual(painted, 2, 'same version is repainted after strong invalidation');
  }
  {
    const ready = { itens: [{ sku: 'late', media_mensal: 7 }], _cache: meta('ready', 'late') };
    const states = [], received = [];
    const f = fixture([(_, now) => ({ ok: true, status: now >= 45000 ? 200 : 202,
      json: async () => now >= 45000 ? ready : waiting.body })]);
    const result = await f.run(f.api.acompanharResultado('/view?meses=3&store_id=a', { ...viewOptions,
      receber: value => received.push(value), estado: (value, pending, tracking) => states.push({ value, pending, tracking }) }));
    assert.strictEqual(result.atual, true, 'late completion must still arrive');
    assert.strictEqual(received.length, 1);
    assert.strictEqual(result.dados.itens[0].media_mensal, 7);
    assert(f.calls.at(-1).at > 30000);
    assert(states.some(state => state.pending && state.tracking), '30 s is a progress notice, not an abandoned query');
    assert.strictEqual(states.at(-1).pending, false, 'late ready result removes the waiting notice');
    assert(f.calls.every(call => call.url === '/view?meses=3&store_id=a&cache_mode=stale'));
  }
  {
    const f = fixture([{ status: 503, body: { detail: { code: 'stores_snapshot_unavailable' } } }]);
    const states = [];
    const result = await f.run(f.api.acompanharResultado('/view', { ...viewOptions, estado: (_, pending, tracking) => states.push([pending, tracking]) }));
    assert.strictEqual(result.pendente, true);
    assert(f.calls.length < 45, 'persistent failure backs off instead of flooding the server');
    assert(f.calls.at(-1).at <= 300000, 'monitoring has a finite five-minute budget');
    assert.deepStrictEqual(states.at(-1), [true, false], 'the final state does not promise ongoing monitoring');
  }
  {
    const f = fixture([() => new Promise(() => {}), { status: 200, body: { itens: [], _cache: meta('ready') } }]);
    const result = await f.run(f.api.acompanharResultado('/view', viewOptions));
    assert.strictEqual(result.atual, true, 'a transport timeout can recover inside the monitoring budget');
    assert.strictEqual(f.calls[0].options.signal.aborted, true);
    assert.strictEqual(f.calls[1].at, 20000, 'timed-out transport is followed by backoff, never parallel polling');
  }
  {
    const f = fixture([() => new Promise(() => {})]);
    const controller = new AbortController();
    f.after(1000, () => controller.abort());
    await assert.rejects(f.run(f.api.acompanharResultado('/view', { ...viewOptions, signal: controller.signal })), error => error.name === 'AbortError');
    assert.strictEqual(f.calls.length, 1);
    assert.strictEqual(f.calls[0].options.signal.aborted, true, 'leaving cancels immediately even when transport ignores abort');
  }
  {
    const f = fixture([waiting]);
    const controller = new AbortController();
    f.after(12000, () => controller.abort());
    await assert.rejects(f.run(f.api.acompanharResultado('/view', { ...viewOptions, signal: controller.signal })), error => error.name === 'AbortError');
    assert(f.calls.every(call => call.at < 12000), 'no polling survives navigation during backoff');
  }
  {
    const f = fixture([waiting]);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.run(f.api.consultarResultado('/view', undefined, controller.signal, 15000)), error => error.name === 'AbortError');
    assert.strictEqual(f.calls.length, 0, 'an already-cancelled scope must not start transport');
  }
  for (const envelope of ['http', 'metadata']) {
    const error = { code: 'sources_changing', message: 'Synthetic conflict' };
    const first = envelope === 'http' ? { status: 409, body: { detail: error } } :
      { status: 200, body: { itens: [{ sku: 'previous' }], _cache: { ...meta('error'), atualizando: false, erro: error, retry_after_ms: 7000 } } };
    const f = fixture([first, { status: 200, body: { itens: [{ sku: 'current' }], _cache: meta('ready', 'current') } }]);
    const result = await f.run(f.api.acompanharResultado('/view', viewOptions));
    assert.strictEqual(result.atual, true);
    assert.strictEqual(result.dados.itens[0].sku, 'current');
    assert(f.calls[1].at >= (envelope === 'http' ? 5000 : 7000), 'source conflict respects server cooldown');
  }
  for (const envelope of ['http', 'metadata']) {
    const error = { code: 'sources_changing', message: 'Synthetic conflict' };
    const previous = { itens: [{ sku: 'previous' }], _cache: meta('refreshing', 'previous') };
    const conflict = envelope === 'http' ? { status: 409, body: { detail: error } } :
      { status: 200, body: { ...previous, _cache: { ...previous._cache, estado: 'error', atualizando: false, erro: error, retry_after_ms: 7000 } } };
    const f = fixture([{ status: 200, body: previous }, conflict, waiting, conflict]);
    const states = [], received = [];
    const result = await f.run(f.api.acompanharResultado('/view', { ...viewOptions,
      receber: value => received.push(value), estado: (value, pending, tracking) => states.push({ value, pending, tracking }) }));
    assert.strictEqual(f.calls.length, 4, 'a second source conflict stops even after an intervening calculation');
    assert.strictEqual(result.atual, false);
    assert.strictEqual(result.dados.itens[0].sku, 'previous', 'the authorized previous result remains available');
    assert.strictEqual(received.length, 1, 'conflicts never paint an empty view');
    assert.strictEqual(result.meta.erro.code, 'sources_changing');
    assert.strictEqual(states.at(-1).pending, false);
    assert.strictEqual(states.at(-1).tracking, false, 'terminal conflict must not promise continued monitoring');
    assert.match(f.api.textoEstadoResultado(result.meta), /sincronização.*Selecione a loja ou o período/);
    assert(f.calls.at(-1).at < 30000, 'known repeated conflicts do not consume the five-minute monitoring budget');
  }
  {
    const f = fixture([{ status: 409, body: { detail: { code: 'sources_changing' } } }]);
    const result = await f.run(f.api.acompanharResultado('/view', viewOptions));
    assert.strictEqual(f.calls.length, 2);
    assert.strictEqual(result.dados, null, 'first-load conflicts do not invent a dataset');
    assert.strictEqual(result.atual, false);
    assert.strictEqual(result.meta.atualizando, false);
  }
  {
    const f = fixture([{ status: 409, body: { detail: { code: 'sources_changing', message: 'Legacy conflict' } } }]);
    await assert.rejects(f.run(f.api.acompanharResultado('/list')), /Legacy conflict/, 'list behavior remains unchanged');
  }
  console.log('medias result cache polling: bounded lists, late view completion, retries and cancellation OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
