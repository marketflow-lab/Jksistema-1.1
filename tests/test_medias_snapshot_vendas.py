"""Sales snapshots must finish during WAL commits without claiming newer rows."""

from contextlib import contextmanager
from dataclasses import replace
import os
import sqlite3

import pytest

from backend.services import medias_compras_fontes as fontes
from backend.services import medias_compras_historico as historico
from backend.services.bling_vendas import _sql_filtro_loja_vendas


LOJA = "Carlos Jos\u00e9"
OUTRA = "JK Pe\u00e7as"
MES = "2026-10"


@pytest.fixture(autouse=True)
def caches_isolados(monkeypatch):
    monkeypatch.setattr(historico, "_PROJECOES", historico._MemoLimitado(4 * 1024 * 1024, 32))
    monkeypatch.setattr(historico, "_CONSOLIDADOS", historico._MemoLimitado(4 * 1024 * 1024, 16))
    monkeypatch.setattr(historico, "_ASSINATURAS", historico._MemoLimitado(1024 * 1024, 64))


@pytest.fixture
def banco_wal(tmp_path):
    connections = []

    def criar(name, rows):
        path = str(tmp_path / name)
        conn = sqlite3.connect(path)
        connections.append(conn)
        assert conn.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        conn.execute("PRAGMA wal_autocheckpoint=0")
        conn.execute("CREATE TABLE vendas (id_unico TEXT, sku TEXT, data TEXT, "
                     "produto TEXT, quantidade REAL, loja_conta TEXT)")
        conn.executemany("INSERT INTO vendas VALUES (?,?,?,?,?,?)", rows)
        conn.commit()
        return path, conn

    yield criar
    for conn in connections:
        conn.close()


def _linha(identifier, sku, units, loja=LOJA):
    return identifier, sku, "2026-10-10", "Produto " + sku, units, loja


def _fontes(root, paths, *, loja=LOJA, store="carlos", client="tenant", enabled=True):
    return fontes.capturar_fontes(
        root, extras=paths, escopo=(store, loja),
        snapshot={
            "permitir_snapshot_vendas": enabled,
            "client_id": client,
            "escopo": {"loja": loja, "store_id": store},
            "db_paths": tuple(paths),
        },
    )


def _ler(source, *, meses=6):
    snapshot = source.snapshot
    scope = snapshot["escopo"]
    sql, params = _sql_filtro_loja_vendas(scope["loja"])
    return historico.ler_historico_vendas(
        client_id=snapshot["client_id"], loja=scope["loja"], store_id=scope["store_id"],
        db_paths=snapshot["db_paths"], meses=meses, fim_periodo="2026-10-31",
        filtro_sql=sql, filtro_params=params, normalizar_sku=str, titulo_valido=str,
        snapshot=snapshot,
    )


def _quantidade(result, sku="SKU"):
    return result[0][sku]["vendas_mensais"][MES]


def _snapshot_publicavel(before, after):
    accepted = fontes.criar_snapshot_vendas(before, after, before.alvo)
    assert accepted is not None
    assert accepted.snapshot_vendas is True
    assert accepted.recorte_vendas
    assert accepted.assinatura != after.assinatura
    assert accepted.autoridade == after.autoridade
    return accepted


