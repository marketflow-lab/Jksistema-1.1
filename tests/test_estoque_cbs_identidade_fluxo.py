"""Fluxo de consulta após confirmar a empresa pela NF-e e pelo Mercado Livre."""

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.routers import estoque_cbs as api
from backend.services import estoque_cbs_bling as bling
from backend.services import estoque_cbs_consultas as consultas
from backend.services import estoque_cbs_full as full
from backend.services.estoque_cbs_full import EstoqueFullCBS


TENANT = "tenant-cbs"
CNPJ = "11222333000181"
OUTRO_CNPJ = "04252011000110"
JK_PECAS = bling.ConexaoBlingCBS(TENANT, "loja-pecas", "JK Peças", "bling-pecas")
OUTRA_CONEXAO = bling.ConexaoBlingCBS(TENANT, "loja-outra", "Outra loja", "bling-outra")
VINCULO_ML = "vinculo-ml-original"
BASE = "/api/estoque/cbs"


@pytest.fixture
def fluxo_documental(monkeypatch, tmp_path):
    from backend.services import estoque_cbs_identidade as identidade

    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[api.get_tenant_id] = lambda: TENANT

    acessos_bling = []
    identidades = []
    chamadas_full = []
    trabalhos = []
    acessos_ml = {JK_PECAS.store_id: VINCULO_ML}
    conexoes = [OUTRA_CONEXAO, JK_PECAS]

    def listar_conexoes(tenant, *, atualizar_acessos):
        assert tenant == TENANT
        assert atualizar_acessos
        return list(conexoes)

    def get(self, caminho, params=None):
        acessos_bling.append((self.conexao, caminho))
        if caminho == "/empresas/me/dados-basicos":
            if self.conexao == JK_PECAS:
                raise bling.BlingCBSError(403, "bling_sem_permissao", "Dados básicos indisponíveis.")
            assert self.conexao == OUTRA_CONEXAO
            return {"id": "bling-conta-outra", "cnpj": OUTRO_CNPJ, "nome": "Outra empresa"}
        assert self.conexao == JK_PECAS
        assert caminho == "/depositos"
        return []

    def identificar_por_documentos(bl, *, cnpj_esperado=None):
        assert bl.conexao == JK_PECAS
        identidades.append((bl.conexao, cnpj_esperado))
        return {
            "id": "",
            "cnpj": CNPJ,
            "nome": "JK Peças",
            "fonte_identidade": "nfe_mercado_livre",
            "vinculo_mercado_livre": acessos_ml[JK_PECAS.store_id],
        }

    def vinculos_mercado_livre(tenant, lojas):
        assert tenant == TENANT
        assert set(lojas) == {JK_PECAS.store_id}
        return {loja: acessos_ml[loja] for loja in lojas if loja in acessos_ml}

    def ler_full(tenant, cnpj, lojas, *, check):
        chamadas_full.append((tenant, cnpj, tuple(lojas)))
        check()
        return EstoqueFullCBS(vinculos=vinculos_mercado_livre(tenant, lojas))

    def bloquear_rede(*args, **kwargs):
        pytest.fail("O fluxo deve usar somente os serviços simulados.")

    def ler_estoque(bl, check, progresso, *, estoque_full):
        check()
        assert bl.ler_json("/depositos") == []
        return [], []

    monkeypatch.setattr(bling.requests.Session, "request", bloquear_rede)
    monkeypatch.setattr(api, "get_tenant_path", lambda tenant: tmp_path / tenant)
    monkeypatch.setattr(api, "session_client", lambda _: None)
    monkeypatch.setattr(api, "listar_conexoes_cbs", listar_conexoes)
    monkeypatch.setattr(api, "_iniciar", lambda *args: trabalhos.append(args))
    monkeypatch.setattr(api, "vinculos_mercado_livre", vinculos_mercado_livre)
    monkeypatch.setattr(full, "vinculos_mercado_livre", vinculos_mercado_livre)
    monkeypatch.setattr(bling.BlingCBS, "_get", get)
    monkeypatch.setattr(bling.BlingCBS, "_config_atual", lambda _: {"access_token": "token-teste"})
    monkeypatch.setattr(bling.bling_accounts, "remember_bling_configuration", lambda _: None)
    monkeypatch.setattr(bling.bling_accounts, "register_bling_account", lambda *_: None)
    monkeypatch.setattr(identidade, "identificar_empresa_por_nfe", identificar_por_documentos)
    if hasattr(bling, "identificar_empresa_por_nfe"):
        monkeypatch.setattr(bling, "identificar_empresa_por_nfe", identificar_por_documentos)
    monkeypatch.setattr(consultas, "ler_estoque_full", ler_full)
    monkeypatch.setattr(consultas, "ler_estoque_atual", ler_estoque)
    if hasattr(consultas, "vinculos_mercado_livre"):
        monkeypatch.setattr(consultas, "vinculos_mercado_livre", vinculos_mercado_livre)

    with TestClient(app) as client:
        yield client, trabalhos, acessos_bling, identidades, chamadas_full, acessos_ml, conexoes


