"""Posições AIS confirmadas e estimativas para o mapa de Importações."""

from __future__ import annotations

import math
import os
import re
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from threading import Lock
from typing import Any, Callable, Mapping
from urllib.parse import urljoin, urlsplit

import requests
from bs4 import BeautifulSoup

from backend.services.importacoes_ais_publico import ler_digitraffic, ler_kystverket
from backend.services.importacoes_tracking import (
    ErroRastreamentoNavio,
    identificar_navio,
    rastrear_navio_datalastic,
)

SHIPTRAIL_URL = "https://shiptrail.io/vessel/"
WINGO_VESSEL_URL = "https://wingo-marine.com/api/public/v1/vessels/"
_TIMEOUT = 5
_TRAJETO_MAXIMO = 40
_RETENCAO = timedelta(days=7)
_LIMITE_SINAL_GRATUITO = timedelta(days=2)
RegistroPosicao = tuple[datetime, dict[str, Any]]
_HISTORICO: OrderedDict[str, list[RegistroPosicao]] = OrderedDict()
_HISTORICO_LOCK = Lock()


def _texto(valor: Any) -> str:
    return str(valor or "").strip()


def _instante(valor: Any) -> datetime:
    texto = _texto(valor)
    if not re.match(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}", texto):
        raise ValueError("Horário da posição ausente")
    instante = datetime.fromisoformat(texto)
    return instante.replace(tzinfo=instante.tzinfo or timezone.utc).astimezone(timezone.utc)


def _posicao(
    *, provedor: str, nome_fonte: str, navio: dict[str, Any], url: str = "", **posicao: Any
) -> dict[str, Any]:
    return {
        "status": "ok",
        "provider": {"id": provedor, "nome": nome_fonte, "url": url},
        "navio": navio,
        "posicao": posicao,
        "viagem": {},
        "cached": False,
    }


def _destino_shiptrail(pagina: BeautifulSoup) -> str:
    # O bloco Voyage da ficha descreve a viagem exibida com o último sinal.
    destinos = [
        rotulo.find_next_sibling()
        for rotulo in pagina.select("section.s-voyage > dl.leg > dt")
        if rotulo.get_text(" ", strip=True) == "To"
    ]
    if len(destinos) != 1 or destinos[0] is None or destinos[0].name != "dd":
        return ""
    links = destinos[0].find_all("a", href=True, recursive=False)
    if len(links) != 1:
        return ""
    porto = re.fullmatch(r"/port/([a-z]{2}[a-z0-9]{3})-[a-z0-9-]+", links[0]["href"])
    return porto[1].upper() if porto else ""


def _ler_shiptrail(http_get, *, imo: str, mmsi: str) -> dict[str, Any] | None:
    url = SHIPTRAIL_URL + mmsi
    resposta = http_get(url, timeout=_TIMEOUT, allow_redirects=False)
    if resposta.is_redirect:
        url = urljoin(url, resposta.headers.get("Location", ""))
        partes = urlsplit(url)
        if (
            partes.scheme != "https"
            or partes.netloc != "shiptrail.io"
            or not re.fullmatch(rf"/vessel/{mmsi}-[a-z0-9-]+", partes.path)
            or partes.query
            or partes.fragment
        ):
            return None
        resposta = http_get(url, timeout=_TIMEOUT, allow_redirects=False)
    if resposta.status_code != 200:
        return None

    pagina = BeautifulSoup(resposta.text, "html.parser")
    identidade = {}
    for campo in pagina.select("p.ids span"):
        valor = campo.find("b")
        if valor is not None:
            chave = campo.get_text(" ", strip=True).partition(" ")[0]
            identidade[chave] = valor.get_text(strip=True)
    if identidade.get("MMSI") != mmsi or (imo and identidade.get("IMO") != imo):
        return None
    marcador = pagina.select_one(f'.s-where [data-lat][data-lon][data-mmsi="{mmsi}"]')
    sinal = pagina.select_one("p.status small time[datetime]")
    titulo = pagina.find("h1")
    if marcador is None or sinal is None or not sinal.parent.get_text(" ", strip=True).startswith("Last report "):
        return None

    resultado = _posicao(
        provedor="shiptrail",
        nome_fonte="Shiptrail",
        url=url,
        navio={
            "nome": titulo.get_text(" ", strip=True) if titulo else "",
            "imo": identidade.get("IMO", ""),
            "mmsi": mmsi,
        },
        latitude=marcador["data-lat"],
        longitude=marcador["data-lon"],
        atualizada_em_utc=sinal["datetime"],
    )
    if destino := _destino_shiptrail(pagina):
        resultado["viagem"]["destino"] = destino
    return resultado


