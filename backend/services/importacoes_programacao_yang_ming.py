"""Consulta de escalas na programação pública de navios da Yang Ming."""

from __future__ import annotations

import re
import time
import unicodedata
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from threading import Lock
from typing import Any, Callable

import requests

from backend.services.importacoes_rota_maritima import comparar_destino_ais


_ORIGEM = "https://www.yangming.com"
_PORTAL = _ORIGEM + "/en/ebusiness/vessel_schedule?vessel="
_FONTE = "Yang Ming · Programação do navio"
_PORTAL_ACESSO = "Public/GetBlockStatus"
_FROTA = "Fleet/GetFleets"
_NAVIOS = "VesselTracking/GetVessels"
_FICHA = "VesselTracking/GetVesselInfo"
_PROGRAMACAO = "VesselTracking/GetVesselStatus"
_DURACOES = {_PORTAL_ACESSO: 30, _FROTA: 3600, _NAVIOS: 3600, _FICHA: 3600, _PROGRAMACAO: 300}
_CACHE: OrderedDict[tuple[str, str], tuple[float, Any, datetime]] = OrderedDict()
_CACHE_LOCK = Lock()


def _texto(valor: Any) -> str:
    return " ".join(valor.split()) if isinstance(valor, str) else ""


def _nome(valor: Any) -> str:
    return unicodedata.normalize("NFKD", _texto(valor)).encode("ascii", "ignore").decode().upper()


def _consultar(
    recurso: str, codigo: str = "", *, http_get: Callable[..., Any] | None, agora: datetime
) -> tuple[Any, datetime]:
    chave = (recurso, codigo)
    leitura = time.monotonic()
    if http_get is None:
        with _CACHE_LOCK:
            anterior = _CACHE.get(chave)
            if anterior and anterior[0] > leitura:
                _CACHE.move_to_end(chave)
                return anterior[1], anterior[2]

    dados = None
    try:
        resposta = (http_get or requests.get)(
            f"{_ORIGEM}/api/{recurso}",
            params={"vesselCode": codigo} if codigo else None,
            headers={"Accept": "application/json"},
            timeout=(2, 4),
            allow_redirects=False,
        )
        if (
            resposta.status_code == 200
            and len(resposta.content) <= 750_000
            and resposta.headers.get("Content-Type", "").lower().startswith("application/json")
        ):
            dados = resposta.json()
    except (requests.RequestException, ValueError):
        pass

    if http_get is None:
        with _CACHE_LOCK:
            _CACHE[chave] = (leitura + (_DURACOES[recurso] if dados is not None else 20), dados, agora)
            _CACHE.move_to_end(chave)
            if len(_CACHE) > 128:
                _CACHE.popitem(last=False)
    return dados, agora


def _identificar_navio(consultar: Callable, nome_navio: str, imo: str) -> tuple[str, str, str] | None:
    if imo:
        frota, _ = consultar(_FROTA)
        correspondencias = [
            item for item in frota if isinstance(item, dict) and str(item.get("imoNo", "")) == imo
        ] if isinstance(frota, list) else []
        if correspondencias:
            if len(correspondencias) != 1:
                return None
            item = correspondencias[0]
            nome_oficial = _texto(item.get("vesselName"))
            codigo = _texto(item.get("vessel"))
            if not nome_oficial or (nome_navio and _nome(nome_oficial) != nome_navio):
                return None
            return (codigo, nome_oficial, imo) if re.fullmatch(r"[A-Z0-9]{4}", codigo) else None

    if not nome_navio:
        return None
    navios, _ = consultar(_NAVIOS)
    correspondencias = [
        item for item in navios if isinstance(item, dict) and _nome(item.get("vesselName")) == nome_navio
    ] if isinstance(navios, list) else []
    if len(correspondencias) != 1:
        return None
    item = correspondencias[0]
    codigo = _texto(item.get("vesselCode"))
    if not re.fullmatch(r"[A-Z0-9]{4}", codigo):
        return None
    ficha, _ = consultar(_FICHA, codigo)
    imo_oficial = str(ficha.get("imoNo", "")) if isinstance(ficha, dict) else ""
    if not re.fullmatch(r"[1-9][0-9]{6}", imo_oficial) or (imo and imo != imo_oficial):
        return None
    return codigo, _texto(item["vesselName"]), imo_oficial


def _escalas(bloco: dict) -> list[dict]:
    registros = bloco.get("berthDetail")
    if not isinstance(registros, list):
        return []
    escalas = []
    for registro in registros:
        if not isinstance(registro, dict) or type(registro.get("seq")) is not int:
            continue
        codigo = _texto(registro.get("portCode"))
        porto = _texto(registro.get("portName"))
        if not porto or not re.fullmatch(r"[A-Z]{2}[A-Z0-9]{3}", codigo):
            continue
        try:
            chegada = datetime.strptime(_texto(registro.get("arrivalDate")), "%Y/%m/%d %H:%M")
        except ValueError:
            continue
        status = _texto(registro.get("arrivalStatus")).lower()
        escalas.append({
            "seq": registro["seq"], "codigo": codigo, "porto": porto,
            "terminal": _texto(registro.get("terminal")), "chegada": chegada, "status": status,
            "realizada": status == "actual" or _texto(registro.get("departureStatus")).lower() == "actual",
        })
    return sorted(escalas, key=lambda item: item["seq"])


