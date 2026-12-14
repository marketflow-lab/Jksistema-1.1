"""Polling receipts complete one sales snapshot without relaxing fresh reads."""

import asyncio
from dataclasses import replace
import json
import re
import sqlite3
import threading

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from backend.services import medias_compras_cache as cache


def _source():
    return cache.Fontes(("sales-1",), ("authority",), "target", politica_fotos=("photos",),
                        recorte_vendas="non-sales-inventory-identity")


def _payload():
    return {"success": True, "periodo_meses": 6, "colunas_meses": [],
            "itens": [{"sku": "001", "media_mensal": 2}], "resumo": {"total_skus": 1}}


def _snapshot_worker(service, monkeypatch):
    calls = []

    def calculate(_probe, load, _submitted, before):
        calls.append(before)
        value = load(before)
        # The source/history tests prove this private snapshot. These tests
        # exercise the cache boundary that must preserve its publication receipt.
        return value, replace(before, assinatura=("snapshot_vendas", len(calls)), snapshot_vendas=True)

    monkeypatch.setattr(service, "_calculate", calculate)
    return calls


async def _finish(service):
    await asyncio.gather(*(entry[1] for entry in list(service._flights.values())))


def _body(value):
    return json.loads(value.body) if hasattr(value, "body") else value


def test_receipt_completes_snapshot_and_next_unrelated_get_refreshes(monkeypatch):
    async def scenario():
        service = cache.ResultadoCache()
        source = _source()
        calls = _snapshot_worker(service, monkeypatch)
        args = ("tenant", ("visao", 6, "store"), lambda: source, lambda _s: _payload())
        first = await service.consultar(*args, stale=True, permitir_snapshot_vendas=True)
        receipt = _body(first)["_cache"]["calculo_id"]
        assert first.status_code == 202 and re.fullmatch("[0-9a-f]{32}", receipt)
        assert _body(first)["_cache"]["snapshot_vendas"] is False
        await _finish(service)
        source = replace(source, assinatura=("sales-2",))
        result = await service.consultar(*args, stale=True, permitir_snapshot_vendas=True, calculo_id=receipt)
        assert result["itens"] == _payload()["itens"]
        assert result["_cache"]["calculo_id"] == receipt
        assert result["_cache"]["snapshot_vendas"] is True
        assert result["_cache"]["estado"] == "ready" and result["_cache"]["stale"] is True
        assert result["_cache"]["completo"] is True and result["_cache"]["atualizando"] is False
        assert len(calls) == 1 and not service._flights and not service._flight_ids
        fresh_request = await service.consultar(*args, stale=True, permitir_snapshot_vendas=True)
        assert fresh_request["_cache"]["snapshot_vendas"] is False
        assert fresh_request["_cache"]["calculo_id"] != receipt
        assert fresh_request["_cache"]["atualizando"] is True
        await _finish(service)
        assert len(calls) == 2
    asyncio.run(scenario())


@pytest.mark.parametrize("change", ["recorte", "authority", "target", "pending", "photos", "tenant", "query", "receipt", "expired"])
def test_receipt_never_bypasses_scope_sources_policy_or_age(monkeypatch, change):
    async def scenario():
        now = [0.0]
        service = cache.ResultadoCache(clock=lambda: now[0])
        source = _source()
        calls = _snapshot_worker(service, monkeypatch)
        tenant, query = "tenant", ("visao", 6, "store")
        first = await service.consultar(tenant, query, lambda: source, lambda _s: _payload(),
                                       stale=True, permitir_snapshot_vendas=True)
        receipt = _body(first)["_cache"]["calculo_id"]
        await _finish(service)
        updates = {
            "recorte": {"recorte_vendas": "different-stock-or-inventory"},
            "authority": {"autoridade": ("new-authority",)}, "target": {"alvo": "other-target"},
            "pending": {"pendente": True}, "photos": {"politica_fotos": ("other-policy",)},
        }
        source = replace(source, **updates.get(change, {}))
        if change == "tenant":
            tenant = "other-tenant"
        if change == "query":
            query = ("visao", 6, "other-store")
        if change == "receipt":
            receipt = "f" * 32
        if change == "expired":
            now[0] = service.FRESH_SECONDS + 1
        result = _body(await service.consultar(tenant, query, lambda: source, lambda _s: _payload(),
                                               stale=True, permitir_snapshot_vendas=True, calculo_id=receipt))
        assert result["_cache"]["snapshot_vendas"] is False
        assert result["_cache"]["estado"] != "ready"
        await _finish(service)
        assert len(calls) == 2
    asyncio.run(scenario())


