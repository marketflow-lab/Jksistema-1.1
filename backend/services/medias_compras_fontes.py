"""Filesystem/content revision fences for Medias. Source contents are never logged."""

from datetime import datetime
from collections import Counter
from dataclasses import replace
from pathlib import Path
import json
import os
import stat

from backend.services.medias_compras_cache import Fontes, digest_json
from backend.services.source_file_revision import _RevisionBusy, content_stamp


def _categoria_diagnostico(path):
    """Return only a fixed technical category, never any part of the path."""
    parts = str(path).replace("\\", "/").casefold().split("/")
    name = parts[-1]
    if "cadastro_fotos" in parts:
        return "fotos"
    if name.startswith("vendas_historico"):
        return "vendas_wal" if name.endswith("-wal") else "vendas_journal" if name.endswith("-journal") else "vendas_db"
    if name in ("estoque_historico.db", "estoque_historico.db-wal", "estoque_historico.db-journal"):
        return "estoque"
    if name.startswith("cadastro_produtos"):
        return "cadastro"
    if name.startswith("cadastro_custos"):
        return "custos"
    return {
        "produtos_compilado.csv": "estoque", "listas_pedidos.json": "listas",
        "lojas_config.json": "lojas_config", "lojas_config.json.bak": "lojas_config",
        "lojas_public_snapshot.json": "lojas_snapshot", "lojas_sync_tombstones.json": "lojas_tombstones",
        "cadastro_fotos_config.json": "fotos_politica", ".cadastro-fotos-migracao-v1.json": "fotos_migracao",
        ".cadastro_tenant_trust.json": "tenant_autoridade",
        "transaction.json": "lojas_transacao", "pending_lojas_transaction.json": "lojas_transacao",
        "impostos_ncm.db": "fiscal", "impostos_ncm.db-wal": "fiscal",
        "impostos_ncm.db-journal": "fiscal", "ncm.xlsx": "fiscal", "ncm1.xlsx": "fiscal",
    }.get(name, "outros")


def categorias_alteradas(antes, depois):
    """Count changed fences without reading sources or exposing their identity."""
    if antes.assinatura == depois.assinatura:
        return {}
    def inventory(signature):
        if len(signature) != 2 or not isinstance(signature[1], (tuple, list)):
            return None
        rows = signature[1]
        if any(not isinstance(row, (tuple, list)) or not row or not isinstance(row[0], str) for row in rows):
            return None
        return {row[0]: row for row in rows}
    old, new = inventory(antes.assinatura), inventory(depois.assinatura)
    if old is None or new is None:
        return {"outros": 1}
    changes = Counter(
        _categoria_diagnostico(path) for path in old.keys() | new.keys()
        if old.get(path) != new.get(path)
    )
    if antes.assinatura[0] != depois.assinatura[0]:
        changes["calendario"] += 1
    return dict(sorted(changes.items()))


def fontes_consistentes(antes, depois):
    """Compare source revisions; the caller still fences authority/target.

    Sales equivalence is opt-in through the private snapshot filled by the
    calculation. Other consumers retain the exact physical fence. This helper
    is called only by the heavy worker after load, so polling stays cheap.
    """
    if antes.assinatura == depois.assinatura:
        return True
    if antes.autoridade != depois.autoridade or antes.pendente or depois.pendente:
        return False
    initial = antes.snapshot if isinstance(antes.snapshot, dict) else {}
    final = depois.snapshot if isinstance(depois.snapshot, dict) else {}
    paths = tuple(initial.get("db_paths") or ())
    if paths != tuple(final.get("db_paths") or ()):
        return False
    if len(antes.assinatura) != 2 or len(depois.assinatura) != 2 or antes.assinatura[0] != depois.assinatura[0]:
        return False
    old_rows, new_rows = antes.assinatura[1], depois.assinatura[1]
    if any(not isinstance(row, tuple) or not row or not isinstance(row[0], str) for row in (*old_rows, *new_rows)):
        return False
    # Successful OAuth refreshes rotate credentials and sync timestamps without
    # changing the store/catalog inputs. These private digests preserve every
    # other field, including aliases, connection identity and token availability.
    original_stores = initial.get("lojas_revisoes_logicas", {})
    latest_stores = final.get("lojas_revisoes_logicas", {})
    unchanged_stores = {
        path for path, revision in original_stores.items()
        if revision is not None and revision == latest_stores.get(path)
    }
    old_rows = tuple(row for row in old_rows if row[0] not in unchanged_stores)
    new_rows = tuple(row for row in new_rows if row[0] not in unchanged_stores)
    if old_rows == new_rows:
        return True
    leitura = initial.get("historico_vendas")
    if leitura is None:
        return False
    sales_paths = {
        os.path.normcase(os.path.abspath(str(path) + suffix))
        for path in paths for suffix in ("", "-wal", "-journal")
    }
    if tuple(row for row in old_rows if row[0] not in sales_paths) != tuple(
            row for row in new_rows if row[0] not in sales_paths):
        return False
    revisions = {row[0]: row for row in new_rows}
    expected = tuple(tuple(revisions.get(os.path.normcase(os.path.abspath(str(path) + suffix)))
                           for suffix in ("", "-wal", "-journal")) for path in paths)
    if any(row is None for revision in expected for row in revision):
        return False
    from backend.services.medias_compras_historico import conferir_leitura_historico
    return conferir_leitura_historico(leitura, paths, expected, final.get("escopo") or {})


