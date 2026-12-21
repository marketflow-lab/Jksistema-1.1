"""API autenticada de consultas CBS do módulo Estoque."""

import asyncio
import json
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
from threading import Thread
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from backend.services.central_accounts_client import session_client, with_request_context
from backend.services.estoque_cbs_bling import BlingCBS, BlingCBSError, listar_conexoes_cbs
from backend.services.estoque_cbs_consultas import (
    AVISO_FULL_LEGADO, ConsultaAtiva, ConsultasCBS, consulta_full_legada, executar_consulta, exportar_consulta, resposta_consulta,
)
from backend.services.estoque_cbs_full import vinculos_mercado_livre
from backend.services.estoque_cbs_saldos import FUSO_BRASIL
from backend.services.estoque_context import get_tenant_id, get_tenant_path


router = APIRouter(prefix="/api/estoque/cbs")
FECHAMENTO = date(2026, 12, 31)
INICIO_PADRAO_COMPRAS = date(2024, 1, 1)
CNPJ = Annotated[str, StringConstraints(pattern=r"^[A-Z0-9]{12}[0-9]{2}$")]
ConsultaId = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]
SKU = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Tributo = Literal["ICMS", "ICMS_ST", "IPI", "PIS", "COFINS", "II", "FCP", "FCP_ST"]
AjusteId = Annotated[str, StringConstraints(pattern=r"^[0-9]{6}[A-Z0-9]{12}[0-9]{26}:[1-9][0-9]{0,2}$")]
Valor = Annotated[Decimal, Field(ge=0, max_digits=20, decimal_places=8)]
PermissaoFiscal = ("full", "vendas", "etiquetas", "impostos")


