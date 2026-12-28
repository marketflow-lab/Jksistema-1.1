'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

global.window = {};
require('../static/medias_compras/importacoes-custo-simulado.js');
require('../static/medias_compras/importacoes-cenario-ncm.js');
const { montar, recalcular } = window.JKImportacoesCenarioNcm;

const primeiro = {
    SKU: ' 00-Exemplo ', NCM: '0101.21.00', Quantidade: 3, 'Valor unidade': 90,
    'Valor total': 40, valor_total_informado: true, m3: 0.5, 'Frete Internacional': 55,
};
const segundo = {
    SKU: 'B', ncm: '12345678', Quantidade: 2, 'Valor unidade': 30, m3: 1.5, 'Frete Internacional': 65,
};
function simular(lista = {}, itens = [primeiro, segundo], cotacaoAtual = 5, extras = {}) {
    return montar({
        lista, itens, cotacaoAtual, ...extras,
        obterM3Item: item => item.m3,
        totalItemUsd: item => item.valor_total_informado ? item['Valor total'] : item.Quantidade * item['Valor unidade'],
    });
}

test('Respeita o total informado, a cotação exata e o frete do pedido, sem alterar a origem', () => {
    const lista = { currency: 'USD', exchange_rate: '5,0123', international_freight_usd: '100,00',
        total_usd: 800, valor_por_m3: 400, icms_pct: '4,50%' };
    const itens = [primeiro, segundo, { SKU: 'C', Quantidade: 0, 'Valor total': 700, m3: 3 }];
    const original = structuredClone({ lista, itens });
    const cenario = simular(lista, itens, 6);
    assert.deepEqual(cenario.itens, [
        { sku: '00-Exemplo', ncm: '01012100', quantidade: 3, unitario_usd: 13.333333333333, volume_m3: 0.5 },
        { sku: 'B', ncm: '12345678', quantidade: 2, unitario_usd: 30, volume_m3: 1.5 },
    ]);
    assert.equal(cenario.semFrete, false);
    assert.equal(cenario.parametros.cambio_fiscal, 5.0123);
    assert.equal(cenario.parametros.cambio_pago, 5.0123);
    assert.equal(cenario.parametros.frete_usd, 100);
    assert.equal(cenario.parametros.frete, 501.23);
    assert.equal(cenario.parametros.seguro_usd, 0.56);
    assert.equal(cenario.parametros.icms, 4.5);
    assert.match(cenario.avisos.join(' '), /quantidade zero/);
    cenario.itens[0].quantidade = 200;
    assert.deepEqual({ lista, itens }, original);
});

test('Recalcula as despesas pelo FOB, NCM e volume editados, sem duplicar parcelas', () => {
    const cenario = simular({ freight_usd: 10 });
    // FOB US$ 100 + US$ 10 de frete + US$ 0,308 de seguro. Base de R$ 551,54.
    // Outras despesas incluem capatazia de R$ 60 e AFRMM de R$ 4.
    assert.deepEqual(cenario.parametros, {
        cambio_pago: 5, cambio_fiscal: 5, frete_usd: 10, frete: 50, seguro_usd: 0.308, icms: 1.75,
        rodoviario: 2039.84, siscomex: 192.79, armazenagem: 19.30, outras: 6571.99, aduaneiras_em_outras: 64,
    });
    assert.match(cenario.avisos.join(' '), /1,75%.*UAI 53/);
    const itens = [cenario.itens[0], { ...cenario.itens[1], ncm: '0101.21.00', quantidade: 4, volume_m3: 2.5 }];
    const original = structuredClone(itens);
    const atualizado = recalcular({ itens, cambio_pago: 4, frete_usd: 20 });
    assert.equal(atualizado.frete, 80);
    assert.equal(atualizado.seguro_usd, 0.504);
    assert.equal(atualizado.rodoviario, 2549.26);
    assert.equal(atualizado.siscomex, 154.23);
    assert.equal(atualizado.aduaneiras_em_outras, 96.4);
    assert.deepEqual(itens, original);
});

test('Reaproveita a tarifa por volume digitada e as despesas do resumo, sem duplicar o FOB', () => {
    const resumoEditavel = { valor_por_m3: '$5.00', bl_fee: '$100.00', handling: 'R$ 450,00' };
    const cenario = simular({ cambio_fiscal: '5,75' }, undefined, 5, { resumoEditavel, valorM3: 400 });
    assert.equal(cenario.parametros.cambio_fiscal, 5.75);
    assert.equal(cenario.parametros.cambio_pago, 5);
    assert.equal(cenario.parametros.frete_usd, 10);
    assert.equal(cenario.parametros.outras, 6621.99);
    assert.equal(simular({}, undefined, 5, { valorM3: 50 }).semFrete, true);
    assert.equal(simular({ freight_usd: 20 }, undefined, 5, { resumoEditavel }).parametros.frete_usd, 20);
});

