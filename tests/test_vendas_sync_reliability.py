from __future__ import annotations

import asyncio
import sqlite3

import pytest
from fastapi import HTTPException as FastAPIHTTPException

from backend.modules.vendas import legacy
from backend.modules.vendas.dependencies import LegacyBlingVendasAdapter
from backend.modules.vendas.errors import VendasDomainError
from backend.modules.vendas import sync_period
from backend.schemas import VendasSyncRequest
from backend.services import bling_vendas


def _create_database(path) -> None:
    conn = sqlite3.connect(path)
    try:
        conn.executescript(
            """
            CREATE TABLE vendas (
                id_unico TEXT PRIMARY KEY, data TEXT, loja_conta TEXT, canal TEXT,
                numero TEXT, situacao TEXT, devolucao INTEGER, sku TEXT,
                produto TEXT, quantidade REAL, valor REAL, mes_ano TEXT,
                numero_nf TEXT, comprador TEXT, unidade_negocio TEXT,
                nota_fiscal_id TEXT, loja_id TEXT, unidade_id TEXT,
                intermediador_nome TEXT, intermediador_cnpj TEXT
            );
            CREATE TABLE notas_entrada (
                id_unico TEXT PRIMARY KEY, id_bling TEXT, numero TEXT,
                data_emissao TEXT, natureza_operacao TEXT, finalidade_operacao TEXT,
                devolucao INTEGER, valor REAL, fornecedor TEXT, origem_codigo TEXT,
                loja_conta TEXT, unidade_negocio TEXT, unidade_negocio_virtual TEXT
            );
            CREATE TABLE notas_entrada_itens (
                id_unico TEXT PRIMARY KEY, id_nota TEXT, numero_nota TEXT,
                origem_codigo TEXT, data_emissao TEXT, sku TEXT, descricao TEXT,
                quantidade REAL, valor_unitario REAL, valor_total REAL,
                natureza_operacao TEXT, finalidade_operacao TEXT, devolucao INTEGER,
                fornecedor TEXT, loja_conta TEXT, unidade_negocio TEXT,
                unidade_negocio_virtual TEXT
            );
            """
        )
        conn.execute(
            "INSERT INTO vendas (id_unico, data, loja_conta, sku) VALUES (?, ?, ?, ?)",
            ("old-sale", "2026-07-18", "Loja A", "OLD"),
        )
        conn.execute(
            "INSERT INTO notas_entrada (id_unico, data_emissao, loja_conta) VALUES (?, ?, ?)",
            ("old-note", "2026-07-18", "Loja A"),
        )
        conn.execute(
            "INSERT INTO notas_entrada_itens (id_unico, data_emissao, loja_conta) VALUES (?, ?, ?)",
            ("old-item", "2026-07-18", "Loja A"),
        )
        conn.commit()
    finally:
        conn.close()


def _payloads():
    vendas = [
        (
            "new-sale",
            "2026-07-18",
            "Loja A",
            "Canal",
            "1",
            "Atendido",
            0,
            "NEW",
            "Produto",
            1,
            10,
            "2026-07",
            "100",
            "Comprador",
            "Unidade",
            "nf-1",
            "loja-1",
            "unidade-1",
            "",
            "",
        )
    ]
    notas = [
        (
            "new-note",
            "note-1",
            "100",
            "2026-07-18",
            "Compra",
            "Normal",
            0,
            10,
            "Fornecedor",
            "origem",
            "Loja A",
            "Unidade",
            "Unidade",
        )
    ]
    itens = [
        (
            "new-item",
            "note-1",
            "100",
            "origem",
            "2026-07-18",
            "NEW",
            "Produto",
            1,
            10,
            10,
            "Compra",
            "Normal",
            0,
            "Fornecedor",
            "Loja A",
            "Unidade",
            "Unidade",
        )
    ]
    return vendas, notas, itens


