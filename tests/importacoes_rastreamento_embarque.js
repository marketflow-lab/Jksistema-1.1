'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const htmlPath = path.join(__dirname, '..', 'static', 'importacoes.html');
const html = fs.readFileSync(htmlPath, 'utf8');

const campos = {
    inputBookingEmbarque: 'numero_booking',
    inputArmadorEmbarque: 'armador',
    inputBlEmbarque: 'numero_bl',
    inputContainerEmbarque: 'numero_container',
    inputNavioEmbarque: 'nome_navio',
    inputViagemEmbarque: 'numero_viagem',
    inputImoEmbarque: 'numero_imo',
    inputMmsiEmbarque: 'numero_mmsi',
    inputPolEmbarque: 'porto_origem',
    inputPodEmbarque: 'porto_destino',
    inputEtdEmbarque: 'etd',
    inputEtaEmbarque: 'eta',
};

for (const [id, propriedade] of Object.entries(campos)) {
    assert(html.includes(`id="${id}"`), `Campo ${id} nao encontrado`);
    assert(
        html.includes(`['${id}', '${propriedade}']`),
        `Campo ${id} nao e restaurado ao editar o embarque`,
    );
    assert(
        html.includes(`${propriedade}: valorCampoEmbarque('${id}')`),
        `Campo ${id} nao e persistido no embarque`,
    );
}

for (const snippet of [
    'async function atualizarPosicaoNavioApi(embarque, botao, mostrarMapa = false)',
    "'/api/importacoes/rastreamento/navio?'",
    'var headers = Object.assign({}, obterAuthHeaders());',
    "document.getElementById('embarquePosicaoApi')",
    'montarPosicaoNavioApiHtml(payload, mostrarMapa, embarque, rota)',
    'Abrir coordenadas no mapa',
]) {
    assert(html.includes(snippet), `Contrato da API AIS ausente: ${snippet}`);
}

const inlineScripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[1])
    .filter((source) => source.trim());
for (const source of inlineScripts) {
    new Function(source);
}

const helpersStart = html.indexOf('function textoRastreamentoEmbarque(valor)');
const helpersEnd = html.indexOf('function renderEmbarques(todasListas)', helpersStart);
assert(helpersStart >= 0 && helpersEnd > helpersStart, 'Helpers de rastreamento nao encontrados');

const opened = [];
const statuses = [];
const alerts = [];
const trackingCalls = [];
const createdElements = [];
let responderConsultaAis = async () => ({ ok: true, json: async () => ({}) });
let responderConsultaRotaAis = async () => ({ ok: true, json: async () => ({ rota: null }) });
let responderProgramacaoYangMing = async () => ({ ok: false });
function fakeElement() {
    const listeners = {};
    return {
        hidden: true,
        isConnected: true,
        innerHTML: '',
        offsetWidth: 520,
        offsetHeight: 420,
        style: {},
        setAttribute() {},
        querySelector() { return null; },
        remove() {},
        addEventListener(type, callback) { listeners[type] = callback; },
        contains() { return false; },
        getBoundingClientRect() { return { left: 100, top: 80, bottom: 112 }; },
        listeners,
    };
}
const fakeDocument = {
    body: { appendChild() {} },
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    createElement() {
        const element = fakeElement();
        createdElements.push(element);
        return element;
    },
    addEventListener() {},
    getElementById: () => null,
    querySelectorAll: () => [],
};
const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    open: (...args) => opened.push(args),
    electronAPI: {
        trackCoscoShipment(payload) {
            trackingCalls.push(payload);
            return new Promise(() => {});
        },
    },
};
const helpersSource = html.slice(helpersStart, helpersEnd);
const makeHelpers = new Function(
    'escaparHtml',
    'setStatus',
    'alert',
    'window',
    'document',
    'fetch',
    'obterAuthHeaders',
    'numero',
    `let detalheEmbarqueAtivo = {};
    const imosIdentificadosPorMmsi = new Map();
    ${helpersSource}
    return {
        atualizarPosicaoNavioApi,
        trocarDetalheEmbarque() { detalheEmbarqueAtivo = {}; },
        identificarArmadorEmbarque,
        obterReferenciaRastreamentoEmbarque,
        criarUrlRastreamentoCarga,
        obterIdentificadorAisEmbarque,
        erroIdentificadorAisEmbarque,
        criarUrlRastreamentoNavioApi,
        abrirRastreamentoCarga,
        consultarPortaisRastreamentoCarga,
        montarRastreamentoCargaPopoverHtml,
        montarPosicaoNavioApiHtml,
        calcularChegadaMapaAis,
        mostrarMapaAis,
        mostrarProgramacaoMapaAis,
        normalizarRotaEstimadaAis,
        pontosParaRotaEstimadaAis,
        montarMetaRastreamentoEmbarqueHtml
    };`,
);
const helpers = makeHelpers(
    (value) => String(value).replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]),
    (message) => statuses.push(message),
    (message) => alerts.push(message),
    fakeWindow,
    fakeDocument,
    (url, ...args) => {
        if (url.startsWith('/api/importacoes/rastreamento/rota?')) return responderConsultaRotaAis(url, ...args);
        if (url.startsWith('/api/importacoes/rastreamento/programacao-yang-ming?')) return responderProgramacaoYangMing(url, ...args);
        return responderConsultaAis(url, ...args);
    },
    () => ({ Authorization: 'Bearer teste' }),
    (value) => String(value),
);

const exemplo = {
    numero_booking: 'COSU6464481560',
    nome_navio: 'CMA CGM IRON',
    numero_viagem: '0BDPBW',
    numero_imo: '9996678',
    numero_mmsi: '249369000',
    porto_origem: 'NINGBO',
    porto_destino: 'SANTOS',
    etd: '04-Sep',
    eta: '08-Oct',
};

