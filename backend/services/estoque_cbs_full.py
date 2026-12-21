"""Posição física Full do Mercado Livre por empresa e SKU para o Crédito CBS."""

from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import json
import re
from typing import Literal

import requests
from fastapi import HTTPException

from . import central_accounts_client, integracoes
from .estoque_cbs_nfe import normalizar_cnpj
from .mercadolivre_http import _ml_http_request
from .mercadolivre_legacy_api import _headers_ml
from .perguntas_store_config import obter_cfg_ml_snapshot
from .store_public_snapshot import provider_identity


_API = "https://api.mercadolibre.com"
_SELLER_ID = re.compile(r"[1-9][0-9]{0,29}")
_ITEM_ID = re.compile(r"MLB[0-9]{5,30}")
_INVENTORY_ID = re.compile(r"[A-Z0-9]{1,64}")
_PAGINA = 100
_LOTE = 20
_NO_DEPOSITO = {"damaged", "damage", "withdrawal", "internal_process", "transfer", "no_fiscal_coverage"}
_FORA_DO_DEPOSITO = {"lost"}


@dataclass
class EstoqueFullCBS:
    saldos: dict[str, Decimal] = field(default_factory=dict)
    pendencias: list[str] = field(default_factory=list)
    estado: Literal["confirmado", "parcial", "indisponivel", "sem_conta"] = "sem_conta"
    consultado_em: str | None = None
    contas_consultadas: int = 0
    contas_total: int = 0
    skus_pendentes: set[str] = field(default_factory=set)
    vinculos: dict[str, str] = field(default_factory=dict)
    catalogo_completo: bool = False
    unidades_sem_sku: Decimal = Decimal(0)


@dataclass(frozen=True)
class _Conta:
    store_id: str
    nome: str
    seller_id: str
    vinculo: str


@dataclass
class _Inventario:
    sellers: set[str] = field(default_factory=set)
    skus: set[str] = field(default_factory=set)
    anuncios: set[tuple[str, str]] = field(default_factory=set)


class _ConsultaFullIncompleta(Exception):
    """Falha compreensível sem URL, credencial ou dados brutos do cliente."""


def _cfg(loja: dict) -> dict:
    return (loja.get("integracoes") or {}).get("mercadolivre") or {}


def _seller(loja: dict) -> str:
    return str(_cfg(loja).get("user_id") or "").strip()


def _site(loja: dict) -> str:
    return str(_cfg(loja).get("site_id") or loja.get("site_id") or "").strip()


def _vinculo_central(loja: dict) -> str:
    owner = str(loja.get("owner_client_id") or "").strip()
    if not owner or loja.get("access") not in {"owner", "read", "write"}:
        return ""
    dados = json.dumps(["central", owner, _seller(loja), _site(loja)], separators=(",", ":"))
    return hashlib.sha256(dados.encode()).hexdigest()


def _contas(client_id: str, store_ids) -> tuple[list[_Conta], int]:
    autorizados = set(store_ids or ())
    if not autorizados:
        return [], 0
    try:
        lojas = [l for l in integracoes.ler_lojas(client_id) if str(l.get("store_id") or "") in autorizados]
    except HTTPException:
        raise _ConsultaFullIncompleta("A autorização das lojas do Mercado Livre está indisponível.") from None

    ocorrencias = Counter(str(loja.get("store_id")) for loja in lojas)
    precisa_central = any(central_accounts_client.is_marker(_cfg(l).get("access_token")) for l in lojas)
    atual = {}
    if precisa_central:
        try:
            central = central_accounts_client.current_for_provider(client_id, "mercadolivre")
            if central is not None:
                rows = central.call("GET", "/bootstrap").get("stores")
                central_accounts_client.validate_public_stores(rows)
                atual = {row["store_id"]: row for row in rows}
        except (HTTPException, AttributeError, TypeError, ValueError):
            pass

    contas = []
    pendentes = len(autorizados - ocorrencias.keys())
    for loja in lojas:
        store_id = str(loja.get("store_id"))
        cfg = _cfg(loja)
        if not cfg and "mercadolivre" not in loja.get("_unavailable_providers", []):
            continue
        seller = _seller(loja)
        token = cfg.get("access_token")
        if (ocorrencias[store_id] != 1 or "mercadolivre" in loja.get("_unavailable_providers", [])
                or not _SELLER_ID.fullmatch(seller) or _site(loja) not in {"", "MLB"}
                or not token or cfg.get("oauth_invalid")):
            pendentes += 1
            continue
        if central_accounts_client.is_marker(token):
            vinculo = _vinculo_central(loja)
            remoto = atual.get(store_id)
            if not remoto or not vinculo or _vinculo_central(remoto) != vinculo:
                pendentes += 1
                continue
        else:
            vinculo = provider_identity(loja, "mercadolivre")
        if vinculo:
            contas.append(_Conta(store_id, str(loja.get("nome") or ""), seller, vinculo))
        else:
            pendentes += 1
    return sorted(contas, key=lambda conta: conta.store_id), pendentes