def _create_legacy_database_without_devolucao(path) -> None:
    conn = sqlite3.connect(path)
    try:
        conn.execute(
            """
            CREATE TABLE vendas (
                id_unico TEXT PRIMARY KEY, data TEXT, loja_conta TEXT, canal TEXT,
                numero TEXT, situacao TEXT, sku TEXT, produto TEXT,
                quantidade REAL, valor REAL, mes_ano TEXT, numero_nf TEXT,
                comprador TEXT, unidade_negocio TEXT, nota_fiscal_id TEXT,
                loja_id TEXT, unidade_id TEXT, intermediador_nome TEXT,
                intermediador_cnpj TEXT
            )
            """
        )
        conn.execute(
            "INSERT INTO vendas (id_unico, data, loja_conta, sku) VALUES (?, ?, ?, ?)",
            ("old-sale", "2026-07-18", "Loja A", "OLD"),
        )
        conn.commit()
    finally:
        conn.close()


def _ids(path, table):
    conn = sqlite3.connect(path)
    try:
        return [row[0] for row in conn.execute(f"SELECT id_unico FROM {table} ORDER BY id_unico")]
    finally:
        conn.close()


@pytest.mark.parametrize("fail_on_check", [1, 2, 3, 4])
def test_atomic_persistence_rolls_back_every_table_on_failure(
    tmp_path, monkeypatch, fail_on_check
) -> None:
    db_path = tmp_path / "vendas_historico_loja_a.db"
    _create_database(db_path)
    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2026-07-18",
        data_fim="2026-07-18",
        forcar_resync=True,
    )
    vendas, notas, itens = _payloads()
    checks = 0

    def fail_during_transaction(_client_id):
        nonlocal checks
        checks += 1
        if checks == fail_on_check:
            raise VendasDomainError(status_code=409, detail="cancelado")

    monkeypatch.setattr(sync_period, "_verificar_cancelamento", fail_during_transaction)

    with pytest.raises(VendasDomainError) as exc:
        sync_period._persistir_periodo_atomico(
            str(db_path), req, vendas, notas, itens, "tenant-test"
        )

    assert exc.value.status_code == 409
    assert _ids(db_path, "vendas") == ["old-sale"]
    assert _ids(db_path, "notas_entrada") == ["old-note"]
    assert _ids(db_path, "notas_entrada_itens") == ["old-item"]


def test_valid_empty_force_resync_clears_all_three_tables(tmp_path) -> None:
    db_path = tmp_path / "vendas_historico_loja_a.db"
    _create_database(db_path)
    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2026-07-18",
        data_fim="2026-07-18",
        forcar_resync=True,
    )

    result = sync_period._persistir_periodo_atomico(
        str(db_path), req, [], [], [], "tenant-test"
    )

    assert result == {"vendas": 0, "notas": 0, "itens": 0}
    assert _ids(db_path, "vendas") == []
    assert _ids(db_path, "notas_entrada") == []
    assert _ids(db_path, "notas_entrada_itens") == []


def test_persistencia_migra_banco_legado_dentro_da_transacao(tmp_path) -> None:
    db_path = tmp_path / "vendas_historico_loja_a.db"
    _create_legacy_database_without_devolucao(db_path)
    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2026-07-18",
        data_fim="2026-07-18",
        forcar_resync=True,
    )

    vendas, notas, itens = _payloads()
    result = sync_period._persistir_periodo_atomico(
        str(db_path), req, vendas, notas, itens, "tenant-test"
    )

    conn = sqlite3.connect(db_path)
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(vendas)")}
    finally:
        conn.close()
    assert "devolucao" in columns
    assert result == {"vendas": 1, "notas": 1, "itens": 1}
    assert _ids(db_path, "vendas") == ["new-sale"]


