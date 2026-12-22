import asyncio
from copy import deepcopy
from threading import Event

import httpx
import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.routers.medias_compras import create_medias_compras_router
from backend.services import blocking_workers
from backend.services import importacoes_sku_detalhe as service


def _item(sku, qtd, valor):
    return {"SKU": sku, "Quantidade": qtd, "Valor unidade": valor, "Valor total": qtd * valor}


def _produto(sku, m3, loja="loja-a"):
    return {"sku": sku, "store_id": loja, "m3 individual": m3, "custo": 10.0, "nome": "Peça"}


@pytest.fixture
def ambiente(monkeypatch, tmp_path):
    estado = {
        "id": "lista-a", "nome_lista": "Pedido teste", "status": "Analisando orçamento",
        "loja": "Loja A", "store_id": "loja-a", "exchange_rate": 5.35,
        "itens": [_item("001", 4, 1.125), _item("002", 2, 4.0), _item("003", 0, 2.0)],
    }
    chamadas = []
    catalogo = {"001": _produto("001", 0.1), "002": _produto("002", 0.3), "003": _produto("003", 0.5)}

    def buscar(client_id, loja, *, skus):
        chamadas.append((client_id, loja, tuple(skus)))
        return {"scope": "store", "store_id": loja, "produtos": [catalogo[sku] for sku in skus if sku in catalogo]}

    monkeypatch.setattr(service.common, "get_tenant_path", lambda tenant: str(tmp_path / tenant))
    monkeypatch.setattr(service.common, "_carregar_listas_pedidos",
                        lambda tenant: [deepcopy(estado)] if tenant == "tenant-a" else [])
    monkeypatch.setattr(service, "_rateios", service.ResultadoCache())
    monkeypatch.setattr(service, "_projecoes", service.ResultadoCache())
    monkeypatch.setattr(service.cadastro_compatibilidade, "visao_produtos_cadastro_contexto_loja", buscar)
    monkeypatch.setattr(service, "_enriquecer_itens_lista_pedido_com_impostos", lambda _client, itens, **_: itens)
    monkeypatch.setattr(service, "_impostos_sku", lambda _client, sku: {"sku": sku, "convenio_mg_st_minas": "SIM"})
    monkeypatch.setattr(service, "_identidade_anuncios", lambda *_: None)
    (tmp_path / "tenant-a").mkdir()
    (tmp_path / "tenant-b").mkdir()
    return estado, chamadas, catalogo, tmp_path


def test_detalhe_compacto_reusa_rateio_entre_skus_e_invalida_somente_entradas(ambiente):
    estado, chamadas, catalogo, tmp_path = ambiente

    def chamadas_lote():
        return [chamada for chamada in chamadas if len(chamada[2]) > 1]

    async def ler(sku):
        return await service.api_importacoes_sku_detalhe("lista-a", sku, "tenant-a")

    async def conferir():
        primeiro, segundo = await asyncio.gather(ler("001"), ler("002"))
        assert primeiro["item"]["SKU"] == "001" and segundo["item"]["SKU"] == "002"
        assert "itens" not in primeiro["lista"] and "por_sku" not in primeiro
        assert primeiro["cadastro"]["custo"] == 10.0
        assert primeiro["fiscal"] == {"sku": "001", "convenio_mg_st_minas": "SIM"}
        assert primeiro["item"]["M3"] == pytest.approx(0.4)
        assert primeiro["rateio"] == segundo["rateio"] == {
            "total_usd": 12.5, "total_m3": pytest.approx(1.0), "m3_completo": True,
            "valor_por_m3": pytest.approx(12.5),
        }
        assert chamadas_lote() == [("tenant-a", "loja-a", ("001", "002"))]

        estado["updated_at"] = "2026-11-04T10:00:00"
        estado["itens"][0]["analise_simulacao_importacao_sku"] = {"custo_unitario": 18}
        reaberto = await ler("001")
        assert reaberto["item"]["analise_simulacao_importacao_sku"]["custo_unitario"] == 18
        assert reaberto["revisao"] == primeiro["revisao"]
        assert len(chamadas_lote()) == 1

        estado["itens"][1]["Valor total"] = 12
        alterado = await ler("001")
        assert alterado["rateio"]["valor_por_m3"] == pytest.approx(16.5)
        assert alterado["revisao"] != primeiro["revisao"]
        assert len(chamadas_lote()) == 2

        catalogo["002"]["m3 individual"] = 0.8
        (tmp_path / "tenant-a" / "cadastro_produtos_lojas.csv").write_text("revisao nova", encoding="utf-8")
        recubado = await ler("002")
        assert recubado["rateio"]["total_m3"] == pytest.approx(2.0)
        assert recubado["item"]["M3"] == pytest.approx(1.6)
        assert len(chamadas_lote()) == 3

    asyncio.run(conferir())


