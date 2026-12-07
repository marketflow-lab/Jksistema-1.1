"""Consultas pontuais de posição AIS nos dados abertos da Finlândia e Noruega."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Callable

import requests


_JANELA_POSICAO = timedelta(hours=48)
_TIMEOUT = 4
_DIGITRAFFIC = "https://meri.digitraffic.fi/api/ais/v1"
_KYSTVERKET = "https://kystdatahuset.kystverket.no/ws/api/ais"
_CABECALHOS_DIGITRAFFIC = {
    "Accept": "application/json",
    "Accept-Encoding": "gzip",
    "Digitraffic-User": "JK-Sistema",
}
_CABECALHOS_KYSTVERKET = {"Accept": "application/json", "User-Agent": "JK-Sistema"}
_FONTE_DIGITRAFFIC = {
    "id": "digitraffic",
    "nome": "Fintraffic / Digitraffic (CC BY 4.0)",
    "url": "https://www.digitraffic.fi/en/marine-traffic/",
    "licenca_url": "https://creativecommons.org/licenses/by/4.0/",
}
_FONTE_KYSTVERKET = {
    "id": "kystverket",
    "nome": "Kystverket / Kystdatahuset (NLOD 2.0)",
    "url": "https://www.kystverket.no/en/sea-transport-and-ports/ais/access-to-ais-data/",
    "licenca_url": "https://data.norge.no/nlod/en/2.0",
}


def _identificador(valor: Any, tamanho: int) -> str:
    texto = str(valor).strip()
    if texto.isascii() and texto.isdigit() and len(texto) == tamanho:
        return texto
    return ""


def _ler_json(transporte: Callable[..., Any], url: str, **opcoes: Any) -> dict:
    try:
        resposta = transporte(url, timeout=_TIMEOUT, **opcoes)
        if resposta.status_code == 200:
            payload = resposta.json()
            if isinstance(payload, dict):
                return payload
    except (requests.RequestException, ValueError):
        pass
    return {}


def _coordenadas(longitude: Any, latitude: Any) -> bool:
    return (
        type(longitude) in (int, float)
        and type(latitude) in (int, float)
        and -180 <= longitude <= 180
        and -90 <= latitude <= 90
        and (longitude, latitude) != (0, 0)
    )


def _data_digitraffic(valor: Any) -> datetime | None:
    if type(valor) is not int or valor <= 0:
        return None
    try:
        return datetime.fromtimestamp(valor / 1000, tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return None


def _data_kystverket(valor: Any) -> datetime | None:
    if not isinstance(valor, str) or "T" not in valor:
        return None
    try:
        recebida = datetime.fromisoformat(valor.replace("Z", "+00:00"))
    except ValueError:
        return None
    # O arquivo AIS do Kystverket usa UTC, inclusive quando o deslocamento é omitido.
    return recebida.replace(tzinfo=recebida.tzinfo or timezone.utc).astimezone(timezone.utc)


def _resultado(
    fonte: dict,
    *,
    mmsi: str,
    imo: str,
    nome: Any,
    longitude: float,
    latitude: float,
    recebida: datetime,
) -> dict:
    return {
        "status": "ok",
        "provider": dict(fonte),
        "navio": {
            "imo": imo,
            "mmsi": mmsi,
            "nome": nome.strip() if isinstance(nome, str) else "",
        },
        "posicao": {
            "latitude": latitude,
            "longitude": longitude,
            "atualizada_em_utc": recebida.isoformat().replace("+00:00", "Z"),
        },
        "viagem": {},
        "cached": False,
    }


def ler_digitraffic(
    http_get: Callable[..., Any], *, mmsi: str, imo: str = ""
) -> dict | None:
    """Consulta o último ponto AIS confirmado pelo MMSI no serviço finlandês."""
    mmsi = _identificador(mmsi, 9)
    if not mmsi:
        return None
    agora = datetime.now(timezone.utc)
    resposta = _ler_json(
        http_get,
        f"{_DIGITRAFFIC}/locations",
        params={"mmsi": int(mmsi), "from": int((agora - _JANELA_POSICAO).timestamp() * 1000)},
        headers=_CABECALHOS_DIGITRAFFIC,
    )
    if not isinstance(resposta.get("features"), list):
        return None

    posicoes = []
    for feature in resposta["features"]:
        if not isinstance(feature, dict) or _identificador(feature.get("mmsi"), 9) != mmsi:
            continue
        geometria = feature.get("geometry")
        propriedades = feature.get("properties")
        if not isinstance(geometria, dict) or not isinstance(propriedades, dict):
            continue
        if _identificador(propriedades.get("mmsi"), 9) != mmsi:
            continue
        coordenadas = geometria.get("coordinates")
        if geometria.get("type") != "Point" or not isinstance(coordenadas, list) or len(coordenadas) < 2:
            continue
        longitude, latitude = coordenadas[:2]
        # Os valores AIS 61–63 indicam posição manual, estimada ou sistema inoperante.
        if not _coordenadas(longitude, latitude) or propriedades.get("timestamp") in (61, 62, 63):
            continue
        recebida = _data_digitraffic(propriedades.get("timestampExternal"))
        if recebida is not None:
            posicoes.append((recebida, longitude, latitude))

    if not posicoes:
        return None
    recebida, longitude, latitude = max(posicoes, key=lambda posicao: posicao[0])
    metadados = _ler_json(
        http_get, f"{_DIGITRAFFIC}/vessels/{mmsi}", headers=_CABECALHOS_DIGITRAFFIC
    )
    if metadados and _identificador(metadados.get("mmsi"), 9) != mmsi:
        return None
    imo_confirmado = _identificador(metadados.get("imo"), 7)
    if imo and imo_confirmado and imo != imo_confirmado:
        return None
    return _resultado(
        _FONTE_DIGITRAFFIC, mmsi=mmsi, imo=imo_confirmado, nome=metadados.get("name"),
        longitude=longitude, latitude=latitude, recebida=recebida,
    )


def ler_kystverket(
    http_get: Callable[..., Any], *, mmsi: str, imo: str = "",
    http_post: Callable[..., Any] | None = None,
) -> dict | None:
    """Consulta a posição anterior ao horário pedido, por MMSI e dia UTC."""
    mmsi = _identificador(mmsi, 9)
    if not mmsi:
        return None
    post = http_post or requests.post
    agora = datetime.now(timezone.utc)
    inicio = agora - _JANELA_POSICAO
    consulta_em = agora
    while consulta_em >= inicio:
        resposta = _ler_json(
            post, f"{_KYSTVERKET}/positions/before-after",
            json={"mmsi": int(mmsi), "date": consulta_em.isoformat()},
            headers=_CABECALHOS_KYSTVERKET,
        )
        if _identificador(resposta.get("mmsi"), 9) != mmsi:
            return None
        longitude, latitude = resposta.get("lngPrev"), resposta.get("latPrev")
        recebida = _data_kystverket(resposta.get("tstampPrev"))
        if (
            recebida is not None
            and inicio <= recebida <= consulta_em
            and _coordenadas(longitude, latitude)
        ):
            break
        # A consulta oficial só procura pontos no mesmo dia UTC.
        consulta_em = consulta_em.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(microseconds=1)
    else:
        return None

    resposta_static = _ler_json(
        post, f"{_KYSTVERKET}/statinfo/for-mmsis-time",
        json={
            "mmsiIds": [int(mmsi)],
            "start": inicio.strftime("%Y%m%d%H%M"),
            "end": (agora + timedelta(minutes=1)).strftime("%Y%m%d%H%M"),
        },
        headers=_CABECALHOS_KYSTVERKET,
    )
    linhas = resposta_static.get("data")
    metadados = []
    if resposta_static.get("success") is True and isinstance(linhas, list):
        metadados = [
            item for item in linhas
            if isinstance(item, dict) and _identificador(item.get("mmsi"), 9) == mmsi
        ]
    imos = {_identificador(item.get("imo_num"), 7) for item in metadados} - {""}
    if len(imos) > 1 or (imo and imos and imo not in imos):
        return None
    imo_confirmado = next(iter(imos), "")
    nome = next((item.get("name") for item in reversed(metadados) if item.get("name")), "")
    return _resultado(
        _FONTE_KYSTVERKET, mmsi=mmsi, imo=imo_confirmado, nome=nome,
        longitude=longitude, latitude=latitude, recebida=recebida,
    )
