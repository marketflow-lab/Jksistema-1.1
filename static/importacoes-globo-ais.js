(function (global) {
    'use strict';

    const RAD = Math.PI / 180;
    const RAIO_TERRA_METROS = 6371008.8;
    const TILES_EOX = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg';
    const CREDITO_EOX = {
        texto: 'EOxCloudless by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2016 & 2017) · CC BY 4.0',
        url: 'https://cloudless.eox.at/license-non-commercial'
    };
    const ESTILO_RESTANTE = { cor: '#e2a7ff', traco: [6, 5] };
    const ESTILOS_ROTA = new Map([
        ['percorrido', { cor: '#37dec5', traco: [] }],
        ['restante', ESTILO_RESTANTE],
        ['indefinido', ESTILO_RESTANTE],
        ['trilhaAis', { cor: '#79bfff', traco: [1, 5] }]
    ]);
    const ESTILO_ESTIMADO_ANTERIOR = { cor: '#e4a7ff', traco: [6, 5] };
    const ESTILO_CONFIRMADO_ANTERIOR = { cor: '#73d0ff', traco: [] };
    const ESTILO = '.jk-globo-ais{position:relative;width:100%;height:100%;min-height:240px;overflow:hidden;border-radius:8px;background:#071424;color:#e1edf6;font:13px system-ui,sans-serif}' +
        '.jk-globo-ais canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:grab}' +
        '.jk-globo-ais canvas:active{cursor:grabbing}' +
        '.jk-globo-ais canvas:focus-visible{outline:2px solid #85d6ef;outline-offset:-3px}' +
        '.jk-globo-zoom{position:absolute;top:10px;right:10px;display:flex;gap:6px}' +
        '.jk-globo-zoom button{background:#132b40;color:#fff;border:1px solid #6191a9;border-radius:6px;width:34px;height:34px;font:21px system-ui;cursor:pointer}' +
        '.jk-globo-ajuda,.jk-globo-status,.jk-globo-credito{position:absolute;margin:0;padding:4px 7px;background:#091929eb;border-radius:4px;max-width:calc(100% - 20px);box-sizing:border-box}' +
        '.jk-globo-ajuda{bottom:10px;left:10px;max-width:calc(100% - 20px)}' +
        '.jk-globo-status{top:10px;left:10px;max-width:calc(100% - 112px)}' +
        '.jk-globo-credito{bottom:34px;right:10px;font-size:10px;text-align:right;color:#c8dbe9}' +
        '.jk-globo-credito a{color:inherit}';

    let texturaEmCache = null;

    function coordenada(valor) {
        if (!Array.isArray(valor) || valor.length < 2) return null;
        const [lat, lon] = valor;
        return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
            ? [lat, lon] : null;
    }

    function vetor([lat, lon]) {
        const horizontal = Math.cos(lat * RAD);
        return [horizontal * Math.cos(lon * RAD), horizontal * Math.sin(lon * RAD), Math.sin(lat * RAD)];
    }

    function pontosDosArcos(pontos) {
        const saida = [];
        let inicio = null;
        for (const valor of pontos) {
            const coordenadas = coordenada(valor);
            if (!coordenadas) {
                saida.push(null);
                inicio = null;
                continue;
            }
            const fim = vetor(coordenadas);
            if (inicio) {
                const [x, y, z] = fim;
                const angulo = Math.acos(Math.max(-1, Math.min(1, inicio[0] * x + inicio[1] * y + inicio[2] * z)));
                if (angulo > Math.PI - 1e-6) saida.push(null);
                else if (angulo > 0.06) {
                    const seno = Math.sin(angulo);
                    const partes = Math.ceil(angulo / 0.06);
                    for (let i = 1; i < partes; i++) {
                        const trecho = angulo * i / partes;
                        const a = Math.sin(angulo - trecho) / seno;
                        const b = Math.sin(trecho) / seno;
                        saida.push([inicio[0] * a + x * b, inicio[1] * a + y * b, inicio[2] * a + z * b]);
                    }
                }
            }
            saida.push(fim);
            inicio = fim;
        }
        return saida;
    }

    function arosDaGrade() {
        const linhas = [];
        for (let lat = -60; lat <= 60; lat += 30) {
            linhas.push(Array.from({ length: 73 }, (_, i) => vetor([lat, i * 5 - 180])));
        }
        for (let lon = -180; lon < 180; lon += 30) {
            linhas.push(Array.from({ length: 37 }, (_, i) => vetor([i * 5 - 90, lon])));
        }
        return linhas;
    }

    function contornoIncerteza([lat, lon], metros) {
        if (!Number.isFinite(metros) || metros <= 0) return null;
        const centro = vetor([lat, lon]);
        const norte = vetor([90 - Math.abs(lat), lat >= 0 ? lon + 180 : lon]);
        const leste = vetor([0, lon + 90]);
        const angulo = Math.min(metros / RAIO_TERRA_METROS, Math.PI);
        return Array.from({ length: 41 }, (_, i) => {
            const azimute = i * Math.PI / 20;
            const a = Math.cos(angulo);
            const b = Math.sin(angulo) * Math.cos(azimute);
            const c = Math.sin(angulo) * Math.sin(azimute);
            return centro.map((valor, eixo) => valor * a + norte[eixo] * b + leste[eixo] * c);
        });
    }

    function projetar(v, camera) {
        const h = v[0] * camera.cosLon + v[1] * camera.sinLon;
        return [
            v[1] * camera.cosLon - v[0] * camera.sinLon,
            v[2] * camera.cosLat - h * camera.sinLat,
            v[2] * camera.sinLat + h * camera.cosLat
        ];
    }

    function tracarArcos(ctx, pontos, camera, [cx, cy, raio]) {
        let anterior = null;
        for (const vetor of pontos) {
            if (!vetor) {
                anterior = null;
                continue;
            }
            const atual = projetar(vetor, camera);
            const visivel = atual[2] >= 0;
            if (!anterior) {
                if (visivel) ctx.moveTo(cx + atual[0] * raio, cy - atual[1] * raio);
            } else if ((anterior[2] >= 0) !== visivel) {
                // A interpolação do vetor fica no plano do arco. Renormalize o
                // cruzamento para terminar exatamente no horizonte visível.
                const p = anterior[2] / (anterior[2] - atual[2]);
                const x = anterior[0] + (atual[0] - anterior[0]) * p;
                const y = anterior[1] + (atual[1] - anterior[1]) * p;
                const comprimento = Math.hypot(x, y);
                if (comprimento > 1e-9) {
                    if (visivel) ctx.moveTo(cx + x * raio / comprimento, cy - y * raio / comprimento);
                    else ctx.lineTo(cx + x * raio / comprimento, cy - y * raio / comprimento);
                }
                if (visivel) ctx.lineTo(cx + atual[0] * raio, cy - atual[1] * raio);
            } else if (visivel) {
                ctx.lineTo(cx + atual[0] * raio, cy - atual[1] * raio);
            }
            anterior = atual;
        }
    }

    function mosaicoEOX(url) {
        if (texturaEmCache?.url === url) return { pronta: Promise.resolve(texturaEmCache.textura), cancelar() {} };

        const nivel = 2;
        const linhas = 2 ** nivel;
        const tamanhoBloco = 256;
        const mosaico = document.createElement('canvas');
        mosaico.width = mosaico.height = linhas * tamanhoBloco;
        const ctx = mosaico.getContext('2d', { willReadFrequently: true });
        if (!ctx) return { pronta: Promise.resolve(null), cancelar() {} };

        const tarefas = [];
        const aCancelar = new Set();
        for (let y = 0; y < linhas; y++) {
            for (let x = 0; x < linhas; x++) {
                tarefas.push(new Promise(resolve => {
                    const imagem = new Image();
                    const cancelar = () => {
                        terminar(false);
                        imagem.removeAttribute('src');
                    };
                    function terminar(ok) {
                        if (!aCancelar.delete(cancelar)) return;
                        imagem.onload = imagem.onerror = null;
                        try {
                            if (ok) ctx.drawImage(imagem, x * tamanhoBloco, y * tamanhoBloco, tamanhoBloco, tamanhoBloco);
                            resolve(ok);
                        } catch (_) {
                            resolve(false);
                        }
                    }
                    aCancelar.add(cancelar);
                    imagem.crossOrigin = 'anonymous';
                    imagem.onload = () => terminar(true);
                    imagem.onerror = () => {
                        terminar(false);
                        encerrar();
                    };
                    imagem.src = url.replace('{z}', nivel).replace('{x}', x).replace('{y}', y);
                }));
            }
        }

        function encerrar() {
            for (const cancelar of aCancelar) cancelar();
        }
        const limite = setTimeout(encerrar, 8000);
        const pronta = Promise.all(tarefas).then(blocos => {
            clearTimeout(limite);
            if (blocos.every(Boolean)) {
                try {
                    const textura = ctx.getImageData(0, 0, mosaico.width, mosaico.height);
                    texturaEmCache = { url, textura };
                    return textura;
                } catch (_) { /* textura indisponível */ }
            }
            return null;
        });
        return { pronta, cancelar: encerrar };
    }

    function desenharTextura(destino, origem, camera, [cx, cy, raio], recorte) {
        const { data: pixels, width, height } = destino;
        const { esquerda, topo, largura, altura } = recorte;
        const passoX = largura / width;
        const passoY = altura / height;
        const tamanho = origem.width;
        const amostra = origem.data;
        const fatoresX = Array.from({ length: width }, (_, col) => (esquerda + (col + 0.5) * passoX - cx) / raio);
        for (let lin = 0, pos = 0; lin < height; lin++) {
            const y = (cy - topo - (lin + 0.5) * passoY) / raio;
            const disponivel = 1 - y * y;
            const horiz = y * camera.sinLat;
            const vertical = y * camera.cosLat;
            for (let col = 0; col < width; col++, pos += 4) {
                const x = fatoresX[col];
                const restante = disponivel - x * x;
                if (restante < 0) {
                    pixels[pos + 3] = 0;
                    continue;
                }
                const z = Math.sqrt(restante);
                const latitude = Math.max(-0.9963, Math.min(0.9963, vertical + z * camera.sinLat));
                const longitude = Math.atan2(x, z * camera.cosLat - horiz) + camera.lon;
                const tx = Math.floor((longitude / (2 * Math.PI) + 1.5) * tamanho) % tamanho;
                const ty = Math.max(0, Math.min(tamanho - 1, Math.floor((0.5 - Math.atanh(latitude) / (2 * Math.PI)) * tamanho)));
                const i = 4 * (ty * tamanho + tx);
                const luz = 0.72 + 0.28 * z;
                pixels[pos] = amostra[i] * luz;
                pixels[pos + 1] = amostra[i + 1] * luz;
                pixels[pos + 2] = amostra[i + 2] * luz;
                pixels[pos + 3] = 255;
            }
        }
    }

    function marcarPontos(ctx, marcadores, camera, medida) {
        const [cx, cy, raio] = medida;
        const visiveis = [];
        for (const p of marcadores) {
            const [x, y, z] = projetar(p.vetor, camera);
            if (z < 0) continue;
            const esquerda = cx + x * raio;
            const topo = cy - y * raio;
            if (esquerda < -12 || esquerda > 2 * cx + 12 || topo < -12 || topo > 2 * cy + 12) continue;
            const estimado = p.tipo === 'estimado';
            const porto = p.tipo === 'porto' || p.tipo === 'origem' || p.tipo === 'destino';
            const cor = estimado ? '#ffc46c' : porto ? '#d8a3ff' : '#67caff';
            if (p.contorno) {
                ctx.beginPath();
                tracarArcos(ctx, p.contorno, camera, medida);
                ctx.setLineDash([4, 3]);
                ctx.lineWidth = 1.5;
                ctx.strokeStyle = cor;
                ctx.stroke();
                ctx.setLineDash([]);
            }
            ctx.beginPath();
            ctx.arc(esquerda, topo, porto ? 5 : 7, 0, 2 * Math.PI);
            ctx.fillStyle = estimado ? '#714411' : porto ? '#663399' : '#08669e';
            ctx.fill();
            ctx.strokeStyle = cor;
            ctx.lineWidth = 2.5;
            ctx.stroke();
            if (p.rotulo) visiveis.push({ esquerda, topo, estimado, rotulo: p.rotulo });
        }

        ctx.font = '12px system-ui, sans-serif';
        ctx.textBaseline = 'top';
        for (const p of visiveis) {
            const linhas = p.rotulo.split('\n');
            const altura = linhas.length * 16 + 8;
            const largura = Math.min(2 * cx - 16, Math.max(...linhas.map(linha => ctx.measureText(linha).width)) + 16);
            if (largura <= 12 || altura >= 2 * cy - 16) continue;
            const esquerda = Math.max(8, Math.min(2 * cx - largura - 8, p.esquerda - largura / 2));
            const y = p.estimado ? p.topo + 12 : p.topo - altura - 12;
            const topo = Math.max(8, Math.min(2 * cy - altura - 8, y));
            ctx.fillStyle = '#ecf5fbf0';
            ctx.fillRect(esquerda, topo, largura, altura);
            ctx.fillStyle = '#0d2537';
            linhas.forEach((linha, i) => ctx.fillText(linha, esquerda + 8, topo + 4 + i * 16, largura - 16));
        }
    }

    function criar(container, opcoes = {}) {
        if (!container || !container.append) throw new Error('Área do globo não encontrada.');
        const raiz = document.createElement('section');
        raiz.className = 'jk-globo-ais';
        raiz.dataset.estado = 'carregando';
        const estilos = document.createElement('style');
        estilos.textContent = ESTILO;
        const canvas = document.createElement('canvas');
        canvas.tabIndex = 0;
        canvas.setAttribute('aria-label', 'Globo interativo da rota AIS. Use as setas para girar e as teclas mais e menos para aproximar.');
        const ctx = canvas.getContext('2d');
        const telaTextura = document.createElement('canvas');
        const ctxTextura = telaTextura.getContext('2d');
        if (!ctx || !ctxTextura) throw new Error('Globo indisponível no navegador.');

        const rotas = (opcoes.rotas || []).map(rota => ({
            pontos: pontosDosArcos(rota.pontos || []),
            estilo: ESTILOS_ROTA.get(rota.tipo) ??
                (rota.estimada === true ? ESTILO_ESTIMADO_ANTERIOR : ESTILO_CONFIRMADO_ANTERIOR)
        }));
        const marcadores = (opcoes.marcadores || []).flatMap(p => {
            const ponto = coordenada(p.ponto);
            return ponto ? [{
                vetor: vetor(ponto), tipo: p.tipo, rotulo: String(p.rotulo || '').slice(0, 140),
                contorno: contornoIncerteza(ponto, p.raio)
            }] : [];
        });
        const grade = arosDaGrade();
        const credito = document.createElement('p');
        credito.className = 'jk-globo-credito';
        credito.hidden = true;
        const atribuicao = typeof opcoes.atribuicao === 'string' ? { texto: opcoes.atribuicao } : opcoes.atribuicao || CREDITO_EOX;
        if (typeof atribuicao.url === 'string' && atribuicao.url.startsWith('https://')) {
            const link = document.createElement('a');
            link.href = atribuicao.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = atribuicao.texto || CREDITO_EOX.texto;
            credito.append(link);
        } else credito.textContent = atribuicao.texto || CREDITO_EOX.texto;

        const status = document.createElement('p');
        status.className = 'jk-globo-status';
        status.setAttribute('role', 'status');
        status.textContent = 'Carregando imagens de satélite…';
        const ajuda = document.createElement('p');
        ajuda.className = 'jk-globo-ajuda';
        ajuda.textContent = 'Arraste para girar · Setas e +/−';
        const controles = document.createElement('div');
        controles.className = 'jk-globo-zoom';
        function botao(rotulo, texto, fator) {
            const elemento = document.createElement('button');
            elemento.type = 'button';
            elemento.setAttribute('aria-label', rotulo);
            elemento.textContent = texto;
            elemento.addEventListener('click', () => alterarZoom(fator));
            controles.append(elemento);
        }
        botao('Aproximar globo', '+', 1.25);
        botao('Afastar globo', '−', 0.8);
        raiz.append(estilos, canvas, status, controles, ajuda, credito);
        container.replaceChildren(raiz);

        let centro = coordenada(opcoes.centro) || [0, 0];
        let zoom = 1;
        let origemTextura = null;
        let imagemTextura;
        let largura = 0;
        let altura = 0;
        let escala = 1;
        let quadro = 0;
        let arrasto = null;
        let destruido = false;

        function redesenhar() {
            if (!quadro && !destruido) quadro = requestAnimationFrame(pintar);
        }

        function pintar() {
            quadro = 0;
            if (destruido || !largura || !altura) return;
            const [lat, lon] = centro.map(valor => valor * RAD);
            const camera = { lon, sinLat: Math.sin(lat), cosLat: Math.cos(lat), sinLon: Math.sin(lon), cosLon: Math.cos(lon) };
            const cx = largura / 2;
            const cy = altura / 2;
            const raio = Math.max(12, Math.min(cx, cy) - 12) * zoom;
            const medida = [cx, cy, raio];
            ctx.setTransform(escala, 0, 0, escala, 0, 0);
            ctx.clearRect(0, 0, largura, altura);
            const fundoEsfera = ctx.createRadialGradient(cx - raio / 4, cy - raio / 4, raio / 6, cx, cy, raio);
            fundoEsfera.addColorStop(0, '#1d5168');
            fundoEsfera.addColorStop(1, '#10283c');
            ctx.beginPath();
            ctx.arc(cx, cy, raio, 0, Math.PI * 2);
            ctx.fillStyle = fundoEsfera;
            ctx.fill();
            if (origemTextura) {
                const esquerda = Math.max(0, Math.floor(cx - raio));
                const topo = Math.max(0, Math.floor(cy - raio));
                const recorte = {
                    esquerda, topo,
                    largura: Math.min(largura, Math.ceil(cx + raio)) - esquerda,
                    altura: Math.min(altura, Math.ceil(cy + raio)) - topo
                };
                const fator = Math.min(1, (arrasto ? 350 : 620) / Math.max(recorte.largura, recorte.altura));
                const w = Math.max(1, Math.round(recorte.largura * fator));
                const h = Math.max(1, Math.round(recorte.altura * fator));
                if (telaTextura.width !== w || telaTextura.height !== h || !imagemTextura) {
                    telaTextura.width = w;
                    telaTextura.height = h;
                    imagemTextura = ctxTextura.createImageData(w, h);
                }
                desenharTextura(imagemTextura, origemTextura, camera, medida, recorte);
                ctxTextura.putImageData(imagemTextura, 0, 0);
                ctx.save();
                ctx.clip();
                ctx.drawImage(telaTextura, esquerda, topo, recorte.largura, recorte.altura);
                ctx.restore();
            } else {
                ctx.beginPath();
                for (const aro of grade) tracarArcos(ctx, aro, camera, medida);
                ctx.strokeStyle = '#94c8d35c';
                ctx.lineWidth = 1;
                ctx.stroke();
            }
            ctx.beginPath();
            ctx.arc(cx, cy, raio, 0, Math.PI * 2);
            ctx.strokeStyle = '#9dcfeaa6';
            ctx.lineWidth = 1.2;
            ctx.stroke();
            ctx.lineCap = ctx.lineJoin = 'round';
            for (const rota of rotas) {
                ctx.beginPath();
                tracarArcos(ctx, rota.pontos, camera, medida);
                ctx.setLineDash(rota.estilo.traco);
                ctx.strokeStyle = '#111828b8';
                ctx.lineWidth = 5;
                ctx.stroke();
                ctx.strokeStyle = rota.estilo.cor;
                ctx.lineWidth = 2.7;
                ctx.stroke();
            }
            ctx.setLineDash([]);
            marcarPontos(ctx, marcadores, camera, medida);
        }

        function redimensionar() {
            if (destruido) return;
            largura = raiz.clientWidth;
            altura = raiz.clientHeight;
            escala = Math.min(global.devicePixelRatio || 1, 2);
            canvas.width = Math.max(1, Math.round(largura * escala));
            canvas.height = Math.max(1, Math.round(altura * escala));
            redesenhar();
        }

        function centralizar(ponto) {
            const validado = coordenada(ponto);
            if (!validado) return;
            centro = validado;
            redesenhar();
        }

        function girar(dLat, dLon) {
            centro = [Math.max(-90, Math.min(90, centro[0] + dLat)), (centro[1] + dLon + 540) % 360 - 180];
            redesenhar();
        }

        function alterarZoom(fator) {
            zoom = Math.max(0.75, Math.min(8, zoom * fator));
            redesenhar();
        }

        canvas.addEventListener('keydown', evento => {
            if (evento.altKey || evento.metaKey || evento.ctrlKey) return;
            const passo = 10 / Math.sqrt(zoom);
            if (evento.key === 'ArrowLeft') girar(0, -passo);
            else if (evento.key === 'ArrowRight') girar(0, passo);
            else if (evento.key === 'ArrowUp') girar(passo, 0);
            else if (evento.key === 'ArrowDown') girar(-passo, 0);
            else if (evento.key === '+' || evento.key === '=') alterarZoom(1.25);
            else if (evento.key === '-') alterarZoom(0.8);
            else return;
            evento.preventDefault();
        });
        canvas.addEventListener('wheel', evento => {
            if (document.activeElement !== canvas || evento.ctrlKey || !evento.deltaY) return;
            evento.preventDefault();
            alterarZoom(evento.deltaY < 0 ? 1.16 : 1 / 1.16);
        }, { passive: false });
        canvas.addEventListener('pointerdown', evento => {
            if (arrasto || evento.button !== 0) return;
            canvas.focus({ preventScroll: true });
            canvas.setPointerCapture(evento.pointerId);
            arrasto = { id: evento.pointerId, x: evento.clientX, y: evento.clientY };
        });
        canvas.addEventListener('pointermove', evento => {
            if (arrasto?.id !== evento.pointerId) return;
            const grausPorPixel = 120 / (Math.max(100, Math.min(largura, altura)) * zoom);
            girar((evento.clientY - arrasto.y) * grausPorPixel, (arrasto.x - evento.clientX) * grausPorPixel);
            arrasto.x = evento.clientX;
            arrasto.y = evento.clientY;
        });
        const soltar = evento => {
            if (arrasto?.id !== evento.pointerId) return;
            arrasto = null;
            redesenhar();
        };
        for (const tipo of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(tipo, soltar);

        const observador = typeof ResizeObserver === 'function' ? new ResizeObserver(redimensionar) : null;
        if (observador) observador.observe(raiz);
        else global.addEventListener('resize', redimensionar);
        redimensionar();

        const mosaico = mosaicoEOX(opcoes.tilesUrl || TILES_EOX);
        const pronto = mosaico.pronta.then(textura => {
            if (destruido) return false;
            origemTextura = textura;
            credito.hidden = !textura;
            status.hidden = !!textura;
            status.textContent = textura ? '' : 'Imagem de satélite indisponível. Grade e rota exibidas.';
            raiz.dataset.estado = textura ? 'satelite' : 'grade';
            redesenhar();
            return !!textura;
        });

        function destruir() {
            if (destruido) return;
            destruido = true;
            cancelAnimationFrame(quadro);
            mosaico.cancelar();
            observador?.disconnect();
            global.removeEventListener('resize', redimensionar);
            raiz.remove();
        }
        return { destruir, centralizar, redimensionar, pronto };
    }

    global.JKGloboAis = Object.freeze({ criar });
})(window);
