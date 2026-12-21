"""Regressões de escopo, paginação e retomada na consulta CBS do Estoque."""

import csv
from decimal import Decimal
import io
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.routers import estoque_cbs as api
from backend.services import estoque_cbs_consultas as consultas
from backend.services import estoque_cbs_saldos as saldos
from backend.services.estoque_cbs_full import EstoqueFullCBS


CNPJ = "11222333000181"
EMPRESA = {"id": CNPJ, "cnpj": CNPJ, "nome": "Empresa teste", "vinculo": "autorizacao-1"}
CHAVE_NOVA = "1" * 44
CHAVE_ANTIGA = "2" * 44


def _config():
    return {
        "modo": "inventario_2026", "data_inicio": "2026-12-01", "data_fim": "2026-12-31",
        "ajustes_aquisicao": {},
        "inventario": {
            "data_referencia": "2026-12-31", "fonte": "Inventário",
            "itens": [
                {"sku": sku, "descricao": "=1+1", "ncm": "12345678", "unidade": "UN",
                 "saldo_proprio": "10", "saldo_full": "1"} for sku in ("0005", "5")
            ],
        },
    }


def _resumo(id_nota, chave, situacao, horario):
    return {
        "id": id_nota, "chaveAcesso": chave, "numero": id_nota,
        "situacao": situacao, "tipo": 0, "dataEmissao": f"2026-12-{horario} 09:00:00",
    }


@pytest.mark.parametrize("status_xml", [400, 404])
def test_ultima_nota_pendente_nao_reaproveita_nota_antiga_e_preserva_sku(monkeypatch, tmp_path, status_xml):
    db = consultas.ConsultasCBS(tmp_path)
    job = db.criar(EMPRESA, _config())
    perguntas = []

    class Bling:
        def __init__(self, conexao, *, cancelar):
            self.cancelar = cancelar

        def identificar(self, cnpj_esperado):
            assert cnpj_esperado == CNPJ

        def pagina_entradas(self, inicio, fim, pagina):
            perguntas.append(pagina)
            # Entrada antiga listada primeiro. A ordem dos itens devolvidos não é a ordem fiscal.
            if pagina == 1:
                return [_resumo("1", CHAVE_ANTIGA, 5, "10"), _resumo("2", CHAVE_NOVA, 5, "19")]
            return []

        def detalhar_nfe(self, identificador):
            skus = ["0005"] if identificador == "2" else ["0005", "5"]
            return {"situacao": 5, "itens": [{"codigo": sku} for sku in skus]}

        def obter_xml(self, chave, *, referencia=None):
            if chave == CHAVE_NOVA:
                raise consultas.BlingCBSError(status_xml, "bling_xml_ausente", "XML ausente no Bling.")
            return "xml-ficticio-para-teste"

    monkeypatch.setattr(consultas, "BlingCBS", Bling)
    monkeypatch.setattr(consultas, "PAGINA_NFE", 2)
    monkeypatch.setattr(consultas, "decodificar_xml", lambda payload: payload.encode())
    monkeypatch.setattr(
        consultas, "parse_nfe", lambda xml, **kw: {
            "chave": CHAVE_ANTIGA, "numero": "1", "data_nfe": "2026-12-10",
            "itens": [
                {"operacao": "aquisicao", "sku_xml": sku, "numero_item": str(i)}
                for i, sku in enumerate(("0005", "5"), 1)
            ],
        },
    )
    monkeypatch.setattr(
        consultas, "avaliar_item", lambda produto, nota, item, config: {
            "xml_localizado": True, "xml_validado": True, "situacao_documental": "validada",
            "situacao_fiscal": "elegivel", "hipotese": "cumulativo", "quantidade_total": produto["quantidade_total"],
            "valor_estoque": "200.00", "valor_elegivel": "200.00", "credito_potencial": "18.50",
        },
    )

    consultas.executar_consulta(db, job, None)
    registro = db.obter(job)
    resultado = consultas.resposta_consulta(registro)
    assert perguntas == [1, 2]
    assert resultado["estado"] == "concluida"
    nova, antiga = resultado["linhas"]
    assert (nova["sku"], nova["numero_nfe"], nova["situacao_fiscal"]) == ("0005", "2", "pendente")
    assert (antiga["sku"], antiga["numero_nfe"], antiga["situacao_fiscal"]) == ("5", "1", "elegivel")
    assert resultado["indicadores"]["parcial"]
    assert resultado["indicadores"]["cobertura"] == "50.00"
    csv_dados = list(csv.DictReader(io.StringIO(consultas.exportar_consulta(registro).decode("utf-8-sig")), delimiter=";"))
    assert csv_dados[0]["SKU"] == "'0005"
    assert csv_dados[0]["Descrição"] == "'=1+1"
    assert csv_dados[0]["Resultado parcial"] == "Sim"
    assert db.ler_xml(registro, CHAVE_ANTIGA)
    assert db.ler_xml({**dict(registro), "vinculo": "autorizacao-2"}, CHAVE_ANTIGA) is None


