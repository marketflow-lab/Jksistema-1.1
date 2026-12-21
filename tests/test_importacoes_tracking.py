from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
import requests
from fastapi import FastAPI, HTTPException

from backend.routers.importacoes import create_importacoes_router
from backend.services import importacoes_mapa_navio as mapa_navio
from backend.services.importacoes_tracking import (
    DATALASTIC_VESSEL_URL,
    ErroRastreamentoNavio,
    identificar_navio,
    limpar_cache_rastreamento_navio,
    rastrear_navio_datalastic,
)


class FakeResponse:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code

    def json(self):
        return self._payload


@pytest.fixture(autouse=True)
def _limpar_cache(monkeypatch):
    monkeypatch.setattr(mapa_navio, "ler_digitraffic", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(mapa_navio, "ler_kystverket", lambda *_args, **_kwargs: None)
    limpar_cache_rastreamento_navio()
    yield
    limpar_cache_rastreamento_navio()


def test_identificador_exige_imo_ou_mmsi_valido():
    assert identificar_navio(imo="9996678") == ("imo", "9996678")
    assert identificar_navio(mmsi="249369000") == ("mmsi", "249369000")

    with pytest.raises(ErroRastreamentoNavio) as ausente:
        identificar_navio()
    assert ausente.value.codigo == "identificador_ausente"

    with pytest.raises(ErroRastreamentoNavio) as imo_invalido:
        identificar_navio(imo="9996679")
    assert imo_invalido.value.codigo == "imo_invalido"

    with pytest.raises(ErroRastreamentoNavio) as mmsi_invalido:
        identificar_navio(mmsi="123")
    assert mmsi_invalido.value.codigo == "mmsi_invalido"


def test_rastreamento_normaliza_resposta_e_mantem_chave_no_header():
    chamadas = []

    def fake_get(url, *, params, headers, timeout):
        chamadas.append(
            {"url": url, "params": params, "headers": headers, "timeout": timeout}
        )
        return FakeResponse(
            {
                "data": {
                    "name": "CMA CGM IRON",
                    "mmsi": "249369000",
                    "imo": "9996678",
                    "country_iso": "MT",
                    "type_specific": "Container Ship",
                    "lat": -23.95,
                    "lon": -46.31,
                    "speed": 17.2,
                    "course": 221,
                    "heading": 220,
                    "navigation_status": "Under way using engine",
                    "destination": "SANTOS",
                    "last_position_UTC": "2026-08-26T14:00:00Z",
                    "eta_UTC": "2026-10-08T08:00:00Z",
                },
                "meta": {"success": True},
            }
        )

    resposta = rastrear_navio_datalastic(
        imo="9996678",
        environ={
            "JK_DATALASTIC_API_KEY": "segredo-teste",
            "JK_DATALASTIC_TIMEOUT_SECONDS": "5",
        },
        http_get=fake_get,
        now_fn=lambda: 100.0,
    )

    assert resposta["status"] == "ok"
    assert resposta["navio"]["nome"] == "CMA CGM IRON"
    assert resposta["navio"]["imo"] == "9996678"
    assert resposta["posicao"]["latitude"] == -23.95
    assert resposta["posicao"]["longitude"] == -46.31
    assert resposta["viagem"]["destino"] == "SANTOS"
    assert resposta["cached"] is False
    assert chamadas == [
        {
            "url": DATALASTIC_VESSEL_URL,
            "params": {"imo": "9996678"},
            "headers": {"Accept": "application/json", "x-api-key": "segredo-teste"},
            "timeout": 5.0,
        }
    ]
    assert "segredo-teste" not in str(chamadas[0]["params"])

    resposta_cache = rastrear_navio_datalastic(
        imo="9996678",
        environ={"JK_DATALASTIC_API_KEY": "segredo-teste"},
        http_get=fake_get,
        now_fn=lambda: 110.0,
    )
    assert resposta_cache["cached"] is True
    assert len(chamadas) == 1


def test_rastreamento_falha_de_forma_clara_sem_credencial():
    with pytest.raises(ErroRastreamentoNavio) as erro:
        rastrear_navio_datalastic(imo="9996678", environ={})
    assert erro.value.codigo == "api_nao_configurada"
    assert erro.value.status_code == 503


@pytest.mark.parametrize(
    ("consulta", "identidade"),
    [
        ({"imo": "9660011"}, {"imo": "9811000", "mmsi": "636026610"}),
        ({"mmsi": "636026610"}, {"imo": "9660011", "mmsi": "249369000"}),
        ({"imo": "9660011"}, {"mmsi": "636026610"}),
    ],
)
def test_rastreamento_recusa_posicao_de_identidade_nao_confirmada(consulta, identidade):
    with pytest.raises(ErroRastreamentoNavio) as erro:
        rastrear_navio_datalastic(
            **consulta,
            environ={"JK_DATALASTIC_API_KEY": "teste"},
            http_get=lambda *_args, **_kwargs: FakeResponse(
                {"data": {**identidade, "lat": -23.95, "lon": -46.31}, "meta": {"success": True}}
            ),
        )
    assert erro.value.codigo == "identidade_nao_confirmada"
    assert erro.value.status_code == 502


def test_rastreamento_trata_timeout_quota_e_posicao_ausente():
    def timeout_get(*_args, **_kwargs):
        raise requests.Timeout("timeout")

    with pytest.raises(ErroRastreamentoNavio) as timeout:
        rastrear_navio_datalastic(
            imo="9996678",
            environ={"JK_DATALASTIC_API_KEY": "teste"},
            http_get=timeout_get,
        )
    assert timeout.value.codigo == "api_timeout"
    assert timeout.value.status_code == 504

    with pytest.raises(ErroRastreamentoNavio) as creditos:
        rastrear_navio_datalastic(
            imo="9996678",
            environ={"JK_DATALASTIC_API_KEY": "teste"},
            http_get=lambda *_args, **_kwargs: FakeResponse({}, status_code=402),
        )
    assert creditos.value.codigo == "api_creditos_esgotados"

    with pytest.raises(ErroRastreamentoNavio) as quota:
        rastrear_navio_datalastic(
            imo="9996678",
            environ={"JK_DATALASTIC_API_KEY": "teste"},
            http_get=lambda *_args, **_kwargs: FakeResponse({}, status_code=429),
        )
    assert quota.value.codigo == "api_limite_excedido"

    with pytest.raises(ErroRastreamentoNavio) as sem_posicao:
        rastrear_navio_datalastic(
            imo="9996678",
            environ={"JK_DATALASTIC_API_KEY": "teste"},
            http_get=lambda *_args, **_kwargs: FakeResponse(
                {"data": {"name": "CMA CGM IRON"}, "meta": {"success": True}}
            ),
        )
    assert sem_posicao.value.codigo == "posicao_indisponivel"


def test_router_expoe_endpoint_e_protege_com_dependencia_quando_disponivel():
    async def get_tenant_id():
        return "cliente"

    router = create_importacoes_router(SimpleNamespace(get_tenant_id=get_tenant_id))
    rota = next(
        item
        for item in router.routes
        if item.path == "/api/importacoes/rastreamento/navio"
    )
    assert rota.methods == {"GET"}
    assert len(rota.dependencies) == 1


def _ficha_shiptrail(*, imo="9660011", mmsi="636026610", sinal="2026-12-01T12:00:00Z"):
    return SimpleNamespace(
        status_code=200,
        is_redirect=False,
        text=f"""
            <h1>YM MOVEMENT</h1>
            <p class="status"><small>Last report <time datetime="{sinal}">1 Dec</time></small></p>
            <p class="ids"><span>MMSI <b>{mmsi}</b></span><span>IMO <b>{imo}</b></span></p>
            <time datetime="2026-12-23T15:00:00Z">ETA</time>
            <section class="s-where">
              <a data-lat="-17.12345" data-lon="60.67891" data-mmsi="{mmsi}"></a>
            </section>
        """,
    )


def test_mapa_compara_instante_do_sinal_e_conserva_os_pontos_confirmados(monkeypatch):
    monkeypatch.setattr(mapa_navio, "_HISTORICO", OrderedDict())
    agora = datetime(2026, 12, 3, tzinfo=timezone.utc)
    wingo = {
        "mmsi": 636026610,
        "imo": 9660011,
        "name": "YM MOVEMENT",
        "lat": -18.87654,
        "lon": 56.2468,
        "positionTs": "2026-12-02T16:00:00-03:00",
        "positionAccuracyM": None,
        "unverified": False,
        "eta": "2026-12-23T15:00:00Z",
    }

    def http_get(url, **kwargs):
        if url.startswith(mapa_navio.WINGO_VESSEL_URL):
            assert kwargs["headers"]["X-API-Key"] == "chave-de-teste"
            assert kwargs["allow_redirects"] is False
            return FakeResponse(wingo)
        if url.startswith(mapa_navio.SHIPTRAIL_URL):
            return _ficha_shiptrail(sinal="2026-11-29T12:00:00Z")
        return FakeResponse({"data": {
            "imo": "9660011", "mmsi": "636026610", "lat": -19.9, "lon": 55.5,
            "last_position_UTC": "2026-12-02T18:00:00Z",
        }})

    mapa = mapa_navio.rastrear_posicao_mais_recente(
        imo="9660011",
        mmsi="636026610",
        environ={"JK_WINGO_MARINE_API_KEY": "chave-de-teste", "JK_DATALASTIC_API_KEY": "teste"},
        http_get=http_get,
        agora=agora,
    )

    assert mapa["provider"]["id"] == "wingo"
    assert mapa["posicao"]["latitude"] == -18.87654
    assert mapa["posicao"]["longitude"] == 56.2468
    assert [ponto["atualizada_em_utc"] for ponto in mapa["trajeto"]] == [
        "2026-11-29T12:00:00+00:00", "2026-12-02T18:00:00+00:00", "2026-12-02T19:00:00+00:00",
    ]

    # Se as APIs deixarem de responder, uma ficha costeira mais antiga não recua o marcador.
    seguinte = mapa_navio.rastrear_posicao_mais_recente(
        imo="9660011", mmsi="636026610", environ={},
        http_get=http_get, agora=agora,
    )
    assert seguinte["posicao"] == mapa["posicao"]
    assert seguinte["trajeto"] == mapa["trajeto"]


def test_mapa_gratuito_valida_o_redirecionamento_e_a_identidade(monkeypatch):
    monkeypatch.setattr(mapa_navio, "_HISTORICO", OrderedDict())
    mmsi = "636026610"

    def http_get(url, **kwargs):
        assert kwargs["allow_redirects"] is False
        if url.endswith("/" + mmsi):
            return SimpleNamespace(is_redirect=True, headers={"Location": "/vessel/636026610-ym-movement"})
        assert url == mapa_navio.SHIPTRAIL_URL + "636026610-ym-movement"
        return _ficha_shiptrail()

    mapa = mapa_navio.rastrear_posicao_mais_recente(
        imo="9660011", mmsi=mmsi, environ={}, http_get=http_get,
        agora=datetime(2026, 12, 3, tzinfo=timezone.utc),
    )
    assert mapa["provider"]["url"] == "https://shiptrail.io/vessel/636026610-ym-movement"
    assert mapa["trajeto"] == [
        {"latitude": -17.12345, "longitude": 60.67891, "atualizada_em_utc": "2026-12-01T12:00:00+00:00"}
    ]

    with pytest.raises(ErroRastreamentoNavio, match="coordenadas e horário confirmados"):
        mapa_navio.rastrear_posicao_mais_recente(
            imo="9996678", mmsi=mmsi, environ={}, http_get=http_get,
            agora=datetime(2026, 12, 3, tzinfo=timezone.utc),
        )


@pytest.mark.parametrize("sinal", ["2026-12-02T00:00:00Z", "2026-12-01T00:00:00Z"])
def test_sinal_gratuito_com_ate_48_horas_nao_consulta_wingo(monkeypatch, sinal):
    monkeypatch.setattr(mapa_navio, "_HISTORICO", OrderedDict())
    chamadas = []

    def http_get(url, **_):
        chamadas.append(url)
        assert url == mapa_navio.SHIPTRAIL_URL + "636026610"
        return _ficha_shiptrail(sinal=sinal)

    mapa = mapa_navio.rastrear_posicao_mais_recente(
        imo="9660011", mmsi="636026610",
        environ={"JK_WINGO_MARINE_API_KEY": "teste", "JK_DATALASTIC_API_KEY": "teste"},
        http_get=http_get, agora=datetime(2026, 12, 3, tzinfo=timezone.utc),
    )

    assert chamadas == [mapa_navio.SHIPTRAIL_URL + "636026610"]
    assert mapa["provider"]["id"] == "shiptrail"
    assert "posicao_estimada" not in mapa


def test_mapa_busca_sinal_gratuito_com_mmsi_resolvido_pelo_imo(monkeypatch):
    monkeypatch.setattr(mapa_navio, "_HISTORICO", OrderedDict())
    chamadas = []
    sinal = "2026-12-02T12:00:00Z"

    def http_get(url, **_):
        chamadas.append(url)
        if url == DATALASTIC_VESSEL_URL:
            return FakeResponse({"data": {
                "imo": "9660011", "mmsi": "636026610", "lat": 1.2, "lon": 3.4,
                "last_position_UTC": sinal,
            }})
        assert url == mapa_navio.SHIPTRAIL_URL + "636026610"
        return _ficha_shiptrail(sinal=sinal)

    mapa = mapa_navio.rastrear_posicao_mais_recente(
        imo="9660011", environ={"JK_WINGO_MARINE_API_KEY": "teste", "JK_DATALASTIC_API_KEY": "teste"},
        http_get=http_get, agora=datetime(2026, 12, 3, tzinfo=timezone.utc),
    )

    assert chamadas == [DATALASTIC_VESSEL_URL, mapa_navio.SHIPTRAIL_URL + "636026610"]
    assert mapa["provider"]["id"] == "shiptrail"
    assert mapa["trajeto"][0]["latitude"] == mapa["posicao"]["latitude"]


@pytest.mark.parametrize("digitraffic_responde", [True, False])
def test_mapa_consulta_todas_as_fontes_gratuitas_e_escolhe_o_sinal_mais_recente(monkeypatch, digitraffic_responde):
    monkeypatch.setattr(mapa_navio, "_HISTORICO", OrderedDict())
    consultadas = []

    def ficha_shiptrail(url, **_):
        consultadas.append("shiptrail")
        assert url == mapa_navio.SHIPTRAIL_URL + "636026610"
        return _ficha_shiptrail(sinal="2026-12-02T03:00:00Z")

    def posicao_publica(fonte, sinal, imo="9660011"):
        return {
            "status": "ok",
            "provider": {"id": fonte, "nome": fonte},
            "navio": {"imo": imo, "mmsi": "636026610"},
            "posicao": {"latitude": 60.15, "longitude": 24.91, "atualizada_em_utc": sinal},
            "viagem": {},
            "cached": False,
        }

    def digitraffic(_http_get, *, imo, mmsi):
        consultadas.append("digitraffic")
        assert (imo, mmsi) == ("9660011", "636026610")
        if not digitraffic_responde:
            raise requests.Timeout()
        return posicao_publica("digitraffic", "2026-12-02T12:00:00Z")

    def kystverket(_http_get, *, imo, mmsi, http_post):
        consultadas.append("kystverket")
        assert (imo, mmsi) == ("9660011", "636026610")
        return posicao_publica("kystverket", "2026-12-02T11:00:00Z", imo="")

    monkeypatch.setattr(mapa_navio, "ler_digitraffic", digitraffic)
    monkeypatch.setattr(mapa_navio, "ler_kystverket", kystverket)
    mapa = mapa_navio.rastrear_posicao_mais_recente(
        imo="9660011", mmsi="636026610", environ={"JK_WINGO_MARINE_API_KEY": "teste"},
        http_get=ficha_shiptrail, agora=datetime(2026, 12, 3, tzinfo=timezone.utc),
    )

    assert sorted(consultadas) == ["digitraffic", "kystverket", "shiptrail"]
    assert mapa["provider"]["id"] == ("digitraffic" if digitraffic_responde else "kystverket")
    assert mapa["navio"]["imo"] == "9660011"
    assert mapa["fontes_gratuitas"] == [
        {"nome": "Shiptrail", "atualizada_em_utc": "2026-12-02T03:00:00+00:00"},
        {"nome": "Fintraffic Digitraffic", "atualizada_em_utc": "2026-12-02T12:00:00+00:00" if digitraffic_responde else None},
        {"nome": "Kystverket", "atualizada_em_utc": "2026-12-02T11:00:00+00:00"},
    ]


def test_sem_sinal_gratuito_verificavel_nao_consulta_wingo(monkeypatch):
    monkeypatch.setattr(mapa_navio, "_HISTORICO", OrderedDict())
    chamadas = []

    def http_get(url, **_):
        chamadas.append(url)
        return SimpleNamespace(status_code=404, is_redirect=False)

    with pytest.raises(ErroRastreamentoNavio) as erro:
        mapa_navio.rastrear_posicao_mais_recente(
            imo="9660011", mmsi="636026610", environ={"JK_WINGO_MARINE_API_KEY": "teste"},
            http_get=http_get, agora=datetime(2026, 12, 3, tzinfo=timezone.utc),
        )

    assert erro.value.codigo == "posicao_verificavel_indisponivel"
    assert chamadas == [mapa_navio.SHIPTRAIL_URL + "636026610"]


def _consulta_mapa_com_posicao_wingo(monkeypatch, ajustes):
    monkeypatch.setattr(mapa_navio, "_HISTORICO", OrderedDict())
    chamadas = []
    dados = {
        "mmsi": 636026610, "imo": 9660011, "lat": -18.27064, "lon": 59.03188, "unverified": False,
        "positionAccuracyM": 700, "positionTs": "2026-12-03T08:54:35.289Z",
        **ajustes,
    }

    def http_get(url, **_):
        chamadas.append(url)
        if url.startswith(mapa_navio.SHIPTRAIL_URL):
            return _ficha_shiptrail(sinal="2026-11-23T04:35:00Z")
        assert url == mapa_navio.WINGO_VESSEL_URL + "9660011"
        return FakeResponse(dados)

    mapa = mapa_navio.rastrear_posicao_mais_recente(
        imo="9660011", mmsi="636026610", environ={"JK_WINGO_MARINE_API_KEY": "teste"},
        http_get=http_get, agora=datetime(2026, 12, 3, 9, tzinfo=timezone.utc),
    )

    assert chamadas == [mapa_navio.SHIPTRAIL_URL + "636026610", mapa_navio.WINGO_VESSEL_URL + "9660011"]
    return mapa


def test_mapa_usa_estimativa_recente_sem_mudar_ponto_e_trilha_confirmados(monkeypatch):
    mapa = _consulta_mapa_com_posicao_wingo(monkeypatch, {"sog": 15.5})

    assert mapa["provider"]["id"] == "shiptrail"
    assert mapa["posicao"]["atualizada_em_utc"] == "2026-11-23T04:35:00+00:00"
    assert [ponto["atualizada_em_utc"] for ponto in mapa["trajeto"]] == ["2026-11-23T04:35:00+00:00"]
    estimada = mapa["posicao_estimada"]
    assert estimada["provider"]["id"] == "wingo"
    assert estimada["velocidade_nos"] == 15.5
    assert "velocidade_nos" not in mapa["posicao"]
    assert estimada["atualizada_em_utc"] == "2026-12-03T08:54:35.289000+00:00"
    assert (estimada["latitude"], estimada["longitude"], estimada["raio_metros"]) == (-18.27064, 59.03188, 700)


@pytest.mark.parametrize(
    "divergencia",
    [
        {"positionAccuracyM": 0},
        {"positionAccuracyM": -1000},
        {"positionAccuracyM": float("inf")},
        {"positionAccuracyM": True},
        {"positionAccuracyM": "700"},
        {"unverified": True},
        {"imo": 9811000},
        {"positionTs": "2026-11-22T10:00:00Z"},
        {"positionTs": "2026-11-23T04:35:00Z"},
        {"positionTs": "2026-12-31T10:00:00Z"},
        {"positionTs": "2026-12-02"},
        {"positionTs": None},
        {"lat": 91},
        {"lon": False},
    ],
)
def test_mapa_descarta_estimativa_invalida_ou_anterior_ao_confirmado(monkeypatch, divergencia):
    mapa = _consulta_mapa_com_posicao_wingo(monkeypatch, divergencia)

    assert "posicao_estimada" not in mapa
    assert mapa["provider"]["id"] == "shiptrail"
    assert len(mapa["trajeto"]) == 1


def test_mapa_distingue_velocidade_zero_de_sinal_sem_velocidade(monkeypatch):
    parada = _consulta_mapa_com_posicao_wingo(monkeypatch, {"sog": 0, "navStatus": 5})
    assert parada["posicao_estimada"]["velocidade_nos"] == 0
    assert parada["posicao_estimada"]["status_navegacao"] == "Atracado"
    sem_velocidade = _consulta_mapa_com_posicao_wingo(monkeypatch, {"sog": 102.3})
    assert "velocidade_nos" not in sem_velocidade["posicao_estimada"]


def test_endpoint_mapa_aciona_selecao_ao_receber_identificadores(monkeypatch):
    from backend.routers import importacoes

    def obter_mapa(**identidade):
        return {"recebido": identidade}

    monkeypatch.setattr(importacoes, "rastrear_posicao_mais_recente", obter_mapa)
    rota = next(
        item for item in create_importacoes_router().routes if item.path == "/api/importacoes/rastreamento/navio"
    )
    assert rota.endpoint(imo="9660011", mmsi="636026610", mapa=True) == {
        "recebido": {"imo": "9660011", "mmsi": "636026610"},
    }


def test_endpoint_rota_usa_os_portos_cadastrados_e_exige_a_mesma_autenticacao(monkeypatch):
    from backend.routers import importacoes

    chamadas = []

    def calcular_rota(origem, destino, *, pontos_navio=()):
        chamadas.append((origem, destino, pontos_navio))
        return {"fonte": "Rede marítima de teste", "pontos": []}

    async def get_tenant_id():
        return "cliente-de-teste"

    monkeypatch.setattr(importacoes, "calcular_rota_maritima", calcular_rota)
    router = create_importacoes_router(SimpleNamespace(get_tenant_id=get_tenant_id))
    rota = next(item for item in router.routes if item.path == "/api/importacoes/rastreamento/rota")

    assert rota.methods == {"GET"}
    assert rota.dependencies[0].dependency is get_tenant_id
    assert rota.endpoint(origem="SHEKOU", destino="SANTOS") == {
        "rota": {"fonte": "Rede marítima de teste", "pontos": []},
    }
    app = FastAPI()
    app.include_router(router)
    parametros = app.openapi()["paths"][rota.path]["get"]["parameters"]
    via = next(parametro for parametro in parametros if parametro["name"] == "via")
    assert via["in"] == "query"
    assert {"type": "array", "items": {"type": "string"}, "maxItems": 41} in via["schema"]["anyOf"]
    assert rota.endpoint(origem="SHEKOU", destino="SANTOS", via=["2.134,102.0526", "-18.27064,59.03188"]) == {
        "rota": {"fonte": "Rede marítima de teste", "pontos": []},
    }
    for pontos_invalidos in (["nan,30"], ["2,181"], ["2,30"] * 42):
        with pytest.raises(HTTPException) as erro:
            rota.endpoint(origem="SHEKOU", destino="SANTOS", via=pontos_invalidos)
        assert erro.value.status_code == 422
    assert chamadas == [
        ("SHEKOU", "SANTOS", ()),
        ("SHEKOU", "SANTOS", ((2.134, 102.0526), (-18.27064, 59.03188))),
    ]


def test_endpoint_programacao_yang_ming_usa_navio_viagem_e_autenticacao(monkeypatch):
    from backend.routers import importacoes

    recebido = {}

    def programa(**kwargs):
        recebido.update(kwargs)
        return {"proxima_escala": {"porto": "Rio de Janeiro"}}

    async def get_tenant_id():
        return "cliente-de-teste"

    monkeypatch.setattr(importacoes, "buscar_programacao_yang_ming", programa)
    router = create_importacoes_router(SimpleNamespace(get_tenant_id=get_tenant_id))
    rota = next(r for r in router.routes if r.path == "/api/importacoes/rastreamento/programacao-yang-ming")

    assert rota.methods == {"GET"}
    assert rota.dependencies[0].dependency is get_tenant_id
    assert rota.endpoint(navio="YM MOVEMENT", imo="9660011", viagem="088W", origem="SHEKOU", destino="SANTOS") == {
        "programacao": {"proxima_escala": {"porto": "Rio de Janeiro"}},
    }
    assert recebido == dict(nome_navio="YM MOVEMENT", imo="9660011", viagem="088W", origem="SHEKOU", destino="SANTOS")


def test_mapa_preserva_creditos_quando_fonte_mmsi_nao_confirma_o_imo(monkeypatch):
    monkeypatch.setattr(mapa_navio, "_HISTORICO", OrderedDict())
    monkeypatch.setattr(
        mapa_navio,
        "ler_kystverket",
        lambda *_args, **_kwargs: {
            "provider": {"id": "kystverket"},
            "navio": {"imo": "", "mmsi": "636026610"},
            "posicao": {"latitude": 60.15, "longitude": 24.91, "atualizada_em_utc": "2026-11-23T04:35:00Z"},
        },
    )

    def http_get(url, **_):
        assert url == mapa_navio.SHIPTRAIL_URL + "636026610"
        return SimpleNamespace(status_code=404, is_redirect=False)

    with pytest.raises(ErroRastreamentoNavio) as erro:
        mapa_navio.rastrear_posicao_mais_recente(
            imo="9660011", mmsi="636026610", environ={"JK_WINGO_MARINE_API_KEY": "teste"},
            http_get=http_get, agora=datetime(2026, 12, 3, tzinfo=timezone.utc),
        )
    assert erro.value.codigo == "posicao_verificavel_indisponivel"