def _abrir_consulta(client, trabalhos):
    response = client.post(f"{BASE}/consultas", json={"empresa_id": CNPJ})
    assert response.status_code == 202, response.text
    resposta = response.json()
    db, consulta_id, conexao = trabalhos[-1]
    assert resposta["id"] == consulta_id
    assert resposta["empresa_id"] == CNPJ
    assert conexao == JK_PECAS
    return db, consulta_id, conexao


def test_empresa_identificada_apos_403_aparece_e_worker_usa_o_mesmo_vinculo(fluxo_documental):
    client, trabalhos, acessos_bling, identidades, chamadas_full, _, _ = fluxo_documental

    response = client.get(f"{BASE}/empresas")
    assert response.status_code == 200
    assert response.json()["pendencias"] == []
    empresas = {empresa["id"]: empresa for empresa in response.json()["empresas"]}
    assert set(empresas) == {CNPJ, OUTRO_CNPJ}
    assert empresas[CNPJ]["lojas"] == ["JK Peças"]
    assert empresas[CNPJ]["identificacao"] == "nfe_mercado_livre"
    assert VINCULO_ML not in response.text
    assert JK_PECAS.vinculo not in response.text
    assert (JK_PECAS, "/empresas/me/dados-basicos") in acessos_bling
    assert identidades == [(JK_PECAS, None)]

    db, consulta_id, conexao = _abrir_consulta(client, trabalhos)
    registro = db.obter(consulta_id)
    assert registro["vinculo"] == JK_PECAS.vinculo
    assert json.loads(registro["dados"])["vinculos_identidade"] == {JK_PECAS.store_id: VINCULO_ML}

    acessos_bling.clear()
    consultas.executar_consulta(db, consulta_id, conexao)
    assert db.obter(consulta_id)["estado"] == "concluida"
    assert identidades[-1] == (JK_PECAS, CNPJ)
    assert acessos_bling == [(JK_PECAS, "/empresas/me/dados-basicos"), (JK_PECAS, "/depositos")]
    assert chamadas_full == [(TENANT, CNPJ, (JK_PECAS.store_id,))]


def test_worker_interrompe_leituras_se_o_vinculo_da_identidade_mudar(fluxo_documental):
    client, trabalhos, acessos_bling, _, chamadas_full, acessos_ml, _ = fluxo_documental
    db, consulta_id, conexao = _abrir_consulta(client, trabalhos)
    acessos_ml[JK_PECAS.store_id] = "vinculo-ml-novo"
    acessos_bling.clear()

    consultas.executar_consulta(db, consulta_id, conexao)

    assert db.obter(consulta_id)["estado"] == "falhou"
    assert not chamadas_full
    assert (JK_PECAS, "/depositos") not in acessos_bling


@pytest.mark.parametrize("vinculo_atual", [None, "vinculo-ml-novo"])
def test_historico_protege_identidade_mesmo_antes_de_ler_o_full(fluxo_documental, vinculo_atual):
    client, trabalhos, _, _, chamadas_full, acessos_ml, _ = fluxo_documental
    db, consulta_id, _ = _abrir_consulta(client, trabalhos)
    consulta_url = f"{BASE}/consultas/{consulta_id}"
    lista_url = f"{BASE}/consultas?empresa_id={CNPJ}"
    registro = db.obter(consulta_id)
    assert not json.loads(registro["dados"]).get("vinculos_estoque_full")
    assert client.get(consulta_url).status_code == 200
    assert client.get(f"{consulta_url}/exportar").status_code == 200
    assert [item["id"] for item in client.get(lista_url).json()["consultas"]] == [consulta_id]
    assert client.post(f"{consulta_url}/interromper").json()["estado"] == "interrompida"

    if vinculo_atual is None:
        del acessos_ml[JK_PECAS.store_id]
    else:
        acessos_ml[JK_PECAS.store_id] = vinculo_atual

    assert client.get(consulta_url).status_code == 404
    assert client.get(f"{consulta_url}/exportar").status_code == 404
    assert client.get(lista_url).json()["consultas"] == []
    assert client.post(f"{consulta_url}/retomar").status_code == 404
    assert len(trabalhos) == 1
    assert not chamadas_full


def test_historico_exige_a_loja_confirmada_mesmo_se_alias_usar_a_mesma_conta(fluxo_documental):
    client, trabalhos, _, _, _, acessos_ml, conexoes = fluxo_documental
    _, consulta_id, _ = _abrir_consulta(client, trabalhos)
    consulta_url = f"{BASE}/consultas/{consulta_id}"
    lista_url = f"{BASE}/consultas?empresa_id={CNPJ}"
    assert client.get(consulta_url).status_code == 200

    # O Mercado Livre ainda confirma a loja original, mas a sessão só enxerga
    # outro store ligado à mesma conta Bling.
    assert acessos_ml[JK_PECAS.store_id] == VINCULO_ML
    conexoes[1] = bling.ConexaoBlingCBS(TENANT, "loja-alias", "Loja alias", JK_PECAS.vinculo)

    assert client.get(consulta_url).status_code == 404
    assert client.get(f"{consulta_url}/exportar").status_code == 404
    assert client.get(lista_url).json()["consultas"] == []