def test_retomada_preserva_pagina_e_nao_reconsulta_a_primeira(monkeypatch, tmp_path):
    db = consultas.ConsultasCBS(tmp_path)
    job = db.criar(EMPRESA, _config())
    perguntas = []

    class Bling:
        def __init__(self, conexao, *, cancelar):
            self.cancelar = cancelar

        def identificar(self, cnpj_esperado):
            return None

        def pagina_entradas(self, inicio, fim, pagina):
            perguntas.append(pagina)
            if pagina == 1:
                db.interromper(job)
                return [_resumo("1", CHAVE_NOVA, 2, "15")]
            return []

    monkeypatch.setattr(consultas, "BlingCBS", Bling)
    monkeypatch.setattr(consultas, "PAGINA_NFE", 1)
    consultas.executar_consulta(db, job, None)
    interrompida = db.obter(job)
    assert interrompida["estado"] == "interrompida"
    assert db.retomar(interrompida)
    consultas.executar_consulta(db, job, None)
    resultado = consultas.resposta_consulta(db.obter(job))
    assert perguntas == [1, 2]
    assert resultado["estado"] == "concluida"
    assert resultado["indicadores"]["xmls_pendentes"] == 2


def test_api_tenant_e_vinculo_isolam_status_e_exportacao(monkeypatch, tmp_path):
    app = FastAPI()
    app.include_router(api.router)
    tenant = ["a"]

    async def autenticado():
        return tenant[0]

    class Conexao:
        vinculo = "autorizacao-1"

    app.dependency_overrides[api.get_tenant_id] = autenticado
    monkeypatch.setattr(api, "get_tenant_path", lambda client_id: tmp_path / client_id)
    monkeypatch.setattr(api, "_lojas_autorizadas", lambda client_id: [Conexao()])
    job = api._db("a").criar(EMPRESA, _config())
    url = f"/api/estoque/cbs/consultas/{job}"
    with TestClient(app) as client:
        assert client.get(url).status_code == 200
        assert client.get(url + "/exportar").status_code == 200
        tenant[0] = "b"
        assert client.get(url).status_code == 404
        assert client.get(url + "/exportar").status_code == 404
        tenant[0] = "a"
        Conexao.vinculo = "autorizacao-2"
        assert client.get(url).status_code == 404
        assert client.get(url + "/exportar").status_code == 404


def _full(saldos_ml, *, completo=True, skus_pendentes=None):
    return EstoqueFullCBS(
        saldos={sku: Decimal(qtd) for sku, qtd in saldos_ml.items()},
        pendencias=[] if completo else ["Conta Mercado Livre sem acesso ao Full."],
        estado="confirmado" if completo else "parcial",
        consultado_em="2026-12-16T12:00:00-03:00",
        contas_consultadas=int(completo), contas_total=1, skus_pendentes=set(skus_pendentes or ()),
        vinculos={"loja-a": "vinculo-ml-a"} if completo else {},
        catalogo_completo=completo,
    )


