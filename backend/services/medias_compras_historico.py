"""Read-only sales projections reused across the three Medias periods.

The database inventory and store SQL come from the existing sales adapters.
Nothing here decides which database, store alias or SKU belongs to a tenant.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from threading import Lock, RLock
import copy
import hashlib
import json
import math
import os
import sqlite3
import zlib
from contextlib import contextmanager

from backend.services.medias_compras_fontes import assinatura_arquivo
from backend.services.medias_compras_leitura import chave_arquivo, registrar_contagem


class _MemoLimitado:
    """Bound retained memory and coalesce concurrent builds of the same key."""

    def __init__(self, max_bytes, max_entries):
        self.max_bytes = max_bytes
        self.max_entries = max_entries
        self.bytes = 0
        self.entries = OrderedDict()
        self.lock = RLock()
        # Fixed stripes avoid retaining an unbounded collection of key locks.
        self.stripes = tuple(Lock() for _ in range(32))

    def obter(self, key, revision, construir, validar):
        with self.stripes[hash(key) % len(self.stripes)]:
            with self.lock:
                previous = self.entries.get(key)
                if previous is not None and previous[0] == revision:
                    self.entries.move_to_end(key)
                    registrar_contagem("historico_cache_hits")
                    return previous[1]
            value, weight = construir()
            if not validar():
                return value
            with self.lock:
                previous = self.entries.pop(key, None)
                if previous is not None:
                    self.bytes -= previous[2]
                if weight <= self.max_bytes and self.max_entries > 0:
                    self.entries[key] = (revision, value, weight)
                    self.bytes += weight
                while self.entries and (self.bytes > self.max_bytes or len(self.entries) > self.max_entries):
                    _, removed = self.entries.popitem(last=False)
                    self.bytes -= removed[2]
            return value


_PROJECOES = _MemoLimitado(96 * 1024 * 1024, 64)
_CONSOLIDADOS = _MemoLimitado(24 * 1024 * 1024, 24)
_ASSINATURAS = _MemoLimitado(1024 * 1024, 256)
_QUANTIDADE_INVALIDA = object()
_LINHAS_POR_BLOCO = 2048


@dataclass(frozen=True)
class _Projecao:
    vendas: tuple[bytes, ...]
    titulos: dict
    ultimas: dict
    primeiras: dict
    assinatura: object
    fechados: dict | None = None


@dataclass(frozen=True)
class _LeituraHistorico:
    escopo: tuple
    paths: tuple
    revisoes: tuple
    assinaturas: tuple
    snapshot_coerente: bool = False


_QUERY_PROJECAO = """
    SELECT id_unico, sku, data, COALESCE(produto, ''),
           date(data), strftime('%Y-%m', date(data)), COALESCE(quantidade, 0)
    FROM vendas
    WHERE sku IS NOT NULL AND trim(sku) != ''
