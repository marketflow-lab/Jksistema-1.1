(function () {
    'use strict';

    const motor = window.JKImportacoesCustoSimulado;
    const camposIcms = ['icms_pct', 'aliquota_icms', 'ICMS (%)', 'ICMS', 'icms'];
    const camposFrete = ['international_freight_usd', 'freight_usd', 'frete_internacional_usd'];
    const moeda = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 2 });
    const centavos = valor => Number(moeda.format(valor));

    function codigo(item) {
        const bruto = [item.NCM, item.ncm, item['Codigo NCM'], item['Código NCM'], item.codigo_ncm, item['código_ncm']]
            .find(valor => valor != null && String(valor).trim());
        const ncm = String(bruto ?? '').trim();
        return /^(?:\d{8}|\d{4}\.\d{2}\.\d{2})$/.test(ncm) ? ncm.replaceAll('.', '') : '';
    }

    function valores(registro, campos) {
        return campos.map(campo => registro[campo])
            .filter(v => v != null && String(v).trim())
            .map(v => {
                const texto = String(v).trim();
                if (campos === camposIcms && !/^\d+(?:[.,]\d+)?\s*%?$/.test(texto)) return null;
                if (campos === camposFrete && /R\$|%/i.test(texto)) return null;
                return motor.numero(v);
            });
    }

    function conferirMoeda(registro) {
        for (const valor of [registro.currency, registro.moeda]) {
            const sigla = String(valor ?? '').trim().toUpperCase();
            if (sigla && !['USD', 'US$'].includes(sigla)) {
                throw new Error('A simulação requer uma lista em dólar (USD).');
            }
        }
    }

    function icmsUnico(lista, ativos) {
        const pedido = valores(lista, camposIcms);
        const taxas = ativos.map(item => valores(item, camposIcms));
        if (!pedido.length && taxas.some(v => !v.length)) return null;
        const distintas = new Set([...pedido, ...taxas.flat()]);
        const [aliquota] = distintas;
        return distintas.size === 1 && aliquota !== null && aliquota >= 0 && aliquota < 100 ? aliquota : null;
    }

    function baseDoPedido(lista, base) {
        if (!lista.id || !lista.store_id || !Array.isArray(base?.itens) || base.desatualizado
            || String(base.lista?.id) !== String(lista.id) || String(base.lista?.store_id) !== String(lista.store_id)) {
            return new Map();
        }
        return new Map(base.itens.filter(i => i.fiscal_pronto !== false)
            .map(i => [String(i.SKU ?? '').trim().toUpperCase(), i]));
    }

    function margem(item, base) {
        const bruto = base?.fiscal?.convenio_mg_mva || item.convenio_mg_mva || item['MVA Minas']
            || item['MVA (Conv. MG)'] || base?.['MVA Minas'] || base?.['MVA (Conv. MG)'];
        if (!/^\d+(?:[.,]\d+)?\s*%?$/.test(String(bruto ?? '').trim())) return null;
        const valor = motor.numero(bruto);
        return valor >= 0 && valor <= 1000 ? valor : null;
    }

    function ajusteDespesas(despesas, resumo, cambio) {
        const campos = [
            ['bl_fee', resumo.fixosUsd.blFee * cambio],
            ['desconsolidacao', resumo.fixosUsd.desconsolidacao * cambio],
            ['handling', resumo.fixosUsd.handling * cambio],
            ['honorarios_trading', resumo.honorariosTradingBrl],
        ];
        return campos.reduce((soma, [campo, original]) => {
            const bruto = despesas[campo];
            const valor = motor.numero(bruto);
            if (valor === null || valor < 0) return soma;
            const emReal = /R\$/i.test(bruto) || (campo === 'honorarios_trading' && !/\$/.test(bruto));
            return soma + (emReal ? valor : valor * cambio) - original;
        }, 0);
    }

    function recalcular({ itens, cambio_pago, frete_usd, despesas = {} }) {
        const cambio = motor.numero(cambio_pago);
        const frete = Math.max(0, motor.numero(frete_usd) ?? 0);
        // Sem o cabeçalho da lista, o resumo usa a cotação completa e soma o FOB editado.
        // O resumo só precisa da soma do frete. O motor fiscal fará o rateio por m³.
        const resumo = motor.calcularResumo({
            cotacaoAtual: cambio,
            itens: itens.map((item, indice) => ({
                NCM: codigo(item),
                Quantidade: item.quantidade,
                'Valor unidade': item.unitario_usd,
                'Frete Internacional': indice === 0 ? frete : 0,
                volume: motor.numero(item.volume_m3),
            })),
            obterM3Item: item => item.volume,
        });
        // As taxas fixas e por volume já incluem rodoviário, Siscomex e capatazia.
        const demais = resumo.taxasFixasBrl + resumo.taxasSobreM3Brl
            - resumo.transporteRodoviarioBrl - resumo.taxaSiscomexBrl
            + resumo.seguroBrl + resumo.honorariosTradingBrl + resumo.afrmmBrl
            + ajusteDespesas(despesas, resumo, cambio);
        return {
            frete: cambio > 0 ? centavos(resumo.freteBrl) : (frete ? null : 0),
            seguro_usd: Number(resumo.seguroUsd.toFixed(10)),
            rodoviario: centavos(resumo.transporteRodoviarioBrl),
            armazenagem: cambio > 0 ? centavos(resumo.armazenagemBrl) : null,
            outras: cambio > 0 ? centavos(demais) : null,
            aduaneiras_em_outras: cambio > 0 ? centavos(resumo.afrmmBrl + resumo.capataziaBrl) : null,
            siscomex: centavos(resumo.taxaSiscomexBrl),
        };
    }

    function montar({ lista, itens, cotacaoAtual, obterM3Item, totalItemUsd, baseCustos, resumoEditavel = {}, valorM3 }) {
        if (!lista || !Array.isArray(itens)) throw new Error('Aguarde o carregamento da lista.');
        conferirMoeda(lista);

        const avisos = [];
        const vistos = new Set();
        const porSku = baseDoPedido(lista, baseCustos);
        const ativos = [];
        const produtos = [];
        for (const [indice, item] of itens.entries()) {
            const quantidade = motor.numero(item.Quantidade ?? item.Qtd);
            if (quantidade === 0) continue;
            if (!Number.isSafeInteger(quantidade) || quantidade < 0) {
                throw new Error('Confira a quantidade na linha ' + (indice + 1) + '.');
            }
            conferirMoeda(item);
            const sku = String(item.SKU ?? item.sku ?? '').trim();
            if (!sku) throw new Error('Informe o SKU na linha ' + (indice + 1) + '.');
            const chave = sku.toUpperCase();
            if (vistos.has(chave)) throw new Error('SKU repetido na lista. Confira o produto ' + sku + '.');
            vistos.add(chave);
            const registro = porSku.get(chave);
            const base = registro && Number(registro.Quantidade) === quantidade
                && Number(registro['Valor unidade'] || 0) === Number(item['Valor unidade'] || 0) ? registro : null;
            const conflito = codigo(item) && codigo(base || {}) && codigo(item) !== codigo(base);
            if (conflito) avisos.push('SKU ' + sku + ' com NCM diferente no cadastro. Usado o NCM da lista.');
            const complemento = conflito ? null : base;
            ativos.push(complemento ? { ...complemento, ...item } : item);
            const total = motor.numero(totalItemUsd(item));
            const volume = motor.numero(obterM3Item(item)) ?? (complemento && item['Cubagem status'] !== 'pendente'
                ? motor.numero(obterM3Item(complemento)) : null);
            const mva = margem(item, complemento);
            produtos.push({
                sku, ncm: codigo(item) || codigo(complemento || {}), quantidade,
                ...(mva === null ? {} : { mva }),
                unitario_usd: total > 0 ? Number((total / quantidade).toFixed(12)) : null,
                volume_m3: volume > 0 ? Number(volume.toFixed(10)) : 0,
            });
        }
        if (!produtos.length) throw new Error('A lista não tem produtos com quantidade positiva.');
        if (produtos.length > 500) throw new Error('A simulação aceita até 500 produtos por lote.');
        if (produtos.length !== itens.length) avisos.push('Itens com quantidade zero ficaram fora da simulação.');
        if (produtos.some(i => !i.ncm || !i.unitario_usd)) avisos.push('Complete o NCM e o preço dos itens com campos em branco.');
        const m3 = produtos.reduce((soma, item) => soma + item.volume_m3, 0);
        if (produtos.some(i => !i.volume_m3)) {
            avisos.push('Há produtos sem cubagem. Confira os volumes em m³ antes de usar os custos por SKU.');
        }
        const m3Salvo = motor.numero(lista.total_m3);
        if (lista.m3_fonte === 'packing_list' && m3Salvo !== null && Math.abs(m3 - m3Salvo) > 0.0001) {
            avisos.push('A soma dos volumes difere do Packing List. A simulação usa os m³ de cada produto.');
        }

        const salva = motor.cotacaoResumo(lista, cotacaoAtual).salva;
        const atual = motor.numero(cotacaoAtual);
        const cambio = salva || (atual > 0 ? atual : null);
        const fiscal = motor.numero(lista.cambio_fiscal);
        if (!cambio) avisos.push('Confira as cotações fiscal e de compra.');
        else if (!(fiscal > 0)) avisos.push((salva ? 'Câmbio da compra' : 'Cotação do dia') + ' usado também como câmbio fiscal. Confira a taxa.');
        // O campo de frete de cada SKU e o valor por m³ automático são rateios do FOB.
        const fretes = new Set(valores(lista, camposFrete));
        const [valor] = fretes;
        let frete = fretes.size === 1 && valor > 0 ? valor : 0;
        const tarifaM3 = motor.numero(resumoEditavel.valor_por_m3) || motor.numero(valorM3);
        if (!fretes.size && tarifaM3 > 0 && m3 > 0) {
            const fob = produtos.reduce((soma, i) => soma + i.unitario_usd * i.quantidade, 0);
            if (Math.abs(tarifaM3 * m3 - fob) > Math.max(0.01, m3 * 0.005)) {
                frete = centavos(tarifaM3 * m3);
                avisos.push('Frete estimado pelo valor por m³ informado na lista e pela cubagem conhecida.');
            }
        }
        if (!frete) avisos.push('Frete internacional ausente ou ambíguo na lista. Informe o valor em US$ para incluir o frete e o seguro estimado.');
        const icms = icmsUnico(lista, ativos);
        if (icms === null) avisos.push('ICMS de 1,75% como hipótese da UAI 53. Confira a alíquota desta operação.');
        const parametros = {
            cambio_fiscal: fiscal > 0 ? fiscal : cambio, cambio_pago: cambio, frete_usd: frete, icms: icms ?? 1.75,
            ...recalcular({ itens: produtos, cambio_pago: cambio, frete_usd: frete, despesas: resumoEditavel }),
        };
        return { itens: produtos, parametros, avisos, semFrete: !frete, despesas: resumoEditavel };
    }

    window.JKImportacoesCenarioNcm = Object.freeze({ montar, recalcular });
})();