def vinculos_mercado_livre(client_id: str, store_ids) -> dict[str, str]:
    """Compara os vínculos persistidos com a autorização vigente do mesmo tenant."""
    try:
        contas, _ = _contas(client_id, store_ids)
    except _ConsultaFullIncompleta:
        return {}
    return {conta.store_id: conta.vinculo for conta in contas}


class _LeituraML:
    def __init__(self, client_id: str, conta: _Conta, check):
        self.client_id = client_id
        self.conta = conta
        self.check = check
        self.detalhes_incompletos = False
        try:
            self.cfg = obter_cfg_ml_snapshot(
                client_id, conta.nome, conta.store_id, seller_id=conta.seller_id, site_id="MLB"
            )
        except HTTPException:
            raise _ConsultaFullIncompleta("A conexão com o Mercado Livre está indisponível.") from None

    def get(self, caminho: str, params: dict | None = None):
        if self.check:
            self.check()
        try:
            token = self.cfg["access_token"]
            resposta = _ml_http_request(
                self.client_id, self.conta.nome, token, "GET", _API + caminho,
                headers=_headers_ml(token), params=params, timeout=20,
            )
            if resposta.status_code != 200:
                raise _ConsultaFullIncompleta("O Mercado Livre não confirmou a leitura solicitada.")
            return resposta.json()
        except (HTTPException, requests.RequestException, ValueError, TypeError):
            raise _ConsultaFullIncompleta("O Mercado Livre não confirmou a leitura solicitada.") from None

    def cnpj_confirmado(self) -> str:
        usuario = self.get("/users/me")
        documento = usuario.get("identification") if isinstance(usuario, dict) else None
        cnpj = normalizar_cnpj(documento.get("number")) if isinstance(documento, dict) else ""
        if (
            not cnpj
            or str(usuario.get("id")) != self.conta.seller_id
            or usuario.get("site_id") != "MLB"
            or str(documento.get("type") or "").upper() != "CNPJ"
        ):
            raise _ConsultaFullIncompleta("O Mercado Livre não confirmou o mesmo CNPJ da empresa.")
        return cnpj

    def confirmar_identidade(self, cnpj: str) -> None:
        if self.cnpj_confirmado() != cnpj:
            raise _ConsultaFullIncompleta("O Mercado Livre não confirmou o mesmo CNPJ da empresa.")

    def anuncios(self):
        """Conclui o catálogo inteiro, inclusive anúncios pausados, sem vazar anúncios de outro seller."""
        caminho = f"/users/{self.conta.seller_id}/items/search"
        params = {"search_type": "scan", "limit": _PAGINA}
        ids = set()
        total = None
        while True:
            pagina = self.get(caminho, params)
            items = pagina.get("results") if isinstance(pagina, dict) else None
            if not isinstance(items, list) or any(not isinstance(i, str) or not _ITEM_ID.fullmatch(i) for i in items):
                raise _ConsultaFullIncompleta("A listagem de anúncios do Mercado Livre está incompleta.")
            paginacao = pagina.get("paging") or {}
            anunciado = paginacao.get("total") if isinstance(paginacao, dict) else None
            if total is None and type(anunciado) is int and anunciado >= 0:
                total = anunciado
            novos = set(items)
            if len(novos) != len(items) or novos & ids:
                raise _ConsultaFullIncompleta("A listagem de anúncios repetiu resultados.")
            ids.update(novos)
            if total is not None and len(ids) > total:
                raise _ConsultaFullIncompleta("O total de anúncios mudou durante a leitura.")
            for inicio in range(0, len(items), _LOTE):
                yield from self.detalhes(items[inicio:inicio + _LOTE])
            scroll = pagina.get("scroll_id")
            if not items or not scroll or (total is not None and len(ids) == total):
                if (total is not None and len(ids) != total) or ("scroll_id" not in pagina and total is None):
                    raise _ConsultaFullIncompleta("O catálogo do Mercado Livre terminou antes do total informado.")
                if self.detalhes_incompletos:
                    raise _ConsultaFullIncompleta("Parte dos anúncios não teve os detalhes confirmados.")
                return
            if not isinstance(scroll, str) or len(scroll) > 4096:
                raise _ConsultaFullIncompleta("A continuação do catálogo do Mercado Livre está indisponível.")
            params["scroll_id"] = scroll

    def _detalhe_confere(self, item, item_id: str) -> bool:
        return (
            isinstance(item, dict) and item.get("id") == item_id
            and str(item.get("seller_id")) == self.conta.seller_id and item.get("site_id") == "MLB"
            and isinstance(item.get("shipping"), dict)
        )

    def detalhes(self, lote: list[str]):
        try:
            items = self.get("/items/bulk", {
                "ids": ",".join(lote),
                "attributes": ",".join((
                    "id", "status_code", "body.id", "body.seller_id", "body.site_id",
                    "body.shipping", "body.inventory_id", "body.seller_custom_field",
                    "body.attributes", "body.variations",
                )),
            })
        except _ConsultaFullIncompleta:
            items = []
        ids_lote = set(lote)
        por_id = {}
        duplicados = set()
        for entrada in items if isinstance(items, list) else []:
            if not isinstance(entrada, dict) or str(entrada.get("status_code", 200)) != "200":
                continue
            item = entrada.get("body")
            item_id = item.get("id") if isinstance(item, dict) else None
            if isinstance(item_id, str) and item_id in ids_lote and self._detalhe_confere(item, item_id):
                if item_id in por_id:
                    duplicados.add(item_id)
                por_id[item_id] = item

        for item_id in lote:
            if item_id in por_id and item_id not in duplicados:
                yield por_id[item_id]
                continue
            try:
                item = self.get(f"/items/{item_id}", {"include_attributes": "all"})
                if self._detalhe_confere(item, item_id):
                    yield item
                    continue
            except _ConsultaFullIncompleta:
                pass
            self.detalhes_incompletos = True

