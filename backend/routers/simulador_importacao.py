"""Simulações efêmeras do cliente autenticado."""

from fastapi import APIRouter, Depends, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from backend.schemas.simulador_importacao import ConsultaTarifas, SimulacaoImportacao
from backend.services.impostos_context import get_tenant_id
from backend.services.simulador_importacao import simular_importacao
from backend.services.simulador_planilha import MAX_BYTES, ler_planilha
from backend.services.simulador_tarifas import buscar_tarifas

router = APIRouter(prefix="/api/simulador/importacao")


@router.post("/planilha", dependencies=[Depends(get_tenant_id)])
async def importar_planilha_simulador(request: Request):
    conteudo = bytearray()
    async for bloco in request.stream():
        if len(conteudo) + len(bloco) > MAX_BYTES:
            raise HTTPException(413, "A planilha excede 5 MB.")
        conteudo.extend(bloco)
    try:
        return await run_in_threadpool(ler_planilha, bytes(conteudo))
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None


@router.post("/tarifas")
def consultar_tarifas_simulador(req: ConsultaTarifas, client_id: str = Depends(get_tenant_id)):
    return buscar_tarifas(client_id, set(req.ncms))


@router.post("/calcular")
def calcular_importacao_simulador(req: SimulacaoImportacao, client_id: str = Depends(get_tenant_id)):
    try:
        return simular_importacao(req, client_id)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