def test_detalhe_compacto_reusa_projecao_apos_cancelar_consulta(ambiente, monkeypatch):
    iniciou, liberar = Event(), Event()
    projetar = service._projetar_sku
    chamadas = []

    def bloquear_projecao(*args, **kwargs):
        chamadas.append(1)
        iniciou.set()
        assert liberar.wait(10)
        return projetar(*args, **kwargs)

    monkeypatch.setattr(service, "_projetar_sku", bloquear_projecao)

    async def conferir():
        def consultar():
            return service.api_importacoes_sku_detalhe("lista-a", "001", "tenant-a")

        primeira = asyncio.create_task(consultar())
        try:
            assert await asyncio.to_thread(iniciou.wait, 10)
            primeira.cancel()
            with pytest.raises(asyncio.CancelledError):
                await primeira
            segunda = asyncio.create_task(consultar())
        finally:
            liberar.set()
        detalhe = await segunda
        assert detalhe["item"]["SKU"] == "001"
        assert await consultar() == detalhe
        assert chamadas == [1]

    asyncio.run(conferir())


def test_rota_compacta_salva_respeita_tenant_e_sku_exato(ambiente):
    _estado, chamadas, _catalogo, _tmp_path = ambiente
    app = FastAPI()
    app.include_router(create_medias_compras_router())
    tenant = ["tenant-a"]
    app.dependency_overrides[service.common.get_tenant_id] = lambda: tenant[0]
    client = TestClient(app)
    base = "/api/medias-compras/listas-pedidos/lista-a/skus"

    resposta = client.get(f"{base}/001", params={"somente_salvos": "true"})
    assert resposta.status_code == 200
    dados = resposta.json()
    assert dados["item"]["SKU"] == "001" and dados["cadastro"] is None
    assert not dados["fiscal_pronto"] and chamadas == []
    assert client.get(f"{base}/1", params={"somente_salvos": "true"}).status_code == 404
    tenant[0] = "tenant-b"
    assert client.get(f"{base}/001").status_code == 404


def test_preco_no_detalhe_grava_so_o_sku_da_lista_e_preserva_aprovacao(tmp_path, monkeypatch):
    common = service.common
    monkeypatch.setattr(common, "get_tenant_path", lambda tenant: str(tmp_path / tenant))
    outro = _item("37", 10, 99)
    alvo = {**_item("037", 30, 1.15), "Valor em dólar": 1.15, "Valor total em dólar": 34.5,
            "valor_total_informado": True, "compra_aprovada": True, "analise_simulacao_importacao_sku": {"antiga": True}}
    lista = {"id": "c63", "store_id": "loja-a", "itens": [alvo, outro]}
    common._salvar_listas_pedidos("tenant-a", [lista, {**lista, "id": "outra"}])
    app = FastAPI()
    app.include_router(create_medias_compras_router())
    app.dependency_overrides[common.get_tenant_id] = lambda: "tenant-a"
    url = "/api/medias-compras/listas-pedidos/c63"
    preco = {"sku": "037", "store_id": "loja-a", "valor_anterior_usd": 1.15, "valor_unitario_usd": 2.45}
    with TestClient(app) as client:
        assert client.put(url, json={"preco_sku": preco, "itens": []}).status_code == 422
        assert client.put(url, json={"preco_sku": {**preco, "store_id": "outra"}}).status_code == 409
        assert client.put(url, json={"preco_sku": {**preco, "valor_unitario_usd": -1}}).status_code == 422
        resposta = client.put(url, json={"preco_sku": preco})
        assert resposta.status_code == 200, resposta.text
        assert resposta.json()["preco_sku"]["total_usd"] == 73.5
        assert client.put(url, json={"preco_sku": {**preco, "valor_unitario_usd": 8}}).status_code == 409
        salvo = client.get(url + "/skus/037?somente_salvos=true").json()["item"]
        assert salvo["Valor unidade"] == salvo["Valor em dólar"] == 2.45
        assert salvo["Valor total"] == salvo["Valor total em dólar"] == 73.5
        assert salvo["compra_aprovada"] and salvo["valor_unitario_informado"]
        assert "valor_total_informado" not in salvo and "analise_simulacao_importacao_sku" not in salvo
    atual, outra = common._carregar_listas_pedidos("tenant-a")
    assert atual["itens"][1] == outro and outra["itens"] == lista["itens"]