def _identidade_porto(texto: str) -> tuple[str, str]:
    porto = comparar_destino_ais(None, texto).get("porto_jk")
    if porto:
        return porto["codigo"], ""
    return _nome(texto).replace(" ", ""), _nome(texto)


def _corresponde_porto(escala: dict, identidade: tuple[str, str]) -> bool:
    codigo, nome = identidade
    return escala["codigo"] == codigo or bool(nome and _nome(escala["porto"]) == nome)


def _escalas_no_porto(escalas: list[dict], porto: str) -> list[dict]:
    identidade = _identidade_porto(porto)
    chamadas = [item for item in escalas if _corresponde_porto(item, identidade)]
    return chamadas if len({item["codigo"] for item in chamadas}) <= 1 else []


def _exibir_escala(escala: dict | None) -> dict | None:
    if escala is None:
        return None
    return {
        "porto": escala["porto"], "codigo": escala["codigo"], "terminal": escala["terminal"],
        "chegada": escala["chegada"].isoformat(timespec="minutes"),
        "status": "estimada" if escala["status"] == "estimated" else "planejada",
    }


def buscar_programacao_yang_ming(
    *,
    nome_navio: str = "",
    imo: str = "",
    viagem: str = "",
    origem: str = "",
    destino: str = "",
    http_get: Callable[..., Any] | None = None,
    agora: datetime | None = None,
) -> dict | None:
    """Obtém próxima escala e ETA do navio no destino, em hora civil do porto."""
    agora = agora or datetime.now(timezone.utc)
    nome_navio, imo, viagem = _nome(nome_navio), _texto(imo), _nome(viagem)
    origem, destino = _texto(origem), _texto(destino)
    if (not nome_navio and not imo) or (imo and not re.fullmatch(r"[1-9][0-9]{6}", imo)):
        return None
    if len(nome_navio) > 120 or len(viagem) > 60 or max(len(origem), len(destino)) > 120:
        return None

    def consultar(recurso: str, codigo: str = "") -> tuple[Any, datetime]:
        return _consultar(recurso, codigo, http_get=http_get, agora=agora)

    acesso, _ = consultar(_PORTAL_ACESSO)
    if not isinstance(acesso, dict) or acesso.get("isInBlackList") is not False:
        return None
    navio = _identificar_navio(consultar, nome_navio, imo)
    if navio is None:
        return None
    codigo, nome_oficial, imo_oficial = navio
    programacao, consultada_em = consultar(_PROGRAMACAO, codigo)
    if not isinstance(programacao, dict):
        return None
    bloqueio = programacao.get("blockStatus")
    if isinstance(bloqueio, dict) and bloqueio.get("isInBlackList") is True:
        return None
    if programacao.get("vesselCode") != codigo or _nome(programacao.get("vesselName")) != _nome(nome_oficial):
        return None
    bloco = programacao.get("detailedVesselPosition")
    if not isinstance(bloco, dict) or bloco.get("status") != "CURRENT":
        return None
    codigos_viagem = {
        _nome(token)
        for chave in ("currentComnVoyage", "currentYMLVslVoy")
        for token in _texto(bloco.get(chave)).split("/")
    }
    if viagem and viagem not in codigos_viagem:
        return None

    escalas = _escalas(bloco)
    ultima = max((item["seq"] for item in escalas if item["realizada"]), default=-1)
    # O portal fornece hora civil, então preservamos o dia anterior que ainda pode estar vigente em outro fuso.
    dia_anterior = (agora - timedelta(days=1)).date()
    futuras = [
        item for item in escalas
        if item["seq"] > ultima and not item["realizada"]
        and item["status"] in {"estimated", "planned"} and item["chegada"].date() >= dia_anterior
    ]
    proxima = _exibir_escala(futuras[0] if futuras else None)

    previsao = None
    if destino and futuras:
        desde = -1
        if origem:
            saidas = [item["seq"] for item in _escalas_no_porto(escalas, origem)]
            desde = max((seq for seq in saidas if seq <= ultima), default=saidas[0] if saidas else float("inf"))
        destinos = [item for item in _escalas_no_porto(escalas, destino) if item["seq"] > desde]
        if destinos and destinos[0] in futuras:
            previsao = {
                **_exibir_escala(destinos[0]), "tipo": "eta", "multiplas_escalas": len(destinos) > 1,
            }
            if previsao["multiplas_escalas"]:
                previsao["rotulo"] = "Primeira escala publicada em " + previsao["porto"]
    if proxima is None and previsao is None:
        return None
    return {
        "fonte": _FONTE, "url": _PORTAL + codigo,
        "atualizada_em": consultada_em.astimezone(timezone.utc).isoformat(timespec="seconds"),
        "navio": {"nome": nome_oficial, "codigo": codigo, "imo": imo_oficial},
        "viagem": viagem or _texto(bloco.get("currentComnVoyage")),
        "proxima_escala": proxima, "previsao": previsao,
    }
