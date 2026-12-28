"""Shared helpers and runtime context for Medias Compras."""

from __future__ import annotations

import copy
import hashlib
import inspect
import io
import json
import logging
import os
import re
import sqlite3
import tempfile
import unicodedata
from datetime import datetime
from functools import wraps
from typing import Any, Optional

import openpyxl
import pandas as pd
from fastapi import Header, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from openpyxl.cell.cell import MergedCell
from openpyxl.drawing.image import Image as XLImage
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

from backend.services.cadastro_common import _normalizar_sku_mes, _sku_lookup_keys_cadastro
from backend.services.runtime_bridge import bind_runtime_globals, current_backend_runtime
from backend.services.path_coordination import canonical_path_key, path_lock_for
from backend.services.medias_compras_leitura import etapa

logger = logging.getLogger("jk_sistema")
_get_tenant_id_fn = None
_get_tenant_path_fn = None
_runtime = None
TEMP_FILES_STORAGE: dict[str, bytes] = {}
TEMP_FILES_META: dict[str, dict] = {}
LISTA_PEDIDO_XLSX_CACHE: dict[str, bytes] = {}
LISTA_PEDIDO_XLSX_CACHE_MAX_ITENS = 40
PASTA_INFO = ""
TITULO_PRODUTO_INGLES_KEY = "Título do produto em inglês"
TITULO_PRODUTO_INGLES_KEYS_LEGADO = (
    TITULO_PRODUTO_INGLES_KEY,
    "TÃ­tulo do produto em inglÃªs",
    "TÃƒÂ­tulo do produto em inglÃƒÆ’Ã‚Âªs",
    "TÃƒÂ­tulo do produto em inglÃƒÂªs",
)
COR_LADO_LISTA_PEDIDO_KEY = "Color/side"
CBM_LISTA_PEDIDO_KEY = "Estimed CBM"
PESO_LISTA_PEDIDO_KEY = "Estimed Weigh"
EMBALAGEM_LISTA_PEDIDO_KEY = "Individual packaging"
C54_HEADERS_LISTA_PEDIDO = (
    "SKU",
    "Picture",
    "Description",
    "OEM/ Model",
    "Color/side",
    "Link Aliexpress",
    "quantity",
    "Cost",
    "Sub-total(USD)",
    "Estimed CBM",
    "Estimed Weigh",
    "Individual packaging",
)


def _resolver_escopo_loja_medias(
    client_id: str,
    loja: Any = "__todas",
    store_id: Any = "",
    *,
    exigir_especifica: bool = False,
) -> dict[str, str]:
    """Resolve loja por identidade exata e mantem nome apenas como legado unico."""

    loja_texto = str(loja or "").strip()
    store_id_texto = str(store_id or "").strip()
    loja_norm = re.sub(r"\s+", " ", loja_texto.casefold()).strip()
    if not store_id_texto and loja_norm in {"", "__todas", "todas", "todas as lojas"}:
        if exigir_especifica:
            raise HTTPException(
                status_code=400,
                detail="Selecione uma loja especifica para continuar.",
            )
        return {"loja": "__todas", "store_id": "", "scope": "global"}

    from backend.services.cadastro_compatibilidade import (
        resolver_loja_ativa_para_leitura,
    )

    identidade = resolver_loja_ativa_para_leitura(
        client_id,
        loja_texto,
        store_id_texto,
    )
    if not identidade.get("loja_resolvida"):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "store_scope_unresolved",
                "message": (
                    "A loja nao existe neste cliente ou o nome e ambiguo. "
                    "Informe o store_id exato."
                ),
            },
        )
    return {
        "loja": str(identidade.get("loja") or "").strip(),
        "store_id": str(identidade.get("store_id") or "").strip(),
        "scope": "store",
    }


def _sku_lookup_keys_sync_ncm(sku_val: str) -> tuple[str, str, str]:
    return _sku_lookup_keys_cadastro(sku_val)


def configure_medias_compras_common_runtime(runtime_module=None):
    runtime = runtime_module or current_backend_runtime()
    global logger, _get_tenant_id_fn, _get_tenant_path_fn, _runtime
    global TEMP_FILES_STORAGE, TEMP_FILES_META, LISTA_PEDIDO_XLSX_CACHE, LISTA_PEDIDO_XLSX_CACHE_MAX_ITENS, PASTA_INFO
    _runtime = runtime
    bind_runtime_globals(globals(), runtime)
    if runtime is not None:
        runtime_logger = getattr(runtime, "logger", None)
        if runtime_logger is not None:
            logger = runtime_logger
        if hasattr(runtime, "get_tenant_id"):
            _get_tenant_id_fn = getattr(runtime, "get_tenant_id")
        if hasattr(runtime, "get_tenant_path"):
            _get_tenant_path_fn = getattr(runtime, "get_tenant_path")
        if hasattr(runtime, "TEMP_FILES_STORAGE"):
            TEMP_FILES_STORAGE = getattr(runtime, "TEMP_FILES_STORAGE")
        if hasattr(runtime, "TEMP_FILES_META"):
            TEMP_FILES_META = getattr(runtime, "TEMP_FILES_META")
        if hasattr(runtime, "LISTA_PEDIDO_XLSX_CACHE"):
            LISTA_PEDIDO_XLSX_CACHE = getattr(runtime, "LISTA_PEDIDO_XLSX_CACHE")
        if hasattr(runtime, "LISTA_PEDIDO_XLSX_CACHE_MAX_ITENS"):
            LISTA_PEDIDO_XLSX_CACHE_MAX_ITENS = getattr(runtime, "LISTA_PEDIDO_XLSX_CACHE_MAX_ITENS")
        if hasattr(runtime, "PASTA_INFO"):
            PASTA_INFO = getattr(runtime, "PASTA_INFO")
    return runtime