def _bling_saldos(total, desconsiderar):

    class Bling:
        def ler_json(self, path, params):
            return {
                "/depositos": [
                    {"id": 10, "descricao": "Loja", "situacao": 1, "padrao": True},
                    {"id": 20, "descricao": "Mercado Livre Full", "situacao": 1, "desconsiderarSaldo": desconsiderar},
                ],
                "/produtos": [{"id": 123, "codigo": "005", "nome": "Produto", "tipo": "P"}],
                "/produtos/123": {"id": 123, "unidade": "UN", "codigo": "005", "tributacao": {"ncm": "12345678"}},
                "/estoques/saldos": [{
                    "produto": {"id": 123}, "saldoFisicoTotal": total,
                    "depositos": [{"id": 10, "saldoFisico": 10}, {"id": 20, "saldoFisico": 3}],
                }],
            }[path]

    return Bling()


@pytest.mark.parametrize(("total", "desconsiderar", "pendente"), [
    (13, False, False),
    (10, True, False),
    (12, True, True),
])
def test_saldos_usam_full_do_mercado_livre_e_descartam_espelho_bling(total, desconsiderar, pendente):
    estoque, pendencias = saldos.ler_estoque_atual(
        _bling_saldos(total, desconsiderar), lambda: None, lambda *_: None, estoque_full=_full({"005": "7"}),
    )
    assert not pendencias
    assert bool(estoque[0]["pendencias_estoque"]) == pendente
    assert (estoque[0]["sku"], estoque[0]["saldo_proprio"], estoque[0]["saldo_full"], estoque[0]["quantidade_total"]) == (
        "005", "10", "7", "17",
    )


def test_full_indisponivel_nao_vira_zero_nem_usa_saldo_bling():
    estoque, pendencias = saldos.ler_estoque_atual(
        _bling_saldos(10, True), lambda: None, lambda *_: None, estoque_full=_full({}, completo=False),
    )
    assert pendencias
    assert estoque[0]["saldo_proprio"] == "10"
    assert estoque[0]["saldo_full"] is None
    assert estoque[0]["quantidade_total"] is None
    assert estoque[0]["full_status"] == "pendente"


def test_sku_exclusivo_do_full_fica_visivel_sem_presumir_cadastro_fiscal():
    estoque, _ = saldos.ler_estoque_atual(
        _bling_saldos(10, True), lambda: None, lambda *_: None, estoque_full=_full({"0008": "5"}),
    )
    proprio, externo = estoque
    assert (proprio["sku"], proprio["saldo_full"]) == ("005", "0")
    assert (externo["sku"], externo["saldo_full"]) == ("0008", "5")
    assert externo["quantidade_total"] is None
    assert externo["pendencias_estoque"]


def _consulta_persistida(db, *, legado):
    config = {**_config(), "modo": "atual", "inventario": None}
    job = db.criar(EMPRESA, config)
    lease, registro = db.adquirir(job)
    dados = json.loads(registro["dados"])
    dados["linhas"] = [saldos.linha_estoque(
        {"sku": "005", "descricao": "Produto", "ncm": "12345678", "unidade": "UN", "saldo_proprio": 10, "saldo_full": 3},
        "2026-12-16",
    )]
    dados["resultados"] = {"0": {
        "situacao_documental": "validada", "situacao_fiscal": "elegivel", "xml_localizado": True,
        "xml_validado": True, "valor_estoque": "100.00", "valor_elegivel": "100.00",
        "credito_potencial": "9.25", "parcela_mensal": "0.77", "memoria_calculo": {"quantidade": "13"},
    }}
    if not legado:
        dados["vinculos_estoque_full"] = {"loja-a": "vinculo-ml-a"}
        dados["estoque_full"] = {"fonte": "mercado_livre", "estado": "confirmado"}
    db.gravar(job, lease, dados, "concluida")
    return job


