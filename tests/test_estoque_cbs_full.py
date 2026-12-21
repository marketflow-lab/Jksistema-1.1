from decimal import Decimal
from types import SimpleNamespace

from backend.services import estoque_cbs_full as full


CNPJ = "11222333000181"


def _loja(store_id, seller, **dados):
    return {
        "store_id": store_id, "nome": "Loja " + store_id,
        "integracoes": {
            "mercadolivre": {"user_id": seller, "site_id": "MLB", "access_token": "simulado", "app_id": "12"},
        },
        **dados,
    }


def _estoque(inventory_id, disponivel, indisponivel=0, detalhes=None):
    resposta = {
        "inventory_id": inventory_id, "total": disponivel + indisponivel,
        "available_quantity": disponivel, "not_available_quantity": indisponivel,
    }
    if detalhes is not None:
        resposta["not_available_detail"] = detalhes
    return resposta


def _item(seller, item_id, **kwargs):
    return {
        "id": item_id, "site_id": "MLB", "seller_id": int(seller),
        "shipping": {"logistic_type": "fulfillment"},
        **kwargs,
    }


def _transporte(monkeypatch, lojas, respostas, documentos=None):
    chamadas = []
    documentos = documentos or {}

    def ler_lojas(tenant):
        assert tenant == "teste"
        return lojas

    def cfg(tenant, nome, store_id, *, seller_id, site_id):
        assert tenant == "teste"
        assert site_id == "MLB"
        assert any(loja["store_id"] == store_id and full._seller(loja) == seller_id for loja in lojas)
        return {"access_token": f"simulado:{seller_id}:{store_id}"}

    def api(tenant, nome, token, metodo, url, *, headers, params, timeout):
        assert tenant == "teste"
        assert metodo == "GET"
        assert headers.get("Authorization") == f"Bearer {token}"
        _, seller, store_id = token.split(":")
        path = url.removeprefix(full._API)
        chamadas.append((seller, store_id, path, dict(params or {})))
        if path == "/users/me":
            dados = {
                "id": int(seller), "site_id": "MLB",
                "identification": {"type": "CNPJ", "number": documentos.get(seller, CNPJ)},
            }
        else:
            dados = respostas[(seller, path)]
            if callable(dados):
                dados = dados(params)
        if dados is None:
            return SimpleNamespace(status_code=503)
        return SimpleNamespace(status_code=200, json=lambda: dados)

    monkeypatch.setattr(full.integracoes, "ler_lojas", ler_lojas)
    monkeypatch.setattr(full, "obter_cfg_ml_snapshot", cfg)
    monkeypatch.setattr(full, "_ml_http_request", api)
    return chamadas


def test_empresa_e_seller_isolados_com_variacoes_e_inventario_compartilhado(monkeypatch):
    lojas = [_loja("a", "101"), _loja("a2", "101"), _loja("b", "102"), _loja("fora", "103")]
    item_id1 = "MLB10001"
    item_id2 = "MLB10002"
    item_id3 = "MLB10003"

    def listar(params):
        scroll = params.get("scroll_id")
        if scroll == "avancar":
            return {"results": [item_id3], "paging": {"total": 3}, "scroll_id": None}
        return {"results": [item_id1, item_id2], "paging": {"total": 3}, "scroll_id": "avancar"}

    def detalhes(params):
        por_id = {
            item_id1: _item("101", item_id1, inventory_id="PAI", seller_custom_field="PAI", variations=[
                {"id": 10, "inventory_id": "SHARED", "seller_custom_field": "REFERENCIA-INTERNA",
                 "attributes": [{"id": "SELLER_SKU", "value_name": "0005"}]},
            ]),
            item_id2: _item("101", item_id2, inventory_id="SHARED", seller_custom_field="0005"),
            item_id3: _item("101", item_id3, inventory_id="OUTRO", seller_custom_field="0005"),
        }
        return [{"id": ident, "status_code": 200, "body": por_id[ident]} for ident in params["ids"].split(",")]

    chamadas = _transporte(monkeypatch, lojas, {
        ("101", "/users/101/items/search"): listar,
        ("101", "/items/bulk"): detalhes,
        ("101", "/inventories/SHARED/stock/fulfillment"): _estoque("SHARED", 5, 4, [
            {"status": "lost", "quantity": 1}, {"status": "withdrawal", "quantity": 1},
            {"status": "damage", "quantity": 1}, {"status": "noFiscalCoverage", "quantity": 1},
        ]),
        ("101", "/inventories/OUTRO/stock/fulfillment"): _estoque("OUTRO", 2),
    }, documentos={"102": "11222333000262"})
    saldo = full.ler_estoque_full("teste", CNPJ, ["a", "a2", "b"])
    assert saldo.saldos == {"0005": Decimal(10)}
    assert saldo.estado == "parcial"  # O Bling indica loja ligada cujo CNPJ Mercado Livre diverge.
    assert not saldo.catalogo_completo
    assert saldo.contas_consultadas == 1 and saldo.contas_total == 2
    assert set(saldo.vinculos) == {"a"}
    assert sum(chamada[2].endswith("SHARED/stock/fulfillment") for chamada in chamadas) == 1
    assert all(chamada[1] not in {"a2", "fora"} for chamada in chamadas)
    assert not any(chamada[2].startswith("/users/102/items") for chamada in chamadas)