async def get_tenant_id(request: Request, authorization: Optional[str] = Header(default=None)):
    if not callable(_get_tenant_id_fn):
        raise RuntimeError("Medias Compras runtime was not configured.")
    result = _get_tenant_id_fn(request, authorization)
    if inspect.isawaitable(result):
        return await result
    return result


def get_tenant_path(client_id: str) -> str:
    if not callable(_get_tenant_path_fn):
        raise RuntimeError("Medias Compras runtime was not configured.")
    return _get_tenant_path_fn(client_id)


def _resolver_fornecedor_lista(client_id: str, fornecedor_id: str | None) -> dict[str, str]:
    from backend.services.cadastro_fornecedores import resolver_fornecedor_lista

    return resolver_fornecedor_lista(
        client_id,
        fornecedor_id,
        pasta_tenant=get_tenant_path(client_id),
    )


def _resolver_nacionalizador_lista(client_id: str, nacionalizador_id: str | None) -> dict[str, str]:
    from backend.services.cadastro_nacionalizadores import resolver_nacionalizador_lista

    return resolver_nacionalizador_lista(
        client_id,
        nacionalizador_id,
        pasta_tenant=get_tenant_path(client_id),
    )


def _to_float(valor, padrao: float = 0.0) -> float:
    if isinstance(valor, (int, float)):
        return float(valor)
    txt = str(valor if valor is not None else "").strip()
    if not txt:
        return float(padrao)
    txt = txt.replace("\u00a0", " ")
    txt = re.sub(r"(?i)(r\$|us\$|usd|brl|\$)", "", txt)
    txt = re.sub(r"[^0-9,.\-]+", "", txt.replace(" ", ""))
    if txt in {"", "-", ".", ","}:
        return float(padrao)
    if "," in txt and "." in txt:
        if txt.rfind(",") > txt.rfind("."):
            txt = txt.replace(".", "").replace(",", ".")
        else:
            txt = txt.replace(",", "")
    elif "," in txt:
        txt = txt.replace(",", ".")
    try:
        return float(txt)
    except Exception:
        return float(padrao)


def _normalizar_codigo_fiscal(valor: str) -> str:
    return re.sub(r"\D", "", str(valor or "").strip())


def _arquivo_listas_pedidos(client_id: str) -> str:
    return os.path.join(get_tenant_path(client_id), "listas_pedidos.json")


def _arquivo_preferencias_colunas_importacoes(client_id: str) -> str:
    return os.path.join(get_tenant_path(client_id), "importacoes_lista_colunas_prefs.json")


def _normalizar_colunas_ocultas_importacoes(colunas: Any) -> list[str]:
    if not isinstance(colunas, list):
        return []
    vistas = set()
    resultado = []
    for coluna in colunas:
        chave = str(coluna or "").strip()
        if not chave or chave in vistas:
            continue
        vistas.add(chave)
        resultado.append(chave)
        if len(resultado) >= 5000:
            break
    return resultado


def _carregar_preferencias_colunas_importacoes(client_id: str) -> dict:
    caminho = _arquivo_preferencias_colunas_importacoes(client_id)
    if not os.path.exists(caminho):
        return {"ordem_colunas": [], "larguras_colunas": {}, "colunas_ocultas": []}
    try:
        with open(caminho, "r", encoding="utf-8") as f:
            dados = json.load(f)
        if not isinstance(dados, dict):
            return {"ordem_colunas": [], "larguras_colunas": {}, "colunas_ocultas": []}

        ordem = dados.get("ordem_colunas")
        larguras = dados.get("larguras_colunas")
        return {
            "ordem_colunas": ordem if isinstance(ordem, list) else [],
            "larguras_colunas": larguras if isinstance(larguras, dict) else {},
            "colunas_ocultas": _normalizar_colunas_ocultas_importacoes(dados.get("colunas_ocultas")),
        }
    except Exception:
        return {"ordem_colunas": [], "larguras_colunas": {}, "colunas_ocultas": []}


def _salvar_preferencias_colunas_importacoes(client_id: str, preferencias: dict) -> dict:
    caminho = _arquivo_preferencias_colunas_importacoes(client_id)
    pasta = os.path.dirname(caminho)
    if pasta and not os.path.exists(pasta):
        os.makedirs(pasta, exist_ok=True)

    ordem_raw = (preferencias or {}).get("ordem_colunas")
    larguras_raw = (preferencias or {}).get("larguras_colunas")
    ocultas_raw = (preferencias or {}).get("colunas_ocultas")
    if ocultas_raw is None:
        # Clientes anteriores salvam ordem/largura sem conhecer a visibilidade.
        ocultas_raw = _carregar_preferencias_colunas_importacoes(client_id).get("colunas_ocultas")

    ordem: list[str] = []
    if isinstance(ordem_raw, list):
        ordem = [str(v or "").strip() for v in ordem_raw if str(v or "").strip()]

    larguras: dict[str, int] = {}
    if isinstance(larguras_raw, dict):
        for k, v in larguras_raw.items():
            key = str(k or "").strip()
            if not key:
                continue
            try:
                width = int(float(v))
            except Exception:
                continue
            larguras[key] = max(12, min(1200, width))

    payload = {
        "ordem_colunas": ordem,
        "larguras_colunas": larguras,
        "colunas_ocultas": _normalizar_colunas_ocultas_importacoes(ocultas_raw),
        "updated_at": datetime.now().isoformat(timespec="seconds"),
    }

    with open(caminho, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    return payload


def _arquivo_preferencias_skus_ocultos_medias(client_id: str, username: str, *, store_id: str) -> str:
    usuario = str(username or "").strip().lower()
    if not usuario:
        raise HTTPException(status_code=401, detail="Usuário autenticado indisponível.")
    if not store_id:
        raise HTTPException(status_code=400, detail="Selecione uma loja para ocultar SKUs.")
    # A lista antiga não identifica a loja. Mantenha-a intacta e fora das preferências por loja.
    chave = json.dumps([usuario, store_id], separators=(",", ":")).encode("utf-8")
    nome = hashlib.sha256(chave).hexdigest() + ".json"
    return os.path.join(get_tenant_path(client_id), "medias_skus_ocultos_por_loja", nome)


def _normalizar_lista_skus_ocultos(lista: Any) -> list[str]:
    if not isinstance(lista, list):
        return []
    vistos = set()
    saida: list[str] = []
    for item in lista:
        sku = str(item or "").strip().upper()
        if not sku or sku in vistos:
            continue
        vistos.add(sku)
        saida.append(sku)
        if len(saida) >= 5000:
            break
    return saida


def _carregar_preferencias_skus_ocultos_medias(client_id: str, username: str, *, store_id: str) -> dict:
    caminho = _arquivo_preferencias_skus_ocultos_medias(client_id, username, store_id=store_id)
    try:
        with path_lock_for(caminho), open(caminho, "r", encoding="utf-8") as f:
            dados = json.load(f)
    except FileNotFoundError:
        return {"skus_ocultos": [], "updated_at": None}
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=500, detail="Erro ao carregar SKUs ocultos desta loja.") from exc
    if not isinstance(dados, dict) or not isinstance(dados.get("skus_ocultos"), list):
        raise HTTPException(status_code=500, detail="Preferências de SKUs ocultos inválidas.")
    return {
        "skus_ocultos": _normalizar_lista_skus_ocultos(dados["skus_ocultos"]),
        "updated_at": dados.get("updated_at"),
    }