def _identidade_banco(row):
    # A replacement database is not a sales commit. A reliable file identity
    # and its resolved location must survive the complete calculation.
    if not isinstance(row, tuple) or len(row) < 10 or not row[7] or not row[8]:
        return None
    return row[0], row[7], row[8]


def assinatura_recorte_vendas(source):
    """Guard a completed sales read without requiring writers to become idle.

    Only the view opts in. All non-sales sources, the ordered DB inventory,
    file identities, tenant, store and authority remain part of this guard.
    This uses captured metadata only and never opens a database during polling.
    """
    snapshot = source.snapshot if isinstance(source.snapshot, dict) else {}
    if (snapshot.get("permitir_snapshot_vendas") is not True or source.pendente
            or not snapshot.get("client_id") or len(source.assinatura) != 2):
        return ""
    scope = snapshot.get("escopo") or {}
    paths = tuple(snapshot.get("db_paths") or ())
    rows = source.assinatura[1]
    if not isinstance(rows, tuple) or any(not isinstance(row, tuple) or not row or not isinstance(row[0], str) for row in rows):
        return ""
    by_path = {row[0]: row for row in rows}
    canonical = tuple(os.path.normcase(os.path.abspath(path)) for path in paths)
    identities = tuple(_identidade_banco(by_path.get(path)) for path in canonical)
    if len(set(canonical)) != len(canonical) or any(identity is None for identity in identities):
        return ""
    sales_paths = {path + suffix for path in canonical for suffix in ("", "-wal", "-journal")}
    logical_stores = snapshot.get("lojas_revisoes_logicas") or {}
    remaining = tuple(
        (row[0], "lojas_logicas", logical_stores[row[0]]) if logical_stores.get(row[0]) is not None else row
        for row in rows if row[0] not in sales_paths
    )
    return digest_json((
        source.assinatura[0], source.autoridade, source.alvo, source.politica_fotos,
        str(snapshot["client_id"]), str(scope.get("store_id", "")), str(scope.get("loja", "")),
        canonical, identities, remaining,
    ))


def criar_snapshot_vendas(antes, depois, expected_target):
    """Publish only an authenticated, fully materialized view of pinned sales.

    The private signature names the rows consumed, never the newer physical
    revision. A later normal GET must therefore refresh this result. Delivery
    of this completed read is separately bound to the caller's calculation ID.
    """
    if (antes.assinatura == depois.assinatura or antes.alvo != expected_target
            or depois.alvo != expected_target or antes.autoridade != depois.autoridade
            or antes.politica_fotos != depois.politica_fotos or antes.pendente or depois.pendente):
        return None
    initial = antes.snapshot if isinstance(antes.snapshot, dict) else {}
    final = depois.snapshot if isinstance(depois.snapshot, dict) else {}
    from backend.services.medias_compras_historico import _LeituraHistorico
    leitura = initial.get("historico_vendas")
    scope = initial.get("escopo") or {}
    expected_scope = (str(initial.get("client_id", "")), str(scope.get("store_id", "")), str(scope.get("loja", "")))
    if (not isinstance(leitura, _LeituraHistorico) or not leitura.snapshot_coerente
            or leitura.escopo[:3] != expected_scope
            or leitura.paths != tuple(initial.get("db_paths") or ())
            or leitura.paths != tuple(final.get("db_paths") or ())
            or len(leitura.paths) != len(leitura.revisoes)
            or len(leitura.paths) != len(leitura.assinaturas)):
        return None
    guard = assinatura_recorte_vendas(antes)
    if not guard or guard != assinatura_recorte_vendas(depois):
        return None
    rows = {row[0]: row for row in antes.assinatura[1]}
    for path, revision in zip(leitura.paths, leitura.revisoes):
        expected_identity = _identidade_banco(rows.get(os.path.normcase(os.path.abspath(path))))
        if not revision or _identidade_banco(revision[0]) != expected_identity:
            return None
    signature = digest_json((guard, leitura.escopo, leitura.assinaturas))
    return replace(antes, assinatura=("snapshot_vendas", signature), recorte_vendas=guard, snapshot_vendas=True)