def test_falha_apos_alter_reverte_dados_e_schema_legado(tmp_path, monkeypatch) -> None:
    db_path = tmp_path / "vendas_historico_loja_a.db"
    _create_legacy_database_without_devolucao(db_path)
    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2026-07-18",
        data_fim="2026-07-18",
        forcar_resync=True,
    )
    vendas, notas, itens = _payloads()
    monkeypatch.setattr(
        sync_period,
        "_verificar_cancelamento",
        lambda _client: (_ for _ in ()).throw(
            VendasDomainError(status_code=409, detail="cancelado")
        ),
    )

    with pytest.raises(VendasDomainError):
        sync_period._persistir_periodo_atomico(
            str(db_path), req, vendas, notas, itens, "tenant-test"
        )

    conn = sqlite3.connect(db_path)
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(vendas)")}
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
    finally:
        conn.close()
    assert "devolucao" not in columns
    assert "notas_entrada" not in tables
    assert "notas_entrada_itens" not in tables
    assert _ids(db_path, "vendas") == ["old-sale"]


def test_empty_non_force_sync_preserves_existing_day(tmp_path) -> None:
    db_path = tmp_path / "vendas_historico_loja_a.db"
    _create_database(db_path)
    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2026-07-18",
        data_fim="2026-07-18",
        forcar_resync=False,
    )

    sync_period._persistir_periodo_atomico(
        str(db_path), req, [], [], [], "tenant-test"
    )

    assert _ids(db_path, "vendas") == ["old-sale"]
    assert _ids(db_path, "notas_entrada") == ["old-note"]
    assert _ids(db_path, "notas_entrada_itens") == ["old-item"]


def test_payload_rejeita_registro_fora_do_dia_solicitado(monkeypatch) -> None:
    monkeypatch.setattr(sync_period, "_verificar_cancelamento", lambda _client: None)
    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2026-07-18",
        data_fim="2026-07-18",
        forcar_resync=True,
    )

    with pytest.raises(VendasDomainError) as exc:
        sync_period._preparar_payload_vendas(
            [{"data": "2026-07-17", "numero": "1", "sku": "SKU", "quantidade": 1, "valor": 1}],
            req,
            "tenant-test",
        )

    assert exc.value.status_code == 502


def test_reapplying_same_payload_is_idempotent(tmp_path) -> None:
    db_path = tmp_path / "vendas_historico_loja_a.db"
    _create_database(db_path)
    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2000-01-01",
        data_fim="2000-01-01",
        forcar_resync=False,
    )
    vendas, notas, itens = _payloads()
    venda = list(vendas[0])
    venda[1] = "2000-01-01"
    venda[11] = "2000-01"
    nota = list(notas[0])
    nota[3] = "2000-01-01"
    item = list(itens[0])
    item[4] = "2000-01-01"

    first = sync_period._persistir_periodo_atomico(
        str(db_path), req, [tuple(venda)], [tuple(nota)], [tuple(item)], "tenant-test"
    )
    second = sync_period._persistir_periodo_atomico(
        str(db_path), req, [tuple(venda)], [tuple(nota)], [tuple(item)], "tenant-test"
    )

    assert first == {"vendas": 1, "notas": 1, "itens": 1}
    assert second == {"vendas": 0, "notas": 1, "itens": 1}
    assert _ids(db_path, "vendas") == ["new-sale", "old-sale"]
    assert _ids(db_path, "notas_entrada") == ["new-note", "old-note"]
    assert _ids(db_path, "notas_entrada_itens") == ["new-item", "old-item"]