def test_authorization_precedes_receipt_handoff(monkeypatch):
    async def scenario():
        service = cache.ResultadoCache()
        source = _source()
        _snapshot_worker(service, monkeypatch)
        first = await service.consultar("tenant", ("visao",), lambda: source, lambda _s: _payload(),
                                       stale=True, permitir_snapshot_vendas=True)
        receipt = _body(first)["_cache"]["calculo_id"]
        await _finish(service)

        def denied():
            raise HTTPException(403, "denied")

        with pytest.raises(HTTPException) as error:
            await service.consultar("tenant", ("visao",), denied, lambda _s: _payload(),
                                    stale=True, permitir_snapshot_vendas=True, calculo_id=receipt)
        assert error.value.status_code == 403 and not service._flights
    asyncio.run(scenario())


def test_receipt_is_not_persisted_and_active_owner_prevents_disk_restore(monkeypatch, tmp_path):
    async def scenario():
        service = cache.ResultadoCache()
        source = _source()
        _snapshot_worker(service, monkeypatch)
        disk_reads, disk_writes = [], []
        monkeypatch.setattr(cache.cache_disco, "ler", lambda *_a: disk_reads.append(1))
        monkeypatch.setattr(cache.cache_disco, "gravar", lambda _root, _key, record: disk_writes.append(record))
        release = threading.Event()

        def load(_source):
            assert release.wait(5)
            return _payload()

        args = ("tenant", ("visao",), lambda: source, load)
        first = await service.consultar(*args, stale=True, persistir_em=tmp_path, permitir_snapshot_vendas=True)
        receipt = _body(first)["_cache"]["calculo_id"]
        try:
            second = await service.consultar(*args, stale=True, persistir_em=tmp_path,
                                             permitir_snapshot_vendas=True, calculo_id=receipt)
            assert second.status_code == 202
            assert _body(second)["_cache"]["calculo_id"] == receipt and disk_reads == [1]
        finally:
            release.set()
        await _finish(service)
        assert len(disk_writes) == 1
        assert "calculo_id" not in disk_writes[0] and "snapshot_vendas" not in disk_writes[0]
        restored = cache.ResultadoCache()
        assert restored._restore(("tenant", "visao"), disk_writes[0], cache._compactar_fontes(source))
        assert restored._results[("tenant", "visao")].calculo_id == ""
        assert restored._results[("tenant", "visao")].fontes.snapshot_vendas is False
    asyncio.run(scenario())


def test_non_opt_in_keeps_original_polling_metadata(monkeypatch):
    async def scenario():
        service = cache.ResultadoCache()
        source = _source()
        _snapshot_worker(service, monkeypatch)
        result = await service.consultar("tenant", ("lista",), lambda: source, lambda _s: _payload(), stale=True)
        assert "calculo_id" not in _body(result)["_cache"]
        assert "snapshot_vendas" not in _body(result)["_cache"]
        await _finish(service)
    asyncio.run(scenario())


def test_view_http_validates_and_forwards_receipt(monkeypatch, tmp_path):
    from backend.services import medias_compras_common as common
    from backend.services import medias_compras_visao as visao

    calls = []

    async def consult(*_args, **kwargs):
        calls.append(kwargs)
        return {"success": True}

    monkeypatch.setattr(cache.resultados_medias, "consultar", consult)
    monkeypatch.setattr(visao, "get_tenant_path", lambda _client: str(tmp_path))
    app = FastAPI()
    app.dependency_overrides[common.get_tenant_id] = lambda: "tenant"
    app.add_api_route("/visao", visao.api_medias_compras_visao)
    with TestClient(app) as client:
        for invalid in ("", "a" * 31, "a" * 33, "g" * 32, "A" * 32):
            assert client.get("/visao", params={"calculo_id": invalid}).status_code == 422
        assert calls == []
        receipt = "0123456789abcdef" * 2
        assert client.get("/visao", params={"calculo_id": receipt, "cache_mode": "stale"}).status_code == 200
    assert calls[0]["calculo_id"] == receipt and calls[0]["permitir_snapshot_vendas"] is True