def test_historico_full_bling_pede_recalculo_e_suprime_valores_incorretos(tmp_path):
    db = consultas.ConsultasCBS(tmp_path)
    job = _consulta_persistida(db, legado=True)
    registro = db.obter(job)
    publico = consultas.resposta_consulta(registro)
    assert publico["recalculo_necessario"]
    assert publico["estoque_full"] == {"fonte": "bling_legado", "estado": "recalcular"}
    assert publico["indicadores"]["parcial"]
    linha = publico["linhas"][0]
    assert linha["saldo_proprio"] == "10"
    for chave in ("saldo_full", "quantidade_total", "valor_estoque", "credito_potencial", "memoria_calculo"):
        assert linha[chave] is None
    csv_dados = list(csv.DictReader(io.StringIO(consultas.exportar_consulta(registro).decode("utf-8-sig")), delimiter=";"))
    assert csv_dados[0]["Fonte do saldo Full"] == "bling_legado"
    assert not csv_dados[0]["Saldo Full"]


def test_revogacao_conta_mercado_livre_isola_status_exportacao_e_lista(monkeypatch, tmp_path):
    app = FastAPI()
    app.include_router(api.router)

    class Conexao:
        vinculo = "autorizacao-1"

    async def autenticado():
        return "a"

    vinculos = {"loja-a": "vinculo-ml-a"}
    app.dependency_overrides[api.get_tenant_id] = autenticado
    monkeypatch.setattr(api, "get_tenant_path", lambda _: tmp_path)
    monkeypatch.setattr(api, "_lojas_autorizadas", lambda _: [Conexao()])
    monkeypatch.setattr(api, "vinculos_mercado_livre", lambda _, ids: {i: vinculos[i] for i in ids if i in vinculos})
    job = _consulta_persistida(api._db("a"), legado=False)
    url = f"/api/estoque/cbs/consultas/{job}"
    lista = f"/api/estoque/cbs/consultas?empresa_id={CNPJ}"
    with TestClient(app) as client:
        assert client.get(url).status_code == 200
        assert client.get(url + "/exportar").status_code == 200
        assert len(client.get(lista).json()["consultas"]) == 1
        vinculos.clear()
        assert client.get(url).status_code == 404
        assert client.get(url + "/exportar").status_code == 404
        assert client.get(lista).json()["consultas"] == []

def test_consulta_atual_usa_contas_da_empresa_e_grava_origem_full(monkeypatch, tmp_path):
    class Conexao:
        client_id = "tenant-a"
        store_id = "loja-a"

    class Bling:
        def __init__(self, conexao, *, cancelar):
            assert conexao.client_id == "tenant-a"

        def identificar(self, cnpj_esperado):
            assert cnpj_esperado == CNPJ

        def pagina_entradas(self, inicio, fim, pagina):
            return []

    full = _full({"005": "7"})

    def consultar(client_id, cnpj, lojas, *, check):
        assert (client_id, cnpj, lojas) == ("tenant-a", CNPJ, ["loja-a", "loja-b"])
        check()
        return full

    def estoque(bl, check, progresso, *, estoque_full):
        assert estoque_full is full
        return saldos.ler_estoque_atual(
            _bling_saldos(10, True), check, progresso, estoque_full=estoque_full,
        )

    monkeypatch.setattr(consultas, "BlingCBS", Bling)
    monkeypatch.setattr(consultas, "ler_estoque_full", consultar)
    monkeypatch.setattr(consultas, "ler_estoque_atual", estoque)
    db = consultas.ConsultasCBS(tmp_path)
    id_consulta = db.criar({**EMPRESA, "store_ids_bling": ["loja-a", "loja-b"]}, {**_config(), "modo": "atual"})
    consultas.executar_consulta(db, id_consulta, Conexao())
    registro = db.obter(id_consulta)
    resultado = consultas.resposta_consulta(registro)
    assert resultado["estado"] == "concluida"
    assert resultado["estoque_full"]["fonte"] == "mercado_livre"
    assert resultado["linhas"][0]["saldo_full"] == "7"
    assert json.loads(registro["dados"])["vinculos_estoque_full"] == {"loja-a": "vinculo-ml-a"}


