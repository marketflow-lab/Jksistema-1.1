"""Estimativa de rotas entre portos sobre a rede marítima offline do Eurostat."""

from __future__ import annotations

import gzip
import heapq
import json
import math
import re
import unicodedata
from functools import lru_cache
from itertools import chain
from pathlib import Path
from typing import NamedTuple

from backend.services.importacoes_rota_projecao import projetar_posicao

_DADOS = Path(__file__).with_name("importacoes_rota_dados")
_FONTE = "Eurostat SeaRoute / MARNET · NGA World Port Index"
MAX_PONTOS_NAVIO = 41
_RAIO_TERRA_MN = 3440.065
_DISTANCIA_MAXIMA_DO_PORTO_MN = 50
_ALINHAMENTO_MINIMO = math.cos(_DISTANCIA_MAXIMA_DO_PORTO_MN / _RAIO_TERRA_MN)


class _Porto(NamedTuple):
    nome: str
    codigo: str
    latitude: float
    longitude: float


def _normalizar(texto: str) -> str:
    ascii_texto = unicodedata.normalize("NFKD", texto).encode("ascii", "ignore").decode()
    return " ".join(re.findall(r"[A-Z0-9]+", ascii_texto.upper()))


@lru_cache(maxsize=1)
def _catalogo() -> dict[str, set[_Porto]]:
    with (_DADOS / "portos-wpi.json").open(encoding="utf-8") as arquivo:
        registros = json.load(arquivo)

    # Porto de Singapura, SG SIN do UN/LOCODE: 0117N 10351E.
    registros.append(("Singapura", "Singapore", "SGSIN", "Singapore", 1.283333, 103.85))

    catalogo: dict[str, set[_Porto]] = {}
    for nome, nome_alternativo, codigo, pais, latitude, longitude in registros:
        porto = _Porto(nome, codigo, latitude, longitude)
        chaves = [codigo]
        nomes = [nome, *nome_alternativo.split(";"), *re.findall(r"\(([^()]+)\)", nome)]
        for nome_busca in nomes:
            if apelido := _normalizar(nome_busca):
                chaves.extend((apelido, f"{apelido} {pais}", f"{apelido} {codigo[:2]}"))
                # Em nomes japoneses do WPI, "Ko" indica o porto da cidade.
                if codigo.startswith("JP") and apelido.endswith(" KO"):
                    cidade = apelido[:-3]
                    chaves.extend((cidade, f"{cidade} {pais}", f"{cidade} JP"))
        for chave in chaves:
            catalogo.setdefault(_normalizar(chave), set()).add(porto)
    return catalogo


def _resolver_porto(texto: str | None) -> _Porto | None:
    if not isinstance(texto, str) or len(texto) > 150:
        return None
    consulta = re.sub(r"^(?:PORTO DE |PORTO DO |PORT OF )", "", _normalizar(texto))
    catalogo = _catalogo()
    candidatos = catalogo.get(consulta)
    if candidatos is None and re.fullmatch(r"[A-Z]{2} [A-Z0-9]{3}", consulta):
        candidatos = catalogo.get(consulta.replace(" ", ""))
    return next(iter(candidatos)) if candidatos and len(candidatos) == 1 else None


def _resolver_destinos(destino_ais: str | None, porto_destino: str) -> tuple[_Porto | None, _Porto | None]:
    if isinstance(destino_ais, str) and len(destino_ais) <= 150:
        texto = destino_ais.replace("→", ">")
        if "<" not in texto and "↔" not in texto and texto.count(">") <= 1:
            # O formato IMO informa origem à esquerda e próxima escala à direita.
            destino_ais = texto.rsplit(">", 1)[-1].strip().removeprefix("===")
        else:
            destino_ais = None

    # Aceita o nome local do país quando o texto o apresenta como qualificador.
    if isinstance(porto_destino, str):
        porto_destino = re.sub(
            r"(?:[,/-]\s*BRASIL|\(\s*BRASIL\s*\))\s*$", " BR", porto_destino, flags=re.I
        )
    return _resolver_porto(destino_ais), _resolver_porto(porto_destino)


def _comparar_portos(ais: _Porto | None, jk: _Porto | None) -> dict:
    status = "indeterminado"
    if ais is not None and jk is not None:
        status = "mesmo_porto" if ais.codigo == jk.codigo else "portos_distintos"
    return {
        "status": status,
        "porto_ais": {"nome": ais.nome, "codigo": ais.codigo} if ais else None,
        "porto_jk": {"nome": jk.nome, "codigo": jk.codigo} if jk else None,
    }


def comparar_destino_ais(destino_ais: str | None, porto_destino: str) -> dict:
    """Compara o porto informado no AIS com o POD pela identidade no catálogo."""
    return _comparar_portos(*_resolver_destinos(destino_ais, porto_destino))