def _salvar_preferencias_skus_ocultos_medias(
    client_id: str, username: str, skus_ocultos: Any, *, store_id: str,
) -> dict:
    caminho = _arquivo_preferencias_skus_ocultos_medias(client_id, username, store_id=store_id)
    pasta = os.path.dirname(caminho)
    os.makedirs(pasta, exist_ok=True)

    payload = {
        "skus_ocultos": _normalizar_lista_skus_ocultos(skus_ocultos),
        "updated_at": datetime.now().isoformat(timespec="seconds"),
    }

    with path_lock_for(caminho):
        descriptor, temporario = tempfile.mkstemp(dir=pasta, suffix=".tmp")
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False)
            os.replace(temporario, caminho)
        finally:
            if os.path.exists(temporario):
                os.unlink(temporario)
    return payload


def _pasta_cache_listas_pedidos(client_id: str) -> str:
    pasta = os.path.join(get_tenant_path(client_id), "cache_listas_pedidos")
    os.makedirs(pasta, exist_ok=True)
    return pasta


def _token_versao_lista(valor: str | None) -> str:
    token = re.sub(r"[^0-9A-Za-z]+", "", str(valor or ""))
    return token or "semversao"


def _arquivo_cache_lista_pedido(client_id: str, lista_id: str, versao_lista: str | None) -> str:
    pasta = _pasta_cache_listas_pedidos(client_id)
    token = _token_versao_lista(versao_lista)
    return os.path.join(pasta, f"{lista_id}_{token}.xlsx")


def _limpar_cache_lista_pedido(client_id: str, lista_id: str, manter_versao: str | None = None) -> None:
    pasta = _pasta_cache_listas_pedidos(client_id)
    manter_token = _token_versao_lista(manter_versao) if manter_versao is not None else None
    prefixo = f"{lista_id}_"
    try:
        with path_lock_for(_arquivo_listas_pedidos(client_id)):
            atuais = _carregar_listas_pedidos(client_id)
            atual = next((row for row in atuais if str(row.get("id", "")) == str(lista_id)), None)
            if manter_versao is not None and atual is not None:
                versao_atual = atual.get("updated_at") or atual.get("created_at") or ""
                if _token_versao_lista(versao_atual) != manter_token:
                    return
            for nome in os.listdir(pasta):
                if not nome.startswith(prefixo) or not nome.lower().endswith(".xlsx"):
                    continue
                token_nome = nome[len(prefixo):-5]
                if manter_token and token_nome == manter_token:
                    continue
                caminho = os.path.join(pasta, nome)
                try:
                    with path_lock_for(caminho):
                        os.remove(caminho)
                except Exception:
                    pass
    except Exception:
        pass


def _salvar_bytes_cache_lista_pedido(client_id: str, lista_id: str, versao_lista: str | None, file_bytes: bytes) -> str | None:
    if not file_bytes:
        return None
    caminho = _arquivo_cache_lista_pedido(client_id, str(lista_id), versao_lista)
    try:
        with path_lock_for(caminho):
            descriptor, temporary = tempfile.mkstemp(prefix=".lista-xlsx-", suffix=".tmp", dir=os.path.dirname(caminho))
            try:
                with os.fdopen(descriptor, "wb") as output:
                    output.write(file_bytes)
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(temporary, caminho)
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)
        return caminho
    except Exception:
        return None


LISTA_PEDIDO_STATUS_VALIDOS = {
    "Lista gerada",
    "Em Orçamento",
    "Analisando orçamento",
    "Pedido Aprovado",
    "Pedido emitido",
    "Em produção",
    "Em trânsito",
    "Em desembaraço",
    "Recebido",
    "Pedido cancelado",
}

LISTA_PEDIDO_STATUS_CONTABILIZADOS_TRANSITO = {
    "Analisando orçamento",
    "Pedido Aprovado",
    "Pedido emitido",
    "Em produção",
    "Em trânsito",
    "Em desembaraço",
}


def _corrigir_mojibake_texto(valor: str) -> str:
    texto = str(valor or "")
    marcadores = ("Ãƒ", "Ã‚", "Ã§", "Ã¡", "Ã©", "Ãª", "Ã³", "Ãº", "ï¿½")
    if not texto or not any(m in texto for m in marcadores):
        return texto
    for _ in range(3):
        try:
            corrigido = texto.encode("cp1252").decode("utf-8")
        except UnicodeError:
            break
        if not corrigido or corrigido == texto:
            break
        texto = corrigido
        if not any(m in texto for m in marcadores):
            break
    return texto