test('Completa apenas dados fiscais da mesma lista, loja, SKU e quantidade', () => {
    const lista = { id: 'A', store_id: 'um' };
    const linha = { ...primeiro, NCM: '' };
    const fonte = { ...primeiro, fiscal: { convenio_mg_mva: '72,15%' } };
    const ler = (cabecalho, item) => simular(lista, [linha], 5, {
        baseCustos: { lista: cabecalho, itens: [item] }
    }).itens[0];
    assert.equal(ler(lista, fonte).mva, 72.15);
    assert.equal(ler(lista, fonte).ncm, '01012100');
    assert.equal(ler({ ...lista, store_id: 'dois' }, fonte).ncm, '');
    assert.equal(ler({ ...lista, id: 'B' }, fonte).ncm, '');
    assert.equal(ler(lista, { ...fonte, Quantidade: 4 }).ncm, '');
    assert.equal(ler(lista, { ...fonte, fiscal_pronto: false }).ncm, '');
    assert.equal(ler(lista, { ...fonte, SKU: '0-Exemplo' }).ncm, '');
    linha.NCM = '01021100';
    assert.equal(ler(lista, fonte).mva, undefined);
});

test('Descarta rateios sintéticos e frete contraditório', () => {
    for (const lista of [{}, { valor_por_m3: 123 }, { freight_usd: 50, frete_internacional_usd: 90 },
        { freight_usd: 'R$ 100' }, { freight_usd: -1 }]) {
        const cenario = simular(lista);
        assert.equal(cenario.semFrete, true);
        assert.equal(cenario.parametros.frete_usd, 0);
        assert.equal(cenario.parametros.frete, 0);
        assert.equal(cenario.parametros.seguro_usd, 0);
        assert.match(cenario.avisos.join(' '), /Frete internacional/);
    }
});

test('Sinaliza campos pendentes sem usar os totais antigos da lista', () => {
    const pendente = { ...primeiro, NCM: '0101', 'Valor total': 0, m3: null };
    const cenario = simular({ m3_fonte: 'packing_list', total_m3: 7 }, [pendente, segundo], null);
    assert.equal(cenario.itens[0].unitario_usd, null);
    assert.equal(cenario.itens[0].ncm, '');
    assert.equal(cenario.itens[0].volume_m3, 0);
    assert.equal(cenario.itens[1].volume_m3, 1.5);
    assert.equal(cenario.parametros.cambio_pago, null);
    assert.equal(cenario.parametros.outras, null);
    assert.equal(cenario.semFrete, true);
    for (const aviso of [/NCM/, /cubagem/, /Packing List/, /cotações/]) {
        assert.match(cenario.avisos.join(' '), aviso);
    }
});

test('Usa a alíquota explícita somente quando inequívoca', () => {
    const a = { ...primeiro, ICMS: '3%' };
    const b = { ...segundo, aliquota_icms: 3 };
    assert.equal(simular({}, [a, b]).parametros.icms, 3);
    assert.equal(simular({ icms_pct: 0 }).parametros.icms, 0);
    assert.equal(simular({}, [a, segundo]).parametros.icms, 1.75);
    assert.equal(simular({ icms_pct: 5 }, [a, b]).parametros.icms, 1.75);
    assert.equal(simular({ ICMS: 'R$ 11,00' }).parametros.icms, 1.75);
});

test('Rejeita lotes vazios, SKU ausente ou repetido, quantidade inválida e moedas incompatíveis', () => {
    assert.throws(() => simular({}, []), /quantidade positiva/);
    assert.throws(() => simular({}, [{ Quantidade: 0 }]), /quantidade positiva/);
    assert.throws(() => simular({}, [{ ...primeiro, SKU: '  ' }]), /SKU/);
    assert.throws(() => simular({}, [primeiro, { ...segundo, SKU: '00-EXEMPLO' }]), /repetido/);
    assert.throws(() => simular({}, [{ ...primeiro, Quantidade: -2 }]), /quantidade/);
    assert.throws(() => simular({ currency: 'CNY' }), /USD/);
    assert.throws(() => simular({}, [{ ...primeiro, moeda: 'BRL' }]), /USD/);
});