def _velocidade_ais(valor: Any) -> float | None:
    if isinstance(valor, bool):
        return None
    try:
        velocidade = float(valor)
    except (TypeError, ValueError, OverflowError):
        return None
    return velocidade if 0 <= velocidade <= 102.2 else None


def _ler_wingo(http_get, *, chave: str, valor: str) -> dict[str, Any] | None:
    resposta = http_get(
        WINGO_VESSEL_URL + valor,
        headers={"Accept": "application/json", "X-API-Key": chave},
        timeout=_TIMEOUT,
        allow_redirects=False,
    )
    if resposta.status_code != 200:
        return None
    dados = resposta.json()
    if (
        not isinstance(dados, Mapping)
        or dados.get("unverified") is not False
        or "positionAccuracyM" not in dados
    ):
        return None
    resultado = _posicao(
        provedor="wingo",
        nome_fonte="Wingo Marine",
        navio={
            "nome": _texto(dados.get("name")),
            "imo": _texto(dados.get("imo")),
            "mmsi": _texto(dados.get("mmsi")),
        },
        latitude=dados.get("lat"),
        longitude=dados.get("lon"),
        atualizada_em_utc=dados.get("positionTs"),
        velocidade_nos=_velocidade_ais(dados.get("sog")),
        curso_graus=dados.get("cog"),
        proa_graus=dados.get("heading"),
    )
    situacao = _texto(dados.get("navStatus"))
    if situacao in ("1", "5", "6"):
        resultado["posicao"]["status_navegacao"] = {"1": "Fundeado", "5": "Atracado", "6": "Encalhado"}[situacao]
    if dados["positionAccuracyM"] is not None:
        resultado["posicao"]["raio_metros"] = dados["positionAccuracyM"]
    resultado["viagem"] = {"destino": _texto(dados.get("destination")), "eta_utc": _texto(dados.get("eta"))}
    return resultado


@lru_cache(maxsize=256)
def _consultar_com_cache(fonte, janela: int, **argumentos):
    """Reutiliza respostas na janela de um minuto, inclusive em cliques de outros clientes."""
    return fonte(requests.get, **argumentos)


def _validar_posicao(
    resultado: dict[str, Any] | None, *, tipo: str, valor: str, agora: datetime
) -> RegistroPosicao | None:
    if not resultado or resultado["navio"].get(tipo) != valor:
        return None
    posicao = resultado["posicao"]
    try:
        if isinstance(posicao["latitude"], bool) or isinstance(posicao["longitude"], bool):
            return None
        latitude = float(posicao["latitude"])
        longitude = float(posicao["longitude"])
        sinal = _instante(posicao["atualizada_em_utc"])
        if "raio_metros" in posicao:
            raio = posicao["raio_metros"]
            if type(raio) not in (int, float) or not math.isfinite(raio) or raio <= 0:
                return None
    except (KeyError, TypeError, ValueError, OverflowError):
        return None
    if not (-90 <= latitude <= 90 and -180 <= longitude <= 180 and sinal <= agora):
        return None
    resultado = {
        **resultado,
        "identificador": {"tipo": tipo, "valor": valor},
        "posicao": {**posicao, "latitude": latitude, "longitude": longitude, "atualizada_em_utc": sinal.isoformat()},
    }
    return sinal, resultado