def test_sku_pendente_nao_derruba_cobertura_de_outros_skus(monkeypatch):
    ids = ["MLB10000", "MLB10001", "MLB10002"]
    items = [
        _item("101", ids[0], inventory_id="VALIDO", seller_custom_field="5"),
        _item("101", ids[1], inventory_id="PENDENTE", seller_custom_field="0005"),
        _item("101", ids[2], inventory_id="SEMRESPOSTA", seller_custom_field="6"),
    ]
    _transporte(monkeypatch, [_loja("a", "101")], {
        ("101", "/users/101/items/search"): {"results": ids, "paging": {"total": 3}, "scroll_id": None},
        ("101", "/items/bulk"): [{"status_code": 200, "body": item} for item in items],
        ("101", "/inventories/VALIDO/stock/fulfillment"): _estoque("VALIDO", 0),
        ("101", "/inventories/PENDENTE/stock/fulfillment"): _estoque("PENDENTE", 4, 6, [
            {"status": "not_supported", "quantity": 6},
        ]),
        ("101", "/inventories/SEMRESPOSTA/stock/fulfillment"): None,
    })
    saldo = full.ler_estoque_full("teste", CNPJ, ["a"])
    assert saldo.saldos == {"5": Decimal(0)}
    assert saldo.skus_pendentes == {"0005", "6"}
    assert saldo.catalogo_completo
    assert saldo.estado == "parcial"


def test_inventario_compartilhado_entre_skus_e_sem_identificador_global(monkeypatch):
    ids = ["MLB10000", "MLB10001", "MLB10002"]
    items = [
        _item("101", ids[0], inventory_id="MESMO", seller_custom_field="5"),
        _item("101", ids[1], inventory_id="MESMO", seller_custom_field="0005"),
        _item("101", ids[2], inventory_id=None, seller_custom_field=None),
    ]
    chamadas = _transporte(monkeypatch, [_loja("a", "101")], {
        ("101", "/users/101/items/search"): {"results": ids, "paging": {"total": 3}, "scroll_id": None},
        ("101", "/items/bulk"): [{"status_code": 200, "body": item} for item in items],
    })
    saldo = full.ler_estoque_full("teste", CNPJ, ["a"])
    assert not saldo.saldos
    assert saldo.skus_pendentes == {"0005", "5"}
    assert not saldo.catalogo_completo
    assert saldo.estado == "parcial"
    assert not any("/inventories/" in chamada[2] for chamada in chamadas)


def test_catalogo_interrompido_nao_confirma_ausencia_de_full(monkeypatch):
    _transporte(monkeypatch, [_loja("a", "101")], {
        ("101", "/users/101/items/search"): {"results": [], "paging": {"total": 2}, "scroll_id": None},
    })
    saldo = full.ler_estoque_full("teste", CNPJ, ["a"])
    assert saldo.estado == "indisponivel"
    assert not saldo.catalogo_completo
    assert not saldo.saldos


