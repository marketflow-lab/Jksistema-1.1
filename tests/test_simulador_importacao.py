"""Comportamento financeiro e fronteira HTTP do modo por NCM."""

from decimal import Decimal

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from backend.routers.impostos import create_impostos_router
from backend.services.admin_usuarios_common import _permissao_exigida_por_rota, _permissoes_autorizam_rota
from backend.services.impostos_context import get_tenant_id

API = "/api/simulador/importacao"


@pytest.fixture
def cliente():
    app = FastAPI()
    app.include_router(create_impostos_router())
    app.dependency_overrides[get_tenant_id] = lambda: "teste"
    with TestClient(app) as api:
        yield api


@pytest.fixture
def lote():
    return {
        "itens": [dict(sku="A", ncm="12345678", quantidade=10, unitario_usd=2, volume_m3=1)],
        "parametros": dict(cambio_fiscal=5, cambio_pago=6, frete_usd=3, seguro_usd=1,
                           frete=18, outras=10, aduaneiras_em_outras=4, armazenagem=3,
                           rodoviario=7, siscomex=1, icms=20),
        "ajustes": {"12345678": dict(ii=10, ipi=5, pis=2, cofins=10)},
    }


def calcular(api, lote):
    resposta = api.post(API + "/calcular", json=lote)
    assert resposta.status_code == 200, resposta.text
    return resposta.json()


def test_base_fiscal_separada_do_desembolso_e_icms_por_dentro(cliente, lote):
    r = calcular(cliente, lote)
    item = r["itens"][0]
    assert [item[k] for k in ("va", "base_ipi", "ii", "ipi", "pis", "cofins")] == [120, 132, 12, 6.6, 2.4, 12]
    assert item["base_icms"] == 201.25
    assert item["icms"] == 40.25
    assert item["tributos"] == 74.25
    assert r["totais"]["total"] == 232.25
    lote["parametros"]["cambio_pago"] = 5
    novo = calcular(cliente, lote)["totais"]
    assert novo["total"] == 212.25
    assert novo["tributos"] == 74.25


def test_valor_igual_tributos_distintos_e_rateio_por_volume(cliente, lote):
    lote["itens"].append(dict(lote["itens"][0], sku="B", ncm="87089990", volume_m3=3))
    lote["itens"][0]["ncm"] = "85291090"
    lote["ajustes"] = {}
    lote["parametros"]["frete_usd"] = 0
    a, b = calcular(cliente, lote)["itens"]
    assert a["va"] == b["va"] == 102.5
    assert a["ii"] == 16.4 and b["ii"] == 18.45
    assert a["pis"] != b["pis"]
    assert a["logistica"] == 7 and b["logistica"] == 21
    assert a["outras"] == b["outras"] == 5


def test_rateios_preservam_centavos_e_ordem_independente(cliente, lote):
    lote["itens"] = [dict(lote["itens"][0], sku=c) for c in "BAC"]
    lote["parametros"].update(frete=10, rodoviario=10.01, armazenagem=0, outras=4.01)
    a = calcular(cliente, lote)
    lote["itens"].reverse()
    b = calcular(cliente, lote)
    assert a["itens"] == b["itens"][::-1]
    for chave, esperado in (("logistica", "20.01"), ("outras", "4.01"), ("siscomex", "1")):
        assert sum(Decimal(str(item[chave])) for item in a["itens"]) == Decimal(esperado)
    lote["itens"][0]["volume_m3"] = 0
    parcial = calcular(cliente, lote)
    assert parcial["parcial"] and parcial["itens"][0]["parcial"]
    assert parcial["itens"][0]["logistica"] == 0
    assert parcial["totais"]["logistica"] == 20.01
    for item in lote["itens"]:
        item["volume_m3"] = 0
    assert cliente.post(API + "/calcular", json=lote).status_code == 422


def test_comparacao_nao_soma_st_duas_vezes_nem_presume_pagamento(cliente, lote):
    linha = lote["itens"][0]
    linha.update(st=80, base_propria=1000, base_st=1100, mva=50,
                 referencia=dict(sem_st=22, com_st=30, final=40, tributos=75))
    sem = calcular(cliente, lote)
    assert sem["totais"]["planilha"] == 220
    assert sem["totais"]["st"] == sem["totais"]["segundo"] == 0
    lote["parametros"].update(modo_st="mva", interna=20, interestadual=4)
    mva = calcular(cliente, lote)
    assert mva["itens"][0]["mva_aplicada"] == 80
    assert mva["totais"]["st"] == 356
    assert mva["totais"]["planilha"] == 300
    lote["parametros"].update(modo_st="informada", segundo_percentual=100, ptax=5)
    final = calcular(cliente, lote)
    assert final["totais"]["planilha"] == 400
    assert final["totais"]["total"] == 412.25
    assert final["totais"]["diferenca"] == 12.25
    linha["referencia"]["quantidade"] = 12
    assert calcular(cliente, lote)["totais"]["planilha"] == 480
    lote["parametros"]["segundo_percentual"] = 50
    assert "planilha" not in calcular(cliente, lote)["totais"]


def test_alternativa_de_conferencia_da_mva_preserva_precisao(cliente, lote):
    lote["itens"][0].update(mva=50, base_st=100000, base_propria=95000)
    lote["parametros"]["modo_st"] = "mva"
    assert calcular(cliente, lote)["totais"]["st"] == 27809.80
    lote["parametros"]["modo_st"] = "mva_integral"
    assert calcular(cliente, lote)["totais"]["st"] == 27809.76


def test_recusa_lacunas_fiscais_e_entradas_inconsistentes(cliente, lote, monkeypatch):
    monkeypatch.setattr("backend.services.simulador_importacao.buscar_tarifas", lambda *_: {})
    sem_tarifa = cliente.post(API + "/calcular", json={**lote, "ajustes": {}})
    assert sem_tarifa.status_code == 422 and "12345678" in sem_tarifa.json()["detail"]
    for mudanca in (dict(icms=100), dict(aduaneiras_em_outras=11), dict(segundo_percentual=100),
                    dict(modo_st="informada"), dict(cambio_pago=0), dict(frete=-1)):
        pedido = {**lote, "parametros": {**lote["parametros"], **mudanca}}
        assert cliente.post(API + "/calcular", json=pedido).status_code == 422
    assert cliente.post(API + "/calcular", json={**lote, "client_id": "outro"}).status_code == 422
    assert cliente.post(API + "/calcular", json={**lote, "itens": lote["itens"] * 2}).status_code == 422


def test_rotas_exigem_sessao_e_validam_planilha(cliente, lote):
    for rota in ("/calcular", "/planilha", "/tarifas"):
        permissao = _permissao_exigida_por_rota(API + rota, "POST")
        assert _permissoes_autorizam_rota({"simulador": True}, permissao)
        assert _permissoes_autorizam_rota({"importacoes": True}, permissao) == (rota != "/planilha")
        assert not _permissoes_autorizam_rota({"impostos": True}, permissao)
    assert cliente.post(API + "/planilha", content=b"arquivo invalido").status_code == 422
    assert cliente.post(API + "/planilha", content=b"x" * (5 * 1024**2 + 1)).status_code == 413
    assert cliente.post(API + "/tarifas", json={"ncms": ["8708"]}).status_code == 422

    def negar():
        raise HTTPException(401)

    cliente.app.dependency_overrides[get_tenant_id] = negar
    assert cliente.post(API + "/planilha", content=b"x").status_code == 401
    assert cliente.post(API + "/tarifas", json={"ncms": ["85291090"]}).status_code == 401
    assert cliente.post(API + "/calcular", json=lote).status_code == 401
