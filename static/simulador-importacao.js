(() => {
    'use strict';
    const id = key => document.getElementById('lote' + key);
    const raiz = id('');
    const integrado = !!raiz.closest('dialog');
    raiz.innerHTML = `
        <div class="lote-barra">
            <div>
                <h2>Custo de importação</h2>
                <p>Inclua um produto ou abra um demonstrativo no modelo UAI 53.</p>
            </div>
            <button id="loteNovo" type="button">Novo lote</button>
            <button id="loteAbrir" type="button">Abrir XLSX ou cenário</button>
            <input hidden id="loteArquivo" type="file" accept=".xlsx,.json">
        </div>
        <div id="loteAvisos"></div>
        <form id="loteForm" autocomplete="off">
            <fieldset id="loteEdicao">
                <details open>
                    <summary>Custos e impostos do lote</summary>
                    <div class="lote-campos" id="loteCampos"></div>
                    <p>O frete e o seguro em dólar entram na base fiscal. Use os valores pagos em reais nas despesas e inclua o seguro em “Outras despesas”. Informe zero se não houver cobrança.</p>
                    <p>A base do ICMS inclui armazenagem, Siscomex e a parcela aduaneira de outras despesas, como o AFRMM.</p>
                </details>
                <details id="loteOpcionais">
                    <summary>ICMS-ST e segundo pagamento</summary>
                    <div class="lote-campos" id="loteExtras">
                        <label>ICMS-ST da trading
                            <select id="loteST">
                                <option value="sem">Sem ST</option>
                                <option value="informada">ST informada por SKU</option>
                                <option value="mva">MVA ajustada (2 casas)</option>
                                <option value="mva_integral">MVA sem arredondar (comparação)</option>
                            </select>
                        </label>
                    </div>
                    <p>Para calcular por MVA, informe a margem original e as bases da operação em reais. Onde faltar MVA, o simulador usa a ST informada. Confira a incidência por mercadoria e CEST.</p>
                    <p>O adicional simula um desembolso separado, em percentual do valor da invoice pela PTAX. Use 100% com ST para comparar com a coluna AF. Se já estiver incluído na compra, deixe em zero.</p>
                </details>
                <section class="lote-bloco">
                    <div class="lote-barra">
                        <h3 id="loteContagem">Produtos</h3>
                        <button id="loteAdicionar" type="button">+ Produto</button>
                        <button id="loteRevisar" type="button">Revisar NCM</button>
                    </div>
                    <div class="lote-rolagem">
                        <table id="loteItens" aria-label="Produtos do lote">
                            <thead><tr><th>SKU</th><th>NCM</th><th>Quantidade</th><th>US$ / un.</th><th>m³ do item</th>
                                <th class="lote-st">ST total R$</th><th class="lote-mva">MVA %</th>
                                <th class="lote-mva">Total p/ ST R$</th><th class="lote-mva">Base própria R$</th><th></th></tr></thead>
                            <tbody></tbody>
                        </table>
                    </div>
                    <p>Fretes e armazenagem são rateados pelo volume. As demais despesas usam o valor da mercadoria.</p>
                </section>
                <section class="lote-bloco" id="loteTarifas" hidden>
                    <div class="lote-barra"><h3>Alíquotas por NCM (%)</h3><button type="button" id="loteRestaurar">Restaurar alíquotas</button></div>
                    <p>Confira a data, a destinação e as exceções do produto. Os ajustes valem para este lote. ICMS em branco usa a taxa geral informada acima.</p>
                    <div class="lote-rolagem">
                        <table aria-label="Alíquotas por NCM">
                            <thead><tr><th>NCM</th><th>II</th><th>IPI</th><th>PIS</th><th>Cofins</th><th>ICMS</th><th>Fonte e exceções</th></tr></thead>
                            <tbody></tbody>
                        </table>
                    </div>
                </section>
                <div class="lote-barra lote-acoes">
                    <span id="loteStatus" role="status" aria-live="polite"></span>
                    <button id="loteSalvar" type="button">Salvar cenário</button>
                    <button class="lote-primario" type="submit">Calcular por NCM</button>
                </div>
            </fieldset>
        </form>
        <section id="loteResultado" hidden tabindex="-1">
            <div class="lote-barra"><h2>Resultado do lote</h2><input id="loteBusca" type="search" aria-label="Filtrar por SKU ou NCM" placeholder="Buscar SKU ou NCM"></div>
            <div id="loteTotais"></div>
            <div id="loteAlertas"></div>
            <div class="lote-rolagem">
                <table id="loteCustos" aria-label="Comparação por produto">
                    <thead><tr><th>SKU</th><th>NCM</th><th>Qtd.</th><th>Tributos¹</th><th>ST</th><th>Total</th><th>Custo/un.</th><th>Planilha/un.</th><th>Dif./un.</th></tr></thead>
                    <tbody></tbody>
                </table>
            </div>
            <p>¹ Inclui Siscomex e ICMS de importação. Clique no SKU para conferir bases e alíquotas. As diferenças usam os valores antes do arredondamento por unidade.</p>
            <details><summary>Composição dos tributos e do custo</summary><div id="loteComposicao"></div></details>
        </section>
    `;
    const corpo = seletor => id(seletor).querySelector('tbody');
    const numero = (n, casas = 12) => n == null ? '' : Number(n).toLocaleString('pt-BR', {
        maximumFractionDigits: casas, useGrouping: false
    });
    const brl = n => n == null ? '—' : Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const campos = {
        cambio_fiscal: 'Câmbio fiscal (R$/US$)', cambio_pago: 'Câmbio pago (R$/US$)',
        frete_usd: 'Frete fiscal (US$)', seguro_usd: 'Seguro fiscal (US$)',
        icms: 'ICMS por dentro (%)', siscomex: 'Siscomex (R$)',
        frete: 'Frete internacional (R$)', rodoviario: 'Frete rodoviário (R$)',
        armazenagem: 'Armazenagem (R$)', outras: 'Outras despesas (R$)',
        aduaneiras_em_outras: 'Parcela aduaneira (R$)'
    };
    const extras = {
        interestadual: 'Interestadual (%)', interna: 'Interna (%)',
        segundo_percentual: 'Adicional da invoice (%)', ptax: 'PTAX (R$/US$)'
    };
    const colunas = {
        sku: 'SKU', ncm: 'NCM', quantidade: 'Quantidade', unitario_usd: 'Preço unitário em dólar',
        volume_m3: 'Volume em m³', st: 'ST total', mva: 'MVA original', base_st: 'Valor total para ST',
        base_propria: 'Base própria'
    };
    const nomes = { ii: 'II', ipi: 'IPI', pis: 'PIS', cofins: 'Cofins', icms: 'ICMS' };
    const padrao = {
        rodoviario: 0, armazenagem: 0, outras: 0, aduaneiras_em_outras: 0, interestadual: 4,
        interna: 18, segundo_percentual: 0, modo_st: 'sem'
    };
    const referencias = new WeakMap();
    const personalizados = new Set();
    let sessao = 0;
    let vinculo = null;
    let origem = {}, resultado = null, ocupado = false;
    let ajustes = new Map();

    function modo() {
        const ativo = location.hash === '#importacao';
        raiz.hidden = !ativo;
        document.body.classList.toggle('sim-importacao', ativo);
        if (ativo && document.body.classList.contains('historico-aberto')) fecharPainelHistorico();
        for (const [key, atual] of [['modoRapido', !ativo], ['modoImportacao', ativo]]) {
            const link = document.getElementById(key);
            if (atual) link.setAttribute('aria-current', 'page');
            else link.removeAttribute('aria-current');
        }
    }
    function criar(tag, pai, texto, classe) {
        const no = document.createElement(tag);
        if (texto != null) no.textContent = texto;
        if (classe) no.className = classe;
        pai.append(no);
        return no;
    }
    function entrada(pai, nome, titulo, valor, texto = false) {
        const input = criar('input', pai);
        input.name = nome;
        input.setAttribute('aria-label', titulo);
        if (!texto) input.inputMode = 'decimal';
        input.value = texto ? (valor ?? '') : numero(valor);
        return input;
    }
    for (const [destino, lista] of [['Campos', campos], ['Extras', extras]]) {
        for (const [chave, titulo] of Object.entries(lista)) {
            const campo = criar('label', id(destino), titulo);
            if (['interestadual', 'interna'].includes(chave)) campo.className = 'lote-mva';
            entrada(campo, chave, titulo);
        }
    }
    function ler(input, opcional = false, focar = true) {
        const valor = input.value.trim();
        if (!valor && opcional) return null;
        const valido = /^(?:\d+(?:[.,]\d+)?|\d{1,3}(?:\.\d{3})+,\d+)$/.test(valor);
        if (!valido) {
            const grupo = input.closest('details');
            if (focar && grupo) grupo.open = true;
            if (focar) input.focus();
            throw new Error('Confira o campo “' + input.getAttribute('aria-label') + '”.');
        }
        return Number(valor.includes(',') ? valor.replaceAll('.', '').replace(',', '.') : valor);
    }
    function avisar(texto, erro = false) {
        id('Status').textContent = texto;
        id('Status').classList.toggle('erro', erro);
    }
    function avisos(destino, lista) {
        destino.replaceChildren();
        if (!lista?.length) return;
        if (integrado && destino === id('Avisos')) criar('strong', destino, 'Dados iniciais do pedido, antes dos ajustes');
        const ul = criar('ul', destino);
        for (const texto of lista) criar('li', ul, texto);
    }
    function invalidar() {
        if (resultado) {
            avisar('O lote mudou. Calcule novamente.');
            vinculo?.aoEditar();
        }
        resultado = null;
        id('Resultado').hidden = true;
    }
    function colunasST() {
        raiz.classList.toggle('com-st', id('ST').value !== 'sem');
        raiz.classList.toggle('com-mva', id('ST').value.startsWith('mva'));
    }
    function contagem() {
        const qtd = corpo('Itens').rows.length;
        id('Contagem').textContent = 'Produtos (' + qtd + ')';
        id('Adicionar').disabled = qtd >= 500;
    }
    function incluir(item = {}) {
        const tr = corpo('Itens').insertRow();
        if (item.referencia) referencias.set(tr, { quantidade: item.quantidade, ...item.referencia });
        for (const [chave, titulo] of Object.entries(colunas)) {
            const td = tr.insertCell();
            if (chave === 'st') td.className = 'lote-st';
            if (['mva', 'base_st', 'base_propria'].includes(chave)) td.className = 'lote-mva';
            const input = entrada(td, chave, titulo, item[chave], ['sku', 'ncm'].includes(chave));
            if (chave === 'sku') {
                input.maxLength = 80;
                input.readOnly = integrado || !!item.referencia;
            }
            if (chave === 'ncm') input.maxLength = 10;
        }
        if (integrado) return tr;
        const remover = criar('button', tr.insertCell(), 'Remover');
        remover.type = 'button';
        remover.onclick = () => {
            tr.remove();
            if (!corpo('Itens').rows.length) incluir();
            alterouItens();
            contagem();
        };
        return tr;
    }
    function ncms(focar = true) {
        return [...corpo('Itens').rows].map((tr, idx) => {
            const input = tr.querySelector('[name=ncm]');
            const codigo = input.value.trim();
            if (!/^(?:\d{8}|\d{4}\.\d{2}\.\d{2})$/.test(codigo)) {
                if (focar) input.focus();
                throw new Error('Informe os 8 dígitos do NCM na linha ' + (idx + 1) + '.');
            }
            return codigo.replaceAll('.', '');
        });
    }
    function alterouItens() {
        invalidar();
        id('Tarifas').hidden = true;
        corpo('Tarifas').replaceChildren();
        const existentes = new Set([...corpo('Itens').querySelectorAll('[name=ncm]')].map(
            i => i.value.trim().replaceAll('.', '')
        ));
        for (const codigo of ajustes.keys()) if (!existentes.has(codigo)) ajustes.delete(codigo);
    }
    function coletarItens(focar = true) {
        const codigos = ncms(focar);
        return [...corpo('Itens').rows].map((tr, idx) => {
            const sku = tr.querySelector('[name=sku]').value.trim();
            if (!sku) throw new Error('Informe o SKU na linha ' + (idx + 1) + '.');
            const item = { sku, ncm: codigos[idx], referencia: referencias.get(tr) };
            for (const input of tr.querySelectorAll('[inputmode=decimal]')) {
                item[input.name] = ler(input, ['st', 'mva', 'base_st', 'base_propria'].includes(input.name), focar);
            }
            return item;
        });
    }
    function sugerirDespesas(itens, focar = true) {
        const campo = nome => id('Campos').querySelector('[name="' + nome + '"]');
        const sugestoes = window.JKImportacoesCenarioNcm.recalcular({
            despesas: vinculo.despesas,
            itens, cambio_pago: ler(campo('cambio_pago'), false, focar), frete_usd: ler(campo('frete_usd'), false, focar)
        });
        for (const [chave, valor] of Object.entries(sugestoes)) {
            if (!personalizados.has(chave)) campo(chave).value = numero(valor);
        }
    }
    function dados() {
        const itens = coletarItens();
        if (integrado) sugerirDespesas(itens);
        const parametros = { modo_st: id('ST').value };
        for (const input of id('Edicao').querySelectorAll('.lote-campos input')) {
            parametros[input.name] = ler(input, input.name === 'ptax');
        }
        const manuais = {};
        for (const codigo of new Set(itens.map(item => item.ncm))) {
            const ajuste = ajustes.get(codigo);
            if (!ajuste) continue;
            const valores = {};
            for (const nome of Object.keys(nomes)) {
                const valor = ajuste[nome];
                if (nome === 'icms' && (valor === '' || valor == null)) continue;
                if (valor === '' || valor == null || !Number.isFinite(Number(valor))) {
                    throw new Error('Complete as alíquotas em Revisar NCM para ' + codigo + '.');
                }
                valores[nome] = Number(valor);
            }
            manuais[codigo] = valores;
        }
        return { itens, parametros, ajustes: manuais };
    }
    async function api(rota, dados, arquivo = false) {
        const atual = sessao;
        if (integrado && !vinculo?.vigente()) throw new Error('A lista mudou. Abra a simulação novamente.');
        const tipo = arquivo ? 'application/octet-stream' : 'application/json';
        const r = await fetch('/api/simulador/importacao/' + rota, {
            method: 'POST', headers: { ...obterAuthHeaders(), 'Content-Type': tipo },
            signal: AbortSignal.timeout(30000),
            body: arquivo ? dados : JSON.stringify(dados)
        });
        const json = await r.json();
        if (atual !== sessao || (integrado && !vinculo?.vigente())) {
            throw new Error('A lista mudou durante o cálculo. Simule novamente.');
        }
        if (!r.ok) {
            const erro = json.detail;
            if (Array.isArray(erro)) {
                const { loc, msg } = erro[0];
                if (msg.startsWith('Value error, ')) throw new Error(msg.substring(13));
                const nome = loc.at(-1);
                const linha = loc[1] === 'itens' ? ' na linha ' + (loc[2] + 1) : '';
                throw new Error('Confira ' + (colunas[nome] || campos[nome] || extras[nome] || nomes[nome] || nome) + linha + '.');
            }
            throw new Error(erro || 'Não foi possível processar o lote.');
        }
        return json;
    }
    async function executar(acao) {
        if (ocupado) return;
        const atual = sessao;
        ocupado = true;
        id('Edicao').disabled = id('Novo').disabled = id('Abrir').disabled = true;
        avisar('Processando o lote…');
        try { await acao(); }
        catch (e) {
            if (atual === sessao) {
                const msg = e.name === 'TimeoutError' ? 'Tempo esgotado. Tente novamente.' : e.message;
                avisar(msg, true);
                vinculo?.aoErro(msg);
            }
        }
        finally {
            if (atual === sessao) {
                ocupado = false;
                id('Edicao').disabled = id('Novo').disabled = id('Abrir').disabled = false;
            }
        }
    }
    function carregar(cenario = {}) {
        personalizados.clear();
        const parametros = { ...padrao, ...cenario.parametros };
        origem = { avisos: cenario.avisos || [], tributos_planilha: cenario.tributos_planilha };
        ajustes = new Map(Object.entries(cenario.ajustes || {}));
        invalidar();
        id('Tarifas').hidden = true;
        corpo('Tarifas').replaceChildren();
        corpo('Custos').replaceChildren();
        id('ST').value = parametros.modo_st;
        id('Opcionais').open = parametros.modo_st !== 'sem' || !!parametros.segundo_percentual;
        id('Campos').closest('details').open = true;
        colunasST();
        for (const input of id('Edicao').querySelectorAll('.lote-campos input')) {
            input.value = numero(parametros[input.name]);
        }
        corpo('Itens').replaceChildren();
        for (const item of cenario.itens || [{}]) incluir(item);
        contagem();
        avisos(id('Avisos'), origem.avisos);
        avisar(cenario.itens ? 'Lote aberto. Confira os parâmetros antes de calcular.' : '');
    }
    async function abrir(arquivo) {
        if (arquivo.size > 5 * 1024 * 1024) throw new Error('O limite é de 5 MB.');
        if (/\.xlsx$/i.test(arquivo.name)) {
            const lote = await api('planilha', arquivo, true);
            carregar(lote);
            avisar('Informe o frete e o seguro fiscais em US$, o ICMS e a parcela aduaneira em reais.');
        } else {
            const lote = JSON.parse(await arquivo.text());
            if (lote?.versao !== 1 || !Array.isArray(lote.itens) || !lote.itens.length || lote.itens.length > 500
                || lote.itens.some(i => !i?.sku || !i.ncm) || !lote.parametros
                || !Array.isArray(lote.avisos || [])) throw new Error('Cenário de importação inválido.');
            carregar(lote);
        }
    }
    function salvar() {
        try {
            const json = JSON.stringify({ versao: 1, ...origem, ...dados() }, null, 2);
            const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = 'cenario-importacao.json';
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            avisar('Cenário salvo em arquivo.');
        } catch (e) { avisar(e.message, true); }
    }
    async function revisar(restaurar = false) {
        const lista = [...new Set(ncms())].sort();
        const taxas = await api('tarifas', { ncms: lista });
        if (restaurar) {
            ajustes.clear();
            invalidar();
        }
        const tbody = corpo('Tarifas');
        tbody.replaceChildren();
        for (const codigo of lista) {
            const tr = tbody.insertRow();
            tr.insertCell().textContent = codigo;
            const original = taxas[codigo];
            const atual = ajustes.get(codigo) || original || {};
            const nota = document.createElement('td');
            nota.className = 'lote-nota';
            function mostrarFonte() {
                const rotulo = ajustes.has(codigo) ? 'Ajuste manual' : original?.fonte || 'Preenchimento necessário';
                nota.textContent = [rotulo, original?.observacao].filter(Boolean).join(' · ');
            }
            for (const [nome, titulo] of Object.entries(nomes)) {
                const input = entrada(tr.insertCell(), nome, titulo + ' de ' + codigo, atual[nome]);
                if (nome === 'icms') input.placeholder = 'Lote';
                input.oninput = () => {
                    const valores = {};
                    for (const campo of tr.querySelectorAll('input')) {
                        const v = campo.value.trim();
                        valores[campo.name] = !v ? '' : /^\d+([.,]\d+)?$/.test(v) ? Number(v.replace(',', '.')) : NaN;
                    }
                    ajustes.set(codigo, valores);
                    mostrarFonte();
                };
            }
            tr.append(nota);
            mostrarFonte();
        }
        id('Tarifas').hidden = false;
        id('Tarifas').scrollIntoView({block: 'nearest'});
        avisar((lista.length === 1 ? '1 NCM.' : lista.length + ' NCM distintos.') + ' Ajuste apenas as exceções do lote.');
    }

    function metricas(destino, pares) {
        destino.replaceChildren();
        for (const [titulo, valor] of pares) {
            const bloco = criar('div', destino, titulo);
            criar('strong', bloco, valor);
        }
    }
    function resumo(lote) {
        const t = lote.totais;
        const totais = [
            [lote.parcial ? 'Custo estimado · parcial' : 'Custo estimado', brl(t.total)],
            ['Tributos e Siscomex', brl(t.tributos)],
            ['ICMS-ST', brl(t.st)],
            ['Custo da planilha', brl(t.planilha)],
            ['Diferença do lote', brl(t.diferenca)]
        ];
        if (integrado) totais.splice(3, 2, ['Mercadoria', brl(t.mercadoria)], ['Despesas', brl(t.logistica + t.outras)]);
        metricas(id('Totais'), totais);
        const itens = id('Composicao');
        itens.replaceChildren();
        metricas(criar('div', itens, null, 'lote-memoria'), [
            ['Quantidade', numero(t.quantidade)], ['Volume (m³)', numero(t.volume_m3)],
            ['FOB (US$)', numero(t.fob_usd, 4)], ['Mercadoria', brl(t.mercadoria)],
            ['Logística', brl(t.logistica)], ['Outras despesas', brl(t.outras)],
            ['Segundo pagamento', brl(t.segundo)], ['Valor aduaneiro', brl(t.va)]
        ]);
        const tabela = criar('table', criar('div', itens, null, 'lote-rolagem'));
        const cab = tabela.createTHead().insertRow();
        for (const texto of ['Tributo', 'Simulador', 'Planilha', 'Diferença']) criar('th', cab, texto);
        const tb = tabela.createTBody();
        const somaOriginal = Object.values(origem.tributos_planilha || {}).reduce((a, b) => a + Number(b), 0);
        for (const [chave, titulo] of Object.entries({ ...nomes, siscomex: 'Siscomex', tributos: 'Total' })) {
            const ref = chave === 'tributos' ? t.tributos_planilha :
                Math.abs(somaOriginal - t.tributos_planilha) < .005 ? origem.tributos_planilha?.[chave] : null;
            const tr = tb.insertRow();
            for (const v of [titulo, brl(t[chave]), brl(ref), brl(ref == null ? null : t[chave] - ref)]) {
                tr.insertCell().textContent = v;
            }
        }
        const lista = [...lote.avisos];
        const excecoes = new Set(lote.itens.filter(i => i.tarifa.observacao).map(i => i.ncm));
        if (excecoes.size) lista.push('Confira as exceções de ' + excecoes.size + ' NCM em “Revisar NCM”.');
        avisos(id('Alertas'), lista);
    }
    function detalhe(td, item) {
        const t = item.tarifa;
        const texto = [t.fonte, t.observacao, item.comparacao?.status].filter(x => x && x !== 'OK').join(' · ');
        criar('strong', td, texto);
        const pares = [
            ['Mercadoria', brl(item.mercadoria)], ['Logística', brl(item.logistica)],
            ['Outras despesas', brl(item.outras)], ['Frete fiscal', brl(item.frete_fiscal)],
            ['Seguro fiscal', brl(item.seguro_fiscal)], ['Valor aduaneiro', brl(item.va)],
            ['Base do IPI', brl(item.base_ipi)], ['Base do ICMS', brl(item.base_icms)]
        ];
        for (const [k, titulo] of Object.entries(nomes)) {
            pares.push([titulo + ' · ' + numero(t[k]) + '%', brl(item[k])]);
        }
        pares.push(['Siscomex', brl(item.siscomex)], ['ST · ' + item.origem_st, brl(item.st)],
            ['Segundo pagamento', brl(item.segundo)], ['Sem ST e adicional / un.', brl(item.sem_st)]);
        if (item.mva_aplicada != null) pares.push(['MVA aplicada', numero(item.mva_aplicada, 6) + '%']);
        if (item.comparacao) pares.push(['Tributos na planilha', brl(item.comparacao.tributos)],
            ['Diferença de tributos', brl(item.comparacao.delta_tributos)]);
        metricas(criar('div', td, null, 'lote-memoria'), pares);
    }
    function listar() {
        if (!resultado) return;
        const filtro = id('Busca').value.toLowerCase().trim();
        const tbody = corpo('Custos');
        tbody.replaceChildren();
        for (const item of resultado.itens) {
            if (!item.sku.toLowerCase().includes(filtro) && !item.ncm.includes(filtro.replaceAll('.', ''))) continue;
            const tr = tbody.insertRow();
            const botao = criar('button', tr.insertCell(), item.sku);
            botao.type = 'button';
            botao.setAttribute('aria-expanded', 'false');
            if (item.parcial) criar('span', botao.parentElement, ' Parcial', 'lote-aviso');
            else if (item.comparacao?.status && item.comparacao.status !== 'OK') {
                criar('span', botao.parentElement, ' ' + item.comparacao.status, 'lote-aviso');
            }
            const valores = [item.ncm, item.quantidade, brl(item.tributos), brl(item.st), brl(item.total), brl(item.unitario)];
            if (!integrado) valores.push(brl(item.comparacao?.unitario), brl(item.comparacao?.delta_unitario));
            for (const texto of valores) {
                tr.insertCell().textContent = texto;
            }
            tr.cells[6].className = 'lote-preco';
            let extra;
            botao.onclick = () => {
                if (!extra) {
                    extra = tbody.insertRow(tr.sectionRowIndex + 1);
                    const td = extra.insertCell();
                    td.colSpan = tr.cells.length;
                    td.className = 'lote-detalhe';
                    detalhe(td, item);
                } else extra.hidden = !extra.hidden;
                botao.setAttribute('aria-expanded', String(!extra.hidden));
            };
        }
        if (!tbody.rows.length) {
            const td = tbody.insertRow().insertCell();
            td.colSpan = 9;
            td.className = 'lote-vazio';
            td.textContent = 'Nenhum SKU encontrado.';
        }
    }
    function calcular() {
        return executar(async () => {
            const lote = dados();
            resultado = await api('calcular', lote);
            vinculo?.aoResultado(resultado, lote);
            resumo(resultado);
            id('Busca').value = '';
            listar();
            avisar(resultado.itens.length + ' produtos calculados.');
            id('Resultado').hidden = false;
            if (!integrado || raiz.closest('dialog').open) {
                id('Resultado').focus({ preventScroll: true });
                id('Resultado').scrollIntoView({block: 'start'});
            }
        });
    }
    id('Form').onsubmit = ev => {
        ev.preventDefault();
        calcular();
    };
    id('Form').addEventListener('input', ev => {
        invalidar();
        if (ev.target.closest('#loteCampos')) personalizados.add(ev.target.name);
        if (ev.target.name === 'ncm') alterouItens();
    });
    id('ST').onchange = colunasST;
    id('Novo').onclick = () => carregar();
    id('Abrir').onclick = () => id('Arquivo').click();
    id('Arquivo').onchange = ev => {
        const arquivo = ev.target.files[0];
        ev.target.value = '';
        if (arquivo) executar(() => abrir(arquivo));
    };
    id('Salvar').onclick = salvar;
    id('Busca').oninput = listar;
    id('Adicionar').onclick = () => {
        const linha = incluir();
        alterouItens();
        contagem();
        linha.querySelector('input').focus();
    };
    id('Revisar').onclick = () => executar(() => revisar());
    id('Restaurar').onclick = () => executar(() => revisar(true));
    if (integrado) {
        id('Novo').hidden = id('Abrir').hidden = id('Adicionar').hidden = true;
        id('Itens').querySelector('th:last-child').remove();
        for (const th of id('Custos').querySelectorAll('th:nth-child(n+8)')) th.remove();
        raiz.querySelector('.lote-barra p').textContent =
            'As alterações aqui valem só para a simulação. O cálculo sugere as despesas a partir do lote e preserva os valores ajustados.';
        id('Campos').addEventListener('input', ev => {
            if (!['cambio_pago', 'frete_usd'].includes(ev.target.name) || !ev.target.value.trim()) return;
            // Atualizar antes da troca de foco preserva a seleção do próximo campo editável.
            try { sugerirDespesas(coletarItens(false), false); } catch (_) { /* A validação completa ocorre ao calcular. */ }
        });
        window.JKSimuladorImportacao = {
            iniciar(cenario, eventos) {
                vinculo = eventos;
                carregar(cenario);
                avisar('Confira os parâmetros do pedido. Os ajustes são temporários.');
            },
            calcular,
            exibirSku(sku) {
                if (!resultado) return;
                id('Busca').value = sku;
                listar();
                const alvo = [...corpo('Custos').querySelectorAll('button')].find(b => b.textContent === sku);
                alvo?.click();
                id('Resultado').scrollIntoView({block: 'start'});
            },
            limpar() {
                ++sessao;
                vinculo = null;
                ocupado = id('Edicao').disabled = false;
                carregar();
                id('Busca').value = '';
                for (const k of ['Totais', 'Alertas', 'Composicao']) id(k).replaceChildren();
            }
        };
        return;
    }
    window.addEventListener('hashchange', modo);
    carregar();
    modo();
})();