def test_vinculo_central_sumiu_do_bootstrap(monkeypatch):
    store_id = "a" * 32
    loja = _loja(store_id, "101", owner_client_id="dono", access="read")
    loja["integracoes"]["mercadolivre"]["access_token"] = full.central_accounts_client.PREFIX + "simulado"
    remoto = {
        "store_id": store_id, "nome": loja["nome"], "owner_client_id": "dono", "access": "read",
        "integracoes": {"mercadolivre": {"user_id": "101", "site_id": "MLB", "connected": True, "central": True}},
    }
    bootstrap = {"stores": [remoto]}
    monkeypatch.setattr(full.integracoes, "ler_lojas", lambda client_id: [loja])
    monkeypatch.setattr(full.central_accounts_client, "current_for_provider",
                        lambda client_id, provider: SimpleNamespace(call=lambda *args: bootstrap))
    assert set(full.vinculos_mercado_livre("teste", [store_id])) == {store_id}
    bootstrap["stores"].clear()
    assert full.vinculos_mercado_livre("teste", [store_id]) == {}



def test_multiget_parcial_recupera_anuncios_individuais_e_preserva_os_demais(monkeypatch):
    ids = ["MLB10000", "MLB10001", "MLB10002"]

    def detalhes(params):
        assert params["attributes"].startswith("id,status_code,")
        return [
            {"body": _item("101", ids[0], inventory_id="BULK", seller_custom_field="0005")},
            {"id": ids[1], "status_code": 404},
        ]

    chamadas = _transporte(monkeypatch, [_loja("a", "101")], {
        ("101", "/users/101/items/search"): {"results": ids, "paging": {"total": 3}, "scroll_id": None},
        ("101", "/items/bulk"): detalhes,
        ("101", "/items/MLB10001"): _item("101", ids[1], inventory_id="DETALHE", seller_custom_field="0005"),
        ("101", "/items/MLB10002"): None,
        ("101", "/inventories/BULK/stock/fulfillment"): _estoque("BULK", 3),
        ("101", "/inventories/DETALHE/stock/fulfillment"): _estoque("DETALHE", 1),
    })
    saldo = full.ler_estoque_full("teste", CNPJ, ["a"])
    assert saldo.saldos == {"0005": Decimal(4)}
    assert not saldo.catalogo_completo
    assert saldo.estado == "parcial"
    assert any(path == "/items/MLB10001" for _, _, path, _ in chamadas)
    assert not any(path == "/items/MLB10000" for _, _, path, _ in chamadas)



def test_sku_oficial_tem_prioridade_e_ambiguidades_reais_sao_preservadas():
    anuncio = {
        "seller_custom_field": "REFERENCIA-INTERNA",
        "attributes": [
            {"id": "SELLER_SKU", "value_name": " 0005 "},
            {"id": "GTIN", "value_name": "123"},
        ],
    }
    assert full._skus(anuncio) == {"0005"}
    anuncio["attributes"].append({"id": "SELLER_SKU", "value_name": "0007"})
    assert full._skus(anuncio) == {"0005", "0007"}
    anuncio["attributes"] = [{"id": "SELLER_SKU", "value_name": "-"}]
    assert full._skus(anuncio) == {"REFERENCIA-INTERNA"}



def test_unidades_full_confirmadas_sem_sku_nao_entram_em_saldos_por_sku(monkeypatch):
    ident = "MLB10000"
    _transporte(monkeypatch, [_loja("a", "101")], {
        ("101", "/users/101/items/search"): {"results": [ident], "paging": {"total": 1}, "scroll_id": None},
        ("101", "/items/bulk"): [{"status_code": 200, "body": _item("101", ident, inventory_id="SEMSKU")}],
        ("101", "/inventories/SEMSKU/stock/fulfillment"): _estoque("SEMSKU", 2),
    })
    saldo = full.ler_estoque_full("teste", CNPJ, ["a"])
    assert not saldo.saldos
    assert saldo.unidades_sem_sku == Decimal(2)
    assert not saldo.catalogo_completo
    assert saldo.estado == "parcial"