def incluir_destino_mapa(mapa: dict, porto_destino: str) -> dict:
    destino_ais = (mapa.get("viagem") or {}).get("destino")
    ais, jk = _resolver_destinos(destino_ais, porto_destino)
    resultado = {**mapa, "comparacao_destino": _comparar_portos(ais, jk)}
    porto = jk if porto_destino.strip() else ais
    if porto:
        try:
            trecho = _trecho_ate_destino(mapa, porto)
        except (OSError, ValueError):
            # A ausência da rede local não impede a consulta das posições.
            trecho = None
        if trecho:
            resultado["trecho_destino"] = trecho
    return resultado


def _vetor_unitario(latitude: float, longitude: float) -> tuple[float, float, float]:
    lat, lon = math.radians(latitude), math.radians(longitude)
    return math.cos(lat) * math.cos(lon), math.cos(lat) * math.sin(lon), math.sin(lat)


class _Rede(NamedTuple):
    coordenadas: tuple[tuple[float, float], ...]
    vetores: tuple[tuple[float, float, float], ...]
    vizinhos: tuple[list[tuple[int, int]], ...]


@lru_cache(maxsize=1)
def _rede() -> _Rede:
    with gzip.open(_DADOS / "rede-eurostat.json.gz", mode="rt", encoding="utf-8") as arquivo:
        dados = json.load(arquivo)
    coordenadas = tuple((lat / 10_000, lon / 10_000) for lat, lon in dados["nos"])
    vizinhos: list[list[tuple[int, int]]] = [[] for _ in coordenadas]
    for origem, destino, peso in dados["trechos"]:
        vizinhos[origem].append((destino, peso))
        vizinhos[destino].append((origem, peso))
    vetores = tuple(_vetor_unitario(lat, lon) for lat, lon in coordenadas)
    return _Rede(coordenadas, vetores, tuple(vizinhos))


@lru_cache(maxsize=512)
def _no_proximo(porto: _Porto) -> int | None:
    rede = _rede()
    x, y, z = _vetor_unitario(porto.latitude, porto.longitude)
    alinhamento, indice = max(
        (x * nx + y * ny + z * nz, indice)
        for indice, (nx, ny, nz) in enumerate(rede.vetores)
    )
    return indice if alinhamento >= _ALINHAMENTO_MINIMO else None


_Coordenada = tuple[float, float]
_Conexoes = tuple[tuple[int, int], ...]


class _Passagem(NamedTuple):
    coordenada: _Coordenada
    conexoes: _Conexoes


@lru_cache(maxsize=128)
def _menor_caminho_conectado(partidas: _Conexoes, chegadas: _Conexoes) -> tuple[int, ...]:
    vizinhos = _rede().vizinhos
    chegada_virtual = len(vizinhos)
    custos_chegada = dict(chegadas)
    distancias = dict(partidas)
    anteriores: dict[int, int] = {}
    fila = [(distancia, no) for no, distancia in partidas]
    heapq.heapify(fila)

    while fila:
        distancia, no = heapq.heappop(fila)
        if distancia != distancias[no]:
            continue
        if no == chegada_virtual:
            caminho = [anteriores[no]]
            while caminho[-1] in anteriores:
                caminho.append(anteriores[caminho[-1]])
            return tuple(reversed(caminho))

        custo_chegada = custos_chegada.get(no)
        saida = () if custo_chegada is None else ((chegada_virtual, custo_chegada),)
        for proximo, peso in chain(vizinhos[no], saida):
            alternativa = distancia + peso
            if alternativa < distancias.get(proximo, math.inf):
                distancias[proximo] = alternativa
                anteriores[proximo] = no
                heapq.heappush(fila, (alternativa, proximo))
    return ()


def _menor_caminho(origem: int, destino: int) -> tuple[int, ...]:
    return _menor_caminho_conectado(((origem, 0),), ((destino, 0),))


@lru_cache(maxsize=512)
def _passagem_navio(coordenada: _Coordenada) -> _Passagem:
    rede = _rede()
    conexoes = projetar_posicao(*coordenada, rede.vetores, rede.vizinhos)
    return _Passagem(coordenada, conexoes)