assert.deepStrictEqual(
    helpers.identificarArmadorEmbarque(exemplo),
    { codigo: 'cosco', nome: 'COSCO Shipping' },
    'Prefixo COSU deve identificar a COSCO Shipping',
);

const coscoUrl = helpers.criarUrlRastreamentoCarga(exemplo);
assert(coscoUrl.startsWith('https://elines.coscoshipping.com/ebusiness/cargoTracking?'));
assert(coscoUrl.includes('trackingType=BOOKING'));
assert(coscoUrl.includes('number=COSU6464481560'));

const cmaUrl = helpers.criarUrlRastreamentoCarga({
    armador: 'CMA CGM',
    numero_booking: 'BOOKING 123',
});
assert(cmaUrl.startsWith('https://www.cma-cgm.com/ebusiness/tracking?'));
assert(cmaUrl.includes('SearchBy=Booking'));
assert(cmaUrl.includes('Reference=BOOKING%20123'));

const armadorExplicitoUrl = helpers.criarUrlRastreamentoCarga({
    armador: 'MSC',
    numero_booking: 'COSU6464481560',
});
assert.strictEqual(armadorExplicitoUrl, '', 'Um armador sem portal integrado não deve enviar a referência ao Google');
const blSemArmador = { numero_bl: 'SZPM12345678', numero_booking: 'BOOK-FIXTURE' };
assert.strictEqual(helpers.identificarArmadorEmbarque(blSemArmador), null, 'SZPM sozinho não confirma o armador');
assert.strictEqual(helpers.criarUrlRastreamentoCarga(blSemArmador), '');
assert.strictEqual(helpers.identificarArmadorEmbarque({ numero_bl: 'HDMUSZPM12345678' }).codigo, 'hmm');
assert.strictEqual(helpers.identificarArmadorEmbarque({ armador: 'Yang Ming Marine Transport' }).codigo, 'yang-ming');

assert.strictEqual(
    helpers.obterReferenciaRastreamentoEmbarque({
        numero_booking: 'BOOK',
        numero_bl: 'BL',
        numero_container: 'CONT',
    }).valor,
    'BOOK',
    'Booking deve ter prioridade sobre BL e container',
);

assert.strictEqual(
    helpers.criarUrlRastreamentoCarga({ numero_bl: 'COSU123' }).includes('trackingType=BILLOFLADING'),
    true,
    'BL COSU deve abrir o rastreamento oficial da COSCO',
);

assert.deepStrictEqual(
    helpers.obterIdentificadorAisEmbarque(exemplo),
    { tipo: 'imo', valor: '9996678', rotulo: 'IMO' },
);
assert.strictEqual(
    helpers.criarUrlRastreamentoNavioApi(exemplo),
    '/api/importacoes/rastreamento/navio?imo=9996678',
);
assert.strictEqual(helpers.erroIdentificadorAisEmbarque(exemplo), '');
assert(helpers.erroIdentificadorAisEmbarque({ numero_imo: '9996679' }).includes('dígito'));
assert(helpers.erroIdentificadorAisEmbarque({ numero_mmsi: '123' }).includes('9 números'));

assert.strictEqual(helpers.abrirRastreamentoCarga({}), '');
assert(alerts.pop().includes('Booking'));
assert.strictEqual(opened.length, 0, 'Nao deve abrir janela sem referencia de carga');

helpers.abrirRastreamentoCarga(exemplo);
assert.strictEqual(opened.length, 0, 'Clique inicial deve manter o resultado dentro do app');
assert.deepStrictEqual(trackingCalls.pop(), { type: 'BOOKING', reference: 'COSU6464481560' });
assert(statuses.pop().includes('balão'));
assert(createdElements[0].innerHTML.includes('Dados cadastrados no embarque'));
assert(createdElements[0].innerHTML.includes('CMA CGM IRON / 0BDPBW'));
assert(createdElements[0].innerHTML.includes('Abrir portal oficial'));
createdElements[0].listeners.click({
    target: {
        closest() {
            return { getAttribute: (name) => name === 'data-rastreamento-carga-acao' ? 'portal' : 'cosco' };
        },
    },
});
assert.strictEqual(opened.length, 1, 'Portal deve abrir apenas pela acao explicita do usuario');
assert.strictEqual(opened[0][0], coscoUrl);

helpers.abrirRastreamentoCarga({ armador: 'CMA CGM', numero_booking: 'BOOKING-123' });
assert.strictEqual(trackingCalls.length, 0, 'CMA CGM nao deve acionar o leitor exclusivo da COSCO');
assert(createdElements[0].innerHTML.includes('Use o portal oficial da CMA CGM'));
assert(createdElements[0].innerHTML.includes('Abrir portal oficial'));