def _normalizar_status_lista_pedido(status: str | None) -> str:
    texto = _corrigir_mojibake_texto(str(status or "").strip())

    def _status_key(valor: str) -> str:
        base = unicodedata.normalize("NFKD", str(valor or ""))
        base = "".join(ch for ch in base if not unicodedata.combining(ch))
        return re.sub(r"\s+", " ", base).strip().lower()

    aliases = {
        "pedido feito": "Pedido Aprovado",
        "lista gerada": "Lista gerada",
        "em orcamento": "Em Orçamento",
        "analisando orcamento": "Analisando orçamento",
        "pedido aprovado": "Pedido Aprovado",
        "pedido emitido": "Pedido emitido",
        "em producao": "Em produção",
        "em transito": "Em trânsito",
        "em desembaraco": "Em desembaraço",
        "recebido": "Recebido",
        "pedido cancelado": "Pedido cancelado",
    }
    return aliases.get(_status_key(texto), "Lista gerada")


class _ListaPedidoConflict(HTTPException):
    def __init__(self):
        super().__init__(409, "A lista foi alterada durante o calculo. Recarregue e tente novamente.")


def _exigir_lista_pedido_editavel(lista: dict) -> None:
    if lista.get("unida_em_lista_id"):
        raise HTTPException(409, "Esta lista foi unida a outra e esta disponivel apenas para consulta.")


def _proteger_historico_listas_unidas(current, proposed) -> None:
    candidatas = {str(row.get("id") or ""): row for row in proposed if isinstance(row, dict)}
    for original in current:
        if not isinstance(original, dict) or not original.get("unida_em_lista_id"):
            continue
        if candidatas.get(str(original.get("id") or "")) != original:
            _exigir_lista_pedido_editavel(original)
        if str(original["unida_em_lista_id"]) not in candidatas:
            raise HTTPException(409, "Esta lista possui listas de origem vinculadas. Cancele o pedido para preservar o historico.")


class _ListasPedidosSnapshot(list):
    """A list-compatible snapshot whose source is checked at commit time."""

    def __init__(self, rows, path, source):
        super().__init__(rows)
        self.original = copy.deepcopy(rows)
        self.path_key = canonical_path_key(path)
        self.source_digest = hashlib.sha256(source).digest()
        self.require_unchanged = False


def _ler_listas_pedidos_snapshot(caminho):
    # Windows cannot replace the JSON while another reader keeps it open.
    # Release the shared commit mutex before parsing/copying the snapshot.
    with path_lock_for(caminho):
        try:
            with open(caminho, "rb") as stream:
                source = stream.read()
        except FileNotFoundError:
            source = b""
    try:
        rows = json.loads(source.decode("utf-8-sig")) if source else []
    except (ValueError, UnicodeError):
        raise HTTPException(500, "Arquivo de listas invalido; gravacao bloqueada.") from None
    if not isinstance(rows, list):
        raise HTTPException(500, "Arquivo de listas invalido; gravacao bloqueada.")
    return _ListasPedidosSnapshot(rows, caminho, source)


def _carregar_listas_pedidos(client_id: str) -> list[dict]:
    return _ler_listas_pedidos_snapshot(_arquivo_listas_pedidos(client_id))


def _retry_listas_pedidos(function):
    """Recalculate once on a conflicting snapshot, never retry other failures."""
    if inspect.iscoroutinefunction(function):
        @wraps(function)
        async def async_retry(*args, **kwargs):
            for attempt in range(2):
                try:
                    return await function(*args, **kwargs)
                except _ListaPedidoConflict:
                    if attempt:
                        raise
        return async_retry

    @wraps(function)
    def sync_retry(*args, **kwargs):
        for attempt in range(2):
            try:
                return function(*args, **kwargs)
            except _ListaPedidoConflict:
                if attempt:
                    raise
    return sync_retry


def _mesclar_listas_pedidos_snapshot(snapshot, proposed, current):
    def indexed(rows):
        result = {}
        for row in rows:
            key = str(row.get("id") or "") if isinstance(row, dict) else ""
            if not key or key in result:
                raise _ListaPedidoConflict()
            result[key] = row
        return result

    original = indexed(snapshot.original)
    candidate = indexed(proposed)
    present = indexed(current)
    changed = {key for key in original if candidate.get(key) != original[key]}
    inserted = set(candidate) - set(original)
    if any(present.get(key) != original[key] for key in changed):
        raise _ListaPedidoConflict()
    if any(key in present for key in inserted):
        raise _ListaPedidoConflict()
    merged = [candidate[key] if key in changed else row for key, row in present.items()
              if key not in changed or key in candidate]
    # Preserve prepend/append intent for new lists while retaining other writers.
    first_old = next((i for i, row in enumerate(proposed)
                      if str(row.get("id") or "") in original), len(proposed))
    before = [row for i, row in enumerate(proposed)
              if str(row.get("id") or "") in inserted and i < first_old]
    after = [row for i, row in enumerate(proposed)
             if str(row.get("id") or "") in inserted and i >= first_old]
    return before + merged + after


def _exigir_lista_pedido_snapshot_atual(snapshot, current, lista_id):
    if not isinstance(snapshot, _ListasPedidosSnapshot):
        return
    before = next((row for row in snapshot.original
                   if str(row.get("id") or "") == str(lista_id)), None)
    after = next((row for row in current
                  if str(row.get("id") or "") == str(lista_id)), None)
    if before != after:
        raise _ListaPedidoConflict()