def test_api_inicia_com_empresa_e_resolve_o_periodo_sem_dados_fiscais(monkeypatch, tmp_path):
    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[api.get_tenant_id] = lambda: "tenant-cbs"
    conexao = object()
    monkeypatch.setattr(api, "_lojas_autorizadas", lambda client_id: [conexao])
    monkeypatch.setattr(api, "_identificar_empresas", lambda conexoes: ([(EMPRESA, conexao)], []))
    monkeypatch.setattr(api, "get_tenant_path", lambda client_id: tmp_path / client_id)
    iniciadas = []
    monkeypatch.setattr(api, "_iniciar", lambda db, job, conta: iniciadas.append((job, conta)))

    with TestClient(app) as client:
        base = "/api/estoque/cbs"
        empresas = client.get(base + "/empresas").json()
        response = client.post(base + "/consultas", json={"empresa_id": CNPJ})

    assert response.status_code == 202
    dados = response.json()
    assert iniciadas == [(dados["id"], conexao)]
    assert dados["modo"] == "atual"
    assert dados["data_inicio"] == empresas["periodo_padrao"]["data_inicio"] == "2024-01-01"
    assert dados["data_fim"] == empresas["periodo_padrao"]["data_fim"] <= "2026-12-31"
    assert dados["parametros_fiscais"] == {
        "regime": "desconhecido", "pis_cofins_2026": "desconhecido",
        "cbs_regular_2027": None, "recuperaveis": None,
    }


@pytest.mark.parametrize(("saldos_ml", "valor", "quantidade"), [({}, "20", "10"), ({"005": "7"}, "34", "17")])
def test_consulta_valora_saldos_confirmados_quando_o_full_esta_incompleto(
    monkeypatch, tmp_path, saldos_ml, valor, quantidade,
):
    from types import SimpleNamespace

    class Bling:
        def __init__(self, conexao, *, cancelar):
            self.ler_json = _bling_saldos(10, True).ler_json

        def identificar(self, cnpj_esperado):
            assert cnpj_esperado == CNPJ

        def pagina_entradas(self, inicio, fim, pagina):
            return [_resumo("1", CHAVE_NOVA, 5, "10")]

        def detalhar_nfe(self, identificador):
            return {"situacao": 5, "itens": [{"codigo": "005"}]}

        def obter_xml(self, chave, *, referencia=None):
            return b"xml-ficticio-para-teste"

    monkeypatch.setattr(consultas, "BlingCBS", Bling)
    monkeypatch.setattr(consultas, "ler_estoque_full", lambda *a, **kw: _full(saldos_ml, completo=False))
    monkeypatch.setattr(consultas, "decodificar_xml", lambda payload: payload)
    monkeypatch.setattr(
        consultas, "parse_nfe", lambda xml, **kw: {
            "chave": CHAVE_NOVA, "numero": "1", "data_nfe": "2026-12-10",
            "itens": [{"operacao": "aquisicao", "sku_xml": "005", "numero_item": "1"}],
        },
    )
    monkeypatch.setattr(
        consultas, "avaliar_item", lambda produto, nota, item, config: {
            "xml_localizado": True, "xml_validado": True, "situacao_documental": "validada",
            "situacao_fiscal": "pendente", "valor_estoque": str(Decimal(produto["quantidade_total"]) * 2),
            "credito_potencial": None, "pendencias": ["Confirme o regime fiscal."],
        },
    )
    db = consultas.ConsultasCBS(tmp_path)
    consulta_id = db.criar(EMPRESA, {**_config(), "modo": "atual", "inventario": None})
    consultas.executar_consulta(db, consulta_id, SimpleNamespace(client_id="tenant-a", store_id="loja-a"))
    resultado = consultas.resposta_consulta(db.obter(consulta_id))

    assert resultado["estado"] == "concluida"
    linha, = resultado["linhas"]
    assert linha["quantidade_total"] is None
    assert linha["quantidade_valorada"] == quantidade
    assert linha["saldo_full"] == saldos_ml.get("005")
    assert linha["valor_estoque"] == valor
    assert saldos.PENDENCIA_FULL in linha["pendencias"]
    assert "Confirme o regime fiscal." in linha["pendencias"]
    assert resultado["indicadores"]["valor_total"] == f"{valor}.00"
    assert resultado["indicadores"]["valor_calculado"]
    assert not resultado["indicadores"]["credito_calculado"]
    assert resultado["indicadores"]["parcial"]