const popoverHtml = helpers.montarRastreamentoCargaPopoverHtml({
    embarque: exemplo,
    referencia: helpers.obterReferenciaRastreamentoEmbarque(exemplo),
    armador: helpers.identificarArmadorEmbarque(exemplo),
    url: coscoUrl,
    loading: false,
    error: '',
    payload: {
        success: true,
        source: '<COSCO>',
        retrievedAt: '2026-08-26T15:00:00Z',
        requestedReferenceType: 'BILLOFLADING',
        resolvedReferenceType: 'BOOKING',
        fallbackUsed: true,
        tracking: {
            bookingNumber: '6464481560',
            bookingStatus: '<Booking Confirmed>',
            blStatus: 'B/L Not Ready',
            latestStatus: '<To Be Shipped>',
            origin: 'Ningbo, CN',
            destination: 'Santos, BR',
            trafficTerm: 'CY | CY',
            equipment: '40HQ*1',
            etd: '2026-09-04 12:00:00 CST',
            ladenReturnTime: '2026-09-07 15:20:00 CST',
            atd: '2026-09-17 10:29:35 CST',
            eta: '2026-10-08 12:00:00 BRT',
            cargoAvailableAt: '2026-10-09 19:00:00 BRT',
        },
    },
});
assert(popoverHtml.includes('&lt;To Be Shipped&gt;'));
assert(popoverHtml.includes('&lt;Booking Confirmed&gt;'));
assert(popoverHtml.includes('&lt;COSCO&gt;'));
assert(!popoverHtml.includes('<To Be Shipped>'));
assert(popoverHtml.includes('Tipo consultado'));
assert(popoverHtml.includes('Booking (tentativa automática após BL)'));
assert(popoverHtml.includes('40HQ*1'));
assert(popoverHtml.includes('2026-10-09 19:00:00 BRT'));
assert(popoverHtml.includes('Trajeto da carga'));
assert(popoverHtml.includes('2026-09-17 10:29:35 CST'));
assert(popoverHtml.includes('Chegada prevista'));
assert(html.includes('estado.url = payload.portalUrl'), 'Portal deve passar a apontar para o tipo que encontrou a carga');