@pytest.mark.parametrize("loja,store", [(LOJA, "carlos"), ("__todas", "")])
@pytest.mark.parametrize("loja_alterada", [LOJA, OUTRA], ids=["propria_loja", "outra_loja"])
def test_commit_durante_cursor_preserva_snapshot_e_proxima_leitura_atualiza(
        tmp_path, banco_wal, monkeypatch, loja, store, loja_alterada):
    path, writer = banco_wal("vendas_historico.db", [
        _linha("a", "SKU", 2), _linha("b", "SKU", 3), _linha("outra", "SKU", 7, OUTRA),
    ])
    before = _fontes(tmp_path, [path], loja=loja, store=store)
    digest = historico._digest_linha
    commits = []

    def gravar_apos_primeira_linha(*args):
        digest(*args)
        if not commits:
            identifier = "b" if loja_alterada == LOJA else "outra"
            units = 9 if loja_alterada == LOJA else 11
            writer.execute("UPDATE vendas SET quantidade=? WHERE id_unico=?", (units, identifier))
            writer.execute("INSERT INTO vendas VALUES (?,?,?,?,?,?)", _linha("nova", "SKU", 4, loja_alterada))
            writer.commit()
            commits.append(True)

    with monkeypatch.context() as patch:
        patch.setattr(historico, "_digest_linha", gravar_apos_primeira_linha)
        result = _ler(before)

    initial = 5 if loja == LOJA else 12
    increase = 10 if loja_alterada == LOJA else 8 if loja == "__todas" else 0
    assert commits == [True], "The commit must occur before the read cursor is exhausted"
    assert _quantidade(result) == initial
    after = _fontes(tmp_path, [path], loja=loja, store=store)
    assert before.assinatura != after.assinatura
    _snapshot_publicavel(before, after)
    if loja_alterada == LOJA or loja == "__todas":
        assert not fontes.fontes_consistentes(before, after), "Exact-source validation remains strict"
    assert _quantidade(_ler(after)) == initial + increase
    assert _quantidade(result) == initial, "Later calls must not mutate the completed result"


@pytest.mark.parametrize("meses", [3, 6, 12])
def test_todos_bancos_sao_fixados_antes_de_ler_primeiro_e_preservam_legado_e_dedup(
        tmp_path, banco_wal, monkeypatch, meses):
    primary, _ = banco_wal("vendas_historico_carlos_jose.db", [
        _linha("repetida", "DEDUP", 2), _linha("principal", "PRINCIPAL", 3),
    ])
    legacy, writer = banco_wal("vendas_historico_jk_pecas.db", [
        # The file name never determines the store of a historical row.
        _linha("repetida", "DEDUP", 200), _linha("legado", "LEGADO", 4),
        _linha("", "SEM-ID", 1), _linha("", "SEM-ID", 1),
        _linha("outra", "OUTRA", 90, OUTRA),
    ])
    before = _fontes(tmp_path, [primary, legacy])
    digest = historico._digest_linha
    commits = []

    def alterar_banco_ainda_nao_consumido(*args):
        digest(*args)
        if not commits:
            writer.execute("UPDATE vendas SET quantidade=12 WHERE id_unico='legado'")
            writer.execute("INSERT INTO vendas VALUES (?,?,?,?,?,?)", _linha("nova", "NOVA", 6))
            writer.commit()
            commits.append(True)

    with monkeypatch.context() as patch:
        patch.setattr(historico, "_digest_linha", alterar_banco_ainda_nao_consumido)
        result = _ler(before, meses=meses)

    assert commits == [True]
    assert {sku: _quantidade(result, sku) for sku in result[0]} == {
        "DEDUP": 2, "PRINCIPAL": 3, "LEGADO": 4, "SEM-ID": 1,
    }
    after = _fontes(tmp_path, [primary, legacy])
    _snapshot_publicavel(before, after)
    updated = _ler(after, meses=meses)
    assert {sku: _quantidade(updated, sku) for sku in updated[0]} == {
        "DEDUP": 2, "PRINCIPAL": 3, "LEGADO": 12, "SEM-ID": 1, "NOVA": 6,
    }


@pytest.mark.parametrize("aquecer", ["projecao", "consolidado"])
def test_commit_entre_revisao_e_pinagem_nao_mistura_cache_antigo_com_snapshot_novo(
        tmp_path, banco_wal, monkeypatch, aquecer):
    first, writer_a = banco_wal("vendas_historico_a.db", [_linha("a", "A", 2)])
    second, writer_b = banco_wal("vendas_historico_b.db", [_linha("b", "B", 3)])
    warm_paths = [first] if aquecer == "projecao" else [first, second]
    assert _quantidade(_ler(_fontes(tmp_path, warm_paths)), "A") == 2
    before = _fontes(tmp_path, [first, second])
    fixar = historico._fixar_leitura_bancos
    commits = []

    @contextmanager
    def gravar_antes_de_pinar(paths, habilitado):
        # ler_historico_vendas has captured old revisions, but neither read
        # transaction exists yet. Both pinned transactions must see new rows.
        writer_a.execute("UPDATE vendas SET quantidade=9")
        writer_a.commit()
        writer_b.execute("UPDATE vendas SET quantidade=11")
        writer_b.commit()
        commits.append(True)
        with fixar(paths, habilitado) as connections:
            yield connections

    with monkeypatch.context() as patch:
        patch.setattr(historico, "_fixar_leitura_bancos", gravar_antes_de_pinar)
        result = _ler(before)

    assert commits == [True]
    assert {sku: _quantidade(result, sku) for sku in result[0]} == {"A": 9, "B": 11}
    after = _fontes(tmp_path, [first, second])
    _snapshot_publicavel(before, after)
    assert _ler(after) == result