"""


def _digest_linha(digest, row):
    # SQLite returns only scalar types here. repr preserves their type and
    # boundaries, including bytes, invalid quantities and significant spaces.
    # Preserve cursor order: it participates in the existing dedup/title rules.
    digest.update(repr(tuple(row)).encode("utf-8", errors="surrogatepass"))
    digest.update(b"\0")


def _assinatura_consulta(path, filtro_sql, filtro_params, comprovante=None):
    digest = hashlib.sha256(b"medias-historico-v1\0")
    conn = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
    try:
        sql = _QUERY_PROJECAO + filtro_sql
        if comprovante is not None:
            from backend.services import medias_compras_fechamento as mensal
            chave, meses, _ = comprovante
            conn.execute("BEGIN")
            if not mensal.tokens_validos(conn, chave, dict(meses)):
                return None
            sql = mensal.consulta_abertos(sql, dict(meses))
            filtro_params = (*filtro_params, *(m for m, _ in meses))
        for row in conn.execute(sql, filtro_params):
            _digest_linha(digest, row)
    finally:
        conn.close()
    return (*comprovante[:2], digest.hexdigest()) if comprovante is not None else digest.hexdigest()


def conferir_leitura_historico(leitura, db_paths, revisoes_esperadas, escopo):
    """Validate changed sales files in the heavy worker, never in preflight.

    A physical revision can change due to another store or a checkpoint. Only
    accept that revision when the exact ordered rows consumed by this query
    still match, and every file stays at the final captured physical revision.
    """
    if not isinstance(leitura, _LeituraHistorico):
        return False
    paths = tuple(db_paths)
    if (paths != leitura.paths or len(paths) != len(revisoes_esperadas) or
            (str(escopo.get("store_id", "")), str(escopo.get("loja", ""))) != leitura.escopo[1:3]):
        return False
    try:
        for path, original, expected, digest in zip(
                paths, leitura.revisoes, revisoes_esperadas, leitura.assinaturas):
            if _revisao_banco(path) != expected:
                return False
            if original != expected:
                key = (leitura.escopo, chave_arquivo(path), digest[:2] if isinstance(digest, tuple) else None)
                current = _ASSINATURAS.obter(
                    key, expected,
                    lambda path=path: ((_assinatura_consulta(path, leitura.escopo[3], leitura.escopo[4], digest)
                                        if isinstance(digest, tuple) else _assinatura_consulta(path, leitura.escopo[3], leitura.escopo[4])), 512),
                    lambda path=path, expected=expected: _revisao_banco(path) == expected,
                )
                if current != digest:
                    return False
        # A later file read must not hide a concurrent change in an earlier one.
        return tuple(_revisao_banco(path) for path in paths) == tuple(revisoes_esperadas)
    except (OSError, sqlite3.Error):
        return False


def _revisao_banco(path):
    # WAL commits and rollback journal lifecycles participate in invalidation.
    return tuple(assinatura_arquivo(str(path) + suffix) for suffix in ("", "-wal", "-journal"))


def _meses_referencia(ultimo_mes, quantidade):
    ano, mes = map(int, ultimo_mes.split("-"))
    ordinal = ano * 12 + mes - 1
    return tuple(f"{(ordinal - offset) // 12:04d}-{(ordinal - offset) % 12 + 1:02d}"
                 for offset in range(quantidade - 1, -1, -1))


def _peso_textos(*values):
    # Conservative allowance for Python object headers and wide Unicode text.
    return sum(64 + len(str(value)) * 4 for value in values)


def _ordem_sqlite(value):
    if value is None:
        return (0, "")
    if isinstance(value, (int, float)):
        return (1, value)
    return (3 if isinstance(value, bytes) else 2, value)


def _compactar_vendas(linhas):
    # Keep every row, its order and exact float representation: deduplication
    # across databases and period-specific sums still happen in _consolidar.
    bruto = json.dumps(linhas, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    return zlib.compress(bruto, level=1)


def _vendas_da_projecao(projecao):
    # Decode only one bounded block at a time. No decompressed rows survive
    # consolidation or become a second, unaccounted copy in the shared cache.
    for bloco in projecao.vendas:
        for identificador, original, sku, mes, quantidade in json.loads(zlib.decompress(bloco)):
            yield identificador, original, sku, mes, _QUANTIDADE_INVALIDA if quantidade is None else quantidade


class _MesMudou(Exception):
    pass


def _ler_projecao(path, inicio, fim, filtro_sql, filtro_params, normalizar_sku, titulo_valido, *, fechamento=None, conexao=None):
    recentes = []
    blocos = []
    titulos = {}
    ultimas = {}
    primeiras = {}
    ordens_titulos = {}
    skus_normalizados = {}
    titulos_validados = {}
    weight = 256
    query = _QUERY_PROJECAO + filtro_sql
    digest = hashlib.sha256(b"medias-historico-v1\0")
    # Opening a GET must not create a missing database or an index.
    conn = conexao if conexao is not None else sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
    try:
        if fechamento is not None:
            from backend.services import medias_compras_fechamento as mensal
            chave, tokens, resumos = fechamento
            if conexao is None:
                conn.execute("BEGIN")
            if not mensal.tokens_validos(conn, chave, tokens):
                raise _MesMudou()
            aberto = mensal.consulta_abertos(query, tokens)
            parametros = (*filtro_params, *tokens)
            plano = lambda sql, args: tuple(r[-1] for r in conn.execute("EXPLAIN QUERY PLAN " + sql, args))
            if plano(aberto, parametros) != plano(query, filtro_params):
                raise _MesMudou()
            query, filtro_params = aberto, parametros
        registrar_contagem("historico_bancos_lidos")
        for row in conn.execute(query, filtro_params):
            _digest_linha(digest, row)
            identificador, sku, raw_date, produto, data_iso, mes, quantidade = row
            registrar_contagem("historico_linhas_lidas")
            sku_original = str(sku or "").strip()
            if not sku_original:
                continue
            sku_norm = skus_normalizados.get(sku_original)
            if sku_norm is None:
                sku_norm = normalizar_sku(sku_original)
                if len(skus_normalizados) < 8192:
                    skus_normalizados[sku_original] = sku_norm
            data_texto = str(raw_date or "").strip()
            if produto in titulos_validados:
                titulo = titulos_validados[produto]
            else:
                titulo = titulo_valido(produto)
                if len(titulos_validados) < 8192:
                    titulos_validados[produto] = titulo
            if titulo:
                anterior = titulos.get(sku_norm)
                # The old title pass sorted date(data) DESC, data DESC, then
                # replaced ties using >= on the stripped date text. Retain
                # its last candidate even for whitespace/invalid date ties.
                ordem = (data_iso or "", _ordem_sqlite(raw_date))
                if (anterior is None or data_texto > anterior[1] or
                        (data_texto == anterior[1] and ordem <= ordens_titulos[sku_norm])):
                    titulos[sku_norm] = (titulo, data_texto)
                    ordens_titulos[sku_norm] = ordem
            if data_iso and (sku_norm not in ultimas or data_iso > ultimas[sku_norm]):
                ultimas[sku_norm] = data_iso
            if data_iso and data_iso <= fim and (sku_norm not in primeiras or data_iso < primeiras[sku_norm]):
                try:
                    quantidade_inicial = float(quantidade or 0)
                except (TypeError, ValueError, OverflowError):
                    quantidade_inicial = 0.0
                if math.isfinite(quantidade_inicial) and quantidade_inicial > 0:
                    primeiras[sku_norm] = data_iso
            if data_iso and inicio <= data_iso <= fim:
                # Keep original row order and raw SKU: both affect the legacy
                # id_unico/fallback deduplication and floating-point sums.
                identifier = str(identificador or "").strip()
                try:
                    qty = float(quantidade or 0)
                except (TypeError, ValueError, OverflowError):
                    # A shared twelve-month projection must not fail a short
                    # period because a malformed quantity belongs outside it.
                    # Keep neither source text nor an exception/traceback.
                    qty = None
                recentes.append((identifier, sku_original, sku_norm, mes, qty))
                if len(recentes) >= _LINHAS_POR_BLOCO:
                    blocos.append(_compactar_vendas(recentes))
                    recentes.clear()
    finally:
        if conexao is None:
            conn.close()
    if recentes:
        blocos.append(_compactar_vendas(recentes))
    assinatura = digest.hexdigest()
    totais_fechados = None
    if fechamento is not None:
        assinatura = (chave, tuple(tokens.items()), assinatura)
        totais_fechados = {}
        for mes, resumo in resumos.items():
            totais = {}
            for original, qty in resumo.get("totais", {}).items():
                sku = normalizar_sku(original)
                totais[sku] = totais.get(sku, 0.0) + qty
            totais_fechados[mes] = totais
            weight += sum(128 + _peso_textos(sku) for sku in totais)
            for original, (primeira, ultima) in resumo["datas"].items():
                sku = normalizar_sku(original)
                if primeira and (sku not in primeiras or primeira < primeiras[sku]):
                    primeiras[sku] = primeira
                if ultima and (sku not in ultimas or ultima > ultimas[sku]):
                    ultimas[sku] = ultima
            for original, produto, texto, dia, valor, _ in sorted(resumo["titulos"], key=lambda t: t[-1]):
                sku = normalizar_sku(original)
                titulo = titulo_valido(produto)
                anterior = titulos.get(sku)
                ordem = (dia, _ordem_sqlite(valor))
                if titulo and (anterior is None or texto > anterior[1]
                               or (texto == anterior[1] and ordem <= ordens_titulos[sku])):
                    titulos[sku] = (titulo, texto)
                    ordens_titulos[sku] = ordem
    weight += sum(len(bloco) + 64 for bloco in blocos)
    weight += sum(96 + _peso_textos(sku, *value) for sku, value in titulos.items())
    weight += sum(72 + _peso_textos(sku, date) for sku, date in ultimas.items())
    weight += sum(72 + _peso_textos(sku, date) for sku, date in primeiras.items())
    return _Projecao(tuple(blocos), titulos, ultimas, primeiras, assinatura, totais_fechados), weight + 128


def _consolidar(paths, projecoes, ultimo_mes, ids_fechados=None, conflitos=None):
    # Thirteen inclusive months supply twelve complete months for forecasting.
    refs = {periodo: _meses_referencia(ultimo_mes, periodo) for periodo in (3, 6, 12, 13)}
    conjuntos = {periodo: set(meses) for periodo, meses in refs.items()}
    vendas = {periodo: {} for periodo in refs}
    vistos = {periodo: set() for periodo in refs}
    titulos = {}
    ultimas = {}
    primeiras = {}
    for path, projecao in zip(paths, projecoes):
        basename = os.path.basename(path)
        for identificador, sku_original, sku_norm, mes, qty in _vendas_da_projecao(projecao):
            chave = None if qty is _QUANTIDADE_INVALIDA else identificador or f"{basename}::{sku_original}::{mes}::{qty}"
            if ids_fechados and chave in ids_fechados:
                conflitos.add(ids_fechados[chave])
            for periodo, meses in refs.items():
                if mes not in conjuntos[periodo] or vendas[periodo] is None:
                    continue
                # The original query converted quantity before deduplication.
                if qty is _QUANTIDADE_INVALIDA:
                    vendas[periodo] = None
                    vistos[periodo].clear()
                    continue
                if chave in vistos[periodo]:
                    continue
                vistos[periodo].add(chave)
                item = vendas[periodo].get(sku_norm)
                if item is None:
                    item = vendas[periodo][sku_norm] = {"sku": sku_norm, "vendas_mensais": dict.fromkeys(meses, 0.0)}
                item["vendas_mensais"][mes] += qty
        for mes, totais in (projecao.fechados or {}).items():
            for periodo, meses in refs.items():
                if mes not in conjuntos[periodo] or vendas[periodo] is None:
                    continue
                for sku, qty in totais.items():
                    item = vendas[periodo].get(sku)
                    if item is None:
                        item = vendas[periodo][sku] = {"sku": sku, "vendas_mensais": dict.fromkeys(meses, 0.0)}
                    item["vendas_mensais"][mes] += qty
        for sku, (titulo, data) in projecao.titulos.items():
            atual = titulos.get(sku)
            if atual is None or data >= atual["data"]:
                titulos[sku] = {"titulo": titulo, "data": data}
        for sku, data in projecao.ultimas.items():
            if sku not in ultimas or data > ultimas[sku]:
                ultimas[sku] = data
        for sku, data in projecao.primeiras.items():
            if sku not in primeiras or data < primeiras[sku]:
                primeiras[sku] = data
    weight = sum(400 + _peso_textos(sku) + len(item["vendas_mensais"]) * 112
                 for period in vendas.values() if period is not None for sku, item in period.items())
    weight += sum(160 + _peso_textos(sku, *value.values()) for sku, value in titulos.items())
    weight += sum(72 + _peso_textos(sku, date) for sku, date in ultimas.items())
    weight += sum(72 + _peso_textos(sku, date) for sku, date in primeiras.items())
    assinaturas = tuple(projecao.assinatura for projecao in projecoes)
    return (vendas, titulos, ultimas, primeiras, assinaturas), weight + len(assinaturas) * 128


@contextmanager
def _fixar_leitura_bancos(paths, habilitado):
    """Pin all read transactions before consuming rows from any database.

    WAL writers can continue. Connections live only through projection building;
    neither the result cache nor later catalog work retains a database lock.
    """
    conexoes = {}
    try:
        if habilitado:
            for path in paths:
                conn = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
                conexoes[path] = conn
                conn.execute("BEGIN")
                conn.execute("SELECT 1 FROM vendas LIMIT 1").fetchone()
        yield conexoes
    finally:
        for conn in conexoes.values():
            conn.close()


def ler_historico_vendas(*, client_id, loja, store_id, db_paths, meses, fim_periodo,
                        filtro_sql, filtro_params, normalizar_sku, titulo_valido,
                        normalizacao_token=None, snapshot=None, planejamento=None):
    """Return independent result maps while keeping immutable projections private."""
    if isinstance(snapshot, dict):
        snapshot.pop("historico_vendas", None)
    paths = tuple(str(path) for path in db_paths if path and os.path.exists(path))
    revisoes = tuple(_revisao_banco(path) for path in paths)
    habilitado = isinstance(snapshot, dict) and snapshot.get("permitir_snapshot_vendas") is True
    with _fixar_leitura_bancos(paths, habilitado) as conexoes:
        return _ler_historico_fixado(
            client_id=client_id, loja=loja, store_id=store_id, paths=paths, revisoes=revisoes,
            meses=meses, fim_periodo=fim_periodo, filtro_sql=filtro_sql, filtro_params=filtro_params,
            normalizar_sku=normalizar_sku, titulo_valido=titulo_valido, normalizacao_token=normalizacao_token,
            snapshot=snapshot, planejamento=planejamento, conexoes=conexoes, snapshot_coerente=habilitado,
        )


def _ler_historico_fixado(*, client_id, loja, store_id, paths, revisoes, meses, fim_periodo,
                         filtro_sql, filtro_params, normalizar_sku, titulo_valido,
                         normalizacao_token, snapshot, planejamento, conexoes, snapshot_coerente):
    # A commit between revision capture and BEGIN can make an otherwise valid
    # memo older than the pinned transaction. In that case read every projection
    # from the pinned connections and do not label it with the old revision.
    usar_cache = True
    if snapshot_coerente:
        from backend.services.source_file_revision import _RevisionBusy
        try:
            usar_cache = revisoes == tuple(_revisao_banco(path) for path in paths)
        except (OSError, _RevisionBusy):
            usar_cache = False
    refs = _meses_referencia(fim_periodo[:7], 13)
    inicio = refs[0] + "-01"
    params = tuple(filtro_params)
    scope = (str(client_id), str(store_id), str(loja), filtro_sql, params,
             normalizar_sku, normalizacao_token or titulo_valido)
    from backend.services import medias_compras_fechamento as mensal
    provas = mensal.provas_para_leitura(client_id, store_id, fim_periodo[:7])
    key = (scope, tuple(chave_arquivo(path) for path in paths), fim_periodo, tuple(sorted(provas.items())))

    def construir():
        if provas:
            persistido = _ler_meses_confirmados(paths, revisoes, scope, client_id, loja, store_id, provas, inicio, fim_periodo,
                                               filtro_sql, params, normalizar_sku, titulo_valido,
                                               conexoes=conexoes, usar_cache=usar_cache)
            if persistido is not None:
                return persistido
        projecoes = []
        for path, revision in zip(paths, revisoes):
            projection_key = (scope, chave_arquivo(path), fim_periodo)
            construir_projecao = lambda path=path: _ler_projecao(
                path, inicio, fim_periodo, filtro_sql, params, normalizar_sku, titulo_valido,
                **({"conexao": conexoes[path]} if path in conexoes else {}),
            )
            projecoes.append(_PROJECOES.obter(
                projection_key, revision, construir_projecao,
                lambda path=path, revision=revision: _revisao_banco(path) == revision,
            ) if usar_cache else construir_projecao()[0])
        return _consolidar(paths, projecoes, fim_periodo[:7])

    vendas, titulos, ultimas, primeiras, assinaturas = _CONSOLIDADOS.obter(
        key, revisoes, construir,
        lambda: tuple(_revisao_banco(path) for path in paths) == revisoes,
    ) if usar_cache else construir()[0]
    if vendas[meses] is None:
        raise ValueError("Quantidade de venda inválida no período selecionado.")
    if isinstance(planejamento, dict):
        if vendas[13] is None:
            raise ValueError("Quantidade de venda inválida no histórico de planejamento.")
        planejamento.update({
            sku: {"vendas_mensais": dict(item["vendas_mensais"]),
                  "primeira_venda": primeiras.get(sku, "")}
            for sku, item in vendas[13].items()
        })
    if isinstance(snapshot, dict):
        snapshot["historico_vendas"] = _LeituraHistorico(scope[:5], paths, revisoes, assinaturas, snapshot_coerente)
    return copy.deepcopy(vendas[meses]), copy.deepcopy(titulos), dict(ultimas)


def _ler_meses_confirmados(paths, revisoes, scope, client_id, loja, store_id, provas, inicio, fim, sql, params, normalizar, titulo, *, conexoes=None, usar_cache=True):
    from backend.services import medias_compras_fechamento as mensal
    try:
        chave, arquivos = mensal.inventario(client_id, loja, store_id, paths, provas, filtro=sql, params=params, provas_checadas=True)
        if not arquivos:
            return None
        por_banco = {}
        meses = set(next(iter(arquivos.values())))
        ids = {}
        conflitos = set()
        somas = {}
        for path in paths:
            tokens = arquivos[str(Path(path).absolute())]
            fixada = (conexoes or {}).get(path)
            conn = fixada if fixada is not None else sqlite3.connect(Path(path).resolve().as_uri()+"?mode=ro", uri=True)
            try:
                if fixada is None:
                    conn.execute("BEGIN")
                resumos = mensal.resumos_confirmados(conn, chave, tokens, inicio[:7])
            finally:
                if fixada is None:
                    conn.close()
            if resumos is None:
                return None
            por_banco[path] = (tokens, resumos)
            for mes, resumo in resumos.items():
                if not resumo.get("meta_segura"):
                    conflitos.add(mes)
                    continue
                if mes < inicio[:7]:
                    continue
                if not resumo.get("seguro"):
                    conflitos.add(mes)
                    continue
                # A sole subtotal has the exact row-order sum, even for
                # fractions. Several subtotals combine associatively only for
                # integral units bounded within the exact range of a double.
                fracionados = set(resumo["fracionados"])
                for original, magnitude in resumo["magnitudes"].items():
                    grupo = (mes, normalizar(original))
                    anterior = somas.get(grupo)
                    soma = magnitude + (anterior[0] if anterior else 0)
                    fracao = original in fracionados or bool(anterior and anterior[1])
                    somas[grupo] = (soma, fracao)
                    if anterior is not None and (fracao or soma >= 2**53):
                        conflitos.add(mes)
                for identificador in resumo["ids"]:
                    anterior = ids.get(identificador)
                    if anterior is not None:
                        conflitos.update((anterior, mes))
                    ids[identificador] = mes

        while meses - conflitos:
            meses.difference_update(conflitos)
            conflitos.clear()
            ids_validos = {i: mes for i, mes in ids.items() if mes in meses}
            projecoes = []
            for path, revisao in zip(paths, revisoes):
                recibos, dados = por_banco[path]
                tokens = {m: recibos[m] for m in sorted(meses)}
                resumos = {m: dados[m] for m in tokens}
                k = (scope, chave_arquivo(path), fim, tuple(tokens.items()))
                construir_projecao = lambda: _ler_projecao(
                    path, inicio, fim, sql, params, normalizar, titulo, fechamento=(chave, tokens, resumos),
                    **({"conexao": conexoes[path]} if path in (conexoes or {}) else {}),
                )
                projecoes.append(_PROJECOES.obter(
                    k, revisao, construir_projecao, lambda: _revisao_banco(path) == revisao,
                ) if usar_cache else construir_projecao()[0])
            resultado = _consolidar(paths, projecoes, fim[:7], ids_validos, conflitos)
            if not conflitos:
                registrar_contagem("historico_meses_fechados_reusados", len(meses))
                return resultado
    except (_MesMudou, OSError, sqlite3.Error, zlib.error, KeyError, TypeError, ValueError):
        # A partially rebuilt or unreadable projection never replaces canonical rows.
        pass
    return None
