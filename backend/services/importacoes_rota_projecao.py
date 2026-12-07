"""Vincula uma coordenada a um arco da rede marítima para fins de estimativa."""

from __future__ import annotations

from math import atan2, cos, dist, floor, radians, sin, sqrt
from threading import Lock
from typing import NamedTuple

_Vetor = tuple[float, float, float]
_Vetores = tuple[_Vetor, ...]
_Vizinhos = tuple[list[tuple[int, int]], ...]
_Conexoes = tuple[tuple[int, int], ...]

_DIVISOES = 8
_TOLERANCIA = 1e-12


class _Aresta(NamedTuple):
    origem: int
    destino: int
    peso: int
    tangente: _Vetor
    seno: float
    cosseno: float
    angulo: float


class _Grupo(NamedTuple):
    centro: _Vetor
    raio: float
    arestas: list[_Aresta]


_indice: tuple[_Vetores, _Vizinhos, tuple[_Grupo, ...]] | None = None
_indice_lock = Lock()


def _escalar(a: _Vetor, b: _Vetor) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _montar_indice(vetores: _Vetores, vizinhos: _Vizinhos) -> tuple[_Grupo, ...]:
    grupos: dict[tuple[int, int, int], _Grupo] = {}
    for origem, (a, proximos) in enumerate(zip(vetores, vizinhos)):
        for destino, peso in proximos:
            if destino <= origem:
                continue

            b = vetores[destino]
            cosseno = _escalar(a, b)
            tx, ty, tz = (b[i] - cosseno * a[i] for i in range(3))
            seno = sqrt(tx * tx + ty * ty + tz * tz)
            # Pontos coincidentes ou antípodas não definem um arco navegável único.
            if seno <= _TOLERANCIA:
                tangente = (0.0, 0.0, 0.0)
                angulo = 0.0
                meio = a
                raio_aresta = dist(a, b)
            else:
                tangente = (tx / seno, ty / seno, tz / seno)
                angulo = atan2(seno, cosseno)
                mx, my, mz = (a[i] + b[i] for i in range(3))
                modulo = sqrt(mx * mx + my * my + mz * mz)
                meio = (mx / modulo, my / modulo, mz / modulo)
                raio_aresta = 2 * sin(angulo / 4)

            chave = tuple(floor(componente * _DIVISOES) for componente in meio)
            grupo = grupos.get(chave)
            if grupo is None:
                centro = tuple((i + 0.5) / _DIVISOES for i in chave)
                grupo = grupos[chave] = _Grupo(centro, 0.0, [])
            grupo.arestas.append(_Aresta(origem, destino, peso, tangente, seno, cosseno, angulo))
            # A esfera do grupo contém a aresta inteira, inclusive o interior do arco.
            raio = dist(grupo.centro, meio) + raio_aresta
            if raio > grupo.raio:
                grupos[chave] = _Grupo(grupo.centro, raio, grupo.arestas)
    return tuple(grupos.values())


def _obter_indice(vetores: _Vetores, vizinhos: _Vizinhos) -> tuple[_Grupo, ...]:
    global _indice
    with _indice_lock:
        # O grafo é carregado uma vez pelo serviço e suas adjacências são somente leitura.
        if _indice is None or _indice[0] is not vetores or _indice[1] is not vizinhos:
            _indice = (vetores, vizinhos, _montar_indice(vetores, vizinhos))
        return _indice[2]


def projetar_posicao(
    latitude: float, longitude: float, vetores: _Vetores, vizinhos: _Vizinhos
) -> _Conexoes:
    """Retorna os acessos ao corredor mais próximo, em milésimos de milha náutica."""
    if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
        return ()

    lat, lon = radians(latitude), radians(longitude)
    horizontal = cos(lat)
    ponto = (horizontal * cos(lon), horizontal * sin(lon), sin(lat))

    grupos = sorted(
        ((max(0.0, dist(ponto, grupo.centro) - grupo.raio), grupo)
         for grupo in _obter_indice(vetores, vizinhos)),
        key=lambda par: par[0],
    )
    conexoes: _Conexoes = ()
    maior_alinhamento = -2.0
    for distancia_minima, grupo in grupos:
        if distancia_minima ** 2 > 2 - 2 * maior_alinhamento + _TOLERANCIA:
            break
        for aresta in grupo.arestas:
            inicio = _escalar(ponto, vetores[aresta.origem])
            fim = _escalar(ponto, vetores[aresta.destino])
            if inicio > maior_alinhamento:
                maior_alinhamento = inicio
                conexoes = ((aresta.origem, 0),)
            if fim > maior_alinhamento:
                maior_alinhamento = fim
                conexoes = ((aresta.destino, 0),)
            if not aresta.angulo:
                continue

            avanco = _escalar(ponto, aresta.tangente)
            # A perpendicular só incide no arco menor entre os dois vértices se
            # estiver à frente da origem e antes do destino no plano do círculo.
            if avanco <= _TOLERANCIA or aresta.seno * inicio - aresta.cosseno * avanco <= _TOLERANCIA:
                continue
            alinhamento = sqrt(inicio * inicio + avanco * avanco)
            if alinhamento > maior_alinhamento:
                fracao = atan2(avanco, inicio) / aresta.angulo
                custo_origem = round(aresta.peso * fracao)
                maior_alinhamento = alinhamento
                conexoes = ((aresta.origem, custo_origem), (aresta.destino, aresta.peso - custo_origem))
    return conexoes