def _mapa_estoque_em_transito_detalhado_por_sku(
    client_id: str,
    loja: str = "__todas",
    *,
    snapshot: list[dict] | None = None,
) -> dict[str, dict[str, Any]]:
    if isinstance(snapshot, _ListasPedidosSnapshot) and snapshot.path_key != canonical_path_key(_arquivo_listas_pedidos(client_id)):
        raise _ListaPedidoConflict()
    listas = _carregar_listas_pedidos(client_id) if snapshot is None else snapshot
    loja_sel = str(loja or "").strip().lower() or "__todas"
    mapa: dict[str, dict[str, Any]] = {}

    for lista in listas:
        lista = lista if isinstance(lista, dict) else {}
        if lista.get("unida_em_lista_id"):
            continue
        if _normalizar_status_lista_pedido(lista.get("status")) not in LISTA_PEDIDO_STATUS_CONTABILIZADOS_TRANSITO:
            continue

        loja_lista = str(lista.get("loja") or "").strip().lower() or "__todas"
        if loja_sel != "__todas" and loja_lista != loja_sel:
            continue

        quantidades_lista: dict[str, float] = {}
        for item in (lista.get("itens") or []):
            item = item if isinstance(item, dict) else {}
            sku = _normalizar_sku_mes(str((item or {}).get("SKU") or "").strip())
            if not sku:
                continue
            try:
                qtd = max(0.0, float(item.get("Quantidade", 0) or 0))
            except Exception:
                qtd = 0.0
            if qtd <= 0:
                continue
            quantidades_lista[sku] = quantidades_lista.get(sku, 0.0) + qtd

        lista_id = str(lista.get("id") or "").strip()
        nome_lista = str(lista.get("nome_lista") or "").strip() or "Sem nome"
        for sku, quantidade in quantidades_lista.items():
            detalhe = mapa.setdefault(sku, {"total": 0.0, "listas": []})
            detalhe["total"] = float(detalhe.get("total", 0) or 0) + quantidade
            detalhe["listas"].append({
                "lista_id": lista_id,
                "nome_lista": nome_lista,
                "quantidade": quantidade,
            })

    return mapa


def _mapa_estoque_em_transito_por_sku(
    client_id: str, loja: str = "__todas", *, snapshot: list[dict] | None = None,
) -> dict[str, float]:
    detalhes = _mapa_estoque_em_transito_detalhado_por_sku(client_id, loja, snapshot=snapshot)
    return {
        sku: float((detalhe or {}).get("total", 0) or 0)
        for sku, detalhe in detalhes.items()
    }


def _meses_sem_vender_desde(data_iso: str | None) -> int:
    texto = str(data_iso or "").strip()
    if not texto:
        return 999
    try:
        ref = datetime.strptime(texto[:10], "%Y-%m-%d")
    except Exception:
        return 999

    agora = datetime.now()
    return max(0, (agora.year - ref.year) * 12 + (agora.month - ref.month))


def _mensagem_sem_venda(meses_sem_vender: int) -> str:
    meses = int(meses_sem_vender or 0)
    if meses >= 999:
        return "Sem histórico de venda"
    if meses > 6:
        return f"Há {meses} meses sem vender"
    if meses >= 6:
        return "Há 6 meses sem vender"
    if meses >= 3:
        return f"Há {meses} meses sem vender"
    return ""


@etapa("historico")
def _mapa_ultima_venda_por_sku(client_id: str, loja: str = "__todas", *, _db_paths=None) -> dict[str, str]:
    db_paths = _db_paths if _db_paths is not None else _listar_bancos_vendas_tenant(client_id, loja)
    from backend.services.medias_compras_leitura import leitura_atual
    leitura = leitura_atual()
    snapshot = leitura.values.get(("historico_ultima_venda", client_id, loja, tuple(db_paths))) if leitura else None
    if snapshot is not None:
        return dict(snapshot)
    resultado: dict[str, str] = {}

    for db_vendas in db_paths:
        if not (db_vendas and os.path.exists(db_vendas)):
            continue

        conn = sqlite3.connect(db_vendas)
        try:
            conn.row_factory = sqlite3.Row
            cur = conn.cursor()
            query = (
                """
                SELECT sku, MAX(date(data)) AS ultima_data
                FROM vendas
                WHERE sku IS NOT NULL
                  AND trim(sku) != ''
                """
            )
            params: list[Any] = []
            filtro_loja_sql, filtro_loja_params = _sql_filtro_loja_vendas(loja)
            if filtro_loja_sql:
                query += filtro_loja_sql
                params.extend(filtro_loja_params)
            query += " GROUP BY sku"

            rows = cur.execute(query, params).fetchall()
            for r in rows:
                sku = _normalizar_sku_mes(str(r["sku"] or "").strip())
                ultima_data = str(r["ultima_data"] or "").strip()
                if not sku or not ultima_data:
                    continue
                if sku not in resultado or ultima_data > resultado[sku]:
                    resultado[sku] = ultima_data
        finally:
            conn.close()

    return resultado


def _salvar_listas_pedidos(client_id: str, listas: list[dict]) -> None:
    caminho = _arquivo_listas_pedidos(client_id)
    _salvar_listas_pedidos_no_caminho(caminho, listas)


def _salvar_listas_pedidos_no_caminho(caminho: str, listas: list[dict]) -> None:
    # Serialize calculations outside the canonical mutex; only compare/commit is held.
    proposed = copy.deepcopy(list(listas or []))
    with path_lock_for(caminho):
        current = _ler_listas_pedidos_snapshot(caminho)
        if isinstance(listas, _ListasPedidosSnapshot):
            if listas.path_key != canonical_path_key(caminho):
                raise _ListaPedidoConflict()
            if listas.source_digest != current.source_digest:
                if listas.require_unchanged:
                    raise _ListaPedidoConflict()
                proposed = _mesclar_listas_pedidos_snapshot(listas, proposed, current)
        _proteger_historico_listas_unidas(current, proposed)
        pasta = os.path.dirname(caminho)
        os.makedirs(pasta, exist_ok=True)
        descriptor, temporary = tempfile.mkstemp(prefix=".listas-pedidos-", suffix=".tmp", dir=pasta)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                json.dump(proposed, stream, ensure_ascii=False, indent=2)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, caminho)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        if isinstance(listas, _ListasPedidosSnapshot):
            fresh = _ler_listas_pedidos_snapshot(caminho)
            listas[:] = fresh
            listas.original = fresh.original
            listas.source_digest = fresh.source_digest