@pytest.fixture
def cliente_quantidade(tmp_path, monkeypatch):
    monkeypatch.setattr(service.common, "get_tenant_path", lambda tenant: str(tmp_path / tenant))
    app = FastAPI()
    app.include_router(create_medias_compras_router())
    app.dependency_overrides[service.common.get_tenant_id] = lambda: "tenant-a"
    with TestClient(app) as client:
        yield client


def test_quantidade_preserva_preco_aprovacao_e_cubagem_historica_por_unidade(cliente_quantidade):
    alvo = {**_item("037", 4, 1.125), "Qtd": 4, "Valor total em dólar": 4.5, "valor_total_informado": True,
            "M3": 0.12, "compra_aprovada": True, "compra_aprovada_em": "2026-11-04T10:00:00",
            "analise_simulacao_importacao_sku": {"antiga": True}}
    outro = _item("37", 4, 99)
    lista = {"id": "a", "store_id": "loja-a", "status": "Recebido", "itens": [alvo, outro]}
    outra = {**lista, "id": "b", "store_id": "loja-b"}
    service.common._salvar_listas_pedidos("tenant-a", [lista, outra])
    url = "/api/medias-compras/listas-pedidos/a"

    def editar(anterior, nova):
        pedido = {"sku": "037", "store_id": "loja-a", "quantidade_anterior": anterior, "quantidade": nova}
        return cliente_quantidade.put(url, json={"quantidade_sku": pedido})

    resposta = editar(4, 5)
    assert resposta.status_code == 200, resposta.text
    dados = resposta.json()
    assert dados["success"] and dados["updated_at"]
    assert dados["quantidade_sku"] == {
        "sku": "037", "store_id": "loja-a", "quantidade": 5, "valor_unitario_usd": 1.125,
        "total_usd": 5.63, "m3": pytest.approx(0.15),
    }
    assert editar(4, 8).status_code == 409
    atual, intacta = service.common._carregar_listas_pedidos("tenant-a")
    salvo = atual["itens"][0]
    assert salvo["Quantidade"] == salvo["Qtd"] == 5 and salvo["Valor unidade"] == 1.125
    assert salvo["Valor total"] == salvo["Valor total em dólar"] == 5.63
    assert salvo["M3"] == pytest.approx(0.15)
    assert salvo["compra_aprovada"] and salvo["compra_aprovada_em"] == alvo["compra_aprovada_em"]
    assert "valor_total_informado" not in salvo and "analise_simulacao_importacao_sku" not in salvo
    assert atual["itens"][1] == outro and intacta == outra

    zerado = editar(5, 0).json()["quantidade_sku"]
    assert zerado["quantidade"] == zerado["total_usd"] == zerado["m3"] == 0
    restaurado = editar(0, 6).json()["quantidade_sku"]
    assert restaurado["valor_unitario_usd"] == 1.125 and restaurado["total_usd"] == 6.75
    assert restaurado["m3"] == pytest.approx(0.18)


