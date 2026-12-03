"""SQLite checkpoints and atomic seller publications for Pesquisa de Mercado.

The Electron main process owns navigation and the shared Avant ranking calculation.
This service stores that calculation, verifies its provenance and seller identity,
and exposes paginated rankings without loading the whole crawl into memory.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
import threading
import uuid
import unicodedata
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import lru_cache
from itertools import chain
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlencode, urlsplit, urlunsplit

from fastapi import HTTPException

from backend.services.cadastro_tenant_trust import (
    CadastroTenantTrustErro,
    resolver_alias_tenant_registrado,
)

ACTIVE_STATUSES = {"running", "paused", "waiting_login"}
TERMINAL_STATUSES = {"cancelled", "completed", "completed_partial", "failed"}
STATUSES = ACTIVE_STATUSES | TERMINAL_STATUSES
MAX_CHECKPOINT_BYTES = 64 * 1024 * 1024
MAX_PUBLICATION_BYTES = 64 * 1024 * 1024
COUNTER_KEYS = ("categories", "pages", "sellers", "ads", "pending")
AVANT_DISPLAY_FIELDS = ("vendas_exibicao", "vendas_rotulo", "vendas_limite_inferior",
                        "dataCriacaoFonte", "media_vendas_mensal_exibicao", "media_mensal_rotulo")
JOB_LEGACY_METRICS = "EXISTS(SELECT 1 FROM pm_ad_detail_reviews WHERE job_id=pm_jobs.id) AS legacy_avant"
JOB_SUMMARY_FIELDS = f"id,status,revision,counters,created_at,updated_at,scope_key,scope_name,scope_url,{JOB_LEGACY_METRICS}"
DIAGNOSTIC_REASONS = {
    "legacy_unknown": "Motivo anterior desconhecido.",
    "category_link_missing": "O link oficial desta categoria nao foi localizado.",
    "category_link_ambiguous": "O Mercado Livre apresentou mais de um link para esta categoria.",
    "category_filters_unavailable": "O filtro de categorias nao ficou disponivel para continuar.",
    "category_scope_mismatch": "O Mercado Livre abriu outra categoria. O escopo foi preservado.",
    "category_not_found": "O Mercado Livre nao reconheceu o endereco desta categoria.",
    "category_load_timeout": "A categoria nao apresentou os dados dentro do tempo de consulta.",
    "category_access_denied": "O Mercado Livre nao permitiu consultar esta categoria.",
    "category_read_failed": "A consulta desta categoria ficou incompleta.",
    "category_pagination_failed": "Nao foi possivel continuar a paginacao desta categoria.",
}
CATEGORY_LISTING_HOSTS = {
    "lista.mercadolivre.com.br",
    "imoveis.mercadolivre.com.br",
    "servicos.mercadolivre.com.br",
}
_STORE = None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _text(value: Any, limit: int = 1000) -> str:
    return " ".join(str(value or "").split())[:limit]


def _initial_category_failure(initial, current) -> dict | None:
    if not isinstance(initial, dict) or not isinstance(current, dict):
        return None
    key, code = initial.get("categoryKey"), initial.get("code")
    if not isinstance(key, str) or key != current.get("key") or not re.fullmatch(r"MLB[0-9]+", key) or not isinstance(code, str):
        return None
    status = initial.get("status")
    if "status" in initial and (type(status) is not int or not 400 <= status <= 599):
        return None
    if code in ("marketplace_http_403", "marketplace_http_429"):
        if code != f"marketplace_http_{status}":
            return None
    elif not (code.startswith("category_") and code in DIAGNOSTIC_REASONS):
        return None
    failure = {"categoryKey": key, "code": code}
    if status is not None:
        failure["status"] = status
    dependency = initial.get("dependencyKey")
    if isinstance(dependency, str) and re.fullmatch(r"MLB[0-9]+", dependency):
        failure["dependencyKey"] = dependency
    return failure


def _category_pause_diagnostic(checkpoint: dict, status: str, message: str) -> dict | None:
    access = checkpoint.get("marketplaceAccess")
    if status not in ("paused", "waiting_login") or not isinstance(access, dict):
        return None
    http_status, stage = access.get("status"), access.get("stage")
    if type(http_status) is not int or http_status not in (403, 429):
        return None
    result = {"status": http_status}
    if stage in ("category", "product", "seller", "pagination"):
        result["stage"] = stage
    current = checkpoint.get("currentCategory")
    initial = _initial_category_failure(access.get("initialFailure"), current) if stage == "category" else None
    if initial:
        result["initialFailure"] = initial
        if isinstance(current.get("nome"), str):
            result["categoryName"] = _text(current["nome"], 400)
    if status == "waiting_login":
        progress = checkpoint.get("progress")
        if isinstance(progress, dict) and progress.get("phase") == status:
            message = progress.get("detail") or message
        if http_status != 403 or stage != "category" or message not in ("ml_login_required", "ml_verification_required"):
            return None
        result["authReason"] = message
    else:
        url = access.get("url")
        if isinstance(url, str) and re.fullmatch(r"https://(?:www\.)?mercadolivre\.com\.br/", url):
            result["pageKind"] = "home"
        elif isinstance(url, str) and re.fullmatch(r"https://(?:www\.)?mercadolivre\.com\.br/categorias/?", url):
            result["pageKind"] = "categoryIndex"
    return result


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None or value == "":
        return None
    try:
        number = float(value)
        return number if math.isfinite(number) and 0 <= number <= 1e18 else None
    except (TypeError, ValueError, OverflowError):
        return None


def _integer(value: Any, default: int = 0) -> int:
    number = _number(value)
    return min(int(number), 2**63 - 1) if number is not None else default


def _json(value: Any, max_bytes: int) -> str:
    try:
        encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError, RecursionError):
        raise HTTPException(422, "Dados de pesquisa invalidos.") from None
    if len(encoded.encode("utf-8")) > max_bytes:
        raise HTTPException(413, "Etapa da pesquisa excede o tamanho permitido.")
    return encoded


def _ml_url(value: Any, *, image: bool = False) -> str:
    raw = _text(value, 4000)
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
        host = (parts.hostname or "").lower()
        allowed = (host == "mercadolivre.com.br" or host.endswith(".mercadolivre.com.br"))
        if image:
            allowed = allowed or host == "mlstatic.com" or host.endswith(".mlstatic.com")
        if not allowed or parts.scheme != "https" or parts.username or parts.password or parts.port not in (None, 443):
            return ""
        return urlunsplit(("https", host, parts.path, parts.query, ""))
    except ValueError:
        return ""


def normalize_scope_category(value: Any) -> dict:
    """Validate the initial category before creating any persistent execution."""
    if not isinstance(value, dict) or set(value) != {"key", "nome", "url"}:
        raise HTTPException(422, "Categoria de pesquisa invalida.")
    limits = {"key": 500, "nome": 400, "url": 4000}
    for field, limit in limits.items():
        raw = value.get(field)
        if not isinstance(raw, str) or not raw.strip() or len(raw) > limit or any(ord(char) < 32 or ord(char) == 127 for char in raw):
            raise HTTPException(422, "Categoria de pesquisa invalida.")
    try:
        source_url = urlsplit(value["url"].strip())
        if source_url.username or source_url.password or source_url.port is not None:
            raise HTTPException(422, "Link de categoria invalido.")
    except ValueError:
        raise HTTPException(422, "Link de categoria invalido.") from None
    url = _ml_url(value["url"])
    if not url:
        raise HTTPException(422, "Link de categoria invalido.")
    parts = urlsplit(url)
    path = unquote(parts.path).lower()
    host = (parts.hostname or "").lower()
    query = parse_qs(parts.query, keep_blank_values=True)
    blocked_seller = any(re.sub(r"[_-]", "", field).lower() in {"seller", "sellerid", "custid", "customerid", "user", "userid"} for field in query)
    blocked_seller = blocked_seller or any(re.search(r"(?:_CustId_|_SellerId_|(?:^|[|,;])(?:seller[_-]?id|cust[_-]?id):)", value, re.I) for values in query.values() for value in values)
    blocked_product = any(re.sub(r"[_-]", "", field).lower() in {"wid", "itemid", "productid", "catalogproductid"} for field in query)
    blocked_product = blocked_product or any(re.search(r"(?:^|[|,;])(?:item_id|catalog_product_id):", value, re.I) for values in query.values() for value in values)
    blocked_path = re.search(r"(?:^|/)(?:p|up|perfil|loja|pagina|stores?|vendedor)(?:/|$)|/MLB-\d+|_CustId_|_SellerId_", path, re.I)
    if blocked_path or blocked_seller or blocked_product:
        raise HTTPException(422, "Selecione uma categoria do Mercado Livre.")
    listing = host in CATEGORY_LISTING_HOSTS and bool(path.strip("/"))
    landing = host in {"mercadolivre.com.br", "www.mercadolivre.com.br"} and bool(re.match(r"/(?:c|categorias)/[^/]+", path))
    if not listing and not landing:
        raise HTTPException(422, "Selecione uma categoria do Mercado Livre.")
    # Credentials and tracking parameters must not become saved scope metadata.
    for field in list(query):
        if re.search(r"(?:token|password|senha|secret|authorization|api[_-]?key|cookie)", field, re.I):
            raise HTTPException(422, "Link de categoria invalido.")
        if re.match(r"(?:tracking|utm_|matt_|position|type|search_layout)", field, re.I):
            query.pop(field)
    normalized_url = urlunsplit(("https", host, parts.path, urlencode(query, doseq=True), ""))
    return {"key": value["key"].strip(), "nome": _text(value["nome"], 400), "url": normalized_url}


def _profile_numeric_ids(value: Any) -> set[str]:
    url = _ml_url(value)
    parts = urlsplit(url)
    ids = set(re.findall(r"_custid_(\d+)", unquote(parts.path), re.I))
    for field, values in parse_qs(parts.query).items():
        if field.casefold() in {"seller_id", "cust_id"}:
            ids.update(value for value in values if value.isdigit())
    return ids


def _profile_keys(value: Any) -> tuple[str, str]:
    url = _ml_url(value)
    if not url or len(_profile_numeric_ids(url)) > 1:
        return "", ""
    parts = urlsplit(url)
    path = unquote(parts.path).rstrip("/").lower()
    page = (
        "page:" + path
        if parts.hostname in {"www.mercadolivre.com.br", "lista.mercadolivre.com.br"}
        and re.fullmatch(r"/pagina/[\w-]+", path, re.ASCII)
        else ""
    )
    # Consolidated seller keys retain their numeric form. Matching also needs
    # the named page when both observations carry the same number.
    # _CustId_ and seller_id prove numeric identity across profile/listing URLs.
    match = re.search(r"_custid_(\d+)", path, re.I)
    query = parse_qs(parts.query)
    customer = (query.get("seller_id") or query.get("cust_id") or [""])[0]
    if match or str(customer).isdigit():
        return "id:" + (match.group(1) if match else str(customer)), page
    if path.startswith("/perfil/") and path != "/perfil":
        return "profile:" + path, ""
    if path.startswith("/loja/") and path != "/loja":
        return "store:" + path, ""
    return page, page


def _canonical_profile(value: Any) -> str:
    return _profile_keys(value)[0]


def _seller_identity(seller: dict) -> tuple[str, str]:
    seller_id = _text(seller.get("id"), 80)
    return (seller_id if seller_id.isdigit() else "", _canonical_profile(seller.get("perfilUrl")))


def _consolidated_seller_identity(seller: dict, job_id: str, seller_key: str) -> str:
    seller_id, profile = _seller_identity(seller)
    if seller_id:
        return "id:" + seller_id
    if profile:
        return profile
    # An unconfirmed name must never merge two different sellers or catalog offers.
    return "unconfirmed:" + job_id + ":" + seller_key


def _matches_identity(seller: dict, seller_id: Any, profile: Any) -> bool:
    expected_url = seller.get("perfilUrl")
    expected_id = _text(seller.get("id"), 80)
    observed_id = _text(seller_id, 80)
    # A matching ID must not hide a contradictory profile (or vice versa).
    expected_ids = _profile_numeric_ids(expected_url)
    observed_ids = _profile_numeric_ids(profile)
    if expected_id.isdigit():
        expected_ids.add(expected_id)
    if observed_id.isdigit():
        observed_ids.add(observed_id)
    if len(expected_ids) > 1 or len(observed_ids) > 1:
        return False
    if expected_ids and observed_ids and expected_ids != observed_ids:
        return False
    expected_profile, expected_page = _profile_keys(expected_url)
    observed_profile, observed_page = _profile_keys(profile)
    if expected_page and observed_page:
        return expected_page == observed_page
    if expected_profile and observed_profile and not expected_profile.startswith("id:") and not observed_profile.startswith("id:") and expected_profile != observed_profile:
        return False
    return bool((expected_ids and observed_ids == expected_ids) or (expected_profile and observed_profile == expected_profile))


def _seller_name(value: Any) -> str:
    if not isinstance(value, str) or any(ord(c) < 32 or ord(c) == 127 for c in value):
        return ""
    name = _text(value, 200)
    folded = "".join(c for c in unicodedata.normalize("NFKD", name.casefold()) if not unicodedata.combining(c))
    if not name or re.fullmatch(r"(?:id:)?[\d\s.,_-]+", folded) or re.match(r"(?:nome pendente|vendedor (?:nao identificado|desconhecido))\b", folded):
        return ""
    if folded in {"loja oficial", "loja", "vendedor", "seller", "todos os produtos", "todos os anuncios", "ver todos os produtos", "ver todos os anuncios", "comprar", "saiba mais"}:
        return ""
    if re.fullmatch(r"(?:ir para|visitar|acessar|ver|conhecer)(?: a| o)? (?:loja(?: oficial)?|perfil(?: do vendedor)?|vendedor)", folded):
        return ""
    return name


def _pending_seller_name(seller: dict) -> str:
    seller_id, _ = _seller_identity(seller)
    return "Nome pendente — vendedor " + (seller_id or "sem ID")


def _ad_search(ad: dict) -> str:
    return " ".join((ad["titulo"], ad["vendedor"], ad["id"])).casefold()


def _publication_seller(key: str, seller: dict, anuncios: list[dict]) -> dict:
    normalized = {
        "key": key, "id": _text(seller.get("id"), 80), "nome": _seller_name(seller.get("nome")),
        "perfilUrl": _ml_url(seller.get("perfilUrl")), "categoria": _text(seller.get("categoria"), 400),
        "seller_name_kind": "store_brand" if seller.get("seller_name_kind") == "store_brand" else "seller",
    }
    if normalized["nome"]:
        normalized["seller_name_source"] = "avant" if seller.get("seller_name_source") == "avant" else "perfil"
    else:
        candidates = {}
        for raw in anuncios:
            sources = (_text(raw.get(field), 100).lower() for field in ("vendasFonte", "media_mensal_fonte"))
            avant = raw.get("seller_name_source") == "avant" or any(source in {"avant", "avant_pro", "avant-pro"} or source.startswith("avantpro") for source in sources)
            name = _seller_name(raw.get("vendedor") or raw.get("sellerName"))
            belongs = _matches_identity(normalized, raw.get("seller_id") or raw.get("vendedor_id") or raw.get("sellerId"), raw.get("seller_perfil_url") or raw.get("vendedorPerfilUrl"))
            proof = raw.get("avant_seller_id") or raw.get("avant_seller_perfil_url")
            if proof and not _matches_identity(normalized, raw.get("avant_seller_id"), raw.get("avant_seller_perfil_url")):
                belongs = False
            if avant and belongs and name and raw.get("seller_confirmed") is not False:
                kind = "store_brand" if raw.get("seller_name_kind") == "store_brand" else "seller"
                candidates[(name.casefold(), kind)] = name
        if len(candidates) == 1:
            (_, kind), name = next(iter(candidates.items()))
            normalized.update(nome=name, seller_name_kind=kind, seller_name_source="avant")
        else:
            normalized["nome"] = _pending_seller_name(normalized)
    return normalized


def _avant_source(value) -> bool:
    source = _text(value, 100).lower()
    return source in {"avant", "avant_pro", "avant-pro"} or source.startswith("avantpro")


@lru_cache(maxsize=1)
def _country_codes() -> frozenset[str]:
    return frozenset(json.loads(Path(__file__).with_name("fornecedor_paises.json").read_text(encoding="utf-8")))


def _international_seller_ids(checkpoint: dict) -> set[str]:
    countries = checkpoint.get("confirmedInternationalSellerCountries")
    if not isinstance(countries, dict):
        return set()
    return {seller_id for seller_id, country in countries.items()
            if re.fullmatch(r"[1-9][0-9]*", seller_id) and isinstance(country, str)
            and country != "BR" and country in _country_codes()}


def _complete_panel_metrics(ad: dict) -> bool:
    if (type(ad.get("avant_metrics_version")) is not int or ad["avant_metrics_version"] != 3
            or not _text(ad.get("data_criacao"), 80) or not _avant_source(ad.get("dataCriacaoFonte"))
            or _number(ad.get("media_vendas_mensal")) is None
            or not _avant_source(ad.get("media_mensal_fonte") or ad.get("media_vendas_mensal_fonte"))):
        return False
    if ad.get("vendas") is None:
        return bool(re.match(r"^\+\s*\d", _text(ad.get("vendas_limite_inferior"), 160)))
    return _number(ad["vendas"]) is not None and _avant_source(ad.get("vendasFonte"))


def _normalize_ad(raw: dict, seller: dict, original_index: int) -> tuple[str, dict]:
    item_id = _text(raw.get("id") or raw.get("mlb"), 100).upper().replace("-", "")
    raw_url = raw.get("url") or raw.get("permalink") or raw.get("link")
    url = _ml_url(raw_url)
    parts = urlsplit(url)
    query = {}
    fragment = urlsplit(_text(raw_url, 4000)).fragment if url else ""
    for source in (parts.query, fragment):
        for field, values in parse_qs(source, keep_blank_values=True).items():
            query.setdefault(field.casefold(), []).extend(values)
    catalog_match = re.search(r"/p/(MLB\d+)(?:/|$)", parts.path, re.I)
    if catalog_match and item_id == catalog_match.group(1).upper():
        item_id = ""
    if not re.fullmatch(r"MLB\d+", item_id):
        item_id = ""
        for field in ("wid", "item_id"):
            candidate = str((query.get(field) or [""])[0]).upper().replace("-", "")
            if re.fullmatch(r"MLB\d+", candidate):
                item_id = candidate
                break
        if not item_id:
            pdp = str((query.get("pdp_filters") or [""])[0])
            match = re.search(r"(?:^|[|,;])item_id:(MLB-?\d+)(?:$|[|,;])", pdp, re.I)
            if match:
                item_id = match.group(1).upper().replace("-", "")
        if not item_id and not catalog_match:
            match = re.search(r"(?:^|/)MLB-(\d+)(?:-|/|$)", parts.path, re.I)
            item_id = "MLB" + match.group(1) if match else ""
    if not item_id and not url:
        raise HTTPException(422, "Anuncio sem identificador ou link valido do Mercado Livre.")
    key = "id:" + item_id if item_id else "url:" + url
    source = _text(raw.get("vendasFonte"), 100).lower()
    monthly_source = _text(raw.get("media_mensal_fonte") or raw.get("media_vendas_mensal_fonte"), 100).lower()
    sales = _number(raw.get("vendas"))
    monthly = _number(raw.get("media_vendas_mensal"))
    belongs = _matches_identity(
        seller, raw.get("seller_id") or raw.get("vendedor_id") or raw.get("sellerId"),
        raw.get("seller_perfil_url") or raw.get("vendedorPerfilUrl"),
    )
    catalog = bool(catalog_match or raw.get("catalogo") or raw.get("catalog_listing") or raw.get("vendas_agregadas_catalogo"))
    catalog_identified = _matches_identity(
        seller, raw.get("avant_seller_id"), raw.get("avant_seller_perfil_url"),
    )
    avant_identity_present = bool(_text(raw.get("avant_seller_id"), 80) or _text(raw.get("avant_seller_perfil_url"), 4000))
    avant_identity_matches = not avant_identity_present or catalog_identified
    sales_avant = _avant_source(source)
    monthly_avant = _avant_source(monthly_source)
    avant = sales_avant or monthly_avant
    current_panel = type(raw.get("avant_metrics_version")) is int and raw["avant_metrics_version"] == 3
    url_ids = [*query.get("wid", []), *query.get("item_id", [])]
    url_sellers = [*query.get("seller_id", []), *query.get("cust_id", [])]
    for filters in query.get("pdp_filters", []):
        for field in re.split(r"[|,;]", filters):
            name, _, value = field.partition(":")
            if name.casefold() == "item_id":
                url_ids.append(value)
            elif name.casefold() == "seller_id":
                url_sellers.append(value)
    direct = re.search(r"(?:^|/)MLB-(\d+)(?:-|/|$)", parts.path, re.I)
    if direct:
        url_ids.append("MLB" + direct.group(1))
    product = catalog_match or re.search(r"/up/(MLBU?\d+)(?:/|$)", parts.path, re.I)
    detail_matches = bool(item_id and (direct or product) and not (product and product.group(1).upper() == item_id)
                          and all(value.upper().replace("-", "") == item_id for value in url_ids))
    seller_matches = (belongs and raw.get("seller_confirmed") is not False
                      and all(_matches_identity(seller, value, "") for value in url_sellers))
    catalog_proof = not catalog or (catalog_identified and re.search(r"an[úu]ncio|item", _text(raw.get("vendas_rotulo")), re.I))
    detail_observed = bool(raw.get("avant_detail_observed") is True and detail_matches and seller_matches and avant_identity_matches and catalog_proof)
    dated = _text(raw.get("data_criacao"), 80)
    detail_ready = detail_observed and _complete_panel_metrics(raw)
    reasons = []
    if not seller_matches:
        reasons.append("Identidade do vendedor do anuncio nao confirmada.")
    elif not avant_identity_matches:
        reasons.append("Identidade do vendedor nas metricas do Avant Pro divergente.")
    elif not catalog_proof:
        reasons.append("Vendas de catalogo sem identificacao especifica do vendedor.")
    if not detail_ready:
        reasons.append("Aguardando confirmacao das metricas do Avant Pro na pagina do proprio anuncio.")
    if not avant:
        reasons.append("Metricas do Avant Pro indisponiveis.")
    else:
        if sales is None:
            reasons.append("Quantidade de vendas do Avant Pro indisponivel.")
        elif not sales_avant:
            reasons.append("Fonte da quantidade de vendas do Avant Pro nao confirmada.")
        if monthly is None:
            reasons.append("Media mensal do Avant Pro indisponivel; aguardando ritmo mensal ou vendas com data de criacao.")
    # Both metrics must be present; a monthly-only observation remains pending.
    # Keep the seller/catalog checks independent from missing metrics so the UI
    # explains every blocking condition rather than masking partial collection.
    rankable = not reasons and raw.get("rankable") is not False
    observed_reason = _text(raw.get("erro"), 600)
    if not rankable and observed_reason and observed_reason not in " ".join(reasons):
        reasons.append(observed_reason)
    reason = _text(" ".join(reasons), 600)
    if not rankable and not reason:
        reason = "Metricas insuficientes do Avant Pro."
    ad = {
        "id": item_id, "url": url, "titulo": _text(raw.get("titulo")),
        "imagem": _ml_url(raw.get("imagem"), image=True), "preco": _number(raw.get("preco")),
        "vendedor": seller["nome"], "seller_key": seller["key"],
        "categoria": _text(raw.get("categoria") or seller.get("categoria"), 400),
        "vendas": sales, "vendasFonte": source, "data_criacao": dated,
        "media_mensal_fonte": monthly_source,
        "media_vendas_mensal": monthly, "rankable": rankable,
        "status": "ranked" if rankable else "pending", "erro": "" if rankable else reason,
        "posicao": _integer(raw.get("posicao"), original_index + 1),
        "seller_id": _text(raw.get("seller_id") or raw.get("vendedor_id") or raw.get("sellerId"), 80),
        "seller_perfil_url": _ml_url(raw.get("seller_perfil_url") or raw.get("vendedorPerfilUrl")),
        "catalogo": catalog, "avant_seller_id": _text(raw.get("avant_seller_id"), 80),
        "avant_seller_perfil_url": _ml_url(raw.get("avant_seller_perfil_url")),
    }
    for field in AVANT_DISPLAY_FIELDS:
        if isinstance(raw.get(field), str) and raw[field].strip():
            ad[field] = _text(raw[field], 160)
    estimated = _number(raw.get("vendas_estimadas"))
    if estimated is not None:
        ad["vendas_estimadas"] = estimated
    panel_evidence = (detail_observed or estimated is not None or ad.get("vendas_exibicao")
                      or ad.get("vendas_limite_inferior") or ad.get("media_vendas_mensal_exibicao")
                      or ad["data_criacao"] and ad.get("dataCriacaoFonte", "").lower().startswith("avant"))
    if (current_panel
            and monthly_source != "calculado_vendas_dias_avantpro" and (not rankable or monthly_avant) and panel_evidence):
        ad["avant_metrics_version"] = 3
        if detail_observed:
            ad["avant_detail_observed"] = True
    return key, ad


def _ranking_key(ad: dict) -> str:
    return json.dumps([
        int(ad["rankable"]), ad["media_vendas_mensal"], ad["vendas"],
        ad["posicao"] or 9999, ad["ordem_coleta"],
    ], separators=(",", ":"))


def _ranking_compare(left: str, right: str, decode=json.loads) -> int:
    """Mirror the Favoritos comparator, including its monthly tolerance."""
    a, b = decode(left), decode(right)
    if a[0] != b[0]:
        return -1 if a[0] > b[0] else 1
    monthly_a, monthly_b = (a[1] if a[1] is not None else -1), (b[1] if b[1] is not None else -1)
    if abs(monthly_a - monthly_b) > 0.0001:
        return -1 if monthly_a > monthly_b else 1
    sales_a, sales_b = (a[2] if a[2] is not None else -1), (b[2] if b[2] is not None else -1)
    if sales_a != sales_b:
        return -1 if sales_a > sales_b else 1
    for index in (3, 4):
        if a[index] != b[index]:
            return -1 if a[index] < b[index] else 1
    return 0


class PesquisaMercadoStore:
    def __init__(self, info_root: str | Path):
        self.info_root = Path(info_root).resolve()
        self._schema_lock = threading.Lock()
        self._initialized: set[str] = set()

    def _owner(self, client_id: str, username: str) -> tuple[str, str]:
        tenant = str(client_id or "").strip()
        user = str(username or "").strip().lower()
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", tenant):
            raise HTTPException(401, "Cliente autenticado invalido.")
        if not user or len(user) > 256 or any(ord(c) < 32 for c in user):
            raise HTTPException(401, "Identidade autenticada indisponivel.")
        return tenant, user

    def _path(self, tenant: str) -> Path:
        directory = self.info_root / tenant
        directory.mkdir(parents=True, exist_ok=True)
        if directory.resolve() != directory:
            try:
                directory = Path(resolver_alias_tenant_registrado(self.info_root, tenant))
            except CadastroTenantTrustErro:
                raise HTTPException(503, "Diretorio de pesquisa indisponivel.") from None
        path = directory / "pesquisa_mercado.db"
        if path.is_symlink() or path.resolve().parent != directory.resolve():
            raise HTTPException(503, "Banco de pesquisa indisponivel.")
        return path

    def _connect(self, tenant: str) -> sqlite3.Connection:
        path = self._path(tenant)
        conn = sqlite3.connect(str(path), timeout=15, isolation_level=None)
        conn.row_factory = sqlite3.Row
        decode_rank = lru_cache(maxsize=8192)(json.loads)
        conn.create_collation("PM_RANKING", lambda left, right: _ranking_compare(left, right, decode_rank))
        conn.create_function("PM_VALID_NAME", 1, lambda value: bool(_seller_name(value)), deterministic=True)
        conn.create_function("PM_FOLD", 1, lambda value: str(value or "").casefold(), deterministic=True)
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=15000")
        with self._schema_lock:
            if str(path) not in self._initialized:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.executescript("""
                    CREATE TABLE IF NOT EXISTS pm_jobs (
                        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, username TEXT NOT NULL,
                        status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
                        checkpoint TEXT NOT NULL DEFAULT '{}', counters TEXT NOT NULL DEFAULT '{}',
                        message TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                        next_order INTEGER NOT NULL DEFAULT 1
                    );
                    CREATE INDEX IF NOT EXISTS pm_jobs_owner ON pm_jobs(tenant,username,created_at DESC);
                    CREATE UNIQUE INDEX IF NOT EXISTS pm_jobs_one_active ON pm_jobs(tenant,username)
                        WHERE status IN ('running','paused','waiting_login');
                    CREATE TABLE IF NOT EXISTS pm_sellers (
                        job_id TEXT NOT NULL REFERENCES pm_jobs(id) ON DELETE CASCADE,
                        seller_key TEXT NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL,
                        PRIMARY KEY(job_id,seller_key)
                    );
                    CREATE TABLE IF NOT EXISTS pm_ads (
                        job_id TEXT NOT NULL, seller_key TEXT NOT NULL, ad_key TEXT NOT NULL,
                        payload TEXT NOT NULL, category TEXT NOT NULL, search_text TEXT NOT NULL,
                        rankable INTEGER NOT NULL, monthly REAL, sales REAL, original_position INTEGER NOT NULL,
                        collection_order INTEGER NOT NULL, ranking_key TEXT NOT NULL,
                        PRIMARY KEY(job_id,seller_key,ad_key),
                        FOREIGN KEY(job_id,seller_key) REFERENCES pm_sellers(job_id,seller_key) ON DELETE CASCADE
                    );
                    CREATE INDEX IF NOT EXISTS pm_ads_seller ON pm_ads(job_id,seller_key);
                    CREATE INDEX IF NOT EXISTS pm_ads_category ON pm_ads(job_id,category);
                    CREATE INDEX IF NOT EXISTS pm_ads_pending ON pm_ads(job_id,rankable);
                    CREATE TABLE IF NOT EXISTS pm_discovery (
                        job_id TEXT NOT NULL REFERENCES pm_jobs(id) ON DELETE CASCADE,
                        seed_key TEXT NOT NULL, category_key TEXT NOT NULL,
                        status TEXT NOT NULL, item_id TEXT NOT NULL, url TEXT NOT NULL,
                        PRIMARY KEY(job_id,seed_key)
                    );
                    CREATE INDEX IF NOT EXISTS pm_discovery_status ON pm_discovery(job_id,status);
                """)
                columns = {row[1] for row in conn.execute("PRAGMA table_info(pm_ads)")}
                if "ranking_key" not in columns:
                    conn.execute("ALTER TABLE pm_ads ADD COLUMN ranking_key TEXT NOT NULL DEFAULT ''")
                    for row in conn.execute("SELECT job_id,seller_key,ad_key,payload FROM pm_ads").fetchall():
                        conn.execute("UPDATE pm_ads SET ranking_key=? WHERE job_id=? AND seller_key=? AND ad_key=?", (_ranking_key(json.loads(row["payload"])), row["job_id"], row["seller_key"], row["ad_key"]))
                try:
                    self._migrate_history(conn)
                except Exception:
                    conn.close()
                    raise
                self._initialized.add(str(path))
        return conn

    @staticmethod
    def _migrate_history(conn):
        """Project small metadata without inventing an observation time for old data."""
        conn.execute("BEGIN IMMEDIATE")
        try:
            job_columns = {row[1] for row in conn.execute("PRAGMA table_info(pm_jobs)")}
            if "generation" not in job_columns:
                conn.execute("ALTER TABLE pm_jobs ADD COLUMN generation INTEGER NOT NULL DEFAULT 0")
            for name in ("scope_key", "scope_name", "scope_url", "scope_search"):
                if name not in job_columns:
                    conn.execute(f"ALTER TABLE pm_jobs ADD COLUMN {name} TEXT NOT NULL DEFAULT ''")
            if "scope_key" not in job_columns:
                cursor = conn.execute("SELECT id,json_extract(checkpoint,'$.scope.category.key') AS scope_key,json_extract(checkpoint,'$.scope.category.nome') AS scope_name,json_extract(checkpoint,'$.scope.category.url') AS scope_url FROM pm_jobs WHERE json_valid(checkpoint)")
                while rows := cursor.fetchmany(100):
                    for row in rows:
                        name = _text(row["scope_name"], 400)
                        conn.execute("UPDATE pm_jobs SET scope_key=?,scope_name=?,scope_url=?,scope_search=? WHERE id=?", (_text(row["scope_key"], 500), name, _ml_url(row["scope_url"]), name.casefold(), row["id"]))
            seller_columns = {row[1] for row in conn.execute("PRAGMA table_info(pm_sellers)")}
            for name, definition in (("observed_at", "TEXT"), ("publication_sequence", "INTEGER NOT NULL DEFAULT 0"), ("seller_identity", "TEXT NOT NULL DEFAULT ''"), ("collection_complete", "INTEGER NOT NULL DEFAULT 1")):
                if name not in seller_columns:
                    conn.execute(f"ALTER TABLE pm_sellers ADD COLUMN {name} {definition}")
            ad_columns = {column[1] for column in conn.execute("PRAGMA table_info(pm_ads)")}
            if "published_individually" not in ad_columns:
                conn.execute("ALTER TABLE pm_ads ADD COLUMN published_individually INTEGER NOT NULL DEFAULT 0")
            conn.execute("""CREATE INDEX IF NOT EXISTS pm_ads_individual_ranking ON pm_ads(job_id,ad_key)
                WHERE published_individually=1 AND rankable=1""")
            if "observed_at" not in ad_columns:
                conn.execute("ALTER TABLE pm_ads ADD COLUMN observed_at TEXT")
                conn.execute("ALTER TABLE pm_ads ADD COLUMN publication_sequence INTEGER NOT NULL DEFAULT 0")
                # Historic batches shared one observation time, including NULL for undated legacy rows.
                conn.execute("""UPDATE pm_ads SET (observed_at,publication_sequence)=(
                    SELECT s.observed_at,s.publication_sequence FROM pm_sellers s
                    WHERE s.job_id=pm_ads.job_id AND s.seller_key=pm_ads.seller_key)""")
            if "seller_identity" not in seller_columns:
                cursor = conn.execute("SELECT job_id,seller_key,payload FROM pm_sellers")
                while rows := cursor.fetchmany(100):
                    for row in rows:
                        identity = _consolidated_seller_identity(json.loads(row["payload"]), row["job_id"], row["seller_key"])
                        conn.execute("UPDATE pm_sellers SET seller_identity=? WHERE job_id=? AND seller_key=?", (identity, row["job_id"], row["seller_key"]))
            conn.execute("CREATE TABLE IF NOT EXISTS pm_owner_revisions (tenant TEXT NOT NULL,username TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(tenant,username))")
            conn.execute("INSERT OR IGNORE INTO pm_owner_revisions SELECT tenant,username,SUM(revision) FROM pm_jobs GROUP BY tenant,username")
            conn.execute("CREATE TABLE IF NOT EXISTS pm_sequences (name TEXT PRIMARY KEY,value INTEGER NOT NULL)")
            conn.execute("INSERT OR IGNORE INTO pm_sequences VALUES('publication',0)")
            conn.execute("CREATE INDEX IF NOT EXISTS pm_jobs_history ON pm_jobs(tenant,username,created_at DESC,id DESC)")
            conn.execute("CREATE INDEX IF NOT EXISTS pm_jobs_scope ON pm_jobs(tenant,username,scope_key,created_at DESC,id DESC)")
            conn.execute("CREATE INDEX IF NOT EXISTS pm_sellers_identity ON pm_sellers(seller_identity,observed_at DESC,publication_sequence DESC)")
            ranking_index = conn.execute("PRAGMA index_xinfo(pm_ads_shared_ranking)").fetchall()
            if any(str(column["coll"]).upper() == "PM_RANKING" for column in ranking_index):
                conn.execute("DROP INDEX pm_ads_shared_ranking")
            # The displayed monthly tolerance is pairwise: it cannot order a
            # persistent B-tree when three nearly equal values form a cycle.
            conn.execute("CREATE INDEX IF NOT EXISTS pm_ads_shared_ranking ON pm_ads(job_id,rankable DESC,collection_order)")
            if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pm_ad_detail_reviews'").fetchone():
                PesquisaMercadoStore._migrate_detail_reviews(conn)
            conn.commit()
        except Exception:
            conn.rollback()
            raise

    @staticmethod
    def _migrate_detail_reviews(conn):
        conn.execute("""CREATE TABLE pm_ad_detail_reviews (
            job_id TEXT NOT NULL, seller_key TEXT NOT NULL, ad_key TEXT NOT NULL,
            PRIMARY KEY(job_id,seller_key,ad_key),
            FOREIGN KEY(job_id,seller_key,ad_key) REFERENCES pm_ads ON DELETE CASCADE)""")
        conn.execute("DROP INDEX IF EXISTS pm_ads_legacy_avant")
        # Materialize one saved seller page before changing its ranking index.
        for saved in conn.execute("SELECT job_id,seller_key,payload FROM pm_sellers"):
            owner = (saved["job_id"], saved["seller_key"])
            seller = json.loads(saved["payload"])
            rows = conn.execute("SELECT ad_key,payload FROM pm_ads WHERE job_id=? AND seller_key=? AND rankable=1", owner).fetchall()
            for row in rows:
                ad = json.loads(row["payload"])
                _, checked = _normalize_ad(ad, seller, 0)
                if checked["rankable"]:
                    continue
                ad.update(rankable=False, status="pending", erro=checked["erro"])
                key = (*owner, row["ad_key"])
                conn.execute("UPDATE pm_ads SET payload=?,rankable=0,ranking_key=? WHERE job_id=? AND seller_key=? AND ad_key=?",
                             (_json(ad, 30000), _ranking_key(ad), *key))
                conn.execute("INSERT INTO pm_ad_detail_reviews VALUES(?,?,?)", key)
        conn.execute("""UPDATE pm_sellers SET digest='' WHERE (job_id,seller_key) IN
            (SELECT job_id,seller_key FROM pm_ad_detail_reviews)""")
        for row in conn.execute("SELECT id,tenant,username,counters,checkpoint FROM pm_jobs WHERE id IN (SELECT job_id FROM pm_ad_detail_reviews)"):
            counters, checkpoint = json.loads(row["counters"]), json.loads(row["checkpoint"])
            counters["pending"] = PesquisaMercadoStore._pending(conn, row["id"])
            checkpoint["salesRecoveryPending"] = True
            checkpoint.pop("salesRecoverySellerKeys", None)
            conn.execute("UPDATE pm_jobs SET counters=?,checkpoint=?,revision=revision+1 WHERE id=?",
                         (_json(counters, 1024), _json(checkpoint, MAX_CHECKPOINT_BYTES), row["id"]))
            PesquisaMercadoStore._bump_owner_revision(conn, row["tenant"], row["username"])

    @staticmethod
    def _bump_owner_revision(conn, tenant: str, user: str):
        conn.execute("INSERT INTO pm_owner_revisions VALUES(?,?,1) ON CONFLICT(tenant,username) DO UPDATE SET revision=revision+1", (tenant, user))

    @staticmethod
    def _owner_revision(conn, tenant: str, user: str, expected=None) -> int:
        row = conn.execute("SELECT revision FROM pm_owner_revisions WHERE tenant=? AND username=?", (tenant, user)).fetchone()
        revision = row[0] if row else 0
        if expected is not None and expected != revision:
            raise HTTPException(409, {"code": "research_revision_changed", "message": "As pesquisas foram atualizadas. Atualize a consulta.", "owner_revision": revision})
        return revision

    @contextmanager
    def _connection(self, tenant: str, write: bool = False):
        conn = None
        try:
            conn = self._connect(tenant)
            conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield conn
            conn.commit()
        except sqlite3.Error:
            if conn is not None:
                conn.rollback()
            raise HTTPException(503, "Persistencia da pesquisa temporariamente indisponivel.") from None
        except Exception:
            if conn is not None:
                conn.rollback()
            raise
        finally:
            if conn is not None:
                conn.close()

    @staticmethod
    def _job(conn, job_id: str, tenant: str, user: str):
        row = conn.execute(f"SELECT *,{JOB_LEGACY_METRICS} FROM pm_jobs WHERE id=? AND tenant=? AND username=?", (job_id, tenant, user)).fetchone()
        if row is None:
            raise HTTPException(404, "Pesquisa nao encontrada.")
        return row

    @staticmethod
    def _public(row) -> dict:
        result = {
            "id": row["id"], "status": row["status"], "revision": row["revision"],
            "checkpoint": json.loads(row["checkpoint"]), "counters": json.loads(row["counters"]),
            "message": row["message"], "created_at": row["created_at"], "updated_at": row["updated_at"],
            "legacyAvantMetricsPending": bool(row["legacy_avant"]),
        }
        if row["generation"]:
            result["generation"] = row["generation"]
        return result

    @staticmethod
    def _check_generation(row, generation):
        current = row["generation"]
        if generation is not None and (isinstance(generation, bool) or not isinstance(generation, int) or not 0 <= generation <= 2**53 - 1):
            raise HTTPException(422, "Geracao de pesquisa invalida.")
        if (current and generation != current) or (not current and generation not in (None, 0)):
            raise HTTPException(409, "Esta tentativa da pesquisa foi substituida. Atualize a consulta.")

    @staticmethod
    def _recovery_categories(checkpoint):
        """Resolve old generic warnings against the frozen queue, never a new scope."""
        if not isinstance(checkpoint.get("categories", []), list) or not isinstance(checkpoint.get("incompleteCategories", []), list):
            raise HTTPException(409, "A fila preservada desta pesquisa esta indisponivel. Inicie uma nova pesquisa nesse escopo.")
        records, ambiguous = {}, set()
        for raw in checkpoint.get("categories") or []:
            if not isinstance(raw, dict):
                continue
            try:
                category = normalize_scope_category({field: raw.get(field) for field in ("key", "nome", "url")})
            except HTTPException:
                continue
            previous = records.get(category["key"])
            if previous is not None and previous != category:
                ambiguous.add(category["key"])
            records[category["key"]] = category
        names = {}
        for category in records.values():
            names.setdefault(category["nome"].casefold(), []).append(category["key"])
        keys = []
        for pending in checkpoint.get("incompleteCategories") or []:
            key = pending.get("key") if isinstance(pending, dict) else None
            if not key:
                name = _text(pending.get("nome") or pending.get("categoria"), 400) if isinstance(pending, dict) else _text(pending, 400)
                matches = names.get(name.casefold(), [])
                key = matches[0] if len(matches) == 1 else None
            if not isinstance(key, str) or not key or key not in records or key in ambiguous:
                raise HTTPException(409, "O historico nao identifica uma categoria pendente com seguranca. Inicie uma nova pesquisa nesse escopo.")
            if key not in keys:
                keys.append(key)
        return keys

    def recover_incomplete(self, job_id: str, client_id: str, username: str, *, expected_revision: int) -> dict:
        tenant, user = self._owner(client_id, username)
        if isinstance(expected_revision, bool) or not isinstance(expected_revision, int) or not 0 <= expected_revision <= 2**53 - 1:
            raise HTTPException(422, "Revisao de pesquisa invalida.")
        with self._connection(tenant, write=True) as conn:
            row = self._job(conn, job_id, tenant, user)
            if row["revision"] != expected_revision:
                raise HTTPException(409, "A pesquisa foi atualizada. Atualize a consulta antes de reprocessar.")
            legacy = bool(row["legacy_avant"])
            if row["status"] not in {"completed_partial", "failed"} and not (legacy and row["status"] in {"completed", "cancelled"}):
                raise HTTPException(409, "Somente uma pesquisa encerrada com pendencias pode ser reprocessada.")
            other = conn.execute("SELECT id FROM pm_jobs WHERE tenant=? AND username=? AND status IN ('running','paused','waiting_login') AND id<>?", (tenant, user, job_id)).fetchone()
            if other is not None:
                raise HTTPException(409, "Outra pesquisa ja esta ativa para este usuario.")
            checkpoint = json.loads(row["checkpoint"])
            only_metrics = row["status"] == "cancelled" or checkpoint.get("legacyAvantMetricsOnly") is True
            keys = [] if only_metrics else self._recovery_categories(checkpoint)
            if not keys and not legacy and not checkpoint.get("salesRecoveryPending"):
                raise HTTPException(409, "Esta pesquisa nao possui categorias ou dados pendentes para reprocessar.")
            generation = row["generation"] + 1
            checkpoint["recovery"] = {"version": 1, "generation": generation, "categoryKeys": keys, "index": 0}
            if legacy:
                checkpoint["legacyAvantMetricsPending"] = True
                checkpoint["salesRecoveryPending"] = True
                checkpoint.pop("salesRecoverySellerKeys", None)
            else:
                checkpoint.pop("legacyAvantMetricsPending", None)
            if only_metrics:
                checkpoint["legacyAvantMetricsOnly"] = True
            else:
                checkpoint.pop("legacyAvantMetricsOnly", None)
            detail = "Preparando a releitura das metricas do Avant Pro." if legacy else "Preparando a recuperacao das categorias pendentes."
            checkpoint["progress"] = {"phase": "preparing", "detail": detail, "warning": ""}
            conn.execute("UPDATE pm_jobs SET status='running',generation=?,checkpoint=?,message=?,revision=revision+1,updated_at=? WHERE id=?", (generation, _json(checkpoint, MAX_CHECKPOINT_BYTES), checkpoint["progress"]["detail"], _now(), job_id))
            self._bump_owner_revision(conn, tenant, user)
            return self._public(self._job(conn, job_id, tenant, user))

    @staticmethod
    def _pending(conn, job_id: str) -> int:
        ads = conn.execute("SELECT COUNT(*) FROM pm_ads WHERE job_id=? AND rankable=0", (job_id,)).fetchone()[0]
        failures = conn.execute("SELECT COUNT(*) FROM pm_discovery WHERE job_id=? AND status='failed'", (job_id,)).fetchone()[0]
        return ads + failures

    def _publication_counts(self, conn, job_id):
        return {
            "ads": conn.execute("SELECT COUNT(*) FROM pm_ads WHERE job_id=?", (job_id,)).fetchone()[0],
            "pending": self._pending(conn, job_id),
            "sellers": conn.execute("SELECT COUNT(*) FROM pm_sellers WHERE job_id=? AND collection_complete=1", (job_id,)).fetchone()[0],
        }

    def start(self, client_id: str, username: str, category: dict | None = None) -> dict:
        tenant, user = self._owner(client_id, username)
        normalized_category = normalize_scope_category(category) if category is not None else None
        checkpoint = {
            "version": 1, "scope": {"category": normalized_category}, "categories": [normalized_category],
            "categoryIndex": 0, "discoveryInitialized": True, "phase": "categories",
        } if normalized_category is not None else {}
        with self._connection(tenant, write=True) as conn:
            active = conn.execute(f"SELECT *,{JOB_LEGACY_METRICS} FROM pm_jobs WHERE tenant=? AND username=? AND status IN ('running','paused','waiting_login')", (tenant, user)).fetchone()
            if active is not None:
                return self._public(active)
            job_id = uuid.uuid4().hex
            now = _now()
            counters = _json(dict.fromkeys(COUNTER_KEYS, 0), 1024)
            message = f"Preparando pesquisa em {normalized_category['nome']}." if normalized_category else "Preparando pesquisa em todo ML."
            conn.execute("INSERT INTO pm_jobs(id,tenant,username,status,checkpoint,counters,message,created_at,updated_at) VALUES(?,?,?,'running',?,?,?,?,?)", (job_id, tenant, user, _json(checkpoint, MAX_CHECKPOINT_BYTES), counters, message, now, now))
            if normalized_category:
                conn.execute("UPDATE pm_jobs SET scope_key=?,scope_name=?,scope_url=?,scope_search=? WHERE id=?", (normalized_category["key"], normalized_category["nome"], normalized_category["url"], normalized_category["nome"].casefold(), job_id))
            self._bump_owner_revision(conn, tenant, user)
            return self._public(self._job(conn, job_id, tenant, user))

    def latest(self, client_id: str, username: str) -> dict | None:
        tenant, user = self._owner(client_id, username)
        with self._connection(tenant) as conn:
            row = conn.execute(f"SELECT *,{JOB_LEGACY_METRICS} FROM pm_jobs WHERE tenant=? AND username=? ORDER BY created_at DESC,rowid DESC LIMIT 1", (tenant, user)).fetchone()
            return self._public(row) if row else None

    def get(self, job_id: str, client_id: str, username: str) -> dict:
        tenant, user = self._owner(client_id, username)
        with self._connection(tenant) as conn:
            return self._public(self._job(conn, job_id, tenant, user))

    def diagnostic(self, job_id: str, client_id: str, username: str) -> dict:
        tenant, user = self._owner(client_id, username)
        with self._connection(tenant) as conn:
            row = self._job(conn, job_id, tenant, user)
            checkpoint = json.loads(row["checkpoint"])
            tree = checkpoint.get("officialTaxonomy")
            ancestry = tree.get("ancestry") if isinstance(tree, dict) else None
            scope = checkpoint.get("scope")
            if not isinstance(ancestry, list) or not ancestry:
                ancestry = [scope.get("category")] if isinstance(scope, dict) else []
            path = []
            for raw in ancestry[:32]:
                if not isinstance(raw, dict):
                    continue
                try:
                    path.append(normalize_scope_category({field: raw.get(field) for field in ("key", "nome", "url")}))
                except HTTPException:
                    continue
            incomplete = []
            pending = checkpoint.get("incompleteCategories")
            pending = pending if isinstance(pending, list) else []
            dependency_names = {}
            needed = {item["dependency_key"] for item in pending[:1000] if isinstance(item, dict)
                      and isinstance(item.get("dependency_key"), str) and re.fullmatch(r"MLB\d+", item["dependency_key"])
                      and item["dependency_key"] != item.get("key")}
            if needed:
                children = tree.get("children") if isinstance(tree, dict) else None
                for nodes in chain((ancestry,), children.values() if isinstance(children, dict) else ()):
                    if isinstance(nodes, list):
                        for node in nodes:
                            if isinstance(node, dict) and isinstance(node.get("key"), str) and node["key"] in needed:
                                dependency_names[node["key"]] = _text(node.get("nome"), 400)
                    if dependency_names.keys() == needed:
                        break
            for raw in pending[:1000]:
                item = raw if isinstance(raw, dict) else {"nome": raw}
                code = item.get("code")
                if not isinstance(code, str) or code not in DIAGNOSTIC_REASONS:
                    code = "legacy_unknown"
                stage = item.get("stage")
                dependency = item.get("dependency_key")
                dependency = dependency if isinstance(dependency, str) and re.fullmatch(r"MLB\d+", dependency) else ""
                outcome = item.get("discovery_outcome")
                incomplete.append({"key": _text(item.get("key"), 500), "nome": _text(item.get("nome") or item.get("categoria") or item.get("key"), 400),
                                   "code": code, "motivo": DIAGNOSTIC_REASONS[code], "stage": stage if stage in ("category", "navigation", "pagination") else "category",
                                   "dependency_key": dependency, "dependency_name": dependency_names.get(dependency, ""),
                                   "discovery_outcome": outcome if outcome in ("ambiguous", "timeout", "unconfirmed", "candidate") else None})
            recovery = checkpoint.get("recovery")
            progress = None
            if isinstance(recovery, dict) and isinstance(recovery.get("categoryKeys"), list):
                index = recovery.get("index")
                progress = {"generation": row["generation"], "index": index if type(index) is int and 0 <= index <= len(recovery["categoryKeys"]) else 0, "total": len(recovery["categoryKeys"])}
            pause = _category_pause_diagnostic(checkpoint, row["status"], row["message"])
            return {"scopePath": path, "incompleteCategories": incomplete, "incompleteCategoriesTotal": len(pending),
                    **({"marketplaceAccess": pause} if pause else {}),
                    "salesRecoveryPending": bool(checkpoint.get("salesRecoveryPending")), "recovery": progress,
                    "legacyAvantMetricsPending": bool(row["legacy_avant"])}

    def delete(self, job_id: str, client_id: str, username: str) -> dict:
        """Remove a closed research and its observations in one owner-scoped write."""
        tenant, user = self._owner(client_id, username)
        with self._connection(tenant, write=True) as conn:
            job = self._job(conn, job_id, tenant, user)
            if job["status"] not in TERMINAL_STATUSES:
                raise HTTPException(409, "Cancele a pesquisa antes de apagar seu historico.")
            # Also cover legacy schemas accepted by migration without cascade FKs.
            for table in ("pm_ads", "pm_sellers", "pm_discovery"):
                conn.execute(f"DELETE FROM {table} WHERE job_id=?", (job_id,))
            conn.execute("DELETE FROM pm_jobs WHERE id=? AND tenant=? AND username=?", (job_id, tenant, user))
            self._bump_owner_revision(conn, tenant, user)
            return {"deleted": True, "job_id": job_id, "revision": self._owner_revision(conn, tenant, user)}

    def checkpoint(self, job_id: str, client_id: str, username: str, *, checkpoint=None, status=None, counters=None, message=None, generation=None, collect_visible=None) -> dict:
        tenant, user = self._owner(client_id, username)
        if collect_visible is not None and (collect_visible is not True or any(value is not None for value in (checkpoint, status, counters, message))):
            raise HTTPException(422, "Preferencia de navegador invalida.")
        if status is not None and status not in STATUSES:
            raise HTTPException(422, "Estado de pesquisa invalido.")
        if checkpoint is not None and not isinstance(checkpoint, dict):
            raise HTTPException(422, "Checkpoint de pesquisa invalido.")
        discovery = None
        if checkpoint is not None:
            checkpoint = dict(checkpoint)
            event = checkpoint.pop("discoveredSeed", None)
            if event is not None:
                if not isinstance(event, dict) or event.get("status") not in {"consulted", "failed"}:
                    raise HTTPException(422, "Evento de descoberta invalido.")
                seed_key = self._seed_key(event.get("key"))
                discovery = (job_id, seed_key, _text(event.get("category_key"), 500), event["status"], _text(event.get("id"), 100), _ml_url(event.get("url")))
        encoded_checkpoint = _json(checkpoint, MAX_CHECKPOINT_BYTES) if checkpoint is not None else None
        with self._connection(tenant, write=True) as conn:
            row = self._job(conn, job_id, tenant, user)
            self._check_generation(row, generation)
            if collect_visible is True:
                saved = json.loads(row["checkpoint"])
                if row["status"] not in {"cancelled", "completed"} and saved.get("collectVisible") is not True:
                    saved["collectVisible"] = True
                    conn.execute("UPDATE pm_jobs SET checkpoint=?,revision=revision+1,updated_at=? WHERE id=?",
                                 (_json(saved, MAX_CHECKPOINT_BYTES), _now(), job_id))
                    self._bump_owner_revision(conn, tenant, user)
                    row = self._job(conn, job_id, tenant, user)
                return self._public(row)
            # Cancellation is terminal even if an in-flight collector writes late.
            if row["status"] == "cancelled":
                return self._public(row)
            if row["status"] == "failed" and status == "running":
                other = conn.execute("SELECT id FROM pm_jobs WHERE tenant=? AND username=? AND status IN ('running','paused','waiting_login') AND id<>?", (tenant, user, job_id)).fetchone()
                if other is not None:
                    raise HTTPException(409, "Outra pesquisa ja esta ativa para este usuario.")
            elif row["status"] in TERMINAL_STATUSES:
                if status is None or status == row["status"]:
                    return self._public(row)
                raise HTTPException(409, "Pesquisa encerrada. Inicie uma nova execucao.")
            if checkpoint is not None:
                previous_checkpoint = json.loads(row["checkpoint"])
                if previous_checkpoint.get("collectVisible") is True:
                    checkpoint["collectVisible"] = True
                else:
                    checkpoint.pop("collectVisible", None)
                if previous_checkpoint.get("legacyAvantMetricsOnly"):
                    checkpoint["legacyAvantMetricsOnly"] = True
                else:
                    checkpoint.pop("legacyAvantMetricsOnly", None)
                if row["generation"]:
                    recovery = checkpoint.get("recovery")
                    previous_recovery = previous_checkpoint.get("recovery") or {}
                    if not isinstance(recovery, dict) or type(recovery.get("generation")) is not int or recovery.get("generation") != row["generation"] or type(recovery.get("version")) is not int or recovery.get("version") != 1 or recovery.get("categoryKeys") != previous_recovery.get("categoryKeys"):
                        raise HTTPException(422, "A fila de recuperacao da pesquisa nao pode ser alterada.")
                    index = recovery.get("index")
                    if isinstance(index, bool) or not isinstance(index, int) or not 0 <= index <= len(recovery["categoryKeys"]):
                        raise HTTPException(422, "Cursor de recuperacao invalido.")
                original_scope = previous_checkpoint.get("scope")
                if "scope" in checkpoint and checkpoint["scope"] != original_scope:
                    raise HTTPException(422, "O escopo da pesquisa nao pode ser alterado.")
                if original_scope is not None:
                    checkpoint["scope"] = original_scope
                else:
                    checkpoint.pop("scope", None)
                encoded_checkpoint = _json(checkpoint, MAX_CHECKPOINT_BYTES)
            next_counters = json.loads(row["counters"])
            if counters is not None:
                if not isinstance(counters, dict) or set(counters) - set(COUNTER_KEYS):
                    raise HTTPException(422, "Contadores de pesquisa invalidos.")
                for key, value in counters.items():
                    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 2**53 - 1:
                        raise HTTPException(422, "Contadores de pesquisa invalidos.")
                    # Publication counts are authoritative SQLite counts.
                    if key in {"categories", "pages"}:
                        next_counters[key] = value
            next_status = status or row["status"]
            if (next_status in {"completed", "completed_partial"} and row["generation"]
                    and json.loads(row["checkpoint"]).get("legacyAvantMetricsOnly") is True):
                next_status = "cancelled"
            next_message = _text(message, 600) if message is not None else row["message"]
            next_checkpoint = encoded_checkpoint if encoded_checkpoint is not None else row["checkpoint"]
            if discovery is not None:
                conn.execute("INSERT INTO pm_discovery(job_id,seed_key,category_key,status,item_id,url) VALUES(?,?,?,?,?,?) ON CONFLICT(job_id,seed_key) DO UPDATE SET category_key=excluded.category_key,status=excluded.status,item_id=excluded.item_id,url=excluded.url", discovery)
                next_counters["pending"] = self._pending(conn, job_id)
            if checkpoint is not None and (foreign_ids := _international_seller_ids(checkpoint)):
                # A detail can establish the seller's country after earlier offers were saved.
                sellers = conn.execute("""SELECT seller_key FROM pm_sellers WHERE job_id=?
                    AND seller_identity IN (SELECT 'id:' || value FROM json_each(?))""",
                                       (job_id, json.dumps(sorted(foreign_ids)))).fetchall()
                if sellers:
                    args = (job_id, json.dumps([item["seller_key"] for item in sellers]))
                    # Legacy tables need explicit child deletion in the same transaction.
                    for table in ("pm_ad_detail_reviews", "pm_ads", "pm_sellers"):
                        conn.execute(f"DELETE FROM {table} WHERE job_id=? AND seller_key IN (SELECT value FROM json_each(?))", args)
                    next_counters.update(self._publication_counts(conn, job_id))
            conn.execute("UPDATE pm_jobs SET status=?,checkpoint=?,counters=?,message=?,revision=revision+1,updated_at=? WHERE id=?", (next_status, next_checkpoint, _json(next_counters, 1024), next_message, _now(), job_id))
            self._bump_owner_revision(conn, tenant, user)
            return self._public(self._job(conn, job_id, tenant, user))

    @staticmethod
    def _seed_key(value: Any) -> str:
        if not isinstance(value, str) or not value or len(value) > 4000 or _text(value, 4000) != value:
            raise HTTPException(422, "Identificador de descoberta invalido.")
        if value.lower().startswith("url:") and not _ml_url(value[4:]):
            raise HTTPException(422, "Link de descoberta invalido.")
        return value

    def discovery(self, job_id: str, seed_key: str, client_id: str, username: str, *, include_status=False) -> dict:
        tenant, user = self._owner(client_id, username)
        key = self._seed_key(seed_key)
        with self._connection(tenant) as conn:
            self._job(conn, job_id, tenant, user)
            row = conn.execute("SELECT status FROM pm_discovery WHERE job_id=? AND seed_key=?", (job_id, key)).fetchone()
            result = {"seen": row is not None}
            if include_status:
                result["status"] = row["status"] if row else None
            if re.fullmatch(r"MLB[0-9]+", key) and conn.execute("""SELECT 1 FROM pm_ads WHERE job_id=? AND ad_key=?
                    AND published_individually=1 AND rankable=1 LIMIT 1""", (job_id, "id:" + key)).fetchone():
                result["individual_ranked"] = True
            return result

    def failed_seeds(self, job_id: str, client_id: str, username: str, *, category_key: str, offset=0, limit=100, after_key="") -> dict:
        tenant, user = self._owner(client_id, username)
        if not isinstance(category_key, str) or not category_key or len(category_key) > 500 or isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= 2**53 - 1 or isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
            raise HTTPException(422, "Consulta de descobertas pendentes invalida.")
        if after_key:
            self._seed_key(after_key)
        with self._connection(tenant) as conn:
            row = self._job(conn, job_id, tenant, user)
            recovery = json.loads(row["checkpoint"]).get("recovery") or {}
            if category_key not in recovery.get("categoryKeys", []):
                raise HTTPException(422, "Categoria fora da fila de recuperacao.")
            args = (job_id, category_key)
            total = conn.execute("SELECT COUNT(*) FROM pm_discovery WHERE job_id=? AND category_key=? AND status='failed'", args).fetchone()[0]
            rows = conn.execute("SELECT seed_key AS key,item_id AS id,url,category_key FROM pm_discovery WHERE job_id=? AND category_key=? AND status='failed' AND seed_key>? ORDER BY seed_key LIMIT ? OFFSET ?", (*args, after_key, limit, offset)).fetchall()
            return {"items": [dict(seed) for seed in rows], "total": total, "generation": row["generation"]}

    def publish(self, job_id: str, seller_key: str, client_id: str, username: str, seller: dict, anuncios: list[dict], *, generation=None, individual: bool = False) -> dict:
        tenant, user = self._owner(client_id, username)
        key = _text(seller_key, 500)
        if not key or key != str(seller_key) or str(seller.get("key") or key) != key:
            raise HTTPException(422, "Identificador de vendedor invalido.")
        if individual and len(anuncios) != 1:
            raise HTTPException(422, "A publicacao individual exige um unico anuncio.")
        normalized_seller = _publication_seller(key, seller, anuncios)
        if individual and key.startswith("id:") and not _matches_identity(normalized_seller, key[3:], ""):
            raise HTTPException(422, "A identidade do vendedor diverge da chave do anuncio individual.")
        unique_ads: dict[str, dict] = {}
        for index, raw in enumerate(anuncios):
            ad_key, ad = _normalize_ad(raw, normalized_seller, index)
            if individual and (not ad["rankable"] or not ad.get("avant_detail_observed")):
                raise HTTPException(422, "O anuncio individual exige metricas confirmadas no proprio anuncio.")
            unique_ads.setdefault(ad_key, ad)
        publication = _json({"seller": normalized_seller, "anuncios": list(unique_ads.values())}, MAX_PUBLICATION_BYTES)
        digest = hashlib.sha256(publication.encode("utf-8")).hexdigest()
        with self._connection(tenant, write=True) as conn:
            row = self._job(conn, job_id, tenant, user)
            self._check_generation(row, generation)
            if row["status"] not in ACTIVE_STATUSES:
                raise HTTPException(409, "Pesquisa encerrada. Coleta tardia descartada.")
            identity = _consolidated_seller_identity(normalized_seller, job_id, key)
            if identity.startswith("id:") and identity[3:] in _international_seller_ids(json.loads(row["checkpoint"])):
                raise HTTPException(409, "Vendedor internacional confirmado nesta pesquisa.")
            previous = conn.execute("SELECT digest,payload,collection_complete FROM pm_sellers WHERE job_id=? AND seller_key=?", (job_id, key)).fetchone()
            if not individual and previous is not None and previous["collection_complete"] and previous["digest"] == digest:
                return self._public(row)
            same_identity = False
            if previous is not None:
                previous_seller = json.loads(previous["payload"])
                same_identity = _matches_identity(previous_seller, normalized_seller["id"], normalized_seller["perfilUrl"])
                if not same_identity and (individual or not previous["collection_complete"] or conn.execute(
                        "SELECT 1 FROM pm_ads WHERE job_id=? AND seller_key=? AND published_individually=1 LIMIT 1", (job_id, key)).fetchone()):
                    raise HTTPException(409, "A publicacao individual pertence a outro vendedor.")
                # A late/stale collector must not erase a previously verified name.
                if same_identity and _seller_name(previous_seller.get("nome")) and (not _seller_name(normalized_seller["nome"]) or previous_seller.get("name_updated_at") or (previous_seller.get("seller_name_kind") == "store_brand" and normalized_seller["seller_name_kind"] == "seller")):
                    for field in ("nome", "seller_name_kind", "seller_name_source", "name_updated_at"):
                        if field in previous_seller:
                            normalized_seller[field] = previous_seller[field]
                    for ad in unique_ads.values():
                        ad["vendedor"] = normalized_seller["nome"]
            orders = {}
            kept_verified = False
            pending_reviews = {item[0] for item in conn.execute("SELECT ad_key FROM pm_ad_detail_reviews WHERE job_id=? AND seller_key=?", (job_id, key))}
            query = "SELECT ad_key,collection_order,rankable,payload,published_individually FROM pm_ads WHERE job_id=? AND seller_key=?"
            params = (job_id, key)
            if individual:
                query += " AND ad_key=?"
                params = (*params, next(iter(unique_ads)))
            for item in conn.execute(query, params):
                ad_key = item["ad_key"]
                orders[ad_key] = item["collection_order"]
                if individual and item["published_individually"]:
                    saved = json.loads(item["payload"])
                    saved.pop("ordem_coleta", None)
                    saved.pop("posicao_original", None)
                    if saved == unique_ads[ad_key] and previous_seller == normalized_seller:
                        return self._public(row)
                if item["rankable"] and ad_key in unique_ads and not unique_ads[ad_key]["rankable"] and same_identity:
                    retained = json.loads(item["payload"])
                    retained.pop("ordem_coleta", None)
                    retained.pop("posicao_original", None)
                    retained["vendedor"] = normalized_seller["nome"]
                    unique_ads[ad_key] = retained
                    kept_verified = True
            if kept_verified:
                publication = _json({"seller": normalized_seller, "anuncios": list(unique_ads.values())}, MAX_PUBLICATION_BYTES)
                digest = hashlib.sha256(publication.encode("utf-8")).hexdigest()
                if previous["collection_complete"] and previous["digest"] == digest:
                    return self._public(row)
            next_order = row["next_order"]
            conn.execute("UPDATE pm_sequences SET value=value+1 WHERE name='publication'")
            sequence = conn.execute("SELECT value FROM pm_sequences WHERE name='publication'").fetchone()[0]
            observed_at = _now()
            conn.execute("""INSERT INTO pm_sellers(job_id,seller_key,payload,digest,observed_at,publication_sequence,seller_identity,collection_complete)
                VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(job_id,seller_key) DO UPDATE SET payload=excluded.payload,digest=excluded.digest,
                observed_at=excluded.observed_at,publication_sequence=excluded.publication_sequence,seller_identity=excluded.seller_identity,
                collection_complete=MAX(pm_sellers.collection_complete,excluded.collection_complete)""",
                         (job_id, key, _json(normalized_seller, 10000), "" if individual else digest, observed_at, sequence, identity, int(not individual)))
            if not individual:
                conn.execute("DELETE FROM pm_ads WHERE job_id=? AND seller_key=? AND published_individually=0", (job_id, key))
            for ad_key, ad in unique_ads.items():
                order = orders.get(ad_key)
                if order is None:
                    order = next_order
                    next_order += 1
                ad["ordem_coleta"] = order
                ad["posicao_original"] = ad["posicao"]
                search = _ad_search(ad)
                conn.execute("""INSERT INTO pm_ads(job_id,seller_key,ad_key,payload,category,search_text,rankable,monthly,sales,original_position,collection_order,ranking_key,published_individually,observed_at,publication_sequence)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id,seller_key,ad_key) DO UPDATE SET
                    payload=excluded.payload,category=excluded.category,search_text=excluded.search_text,rankable=excluded.rankable,
                    monthly=excluded.monthly,sales=excluded.sales,original_position=excluded.original_position,ranking_key=excluded.ranking_key,
                    published_individually=MAX(pm_ads.published_individually,excluded.published_individually),
                    observed_at=excluded.observed_at,publication_sequence=excluded.publication_sequence""",
                             (job_id, key, ad_key, _json(ad, 30000), ad["categoria"], search, int(ad["rankable"]), ad["media_vendas_mensal"], ad["vendas"], ad["posicao"], order, _ranking_key(ad), int(individual), observed_at, sequence))
                if ad_key in pending_reviews and not (ad.get("avant_detail_observed") and _complete_panel_metrics(ad)):
                    conn.execute("INSERT OR IGNORE INTO pm_ad_detail_reviews VALUES(?,?,?)", (job_id, key, ad_key))
                elif ad_key in pending_reviews:
                    conn.execute("DELETE FROM pm_ad_detail_reviews WHERE job_id=? AND seller_key=? AND ad_key=?", (job_id, key, ad_key))
            counters = json.loads(row["counters"])
            counters.update(self._publication_counts(conn, job_id))
            conn.execute("UPDATE pm_jobs SET counters=?,next_order=?,revision=revision+1,updated_at=? WHERE id=?", (_json(counters, 1024), next_order, _now(), job_id))
            self._bump_owner_revision(conn, tenant, user)
            return self._public(self._job(conn, job_id, tenant, user))

    def update_names(self, job_id: str, client_id: str, username: str, updates: list[dict]) -> dict:
        """Enrich names only, under the same write lock as seller publications."""
        tenant, user = self._owner(client_id, username)
        required = {"seller_key", "nome", "seller_id", "seller_perfil_url", "seller_name_kind", "source"}
        if not isinstance(updates, list) or not 1 <= len(updates) <= 100:
            raise HTTPException(422, "Lote de nomes invalido.")
        keys = set()
        for update in updates:
            if not isinstance(update, dict) or set(update) != required or any(not isinstance(value, str) for value in update.values()):
                raise HTTPException(422, "Atualizacao de nome invalida.")
            if not _seller_name(update["nome"]) or len(update["nome"]) > 200 or update["seller_name_kind"] not in {"seller", "store_brand"} or update["source"] not in {"perfil", "avant"}:
                raise HTTPException(422, "Nome ou origem do vendedor invalido.")
            key = update["seller_key"]
            if not key or _text(key, 500) != key or key in keys or len(update["seller_id"]) > 80 or len(update["seller_perfil_url"]) > 4000:
                raise HTTPException(422, "Identificador de vendedor invalido.")
            if update["seller_id"] and not update["seller_id"].isdigit():
                raise HTTPException(422, "Identidade do vendedor invalida.")
            if update["seller_perfil_url"] and not _canonical_profile(update["seller_perfil_url"]):
                raise HTTPException(422, "Perfil do vendedor invalido.")
            keys.add(key)
        with self._connection(tenant, write=True) as conn:
            job = self._job(conn, job_id, tenant, user)
            if job["status"] in {"running", "waiting_login"}:
                raise HTTPException(409, "Pause a pesquisa antes de recuperar nomes.")
            changed = 0
            for update in updates:
                row = conn.execute("SELECT payload FROM pm_sellers WHERE job_id=? AND seller_key=?", (job_id, update["seller_key"])).fetchone()
                if row is None:
                    raise HTTPException(404, "Vendedor da pesquisa nao encontrado.")
                seller = json.loads(row["payload"])
                if not _matches_identity(seller, update["seller_id"], update["seller_perfil_url"]):
                    raise HTTPException(422, "Identidade do vendedor nao confirmada.")
                if seller.get("seller_name_kind") == "store_brand" and _seller_name(seller.get("nome")) and update["seller_name_kind"] == "seller":
                    # The official store brand and the account nickname are distinct.
                    continue
                name = _seller_name(update["nome"])
                if seller.get("nome") == name and seller.get("seller_name_kind", "seller") == update["seller_name_kind"]:
                    continue
                seller.update(nome=name, seller_name_kind=update["seller_name_kind"], seller_name_source=update["source"], name_updated_at=_now())
                conn.execute("UPDATE pm_sellers SET payload=? WHERE job_id=? AND seller_key=?", (_json(seller, 10000), job_id, update["seller_key"]))
                rows = conn.execute("SELECT ad_key,payload FROM pm_ads WHERE job_id=? AND seller_key=?", (job_id, update["seller_key"])).fetchall()
                for ad_row in rows:
                    ad = json.loads(ad_row["payload"])
                    ad["vendedor"] = name
                    conn.execute("UPDATE pm_ads SET payload=?,search_text=? WHERE job_id=? AND seller_key=? AND ad_key=?", (_json(ad, 30000), _ad_search(ad), job_id, update["seller_key"], ad_row["ad_key"]))
                changed += 1
            if changed:
                conn.execute("UPDATE pm_jobs SET revision=revision+1 WHERE id=?", (job_id,))
                self._bump_owner_revision(conn, tenant, user)
            pending = conn.execute("SELECT COUNT(*) FROM pm_sellers WHERE job_id=? AND NOT PM_VALID_NAME(json_extract(payload,'$.nome'))", (job_id,)).fetchone()[0]
            return {"updated": changed, "pending": pending, "job": self._public(self._job(conn, job_id, tenant, user))}

    @staticmethod
    def _page(offset, limit):
        if isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= 2**53 - 1 or isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
            raise HTTPException(422, "Paginacao invalida.")

    @staticmethod
    def _scope(row):
        return {"key": row["scope_key"], "nome": row["scope_name"], "url": row["scope_url"]} if row["scope_key"] else None

    def job_summary(self, job_id: str, client_id: str, username: str) -> dict:
        tenant, user = self._owner(client_id, username)
        with self._connection(tenant) as conn:
            row = conn.execute(f"SELECT {JOB_SUMMARY_FIELDS} FROM pm_jobs WHERE id=? AND tenant=? AND username=?", (job_id, tenant, user)).fetchone()
            if row is None:
                raise HTTPException(404, "Pesquisa nao encontrada.")
            return self._summary(row)

    def _summary(self, row) -> dict:
        return {"id": row["id"], "status": row["status"], "revision": row["revision"],
                "scope_category": self._scope(row), "counters": json.loads(row["counters"]),
                "created_at": row["created_at"], "updated_at": row["updated_at"],
                "legacyAvantMetricsPending": bool(row["legacy_avant"])}

    def history(self, client_id: str, username: str, *, offset=0, limit=25, q="", status="", scope_category="", revision=None) -> dict:
        tenant, user = self._owner(client_id, username)
        self._page(offset, limit)
        if status and status not in STATUSES:
            raise HTTPException(422, "Estado de pesquisa invalido.")
        clauses, args = ["tenant=?", "username=?"], [tenant, user]
        for field, value in (("status", status), ("scope_key", scope_category)):
            if value:
                clauses.append(field + "=?")
                args.append(value)
        if q:
            clauses.append("(instr(scope_search,?)>0 OR instr(id,?)>0)")
            args.extend((q.casefold(), q.casefold()))
        where = " AND ".join(clauses)
        with self._connection(tenant) as conn:
            owner_revision = self._owner_revision(conn, tenant, user, revision)
            total = conn.execute("SELECT COUNT(*) FROM pm_jobs WHERE " + where, args).fetchone()[0]
            rows = conn.execute(f"SELECT {JOB_SUMMARY_FIELDS} FROM pm_jobs WHERE " + where + " ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?", (*args, limit, offset)).fetchall()
            items = [self._summary(row) for row in rows]
            return {"items": items, "total": total, "owner_revision": owner_revision}

    @staticmethod
    def _consolidated_query(tenant, user, *, q="", scope_category="", seller_key="", evidence=""):
        if evidence not in {"", "rankable", "pending"}:
            raise HTTPException(422, "Filtro de evidencia invalido.")
        job_where, args = "tenant=? AND username=?", [tenant, user]
        scope_match = "MAX(CASE WHEN j.scope_key=? THEN 1 ELSE 0 END) OVER (PARTITION BY j.seller_identity,j.ad_key)" if scope_category else "1"
        if scope_category:
            args.append(scope_category)
        sql = """WITH eligible_jobs AS (SELECT id,created_at,status,scope_key,scope_name,scope_url FROM pm_jobs WHERE """ + job_where + """),
            name_candidates AS (
                SELECT s.seller_identity,json_extract(s.payload,'$.nome') AS nome,
                    ROW_NUMBER() OVER (PARTITION BY s.seller_identity ORDER BY
                        COALESCE(json_extract(s.payload,'$.name_updated_at'),s.observed_at,j.created_at) DESC,
                        s.publication_sequence DESC,j.created_at DESC,j.id DESC,s.seller_key DESC) AS name_number
                FROM pm_sellers s JOIN eligible_jobs j ON j.id=s.job_id
                WHERE PM_VALID_NAME(json_extract(s.payload,'$.nome'))
            ), latest_names AS (SELECT seller_identity,nome FROM name_candidates WHERE name_number=1),
            candidates AS (
                SELECT a.*,s.seller_identity,
                    COALESCE(n.nome,'Nome pendente — vendedor ' || NULLIF(json_extract(s.payload,'$.id'),''),'Nome pendente — vendedor sem ID') AS seller_display_name,
                    j.created_at AS research_created_at,j.status AS research_status,
                    j.scope_key,j.scope_name,j.scope_url,
                    COALESCE(a.observed_at,j.created_at) AS effective_observed_at,
                    ROW_NUMBER() OVER (PARTITION BY j.id,s.seller_identity,a.ad_key
                        ORDER BY COALESCE(a.observed_at,j.created_at) DESC,a.publication_sequence DESC,a.seller_key DESC) AS within_research_number
                FROM eligible_jobs j JOIN pm_ads a ON a.job_id=j.id
                    JOIN pm_sellers s ON s.job_id=a.job_id AND s.seller_key=a.seller_key
                    LEFT JOIN latest_names n ON n.seller_identity=s.seller_identity
            ), per_research AS (SELECT * FROM candidates WHERE within_research_number=1),
            observations AS (
                SELECT j.*, """ + scope_match + """ AS scope_match,
                    COUNT(*) OVER (PARTITION BY seller_identity,ad_key) AS observation_count,
                    ROW_NUMBER() OVER (PARTITION BY seller_identity,ad_key
                        ORDER BY effective_observed_at DESC,publication_sequence DESC,research_created_at DESC,job_id DESC) AS observation_number
                FROM per_research j
            ), latest AS (SELECT * FROM observations WHERE observation_number=1),
            selected AS (SELECT * FROM latest WHERE scope_match=1"""
        # Filtering follows deduplication: a pending latest observation cannot
        # resurrect a previous Avant metric or duplicate cumulative sales.
        if q:
            sql += " AND (instr(search_text,?)>0 OR instr(PM_FOLD(seller_display_name),?)>0)"
            args.extend((q.casefold(), q.casefold()))
        if seller_key:
            sql += " AND seller_identity=?"
            args.append(seller_key)
        if evidence:
            sql += " AND rankable=?"
            args.append(int(evidence == "rankable"))
        return sql + ") ", args

    def consolidated_summary(self, client_id: str, username: str, *, revision=None, **filters) -> dict:
        tenant, user = self._owner(client_id, username)
        sql, args = self._consolidated_query(tenant, user, **filters)
        with self._connection(tenant) as conn:
            owner_revision = self._owner_revision(conn, tenant, user, revision)
            row = conn.execute(sql + "SELECT COUNT(*) AS unique_ads,COUNT(DISTINCT seller_identity) AS sellers,COALESCE(SUM(observation_count),0) AS observations,COALESCE(SUM(rankable),0) AS rankable,MAX(effective_observed_at) AS last_observation_at FROM selected", args).fetchone()
            scope = filters.get("scope_category", "")
            jobs = conn.execute(sql + "SELECT COUNT(*) AS researches,MIN(created_at) AS first_research_at,MAX(created_at) AS last_research_at FROM eligible_jobs" + (" WHERE scope_key=?" if scope else ""), (*args, scope) if scope else args).fetchone()
            return {**dict(jobs), **dict(row), "pending": row["unique_ads"] - row["rankable"], "owner_revision": owner_revision}

    def consolidated_ranking(self, client_id: str, username: str, *, offset=0, limit=100, revision=None, **filters) -> dict:
        tenant, user = self._owner(client_id, username)
        self._page(offset, limit)
        sql, args = self._consolidated_query(tenant, user, **filters)
        with self._connection(tenant) as conn:
            owner_revision = self._owner_revision(conn, tenant, user, revision)
            total = conn.execute(sql + "SELECT COUNT(*) FROM selected", args).fetchone()[0]
            rows = conn.execute(sql + "SELECT payload,seller_display_name,ad_key,seller_identity,job_id,effective_observed_at,observed_at,observation_count,scope_key,scope_name,scope_url FROM selected ORDER BY ranking_key COLLATE PM_RANKING,job_id,seller_identity,ad_key LIMIT ? OFFSET ?", (*args, limit, offset)).fetchall()
            items = []
            for index, row in enumerate(rows):
                ad = json.loads(row["payload"])
                ad.update(vendedor=row["seller_display_name"], ad_key=row["ad_key"], seller_key=row["seller_identity"], source_job_id=row["job_id"], observed_at=row["effective_observed_at"], date_approximate=row["observed_at"] is None, observations=row["observation_count"], research_count=row["observation_count"], scope_category=self._scope(row), rank=offset + index + 1 if ad["rankable"] else None)
                items.append(ad)
            return {"items": items, "total": total, "owner_revision": owner_revision}

    def consolidated_sellers(self, client_id: str, username: str, *, offset=0, limit=100, revision=None, **filters) -> dict:
        tenant, user = self._owner(client_id, username)
        self._page(offset, limit)
        sql, args = self._consolidated_query(tenant, user, **filters)
        sql += ", grouped AS (SELECT seller_identity,COUNT(*) AS ads,SUM(CASE WHEN rankable=0 THEN 1 ELSE 0 END) AS pending,seller_display_name AS vendedor FROM selected GROUP BY seller_identity,seller_display_name) "
        with self._connection(tenant) as conn:
            owner_revision = self._owner_revision(conn, tenant, user, revision)
            total = conn.execute(sql + "SELECT COUNT(*) FROM grouped", args).fetchone()[0]
            rows = conn.execute(sql + "SELECT seller_identity AS seller_key,vendedor,ads,pending FROM grouped ORDER BY vendedor COLLATE NOCASE,seller_identity LIMIT ? OFFSET ?", (*args, limit, offset)).fetchall()
            return {"items": [dict(row) for row in rows], "total": total, "owner_revision": owner_revision}

    def consolidated_categories(self, client_id: str, username: str, *, offset=0, limit=100, revision=None) -> dict:
        tenant, user = self._owner(client_id, username)
        self._page(offset, limit)
        sql = "WITH scopes AS (SELECT scope_key AS key,MAX(scope_name) AS nome,MAX(scope_url) AS url,COUNT(*) AS researches FROM pm_jobs WHERE tenant=? AND username=? AND scope_key<>'' GROUP BY scope_key) "
        with self._connection(tenant) as conn:
            owner_revision = self._owner_revision(conn, tenant, user, revision)
            total = conn.execute(sql + "SELECT COUNT(*) FROM scopes", (tenant, user)).fetchone()[0]
            rows = conn.execute(sql + "SELECT * FROM scopes ORDER BY nome COLLATE NOCASE,key LIMIT ? OFFSET ?", (tenant, user, limit, offset)).fetchall()
            return {"items": [dict(row) for row in rows], "total": total, "owner_revision": owner_revision}

    def consolidated_origins(self, client_id: str, username: str, *, ad_key: str, seller_key: str, offset=0, limit=25, revision=None) -> dict:
        tenant, user = self._owner(client_id, username)
        self._page(offset, limit)
        sql, args = self._consolidated_query(tenant, user)
        args.extend((ad_key, seller_key))
        joined = " FROM observations WHERE ad_key=? AND seller_identity=?"
        with self._connection(tenant) as conn:
            owner_revision = self._owner_revision(conn, tenant, user, revision)
            total = conn.execute(sql + "SELECT COUNT(*)" + joined, args).fetchone()[0]
            rows = conn.execute(sql + "SELECT job_id AS source_job_id,research_status AS status,scope_key,scope_name,scope_url,rankable,monthly AS media_vendas_mensal,sales AS vendas,observed_at,effective_observed_at,payload" + joined + " ORDER BY effective_observed_at DESC,publication_sequence DESC,research_created_at DESC,job_id DESC LIMIT ? OFFSET ?", (*args, limit, offset)).fetchall()
            items = []
            fields = (*AVANT_DISPLAY_FIELDS, "vendas_estimadas", "avant_metrics_version", "avant_detail_observed",
                      "data_criacao", "media_mensal_fonte", "vendasFonte")
            for row in rows:
                ad = json.loads(row["payload"])
                item = {field: ad[field] for field in fields if field in ad}
                item.update(source_job_id=row["source_job_id"], status=row["status"], scope_category=self._scope(row),
                            observed_at=row["effective_observed_at"], date_approximate=row["observed_at"] is None,
                            rankable=bool(row["rankable"]), media_vendas_mensal=row["media_vendas_mensal"], vendas=row["vendas"])
                items.append(item)
            return {"items": items, "total": total, "owner_revision": owner_revision}

    def ranking(self, job_id: str, client_id: str, username: str, *, offset=0, limit=100, q="", category="", seller_key="") -> dict:
        tenant, user = self._owner(client_id, username)
        clauses = ["job_id=?"]
        args: list[Any] = [job_id]
        if seller_key:
            clauses.append("seller_key=?")
            args.append(seller_key)
        if category:
            clauses.append("category=?")
            args.append(category)
        if q:
            clauses.append("instr(search_text,?)>0")
            args.append(q.casefold())
        where = " AND ".join(clauses)
        with self._connection(tenant) as conn:
            job = self._job(conn, job_id, tenant, user)
            total = conn.execute("SELECT COUNT(*) FROM pm_ads WHERE " + where, args).fetchone()[0]
            # Number the whole filtered set so the sort is independent of page size.
            rows = conn.execute("""WITH numbered AS (SELECT rowid AS ad_row,
                ROW_NUMBER() OVER (ORDER BY rankable DESC,ranking_key COLLATE PM_RANKING,seller_key,ad_key) AS n
                FROM pm_ads WHERE """ + where + """)
                SELECT a.payload,s.payload AS seller_payload FROM numbered
                JOIN pm_ads a ON a.rowid=numbered.ad_row JOIN pm_sellers s USING(job_id,seller_key)
                WHERE n>? AND n<=? ORDER BY n""", (*args, offset, offset + limit)).fetchall()
            items = []
            for index, row in enumerate(rows):
                ad = json.loads(row["payload"])
                if not _seller_name(ad.get("vendedor")):
                    ad["vendedor"] = _pending_seller_name(json.loads(row["seller_payload"]))
                ad["rank"] = offset + index + 1 if ad["rankable"] else None
                items.append(ad)
            return {"items": items, "total": total, "revision": job["revision"]}

    def sellers(self, job_id: str, client_id: str, username: str, *, seller_key: str = "", include_collecting: bool = False) -> dict:
        tenant, user = self._owner(client_id, username)
        where = "s.job_id=?"
        if not include_collecting:
            where += " AND s.collection_complete=1"
        args = [job_id]
        if seller_key:
            where += " AND s.seller_key=?"
            args.append(seller_key)
        with self._connection(tenant) as conn:
            self._job(conn, job_id, tenant, user)
            rows = conn.execute("SELECT s.seller_key,s.payload,s.collection_complete,COUNT(a.ad_key) AS ads,COALESCE(SUM(CASE WHEN a.rankable=0 THEN 1 ELSE 0 END),0) AS pending FROM pm_sellers s LEFT JOIN pm_ads a ON a.job_id=s.job_id AND a.seller_key=s.seller_key WHERE " + where + " GROUP BY s.seller_key,s.payload ORDER BY s.rowid", args).fetchall()
            items = []
            for row in rows:
                seller = json.loads(row["payload"])
                seller["name_pending"] = not bool(_seller_name(seller.get("nome")))
                seller["nome"] = _seller_name(seller.get("nome")) or _pending_seller_name(seller)
                items.append({**seller, "seller_key": row["seller_key"], "vendedor": seller["nome"], "ads": row["ads"], "pending": row["pending"], "status": "completed" if row["collection_complete"] else "collecting"})
            return {"items": items}

    def categories(self, job_id: str, client_id: str, username: str) -> dict:
        tenant, user = self._owner(client_id, username)
        with self._connection(tenant) as conn:
            job = self._job(conn, job_id, tenant, user)
            categories = {row[0] for row in conn.execute("SELECT DISTINCT category FROM pm_ads WHERE job_id=? AND category<>''", (job_id,))}
            checkpoint = json.loads(job["checkpoint"])
            incomplete = set()
            for category in checkpoint.get("incompleteCategories") or []:
                name = _text(category.get("nome") or category.get("categoria") or category.get("key"), 400) if isinstance(category, dict) else _text(category, 400)
                if name:
                    categories.add(name)
                    incomplete.add(name)
            if job["status"] in {"paused", "waiting_login", "cancelled", "failed"}:
                current = checkpoint.get("currentCategory")
                queue = checkpoint.get("categories")
                index = checkpoint.get("categoryIndex", 0)
                open_category = False
                if isinstance(current, dict):
                    if isinstance(queue, list) and isinstance(index, int) and not isinstance(index, bool) and 0 <= index < len(queue):
                        queued = queue[index]
                        if isinstance(queued, dict):
                            current_key, queued_key = current.get("key"), queued.get("key")
                            if current_key and queued_key:
                                open_category = current_key == queued_key
                            else:
                                open_category = bool(current.get("nome") and current.get("nome") == queued.get("nome"))
                    elif not isinstance(queue, list):
                        open_category = isinstance(checkpoint.get("page"), dict)
                    if open_category:
                        name = _text(current.get("nome") or current.get("categoria") or current.get("key"), 400)
                        if name:
                            categories.add(name)
                            incomplete.add(name)
            return {"items": [{"categoria": category, "status": "incomplete" if category in incomplete else "completed"} for category in sorted(categories, key=str.casefold)]}


def configure_pesquisa_mercado_store(info_root: str | Path) -> PesquisaMercadoStore:
    global _STORE
    _STORE = PesquisaMercadoStore(info_root)
    return _STORE


def get_pesquisa_mercado_store() -> PesquisaMercadoStore:
    if _STORE is None:
        raise HTTPException(503, "Pesquisa de Mercado indisponivel.")
    return _STORE