def test_mandatory_note_detail_failure_aborts_before_database_write(monkeypatch) -> None:
    cfg = {
        "access_token": "access",
        "refresh_token": "refresh",
        "id": "client",
        "secret": "secret",
    }
    database_touched = False

    def execute_with_refresh(
        _client_id,
        _loja,
        current_cfg,
        chamada,
        on_refresh=None,
        *,
        store_id,
    ):
        assert store_id == "store-a"
        result, status = chamada(current_cfg["access_token"])
        return result, status, current_cfg

    def database_path(*_args, **_kwargs):
        nonlocal database_touched
        database_touched = True
        raise AssertionError("database must not be touched after incomplete collection")

    monkeypatch.setattr(
        sync_period,
        "buscar_loja",
        lambda *_args: {"store_id": "store-a", "integracoes": {"bling": cfg}},
    )
    monkeypatch.setattr(sync_period, "_carregar_mapeamento_unidades", lambda: {})
    monkeypatch.setattr(
        sync_period, "_carregar_mapeamento_lojas_virtuais_cliente", lambda _client: {}
    )
    monkeypatch.setattr(sync_period, "_bling_executar_com_refresh", execute_with_refresh)
    monkeypatch.setattr(sync_period, "_bling_listar_vendas", lambda *_args: ([], 200))
    monkeypatch.setattr(
        sync_period, "_bling_listar_vendas_fallback_nf_saida", lambda *_args: ([], 403)
    )
    monkeypatch.setattr(sync_period, "_bling_listar_naturezas", lambda *_args: ({}, 200))
    monkeypatch.setattr(
        sync_period,
        "_bling_listar_notas_entrada",
        lambda *_args: (
            [
                {
                    "id": "note-1",
                    "numero": "100",
                    "data_emissao": "2026-07-18",
                    "natureza_operacao": "Compra",
                }
            ],
            [],
            200,
        ),
    )
    monkeypatch.setattr(sync_period, "_bling_obter_detalhes_nf", lambda *_args: (None, 503))
    monkeypatch.setattr(sync_period, "_get_vendas_db_path", database_path)

    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2026-07-18",
        data_fim="2026-07-18",
        forcar_resync=True,
    )
    with pytest.raises(VendasDomainError) as exc:
        asyncio.run(
            sync_period._sincronizar_vendas_periodo_impl(
                req, "tenant-test", reset_estado=False
            )
        )

    assert exc.value.status_code == 503
    assert database_touched is False


def test_full_valid_empty_force_sync_clears_only_after_collection(tmp_path, monkeypatch) -> None:
    db_path = tmp_path / "vendas_historico_loja_a.db"
    _create_database(db_path)
    cfg = {
        "access_token": "access",
        "refresh_token": "refresh",
        "id": "client",
        "secret": "secret",
    }
    collected = []

    def execute_with_refresh(
        _client_id,
        _loja,
        current_cfg,
        chamada,
        on_refresh=None,
        *,
        store_id,
    ):
        assert store_id == "store-a"
        result, status = chamada(current_cfg["access_token"])
        return result, status, current_cfg

    def list_sales(*_args):
        collected.append("sales")
        return [], 200

    def list_outbound(*_args):
        collected.append("outbound")
        return [], 403

    def list_natures(*_args):
        collected.append("natures")
        return {}, 200

    def list_notes(*_args):
        collected.append("notes")
        return [], [], 200

    def initialize_database(*_args):
        assert collected == ["sales", "outbound", "natures", "notes"]
        return str(db_path)

    monkeypatch.setattr(
        sync_period,
        "buscar_loja",
        lambda *_args: {"store_id": "store-a", "integracoes": {"bling": cfg}},
    )
    monkeypatch.setattr(sync_period, "_carregar_mapeamento_unidades", lambda: {})
    monkeypatch.setattr(
        sync_period, "_carregar_mapeamento_lojas_virtuais_cliente", lambda _client: {}
    )
    monkeypatch.setattr(sync_period, "_bling_executar_com_refresh", execute_with_refresh)
    monkeypatch.setattr(sync_period, "_bling_listar_vendas", list_sales)
    monkeypatch.setattr(sync_period, "_bling_listar_vendas_fallback_nf_saida", list_outbound)
    monkeypatch.setattr(sync_period, "_bling_listar_naturezas", list_natures)
    monkeypatch.setattr(sync_period, "_bling_listar_notas_entrada", list_notes)
    monkeypatch.setattr(sync_period, "_get_vendas_db_path", initialize_database)

    req = VendasSyncRequest(
        loja="Loja A",
        data_inicio="2026-07-18",
        data_fim="2026-07-18",
        forcar_resync=True,
    )
    result = asyncio.run(
        sync_period._sincronizar_vendas_periodo_impl(
            req, "tenant-test", reset_estado=False
        )
    )

    assert result["success"] is True
    assert result["total"] == result["notas_entrada_total"] == 0
    assert _ids(db_path, "vendas") == []
    assert _ids(db_path, "notas_entrada") == []
    assert _ids(db_path, "notas_entrada_itens") == []