def test_quantidade_rejeita_valor_ou_destino_invalido_e_aceita_item_sem_cubagem(cliente_quantidade):
    item = {"SKU": "001", "Quantidade": 2, "Valor total": 2.5}
    lista = {"id": "a", "store_id": "loja-a", "itens": [item]}
    duplicada = {**lista, "id": "b", "itens": [item, item]}
    service.common._salvar_listas_pedidos("tenant-a", [lista, duplicada])
    url = "/api/medias-compras/listas-pedidos/"
    pedido = {"sku": "001", "store_id": "loja-a", "quantidade_anterior": 2, "quantidade": 3}

    def editar(destino="a", **alteracoes):
        return cliente_quantidade.put(url + destino, json={"quantidade_sku": {**pedido, **alteracoes}})

    for valor in (-1, 1.5, "3", True, 2**53):
        assert editar(quantidade=valor).status_code == 422
    assert editar(quantidade_anterior=False).status_code == 422
    assert cliente_quantidade.put(url + "a", json={"quantidade_sku": pedido, "itens": []}).status_code == 422
    assert editar(sku="1").status_code == 404
    assert editar(store_id="loja-b").status_code == 409
    assert editar("b").status_code == 409
    assert service.common._carregar_listas_pedidos("tenant-a") == [lista, duplicada]
    resposta = editar()
    assert resposta.status_code == 200, resposta.text
    salvo = resposta.json()["quantidade_sku"]
    assert salvo["m3"] is None
    assert salvo["valor_unitario_usd"] == 1.25 and salvo["total_usd"] == 3.75


def test_preco_persiste_enquanto_todas_as_vagas_de_calculo_estao_ocupadas(tmp_path, monkeypatch):
    common = service.common
    monkeypatch.setattr(common, "get_tenant_path", lambda tenant: str(tmp_path / tenant))
    lista = {"id": "lista-a", "store_id": "loja-a", "itens": [_item("001", 4, 1.25)]}
    common._salvar_listas_pedidos("tenant-a", [lista])
    app = FastAPI()
    app.include_router(create_medias_compras_router())
    app.dependency_overrides[common.get_tenant_id] = lambda: "tenant-a"
    preco = {"sku": "001", "store_id": "loja-a", "valor_anterior_usd": 1.25, "valor_unitario_usd": 2.5}
    liberar = Event()

    def calcular(inicio):
        inicio.set()
        assert liberar.wait(10)

    async def conferir():
        inicios = [Event() for _ in range(blocking_workers.HEAVY_WORKER_LIMIT)]
        calculos = [asyncio.create_task(blocking_workers.run_heavy(calcular, inicio)) for inicio in inicios]
        try:
            assert all(await asyncio.gather(*(asyncio.to_thread(inicio.wait, 5) for inicio in inicios)))
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://jk.test") as client:
                resposta = await asyncio.wait_for(
                    client.put("/api/medias-compras/listas-pedidos/lista-a", json={"preco_sku": preco}), timeout=3,
                )
            assert resposta.status_code == 200, resposta.text
            item = common._carregar_listas_pedidos("tenant-a")[0]["itens"][0]
            assert item["Valor unidade"] == 2.5 and item["Valor total"] == 10
        finally:
            liberar.set()
            await asyncio.gather(*calculos)

    asyncio.run(conferir())


