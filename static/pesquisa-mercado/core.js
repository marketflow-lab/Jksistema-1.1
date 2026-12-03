(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.PesquisaMercadoCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const ML_ITEM_RE = /\bMLB-?(\d{7,})\b/i;
    const ML_HOST_RE = /(^|\.)mercadolivre\.com\.br$/i;

    function texto(valor) {
        return String(valor == null ? '' : valor).replace(/\s+/g, ' ').trim();
    }

    function nomeVendedorParaExibicao(item) {
        const nome = texto(item && (item.vendedor || item.nome));
        const normalizado = nome.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const generico = !nome || /^(?:id:)?[\d\s.,_-]+$/.test(normalizado)
            || /^(?:nome pendente|vendedor (?:nao identificado|desconhecido))\b/.test(normalizado)
            || /^(?:loja(?: oficial)?|vendedor|seller|todos os (?:produtos|anuncios)|comprar|saiba mais)$/.test(normalizado)
            || /^(?:ir para|ver|veja|visitar|acessar|conhecer)(?: a| o)? (?:loja(?: oficial)?|perfil(?: do vendedor)?|vendedor)$/.test(normalizado)
            || /^(?:ver|veja) (?:todos os |mais )?(?:produtos|anuncios)$/.test(normalizado);
        if (!generico) return nome;
        const key = texto(item && item.seller_key);
        const id = texto(item && item.seller_id) || (/^id:\d+$/.test(key) ? key.slice(3) : '')
            || (/^\d+$/.test(texto(item && item.id)) ? texto(item.id) : '');
        return 'Nome pendente' + (id ? ' — vendedor ' + id : '');
    }

    function normalizarIdentidade(valor) {
        return texto(valor)
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]+/gi, '')
            .toLowerCase();
    }

    function extrairMlb(valor) {
        const match = texto(valor).match(ML_ITEM_RE);
        return match ? `MLB${match[1]}` : '';
    }

    function normalizarUrlMercadoLivre(valor, base) {
        const raw = texto(valor);
        if (!raw) return '';
        try {
            const url = new URL(raw, base || 'https://www.mercadolivre.com.br/');
            if (!/^https?:$/i.test(url.protocol) || !ML_HOST_RE.test(url.hostname)) return '';
            url.hash = '';
            return url.href;
        } catch (_err) {
            return '';
        }
    }

    function normalizarEntradaVendedor(valor) {
        const raw = texto(valor);
        if (!raw) throw new Error('Informe o link do perfil, o ID ou o apelido do vendedor.');

        if (/^https?:\/\//i.test(raw)) {
            const url = normalizarUrlMercadoLivre(raw);
            if (!url) throw new Error('Use um link do Mercado Livre Brasil.');
            return url;
        }

        if (/^\d{5,}$/.test(raw)) {
            return `https://lista.mercadolivre.com.br/_CustId_${raw}`;
        }

        const apelido = raw.replace(/^@/, '').trim();
        if (!/^[\p{L}\p{N}._-]{2,80}$/u.test(apelido)) {
            throw new Error('Apelido de vendedor invalido. Cole o link completo do perfil.');
        }
        return `https://www.mercadolivre.com.br/perfil/${encodeURIComponent(apelido)}`;
    }

    function numeroPtBr(valor) {
        let raw = texto(valor).replace(/\s/g, '').replace(/\+/g, '');
        if (!raw) return null;
        raw = raw.replace(/[^\d.,-]/g, '');
        if (!raw || raw === '-') return null;

        const comma = raw.lastIndexOf(',');
        const dot = raw.lastIndexOf('.');
        if (comma >= 0 && dot >= 0) {
            if (comma > dot) raw = raw.replace(/\./g, '').replace(',', '.');
            else raw = raw.replace(/,/g, '');
        } else if (comma >= 0) {
            const decimals = raw.length - comma - 1;
            raw = decimals > 0 && decimals <= 2 ? raw.replace(',', '.') : raw.replace(/,/g, '');
        } else if (dot >= 0) {
            const partes = raw.split('.');
            if (partes.length > 2 || (partes.length === 2 && partes[1].length === 3)) raw = partes.join('');
        }

        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : null;
    }

    function normalizarNumeroVendas(valor) {
        if (valor == null || valor === '') return null;
        if (typeof valor === 'number') return Number.isFinite(valor) && valor >= 0 ? Math.round(valor) : null;

        const raw = texto(valor).toLowerCase();
        if (!raw || /nao\s+informad|n[aã]o\s+encontrad|indispon[ií]vel/.test(raw)) return null;
        const match = raw.match(/(?:\+\s*)?(\d[\d.,]*)(?:\s*)(mil|k|mi|milh(?:ao|oes|ão|ões))?/i);
        if (!match) return null;
        const base = numeroPtBr(match[1]);
        if (!Number.isFinite(base) || base < 0) return null;

        const sufixo = texto(match[2]).toLowerCase();
        const multiplicador = /^(mil|k)$/.test(sufixo)
            ? 1000
            : /^(mi|milh)/.test(sufixo) ? 1000000 : 1;
        return Math.max(0, Math.round(base * multiplicador));
    }

    function identidadePerfil(url) {
        const normalizada = normalizarUrlMercadoLivre(url);
        if (!normalizada) return '';
        try {
            const parsed = new URL(normalizada);
            const cust = parsed.pathname.match(/_CustId_(\d+)/i) || parsed.search.match(/[?&](?:seller_id|custid)=(\d+)/i);
            if (cust) return `id:${cust[1]}`;
            const perfil = parsed.pathname.match(/\/perfil\/([^/?#]+)/i);
            if (perfil) return `nick:${normalizarIdentidade(decodeURIComponent(perfil[1]))}`;
        } catch (_err) {}
        return '';
    }

    function vendedorConfere(alvo, detalhe) {
        const alvoUrl = identidadePerfil(alvo && (alvo.perfilUrl || alvo.url));
        const detalheUrl = identidadePerfil(detalhe && detalhe.perfilUrl);
        if (alvoUrl && detalheUrl && alvoUrl.split(':')[0] === detalheUrl.split(':')[0]) return alvoUrl === detalheUrl;

        const alvoNome = normalizarIdentidade(alvo && (alvo.vendedor || alvo.nome));
        const detalheNome = normalizarIdentidade(detalhe && detalhe.vendedor);
        if (alvoNome && detalheNome) return alvoNome === detalheNome;
        return null;
    }

    function normalizarAnuncio(item) {
        const origem = item && typeof item === 'object' ? item : {};
        const url = normalizarUrlMercadoLivre(origem.url || origem.permalink || origem.link);
        const id = extrairMlb(origem.id || origem.itemId || origem.mlb || url);
        const vendas = normalizarNumeroVendas(origem.vendas != null ? origem.vendas : origem.soldQuantity);
        return {
            id,
            url,
            titulo: texto(origem.titulo || origem.title),
            preco: texto(origem.preco || origem.price),
            imagem: texto(origem.imagem || origem.image),
            vendas,
            vendasFonte: texto(origem.vendasFonte || origem.salesSource || (vendas != null ? 'card_perfil' : '')),
            vendedor: texto(origem.vendedor || origem.sellerName),
            perfilUrl: normalizarUrlMercadoLivre(origem.perfilUrl || origem.sellerUrl),
            status: texto(origem.status),
            erro: texto(origem.erro || origem.error)
        };
    }

    function chaveAnuncio(item, indice) {
        if (item.id) return item.id;
        if (item.url) {
            try {
                const url = new URL(item.url);
                url.search = '';
                url.hash = '';
                return url.href.toLowerCase();
            } catch (_err) {}
        }
        return `sem-chave-${indice}`;
    }

    function consolidarAnuncios(itens) {
        const mapa = new Map();
        (Array.isArray(itens) ? itens : []).forEach((raw, indice) => {
            const item = normalizarAnuncio(raw);
            if (!item.url && !item.id) return;
            const chave = chaveAnuncio(item, indice);
            const atual = mapa.get(chave);
            if (!atual) {
                mapa.set(chave, item);
                return;
            }
            const vendas = item.vendas != null && (atual.vendas == null || item.vendas > atual.vendas) ? item.vendas : atual.vendas;
            mapa.set(chave, {
                ...atual,
                ...item,
                id: atual.id || item.id,
                url: atual.url || item.url,
                titulo: item.titulo || atual.titulo,
                preco: item.preco || atual.preco,
                imagem: item.imagem || atual.imagem,
                vendas,
                vendasFonte: vendas === item.vendas && item.vendasFonte ? item.vendasFonte : atual.vendasFonte,
                vendedor: item.vendedor || atual.vendedor,
                perfilUrl: item.perfilUrl || atual.perfilUrl,
                erro: item.erro || atual.erro
            });
        });
        return Array.from(mapa.values());
    }

    function aplicarDetalhe(anuncioRaw, detalheRaw, vendedorAlvo) {
        const anuncio = normalizarAnuncio(anuncioRaw);
        const detalhe = normalizarAnuncio(detalheRaw);
        const confere = vendedorConfere(vendedorAlvo || anuncio, detalhe);
        const divergente = confere === false;
        const detalheTemVendas = detalhe.vendas != null && !divergente;
        const vendas = detalheTemVendas ? detalhe.vendas : anuncio.vendas;
        return {
            ...anuncio,
            id: anuncio.id || detalhe.id,
            url: anuncio.url || detalhe.url,
            titulo: detalhe.titulo || anuncio.titulo,
            preco: detalhe.preco || anuncio.preco,
            imagem: detalhe.imagem || anuncio.imagem,
            vendas,
            vendasFonte: detalheTemVendas ? (detalhe.vendasFonte || 'pagina_anuncio') : anuncio.vendasFonte,
            vendedor: detalhe.vendedor || anuncio.vendedor,
            perfilUrl: detalhe.perfilUrl || anuncio.perfilUrl,
            status: divergente ? 'vendedor_divergente' : (vendas == null ? 'sem_vendas' : 'analisado'),
            erro: divergente
                ? 'A pagina abriu com outro vendedor; a venda exibida nela nao foi atribuida ao perfil pesquisado.'
                : (detalhe.erro || anuncio.erro)
        };
    }

    function filtrarMaisVendidos(itens, opcoes) {
        const cfg = opcoes && typeof opcoes === 'object' ? opcoes : {};
        const minimo = Math.max(0, normalizarNumeroVendas(cfg.minimo) || 0);
        const limiteRaw = Number(cfg.limite);
        const limite = Number.isFinite(limiteRaw) && limiteRaw > 0 ? Math.floor(limiteRaw) : 0;
        const busca = normalizarIdentidade(cfg.busca || '');

        const ordenados = consolidarAnuncios(itens)
            .filter(item => item.vendas != null && item.vendas >= minimo)
            .filter(item => !busca || normalizarIdentidade(`${item.id} ${item.titulo} ${item.vendedor}`).includes(busca))
            .sort((a, b) => {
                if (b.vendas !== a.vendas) return b.vendas - a.vendas;
                return a.titulo.localeCompare(b.titulo, 'pt-BR');
            });
        return limite ? ordenados.slice(0, limite) : ordenados;
    }

    const motivosCategoria = { category_link_missing: 'Link da categoria não localizado.', category_link_ambiguous: 'Mais de um link corresponde à categoria.',
            category_filters_unavailable: 'Os filtros de categorias não ficaram disponíveis.', category_scope_mismatch: 'A página aberta não corresponde ao escopo escolhido.',
            category_not_found: 'Categoria não encontrada.', category_load_timeout: 'O carregamento da categoria excedeu o tempo limite.',
            category_read_failed: 'Não foi possível ler a categoria.', category_pagination_failed: 'Não foi possível consultar a próxima página da categoria.',
            category_access_denied: 'O Mercado Livre bloqueou o acesso à categoria.',
            category_mismatch: 'A página aberta não corresponde à categoria.', category_unavailable: 'Categoria indisponível.',
            navigation_timeout: 'O carregamento da categoria excedeu o tempo limite.', timeout: 'O carregamento da categoria excedeu o tempo limite.',
            login_required: 'Login necessário no Mercado Livre.', waiting_login: 'Login necessário no Mercado Livre.',
            blocked: 'O Mercado Livre bloqueou o acesso à página.', ancestor_unavailable: 'Uma categoria anterior do caminho ficou indisponível.',
            listing_unrecognized: 'A listagem não pôde ser confirmada.', legacy_unknown: 'Motivo anterior desconhecido.' };

    function descreverFalhaCategoria(item) {
        const code = item && typeof item === 'object' && (item.code || item.reasonCode || item.motivo);
        const known = Object.hasOwn(motivosCategoria, code);
        let reason = known ? motivosCategoria[code] : motivosCategoria.legacy_unknown;
        const stage = { category: 'Leitura da categoria.', navigation: 'Navegação entre categorias.', pagination: 'Paginação dos resultados.' };
        const outcome = { timeout: 'A busca alternativa atingiu o tempo limite.', ambiguous: 'A busca alternativa encontrou mais de um caminho possível.',
            unconfirmed: 'A busca alternativa não confirmou outro caminho.', candidate: 'A busca alternativa encontrou um caminho, mas a listagem não pôde ser confirmada.' };
        const dependency = item?.dependency_key;
        if (item?.stage === 'navigation' && /^MLB\d+$/.test(dependency || '') && item.key && dependency !== item.key) {
            const name = typeof item.dependency_name === 'string' ? texto(item.dependency_name).slice(0, 400) : '';
            const ancestor = name ? `${name} (${dependency})` : dependency;
            reason = code === 'category_link_missing' ? `Durante a navegação, o JK não confirmou o link da categoria anterior ${ancestor}.`
                : `A navegação parou na categoria anterior ${ancestor}. ${reason}`;
        } else if (known && code !== 'legacy_unknown' && Object.hasOwn(stage, item?.stage)) {
            reason = stage[item.stage] + ' ' + reason;
        }
        return Object.hasOwn(outcome, item?.discovery_outcome) ? reason + ' ' + outcome[item.discovery_outcome] : reason;
    }

    function descreverFalhaInicialCategoria(falha, categoria) {
        if (!falha || typeof falha.code !== 'string' || typeof falha.categoryKey !== 'string' || !/^MLB[0-9]+$/.test(falha.categoryKey)
            || falha.categoryKey !== categoria?.key) return '';
        if (Object.hasOwn(falha, 'status') && (!Number.isInteger(falha.status) || falha.status < 400 || falha.status > 599)) return '';
        const http = { marketplace_http_403: 'O Mercado Livre retornou HTTP 403 ao abrir a categoria.',
            marketplace_http_429: 'O Mercado Livre retornou HTTP 429 ao abrir a categoria.' };
        let motivo = http[falha.code];
        if (Object.hasOwn(http, falha.code)) {
            if (!Number.isInteger(falha.status) || falha.code !== `marketplace_http_${falha.status}`) return '';
        } else {
            if (!falha.code.startsWith('category_') || !Object.hasOwn(motivosCategoria, falha.code)) return '';
            const dependencia = typeof falha.dependencyKey === 'string' && /^MLB[0-9]+$/.test(falha.dependencyKey) && falha.dependencyKey !== falha.categoryKey;
            motivo = descreverFalhaCategoria({ code: falha.code, key: falha.categoryKey, dependency_key: falha.dependencyKey, stage: dependencia ? 'navigation' : undefined });
            if (falha.status) motivo += ` Resposta HTTP ${falha.status}.`;
        }
        const nome = texto(categoria.nome);
        return `Primeira tentativa em ${nome ? `${nome} (${falha.categoryKey})` : falha.categoryKey}. ${motivo}`;
    }

    function descreverPausaHttp(status, etapa, pagina) {
        if (status !== 403 && status !== 429) return '';
        const etapas = { category: 'na categoria', seller: 'na página do vendedor', product: 'no anúncio', pagination: 'na paginação' };
        let local = Object.hasOwn(etapas, etapa) ? etapas[etapa] : 'durante a pesquisa';
        if (pagina === 'categoryIndex') local = 'no índice de categorias';
        if (pagina === 'home' && etapa === 'category') local = 'na página inicial enquanto procurava a categoria';
        return `O Mercado Livre retornou HTTP ${status} ${local}.`;
    }

    return {
        aplicarDetalhe,
        descreverFalhaCategoria,
        descreverFalhaInicialCategoria,
        descreverPausaHttp,
        consolidarAnuncios,
        extrairMlb,
        filtrarMaisVendidos,
        identidadePerfil,
        normalizarAnuncio,
        nomeVendedorParaExibicao,
        normalizarEntradaVendedor,
        normalizarIdentidade,
        normalizarNumeroVendas,
        normalizarUrlMercadoLivre,
        texto,
        vendedorConfere
    };
});