def test_legacy_adapter_translates_fastapi_http_exception(monkeypatch) -> None:
    def fail(*_args, **_kwargs):
        raise FastAPIHTTPException(
            status_code=429,
            detail="aguarde",
            headers={"Retry-After": "3"},
        )

    monkeypatch.setattr(bling_vendas, "_bling_listar_vendas", fail)

    with pytest.raises(VendasDomainError) as exc:
        LegacyBlingVendasAdapter().call("_bling_listar_vendas", "token")

    assert exc.value.status_code == 429
    assert exc.value.detail == "aguarde"
    assert exc.value.headers == {"Retry-After": "3"}


def test_legacy_exports_delegate_through_installed_adapter(monkeypatch) -> None:
    calls = []

    def fake_call(helper_name, *args, **kwargs):
        calls.append((helper_name, args, kwargs))
        return "delegated"

    monkeypatch.setattr(legacy, "legacy_call", fake_call)

    assert legacy._bling_listar_naturezas("token") == "delegated"
    assert calls == [("_bling_listar_naturezas", ("token",), {})]


def test_legacy_adapter_preserva_origem_bling_do_erro_de_autorizacao(monkeypatch):
    from backend.modules.vendas.sync_engine import _safe_failure
    from backend.services.bling_oauth import BlingAuthenticationError

    def fail(*_args, **_kwargs):
        raise BlingAuthenticationError("Token Bling expirado.")

    monkeypatch.setattr(bling_vendas, "_bling_listar_vendas", fail)
    with pytest.raises(VendasDomainError) as error:
        LegacyBlingVendasAdapter().call("_bling_listar_vendas", "token")

    assert error.value.code == "bling_reconnect_required"
    assert error.value.detail == "Token Bling expirado."
    assert "Reconecte a loja em Lojas e APIs" in _safe_failure(error.value)
    assert "login novamente" not in _safe_failure(error.value)
    assert "Sessão da Central expirada" in _safe_failure(
        FastAPIHTTPException(401, "Sessão da central expirada. Faça o login novamente."))
    assert "Sessão expirada" in _safe_failure(VendasDomainError(401, "Sessão necessária."))


@pytest.mark.parametrize(("status", "header", "delay"), [
    (429, "7200", 7200),
    (429, "Mon, 01 Jan 2024 02:00:00 GMT", 7200),
    (429, "NaN", 15),
    (429, None, 15),
    (503, "7200", 900),
])
def test_worker_respeita_prazo_do_bling_e_so_bloqueia_outro_periodo_com_429(
    tmp_path, monkeypatch, status, header, delay,
):
    from backend.modules.vendas import sync_engine
    from backend.modules.vendas.sync_config import BLING_RATE_LIMIT_MESSAGE
    from backend.modules.vendas.sync_queue import SyncQueue
    from backend.services import bling_accounts

    now = 1704067200  # 2024-01-01 00:00:00 UTC
    monkeypatch.setattr(sync_engine.time, "time", lambda: now)
    queue = SyncQueue("tenant-test", tenant_path=tmp_path)
    monkeypatch.setattr(sync_engine, "SyncQueue", lambda _tenant: queue)
    monkeypatch.setattr(sync_engine, "SYNC_META", {})
    monkeypatch.setattr(sync_engine, "_set_progresso", lambda *_args: None)
    monkeypatch.setattr(sync_engine, "_sync_unregister_active", lambda *_args: None)
    store = {"store_id": "store-a", "nome": "Loja A"}
    monkeypatch.setattr(sync_engine, "buscar_loja", lambda *_args, **_kwargs: store)

    def unavailable(*_args, **_kwargs):
        raise VendasDomainError(status, "Indisponível", headers={"Retry-After": header} if header else None)

    monkeypatch.setattr(bling_accounts, "resolve_bling_account", unavailable)
    job = queue.enqueue("store-a", "Loja A", "2023-11-01", "2023-11-01")
    assert queue.claim("worker")["id"] == job["id"]
    queued = queue.enqueue("store-a", "Loja A", "2023-12-01", "2023-12-01")
    req = VendasSyncRequest(loja="Loja A", store_id="store-a", data_inicio=job["data_inicio"], data_fim=job["data_fim"])
    sync_engine._sincronizar_vendas_thread_worker(req, "tenant-test", job["id"], "worker")

    failed = queue.get_job(job["id"])
    assert failed["status"] == "retry" and failed["next_attempt"] == now + delay
    claim = queue.claim("next-worker", now=now + 1)
    if status == 429:
        assert failed["last_error"] == BLING_RATE_LIMIT_MESSAGE
        assert claim is None
    else:
        assert claim["id"] == queued["id"]