def _skus(item: dict) -> set[str]:
    skus = set()
    for atributo in item.get("attributes") or []:
        if not isinstance(atributo, dict) or atributo.get("id") != "SELLER_SKU":
            continue
        valor = atributo.get("value_name")
        if isinstance(valor, str) and valor.strip() not in {"", "-"}:
            skus.add(valor.strip())
    if skus:
        return skus
    legado = item.get("seller_custom_field")
    return {legado.strip()} if isinstance(legado, str) and legado.strip() not in {"", "-"} else set()


def _registrar_inventarios(item: dict, seller: str, inventarios, resultado: EstoqueFullCBS) -> None:
    envio = item.get("shipping")
    full = isinstance(envio, dict) and envio.get("logistic_type") == "fulfillment"
    variacoes = item.get("variations")
    if variacoes is not None and (
        not isinstance(variacoes, list)
        or any(not isinstance(variacao, dict) or not variacao.get("id") for variacao in variacoes)
    ):
        resultado.catalogo_completo = False
        resultado.pendencias.append("As variações de um anúncio Full não foram identificadas.")
        return

    for cadastro in variacoes or [item]:
        estoque_id = str(cadastro.get("inventory_id") or "").strip()
        skus = _skus(cadastro)
        if not _INVENTORY_ID.fullmatch(estoque_id):
            if full or estoque_id:
                resultado.skus_pendentes.update(skus)
                resultado.catalogo_completo &= bool(skus)
                resultado.pendencias.append("Há anúncio Full sem identificador de inventário confirmado.")
            continue
        inventario = inventarios[estoque_id]
        inventario.sellers.add(seller)
        inventario.skus.update(skus)
        inventario.anuncios.add((item["id"], str(cadastro["id"]) if variacoes else ""))


def _quantidade(valor) -> Decimal:
    try:
        quantidade = Decimal(str(valor))
        if quantidade.is_finite() and 0 <= quantidade <= 10**12 and quantidade == quantidade.to_integral_value():
            return quantidade
    except (InvalidOperation, TypeError, ValueError):
        pass
    raise _ConsultaFullIncompleta("O Mercado Livre retornou uma quantidade Full inválida.")


def _saldo_fisico(payload, estoque_id: str, ref: _Inventario, seller: str) -> Decimal:
    if not isinstance(payload, dict) or payload.get("inventory_id") != estoque_id:
        raise _ConsultaFullIncompleta("A resposta Full não pertence ao inventário consultado.")
    if payload.get("seller_id") is not None and str(payload["seller_id"]) != seller:
        raise _ConsultaFullIncompleta("A titularidade do inventário Full diverge da conta consultada.")
    referencias = payload.get("external_references")
    if referencias is not None and not isinstance(referencias, list):
        raise _ConsultaFullIncompleta("O vínculo do inventário com o anúncio não pôde ser conferido.")
    anuncios = {
        (str(v.get("id") or ""), str(v.get("variation_id") or ""))
        for v in (referencias or []) if isinstance(v, dict) and v.get("type") == "item"
    }
    if anuncios and not anuncios.intersection(ref.anuncios):
        raise _ConsultaFullIncompleta("O vínculo do inventário com o anúncio não pôde ser conferido.")

    total = _quantidade(payload.get("total"))
    disponivel = _quantidade(payload.get("available_quantity"))
    indisponivel = _quantidade(payload.get("not_available_quantity"))
    if total != disponivel + indisponivel:
        raise _ConsultaFullIncompleta("O saldo Full diverge da soma das quantidades retornadas.")
    partes = payload.get("not_available_detail")
    if partes is None and not indisponivel:
        return disponivel
    if not isinstance(partes, list):
        raise _ConsultaFullIncompleta("O Mercado Livre não discriminou a posição de unidades indisponíveis no Full.")
    em_deposito = Decimal(0)
    discriminado = Decimal(0)
    for parte in partes:
        if not isinstance(parte, dict):
            raise _ConsultaFullIncompleta("Há unidades no Full sem posição identificada.")
        unidades = _quantidade(parte.get("quantity"))
        situacao = str(parte.get("status") or "").strip()
        situacao = "no_fiscal_coverage" if situacao == "noFiscalCoverage" else situacao.lower()
        discriminado += unidades
        if situacao in _NO_DEPOSITO:
            em_deposito += unidades
        elif unidades and situacao not in _FORA_DO_DEPOSITO:
            raise _ConsultaFullIncompleta("Há unidades no Full sem posição ou SKU confirmado.")
    if discriminado != indisponivel:
        raise _ConsultaFullIncompleta("As quantidades indisponíveis no Full não foram conciliadas.")
    return disponivel + em_deposito