def _indexar_textos_item(item: dict) -> dict[str, Any]:
    mapa: dict[str, Any] = {}
    for chave, valor in item.items():
        if valor is None:
            continue
        texto = str(valor).strip()
        if not texto:
            continue
        base = unicodedata.normalize("NFKD", str(chave or ""))
        base = "".join(ch for ch in base if not unicodedata.combining(ch))
        base = re.sub(r"[^a-z0-9]+", "", base.lower())
        if base and base not in mapa:
            mapa[base] = valor
    return mapa


def _primeiro_texto_indexado(mapa: dict, chaves: list[str] | tuple[str, ...]) -> str:
    for chave in chaves:
        base = unicodedata.normalize("NFKD", str(chave or ""))
        base = "".join(ch for ch in base if not unicodedata.combining(ch))
        base = re.sub(r"[^a-z0-9]+", "", base.lower())
        if not base:
            continue
        valor = mapa.get(base)
        if valor is not None and str(valor).strip():
            return str(valor).strip()
    return ""


def _primeiro_texto_item(item: dict, chaves: list[str] | tuple[str, ...]) -> str:
    if not isinstance(item, dict):
        return ""
    return _primeiro_texto_indexado(_indexar_textos_item(item), chaves)


def _resolver_foto_cadastro_sku(
    client_id: str | None,
    sku: str,
    foto_ref: str = "",
    store_id: str | None = None,
    *,
    mapas_fotos: dict[tuple[str, str], dict[str, str]] | None = None,
) -> str:
    from backend.services.cadastro_fotos import (
        _cadastro_foto_referencia_local_cadastro,
        _cadastro_foto_referencias_invalidas_loja,
        _cadastro_fotos_escopo_estrito,
        _cadastro_mapa_fotos_locais,
        _cadastro_resolver_foto_local,
    )

    foto_txt = str(foto_ref or "").replace("\\", "/").strip()
    if foto_txt:
        if client_id and store_id and _cadastro_foto_referencias_invalidas_loja(
            client_id,
            store_id,
            {"foto": foto_txt},
        ):
            return ""
        if (
            client_id
            and not store_id
            and _cadastro_fotos_escopo_estrito(client_id)
            and _cadastro_foto_referencia_local_cadastro(foto_txt)
        ):
            return ""
        return foto_txt

    sku_txt = str(sku or "").strip()
    if not sku_txt:
        return ""
    if client_id and store_id:
        chave_mapa = (client_id, store_id)
        if mapas_fotos is None:
            mapa = _cadastro_mapa_fotos_locais(client_id, store_id)
        else:
            if chave_mapa not in mapas_fotos:
                mapas_fotos[chave_mapa] = _cadastro_mapa_fotos_locais(client_id, store_id)
            mapa = mapas_fotos[chave_mapa]
        return _cadastro_resolver_foto_local(mapa, sku_txt)
    if client_id and _cadastro_fotos_escopo_estrito(client_id):
        return ""

    bases = [sku_txt, sku_txt.upper()]
    if re.fullmatch(r"\d+", sku_txt):
        bases.extend([str(int(sku_txt)), sku_txt.zfill(3)])
    bases = list(dict.fromkeys([b for b in bases if b]))

    extensoes = [".png", ".jpg", ".jpeg", ".webp"]
    diretorios: list[str] = []
    if client_id:
        diretorios.append(os.path.join(get_tenant_path(client_id), "cadastro_fotos"))
    if PASTA_INFO:
        diretorios.append(os.path.join(PASTA_INFO, "default", "cadastro_fotos"))

    for pasta in diretorios:
        if not pasta or not os.path.isdir(pasta):
            continue
        for base in bases:
            for ext in extensoes:
                nome = f"{base}{ext}"
                if os.path.exists(os.path.join(pasta, nome)):
                    return nome
    return ""


