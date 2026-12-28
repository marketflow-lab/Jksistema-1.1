/* A simulação acompanha apenas o pedido aberto. Não altera os custos que alimentam as margens. */
(() => {
    'use strict';
    const simulador = window.JKSimuladorImportacao;
    const cenarios = window.JKImportacoesCenarioNcm;
    const painel = document.getElementById('painelNcm');
    const status = document.getElementById('situacaoNcm');
    const calcular = document.getElementById('simularNcm');
    const ajustar = document.getElementById('ajustarNcm');
    if (!simulador || !cenarios || !painel) return;

    let assinatura = '';
    let custos = new Map();
    let montante = null;
    const moeda = valor => valor.toLocaleString('pt-BR', {style: 'currency', currency: 'BRL'});

    function lerLista() {
        const lista = ultimaListaCarregada;
        const listaId = getListaIdDaUrl();
        if (!listaId || !lista || String(lista.id) !== listaId || !dadosListaVigentes(contextoCarregamentoAtual(listaId))) {
            throw new Error('Aguarde a atualização do pedido antes de simular.');
        }
        const base = baseCustosLista;
        const doPedido = !base?.desatualizado && String(base?.lista?.id) === listaId
            && lista.store_id && String(base?.lista?.store_id) === String(lista.store_id);
        const cenario = cenarios.montar({
            lista, itens: ultimosItensCarregados, cotacaoAtual: cotacaoDolarTopo, baseCustos: base,
            resumoEditavel: carregarResumoEditavel(listaId),
            valorM3: obterCampoNormalizado(lista, ALIASES_VALOR_M3_SKU, '')
                || (doPedido ? obterCampoNormalizado(base.lista, ALIASES_VALOR_M3_SKU, '') : ''),
            obterM3Item: obterM3TotalItem, totalItemUsd
        });
        const porSku = [...cenario.itens].sort((a, b) => a.sku.localeCompare(b.sku));
        const chave = JSON.stringify([listaId, lista.store_id, lista.loja, porSku, cenario.parametros]);
        return { chave, cenario };
    }

    function pintar() {
        for (const linha of document.querySelectorAll('#tbodyLista tr[data-item-index]')) {
            const celula = linha.querySelector('[data-col-key="custo_ncm"]');
            if (!celula) continue;
            const item = custos.get(linha.dataset.sku);
            if (!item || !(Number(ultimosItensCarregados[linha.dataset.itemIndex]?.Quantidade) > 0)) {
                celula.textContent = '—';
                continue;
            }
            const botao = document.createElement('button');
            botao.type = 'button';
            botao.className = 'custo-ncm-item';
            botao.textContent = moeda(item.unitario) + (item.parcial ? ' *' : '');
            botao.title = 'Ver cálculo do SKU ' + item.sku + ' · NCM ' + item.ncm;
            botao.onclick = () => {
                if (!conferir()) return;
                painel.showModal();
                simulador.exibirSku(item.sku);
            };
            celula.replaceChildren(botao);
        }
        const total = document.querySelector('#tbodyLista .totais-row [data-col-key="custo_ncm"]');
        if (total) total.textContent = montante === null ? '' : moeda(montante);
    }

    function invalidar(texto) {
        custos.clear();
        montante = null;
        pintar();
        status.textContent = texto;
        calcular.textContent = 'Simular por NCM';
    }

    function limpar(texto = '') {
        if (!assinatura) return;
        assinatura = '';
        if (painel.open) painel.close();
        simulador.limpar();
        document.getElementById('origemNcm').textContent = '';
        calcular.disabled = false;
        invalidar(texto);
    }

    function conferir(repintar = false) {
        if (!assinatura) return false;
        let igual = false;
        try { igual = lerLista().chave === assinatura; } catch (_) { /* acesso ou dados alterados */ }
        if (!igual) {
            limpar('Os dados do pedido mudaram. Simule novamente.');
            return false;
        }
        if (repintar) pintar();
        return true;
    }

    function mostrar(resultado, lote) {
        const p = lote.parametros;
        const t = resultado.totais;
        const avisos = [];
        if (!p.frete_usd || !p.frete) avisos.push('frete internacional incompleto');
        if (resultado.parcial) avisos.push('há itens sem m³');
        if (lote.itens.length < ultimosItensCarregados.length) avisos.push('itens com quantidade zero excluídos');
        resultado.parcial ||= !p.frete_usd || !p.frete;
        if (!p.frete_usd || !p.frete) resultado.avisos.unshift('Prévia sem frete completo. Confira o frete fiscal em dólar e o valor pago em reais.');
        montante = t.total;
        custos = new Map(resultado.itens.map(i => [i.sku, i]));
        pintar();
        calcular.textContent = 'Recalcular por NCM';
        status.textContent = [
            (resultado.parcial ? 'Prévia parcial ' : 'Custo estimado ') + moeda(t.total),
            lote.itens.length + (lote.itens.length === 1 ? ' SKU' : ' SKUs'),
            'Tributos e Siscomex ' + moeda(t.tributos),
            'ICMS do lote ' + p.icms.toLocaleString('pt-BR') + '%',
            p.modo_st === 'sem' ? 'sem ST' : 'ST ' + moeda(t.st),
            ...avisos
        ].join(' · ');
    }

    function preparar() {
        if (gravacaoItensLista || skuArrasteSalvando || fornecedorResumoSalvando) {
            status.textContent = 'Aguarde a gravação das alterações no pedido.';
            return false;
        }
        if (conferir()) return true;
        let leitura;
        try { leitura = lerLista(); }
        catch (e) {
            status.textContent = e.message;
            return false;
        }
        assinatura = leitura.chave;
        const lista = ultimaListaCarregada;
        document.getElementById('origemNcm').textContent = [lista.nome_lista || 'Pedido', lista.loja].filter(Boolean).join(' · ');
        simulador.iniciar(leitura.cenario, {
            despesas: leitura.cenario.despesas,
            vigente: () => !gravacaoItensLista && conferir(),
            aoResultado: mostrar,
            aoEditar: () => invalidar('Parâmetros alterados. Recalcule para atualizar a coluna de custo.'),
            aoErro(mensagem) {
                invalidar(mensagem);
                if (!painel.open) painel.showModal();
                document.getElementById('loteStatus').scrollIntoView({block: 'center'});
            }
        });
        return true;
    }

    async function abrir(calculoDireto) {
        const contexto = contextoCarregamentoAtual(getListaIdDaUrl());
        calcular.disabled = ajustar.disabled = true;
        try {
            if (!baseCustosLista && consultaBaseCustosLista?.geracao === contexto.geracao) {
                status.textContent = 'Carregando dados fiscais do pedido…';
                await consultaBaseCustosLista.promessa;
            }
            if (!carregamentoVigente(contexto) || !preparar()) return;
            if (calculoDireto) {
                status.textContent = 'Calculando tributos e custo do pedido…';
                await simulador.calcular();
            } else {
                if (!montante) status.textContent = 'Dados carregados da lista. Confira os parâmetros e calcule.';
                painel.showModal();
                painel.scrollTop = 0;
            }
        } finally {
            calcular.disabled = ajustar.disabled = false;
        }
    }
    calcular.onclick = () => abrir(true);
    ajustar.onclick = () => abrir(false);
    document.getElementById('restaurarNcm').onclick = () => {
        limpar();
        abrir(false);
    };
    document.getElementById('fecharNcm').onclick = () => painel.close();
    window.JKListaNcm = { conferir, limpar };
})();