class ItemInventario(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sku: SKU
    descricao: str = Field(min_length=1, max_length=500)
    ncm: str = Field(pattern=r"^[0-9]{8}$")
    unidade: str = Field(min_length=1, max_length=30)
    saldo_proprio: Valor
    saldo_full: Valor


class Inventario(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cnpj: CNPJ
    data_referencia: date
    fonte: str = Field(min_length=1, max_length=500)
    itens: list[ItemInventario] = Field(max_length=50_000)


class AjusteAquisicao(BaseModel):
    model_config = ConfigDict(extra="forbid")

    recuperaveis: list[Tributo] | None = Field(default=None, max_length=8)
    fator_conversao: Annotated[Valor, Field(gt=0)] | None = None
    unidade_estoque: str | None = Field(default=None, min_length=1, max_length=30)
    sku_interno: SKU | None = None
    bem_novo: bool | None = None
    destino_elegivel: bool | None = None
    inciso_ii: Literal[
        "lei_10147_art1_i", "lei_10485_art1", "lei_10485_art3_ii", "lei_10485_art5",
        "mp_2158_35_art43", "lei_9532_art53", "lei_12402_art6_ii",
    ] | None = None
    percentual_vedacao_parcial: Annotated[Valor, Field(le=100)] | None = None
    credito_anterior_pis_cofins: bool | None = None
    pis_importacao_pago_unidade: Valor | None = None
    cofins_importacao_pago_unidade: Valor | None = None
    quantidade_importada_comprovada: Valor | None = None
    adicional_cofins_excluido: bool | None = None


class NovaConsulta(BaseModel):
    model_config = ConfigDict(extra="forbid")

    empresa_id: CNPJ
    modo: Literal["atual", "inventario_2026", "definitivo"] = "atual"
    data_inicio: date | None = None
    data_fim: date | None = None
    regime: Literal["lucro_real", "lucro_presumido", "simples", "simples_hibrido", "desconhecido"] = "desconhecido"
    pis_cofins_2026: Literal["cumulativo", "nao_cumulativo", "simples", "desconhecido"] = "desconhecido"
    cbs_regular_2027: bool | None = None
    recuperaveis: list[Tributo] | None = Field(default=None, max_length=8)
    ajustes_aquisicao: dict[AjusteId, AjusteAquisicao] = Field(default_factory=dict, max_length=50_000)
    inventario: Inventario | None = None


async def _em_thread(fn, *args, **kwargs):
    return await asyncio.to_thread(with_request_context(fn), *args, **kwargs)


def _lojas_autorizadas(client_id):
    central = session_client(client_id)
    if central is not None and not any(central.permissions.get(campo) is True for campo in PermissaoFiscal):
        raise HTTPException(403, "Além de Estoque, a sessão central precisa de acesso fiscal do Bling em Vendas, Etiquetas ou Impostos.")
    try:
        return listar_conexoes_cbs(client_id, atualizar_acessos=True)
    except BlingCBSError as exc:
        raise HTTPException(exc.status_code, exc.mensagem) from None


def _identificar_empresas(conexoes):
    por_cnpj = defaultdict(list)
    pendencias = []
    for conexao in conexoes:
        try:
            identidade = BlingCBS(conexao).identificar()
        except BlingCBSError as exc:
            pendencias.append(f"{conexao.loja}: {exc.mensagem}")
            continue
        cnpj = identidade["cnpj"]
        por_cnpj[cnpj].append((identidade, conexao))
    empresas = []
    for cnpj, contas in por_cnpj.items():
        conta, conexao = contas[0]
        if len(contas) > 1 and (not conta.get("id") or len({x["id"] for x, _ in contas}) > 1):
            pendencias.append(f"{conta['nome']}: há contas Bling diferentes para o mesmo CNPJ. Concilie a origem do estoque.")
            continue
        empresa = {
            "id": cnpj, "cnpj": cnpj, "nome": conta["nome"], "lojas": [c.loja for _, c in contas],
            "vinculo": conexao.vinculo, "store_ids_bling": [c.store_id for _, c in contas],
        }
        if conta.get("fonte_identidade") == "nfe_mercado_livre":
            empresa["identificacao"] = conta["fonte_identidade"]
            empresa["vinculos_identidade"] = {conexao.store_id: conta["vinculo_mercado_livre"]}
        empresas.append((empresa, conexao))
    return sorted(empresas, key=lambda par: (par[0]["nome"], par[0]["id"])), pendencias


def _db(client_id):
    return ConsultasCBS(get_tenant_path(client_id))


def _conexao_do_registro(registro, conexoes, dados):
    lojas_identificadas = dados.get("vinculos_identidade", {})
    return next((
        conexao for conexao in conexoes
        if conexao.vinculo == registro["vinculo"] and (
            not lojas_identificadas or conexao.store_id in lojas_identificadas
        )
    ), None)


def _vinculos_full(dados):
    return dados.get("vinculos_estoque_full", {}) | dados.get("vinculos_identidade", {})


def _conserva_vinculos(esperados, atuais):
    return all(atuais.get(loja) == vinculo for loja, vinculo in esperados.items())


def _periodo_padrao(hoje):
    return INICIO_PADRAO_COMPRAS, min(hoje, FECHAMENTO)


def _validar(nova):
    hoje = datetime.now(FUSO_BRASIL).date()
    inicio_padrao, limite = _periodo_padrao(hoje)
    inicio, fim = nova.data_inicio or inicio_padrao, nova.data_fim or limite
    if nova.modo == "definitivo":
        raise HTTPException(409, "A apuração definitiva depende de inventário fiscal e validação contábil. As consultas CBS atuais geram simulação e memória de cálculo.")
    if not date(2002, 1, 1) <= inicio <= fim <= limite:
        raise HTTPException(422, "Informe um período de compras válido entre 01/01/2002 e a data de corte.")
    if nova.modo == "atual":
        if nova.inventario is not None:
            raise HTTPException(422, "Selecione o modo de inventário para usar um estoque documentado.")
        return inicio, fim
    if hoje <= FECHAMENTO:
        raise HTTPException(409, "O inventário de encerramento pode ser analisado após 31/12/2026.")
    inv = nova.inventario
    if inv is None or inv.data_referencia != FECHAMENTO or inv.cnpj != nova.empresa_id:
        raise HTTPException(422, "Envie o inventário de 31/12/2026 com o CNPJ da empresa selecionada.")
    if not inv.fonte.strip() or len({r.sku for r in inv.itens}) != len(inv.itens):
        raise HTTPException(422, "Informe a fonte do inventário e consolide uma linha por SKU para este CNPJ.")
    return inicio, fim


def _iniciar(db, consulta_id, conexao):
    Thread(target=with_request_context(executar_consulta), args=(db, consulta_id, conexao), daemon=True).start()


@router.get("/empresas")
async def cbs_empresas(response: Response, client_id: str = Depends(get_tenant_id)):
    response.headers["Cache-Control"] = "no-store"
    conexoes = await _em_thread(_lojas_autorizadas, client_id)
    empresas, pendencias = await _em_thread(_identificar_empresas, conexoes)
    hoje = datetime.now(FUSO_BRASIL).date()
    inicio, fim = _periodo_padrao(hoje)
    return {
        "empresas": [
            {k: v for k, v in e.items() if k not in {"vinculo", "store_ids_bling", "vinculos_identidade"}}
            for e, _ in empresas
        ],
        "pendencias": pendencias,
        "periodo_padrao": {"data_inicio": inicio, "data_fim": fim},
        "inventario_disponivel": hoje > FECHAMENTO,
    }


@router.get("/consultas")
async def cbs_listar_consultas(empresa_id: CNPJ, response: Response, client_id: str = Depends(get_tenant_id)):
    response.headers["Cache-Control"] = "no-store"
    conexoes = await _em_thread(_lojas_autorizadas, client_id)
    db = await _em_thread(_db, client_id)
    registros = await _em_thread(db.listar, empresa_id, {c.vinculo for c in conexoes})
    com_vinculos = []
    for registro in registros:
        dados = json.loads(registro["dados"])
        if _conexao_do_registro(registro, conexoes, dados) is not None:
            com_vinculos.append((registro, _vinculos_full(dados)))
    lojas = {loja for _, vinculos in com_vinculos for loja in vinculos}
    atuais = await _em_thread(vinculos_mercado_livre, client_id, lojas) if lojas else {}
    return {"consultas": [
        resposta_consulta(r, incluir_linhas=False)
        for r, vinculos in com_vinculos if _conserva_vinculos(vinculos, atuais)
    ]}


@router.post("/consultas", status_code=202)
async def cbs_iniciar_consulta(nova: NovaConsulta, response: Response, client_id: str = Depends(get_tenant_id)):
    response.headers["Cache-Control"] = "no-store"
    inicio, fim = _validar(nova)
    conexoes = await _em_thread(_lojas_autorizadas, client_id)
    empresas, _ = await _em_thread(_identificar_empresas, conexoes)
    for empresa, conexao in empresas:
        if empresa["id"] == nova.empresa_id:
            break
    else:
        raise HTTPException(404, "Empresa não identificada dentre as conexões autorizadas do Bling.")
    db = await _em_thread(_db, client_id)
    config = nova.model_dump(mode="json")
    config.update(data_inicio=inicio.isoformat(), data_fim=fim.isoformat())
    config["ajustes_aquisicao"] = {
        chave: {k: v for k, v in ajuste.items() if v is not None} for chave, ajuste in config["ajustes_aquisicao"].items()
    }
    try:
        consulta_id = await _em_thread(db.criar, empresa, config)
    except ConsultaAtiva:
        raise HTTPException(409, "Já existe uma consulta ativa para esta empresa.") from None
    _iniciar(db, consulta_id, conexao)
    return resposta_consulta(await _em_thread(db.obter, consulta_id))


async def _consulta_autorizada(client_id, consulta_id):
    conexoes = await _em_thread(_lojas_autorizadas, client_id)
    db = await _em_thread(_db, client_id)
    registro = await _em_thread(db.obter, consulta_id)
    dados = json.loads(registro["dados"]) if registro is not None else {}
    conexao = _conexao_do_registro(registro, conexoes, dados) if registro is not None else None
    if conexao is None:
        raise HTTPException(404, "Consulta CBS não encontrada para as empresas autorizadas nesta sessão.")
    vinculos = _vinculos_full(dados)
    if vinculos and not _conserva_vinculos(vinculos, await _em_thread(vinculos_mercado_livre, client_id, vinculos.keys())):
        raise HTTPException(404, "Consulta CBS indisponível para os vínculos atuais do Mercado Livre.")
    return db, registro, conexao


@router.get("/consultas/{consulta_id}")
async def cbs_obter_consulta(consulta_id: ConsultaId, response: Response, client_id: str = Depends(get_tenant_id)):
    response.headers["Cache-Control"] = "no-store"
    _, registro, _ = await _consulta_autorizada(client_id, consulta_id)
    return await _em_thread(resposta_consulta, registro)


@router.post("/consultas/{consulta_id}/interromper")
async def cbs_interromper_consulta(consulta_id: ConsultaId, response: Response, client_id: str = Depends(get_tenant_id)):
    response.headers["Cache-Control"] = "no-store"
    db, _, _ = await _consulta_autorizada(client_id, consulta_id)
    await _em_thread(db.interromper, consulta_id)
    return resposta_consulta(await _em_thread(db.obter, consulta_id))


@router.post("/consultas/{consulta_id}/retomar", status_code=202)
async def cbs_retomar_consulta(consulta_id: ConsultaId, response: Response, client_id: str = Depends(get_tenant_id)):
    response.headers["Cache-Control"] = "no-store"
    db, registro, conexao = await _consulta_autorizada(client_id, consulta_id)
    if consulta_full_legada(json.loads(registro["dados"])):
        raise HTTPException(409, AVISO_FULL_LEGADO)
    try:
        retomada = await _em_thread(db.retomar, registro)
    except ConsultaAtiva:
        raise HTTPException(409, "Já existe uma consulta ativa para esta empresa.") from None
    if not retomada:
        raise HTTPException(409, "Apenas uma consulta interrompida ou com falha pode ser retomada.")
    _iniciar(db, consulta_id, conexao)
    return resposta_consulta(await _em_thread(db.obter, consulta_id))


@router.get("/consultas/{consulta_id}/exportar")
async def cbs_exportar_consulta(consulta_id: ConsultaId, client_id: str = Depends(get_tenant_id)):
    _, registro, _ = await _consulta_autorizada(client_id, consulta_id)
    csv_bytes = await _em_thread(exportar_consulta, registro)
    return Response(
        csv_bytes, media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="credito-cbs-{consulta_id}.csv"', "Cache-Control": "no-store"},
    )