def _normalizar_item_lista_pedido(item: dict) -> dict:
    if not isinstance(item, dict):
        item = {}
    # Every field uses the same first non-empty alias from this item. Build
    # that index once, without retaining values beyond this normalization.
    indice = _indexar_textos_item(item)

    def texto(chaves):
        return _primeiro_texto_indexado(indice, chaves)

    sku = texto(["SKU", "sku"])
    foto = texto(["Foto", "Picture", "foto", "picture", "imagem", "image"])
    titulo = texto([
        *TITULO_PRODUTO_INGLES_KEYS_LEGADO,
        "Description",
        "Descricao",
        "Descrição",
        "Titulo",
        "Título",
        "Produto",
        "Nome",
    ])
    oem = texto(["OEM", "OEM/ Model", "OEM Model", "Modelo", "Numero do modelo", "Número do modelo"])
    cor_lado = texto([
        COR_LADO_LISTA_PEDIDO_KEY,
        "Color side",
        "Color/Side",
        "Cor/Lado",
        "Cor lado",
        "Lado/Cor",
        "Lado",
        "Cor",
        "Color",
        "Side",
    ])
    link = texto(["Link", "Link Aliexpress", "url aliexpress", "URL", "Url", "Link produto"])
    quantidade = _to_float(texto(["Quantidade", "quantity", "Qtd", "Qtde", "Qty"]), 0.0)
    valor_unidade = _to_float(texto(["Valor unidade", "Valor unitario", "Valor unitário", "Cost", "Custo", "Preco", "Preço"]), 0.0)
    valor_total = _to_float(texto(["Valor total", "Sub-total(USD)", "Subtotal USD", "Sub total", "Subtotal"]), 0.0)
    preservados = {
        _corrigir_mojibake_texto(str(chave)): _corrigir_mojibake_texto(valor) if isinstance(valor, str) else valor
        for chave, valor in item.items()
    }
    normalizado = {
        **preservados,
        "SKU": sku,
        "Foto": foto,
        TITULO_PRODUTO_INGLES_KEY: titulo,
        "OEM": oem,
        COR_LADO_LISTA_PEDIDO_KEY: cor_lado,
        "Link": link,
        "Quantidade": int(max(0.0, quantidade)),
        "Valor unidade": max(0.0, valor_unidade),
        "Valor total": max(0.0, valor_total),
        CBM_LISTA_PEDIDO_KEY: texto([CBM_LISTA_PEDIDO_KEY, "Estimated CBM", "CBM", "M3", "M³"]),
        PESO_LISTA_PEDIDO_KEY: texto([PESO_LISTA_PEDIDO_KEY, "Estimated Weight", "Estimated Weigh", "Weight", "Peso"]),
        EMBALAGEM_LISTA_PEDIDO_KEY: texto([EMBALAGEM_LISTA_PEDIDO_KEY, "Packaging", "Embalagem individual", "Embalagem"]),
        "M3 individual": texto(["M3 individual", "M3 Individual", "M³ individual", "M³ Individual", "m3_individual", "CBM individual"]),
        "Frete Internacional": max(0.0, _to_float(item.get("Frete Internacional", 0), 0.0)),
        "MOQ": max(0.0, _to_float(texto(["MOQ", "moq", "Quantidade minima", "Quantidade mínima"]), 0.0)),
        "package_multiple": max(1.0, _to_float(texto(["package_multiple", "Multiplo embalagem", "Múltiplo embalagem", "Packing multiple"]), 1.0)),
        "received_quantity": max(0.0, _to_float(texto(["received_quantity", "Quantidade recebida", "Qtd recebida"]), 0.0)),
        "defective_quantity": max(0.0, _to_float(texto(["defective_quantity", "Quantidade defeituosa", "Qtd defeituosa"]), 0.0)),
    }

    campos_preservar = {
        "NCM": ["NCM", "ncm"],
        "CEST": ["CEST", "Cest", "cest"],
        "II": ["II", "ii"],
        "IPI": ["IPI", "ipi"],
        "PIS": ["PIS", "Pis", "pis"],
        "COFINS": ["COFINS", "Cofins", "cofins"],
        "Imposto": ["Imposto", "imposto"],
        "Monofasico": ["Monofasico", "monofasico"],
    }
    for destino, aliases in campos_preservar.items():
        valor = texto(aliases)
        if valor:
            normalizado[destino] = valor

    for chave, valor in item.items():
        if valor is None or not str(valor).strip():
            continue
        chave_norm = unicodedata.normalize("NFKD", str(chave or ""))
        chave_norm = "".join(ch for ch in chave_norm if not unicodedata.combining(ch))
        chave_norm = re.sub(r"[^a-z0-9]+", "", chave_norm.lower())
        if "ncm" in chave_norm and ("descr" in chave_norm or "desc" in chave_norm):
            normalizado["Descricao do NCM"] = str(valor).strip()
            break

    return normalizado




def _cubagem_lista_historica(lista: dict) -> bool:
    return bool(lista.get("unida_em_lista_id")) or _normalizar_status_lista_pedido(lista.get("status")) not in {
        "Lista gerada", "Em Orçamento", "Analisando orçamento",
    }