def _caminho_pelo_navio(
    partida: int | None, chegada: int, pontos_navio: tuple[_Coordenada, ...]
) -> tuple[list[_Coordenada], int | None]:
    coordenadas = _rede().coordenadas
    passagens = [_passagem_navio(coordenada) for coordenada in pontos_navio]
    if partida is not None:
        passagens.insert(0, _Passagem(coordenadas[partida], ((partida, 0),)))
    passagens.append(_Passagem(coordenadas[chegada], ((chegada, 0),)))
    pontos = [passagens[0].coordenada]
    indice_ultima_posicao = None
    for etapa, (inicio, fim) in enumerate(zip(passagens, passagens[1:]), start=1):
        if etapa == len(passagens) - 1:
            indice_ultima_posicao = len(pontos) - 1
        # Dois pontos na mesma aresta podem ser ligados pela própria passagem.
        # Desviar até um vértice e retornar desenharia uma volta artificial.
        nos_inicio = {no for no, _ in inicio.conexoes}
        nos_fim = {no for no, _ in fim.conexoes}
        trecho: tuple[_Coordenada, ...] = ()
        if nos_inicio != nos_fim:
            caminho = _menor_caminho_conectado(inicio.conexoes, fim.conexoes)
            if not caminho:
                return [], None
            trecho = tuple(coordenadas[no] for no in caminho)
        for coordenada in (*trecho, fim.coordenada):
            if coordenada != pontos[-1]:
                pontos.append(coordenada)
    return pontos, indice_ultima_posicao


def _distancia_mn(a: _Coordenada, b: _Coordenada) -> float:
    corda = math.dist(_vetor_unitario(*a), _vetor_unitario(*b))
    return 2 * _RAIO_TERRA_MN * math.asin(min(1.0, corda / 2))


def _trecho_ate_destino(mapa: dict, porto: _Porto) -> dict | None:
    """Usa o mesmo trecho final do mapa, inclusive se o porto de origem for desconhecido."""
    campo = "posicao_estimada" if mapa.get("posicao_estimada") else "posicao"
    posicao = mapa.get(campo)
    if not posicao or not posicao.get("atualizada_em_utc"):
        return None
    chegada = _no_proximo(porto)
    if chegada is None:
        return None
    atual = (posicao["latitude"], posicao["longitude"])
    destino = (porto.latitude, porto.longitude)
    anterior = None
    if posicao.get("velocidade_nos") is None:
        if campo == "posicao_estimada":
            anterior = mapa.get("posicao")
        elif len(mapa.get("trajeto", [])) >= 2:
            # O último elemento da trilha já é a posição confirmada atual.
            anterior = mapa["trajeto"][-2]
    vias = ((anterior["latitude"], anterior["longitude"]), atual) if anterior else (atual,)
    pontos, indice = _caminho_pelo_navio(None, chegada, vias)
    if indice is None:
        return None
    # A rede termina em um nó próximo ao porto. Na aproximação final, evite
    # mandar o navio de volta ao nó quando já está mais perto do cais.
    aproximacao = _distancia_mn(pontos[-1], destino)
    direta = _distancia_mn(atual, destino)
    restante = direta if direta <= aproximacao else aproximacao + sum(
        _distancia_mn(a, b) for a, b in zip(pontos[indice:], pontos[indice + 1:])
    )
    trecho = {"referencia": campo, "distancia_mn": restante}
    if anterior:
        trecho["inicio_media_utc"] = anterior["atualizada_em_utc"]
        trecho["percurso_anterior_mn"] = sum(
            _distancia_mn(a, b) for a, b in zip(pontos[:indice], pontos[1:indice + 1])
        )
    return trecho


def calcular_rota_maritima(
    origem: str, destino: str, *, pontos_navio: tuple[_Coordenada, ...] = ()
) -> dict | None:
    """Retorna uma rota estimada com passagem pelas posições informadas."""
    porto_origem, porto_destino = _resolver_porto(origem), _resolver_porto(destino)
    if porto_origem is None or porto_destino is None or porto_origem == porto_destino:
        return None
    partida, chegada = _no_proximo(porto_origem), _no_proximo(porto_destino)
    if partida is None or chegada is None or partida == chegada:
        return None
    indice_ultima_posicao = None
    if pontos_navio:
        if len(pontos_navio) > MAX_PONTOS_NAVIO or any(
            not (-90 <= latitude <= 90 and -180 <= longitude <= 180) for latitude, longitude in pontos_navio
        ):
            return None
        pontos, indice_ultima_posicao = _caminho_pelo_navio(partida, chegada, pontos_navio)
    else:
        coordenadas = _rede().coordenadas
        pontos = [coordenadas[no] for no in _menor_caminho(partida, chegada)]
    if not pontos:
        return None
    return {
        "origem": porto_origem._asdict(),
        "destino": porto_destino._asdict(),
        "pontos": [{"latitude": latitude, "longitude": longitude} for latitude, longitude in pontos],
        "fonte": _FONTE,
        "ancorada_em_ais": bool(pontos_navio),
        "indice_ultima_posicao": indice_ultima_posicao,
    }