def _consultar_fonte(
    consulta: Callable[[], dict[str, Any] | None], *, tipo: str, valor: str, agora: datetime
) -> RegistroPosicao | None:
    try:
        resultado = consulta()
    except (ErroRastreamentoNavio, requests.RequestException, ValueError):
        return None
    return _validar_posicao(resultado, tipo=tipo, valor=valor, agora=agora)


def _consultar_fontes_gratuitas(
    fontes: tuple[tuple[str, Callable[[], dict[str, Any] | None]], ...],
    *,
    imo: str,
    mmsi: str,
    agora: datetime,
    mmsi_confirmado: bool,
) -> tuple[list[RegistroPosicao], list[dict[str, Any]]]:
    def ler(consulta):
        return _consultar_fonte(consulta, tipo="mmsi", valor=mmsi, agora=agora)

    with ThreadPoolExecutor(max_workers=len(fontes)) as executor:
        respostas = list(executor.map(ler, (consulta for _, consulta in fontes)))

    # Uma fonte que só publica MMSI pode ser usada se o vínculo com o IMO
    # for confirmado por outra resposta ou pela fonte que identificou o MMSI.
    mmsi_confirmado = mmsi_confirmado or any(
        registro is not None and registro[1]["navio"].get("imo") == imo for registro in respostas
    )
    registros = []
    resumo = []
    for (nome, _), registro in zip(fontes, respostas):
        if registro is not None and imo:
            sinal, posicao = registro
            imo_da_fonte = _texto(posicao["navio"].get("imo"))
            if imo_da_fonte == imo or (not imo_da_fonte and mmsi_confirmado):
                registro = sinal, {
                    **posicao,
                    "identificador": {"tipo": "imo", "valor": imo},
                    "navio": {**posicao["navio"], "imo": imo},
                }
            else:
                registro = None
        if registro is not None:
            registros.append(registro)
        resumo.append({"nome": nome, "atualizada_em_utc": registro[0].isoformat() if registro else None})

    return registros, resumo


def _selecionar_posicao(
    tipo: str,
    valor: str,
    candidatos: list[RegistroPosicao],
    agora: datetime,
    *,
    gratuita_prioritaria: RegistroPosicao | None = None,
    estimativa: RegistroPosicao | None = None,
) -> dict[str, Any]:
    chave = f"{tipo}:{valor}"
    with _HISTORICO_LOCK:
        anteriores = _HISTORICO.pop(chave, [])
        # Em caso de empate, preserve um único ponto por instante de observação.
        observacoes = dict(anteriores)
        observacoes.update(dict(reversed(candidatos)))
        registros = sorted(observacoes.items())
        if not registros:
            raise ErroRastreamentoNavio(
                "posicao_verificavel_indisponivel",
                "As fontes consultadas não forneceram coordenadas e horário confirmados para este navio.",
                503,
            )
        sinal, mais_recente = gratuita_prioritaria or registros[-1]
        inicio = sinal - _RETENCAO
        trilha = [item for item in registros if inicio <= item[0] <= sinal][-_TRAJETO_MAXIMO:]
        recentes = [item for item in registros if item[0] >= agora - _RETENCAO][-_TRAJETO_MAXIMO:]
        if recentes:
            _HISTORICO[chave] = recentes
            if len(_HISTORICO) > 128:
                _HISTORICO.popitem(last=False)

    mapa = {
        **mais_recente,
        "trajeto": [
            {campo: resultado["posicao"][campo] for campo in ("latitude", "longitude", "atualizada_em_utc")}
            for _, resultado in trilha
        ],
    }
    if estimativa is not None and estimativa[0] > sinal:
        dados_estimados = estimativa[1]
        posicao = dados_estimados["posicao"]
        mapa["posicao_estimada"] = {
            "provider": dados_estimados["provider"],
            "latitude": posicao["latitude"],
            "longitude": posicao["longitude"],
            "atualizada_em_utc": posicao["atualizada_em_utc"],
            "raio_metros": posicao["raio_metros"],
        }
        for campo in ("velocidade_nos", "status_navegacao"):
            if posicao.get(campo) is not None:
                mapa["posicao_estimada"][campo] = posicao[campo]
    return mapa


