(function installJKMediasFiltros(global) {
    'use strict';

    const app = global.JKMedias;
    app.defineModule('filtros', ['core', 'state', 'api', 'resultados', 'transito', 'tabela', 'listas'], (context) => {
        const fetch = context.modules.api.request;
        const obterAuthHeaders = context.modules.api.authHeaders;
        const gravacoesPorLoja = new Map();
        let preferencias = null;

        function atualizarBotoesPeriodo() {
            [3, 6, 12].forEach(m => {
                const btn = document.getElementById('btnPeriodo' + m);
                if (!btn) return;
                if (periodoAtual === m) btn.classList.add('active');
                else btn.classList.remove('active');
            });
        }

        function atualizarControlesPlanejamento() {
            document.querySelectorAll('[data-jk-action="ciclo-compra"]').forEach(btn => {
                const ativo = Number(btn.dataset.cicloCompraDias) === cicloCompraDiasAtual;
                btn.classList.toggle('active', ativo);
                btn.setAttribute('aria-pressed', String(ativo));
            });
            const meta = obterMetaAposReceber(cicloCompraDiasAtual);
            document.querySelectorAll('[data-meta-compra]').forEach(el => { el.textContent = meta + ' meses'; });
            const cicloModal = document.getElementById('cicloCompraModal');
            if (cicloModal) cicloModal.textContent = cicloCompraDiasAtual + ' dias';
            const escopo = document.getElementById('planejamentoEscopo');
            if (escopo) {
                escopo.textContent = lojaEspecificaSelecionada()
                    ? 'Alerta de falta antes da entrega · ' + lojaSelecionada
                    : 'Projeção consolidada. Selecione uma loja para ver o alerta por conta.';
            }
        }

        function renderBotoesLojas(lojas) {
            const box = document.getElementById('lojaBotoes');
            if (!box) return;
            box.innerHTML = '';

            const criarBotao = (texto, valor, storeId = '', indice = 0) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                const selecionada = valor === '__todas'
                    ? lojaSelecionada === '__todas' && !storeIdSelecionado
                    : !!storeId && storeIdSelecionado === storeId;
                const cor = obterCorLoja(valor, indice);
                btn.className = 'loja-btn' + (selecionada ? ' active' : '');
                btn.style.setProperty('--loja-accent-rgb', cor.accent);
                btn.style.setProperty('--loja-soft-rgb', cor.soft);
                const subtitulo = valor === '__todas' ? 'Visão consolidada do sistema' : 'Filtrar médias e pedidos desta loja';
                const icone = valor === '__todas' ? 'lojas' : 'loja';
                const status = selecionada ? 'Selecionada' : (valor === '__todas' ? 'Visão geral' : 'Ver loja');
                btn.setAttribute('aria-pressed', selecionada ? 'true' : 'false');
                btn.setAttribute('aria-label', texto + '. ' + subtitulo);
                btn.title = texto + '. ' + subtitulo;
                btn.innerHTML =
                    '<span class="loja-avatar" aria-hidden="true">' +
                        '<svg class="medias-icon" focusable="false"><use href="/medias_compras/icones.svg#' + icone + '"></use></svg>' +
                    '</span>' +
                    '<span class="loja-copy">' +
                        '<span class="loja-titulo">' + escaparHtml(texto) + '</span>' +
                        '<span class="loja-check">' + status + '</span>' +
                    '</span>';
                btn.onclick = () => {
                    const lojaAnterior = lojaSelecionada;
                    const storeIdAnterior = storeIdSelecionado;
                    lojaSelecionada = valor;
                    storeIdSelecionado = valor === '__todas' ? '' : storeId;
                    if (lojaAnterior !== lojaSelecionada || storeIdAnterior !== storeIdSelecionado) {
                        cancelarAberturaListaPedido();
                        listaPedidoAtual = null;
                        listasPedidosResumo = [];
                        renderListaPedidosResumo();
                        renderEditorListaPedido();
                    }
                    renderBotoesLojas(lojasDisponiveis || []);
                    if (abaAtual === 'listas_pedidos') {
                        carregarSkusOcultosServidor();
                        carregarListasPedidos();
                    } else carregarVisao(periodoAtual);
                };
                box.appendChild(btn);
            };

            criarBotao('Todas as lojas', '__todas', '', 0);
            (Array.isArray(lojas) ? lojas : []).forEach((loja, indice) => {
                const nome = String((loja && loja.nome) || '').trim();
                const storeId = String((loja && loja.store_id) || '').trim();
                if (!nome || !storeId) return;
                criarBotao(nome, nome, storeId, indice + 1);
            });
        }

        async function carregarLojas() {
            try {
                const resp = await fetch('/api/lojas', {
                    method: 'GET',
                    headers: { ...obterAuthHeaders() }
                });
                if (!resp.ok) {
                    throw new Error('Não foi possível carregar as lojas.');
                }
                const lojas = await resp.json();
                lojasDisponiveis = Array.isArray(lojas) ? lojas : [];
                const selecionada = lojasDisponiveis.find(l => String((l && l.store_id) || '').trim() === storeIdSelecionado);
                if (storeIdSelecionado && selecionada) {
                    lojaSelecionada = String(selecionada.nome || '').trim();
                } else if (lojaSelecionada !== '__todas') {
                    lojaSelecionada = '__todas';
                    storeIdSelecionado = '';
                }
                renderBotoesLojas(lojasDisponiveis);
            } catch (_e) {
                lojasDisponiveis = [];
                lojaSelecionada = '__todas';
                storeIdSelecionado = '';
                renderBotoesLojas([]);
            }
        }

        function setStatus(msg) {
            document.getElementById('status').textContent = msg;
        }

        function lojaEspecificaSelecionada() {
            const loja = String(lojaSelecionada || '').trim();
            return !!loja && loja !== '__todas' && !!String(storeIdSelecionado || '').trim();
        }

        function exigirLojaEspecificaParaLista(statusFn) {
            if (lojaEspecificaSelecionada()) return true;
            const msg = 'Selecione uma loja especifica antes de criar a lista.';
            if (typeof statusFn === 'function') statusFn(msg);
            else setStatus(msg);
            return false;
        }

        function obterPesquisaSkuNormalizada() {
            return normalizarSkuComparacaoLocal(filtroSkuAtual);
        }

        function filtrarItensPorPesquisaSku(itens) {
            const termo = obterPesquisaSkuNormalizada();
            const lista = Array.isArray(itens) ? itens : [];
            if (!termo) return lista;
            return lista.filter((item) => normalizarSkuComparacaoLocal(item && item.sku).includes(termo));
        }

        function atualizarControlePesquisaSku() {
            const input = document.getElementById('pesquisaSkuInput');
            const btnLimpar = document.getElementById('btnLimparPesquisaSku');
            const box = document.getElementById('skuSearchBox');
            if (input && input.value !== filtroSkuAtual) {
                input.value = filtroSkuAtual;
            }
            if (input) {
                input.placeholder = abaAtual === 'listas_pedidos' ? 'Pesquisar SKU nas listas' : 'Pesquisar SKU';
            }
            if (btnLimpar) {
                btnLimpar.classList.toggle('hidden', !filtroSkuAtual);
            }
            if (box) box.classList.remove('hidden');
        }

        function atualizarPesquisaSku(valor) {
            filtroSkuAtual = String(valor || '').trim();
            atualizarControlePesquisaSku();
            renderAbaAtual();
            if (abaAtual === 'listas_pedidos') {
                carregarSkusListasPedidosParaPesquisa();
            }
        }

        function limparPesquisaSku() {
            filtroSkuAtual = '';
            atualizarControlePesquisaSku();
            renderAbaAtual();
            const input = document.getElementById('pesquisaSkuInput');
            if (input) input.focus();
        }

        function obterSkuItemListaPedido(item) {
            if (typeof item === 'string' || typeof item === 'number') {
                return normalizarSkuComparacaoLocal(item);
            }
            return normalizarSkuComparacaoLocal(item && (item.SKU || item.sku || ''));
        }

        function extrairSkusListaPedido(lista) {
            if (!lista) return [];
            if (Array.isArray(lista.skus)) return lista.skus.map(obterSkuItemListaPedido).filter(Boolean);
            if (Array.isArray(lista.itens)) return lista.itens.map(obterSkuItemListaPedido).filter(Boolean);
            return [];
        }

        function listaPedidoResumoContemPesquisaSku(lista) {
            const termo = obterPesquisaSkuNormalizada();
            if (!termo) return true;
            const skus = extrairSkusListaPedido(lista);
            if (skus.length) return skus.some((sku) => sku.includes(termo));
            if (listaPedidoAtual && String(listaPedidoAtual.id) === String(lista && lista.id)) {
                return extrairSkusListaPedido(listaPedidoAtual).some((sku) => sku.includes(termo));
            }
            return true;
        }

        async function carregarSkusListasPedidosParaPesquisa() {
            if (carregandoSkusPesquisaListas || abaAtual !== 'listas_pedidos' || !obterPesquisaSkuNormalizada()) return;
            const faltantes = (listasPedidosResumo || []).filter((lista) => !lista._skusPesquisaCarregados && !extrairSkusListaPedido(lista).length);
            if (!faltantes.length) return;
            carregandoSkusPesquisaListas = true;
            try {
                for (const resumo of faltantes) {
                    if (!resumo || !resumo.id) continue;
                    if (listaPedidoAtual && String(listaPedidoAtual.id) === String(resumo.id) && Array.isArray(listaPedidoAtual.itens)) {
                        resumo.skus = extrairSkusListaPedido(listaPedidoAtual);
                        resumo._skusPesquisaCarregados = true;
                        continue;
                    }
                    const resp = await fetch('/api/medias-compras/listas-pedidos/' + encodeURIComponent(String(resumo.id)), {
                        method: 'GET',
                        headers: { ...obterAuthHeaders() }
                    });
                    if (!resp.ok) continue;
                    const data = await resp.json().catch(() => ({}));
                    resumo.skus = extrairSkusListaPedido(data.lista || {});
                    resumo._skusPesquisaCarregados = true;
                }
                if (abaAtual === 'listas_pedidos' && obterPesquisaSkuNormalizada()) {
                    renderListaPedidosResumo();
                    renderEditorListaPedido();
                }
            } finally {
                carregandoSkusPesquisaListas = false;
            }
        }

        function normalizarListaSkusOcultos(lista) {
            const saida = [];
            const vistos = new Set();
            (Array.isArray(lista) ? lista : []).forEach((item) => {
                const sku = normalizarSku(item);
                if (!sku || vistos.has(sku)) return;
                vistos.add(sku);
                saida.push(sku);
            });
            return saida;
        }

        function limparSkusOcultos() {
            context.modules.api.cancelarTarefa('skus-ocultos');
            preferencias = null;
            skusOcultosSet = new Set();
        }

        function mensagemSkusOcultos() {
            if (!lojaEspecificaSelecionada()) return 'Selecione uma loja para ocultar ou reexibir SKUs.';
            if (preferencias?.carregando) return 'Carregando SKUs ocultos da loja...';
            if (!preferencias?.prontas || preferencias.id !== storeIdSelecionado) {
                return 'Não foi possível atualizar os SKUs ocultos. Selecione a loja novamente para tentar.';
            }
            return '';
        }

        function atualizarContadorOcultos() {
            const botao = document.getElementById('btnAbaOcultados');
            if (!botao) return;
            botao.textContent = mensagemSkusOcultos() ? 'SKUs ocultos' : 'SKUs ocultos (' + numero(skusOcultosSet.size) + ')';
        }

        function registrarSkusConfirmados(escopo, skus) {
            escopo.confirmados = skus;
            if (!escopo.chave) return;
            try {
                localStorage.setItem(escopo.chave, JSON.stringify(skus));
            } catch (_e) {
                // O servidor continua sendo a fonte das preferências.
            }
        }

        function carregarSkusOcultosServidor() {
            const id = storeIdSelecionado;
            const headers = obterAuthHeaders();
            const sessao = context.modules.resultados.identidadeSessao(headers);
            if (preferencias?.id === id && preferencias.sessao === sessao && (preferencias.carregando || preferencias.prontas)) {
                return preferencias.carga;
            }
            if (!preferencias && !id) return;
            limparSkusOcultos();
            atualizarContadorOcultos();
            if (!lojaEspecificaSelecionada()) return;

            const params = new URLSearchParams({ loja: lojaSelecionada, store_id: id });
            const url = '/api/medias-compras/preferencias-skus-ocultos?' + params;
            const chave = context.modules.state.chaveSkusOcultos(id);
            const escopo = { id, url, chave, sessao, carregando: true, prontas: false };
            preferencias = escopo;
            escopo.carga = context.modules.api.executarTarefa('skus-ocultos', url, async tarefa => {
                try {
                    // Ao voltar à loja, leia somente após o último salvamento dela.
                    await gravacoesPorLoja.get(id);
                    if (!tarefa.ativa()) return;
                    const { resp, data } = await context.modules.resultados.consultarResultado(url, headers, tarefa.signal, 15000);
                    if (!tarefa.ativa()) return;
                    if (resp.status >= 500) throw new Error('Preferências indisponíveis.');
                    if (!resp.ok || data?.store_id !== id || !Array.isArray(data.skus_ocultos)) return;
                    const skus = normalizarListaSkusOcultos(data.skus_ocultos);
                    registrarSkusConfirmados(escopo, skus);
                    skusOcultosSet = new Set(skus);
                    escopo.prontas = true;
                } catch (erro) {
                    if (!tarefa.ativa() || erro.name === 'SessionChangedError' || !chave) return;
                    const cache = context.modules.core.parseJsonLocalStorage(chave, []);
                    skusOcultosSet = new Set(normalizarListaSkusOcultos(cache));
                } finally {
                    escopo.carregando = false;
                    if (tarefa.ativa()) atualizarContadorOcultos();
                }
            });
            return escopo.carga;
        }

        function salvarSkusOcultos(escopo) {
            const skus = Array.from(skusOcultosSet);
            const headers = obterAuthHeaders();
            const anterior = gravacoesPorLoja.get(escopo.id);
            const gravacao = Promise.resolve(anterior).then(async () => {
                context.modules.resultados.exigirSessao(escopo.sessao);
                const resp = await fetch(escopo.url, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json', ...headers },
                    body: JSON.stringify({ skus_ocultos: skus }),
                    signal: AbortSignal.timeout(15000)
                });
                if (!resp.ok) throw new Error('Falha ao salvar os SKUs ocultos.');
                registrarSkusConfirmados(escopo, skus);
            }).catch(() => {
                if (preferencias !== escopo || gravacoesPorLoja.get(escopo.id) !== gravacao) return;
                skusOcultosSet = new Set(escopo.confirmados);
                context.modules.tabela.preservarRolagemPagina(renderAbaAtual);
                setStatus('Não foi possível salvar os SKUs ocultos desta loja. Tente novamente.');
            }).finally(() => {
                if (gravacoesPorLoja.get(escopo.id) === gravacao) gravacoesPorLoja.delete(escopo.id);
            });
            gravacoesPorLoja.set(escopo.id, gravacao);
        }

        function confirmarOcultacaoSku(sku) {
            const item = itensVisaoAtual.find(linha => normalizarSku(linha.sku) === sku);
            if (!item) {
                setStatus('O SKU saiu da tabela. Confira a loja e tente novamente.');
                return false;
            }
            const detalhes = [];
            const adicionar = (quantidade, descricao) => {
                if (quantidade > 0) detalhes.push(numero(quantidade) + ' un. ' + descricao);
            };
            adicionar(item.saldo_atual_estoque, 'em estoque físico');
            // O planejamento já desconta recebimentos parciais, inclusive quando o saldo é zero.
            if (item.transito_confirmado != null || item.transito_em_analise_quantidade != null) {
                adicionar(item.transito_confirmado, 'a receber em pedidos confirmados');
                adicionar(item.transito_em_analise_quantidade, 'em pedidos em análise');
            } else {
                const pendente = item.estoque_em_transito ?? normalizarDetalhesEstoqueEmTransito(item)
                    .reduce((total, lista) => total + lista.quantidade, 0);
                adicionar(pendente, 'em pedidos em aberto');
            }
            if (!detalhes.length) return true;
            return window.confirm(
                'SKU ' + sku + ' · ' + lojaSelecionada + '\n\n' + detalhes.join('\n') +
                '\n\nEste SKU ficará fora das sugestões e das novas listas de compra desta loja.\nOcultar mesmo assim?'
            );
        }

        function alterarOcultacao(skuCodificado, ocultar) {
            const aviso = mensagemSkusOcultos();
            if (aviso) return setStatus(aviso);
            const sku = normalizarSku(decodeURIComponent(String(skuCodificado || '')));
            if (!sku || skusOcultosSet.has(sku) === ocultar) return;
            if (ocultar && skusOcultosSet.size >= 5000) return setStatus('Limite de 5.000 SKUs ocultos nesta loja.');
            if (ocultar && !confirmarOcultacaoSku(sku)) return;
            if (ocultar) skusOcultosSet.add(sku);
            else skusOcultosSet.delete(sku);
            salvarSkusOcultos(preferencias);
            context.modules.tabela.preservarRolagemPagina(renderAbaAtual);
            setStatus(ocultar ? 'SKU oculto nesta loja.' : 'SKU reexibido nesta loja.');
        }

        function selecionarAba(aba) {
            const abaAnterior = abaAtual;
            abaAtual = (aba === 'ocultados' || aba === 'listas_pedidos') ? aba : 'lista';
            const btnLista = document.getElementById('btnAbaLista');
            const btnOcultados = document.getElementById('btnAbaOcultados');
            const btnListasPedidos = document.getElementById('btnAbaListasPedidos');
            if (btnLista) btnLista.classList.toggle('active', abaAtual === 'lista');
            if (btnOcultados) btnOcultados.classList.toggle('active', abaAtual === 'ocultados');
            if (btnListasPedidos) btnListasPedidos.classList.toggle('active', abaAtual === 'listas_pedidos');

            if (abaAtual === 'listas_pedidos') {
                cancelarCarregamentoVisao();
                carregarListasPedidos();
            } else if (abaAnterior === 'listas_pedidos') {
                context.modules.api.cancelarTarefa('listas-resumo');
                carregarVisao(periodoAtual);
            }
            renderAbaAtual();
        }

        return {
            atualizarBotoesPeriodo,
            atualizarControlesPlanejamento,
            renderBotoesLojas,
            carregarLojas,
            setStatus,
            lojaEspecificaSelecionada,
            exigirLojaEspecificaParaLista,
            obterPesquisaSkuNormalizada,
            filtrarItensPorPesquisaSku,
            atualizarControlePesquisaSku,
            atualizarPesquisaSku,
            limparPesquisaSku,
            obterSkuItemListaPedido,
            extrairSkusListaPedido,
            listaPedidoResumoContemPesquisaSku,
            carregarSkusListasPedidosParaPesquisa,
            normalizarListaSkusOcultos,
            limparSkusOcultos,
            mensagemSkusOcultos,
            atualizarContadorOcultos,
            carregarSkusOcultosServidor,
            ocultarSkuPorCodigo: sku => alterarOcultacao(sku, true),
            reexibirSkuPorCodigo: sku => alterarOcultacao(sku, false),
            selecionarAba
        };
    });
})(typeof globalThis !== 'undefined' ? globalThis : this);