def ler_estoque_full(client_id, cnpj, store_ids, *, check=None) -> EstoqueFullCBS:
    """Lê saldos com a autorização da conta e o documento fiscal confirmados na origem."""
    resultado = EstoqueFullCBS()
    try:
        contas, indisponiveis = _contas(client_id, store_ids)
    except _ConsultaFullIncompleta as erro:
        resultado.estado = "indisponivel"
        resultado.pendencias.append(str(erro))
        return resultado
    agrupadas = defaultdict(list)
    for conta in contas:
        agrupadas[conta.seller_id].append(conta)
    resultado.contas_total = len(agrupadas) + indisponiveis
    cnpj = normalizar_cnpj(cnpj)
    if not cnpj or not resultado.contas_total:
        resultado.estado = "indisponivel" if not cnpj else "sem_conta"
        resultado.pendencias.append("Nenhuma conta Full com CNPJ confirmado está vinculada a esta empresa.")
        return resultado
    resultado.catalogo_completo = not indisponiveis
    if indisponiveis:
        resultado.pendencias.append("Parte das conexões vinculadas ao Mercado Livre está indisponível.")
    inventarios = defaultdict(_Inventario)
    leituras = {}
    for seller, aliases in agrupadas.items():
        for conta in aliases:
            try:
                leitura = _LeituraML(client_id, conta, check)
                leitura.confirmar_identidade(cnpj)
            except _ConsultaFullIncompleta:
                continue
            leituras[seller] = leitura
            resultado.vinculos[conta.store_id] = conta.vinculo
            break
        else:
            resultado.catalogo_completo = False
            resultado.pendencias.append("Uma conta vinculada não confirmou a identidade no Mercado Livre.")
            continue
        try:
            for item in leitura.anuncios():
                _registrar_inventarios(item, seller, inventarios, resultado)
            resultado.contas_consultadas += 1
        except _ConsultaFullIncompleta as erro:
            resultado.catalogo_completo = False
            resultado.pendencias.append(str(erro))

    for estoque_id, ref in inventarios.items():
        if len(ref.sellers) != 1 or len(ref.skus) > 1:
            resultado.skus_pendentes.update(ref.skus)
            resultado.catalogo_completo &= bool(ref.skus)
            resultado.pendencias.append("Há inventário Full vinculado a mais de uma conta ou SKU.")
            continue
        seller = next(iter(ref.sellers))
        try:
            estoque = leituras[seller].get(f"/inventories/{estoque_id}/stock/fulfillment")
            quantidade = _saldo_fisico(estoque, estoque_id, ref, seller)
        except _ConsultaFullIncompleta as erro:
            resultado.skus_pendentes.update(ref.skus)
            resultado.catalogo_completo &= bool(ref.skus)
            resultado.pendencias.append(str(erro))
            continue
        if not ref.skus and quantidade:
            resultado.unidades_sem_sku += quantidade
            resultado.catalogo_completo = False
            resultado.pendencias.append("Há saldo Full sem SKU interno identificável.")
        elif ref.skus:
            sku = next(iter(ref.skus))
            resultado.saldos[sku] = resultado.saldos.get(sku, Decimal(0)) + quantidade

    for sku in resultado.skus_pendentes:
        resultado.saldos.pop(sku, None)
    resultado.pendencias = list(dict.fromkeys(resultado.pendencias))
    if resultado.contas_consultadas or resultado.saldos:
        resultado.estado = "confirmado" if resultado.catalogo_completo and not resultado.pendencias else "parcial"
        resultado.consultado_em = datetime.now(timezone.utc).isoformat()
    else:
        resultado.estado = "indisponivel"
    return resultado