def rastrear_posicao_mais_recente(
    *,
    imo: str = "",
    mmsi: str = "",
    environ: Mapping[str, str] | None = None,
    http_get=None,
    http_post=None,
    agora: datetime | None = None,
) -> dict[str, Any]:
    tipo, valor = identificar_navio(imo=imo, mmsi=mmsi)
    imo, mmsi = imo.strip(), mmsi.strip()
    ambiente = os.environ if environ is None else environ
    agora = agora or datetime.now(timezone.utc)
    janela = int(time.monotonic() // 60)

    def consultar_validada(consulta):
        return _consultar_fonte(consulta, tipo=tipo, valor=valor, agora=agora)

    def consultar(fonte, **argumentos):
        if http_get is not None:
            return fonte(http_get, **argumentos)
        return _consultar_com_cache(fonte, janela, **argumentos)

    def consultar_datalastic():
        return rastrear_navio_datalastic(imo=imo, mmsi=mmsi, environ=ambiente, http_get=http_get)

    chave_datalastic = _texto(ambiente.get("JK_DATALASTIC_API_KEY") or ambiente.get("DATALASTIC_API_KEY"))
    chave_wingo = _texto(ambiente.get("JK_WINGO_MARINE_API_KEY"))
    mmsi_informado = bool(mmsi)
    confirmadas = []
    if not mmsi_informado and chave_datalastic:
        identificada = consultar_validada(consultar_datalastic)
        if identificada is not None:
            confirmadas.append(identificada)
            mmsi_candidato = _texto(identificada[1]["navio"].get("mmsi"))
            if re.fullmatch(r"[0-9]{9}", mmsi_candidato):
                mmsi = mmsi_candidato

    gratuitas, resumo_gratuito = [], []
    if mmsi:
        fontes_gratuitas = (
            ("Shiptrail", lambda: consultar(_ler_shiptrail, imo=imo, mmsi=mmsi)),
            ("Fintraffic Digitraffic", lambda: consultar(ler_digitraffic, imo=imo, mmsi=mmsi)),
            ("Kystverket", lambda: consultar(ler_kystverket, imo=imo, mmsi=mmsi, http_post=http_post or http_get)),
        )
        gratuitas, resumo_gratuito = _consultar_fontes_gratuitas(
            fontes_gratuitas, imo=imo, mmsi=mmsi, agora=agora, mmsi_confirmado=not mmsi_informado
        )

    confirmadas[:0] = gratuitas
    gratuita = max(gratuitas, key=lambda registro: registro[0], default=None)
    if gratuita is not None and agora - gratuita[0] <= _LIMITE_SINAL_GRATUITO:
        mapa = _selecionar_posicao(tipo, valor, confirmadas, agora, gratuita_prioritaria=gratuita)
        return {**mapa, "fontes_gratuitas": resumo_gratuito}

    fontes = []
    if mmsi_informado and chave_datalastic:
        fontes.append(consultar_datalastic)
    # Um sinal gratuito indisponível não comprova atraso de mais de dois dias.
    if gratuita is not None and chave_wingo:
        fontes.append(lambda: consultar(_ler_wingo, chave=chave_wingo, valor=valor))

    estimativa = None
    if fontes:
        with ThreadPoolExecutor(max_workers=len(fontes)) as executor:
            for registro in executor.map(consultar_validada, fontes):
                if registro is None:
                    continue
                if "raio_metros" in registro[1]["posicao"]:
                    estimativa = registro
                else:
                    confirmadas.append(registro)

    mapa = _selecionar_posicao(tipo, valor, confirmadas, agora, estimativa=estimativa)
    return {**mapa, "fontes_gratuitas": resumo_gratuito}