@pytest.mark.parametrize("change", [
    "disabled_before", "disabled_after", "missing_receipt", "tenant", "store",
    "pending", "authority", "target", "photos", "catalog", "inventory",
])
def test_snapshot_nao_relaxa_autorizacao_escopo_ou_fontes_nao_vendas(
        tmp_path, banco_wal, change):
    path, writer = banco_wal("vendas_historico.db", [_linha("a", "SKU", 2)])
    before = _fontes(tmp_path, [path])
    _ler(before)
    writer.execute("UPDATE vendas SET quantidade=9")
    writer.commit()
    after = _fontes(tmp_path, [path])

    if change == "disabled_before":
        before = replace(before, snapshot={**before.snapshot, "permitir_snapshot_vendas": False})
    elif change == "disabled_after":
        after = replace(after, snapshot={**after.snapshot, "permitir_snapshot_vendas": False})
    elif change == "missing_receipt":
        before = replace(before, snapshot={key: value for key, value in before.snapshot.items() if key != "historico_vendas"})
    elif change == "tenant":
        after = replace(after, snapshot={**after.snapshot, "client_id": "outro-tenant"})
    elif change == "store":
        after = replace(after, snapshot={**after.snapshot, "escopo": {"store_id": "outra", "loja": OUTRA}})
    elif change == "pending":
        after = replace(after, pendente=True)
    elif change == "authority":
        after = replace(after, autoridade=("revogada",))
    elif change == "target":
        after = replace(after, alvo="novo-alvo")
    elif change == "photos":
        after = replace(after, politica_fotos=("nova-politica",))
    elif change == "catalog":
        (tmp_path / "cadastro_produtos.csv").write_text("sku,titulo\nSKU,Novo\n", encoding="utf-8")
        after = _fontes(tmp_path, [path])
    elif change == "inventory":
        other, _ = banco_wal("vendas_historico_legado.db", [_linha("b", "SKU", 3)])
        after = _fontes(tmp_path, [path, other])

    assert fontes.criar_snapshot_vendas(before, after, before.alvo) is None


def test_substituicao_fisica_do_banco_rejeita_receipt_antigo(tmp_path, banco_wal):
    path, writer = banco_wal("vendas_historico.db", [_linha("a", "SKU", 2)])
    before = _fontes(tmp_path, [path])
    _ler(before)
    replacement, replacement_writer = banco_wal("substituto.sqlite", [_linha("a", "SKU", 9)])
    writer.close()
    replacement_writer.close()
    old_identity = os.stat(path).st_ino
    os.replace(replacement, path)
    assert os.stat(path).st_ino != old_identity
    after = _fontes(tmp_path, [path])
    assert fontes.criar_snapshot_vendas(before, after, before.alvo) is None


def test_falha_na_leitura_nao_emite_receipt_e_libera_transacoes(tmp_path, banco_wal):
    valid, valid_writer = banco_wal("vendas_historico_primeiro.db", [_linha("a", "SKU", 2)])
    invalid, writer = banco_wal("vendas_historico_segundo.db", [_linha("b", "SKU", 3)])
    writer.execute("DROP TABLE vendas")
    writer.commit()
    before = _fontes(tmp_path, [valid, invalid])

    with pytest.raises(sqlite3.Error):
        _ler(before)

    after = _fontes(tmp_path, [valid, invalid])
    assert fontes.criar_snapshot_vendas(before, after, before.alvo) is None
    # A reader left open after the exception would keep the WAL checkpoint busy.
    assert valid_writer.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
    assert writer.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