def test_real_wal_write_completes_pinned_sales_then_refreshes_on_next_get(monkeypatch, tmp_path):
    from backend.services import medias_compras_fechamento as fechamento
    from backend.services import medias_compras_historico as historico
    from backend.services.medias_compras_fontes import capturar_fontes

    path = tmp_path / "vendas_historico_loja.db"
    keeper = sqlite3.connect(path)
    keeper.execute("PRAGMA journal_mode=WAL")
    keeper.execute("CREATE TABLE vendas (id_unico TEXT, sku TEXT, data TEXT, produto TEXT, quantidade REAL, loja_conta TEXT)")
    keeper.execute("INSERT INTO vendas VALUES ('sale', 'SKU', '2026-10-10', 'Product', 2, 'Store')")
    keeper.commit()
    monkeypatch.setattr(fechamento, "provas_para_leitura", lambda *_a: {})
    monkeypatch.setattr(historico, "_PROJECOES", historico._MemoLimitado(1024 * 1024, 16))
    monkeypatch.setattr(historico, "_CONSOLIDADOS", historico._MemoLimitado(1024 * 1024, 16))
    original = historico._ler_projecao
    writes, loads = [], []

    def write_after_begin(*args, **kwargs):
        # This commit occurs after the view pinned BEGIN but before it reads
        # the rows. The current calculation must finish with quantity 2.
        if not writes:
            assert kwargs["conexao"].in_transaction
            with sqlite3.connect(path) as writer:
                writer.execute("UPDATE vendas SET quantidade=9 WHERE id_unico='sale'")
            writes.append(1)
        return original(*args, **kwargs)

    def forbidden_revalidation(*_args, **_kwargs):
        raise AssertionError("the snapshot must finish without rereading current sales")

    monkeypatch.setattr(historico, "_ler_projecao", write_after_begin)
    monkeypatch.setattr(historico, "_assinatura_consulta", forbidden_revalidation)
    original_validation = cache._confirmar_fontes_calculadas

    def validate_unchanged_only(before, after, *args):
        if before.assinatura != after.assinatura:
            raise AssertionError("a coherent sales snapshot must bypass current-source revalidation")
        return original_validation(before, after, *args)

    monkeypatch.setattr(cache, "_confirmar_fontes_calculadas", validate_unchanged_only)

    def probe():
        return capturar_fontes(
            tmp_path, extras=(str(path),), escopo=("store", "Store"), inventariar_fotos=False,
            snapshot={"client_id": "tenant", "escopo": {"store_id": "store", "loja": "Store"},
                      "db_paths": (str(path),), "permitir_snapshot_vendas": True},
        )

    def load(source):
        values, _, _ = historico.ler_historico_vendas(
            client_id="tenant", loja="Store", store_id="store", db_paths=(str(path),),
            meses=6, fim_periodo="2026-10-29", filtro_sql=" AND loja_conta=?", filtro_params=("Store",),
            normalizar_sku=str, titulo_valido=str, snapshot=source.snapshot,
        )
        quantity = values["SKU"]["vendas_mensais"]["2026-10"]
        assert source.snapshot["historico_vendas"].snapshot_coerente is True
        loads.append(quantity)
        return {"success": True, "itens": [{"sku": "SKU", "quantidade": quantity}]}

    async def scenario():
        service = cache.ResultadoCache()
        args = ("tenant", ("visao", 6, "store"), probe, load)
        first = await service.consultar(*args, stale=True, permitir_snapshot_vendas=True)
        receipt = _body(first)["_cache"]["calculo_id"]
        await _finish(service)
        assert loads == [2] and writes == [1]
        delivered = await service.consultar(*args, stale=True, permitir_snapshot_vendas=True, calculo_id=receipt)
        assert delivered["itens"][0]["quantidade"] == 2
        assert delivered["_cache"]["snapshot_vendas"] is True and delivered["_cache"]["stale"] is True
        assert delivered["_cache"]["estado"] == "ready" and not service._flights
        pending = await service.consultar(*args, stale=True, permitir_snapshot_vendas=True)
        assert pending["_cache"]["atualizando"] is True and pending["_cache"]["snapshot_vendas"] is False
        await _finish(service)
        assert loads == [2, 9]
        current = await service.consultar(*args, stale=True, permitir_snapshot_vendas=True)
        assert current["itens"][0]["quantidade"] == 9
        assert current["_cache"]["estado"] == "ready" and current["_cache"]["stale"] is False

    try:
        asyncio.run(scenario())
    finally:
        keeper.close()