def test_validacao_leve_da_margem_confere_fontes_sem_reprocessar_cadastro(ambiente, monkeypatch):
    estado, chamadas, _catalogo, tmp_path = ambiente
    identidade = {"seller_id": "seller-a", "site_id": "MLB", "fontes_versao": "planilha-a"}
    monkeypatch.setattr(service, "_identidade_anuncios", lambda *_: dict(identidade))
    monkeypatch.setattr(service.common, "_resolver_escopo_loja_medias", lambda *_, **__: {
        "scope": "store", "store_id": "loja-a", "loja": "Loja A",
    })

    async def conferir():
        completo = await service.api_importacoes_sku_detalhe("lista-a", "001", "tenant-a")
        selo = completo["revisao_fontes_margem"]
        from backend.services import importacoes_base_custos
        base = await importacoes_base_custos.api_importacoes_base_custos("lista-a", "tenant-a", somente_revisao=True)
        assert completo["revisao_fontes_custo"] == base["revisoes_sku"]["001"]
        chamadas.clear()
        estado["itens"][0]["analise_simulacao_importacao_sku"] = {"custo_unitario": 18}
        validado = await service.api_importacoes_sku_detalhe("lista-a", "001", "tenant-a", validar_margem=True)
        assert validado == {"revisao_fontes_margem": selo, "anuncios_identidade": identidade}
        assert chamadas == []

        identidade["seller_id"] = "seller-b"
        nova_conta = await service.api_importacoes_sku_detalhe("lista-a", "001", "tenant-a", validar_margem=True)
        assert nova_conta["anuncios_identidade"]["seller_id"] == "seller-b"

        (tmp_path / "tenant-a" / "impostos_regras.json").write_text("[]", encoding="utf-8")
        novo_fiscal = await service.api_importacoes_sku_detalhe("lista-a", "001", "tenant-a", validar_margem=True)
        assert novo_fiscal["revisao_fontes_margem"] != selo
        estado["exchange_rate"] = 5.0
        novo_custo = await service.api_importacoes_sku_detalhe("lista-a", "001", "tenant-a", validar_margem=True)
        assert novo_custo["revisao_fontes_margem"] != novo_fiscal["revisao_fontes_margem"]
        assert chamadas == []

    asyncio.run(conferir())


def test_rateio_historico_preserva_medida_e_cubagem_pendente(ambiente):
    estado, chamadas, _catalogo, _tmp_path = ambiente
    estado["status"] = "Recebido"
    estado["itens"][0]["M3"] = 0.2
    estado["itens"][1]["Cubagem status"] = "pendente"

    resultado = asyncio.run(service.api_importacoes_sku_detalhe("lista-a", "001", "tenant-a"))

    assert resultado["item"]["Cubagem status"] == "historico"
    assert resultado["item"]["M3"] == pytest.approx(0.2)
    assert resultado["rateio"]["total_m3"] == pytest.approx(0.2)
    assert resultado["rateio"]["valor_por_m3"] is None
    assert not resultado["rateio"]["m3_completo"]
    assert chamadas == [("tenant-a", "loja-a", ("001",))]


def test_fiscal_filtra_antes_de_classificar_e_mantem_sku_exato(monkeypatch, tmp_path):
    fiscal = service.impostos_regras
    (tmp_path / "cadastro_produtos.csv").touch()
    monkeypatch.setattr(fiscal, "get_tenant_path", lambda _: str(tmp_path))
    def migracao_indevida(*_):
        pytest.fail("A consulta fiscal por SKU não deve migrar o legado.")
    monkeypatch.setattr(fiscal, "_migrar_arquivo_legado_para_tenant", migracao_indevida, raising=False)
    monkeypatch.setattr(fiscal, "ler_csv", lambda *args, **kw: pd.DataFrame([
        {"sku": "A-1", "nome": "Alias", "ncm": "1"},
        {"sku": "A-JAN", "nome": "Exato", "ncm": "2"},
        {"sku": "Outro", "nome": "Não solicitado", "ncm": "3"},
    ]))
    monkeypatch.setattr(fiscal, "_carregar_regras_impostos", lambda _: [])
    monkeypatch.setattr(fiscal, "_indice_ncm_referencia_por_ncm", lambda _: {}, raising=False)
    monkeypatch.setattr(fiscal, "_carregar_convenio_mg_referencia", lambda _: [], raising=False)
    monkeypatch.setattr(fiscal, "_resumir_convenio_mg_para_sku",
                        lambda ncm, *_args: {"convenio_mg_mva": ncm}, raising=False)

    def classificar(df, _):
        assert df["sku"].tolist() == ["A-1", "A-JAN"]
        return df

    monkeypatch.setattr(fiscal, "_aplicar_classificacao_fiscal_fallback", classificar)
    assert service._impostos_sku("tenant-a", "A-JAN")["convenio_mg_mva"] == "2"
