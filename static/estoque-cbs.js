(() => {
    'use strict';

    const endpoint = '/api/estoque/cbs';
    const byId = id => document.getElementById('cbs' + id);
    const panel = document.getElementById('abaCbs');
    const fields = Object.fromEntries([
        'Parametros', 'Empresa', 'Modo', 'Inicio', 'Fim', 'ModoAjuda', 'PeriodoAjuda', 'Disponibilidade',
        'Opcoes', 'DadosFiscais', 'FiscalInfo', 'FiscalAjuda', 'RevisarFiscal', 'Documentos',
        'Conexoes', 'ConexoesTitulo', 'ConexoesItens',
        'Inventario', 'InventarioAjuda', 'Modelo', 'Regime', 'PisCofins', 'Regular',
        'Recuperaveis', 'RecuperaveisConfirmados', 'Ajustes', 'ModeloAjustes', 'Iniciar', 'Atualizar', 'Status',
        'Resultados', 'Consulta', 'Interromper', 'Retomar', 'Exportar', 'Progresso',
        'Barra', 'ProgressoTexto', 'ResultadoAjuda', 'CreditoAjuda', 'FonteFull', 'Pendencias', 'Indicadores',
        'Relatorio', 'FiltroSku', 'FiltroNcm', 'FiltroMono', 'FiltroFiscal',
        'FiltroDocumento', 'TabelaRolagem', 'Linhas', 'SemLinhas', 'Paginacao',
        'Anterior', 'PaginaInfo', 'Proxima', 'Detalhe', 'DetalheTitulo', 'DetalheCampos', 'Memoria', 'MemoriaCampos',
    ].map(id => [id, byId(id)]));

    const cash = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
    const unitCash = new Intl.NumberFormat('pt-BR', {
        style: 'currency', currency: 'BRL', maximumFractionDigits: 8,
    });
    const decimal = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 8 });
    const labels = {
        atual: 'Simulação do estoque atual',
        inventario_2026: 'Inventário preliminar de 31/12/2026',
        definitivo: 'Apuração fiscal definitiva',
        pendente: 'Pendente',
        executando: 'Em execução',
        interrompida: 'Interrompida',
        falhou: 'Falhou',
        concluida: 'Consulta concluída',
        elegivel: 'Potencialmente elegível',
        nao_elegivel: 'Não elegível',
        sim: 'Monofásico',
        nao: 'Não monofásico',
        monofasico: 'Monofásico',
        mercado_interno: 'Mercado interno',
        importacao_direta: 'Importação direta',
        vedacao_parcial: 'Vedação parcial',
        indeterminado: 'Indeterminado',
        nao_monofasico: 'Não monofásico',
        baixa: 'Baixa',
        media: 'Média',
        alta: 'Alta',
    };
    const statusFromSelect = [
        ['FiltroMono', 'classificacao_monofasica'],
        ['FiltroFiscal', 'situacao_fiscal'],
        ['FiltroDocumento', 'situacao_documental'],
    ];
    const metricEntries = [
        ['valor_total', 'Estoque estimado', cash],
        ['valor_monofasico', 'Estoque monofásico', cash],
        ['valor_nao_monofasico', 'Estoque não monofásico', cash],
        ['valor_elegivel', 'Estoque potencialmente elegível', cash],
        ['valor_nao_elegivel', 'Estoque não elegível', cash],
        ['valor_pendente', 'Estoque com pendências', cash],
        ['credito_cumulativo', 'Crédito no regime cumulativo', cash],
        ['credito_monofasico', 'Crédito nas hipóteses de monofásicos', cash],
        ['credito_vedacao_parcial', 'Crédito na vedação parcial', cash],
        ['credito_total', 'Crédito potencial', cash, true],
        ['credito_mensal', 'Crédito mensal estimado', cash, true],
        ['skus_analisados', 'SKUs analisados', decimal],
        ['xmls_localizados', 'XMLs localizados', decimal],
        ['xmls_pendentes', 'SKUs com XML pendente', decimal],
        ['skus_sem_valor', 'SKUs sem valor apurado', decimal],
        ['cobertura', 'Cobertura documental (XML)'],
    ];
    const jobPath = id => '/consultas/' + encodeURIComponent(id);
    const activeJob = job => ['pendente', 'executando', 'interrompendo'].includes(job?.estado);
    const datePt = value => {
        const date = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
        return date ? [date[3], date[2], date[1]].join('/') : shown(value);
    };
    const localDate = date => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(date);
    const cutoff = '2026-12-31';
    const today = localDate(new Date());
    const currentLimit = today < cutoff ? today : cutoff;
    let inventoryAvailable = today > cutoff;
    let defaultPeriod = { data_inicio: '2024-01-01', data_fim: currentLimit };
    let regularChoice = '';
    let companies = [];
    let jobs = [];
    let job = null;
    let page = 1;
    let sectionVisible = false;
    let requestVersion = 0;
    let operationRunning = false;
    let timer;

    function shown(value) {
        return value === undefined || value === null || value === '' ? '—' : String(value);
    }

    function displayLabel(value) {
        const name = shown(value);
        if (Object.hasOwn(labels, name)) return labels[name];
        return name.replaceAll('_', ' ').replace(/^\p{L}/u, letter => letter.toUpperCase());
    }

    function formatted(value, formatter = decimal) {
        if (shown(value) === '—' || !Number.isFinite(Number(value))) return '—';
        return formatter.format(Number(value));
    }

    function percent(value) {
        const amount = formatted(value);
        return amount === '—' ? amount : amount + '%';
    }

    function cnpj(value) {
        const text = shown(value);
        const code = text.replace(/[^0-9A-Z]/gi, '');
        return /^[A-Z0-9]{12}\d{2}$/i.test(code)
            ? code.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5') : text;
    }

    function dateTime(value) {
        if (!value) return '—';
        if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return datePt(value);
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? shown(value) : date.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    }

    function boolLabel(value) {
        if (value === true) return 'Sim';
        if (value === false) return 'Não';
        return '—';
    }

    function html(tag, value, className) {
        const node = document.createElement(tag);
        if (value !== undefined) node.textContent = value;
        if (className) node.className = className;
        return node;
    }

    function setStatus(message, kind = '') {
        fields.Status.textContent = message;
        fields.Status.className = 'status-bar' + (kind ? ' ' + kind : '');
    }

    function describeIssue(value) {
        if (typeof value === 'string') return value;
        return String(value?.mensagem || value?.motivo || value?.codigo || '');
    }

    function setOptions(select, items, value) {
        select.replaceChildren(...items.map(([id, title]) => new Option(title, id)));
        if (items.some(([id]) => String(id) === String(value))) select.value = value;
    }

    function showMode(resetEnd = false) {
        fields.Modo.querySelector('[value="inventario_2026"]').disabled = !inventoryAvailable;
        if (!inventoryAvailable && fields.Modo.value === 'inventario_2026') {
            fields.Modo.value = 'atual';
            resetEnd = true;
        }
        const inventory = fields.Modo.value === 'inventario_2026';
        fields.Documentos.hidden = fields.InventarioAjuda.hidden = !inventory;
        fields.Inventario.required = inventory;
        fields.Fim.readOnly = inventory;
        fields.Fim.max = inventory ? cutoff : defaultPeriod.data_fim;
        fields.Inicio.max = fields.Fim.max;
        if (resetEnd) fields.Fim.value = fields.Fim.max;
        fields.ModoAjuda.textContent = inventory
            ? 'Usa os saldos do inventário de 31/12/2026 e procura no Bling as notas de compra para estimar o custo.'
            : 'O Bling fornece o estoque próprio e as NF-e de compra. O Full vem da API do Mercado Livre.';
        fields.Disponibilidade.textContent = [
            inventoryAvailable ? '' : 'O inventário preliminar fica disponível após 31/12/2026.',
            'A apuração definitiva depende da conciliação com a contabilidade.',
        ].filter(Boolean).join(' ');
        showPeriod();
        updateButtons();
    }

    function showPeriod() {
        fields.PeriodoAjuda.textContent = fields.Inicio.value && fields.Fim.value
            ? 'Período das notas de ' + datePt(fields.Inicio.value) + ' a ' + datePt(fields.Fim.value) + '.' : '';
    }

    function loadDefaults(response) {
        const period = response.periodo_padrao;
        const keepStart = fields.Inicio.value !== defaultPeriod.data_inicio;
        const keepEnd = fields.Fim.value !== defaultPeriod.data_fim;
        if (period?.data_inicio && period?.data_fim) defaultPeriod = period;
        if (typeof response.inventario_disponivel === 'boolean') inventoryAvailable = response.inventario_disponivel;
        if (!keepStart) fields.Inicio.value = defaultPeriod.data_inicio;
        showMode(!keepEnd);
    }

    function unconfirmedTaxFields(parameters = {}) {
        const { regime, pis_cofins_2026: pisCofins, cbs_regular_2027: regular, recuperaveis } = parameters;
        if (regime === 'simples' || regular === false) return [];
        const knownRegime = regime && regime !== 'desconhecido';
        return [
            !knownRegime && regular !== true ? 'a situação da CBS em 2027' : '',
            !knownRegime && (!pisCofins || pisCofins === 'desconhecido') ? 'o regime de PIS e Cofins em 2026' : '',
            !Array.isArray(recuperaveis) ? 'os tributos recuperáveis' : '',
        ].filter(Boolean);
    }

    function fiscalParameters() {
        return {
            regime: fields.Regime.value,
            pis_cofins_2026: fields.PisCofins.value,
            cbs_regular_2027: fields.Regular.value ? fields.Regular.value === 'true' : null,
            recuperaveis: fields.RecuperaveisConfirmados.checked
                ? [...fields.Recuperaveis.querySelectorAll('input:checked')].map(input => input.value) : null,
        };
    }

    function renderTaxHelp() {
        const parameters = fiscalParameters();
        const pending = unconfirmedTaxFields(parameters);
        fields.FiscalInfo.hidden = !fields.Empresa.value;
        if (pending.length) {
            const details = new Intl.ListFormat('pt-BR').format(pending);
            fields.FiscalAjuda.textContent = 'Você já pode consultar o estoque. Para estimar o crédito, confirme ' + details + '.';
        } else if (parameters.cbs_regular_2027 === false) {
            fields.FiscalAjuda.textContent = 'O cenário selecionado está fora do regime regular da CBS.';
        } else {
            fields.FiscalAjuda.textContent = 'A consulta usará os dados fiscais informados para esta empresa.';
        }
    }

    function alignRegularRegime() {
        const regime = fields.Regime.value;
        const automatic = regime === 'simples' ? 'false' : regime === 'simples_hibrido' ? 'true' : '';
        fields.Regular.value = automatic || regularChoice;
        fields.Regular.disabled = Boolean(automatic);
        renderTaxHelp();
    }

    function updateButtons() {
        const mode = fields.Modo.value;
        const canStartMode = mode === 'atual' || (mode === 'inventario_2026' && inventoryAvailable);
        const canStart = Boolean(fields.Empresa.value && canStartMode && !jobs.some(activeJob));
        fields.Iniciar.disabled = operationRunning || !canStart;
        fields.Atualizar.disabled = operationRunning;
        fields.Empresa.disabled = operationRunning || !companies.length;
        fields.Consulta.disabled = operationRunning;
        fields.Interromper.hidden = !activeJob(job);
        fields.Interromper.disabled = operationRunning || Boolean(job?.interrupcao_solicitada);
        fields.Retomar.hidden = Boolean(job?.recalculo_necessario) || !['interrompida', 'falhou'].includes(job?.estado);
        fields.Retomar.disabled = operationRunning || jobs.some(other => other.id !== job?.id && activeJob(other));
        fields.Exportar.disabled = operationRunning || !job;
    }

    async function api(path, { method = 'GET', data, blob = false } = {}) {
        const withBody = data !== undefined;
        const headers = obterAuthHeaders(withBody ? { 'Content-Type': 'application/json' } : undefined);
        const response = await fetch(endpoint + path, {
            method, headers, cache: 'no-store', signal: AbortSignal.timeout(path === '/empresas' || method === 'POST' ? 60000 : 30000),
            body: withBody ? JSON.stringify(data) : undefined,
        });
        if (response.ok) return blob ? response.blob() : response.json();
        const error = await response.json().catch(() => null);
        const invalidFile = Array.isArray(error?.detail) && error.detail.find(item =>
            item.loc?.includes('inventario') || item.loc?.includes('ajustes_aquisicao')
        );
        const detail = typeof error?.detail === 'string' ? error.detail : '';
        const fileMessage = invalidFile?.loc.includes('inventario')
            ? 'Confira o formato e os campos do inventário de 31/12/2026 no modelo JSON.'
            : 'Confira a chave da NF-e, o número do item e os campos no modelo JSON de ajustes.';
        throw new Error(detail || (invalidFile ? fileMessage : 'A solicitação de CBS falhou (HTTP ' + response.status + ').'));
    }

    function renderMetrics(indicators) {
        const noCreditCalculated = indicators.credito_calculado === false || (
            indicators.credito_calculado == null && Number(indicators.credito_total) === 0
            && job?.linhas?.every(row => row.credito_potencial == null)
        );
        const pendingFiscal = unconfirmedTaxFields(job?.parametros_fiscais);
        const creditPending = noCreditCalculated && pendingFiscal.length > 0 && indicators.total_skus > 0;
        fields.CreditoAjuda.hidden = !creditPending || Boolean(job?.recalculo_necessario);
        fields.CreditoAjuda.textContent = creditPending
            ? 'Para estimar o crédito, revise os dados fiscais da empresa e inicie outra consulta.' : '';
        const cards = metricEntries.map(([key, title, formatter, highlight]) => {
            const card = html('div', undefined, highlight ? 'card cbs-highlight' : 'card');
            const saldoPendente = job?.estoque_full?.fonte === 'mercado_livre' && job.estoque_full.estado !== 'confirmado';
            const nenhumSkuComValor = indicators.total_skus === 0
                || (indicators.total_skus != null && indicators.skus_sem_valor === indicators.total_skus);
            const awaitingBalance = formatter === cash && (Boolean(job?.recalculo_necessario) || (
                indicators.parcial && (indicators.total_skus === 0 || (saldoPendente && nenhumSkuComValor))
            ));
            let value = formatter ? formatted(indicators[key], formatter) : percent(indicators[key]);
            if (awaitingBalance || (noCreditCalculated && key.startsWith('credito_'))) value = '—';
            if (!awaitingBalance && creditPending && highlight) value = 'A confirmar';
            if (indicators.valor_calculado === false && key.startsWith('valor_')) {
                value = key === 'valor_total' && !job?.recalculo_necessario ? 'A confirmar' : '—';
            }
            if (key === 'skus_analisados' && indicators.total_skus != null) {
                value += ' de ' + formatted(indicators.total_skus);
            }
            card.append(html('h3', title), html('div', value, 'val'));
            return card;
        });
        fields.Indicadores.replaceChildren(...cards);
    }

    function renderProgress(result) {
        const step = result.progresso || {};
        const parts = [
            displayLabel(result.estado), result.interrupcao_solicitada ? 'Interrupção solicitada' : step.mensagem,
            describeIssue(result.erro),
            step.paginas > 0 ? formatted(step.paginas) + ' páginas consultadas' : '',
            step.notas_processadas > 0 ? formatted(step.notas_processadas) + ' notas processadas' : '',
        ].filter(Boolean);
        fields.ProgressoTexto.textContent = parts.join(' · ');
        const total = Number(step.total_skus);
        const analyzed = Number(step.skus_analisados);
        const finished = result.estado === 'concluida';
        fields.Barra.hidden = !activeJob(result) && !finished;
        if (finished) fields.Barra.value = 100;
        else if (total > 0 && analyzed > 0) fields.Barra.value = Math.min(100, 100 * analyzed / total);
        else fields.Barra.removeAttribute('value');
        const partial = Boolean(result.recalculo_necessario) || !finished || result.indicadores?.parcial !== false;
        fields.ResultadoAjuda.textContent = [
            result.nome_empresa, cnpj(result.cnpj), labels[result.modo],
            result.fonte_inventario ? 'Fonte do inventário: ' + result.fonte_inventario : '',
            partial ? 'Resultados parciais, sujeitos a revisão.' : 'Valores estimados para conferência contábil.',
        ].filter(Boolean).join(' · ');
        renderFullSource(result.estoque_full);
        const issues = (result.pendencias || []).map(describeIssue).filter(Boolean);
        fields.Pendencias.replaceChildren(...issues.map(issue => html('li', issue)));
        fields.Pendencias.hidden = !issues.length;
    }

    function renderFullSource(full) {
        fields.FonteFull.hidden = !full;
        if (!full) return;
        if (full.fonte === 'bling_legado') {
            fields.FonteFull.textContent = 'Esta consulta usava o Full do Bling. Inicie outra consulta para conferir o saldo no Mercado Livre.';
            return;
        }
        if (full.fonte === 'inventario') {
            fields.FonteFull.textContent = 'Full conforme o inventário informado.';
            return;
        }
        const statuses = {
            confirmado: 'Full conferido',
            parcial: 'Conferência do Full parcial',
            indisponivel: 'Full indisponível',
            sem_conta: 'Pendente de vínculo com uma conta Mercado Livre',
        };
        const contas = full.contas_total > 0 && full.contas_consultadas != null
            ? formatted(full.contas_consultadas) + ' de ' + formatted(full.contas_total) + ' contas consultadas' : '';
        const skus = full.skus_pendentes > 0
            ? formatted(full.skus_pendentes) + ' SKUs com Full pendente' : '';
        const unidadesSemSku = full.unidades_sem_sku > 0
            ? formatted(full.unidades_sem_sku) + ' unidades Full sem vínculo com SKU' : '';
        fields.FonteFull.textContent = [
            'Fonte do Full: Mercado Livre', statuses[full.estado], contas,
            full.consultado_em ? 'Consulta em ' + dateTime(full.consultado_em) : '', skus, unidadesSemSku,
        ].filter(Boolean).join(' · ');
    }

    function renderDetails(row) {
        fields.DetalheTitulo.textContent = 'SKU ' + shown(row.sku) + ' · ' + shown(row.descricao);
        const entry = [
            ['Empresa', row.empresa || job.nome_empresa], ['CNPJ', cnpj(row.cnpj || job.cnpj)],
            ['SKU', row.sku], ['Descrição', row.descricao], ['NCM', row.ncm],
            ['Classificação monofásica', displayLabel(row.classificacao_monofasica)],
            ['Confiança da classificação', displayLabel(row.confianca_classificacao)],
            ['Saldo próprio', formatted(row.saldo_proprio)], ['Saldo Full', formatted(row.saldo_full)],
            ['Conferência do Full', {
                confirmado: 'API do Mercado Livre',
                pendente: 'Pendente',
                inventario: 'Inventário informado',
            }[row.full_status]],
            ...(row.full_atualizado_em ? [['Data da consulta ao Full', dateTime(row.full_atualizado_em)]] : []),
            ['Quantidade considerada', formatted(row.quantidade_total)],
            ...(row.quantidade_total == null && row.quantidade_valorada != null
                ? [['Quantidade com valor estimado', formatted(row.quantidade_valorada)]] : []),
            ['Última atualização', dateTime(row.atualizado_em)],
            ['Última NF-e', row.numero_nfe], ['Data da NF-e', datePt(row.data_nfe)],
            ['Fornecedor', row.fornecedor], ['CNPJ do fornecedor', cnpj(row.fornecedor_cnpj)],
            ['Chave de acesso', row.chave], ['Protocolo de autorização', row.protocolo], ['Item do XML', row.numero_item],
            ['CFOP', row.cfop], ['Origem da aquisição', displayLabel(row.origem_aquisicao)],
            ['Data de aquisição', datePt(row.data_aquisicao)],
            ['CST PIS', row.cst_pis], ['CST Cofins', row.cst_cofins],
            ['XML localizado', boolLabel(row.xml_localizado)], ['XML validado', boolLabel(row.xml_validado)],
            ['Situação documental', displayLabel(row.situacao_documental)],
            ['Situação fiscal', displayLabel(row.situacao_fiscal)],
            ['Custo unitário', formatted(row.custo_unitario, unitCash)],
            ['Valor do estoque', formatted(row.valor_estoque, cash)],
            ['Valor potencialmente elegível', formatted(row.valor_elegivel, cash)],
            ['Percentual aplicado', percent(row.percentual)],
            ['Crédito potencial', formatted(row.credito_potencial, cash)],
            ['Parcela mensal estimada', formatted(row.parcela_mensal, cash)],
            ['Hipótese do art. 381', displayLabel(row.hipotese)],
            ['Motivo', row.motivo, true],
            ['Pendências', (row.pendencias || []).map(describeIssue).filter(Boolean).join(' · '), true],
        ];
        renderDefinitionList(fields.DetalheCampos, entry);
        renderCalculation(row);
        fields.Detalhe.showModal();
    }

    function renderDefinitionList(list, items) {
        list.replaceChildren(...items.map(([title, value, wide]) => {
            const div = html('div', undefined, wide ? 'cbs-detail-wide' : '');
            div.append(html('dt', title), html('dd', shown(value)));
            return div;
        }));
    }

    function renderCalculation(row) {
        const taxLabels = { ICMS: 'ICMS', ICMS_ST: 'ICMS-ST', IPI: 'IPI', II: 'II', FCP: 'FCP', FCP_ST: 'FCP-ST', PIS: 'PIS', COFINS: 'Cofins' };
        const entry = [
            ['Unidade de estoque', row.unidade], ['Unidade comercial na NF-e', row.unidade_xml],
            ['Quantidade comercial da NF-e', formatted(row.quantidade_aquisicao_xml)],
            ['Quantidade tributável da NF-e', formatted(row.quantidade_tributavel_xml)],
            ['Unidade tributável da NF-e', row.unidade_tributavel_xml],
            ['Quantidade convertida em estoque', formatted(row.quantidade_aquisicao_convertida)],
            ['Mercadoria', formatted(row.valor_mercadoria, cash)], ['Frete', formatted(row.frete, cash)],
            ['Seguro', formatted(row.seguro, cash)], ['Desconto', formatted(row.desconto, cash)],
            ['Despesas acessórias', formatted(row.despesas_acessorias, cash)],
            ...Object.entries(taxLabels).map(([key, title]) => [title, formatted(row.tributos?.[key], cash)]),
            ['Alíquota de PIS', percent(row.aliquota_pis)], ['Alíquota de Cofins', percent(row.aliquota_cofins)],
            ['Tributos recuperáveis', row.tributos_recuperaveis?.map(tax => taxLabels[tax] || tax).join(', ') || (row.tributos_recuperaveis ? 'Nenhum' : 'Configuração pendente')],
            ['Custo total da aquisição', formatted(row.custo_total_aquisicao, cash)],
        ];
        fields.Memoria.hidden = !row.xml_localizado || !row.tributos;
        renderDefinitionList(fields.MemoriaCampos, entry);
    }

    function rowElement(row) {
        const tr = html('tr');
        const columns = [
            shown(row.sku), shown(row.descricao), shown(row.ncm), displayLabel(row.classificacao_monofasica),
            formatted(row.saldo_proprio), formatted(row.saldo_full), formatted(row.quantidade_total),
            shown(row.numero_nfe), formatted(row.custo_unitario, unitCash), formatted(row.valor_estoque, cash),
            formatted(row.credito_potencial, cash), displayLabel(row.situacao_fiscal), displayLabel(row.situacao_documental),
        ];
        columns.forEach(value => tr.append(html('td', value)));
        const cell = html('td');
        const button = html('button', 'Detalhes', 'page-btn');
        button.type = 'button';
        button.setAttribute('aria-label', 'Detalhes do SKU ' + shown(row.sku));
        button.addEventListener('click', () => renderDetails(row));
        cell.append(button);
        tr.append(cell);
        return tr;
    }

    function renderReport() {
        const rows = job?.linhas || [];
        const filterSku = fields.FiltroSku.value.trim().toUpperCase();
        const filterNcm = fields.FiltroNcm.value.replace(/\D/g, '');
        const matches = rows.filter(row =>
            shown(row.sku).toUpperCase().includes(filterSku)
            && shown(row.ncm).replace(/\D/g, '').includes(filterNcm)
            && statusFromSelect.every(([id, key]) => !fields[id].value || shown(row[key]) === fields[id].value)
        );
        const perPage = 50;
        const pages = Math.max(1, Math.ceil(matches.length / perPage));
        page = Math.max(1, Math.min(page, pages));
        fields.Linhas.replaceChildren(...matches.slice((page - 1) * perPage, page * perPage).map(rowElement));
        fields.TabelaRolagem.hidden = fields.Paginacao.hidden = !matches.length;
        fields.SemLinhas.hidden = Boolean(matches.length);
        fields.SemLinhas.textContent = rows.length ? 'Nenhum SKU corresponde aos filtros.' : 'A consulta ainda não tem itens para exibir.';
        fields.PaginaInfo.textContent = 'Página ' + page + ' de ' + pages + ' · ' + formatted(matches.length) + ' SKUs';
        fields.Anterior.disabled = page <= 1;
        fields.Proxima.disabled = page >= pages;
    }

    function setResult(result) {
        if (job?.id !== result?.id) {
            page = 1;
            fields.FiltroSku.value = fields.FiltroNcm.value = '';
            statusFromSelect.forEach(([id]) => { fields[id].value = ''; });
            fields.Detalhe.close();
        }
        job = result;
        fields.Resultados.hidden = !job;
        fields.Relatorio.hidden = !job;
        setOptions(fields.Consulta, jobs.map(item => {
            const date = dateTime(item.criado_em || item.atualizado_em);
            const period = [datePt(item.data_inicio), datePt(item.data_fim)].join(' a ');
            const title = [date === '—' ? '' : date, labels[item.modo], period, displayLabel(item.estado)].filter(Boolean).join(' · ');
            return [item.id, title];
        }), result?.id || fields.Consulta.value);
        if (job) {
            renderProgress(job);
            renderMetrics(job.indicadores || {});
            statusFromSelect.forEach(([id, key]) => {
                const options = [...new Set((job.linhas || []).map(row => shown(row[key])))].sort();
                setOptions(fields[id], [['', 'Todas'], ...options.map(value => [value, displayLabel(value)])], fields[id].value);
            });
            renderReport();
        }
        updateButtons();
    }

    function rememberResult(result) {
        if (!result || String(result.empresa_id) !== fields.Empresa.value) return;
        const index = jobs.findIndex(item => item.id === result.id);
        if (index >= 0) jobs[index] = result;
        else jobs.unshift(result);
        setResult(result);
    }

    function stopPolling() {
        clearTimeout(timer);
    }

    function schedulePolling() {
        stopPolling();
        if (!sectionVisible || !activeJob(job) || operationRunning) return;
        const id = job.id;
        const version = requestVersion;
        timer = setTimeout(async () => {
            try {
                const result = await api(jobPath(id));
                if (requestVersion !== version || operationRunning) return;
                rememberResult(result);
                if (fields.Status.dataset.origem === 'monitoramento') {
                    setStatus('');
                    delete fields.Status.dataset.origem;
                }
            } catch (error) {
                if (requestVersion !== version || operationRunning) return;
                fields.Status.dataset.origem = 'monitoramento';
                setStatus('O progresso será consultado novamente. ' + error.message, 'warning');
            }
            if (requestVersion === version) schedulePolling();
        }, 5000);
    }

    async function action(work) {
        if (operationRunning) return;
        stopPolling();
        ++requestVersion;
        operationRunning = true;
        updateButtons();
        setStatus('');
        delete fields.Status.dataset.origem;
        try {
            await work();
        } catch (error) {
            setStatus(error.message, 'error');
        } finally {
            operationRunning = false;
            updateButtons();
            schedulePolling();
        }
    }

    function restoreTaxParameters(parameters = {}) {
        fields.Regime.value = parameters.regime || 'desconhecido';
        fields.PisCofins.value = parameters.pis_cofins_2026 || 'desconhecido';
        const simple = ['simples', 'simples_hibrido'].includes(fields.Regime.value);
        regularChoice = simple || parameters.cbs_regular_2027 == null ? '' : String(parameters.cbs_regular_2027);
        const confirmed = Array.isArray(parameters.recuperaveis);
        fields.RecuperaveisConfirmados.checked = confirmed;
        fields.Recuperaveis.disabled = !confirmed;
        fields.Recuperaveis.querySelectorAll('input').forEach(input => {
            input.checked = confirmed && parameters.recuperaveis.includes(input.value);
        });
        alignRegularRegime();
    }

    function renderConnectionIssues(issues) {
        fields.Conexoes.hidden = !issues.length;
        if (!issues.length) return;
        fields.Conexoes.open = !companies.length;
        fields.ConexoesItens.replaceChildren(...issues.map(issue => html('li', issue)));
        const suffix = issues.length === 1 ? ' pendência' : ' pendências';
        fields.ConexoesTitulo.textContent = 'Conexões do Bling (' + issues.length + suffix + ')';
    }

    async function loadJobs({ selected = '', restoreParameters = false } = {}) {
        jobs = [];
        setResult(null);
        if (!fields.Empresa.value) return;
        const query = new URLSearchParams({ empresa_id: fields.Empresa.value });
        const response = await api('/consultas?' + query);
        jobs = response.consultas || [];
        const initial = jobs.find(item => item.id === selected) || jobs.find(activeJob) || jobs[0];
        setResult(null);
        if (initial) {
            const result = await api(jobPath(initial.id));
            if (restoreParameters) restoreTaxParameters((jobs[0] || result).parametros_fiscais || result.parametros_fiscais || {});
            rememberResult(result);
        }
        setStatus(jobs.length ? '' : 'Nenhuma consulta para esta empresa.');
    }

    function companyOptionLabel(company) {
        const names = [company.nome];
        if (company.identificacao === 'nfe_mercado_livre' && Array.isArray(company.lojas)) {
            names.unshift(...company.lojas);
        }
        return [...new Set(names), cnpj(company.cnpj)].join(' · ');
    }

    async function loadCompanies() {
        const selected = fields.Empresa.value;
        const previousJob = job?.id;
        setStatus('Carregando empresas autorizadas…', 'loading');
        const response = await api('/empresas');
        companies = response.empresas || [];
        loadDefaults(response);
        renderConnectionIssues((response.pendencias || []).map(describeIssue).filter(Boolean));
        setOptions(fields.Empresa, [
            ['', 'Selecione uma empresa'],
            ...companies.map(company => [company.id, companyOptionLabel(company)]),
        ], selected || (companies.length === 1 ? companies[0].id : ''));
        const changed = fields.Empresa.value !== selected;
        if (changed) restoreTaxParameters();
        else renderTaxHelp();
        if (fields.Empresa.value) {
            await loadJobs({ selected: previousJob, restoreParameters: changed });
        } else {
            jobs = [];
            setResult(null);
            setStatus(
                companies.length ? '' : 'Nenhuma empresa autorizada com Bling disponível.',
                companies.length ? '' : 'warning'
            );
        }
    }

    async function jsonFile(input, caption) {
        if (!input.files.length) return undefined;
        try {
            return JSON.parse((await input.files[0].text()).replace(/^\uFEFF/, ''));
        } catch {
            throw new Error('O arquivo de ' + caption + ' precisa conter JSON válido.');
        }
    }

    function download(blob, name) {
        const url = URL.createObjectURL(blob);
        const link = html('a');
        link.href = url;
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    fields.Inicio.value = defaultPeriod.data_inicio;
    showMode(true);

    panel.addEventListener('estoque:cbs-ativar', event => {
        sectionVisible = event.detail;
        if (!sectionVisible) {
            stopPolling();
            ++requestVersion;
            return;
        }
        if (!companies.length) action(loadCompanies);
        else if (activeJob(job)) action(async () => rememberResult(await api(jobPath(job.id))));
    });

    fields.Modo.addEventListener('change', () => showMode(true));
    fields.Inicio.addEventListener('input', showPeriod);
    fields.Fim.addEventListener('input', showPeriod);
    fields.Regime.addEventListener('change', alignRegularRegime);
    fields.PisCofins.addEventListener('change', renderTaxHelp);
    fields.Regular.addEventListener('change', () => {
        regularChoice = fields.Regular.value;
        renderTaxHelp();
    });
    fields.RecuperaveisConfirmados.addEventListener('change', () => {
        fields.Recuperaveis.disabled = !fields.RecuperaveisConfirmados.checked;
        renderTaxHelp();
    });
    fields.RevisarFiscal.addEventListener('click', () => {
        fields.Opcoes.open = fields.DadosFiscais.open = true;
        fields.Regime.focus();
    });
    fields.Parametros.addEventListener('invalid', event => {
        if (fields.Opcoes.contains(event.target)) fields.Opcoes.open = true;
    }, true);
    fields.Atualizar.addEventListener('click', () => action(loadCompanies));
    fields.Empresa.addEventListener('change', () => {
        fields.Inventario.value = fields.Ajustes.value = '';
        restoreTaxParameters();
        action(() => loadJobs({ restoreParameters: true }));
    });
    fields.Consulta.addEventListener('change', () => action(async () => {
        rememberResult(await api(jobPath(fields.Consulta.value)));
    }));
    fields.Interromper.addEventListener('click', () => action(async () => {
        rememberResult(await api(jobPath(job.id) + '/interromper', { method: 'POST' }));
    }));
    fields.Retomar.addEventListener('click', () => action(async () => {
        rememberResult(await api(jobPath(job.id) + '/retomar', { method: 'POST' }));
    }));
    fields.Exportar.addEventListener('click', () => action(async () => {
        const blob = await api(jobPath(job.id) + '/exportar', { blob: true });
        download(blob, 'credito-cbs-' + job.id + '.csv');
    }));
    fields.Modelo.addEventListener('click', () => {
        const company = companies.find(item => String(item.id) === fields.Empresa.value);
        const model = {
            cnpj: company?.cnpj || '', data_referencia: cutoff, fonte: '',
            itens: [{ sku: '', descricao: '', ncm: '', unidade: '', saldo_proprio: '', saldo_full: '' }],
        };
        download(new Blob([JSON.stringify(model, null, 2)], { type: 'application/json' }), 'modelo-inventario-cbs.json');
    });
    fields.ModeloAjustes.addEventListener('click', () => {
        const model = {
            'CHAVE_DA_NFE:NUMERO_DO_ITEM': { sku_interno: '', fator_conversao: '', unidade_estoque: '', recuperaveis: [] },
        };
        download(new Blob([JSON.stringify(model, null, 2)], { type: 'application/json' }), 'modelo-ajustes-cbs.json');
    });
    fields.Parametros.addEventListener('submit', event => {
        event.preventDefault();
        if (fields.Iniciar.disabled) return;
        action(async () => {
            const company = fields.Empresa.value;
            const mode = fields.Modo.value;
            const data = {
                empresa_id: company, modo: mode,
                data_inicio: fields.Inicio.value, data_fim: fields.Fim.value,
                ...fiscalParameters(),
            };
            if (data.data_inicio > data.data_fim) throw new Error('A data inicial das compras precisa ser anterior ou igual à final.');
            if (mode === 'inventario_2026') data.inventario = await jsonFile(fields.Inventario, 'inventário');
            data.ajustes_aquisicao = await jsonFile(fields.Ajustes, 'ajustes por aquisição');
            rememberResult(await api('/consultas', { method: 'POST', data }));
        });
    });
    ['FiltroSku', 'FiltroNcm'].forEach(id => fields[id].addEventListener('input', () => {
        page = 1;
        renderReport();
    }));
    statusFromSelect.forEach(([id]) => fields[id].addEventListener('change', () => {
        page = 1;
        renderReport();
    }));
    fields.Anterior.addEventListener('click', () => {
        page -= 1;
        renderReport();
    });
    fields.Proxima.addEventListener('click', () => {
        page += 1;
        renderReport();
    });
})();