def _revisao_logica_lojas(path, revision):
    """Keep only a digest; never expose or cache credential-bearing documents."""
    from backend.services.store_public_snapshot import provider_identity

    def unique_object(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError("duplicate_field")
            obj[key] = value
        return obj

    try:
        with path.open("rb") as stream:
            content = stream.read(4 * 1024 * 1024 + 1)
        if len(content) > 4 * 1024 * 1024 or assinatura_arquivo(path) != revision:
            return None
        stores = json.loads(content, object_pairs_hook=unique_object)
        if not isinstance(stores, list) or any(not isinstance(store, dict) for store in stores):
            return None
        for store in stores:
            for key in ("_sync_version", "_sync_updated_at"):
                store.pop(key, None)
            integrations = store.get("integracoes")
            if not isinstance(integrations, dict):
                continue
            for provider in ("bling", "mercadolivre"):
                cfg = integrations.get(provider)
                if not isinstance(cfg, dict):
                    continue
                if any(key in cfg and not isinstance(cfg[key], str)
                       for key in ("access_token", "refresh_token")):
                    return None
                for key in ("_sync_version", "_sync_updated_at"):
                    cfg.pop(key, None)
                # An immutable account/authorization identity is mandatory.
                # Legacy configurations retain the strict physical fence.
                if not provider_identity(store, provider) or not all(
                    isinstance(cfg.get(key), str) and cfg[key].strip()
                    for key in ("access_token", "refresh_token")
                ):
                    continue
                cfg["access_token"] = True
                cfg["refresh_token"] = True
                cfg.pop("updated_at", None)
        return digest_json(stores)
    except (OSError, ValueError, TypeError, RecursionError):
        return None


def assinatura_arquivo(path, entry=None):
    path = Path(path)
    try:
        # Windows directory enumeration can retain an old mtime (and ino=0)
        # until that directory is opened. Read its own metadata so a read-only
        # scan does not manufacture a revision change on the next fence.
        # Database fences are also compared with direct per-query snapshots;
        # scandir may report ino=0 for files on Windows while lstat does not.
        entry = path.lstat() if entry is None or stat.S_ISDIR(entry.st_mode) or path.suffix.casefold() == ".db" else entry
        linked = stat.S_ISLNK(entry.st_mode) or bool(getattr(entry, "st_file_attributes", 0) & 0x400)
        target = path.stat() if linked else entry
        # A read-only WAL connection can create/remove an empty sidecar. It
        # contains no frames and changes no rows; do not invalidate a result
        # just because another reader opens or closes the database. Non-empty
        # WALs retain the full identity fence, including same-size rewrites.
        if path.name.casefold().endswith(".db-wal") and target.st_size == 0:
            return (os.path.normcase(os.path.abspath(path)), None)
        resolved = os.path.normcase(os.path.realpath(path) if linked else os.path.abspath(path))
        # Photo publishers replace their files atomically. Keep that inventory
        # metadata-only; calculation/configuration inputs get content revisions.
        content = None
        if stat.S_ISREG(entry.st_mode) and not linked and "cadastro_fotos" not in {part.casefold() for part in path.parts}:
            content = content_stamp(path, strict=not entry.st_ino)
        return (os.path.normcase(os.path.abspath(path)), entry.st_ctime_ns, entry.st_mtime_ns, entry.st_size,
                target.st_ctime_ns, target.st_mtime_ns, target.st_size, entry.st_ino, resolved, content)
    except FileNotFoundError:
        return (os.path.normcase(os.path.abspath(path)), None)


def capturar_fontes(tenant, *, detalhe=False, extras=(), alvo="", snapshot=None, escopo=(),
                    inventariar_fotos=True):
    root = Path(tenant)
    paths = set()
    authority = set()
    cached_stats = {}
    fixed = {
        "cadastro_produtos.csv", "cadastro_produtos_lojas.csv", "cadastro_custos_lojas.csv",
        "produtos_compilado.csv", "impostos_ncm.db", "lojas_config.json", "lojas_config.json.bak",
        "lojas_public_snapshot.json", "lojas_sync_tombstones.json", "cadastro_fotos_config.json",
        ".cadastro-fotos-migracao-v1.json",
    }
    if detalhe:
        fixed.add("favoritos_planilhas_lojas.json")
    else:
        fixed.update(("listas_pedidos.json", "estoque_historico.db"))
    paths.update(root / name for name in fixed)
    # Inventory only files actually consulted. Sync progress and unrelated
    # settings must not invalidate a result or exhaust its consistency retry.
    with os.scandir(root) as entries:
        for entry in entries:
            name = entry.name.casefold()
            if ((name.startswith("cadastro_produtos") and name.endswith(".csv")) or
                    (not detalhe and name.startswith("vendas_historico") and ".backup_" not in name and name.endswith(".db"))):
                path = Path(entry.path)
                paths.add(path)
                cached_stats[path] = entry.stat(follow_symlinks=False)
    for name in ("lojas_public_snapshot.json", "lojas_sync_tombstones.json", "cadastro_fotos_config.json", ".cadastro-fotos-migracao-v1.json"):
        authority.add(root / name)
    if not (root / "lojas_public_snapshot.json").exists():
        # Old runtimes without a public projection retain the strict fallback.
        authority.add(root / "lojas_config.json")
    authority.add(root.parent / ".cadastro_tenant_trust.json")
    authority.update(Path(path) for path in extras if path and Path(path).name == ".cadastro_tenant_trust.json")
    photo_dirs = []
    if inventariar_fotos:
        photo_dirs = [root / "cadastro_fotos"]
        photo_dirs.extend(Path(path) for path in extras if path and Path(path).name == "cadastro_fotos")
    for directory in photo_dirs:
        paths.add(directory)
        stack = [directory] if directory.is_dir() and not directory.is_symlink() else []
        while stack:
            parent = stack.pop()
            try:
                with os.scandir(parent) as entries:
                    for entry in entries:
                        path = Path(entry.path)
                        info = entry.stat(follow_symlinks=False)
                        paths.add(path)
                        cached_stats[path] = info
                        linked = stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)
                        if stat.S_ISDIR(info.st_mode) and not linked:
                            stack.append(path)
            except FileNotFoundError:
                continue  # the directory signature records the concurrent removal
    journals = (
        root / "_stores_publication" / "transaction.json",
        root / "_shared_sync_backups" / "pending_lojas_transaction.json",
        root / ".cadastro-fotos-migracao-v1.json",
    )
    authority.update(journals)
    paths.update(authority)
    for extra in extras:
        if extra:
            paths.add(Path(extra))
    # Include non-existent sidecars, so creation/deletion changes the revision.
    for path in tuple(paths):
        if path.suffix.casefold() == ".db":
            paths.add(Path(str(path) + "-wal"))
            paths.add(Path(str(path) + "-journal"))
    try:
        by_path = {path: assinatura_arquivo(path, cached_stats.get(path)) for path in paths}
    except _RevisionBusy as error:
        from fastapi import HTTPException

        raise HTTPException(409, {"code": "sources_changing", "message": "Os dados mudaram durante a leitura. Tente novamente."}) from error
    if not detalhe and isinstance(snapshot, dict) and "db_paths" in snapshot:
        snapshot["lojas_revisoes_logicas"] = {
            by_path[path][0]: _revisao_logica_lojas(path, by_path[path])
            for path in (root / "lojas_config.json", root / "lojas_config.json.bak")
        }
    signatures = tuple(sorted(by_path.values()))
    hard = tuple(sorted(by_path[path] for path in authority))
    pending = any(path.exists() for path in journals) or any(path.name.endswith("-journal") and path.exists() for path in paths)
    physical_root = os.path.normcase(os.path.realpath(root))
    return Fontes(
        (datetime.now().strftime("%Y-%m-%d"), signatures),
        (physical_root, tuple(escopo), hard),
        alvo, snapshot, pending, (physical_root, hard),
    )


def extras_runtime(module):
    from backend.services import impostos_ncm
    extras = [getattr(module, name, "") for name in (
        "ARQUIVO_DB_CADASTRO_PRODUTOS", "ARQUIVO_DB_PRODUTOS", "ARQUIVO_NCM_XLSX", "ARQUIVO_NCM1_XLSX",
    )]
    info = getattr(module, "PASTA_INFO", "")
    if info:
        extras.append(os.path.join(info, "default", "cadastro_produtos.csv"))
        extras.append(os.path.join(info, "default", "cadastro_fotos"))
        extras.append(os.path.join(info, ".cadastro_tenant_trust.json"))
    extras.extend(getattr(impostos_ncm, name, "") for name in ("ARQUIVO_NCM_XLSX", "ARQUIVO_NCM1_XLSX"))
    return extras


def digest_lista(lista):
    return digest_json(lista)
