"""Conciliação do estoque próprio do Bling com o saldo Full do Mercado Livre."""

from __future__ import annotations

from collections import Counter
from datetime import datetime
from decimal import Decimal, InvalidOperation
import re
import unicodedata
from typing import TYPE_CHECKING
from zoneinfo import ZoneInfo

from backend.services.estoque_cbs_bling import BlingCBSError
from backend.services.monofasico_rules import avaliar_monofasico, normalizar_ncm


if TYPE_CHECKING:
    from backend.services.estoque_cbs_full import EstoqueFullCBS


FUSO_BRASIL = ZoneInfo("America/Sao_Paulo")
PENDENCIA_FULL = "O saldo Full completo deste SKU exige conferência no Mercado Livre."


def _dados(bl, rota, params=None, *, tipo):
    payload = bl.ler_json(rota, params)
    # O adaptador pode devolver data já desempacotado.
    data = payload.get("data", payload) if isinstance(payload, dict) else payload
    if not isinstance(data, tipo):
        raise BlingCBSError(502, "saldo_resposta_invalida", "Resposta de estoque do Bling inválida.")
    return data


def _paginar(bl, rota, params, check):
    ids = set()
    for pagina in range(1, 10001):
        check()
        lote = _dados(bl, rota, {**params, "pagina": pagina, "limite": 100}, tipo=list)
        lote_ids = [str(r.get("id") or "") for r in lote if isinstance(r, dict)]
        if len(lote_ids) != len(lote) or "" in lote_ids or len(set(lote_ids)) != len(lote_ids) or ids.intersection(lote_ids):
            raise BlingCBSError(502, "saldo_paginacao_inconsistente", "A paginação do estoque retornou identificadores inconsistentes.")
        yield from lote
        ids.update(lote_ids)
        if len(lote) < 100:
            return
    raise BlingCBSError(502, "saldo_limite_paginacao", "A paginação do estoque não pôde ser concluída.")


def _tipo_deposito(dep):
    nome = unicodedata.normalize("NFKD", str(dep.get("descricao") or "").upper())
    nome = "".join(ch for ch in nome if not unicodedata.combining(ch))
    full = bool(re.search(r"\bFULL\b|\bFULFILLMENT\b", nome))
    mercado = bool(re.search(r"MERCADO[\s_-]*LIVRE|\bMELI\b|\bML\b", nome))
    outro_canal = bool(re.search(r"AMAZON|\bFBA\b|SHOPEE|MAGALU|TIKTOK", nome))
    if full and (mercado or re.fullmatch(r"\s*(FULL|FULFILLMENT)\s*", nome)):
        return "full"
    if full or outro_canal or (mercado and not dep.get("padrao")):
        return "indefinido"
    if dep.get("desconsiderarSaldo"):
        return "ignorado"
    return "proprio" if str(dep.get("situacao")) == "1" else "indefinido"


def _quantidade(valor):
    try:
        qtd = Decimal(str(valor))
        return qtd if qtd.is_finite() and abs(qtd) < 10**15 else None
    except (InvalidOperation, ValueError):
        return None


def linha_estoque(item, atualizado_em):
    sku = str(item.get("sku") or "").strip()
    descricao = str(item.get("descricao") or "")
    ncm = normalizar_ncm(item.get("ncm"))
    classificacao = avaliar_monofasico(ncm, descricao)
    proprio = _quantidade(item.get("saldo_proprio"))
    full = _quantidade(item.get("saldo_full"))
    pendencias = list(item.get("pendencias_estoque") or [])
    full_status = item.get("full_status", "inventario")
    if proprio is None or (proprio is not None and proprio < 0) or (full is not None and full < 0):
        pendencias.append("Saldo físico ausente, inválido ou negativo.")
    if full_status == "inventario" and full is None:
        pendencias.append("Saldo Full ausente ou inválido no inventário.")
    quantidade = (
        proprio + full
        if full_status != "pendente" and proprio is not None and full is not None and min(proprio, full) >= 0
        else None
    )
    if not sku:
        pendencias.append("Produto sem SKU cadastrado no Bling.")
    return {
        "sku": sku,
        "descricao": descricao,
        "ncm": ncm,
        "unidade": str(item.get("unidade") or "").strip(),
        "classificacao_monofasica": {"sim": "sim", "nao": "nao"}.get(classificacao["status"], "indeterminado"),
        "confianca_classificacao": classificacao["confianca"],
        "saldo_proprio": str(proprio) if proprio is not None else None,
        "saldo_full": str(full) if full is not None else None,
        "full_status": full_status,
        "full_atualizado_em": item.get("full_atualizado_em") or (atualizado_em if full_status == "inventario" else None),
        "quantidade_total": str(quantidade) if quantidade is not None else None,
        "atualizado_em": atualizado_em,
        "pendencias_estoque": pendencias,
    }


def quantidade_para_avaliar(item, *, incluir_parcial=False):
    pendencias = item["pendencias_estoque"]
    if not pendencias:
        return item["quantidade_total"]
    if not incluir_parcial or pendencias != [PENDENCIA_FULL] or item.get("full_status") != "pendente":
        return None
    proprio = _quantidade(item.get("saldo_proprio"))
    full = _quantidade(item.get("saldo_full"))
    if proprio is None or proprio < 0 or (full is not None and full < 0):
        return None
    quantidade = proprio + (full or Decimal(0))
    return str(quantidade) if quantidade > 0 else None