def _resumo_lista_pedido(lista: dict, m3_lookup: dict | None = None, *, client_id: str | None = None) -> dict:
    from backend.services.cadastro_cubagem import decimal_cubagem, normalizar_sku_cubagem
    from backend.services.medias_compras_fiscal import _campo_cubagem_historica
    from backend.services.medias_compras_uniao import motivo_bloqueio_uniao
    import math
    bloqueio_uniao = motivo_bloqueio_uniao(lista)
    itens = lista.get("itens") or []
    total_usd = 0.0
    total_m3 = 0.0
    pendentes_m3 = 0
    historica = _cubagem_lista_historica(lista)
    for i in itens:
        qtd = max(0.0, float(i.get("Quantidade", 0) or 0))
        vt = max(0.0, float(i.get("Valor total", 0) or 0))
        vu = max(0.0, float(i.get("Valor unidade", 0) or 0))
        total_usd += vt if i.get("valor_total_informado") is True or vt > 0 else (qtd * vu)
        volume = None
        if m3_lookup is not None and not historica:
            individual = decimal_cubagem(m3_lookup.get(normalizar_sku_cubagem(i.get("SKU", ""))))
            if individual is not None:
                volume = float(individual) * qtd
        elif i.get("Cubagem status") != "pendente":
            individual = _campo_cubagem_historica(i, individual=True)
            total_salvo = _campo_cubagem_historica(i)
            if historica and total_salvo is not None:
                volume = float(total_salvo)
            elif individual is not None:
                volume = float(individual) * qtd
        if qtd <= 0:
            volume = 0.0
        if volume is not None and (not math.isfinite(volume) or not math.isfinite(total_m3 + volume)):
            volume = None
        if volume is None:
            pendentes_m3 += 1
        else:
            total_m3 += volume
    packing = lista.get("packing_list")
    documento_packing = ""
    if isinstance(packing, dict) and packing.get("schema") == "jk.packing-list.v1":
        identificador = str(packing.get("documento_id") or "")
        if re.fullmatch(r"[0-9a-f]{32}", identificador):
            documento_packing = identificador
    packing_totais = None
    if client_id is not None and packing:
        from backend.services.medias_compras_packing import _totais_packing_lista
        packing_totais = _totais_packing_lista(lista, client_id)
    if packing_totais is not None:
        total_m3 = packing_totais["total_m3"]
        pendentes_m3 = 0
    return {
        "id": str(lista.get("id", "") or ""),
        "nome_lista": str(lista.get("nome_lista", "") or ""),
        "loja": str(lista.get("loja", "") or "").strip() or "__todas",
        "store_id": str(lista.get("store_id", "") or "").strip(),
        "status": _normalizar_status_lista_pedido(lista.get("status")),
        "pode_unir": not bool(bloqueio_uniao),
        "motivo_bloqueio_uniao": bloqueio_uniao,
        "created_at": str(lista.get("created_at", "") or ""),
        "updated_at": str(lista.get("updated_at", "") or ""),
        "total_itens": len(itens),
        "total_quantidade": int(sum(float(i.get("Quantidade", 0) or 0) for i in itens)),
        "total_usd": round(total_usd, 2),
        "total_m3": total_m3,
        "m3_pendente_itens": pendentes_m3,
        "m3_completo": pendentes_m3 == 0,
        "m3_fonte": "packing_list" if packing_totais is not None else "lista",
        "packing_list_totais": packing_totais,
        "skus": [
            str(i.get("SKU", "") or "").strip()
            for i in itens
            if str(i.get("SKU", "") or "").strip()
        ],
        "packing_list_ready": bool(documento_packing),
        "packing_list_documento_id": documento_packing,
        "numero_invoice": str(lista.get("numero_invoice") or lista.get("invoice") or "").strip(),
        "fornecedor_id": str(lista.get("fornecedor_id") or "").strip(),
        "supplier": str(lista.get("supplier") or lista.get("fornecedor") or "").strip(),
        "nacionalizador_id": str(lista.get("nacionalizador_id") or "").strip(),
        "nacionalizador": str(lista.get("nacionalizador") or "").strip(),
        "currency": str(lista.get("currency") or "USD").strip(),
        "incoterm": str(lista.get("incoterm") or "").strip(),
        # Preserve o frete declarado separadamente do rateio calculado nos itens.
        **{campo: lista[campo] for campo in (
            "international_freight_usd", "freight_usd", "frete_internacional_usd",
            "icms_pct", "aliquota_icms", "cambio_fiscal",
        ) if isinstance(lista.get(campo), (str, int, float)) and not isinstance(lista[campo], bool)},
        "exchange_rate": _to_float(lista.get("exchange_rate") or lista.get("dolar_hoje") or lista.get("cotacao_dolar"), 0.0),
        "lead_time_days": int(_to_float(lista.get("lead_time_days"), 0.0)),
        "moq_default": _to_float(lista.get("moq_default"), 0.0),
        "package_multiple_default": max(1.0, _to_float(lista.get("package_multiple_default"), 1.0)),
        "order_date": str(lista.get("order_date") or ""),
        "promised_ship_date": str(lista.get("promised_ship_date") or ""),
        "actual_ship_date": str(lista.get("actual_ship_date") or ""),
        "eta_date": str(lista.get("eta_date") or ""),
        "customs_clearance_date": str(lista.get("customs_clearance_date") or ""),
        "received_at": str(lista.get("received_at") or ""),
        **({
            "unida_em_lista_id": str(lista["unida_em_lista_id"]),
            "unida_em_lista_nome": str(lista.get("unida_em_lista_nome") or ""),
            "unida_em": str(lista.get("unida_em") or ""),
        } if lista.get("unida_em_lista_id") else {}),
        **({"uniao_origens": copy.deepcopy(lista["uniao_origens"])} if lista.get("uniao_origens") else {}),
    }




COMMON_EXPORTS = [
    "configure_medias_compras_common_runtime",
    "get_tenant_id",
    "get_tenant_path",
    "_resolver_fornecedor_lista",
    "_resolver_nacionalizador_lista",
    "logger",
    "TEMP_FILES_STORAGE",
    "TEMP_FILES_META",
    "LISTA_PEDIDO_XLSX_CACHE",
    "LISTA_PEDIDO_XLSX_CACHE_MAX_ITENS",
    "PASTA_INFO",
    "TITULO_PRODUTO_INGLES_KEY",
    "TITULO_PRODUTO_INGLES_KEYS_LEGADO",
    "COR_LADO_LISTA_PEDIDO_KEY",
    "CBM_LISTA_PEDIDO_KEY",
    "PESO_LISTA_PEDIDO_KEY",
    "EMBALAGEM_LISTA_PEDIDO_KEY",
    "C54_HEADERS_LISTA_PEDIDO",
    "LISTA_PEDIDO_STATUS_VALIDOS",
    "LISTA_PEDIDO_STATUS_CONTABILIZADOS_TRANSITO",
    "_to_float",
    "_normalizar_sku_mes",
    "_sku_lookup_keys_sync_ncm",
    "_normalizar_codigo_fiscal",
    "_resolver_escopo_loja_medias",
    "_arquivo_listas_pedidos",
    "_arquivo_preferencias_colunas_importacoes",
    "_carregar_preferencias_colunas_importacoes",
    "_salvar_preferencias_colunas_importacoes",
    "_arquivo_preferencias_skus_ocultos_medias",
    "_normalizar_lista_skus_ocultos",
    "_carregar_preferencias_skus_ocultos_medias",
    "_salvar_preferencias_skus_ocultos_medias",
    "_pasta_cache_listas_pedidos",
    "_token_versao_lista",
    "_arquivo_cache_lista_pedido",
    "_limpar_cache_lista_pedido",
    "_salvar_bytes_cache_lista_pedido",
    "_normalizar_status_lista_pedido",
    "_carregar_listas_pedidos",
    "_retry_listas_pedidos",
    "_exigir_lista_pedido_snapshot_atual",
    "_mapa_estoque_em_transito_detalhado_por_sku",
    "_mapa_estoque_em_transito_por_sku",
    "_meses_sem_vender_desde",
    "_mensagem_sem_venda",
    "_mapa_ultima_venda_por_sku",
    "_salvar_listas_pedidos",
    "_primeiro_texto_item",
    "_resolver_foto_cadastro_sku",
    "_normalizar_item_lista_pedido",
    "_resumo_lista_pedido",
    "_cubagem_lista_historica",
]

__all__ = COMMON_EXPORTS