def test_queue_retoma_apos_reconexao_sem_reenfileirar_nem_perder_dias(tmp_path, monkeypatch):
    from contextlib import nullcontext
    from threading import Event
    from backend.modules.vendas import composition_sync, sync_automation, sync_engine, sync_queue
    from backend.modules.vendas.sync_queue import SyncQueue

    import time
    clock = [time.time()]
    original_time = sync_queue._time
    monkeypatch.setattr(sync_queue, "_time", lambda value=None: clock[0] if value is None else original_time(value))
    monkeypatch.setattr(sync_engine.time, "time", lambda: clock[0])
    queue = SyncQueue("tenant-test", tenant_path=tmp_path)
    cfg = {"access_token": "access-old", "refresh_token": "refresh-old", "id": "app", "secret": "secret",
           "connected": False, "oauth_invalid": True, "status": "reautenticacao_necessaria",
           "oauth_connection_id": "fixture-connection", "empresa_id": "1001",
           "empresa_oauth_connection_id": "fixture-connection"}
    store = {"store_id": "store-a", "nome": "Loja A", "integracoes": {"bling": cfg}}
    for module in (sync_engine, sync_period):
        monkeypatch.setattr(module, "buscar_loja", lambda *_args, **_kwargs: store)
        monkeypatch.setattr(module, "_verificar_cancelamento", lambda *_args: None)
        monkeypatch.setattr(module, "_set_progresso", lambda *_args: None)
        monkeypatch.setattr(module, "_criar_progresso", lambda *_args: {})
        monkeypatch.setattr(module, "invalidate_vendas_cache", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(sync_engine, "SyncQueue", lambda _tenant: queue)
    monkeypatch.setattr(sync_engine, "_sync_context_key", lambda _tenant: "oauth-recovery-test")
    monkeypatch.setattr(sync_engine, "_sync_unregister_active", lambda *_args: None)
    monkeypatch.setattr(sync_engine, "_listar_bancos_vendas_tenant", lambda *_args: [])
    monkeypatch.setattr(sync_engine, "collection_checkpoint", lambda *_args, **_kwargs: nullcontext())
    monkeypatch.setattr(sync_engine, "collection_day_summary", lambda *_args: {})
    monkeypatch.setattr(sync_engine, "finish_collection_day", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(sync_engine, "SYNC_META", {})
    monkeypatch.setattr(sync_engine, "SYNC_DAY_CONTEXT", {})
    monkeypatch.setattr(composition_sync, "sincronizar_composicoes_vendas", lambda *_args, **_kwargs: {"pending": False})
    monkeypatch.setattr(sync_period, "_sync_log", lambda *_args: None)
    monkeypatch.setattr(sync_period, "_carregar_mapeamento_unidades", lambda: {})
    monkeypatch.setattr(sync_period, "_carregar_mapeamento_lojas_virtuais_cliente", lambda *_args: {})
    monkeypatch.setattr(sync_period, "_get_vendas_db_path", lambda *_args: str(tmp_path / "sales.db"))
    monkeypatch.setattr(sync_engine, "_get_vendas_db_path", lambda *_args: str(tmp_path / "sales.db"))
    (tmp_path / "sales.db").touch()
    monkeypatch.setattr(sync_period, "_persistir_periodo_atomico", lambda *_args, **_kwargs: {"vendas": 0, "notas": 0, "itens": 0})
    calls = []

    def execute(_tenant, _store, config, call, **_kwargs):
        calls.append(config["access_token"])
        result, status = call(config["access_token"])
        return result, status, config

    monkeypatch.setattr(sync_period, "_bling_executar_com_refresh", execute)
    from types import SimpleNamespace
    preflight_calls = []
    def probe(url, **kwargs):
        preflight_calls.append((url, kwargs["headers"]["Authorization"], kwargs["params"]))
        return SimpleNamespace(status_code=200, url=url, headers={}, json=lambda: {"data": []})
    monkeypatch.setattr(sync_engine, "_bling_executar_com_refresh", execute)
    monkeypatch.setattr(sync_engine, "_bling_get_with_adaptive_limit", probe)

    monkeypatch.setattr(sync_period, "_bling_listar_vendas", lambda *_args: ([], 200))
    monkeypatch.setattr(sync_period, "_bling_listar_vendas_fallback_nf_saida", lambda *_args: ([], 200))
    monkeypatch.setattr(sync_period, "_bling_listar_naturezas", lambda *_args: ({}, 200))
    monkeypatch.setattr(sync_period, "_bling_listar_notas_entrada", lambda *_args: ([], [], 200))
    job = queue.enqueue("store-a", "Loja A", "2026-10-01", "2026-10-02", now=clock[0])
    queue.claim("initial", now=clock[0])
    queue.complete_day(job["id"], "initial", "2026-10-01", {"vendas": 2}, now=clock[0])
    req = VendasSyncRequest(loja="Loja A", store_id="store-a", data_inicio="2026-10-01", data_fim="2026-10-02")

    sync_engine._sincronizar_vendas_thread_worker(req, "tenant-test", job["id"], "initial")

    failed = queue.get_job(job["id"])
    assert failed["status"] == "blocked" and failed["next_attempt"] is None
    assert queue.claim("early-collector") is None
    assert failed["dias_concluidos"] == ["2026-10-01"]
    assert failed["resultados_dias"]["2026-10-01"] == {"vendas": 2}
    assert "Reconecte a loja em Lojas e APIs" in failed["last_error"]
    assert calls == []

    cfg.update(connected=True, oauth_invalid=False, status="conectado", access_token="access-reconnected")
    clock[0] += sync_queue.INTERVAL_SECONDS
    monkeypatch.setattr(sync_automation, "SyncQueue", lambda _tenant: queue)
    monkeypatch.setattr(sync_automation, "_STORE_CHECK_AUTH", {})
    monkeypatch.setattr(sync_automation, "_STOP", Event())
    grant = queue.claim_connection_check("connection-check")
    assert [entry["store_id"] for entry in grant["stores"]] == ["store-a"]
    sync_automation._run_connection_check("tenant-test", "connection-check", grant)
    resumed = queue.claim("automatic-retry")
    assert resumed["id"] == job["id"]
    sync_engine._sincronizar_vendas_thread_worker(req, "tenant-test", job["id"], "automatic-retry")

    completed = queue.get_job(job["id"])
    assert completed["status"] == "complete"
    assert completed["dias_concluidos"] == ["2026-10-01", "2026-10-02"]
    assert completed["resultados_dias"]["2026-10-01"] == {"vendas": 2}
    assert calls == ["access-reconnected"] * 5
    assert len(preflight_calls) == 1
    assert preflight_calls[0][1] == "Bearer access-reconnected"
    assert preflight_calls[0][2]["limite"] == 1
