(function installJKMediasCompraTooltip(global) {
    'use strict';

    global.JKMedias.defineModule('compra-tooltip', ['core'], ({ modules, state }) => {
        const { numero, obterPlanejamentoCompra } = modules.core;
        let alvoAtual = null;
        let balao = null;
        let timerSaida = null;
        let eventosInstalados = false;

        function obterAlertaFaltaPlanejamento(plano) {
            if (!plano) return null;
            const conta = state.lojaSelecionada && state.lojaSelecionada !== '__todas' ? state.lojaSelecionada : '';
            if (conta && !plano.alertaContaDisponivel) {
                return {
                    tipo: 'info',
                    texto: 'Saldo individual a confirmar · ' + conta,
                    detalhe: 'Saldo de ' + conta + ' a confirmar. ' + (plano.alertaContaMotivo || 'Confira o estoque da conta antes de comprar.'),
                };
            }
            if (!plano.riscoRuptura && !(plano.faltaAntes > 0)) return null;
            const falta = plano.faltaAntes > 0 ? numero(plano.faltaAntes) + ' un antes da entrega' : '';
            return {
                tipo: 'aviso',
                texto: (falta ? 'Falta prevista de ' + falta : 'Risco de falta antes da entrega') + ' · ' + (conta || 'Consolidado'),
                detalhe: (falta ? 'Podem faltar cerca de ' + falta + '.' : 'Pode faltar estoque antes da entrega.')
                    + (conta ? ' Conta: ' + conta + '.' : ' Projeção consolidada.'),
            };
        }

        function resumoPlanejamentoCompra(item, manual) {
            const plano = obterPlanejamentoCompra(item);
            if (!plano) return null;
            const valor = n => n !== null && Number.isFinite(Number(n)) ? numero(n) + ' un' : '—';
            const iguais = (a, b) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();
            const tem = expressao => plano.avisos.some(texto => expressao.test(texto));
            const saldoIncerto = tem(/estoque indisponível|estoque.*incompleto/i);
            let alerta = obterAlertaFaltaPlanejamento(plano);
            if (plano.motivoRevisaoPrevisao) {
                alerta = { detalhe: plano.motivoRevisaoPrevisao, tipo: 'aviso' };
            } else if (saldoIncerto && alerta?.tipo !== 'info') {
                alerta = { detalhe: 'Saldo não confirmado. Confira o estoque atual.', tipo: 'aviso' };
            } else if (!alerta && !plano.reservaAtendida) {
                alerta = { detalhe: 'Reserva insuficiente: a sobra não cobre 1 mês de vendas.', tipo: 'aviso' };
            }
            const motivos = [
                [/meses sem vendas/i, 'Houve meses sem venda. Confira se faltou produto.'],
                [/estoque.*zerado/i, 'O produto está sem estoque; a queda nas vendas precisa ser confirmada.'],
                [/diverge/i, 'As vendas recentes e o histórico apontam direções diferentes.'],
                [/concentrada em um mês/i, 'Um mês fora do padrão impede confirmar a tendência.'],
                [/baixas ou esporádicas/i, 'As vendas são poucas ou irregulares para definir uma tendência.'],
                [/histórico insuficiente|não há vendas suficientes/i, 'Faltam meses de vendas para confirmar a tendência.'],
            ];
            const incerta = ['insuficiente', 'indeterminada'].includes(plano.tendencia);
            const motivo = incerta && !plano.motivoRevisaoPrevisao
                ? (motivos.find(([expressao]) => expressao.test(plano.motivo))?.[1] || plano.motivo) : '';
            const semData = tem(/compras confirmadas sem previsão/i);
            const regras = [
                [/compras confirmadas sem previsão/i, 'Quantidade provisória: confirme as datas dos pedidos em andamento.'],
                [/recebimentos com data estimada/i, 'Confirme o prazo das entregas em andamento.'],
                [/recebimentos posteriores/i, 'Há outra entrega depois desta. Confira para evitar excesso.'],
                [/orçamentos.*sem compra confirmada/i, 'Só compras confirmadas entram nessa conta.'],
                [/vendas concentradas em poucos meses/i, 'A previsão usa o menor ritmo entre o mês típico e os três meses mais recentes.'],
            ];
            const avisos = [];
            for (const aviso of plano.avisos) {
                if (iguais(aviso, plano.motivo) || iguais(aviso, plano.motivoRevisaoPrevisao) || /há previsão de falta|a sobra prevista|estoque indisponível|estoque.*incompleto/i.test(aviso)) continue;
                if (semData && /recebimentos com data estimada/i.test(aviso)) continue;
                const texto = regras.find(([expressao]) => expressao.test(aviso))?.[1] || aviso;
                if (!avisos.includes(texto)) avisos.push(texto);
            }
            if (plano.revisar && !alerta && !motivo && !avisos.length) avisos.push('Confira os dados antes de comprar.');
            return {
                titulo: 'Sugestão de compra', quantidade: valor(item.compra_sugerida),
                entrega: (plano.chegada ? plano.chegada + ' · ' : '') + 'em ' + numero(plano.prazoMeses) + ' meses',
                metricas: [
                    { rotulo: 'Antes de receber', valor: valor(plano.saldoAntes) },
                    { rotulo: 'Reserva de 1 mês', valor: valor(plano.reserva) },
                    { rotulo: 'Após receber', valor: valor(plano.saldoDepois) },
                ],
                alerta: alerta ? { texto: alerta.detalhe, tipo: alerta.tipo } : null,
                tendencia: {
                    texto: plano.textoTendencia === 'Tendência indeterminada' ? 'Alta ou queda não confirmada' : plano.textoTendencia,
                    explicacao: motivo,
                }, avisos,
                rodape: 'Meta: ' + numero(plano.metaMeses) + ' meses após receber.', manual: !!manual,
                notaManual: manual ? 'Quantidade ajustada por você. Os saldos são do cálculo automático.' : '',
            };
        }

        function descricaoPlanejamentoCompra(item, manual) {
            const resumo = resumoPlanejamentoCompra(item, manual);
            if (!resumo) return 'Clique para editar a sugestão de compra';
            return [resumo.titulo + ': ' + resumo.quantidade, resumo.entrega,
                ...resumo.metricas.map(metrica => metrica.rotulo + ': ' + metrica.valor),
                resumo.alerta?.texto, resumo.tendencia.texto, resumo.tendencia.explicacao,
                ...resumo.avisos, resumo.rodape, resumo.notaManual].filter(Boolean).join('\n');
        }

        function cancelarSaida() {
            if (timerSaida !== null) global.clearTimeout(timerSaida);
            timerSaida = null;
        }

        function ocultarTooltipCompra() {
            cancelarSaida();
            alvoAtual?.removeAttribute('aria-describedby');
            alvoAtual = null;
            if (!balao) return;
            balao.hidden = true;
            balao.setAttribute('aria-hidden', 'true');
        }

        function agendarSaida() {
            cancelarSaida();
            timerSaida = global.setTimeout(() => {
                timerSaida = null;
                if (alvoAtual?.isConnected && (
                    alvoAtual.matches(':hover') || document.activeElement === alvoAtual || balao?.matches(':hover')
                )) return;
                ocultarTooltipCompra();
            }, 140);
        }

        function posicionar() {
            if (!alvoAtual?.isConnected || !balao || balao.hidden) return ocultarTooltipCompra();
            const margem = 12;
            const espaco = 7;
            const alvo = alvoAtual.getBoundingClientRect();
            const rect = balao.getBoundingClientRect();
            const cabeEsquerda = alvo.left - rect.width - espaco >= margem;
            const cabeDireita = alvo.right + espaco + rect.width <= global.innerWidth - margem;
            const left = cabeEsquerda ? alvo.left - rect.width - espaco
                : cabeDireita ? alvo.right + espaco : Math.max(margem, Math.min(
                    alvo.left + alvo.width / 2 - rect.width / 2,
                    global.innerWidth - rect.width - margem,
                ));
            const abaixo = alvo.bottom + espaco;
            const acima = alvo.top - rect.height - espaco;
            const top = cabeEsquerda || cabeDireita
                ? Math.max(margem, Math.min(alvo.top, global.innerHeight - rect.height - margem))
                : abaixo + rect.height <= global.innerHeight - margem ? abaixo
                    : acima >= margem ? acima : Math.max(margem, global.innerHeight - rect.height - margem);
            balao.style.left = Math.round(left) + 'px';
            balao.style.top = Math.round(top) + 'px';
        }

        function obterBalao() {
            if (balao) return balao;
            balao = document.createElement('div');
            balao.id = 'balaoPlanejamentoCompra';
            balao.className = 'compra-planejamento-balao';
            balao.setAttribute('role', 'tooltip');
            balao.setAttribute('aria-hidden', 'true');
            balao.hidden = true;
            balao.addEventListener('mouseenter', cancelarSaida);
            balao.addEventListener('mouseleave', agendarSaida);
            document.body.appendChild(balao);
            return balao;
        }

        function instalarEventos() {
            if (eventosInstalados) return;
            eventosInstalados = true;
            global.addEventListener('resize', posicionar);
            global.addEventListener('blur', ocultarTooltipCompra);
            global.addEventListener('scroll', evento => {
                if (balao?.contains(evento.target)) return;
                if (alvoAtual && (alvoAtual.matches(':hover') || document.activeElement === alvoAtual || balao?.matches(':hover'))) {
                    posicionar();
                } else ocultarTooltipCompra();
            }, true);
            document.addEventListener('keydown', evento => {
                if (evento.key === 'Escape') ocultarTooltipCompra();
            });
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState !== 'visible') ocultarTooltipCompra();
            });
        }

        function mostrar(alvo, item, manual) {
            if (!alvo.isConnected) return;
            ocultarTooltipCompra();
            const resumo = resumoPlanejamentoCompra(item, manual);
            if (!resumo) return;
            instalarEventos();
            const el = obterBalao();
            const texto = (tag, classe, valor) => {
                const elemento = document.createElement(tag);
                elemento.className = classe;
                elemento.textContent = valor;
                return elemento;
            };
            const cabecalho = document.createElement('div');
            cabecalho.className = 'compra-planejamento-cabecalho';
            cabecalho.append(
                texto('strong', 'compra-planejamento-titulo', resumo.titulo),
                texto('strong', 'compra-planejamento-quantidade', resumo.quantidade),
            );
            el.replaceChildren(cabecalho);
            if (resumo.entrega) el.appendChild(texto('p', 'compra-planejamento-entrega', resumo.entrega));
            const metricas = document.createElement('dl');
            metricas.className = 'compra-planejamento-metricas';
            for (const metrica of resumo.metricas || []) {
                const celula = document.createElement('div');
                celula.className = 'compra-planejamento-metrica';
                celula.append(
                    texto('dt', '', metrica.rotulo),
                    texto('dd', '', metrica.valor),
                );
                metricas.appendChild(celula);
            }
            el.appendChild(metricas);
            if (resumo.alerta?.texto) {
                const classe = 'compra-planejamento-alerta'
                    + (resumo.alerta.tipo === 'info' ? ' compra-planejamento-alerta--info' : '');
                el.appendChild(texto('p', classe, resumo.alerta.texto));
            }
            if (resumo.tendencia?.texto) el.appendChild(texto('p', 'compra-planejamento-tendencia', resumo.tendencia.texto));
            if (resumo.tendencia?.explicacao) el.appendChild(texto('p', 'compra-planejamento-explicacao', resumo.tendencia.explicacao));
            if (resumo.avisos?.length) {
                const avisos = document.createElement('ul');
                avisos.className = 'compra-planejamento-avisos';
                for (const aviso of resumo.avisos) avisos.appendChild(texto('li', '', aviso));
                el.appendChild(avisos);
            }
            if (resumo.rodape) el.appendChild(texto('p', 'compra-planejamento-rodape', resumo.rodape));
            if (resumo.notaManual) el.appendChild(texto('p', 'compra-planejamento-manual', resumo.notaManual));
            alvoAtual = alvo;
            alvo.setAttribute('aria-describedby', el.id);
            el.hidden = false;
            el.setAttribute('aria-hidden', 'false');
            posicionar();
        }

        function configurarTooltipCompra(alvo, item, manual) {
            if (!alvo || !obterPlanejamentoCompra(item)) return;
            alvo.removeAttribute('title');
            alvo.addEventListener('mouseenter', () => mostrar(alvo, item, manual));
            alvo.addEventListener('mouseleave', agendarSaida);
            alvo.addEventListener('focus', () => mostrar(alvo, item, manual));
            alvo.addEventListener('blur', agendarSaida);
            alvo.addEventListener('click', ocultarTooltipCompra);
        }

        return {
            obterAlertaFaltaPlanejamento,
            resumoPlanejamentoCompra,
            descricaoPlanejamentoCompra,
            configurarTooltipCompra,
            ocultarTooltipCompra,
        };
    });
})(typeof globalThis !== 'undefined' ? globalThis : this);