const meta = helpers.montarMetaRastreamentoEmbarqueHtml({
    ...exemplo,
    numero_booking: '<script>alert(1)</script>',
}, { detalhe: true });
assert(meta.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
assert(!meta.includes('<script>'));
for (const label of ['Booking', 'Navio', 'Viagem', 'IMO', 'MMSI', 'Rota', 'ETD', 'ETA', 'Rastrear carga', 'Atualizar posição AIS', 'Ver mapa AIS']) {
    assert(meta.includes(label), `Resumo nao mostra ${label}`);
}

const dadosPosicaoAis = {
    provider: { nome: '<Datalastic>', url: 'https://datalastic.com/' },
    navio: { nome: '<CMA CGM IRON>', imo: '9996678', mmsi: '249369000' },
    posicao: {
        latitude: -23.95,
        longitude: -46.31,
        velocidade_nos: 17.2,
        curso_graus: 221,
        status_navegacao: '<under way>',
        atualizada_em_utc: '2026-08-26T14:00:00Z',
    },
    viagem: { destino: '<SANTOS>', eta_utc: '2026-10-08T08:00:00Z' },
};
const dadosComEstimativa = {
    ...dadosPosicaoAis,
    posicao_estimada: {
        provider: { id: 'wingo', nome: 'Wingo Marine' },
        latitude: -18.3,
        longitude: 60.7,
        atualizada_em_utc: '2026-08-26T15:00:00Z',
        raio_metros: 1234,
    },
};
{
    const agora = Date.parse('2026-08-26T17:00:00Z');
    const viagem = { porto_destino: 'Santos', etd: '26/08/2026' };
    const dados = {
        ...dadosComEstimativa,
        comparacao_destino: { porto_jk: { nome: 'Santos' }, porto_ais: { nome: 'Rio de Janeiro' } },
        trecho_destino: { referencia: 'posicao_estimada', distancia_mn: 240, percurso_anterior_mn: 12,
            inicio_media_utc: dadosPosicaoAis.posicao.atualizada_em_utc },
    };
    const calcular = (campos, ajustes = {}) => helpers.calcularChegadaMapaAis({
        ...dados, posicao_estimada: { ...dados.posicao_estimada, ...campos }, ...ajustes,
    }, viagem, agora);
    const media = calcular({});
    assert.strictEqual(media.velocidade, 12, 'Usa o percurso do intervalo, sem reutilizar os nós do AIS mais antigo.');
    assert.strictEqual(media.media, true);
    assert.strictEqual(media.chegada, Date.parse('2026-08-27T11:00:00Z'));
    assert.strictEqual(media.minutos, 18 * 60);
    assert.strictEqual(calcular({ velocidade_nos: 20 }).chegada, Date.parse('2026-08-27T03:00:00Z'));
    assert.strictEqual(calcular({ velocidade_nos: 0 }).chegada, undefined);
    assert.strictEqual(calcular({ status_navegacao: 'Atracado' }).chegada, undefined);
    assert.strictEqual(calcular({}, { trecho_destino: null }).chegada, undefined);
    assert.strictEqual(calcular({}, { trecho_destino: { ...dados.trecho_destino, referencia: 'posicao' } }).chegada, undefined);
    assert.strictEqual(calcular({}, { trecho_destino: { ...dados.trecho_destino, percurso_anterior_mn: 0.1 } }).chegada, undefined);
    assert.strictEqual(helpers.calcularChegadaMapaAis(dados, { ...viagem, etd: '27/08/2026' }, agora).chegada, undefined);
    assert.strictEqual(helpers.calcularChegadaMapaAis(dados, viagem, media.chegada + 1).chegada, undefined);
    const confirmado = helpers.calcularChegadaMapaAis({
        ...dados, posicao_estimada: null, trecho_destino: { referencia: 'posicao', distancia_mn: 172 },
    }, {}, agora);
    assert.strictEqual(confirmado.destino, 'Rio de Janeiro');
    assert.strictEqual(confirmado.chegada, Date.parse('2026-08-27T00:00:00Z'));
}
const rotaEntrePortos = {
    origem: { nome: 'Porto de origem', latitude: -25, longitude: 170 },
    destino: { nome: 'Porto de destino', latitude: -23, longitude: -175 },
    pontos: [
        { latitude: -25, longitude: 170 },
        { latitude: -24, longitude: 179 },
        { latitude: -23, longitude: -175 },
    ],
    fonte: 'Roteador marítimo sintético',
};
const dadosParaRota = {
    ...dadosComEstimativa,
    trajeto: [
        { latitude: -23.95, longitude: -46.31, atualizada_em_utc: '2026-08-26T13:00:00Z' },
        { latitude: -23.6, longitude: -46.2, atualizada_em_utc: '2026-08-26T03:00:00Z' },
        { latitude: -23.7, longitude: -46.1, atualizada_em_utc: '2026-08-26T02:59:59Z' },
    ],
};
const viasDoEmbarque = ['-23.6,-46.2', '-23.95,-46.31', '-18.3,60.7'];
assert.deepStrictEqual(helpers.pontosParaRotaEstimadaAis({ etd: '26/08/2026' }, dadosParaRota), viasDoEmbarque);
assert.deepStrictEqual(helpers.pontosParaRotaEstimadaAis({ etd: '2026-08-26' }, dadosParaRota), viasDoEmbarque);
assert.deepStrictEqual(helpers.pontosParaRotaEstimadaAis({}, dadosParaRota), ['-23.7,-46.1', ...viasDoEmbarque]);
assert.deepStrictEqual(helpers.pontosParaRotaEstimadaAis({ etd: '31/02/2026' }, dadosParaRota), ['-23.7,-46.1', ...viasDoEmbarque]);
assert.deepStrictEqual(helpers.pontosParaRotaEstimadaAis({ etd: '2026-08-27' }, dadosParaRota), []);
assert.deepStrictEqual(helpers.pontosParaRotaEstimadaAis({}, {
    ...dadosParaRota,
    trajeto: [
        { ...dadosParaRota.posicao, atualizada_em_utc: '2026-08-25T23:00:00Z' },
        ...dadosParaRota.trajeto,
    ],
}), ['-23.95,-46.31', '-23.7,-46.1', ...viasDoEmbarque]);
const viasLimitadas = helpers.pontosParaRotaEstimadaAis({}, {
    ...dadosParaRota,
    trajeto: Array.from({ length: 45 }, (_, indice) => ({
        latitude: indice, longitude: 10,
        atualizada_em_utc: new Date(Date.UTC(2026, 7, 26, 10, indice)).toISOString(),
    })),
});
assert.deepStrictEqual(viasLimitadas, [
    ...Array.from({ length: 39 }, (_, indice) => (indice + 6) + ',10'),
    '-23.95,-46.31', '-18.3,60.7',
]);
const posicaoHtml = helpers.montarPosicaoNavioApiHtml(dadosPosicaoAis);
assert(posicaoHtml.includes('&lt;CMA CGM IRON&gt;'));
assert(posicaoHtml.includes('&lt;SANTOS&gt;'));
assert(posicaoHtml.includes('openstreetmap.org'));
assert(!posicaoHtml.includes('<CMA CGM IRON>'));
const dadosComFontes = {
    ...dadosPosicaoAis,
    fontes_gratuitas: [
        { nome: '<Shiptrail>', atualizada_em_utc: '2026-08-26T15:00:00Z' },
        { nome: 'VesselFinder', atualizada_em_utc: null },
    ],
};
const mapaComFontes = helpers.montarPosicaoNavioApiHtml(dadosComFontes, true);
assert(mapaComFontes.includes('<details class="posicao-api-fontes-consultadas"><summary>Fontes gratuitas consultadas</summary>'));
assert(mapaComFontes.includes('&lt;Shiptrail&gt;</strong> — 26/08/2026, 12:00 · Brasília'));
assert(mapaComFontes.includes('VesselFinder</strong> — Sem sinal verificável'));
assert(!helpers.montarPosicaoNavioApiHtml(dadosComFontes).includes('Fontes gratuitas consultadas'));
assert(!helpers.montarPosicaoNavioApiHtml(dadosPosicaoAis, true).includes('Fontes gratuitas consultadas'));
assert(!helpers.montarPosicaoNavioApiHtml(dadosPosicaoAis, true).includes('Posição estimada'));
assert(!helpers.montarPosicaoNavioApiHtml(dadosComEstimativa).includes('Posição estimada'));
const posicaoComEstimativaHtml = helpers.montarPosicaoNavioApiHtml(dadosComEstimativa, true);
assert(posicaoComEstimativaHtml.includes('Última posição AIS confirmada'));
assert(posicaoComEstimativaHtml.includes('Wingo Marine'));
assert(posicaoComEstimativaHtml.includes('26/08/2026, 12:00'));
assert(posicaoComEstimativaHtml.includes('1,234 km'));
assert(posicaoComEstimativaHtml.includes('mlat=-23.95&mlon=-46.31'));
assert(posicaoComEstimativaHtml.includes('mlat=-18.3&mlon=60.7'));
assert(!helpers.montarPosicaoNavioApiHtml({
    ...dadosComEstimativa,
    posicao_estimada: { ...dadosComEstimativa.posicao_estimada, atualizada_em_utc: '2026-08-26T13:00:00Z' },
}, true).includes('Posição estimada'));

async function verificarMarcadorETrilhaAis() {
    const area = fakeElement();
    const legenda = fakeElement();
    const painel = fakeElement();
    const acoes = fakeElement();
    const acoesRota = fakeElement();
    const verRota = fakeElement();
    const voltarAoSinal = fakeElement();
    const verArea = fakeElement();
    const verDuasPosicoes = fakeElement();
    acoes.querySelector = (seletor) => seletor === '[data-mapa-area-estimada]' ? verArea : verDuasPosicoes;
    acoesRota.querySelector = (seletor) => seletor === '[data-mapa-enquadrar-rota]' ? verRota : voltarAoSinal;
    const elementos = {
        '[data-mapa-ais]': area, '[data-mapa-legenda]': legenda,
        '[data-mapa-acoes-estimativa]': acoes, '[data-mapa-acoes-rota]': acoesRota,
    };
    painel.querySelector = (seletor) => elementos[seletor] || null;
    let iframe;
    area.replaceWith = (elemento) => { iframe = elemento; };
    fakeDocument.head = { append(estilo) { estilo.onerror(); } };
    await helpers.mostrarMapaAis(painel, dadosComEstimativa, () => true);
    const url = new URL(iframe.src);
    assert.strictEqual(url.hostname, 'www.openstreetmap.org');
    assert.strictEqual(url.searchParams.get('marker'), '-23.95,-46.31');
    assert.strictEqual(acoes.hidden, true, 'O iframe mantém o ponto confirmado e os links do painel.');
    await helpers.mostrarMapaAis(painel, dadosPosicaoAis, () => false);
    assert.strictEqual(iframe.src, url.href, 'Consulta vencida não deve trocar a visualização.');

    const marcadores = [];
    const rotulosPosicao = [];
    const circulos = [];
    const enquadramentos = [];
    const linhas = [];
    let limitesDaRota;
    const limitesDaArea = Symbol('limites da área pelas coordenadas e raio');
    let eventosDosBlocos;
    let centro;
    let trajeto;
    const mapa = {
        getSize: () => ({ x: 800, y: 500 }),
        project: ([latitude, longitude]) => ({ x: longitude, y: latitude }),
        distance: (a, b) => Math.hypot(a[0] - b[0], (((a[1] - b[1]) % 360 + 540) % 360) - 180),
        setView(coordenadas) { centro = coordenadas; },
        fitBounds(limites) { enquadramentos.push(limites); },
        hasLayer: () => true,
        remove() {},
    };
    fakeWindow.L = {
        version: '1.9.4',
        map: () => mapa,
        latLngBounds(pontos) {
            const limites = { pontos: [...pontos], extend(ponto) { this.pontos.push(ponto); return this; } };
            limitesDaRota = limites;
            return limites;
        },
        tileLayer: () => {
            eventosDosBlocos = {};
            return { once(evento, handler) { eventosDosBlocos[evento] = handler; }, addTo() {} };
        },
        polyline(pontos, estilo) {
            trajeto = pontos;
            linhas.push({ pontos, estilo });
            return { addTo() {} };
        },
        circle(coordenadas, { radius }) {
            circulos.push({ coordenadas, radius });
            return { addTo: () => ({ getBounds: () => limitesDaArea }) };
        },
        circleMarker(coordenadas, estilo) {
            marcadores.push({ coordenadas, estilo });
            return { addTo: () => ({ bindTooltip(rotulo) { rotulosPosicao.push(rotulo.textContent); } }) };
        },
    };
    fakeDocument.head.append = (estilo, script) => { estilo.onload(); script.onload(); };
    await helpers.mostrarMapaAis(painel, {
        ...dadosPosicaoAis,
        posicao: { ...dadosPosicaoAis.posicao, latitude: 12.345678, longitude: -179.8 },
        trajeto: [
            { latitude: 11, longitude: -175, atualizada_em_utc: '2026-08-26T14:15:00Z' },
            { latitude: 12, longitude: 179.7, atualizada_em_utc: '2026-08-26T13:00:00Z' },
            { latitude: 13, longitude: -179, atualizada_em_utc: '2026-08-26T12:00:00Z' },
            { latitude: 92, longitude: -175, atualizada_em_utc: '2026-08-26T13:15:00Z' },
        ],
    }, () => true);
    assert.deepStrictEqual(centro, [12.345678, -179.8]);
    assert.deepStrictEqual(trajeto, [[13, -179], [12, -180.3], [12.345678, -179.8]]);
    assert.deepStrictEqual(marcadores.map(marcador => marcador.coordenadas), trajeto);
    assert.strictEqual(legenda.hidden, false);
    assert.strictEqual(circulos.length, 0, 'Só sinais confirmados permanecem na visualização sem estimativa.');

    marcadores.length = 0;
    const agora = Date.now();
    await helpers.mostrarMapaAis(painel, {
        ...dadosComEstimativa,
        posicao: { ...dadosComEstimativa.posicao, atualizada_em_utc: new Date(agora - 21 * 60000).toISOString() },
        posicao_estimada: { ...dadosComEstimativa.posicao_estimada, atualizada_em_utc: new Date(agora - 15 * 60000).toISOString() },
    }, () => true);
    const pontosConfirmadosEEstimados = [[-23.95, -46.31], [-18.3, 60.7]];
    assert.deepStrictEqual(enquadramentos[0], pontosConfirmadosEEstimados);
    assert.deepStrictEqual(circulos, [{ coordenadas: [-18.3, 60.7], radius: 1234 }]);
    assert.deepStrictEqual(marcadores.map(marcador => marcador.coordenadas), pontosConfirmadosEEstimados.toReversed());
    assert.notStrictEqual(marcadores[0].estilo.fill, marcadores[1].estilo.fill);
    assert.strictEqual(rotulosPosicao.at(-2), '<CMA CGM IRON>\nhá 15 minutos');
    assert.strictEqual(rotulosPosicao.at(-1), '<CMA CGM IRON>\nhá 21 minutos');
    assert.strictEqual(acoes.hidden, false);
    verArea.listeners.click();
    verDuasPosicoes.listeners.click();
    assert.strictEqual(enquadramentos[1], limitesDaArea);
    assert.deepStrictEqual(enquadramentos[2], pontosConfirmadosEEstimados);
    eventosDosBlocos.load();
    await Promise.resolve();
    assert.strictEqual(acoes.hidden, true);
    assert.strictEqual(new URL(iframe.src).searchParams.get('marker'), '-23.95,-46.31');

    const rota = helpers.normalizarRotaEstimadaAis({
        ...rotaEntrePortos, ancorada_em_ais: true, indice_ultima_posicao: 1,
    });
    const posicaoComHistorico = {
        ...dadosPosicaoAis,
        posicao: { ...dadosPosicaoAis.posicao, latitude: -24, longitude: 179 },
        trajeto: [{ latitude: -24.4, longitude: 177, atualizada_em_utc: '2026-08-26T13:00:00Z' }],
    };
    linhas.length = marcadores.length = 0;
    await helpers.mostrarMapaAis(painel, posicaoComHistorico, () => true, rota);
    assert.strictEqual(enquadramentos.at(-1), limitesDaRota, 'A rota inteira aparece assim que o mapa abre.');
    assert.deepStrictEqual(marcadores.map(marcador => marcador.coordenadas),
        [[-25, 170], [-23, 185], [-24.4, 177], [-24, 179]]);
    assert.deepStrictEqual(linhas.map(linha => linha.estilo.dashArray), [undefined, '6 5', '1 5']);
    assert.deepStrictEqual(linhas[0].pontos, [[-25, 170], [-24, 179]]);
    assert.deepStrictEqual(linhas[1].pontos, [[-24, 179], [-23, 185]]);
    assert.deepStrictEqual(linhas[2].pontos, [[-24.4, 177], [-24, 179]]);
    assert(legenda.innerHTML.includes('Percorrido (estimado)'));
    assert(legenda.innerHTML.includes('Restante (estimado)'));
    assert(legenda.innerHTML.includes('Sinais AIS registrados'));
    verRota.listeners.click();
    assert.strictEqual(enquadramentos.at(-1), limitesDaRota);
    voltarAoSinal.listeners.click();
    assert.deepStrictEqual(centro, [-24, 179]);
    eventosDosBlocos.load();
    await Promise.resolve();
    assert.strictEqual(acoesRota.hidden, true);

    linhas.length = 0;
    const quadroAnterior = enquadramentos.length;
    await helpers.mostrarMapaAis(painel, null, () => true, rota);
    assert.strictEqual(enquadramentos.length, quadroAnterior + 1);
    assert.deepStrictEqual(linhas.map(linha => linha.estilo.dashArray), ['6 5']);
    assert(legenda.innerHTML.includes('Rota estimada entre os portos'));
    assert(!legenda.innerHTML.includes('Sinais AIS registrados'));
}

async function verificarConsultaPublicaAis() {
    const painel = fakeElement();
    fakeDocument.getElementById = (id) => id === 'embarquePosicaoApi' ? painel : null;
    const botao = { disabled: false };
    const consultas = [];
    fakeWindow.electronAPI.openPublicVesselPosition = async (identificadores) => {
        assert(botao.disabled, 'Botão deve aguardar a abertura da consulta');
        consultas.push(identificadores);
        return identificadores.mapa
            ? { success: true, source: 'VesselFinder', view: 'mapa' }
            : { success: true, source: 'Maritime Optima', view: 'ficha' };
    };

    const chaveAusente = {
        ok: false,
        status: 503,
        json: async () => ({ detail: { codigo: 'api_nao_configurada' } }),
    };
    responderConsultaAis = async (url, options) => {
        assert.strictEqual(url, '/api/importacoes/rastreamento/navio?imo=9996678');
        assert.strictEqual(options.headers.Authorization, 'Bearer teste');
        return chaveAusente;
    };
    await helpers.atualizarPosicaoNavioApi(exemplo, botao);
    assert.deepStrictEqual(consultas, [{ imo: '9996678', mmsi: '249369000', mapa: false }]);
    assert(painel.textContent.includes('navegador do JK'));
    assert(painel.textContent.includes('Maritime Optima'));
    assert(!botao.disabled);

    const posicaoNaoVerificada = {
        ok: false,
        status: 503,
        json: async () => ({ detail: { codigo: 'posicao_verificavel_indisponivel' } }),
    };
    responderConsultaAis = async (url, options) => {
        assert.strictEqual(url, '/api/importacoes/rastreamento/navio?imo=9996678&mmsi=249369000&mapa=1&porto_destino=SANTOS');
        assert.strictEqual(options.headers.Authorization, 'Bearer teste');
        return posicaoNaoVerificada;
    };
    await helpers.atualizarPosicaoNavioApi(exemplo, botao, true);
    assert.deepStrictEqual(consultas[1], { imo: '9996678', mmsi: '249369000', mapa: true });
    assert(painel.textContent.includes('Mapa AIS aberto no navegador do JK'));
    assert(painel.textContent.includes('sem confirmação'));

    responderConsultaAis = async () => ({
        ok: true,
        json: async () => dadosPosicaoAis,
    });
    await helpers.atualizarPosicaoNavioApi(exemplo, botao, true);
    assert.strictEqual(consultas.length, 2, 'API disponível não deve abrir navegador');
    assert(painel.innerHTML.includes('Datalastic'));
    assert(painel.innerHTML.includes('https://datalastic.com/'));
    assert(painel.innerHTML.includes('data-mapa-ais'));
    assert(painel.innerHTML.includes('NINGBO → SANTOS'));
    assert(painel.innerHTML.includes('O último sinal confirmado tem mais de 24 h.'));
    assert(painel.innerHTML.includes('https://wingo-marine.com/ship/249369000'));
    assert(!helpers.montarPosicaoNavioApiHtml({ posicao: { latitude: null, longitude: null } }, true).includes('data-mapa-ais'));

    let sinalRecebido = false;
    responderConsultaAis = async () => ({
        ok: true,
        json: async () => { sinalRecebido = true; return dadosParaRota; },
    });
    responderConsultaRotaAis = async (url, options) => {
        assert(sinalRecebido, 'A consulta da rota usa o resultado da consulta AIS.');
        const parametros = new URL(url, 'http://jk.test').searchParams;
        assert.deepStrictEqual(parametros.getAll('via'), viasDoEmbarque);
        assert.strictEqual(parametros.get('origem'), 'NINGBO');
        assert.strictEqual(parametros.get('destino'), 'SANTOS');
        assert.strictEqual(options.headers.Authorization, 'Bearer teste');
        return { ok: true, json: async () => ({ rota: { ...rotaEntrePortos, ancorada_em_ais: true } }) };
    };
    await helpers.atualizarPosicaoNavioApi({ ...exemplo, etd: '26/08/2026' }, botao, true);
    assert(painel.innerHTML.includes('Traçado passa pelos sinais AIS deste embarque.'));

    responderConsultaRotaAis = async (url, options) => {
        assert.strictEqual(url, '/api/importacoes/rastreamento/rota?origem=NINGBO&destino=SANTOS');
        assert.strictEqual(options.headers.Authorization, 'Bearer teste');
        return { ok: true, json: async () => ({ rota: rotaEntrePortos }) };
    };
    responderConsultaAis = async () => posicaoNaoVerificada;
    const apenasRota = await helpers.atualizarPosicaoNavioApi(exemplo, botao, true);
    assert(apenasRota.rota);
    assert(painel.innerHTML.includes('Rota marítima estimada'));
    assert(painel.innerHTML.includes('Roteador marítimo sintético'));
    assert(painel.innerHTML.includes('Abrir mapa público do navio'));
    assert.strictEqual(consultas.length, 2, 'Mostrar a rota preserva a consulta pública como ação do usuário.');
    responderConsultaRotaAis = async () => ({ ok: true, json: async () => ({ rota: null }) });

    responderConsultaAis = async () => ({
        ok: false,
        status: 401,
        json: async () => ({ detail: 'Acesso negado' }),
    });
    await helpers.atualizarPosicaoNavioApi(exemplo, botao);
    assert.strictEqual(consultas.length, 2, 'Acesso negado não deve abrir navegador');
    assert.strictEqual(painel.textContent, 'Acesso negado');

    responderConsultaAis = async () => chaveAusente;
    const consultaAnterior = helpers.atualizarPosicaoNavioApi(exemplo, botao);
    helpers.trocarDetalheEmbarque();
    painel.textContent = 'Outro embarque';
    await consultaAnterior;
    assert.strictEqual(consultas.length, 2, 'O embarque anterior não deve abrir uma consulta');
    assert.strictEqual(painel.textContent, 'Outro embarque');
    assert(!botao.disabled);

    const electronAPI = fakeWindow.electronAPI;
    delete fakeWindow.electronAPI;
    await helpers.atualizarPosicaoNavioApi(exemplo, botao, true);
    assert(painel.innerHTML.includes('https://www.vesselfinder.com/?imo=9996678'));
    assert(painel.innerHTML.includes('rel="noopener noreferrer"'));
    assert(!botao.disabled);

    const apenasMmsi = { numero_mmsi: exemplo.numero_mmsi };
    await helpers.atualizarPosicaoNavioApi(apenasMmsi, botao, true);
    assert(painel.innerHTML.includes('https://wingo-marine.com/ship/249369000'));
    assert(painel.innerHTML.includes('informe o IMO da ficha AIS'));

    responderConsultaAis = async () => ({ ok: true, json: async () => dadosPosicaoAis });
    await helpers.atualizarPosicaoNavioApi(apenasMmsi, botao, true);
    responderConsultaAis = async () => chaveAusente;
    await helpers.atualizarPosicaoNavioApi(apenasMmsi, botao, true);
    assert(painel.innerHTML.includes('https://www.vesselfinder.com/?imo=9996678'));
    assert(!painel.innerHTML.includes('informe o IMO da ficha AIS'));

    fakeWindow.electronAPI = electronAPI;
    electronAPI.openPublicVesselPosition = async () => { throw new Error('No handler registered'); };
    await helpers.atualizarPosicaoNavioApi({ numero_imo: exemplo.numero_imo }, botao, true);
    assert(painel.innerHTML.includes('https://www.vesselfinder.com/?imo=9996678'));
    assert(!painel.innerHTML.includes('No handler registered'));
    assert(!botao.disabled);
}

async function verificarBuscaDoArmador() {
    const consultas = [];
    let statusYangMing = 'found';
    fakeWindow.electronAPI.searchPublicCargoTracking = async (solicitacao) => {
        consultas.push(solicitacao);
        return { success: true, results: [
            { carrier: 'cosco', status: 'not_found' },
            { carrier: 'cma-cgm', status: 'unavailable' },
            { carrier: 'hmm', status: 'not_found' },
            { carrier: 'yang-ming', status: statusYangMing },
        ], opened: !!solicitacao.carrier };
    };
    helpers.abrirRastreamentoCarga(blSemArmador);
    const painel = createdElements[0];
    assert(painel.innerHTML.includes('Buscar armador'));
    assert.strictEqual(consultas.length, 0, 'Abrir o balão ainda não deve transmitir o BL');

    await helpers.consultarPortaisRastreamentoCarga();
    assert.deepStrictEqual(consultas, [{ type: 'BILLOFLADING', reference: blSemArmador.numero_bl, carrier: undefined }]);
    assert(painel.innerHTML.includes('Referência localizada em Yang Ming'));
    assert(painel.innerHTML.includes('Consulta indisponível'));
    assert(!painel.innerHTML.includes('google.com'));
    assert(painel.innerHTML.includes('Ver em Yang Ming'));
    assert.strictEqual(blSemArmador.armador, undefined, 'A consulta não deve alterar o cadastro');

    await helpers.consultarPortaisRastreamentoCarga('yang-ming');
    assert.deepStrictEqual(consultas[1], { type: 'BILLOFLADING', reference: blSemArmador.numero_bl, carrier: 'yang-ming' });

    statusYangMing = 'not_found';
    await helpers.consultarPortaisRastreamentoCarga();
    assert(painel.innerHTML.includes('Os portais que responderam não encontraram a referência.'));
    assert(painel.innerHTML.includes('Consulta indisponível'));
    assert(!painel.innerHTML.includes('Ver em Yang Ming'));
    assert(painel.innerHTML.includes('data-rastreamento-carga-acao="portal" data-rastreamento-armador="cma-cgm"'));

    delete fakeWindow.electronAPI.searchPublicCargoTracking;
    helpers.abrirRastreamentoCarga(blSemArmador);
    assert(painel.innerHTML.includes('busca automática está disponível no JK para desktop'));
    assert(!painel.innerHTML.includes('Pesquisar portal oficial'));
    assert(painel.innerHTML.includes('HMM'));
}

async function verificarProgramacaoAcimaDoMapa() {
    const elemento = fakeElement();
    const painel = { querySelector(seletor) { return seletor === '[data-programacao-ais]' ? elemento : null; } };
    const navio = { id: 'ym-1', nome_navio: 'YM MOVEMENT', numero_imo: '9660011', porto_origem: 'SHEKOU', porto_destino: 'SANTOS' };
    const contexto = {};
    const historico = new Map();
    fakeWindow.crypto = require('node:crypto').webcrypto;
    fakeWindow.JKCachePersistente = {
        contexto: () => contexto,
        dadosVigentes: (atual, tags) => atual === contexto && tags.includes('importacoes'),
        atualizar: async (chave, atualizar, opcoes) => {
            assert.strictEqual(opcoes.contexto, contexto);
            historico.set(chave, atualizar(historico.get(chave)));
            return true;
        },
        ler: async chave => ({ dados: historico.get(chave) }),
    };
    const payload = {
        comparacao_destino: {
            status: 'portos_distintos',
            porto_ais: { nome: 'Rio de Janeiro', codigo: 'BRRIO' },
            porto_jk: { nome: 'Santos', codigo: 'BRSSZ' },
        },
    };
    let chegada = '2026-12-24T23:00';
    let consulta = '2026-12-04T11:30:00Z';
    responderProgramacaoYangMing = async (url, options) => {
        assert.strictEqual(options.headers.Authorization, 'Bearer teste');
        const parametros = new URL(url, 'http://jk.test').searchParams;
        assert.strictEqual(parametros.get('imo'), '9660011');
        assert.strictEqual(parametros.get('navio'), 'YM MOVEMENT');
        assert.strictEqual(parametros.get('destino'), 'SANTOS');
        return { ok: true, json: async () => ({
            programacao: {
                fonte: 'Yang Ming',
                atualizada_em: consulta,
                proxima_escala: { porto: 'Rio de Janeiro', chegada: '2026-12-23T12:00' },
                previsao: { porto: 'Santos', codigo: 'BRSSZ', chegada, tipo: 'eta', multiplas_escalas: true },
            },
        }) };
    };
    const ver = embarque => helpers.mostrarProgramacaoMapaAis(painel, embarque, payload, { Authorization: 'Bearer teste' }, () => true);
    await ver(navio);
    assert(elemento.innerHTML.includes('Rio de Janeiro · 23/12/2026 às 12:00'));
    assert(elemento.innerHTML.includes('24/12/2026 às 23:00 · Santos · primeira escala publicada'));
    assert(elemento.innerHTML.includes('Sem previsão anterior para comparar'));
    assert(elemento.innerHTML.includes('Destino diferente do cadastrado.'));
    chegada = '2026-12-25T23:00';
    consulta = '2026-12-04T11:35:00Z';
    await ver(navio);
    assert(elemento.innerHTML.includes('Adiou 1 dia · anterior 24/12/2026 às 23:00'));
    await ver(navio);
    assert(elemento.innerHTML.includes('Última mudança registrada · Adiou 1 dia'));
    await ver({ ...navio, id: 'ym-2', eta: '24/12/2026' });
    assert(elemento.innerHTML.includes('Adiou 1 dia · previsão cadastrada em 24/12/2026'));
    assert.strictEqual(historico.size, 2);
    responderProgramacaoYangMing = async () => ({ ok: false });
    await ver(navio);
    assert(elemento.innerHTML.includes('última consulta em'));
    assert(elemento.innerHTML.includes('Destino indicado no AIS</span><span class="posicao-api-valor">Rio de Janeiro'));
    assert(!elemento.innerHTML.includes('23/12/2026 às 12:00'));
    delete fakeWindow.JKCachePersistente;
}

verificarBuscaDoArmador().then(verificarMarcadorETrilhaAis).then(verificarConsultaPublicaAis).then(verificarProgramacaoAcimaDoMapa).then(() => {
    console.log('OK: campos, persistencia, consulta AIS e rastreamento da carga validados.');
}).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