def ler_estoque_atual(bl, check, progresso, *, estoque_full: EstoqueFullCBS):
    """Conta depósitos próprios e usa a posição Full confirmada pela API do Mercado Livre."""
    depositos = {
        str(dep["id"]): (_tipo_deposito(dep), not dep.get("desconsiderarSaldo"))
        for dep in _paginar(bl, "/depositos", {}, check)
    }
    pendencias = list(estoque_full.pendencias)
    if estoque_full.estado != "confirmado" and not pendencias:
        pendencias.append("A posição Full do Mercado Livre está incompleta.")
    produtos = {
        str(p["id"]): p for p in _paginar(bl, "/produtos", {"criterio": 5}, check)
        if p.get("tipo") not in ("S", "N") and p.get("situacao") != "E"
    }
    skus_catalogo = Counter(str(p.get("codigo") or "").strip() for p in produtos.values())
    ids = list(produtos)
    linhas = []
    instante = datetime.now(FUSO_BRASIL).isoformat(timespec="seconds")
    for inicio in range(0, len(ids), 50):
        check()
        lote = ids[inicio:inicio + 50]
        resposta = _dados(bl, "/estoques/saldos", {"idsProdutos[]": lote}, tipo=list)
        por_produto = {}
        for saldo in resposta:
            pid = str((saldo.get("produto") or {}).get("id") or "")
            if pid not in lote or pid in por_produto:
                raise BlingCBSError(502, "saldo_produto_inconsistente", "O Bling devolveu um saldo duplicado ou de produto diferente.")
            por_produto[pid] = saldo
        for pid in lote:
            check()
            produto = produtos[pid]
            sku = str(produto.get("codigo") or "").strip()
            pendencias_item = []
            proprio = Decimal(0)
            cheio = estoque_full.saldos.get(sku)
            full_confirmado = estoque_full.catalogo_completo and sku not in estoque_full.skus_pendentes and bool(sku)
            if full_confirmado and cheio is None:
                cheio = Decimal(0)
            saldo = por_produto.get(pid, {})
            decomposicao = saldo.get("depositos")
            total = _quantidade(saldo.get("saldoFisicoTotal"))
            if not isinstance(decomposicao, list):
                if total != 0:
                    pendencias_item.append("O Bling não informou a composição do saldo físico deste produto.")
                    proprio = None
            else:
                historico = set()
                total_computado = Decimal(0)
                for dep in decomposicao:
                    did = str(dep.get("id") or "")
                    qtd = _quantidade(dep.get("saldoFisico"))
                    if not did or did in historico or qtd is None:
                        pendencias_item.append("O Bling devolveu saldo de depósito repetido ou inválido.")
                        continue
                    historico.add(did)
                    classe, compoe_total = depositos.get(did, (None, False))
                    if compoe_total:
                        total_computado += qtd
                    if classe == "proprio":
                        proprio += qtd
                    elif classe not in ("full", "ignorado") and qtd:
                        pendencias_item.append("Há saldo em depósito do Bling sem classificação confirmada como próprio.")
                if total is not None and total != total_computado and not pendencias_item:
                    pendencias_item.append("O saldo físico total do Bling diverge da soma dos depósitos que compõem o total.")
            if not pendencias_item and proprio == 0 and not cheio and sku not in estoque_full.skus_pendentes:
                continue
            if sku and skus_catalogo[sku] > 1:
                pendencias_item.append("O SKU está associado a mais de um produto no cadastro desta empresa.")
                cheio = None
                full_confirmado = False
            if not full_confirmado:
                pendencias_item.append(PENDENCIA_FULL)
            ncm = unidade = ""
            try:
                detalhe = _dados(bl, f"/produtos/{pid}", tipo=dict)
                if str(detalhe.get("id") or "") != pid or str(detalhe.get("codigo") or "").strip() != sku:
                    pendencias_item.append("O cadastro do produto mudou durante a leitura do saldo.")
                else:
                    ncm = (detalhe.get("tributacao") or {}).get("ncm")
                    unidade = detalhe.get("unidade")
                    estrutura = detalhe.get("estrutura") or {}
                    if produto.get("formato") == "E" and str(estrutura.get("tipoEstoque")) != "F":
                        pendencias_item.append("Produto composto. Confirme se o saldo físico já está representado nos componentes.")
            except BlingCBSError as exc:
                if exc.status_code not in (403, 404):
                    raise
                pendencias_item.append("Detalhe do produto indisponível no Bling.")
            linhas.append(linha_estoque({
                "sku": sku, "descricao": produto.get("nome"), "ncm": ncm, "unidade": unidade,
                "saldo_proprio": proprio, "saldo_full": cheio,
                "full_status": "confirmado" if full_confirmado else "pendente",
                "full_atualizado_em": estoque_full.consultado_em,
                "pendencias_estoque": list(dict.fromkeys(pendencias_item)),
            }, instante))
        progresso(inicio + len(lote), len(ids))
    for sku in sorted((estoque_full.saldos.keys() | estoque_full.skus_pendentes) - skus_catalogo.keys()):
        cheio = estoque_full.saldos.get(sku)
        if not cheio and sku not in estoque_full.skus_pendentes:
            continue
        linhas.append(linha_estoque({
            "sku": sku, "saldo_proprio": None, "saldo_full": cheio,
            "full_status": "confirmado" if estoque_full.catalogo_completo and sku not in estoque_full.skus_pendentes else "pendente",
            "full_atualizado_em": estoque_full.consultado_em,
            "pendencias_estoque": ["SKU encontrado no Mercado Livre Full sem cadastro fiscal correspondente no Bling."],
        }, instante))
    return linhas, pendencias
