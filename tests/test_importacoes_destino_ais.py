import pytest
from fastapi import FastAPI
from types import SimpleNamespace

from backend.routers import importacoes
from backend.services import importacoes_mapa_navio
from backend.services.importacoes_rota_maritima import comparar_destino_ais


@pytest.mark.parametrize(
    ("destino_ais", "porto_jk", "status", "codigo_ais", "codigo_jk"),
    [
        ("BR SSZ", "Porto de Santos", "mesmo_porto", "BRSSZ", "BRSSZ"),
        ("CNSHK>BR SSZ", "Santos, Brasil", "mesmo_porto", "BRSSZ", "BRSSZ"),
        ("CN SHK>BR RIO", "SANTOS", "portos_distintos", "BRRIO", "BRSSZ"),
        ("===Itajaí", "BRITJ", "mesmo_porto", "BRITJ", "BRITJ"),
        ("SG SIN>?? ???", "Santos", "indeterminado", None, "BRSSZ"),
        ("SGSIN<>BRRIO", "Santos", "indeterminado", None, "BRSSZ"),
        ("===BRASIL", "Santos", "indeterminado", None, "BRSSZ"),
        ("CHI WAN", "CNSHK", "indeterminado", None, "CNSHK"),
        ("BRRIO", "Victoria", "indeterminado", "BRRIO", None),
        (None, "", "indeterminado", None, None),
    ],
)
def test_compara_portos_reconhecidos_e_preserva_as_incertezas(
    destino_ais, porto_jk, status, codigo_ais, codigo_jk
):
    comparacao = comparar_destino_ais(destino_ais, porto_jk)

    assert comparacao["status"] == status
    assert (comparacao["porto_ais"] or {}).get("codigo") == codigo_ais
    assert (comparacao["porto_jk"] or {}).get("codigo") == codigo_jk


def test_mapa_compara_destino_do_sinal_confirmado_sem_mudar_fluxo_anterior(monkeypatch):
    mapa = {
        "viagem": {"destino": "CN SHK>BR RIO"},
        "posicao_estimada": {"viagem": {"destino": "BRSSZ"}},
    }
    monkeypatch.setattr(importacoes, "rastrear_posicao_mais_recente", lambda **_: mapa)
    monkeypatch.setattr(importacoes, "rastrear_navio_datalastic", lambda **_: {"status": "legado"})
    router = importacoes.create_importacoes_router()
    rota = next(item for item in router.routes if item.path == "/api/importacoes/rastreamento/navio")
    app = FastAPI()
    app.include_router(router)
    parametros = app.openapi()["paths"][rota.path]["get"]["parameters"]
    porto_destino = next(parametro for parametro in parametros if parametro["name"] == "porto_destino")
    assert porto_destino["in"] == "query"
    assert porto_destino["required"] is False

    resposta = rota.endpoint(imo="9660011", mapa=True, porto_destino="Porto de Santos")

    assert resposta["comparacao_destino"] == {
        "status": "portos_distintos",
        "porto_ais": {"nome": "Rio De Janeiro", "codigo": "BRRIO"},
        "porto_jk": {"nome": "Santos", "codigo": "BRSSZ"},
    }
    assert rota.endpoint(imo="9660011", mapa=True) == mapa
    assert "comparacao_destino" not in mapa
    assert rota.endpoint(imo="9660011", porto_destino="Santos") == {"status": "legado"}


@pytest.mark.parametrize(
    ("destino_atual", "esperado"),
    [
        ('<a href="/port/brrio-rio-de-janeiro">Rio de Janeiro, Brazil</a>', {"destino": "BRRIO"}),
        ("Awaiting orders", {}),
    ],
)
def test_shiptrail_usa_destino_da_viagem_exibida_com_o_sinal(destino_atual, esperado):
    pagina = SimpleNamespace(
        status_code=200,
        is_redirect=False,
        text=f"""
            <h1>YM Movement</h1>
            <p class="ids"><span>MMSI <b>636026610</b></span><span>IMO <b>9660011</b></span></p>
            <p class="status"><small>Last report <time datetime="2026-12-04T11:06:23Z">11:06</time></small></p>
            <section class="s-where"><div data-mmsi="636026610" data-lat="-21.4" data-lon="55.9"></div></section>
            <section class="s-voyage"><h2>Voyage</h2><dl class="leg">
                <dt>From</dt><dd><a href="/port/sgsin-singapore">Singapore</a></dd>
                <dt>To</dt><dd>{destino_atual}<small>Distance from latest position</small></dd>
            </dl></section>
            <section><h2>Recent voyages</h2><dl class="leg">
                <dt>To</dt><dd><a href="/port/brssz-santos">Santos</a></dd>
            </dl></section>
        """,
    )

    resultado = importacoes_mapa_navio._ler_shiptrail(
        lambda *_args, **_opcoes: pagina, imo="9660011", mmsi="636026610"
    )

    assert resultado["viagem"] == esperado
