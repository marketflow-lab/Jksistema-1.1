"""Importacoes router definitions."""

from __future__ import annotations

from types import ModuleType
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query

from backend.services.importacoes_foto_navio import buscar_foto_navio
from backend.services.importacoes_mapa_navio import rastrear_posicao_mais_recente
from backend.services.importacoes_programacao_yang_ming import buscar_programacao_yang_ming
from backend.services.importacoes_rota_maritima import (
    MAX_PONTOS_NAVIO,
    calcular_rota_maritima,
    comparar_destino_ais,
)
from backend.services.importacoes_tracking import (
    ErroRastreamentoNavio,
    rastrear_navio_datalastic,
)


router = APIRouter(tags=["importacoes"])


def create_importacoes_router(_legacy_module: ModuleType | None = None) -> APIRouter:
    importacoes_router = APIRouter(tags=["importacoes"])

    def api_importacoes_rastrear_navio(
        imo: str = "",
        mmsi: str = "",
        mapa: bool = False,
        porto_destino: Annotated[str | None, Query(max_length=120)] = None,
    ):
        try:
            if mapa:
                posicao = rastrear_posicao_mais_recente(imo=imo, mmsi=mmsi)
                if porto_destino is None:
                    return posicao
                destino_ais = (posicao.get("viagem") or {}).get("destino")
                return {**posicao, "comparacao_destino": comparar_destino_ais(destino_ais, porto_destino)}
            return rastrear_navio_datalastic(imo=imo, mmsi=mmsi)
        except ErroRastreamentoNavio as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={"codigo": exc.codigo, "mensagem": exc.mensagem},
            ) from exc

    def api_importacoes_foto_navio(imo: str = ""):
        return {"foto": buscar_foto_navio(imo)}

    def api_importacoes_rota_maritima(
        origem: Annotated[str, Query(min_length=1, max_length=100)],
        destino: Annotated[str, Query(min_length=1, max_length=100)],
        via: Annotated[list[str] | None, Query(max_length=MAX_PONTOS_NAVIO)] = None,
    ):
        if not via:
            return {"rota": calcular_rota_maritima(origem, destino)}
        pontos = []
        try:
            if len(via) > MAX_PONTOS_NAVIO:
                raise ValueError
            for ponto in via:
                if len(ponto) > 64:
                    raise ValueError
                latitude, longitude = map(float, ponto.split(","))
                if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
                    raise ValueError
                pontos.append((latitude, longitude))
        except ValueError as exc:
            raise HTTPException(
                status_code=422,
                detail="Informe pontos marítimos válidos no formato latitude,longitude.",
            ) from exc
        return {"rota": calcular_rota_maritima(origem, destino, pontos_navio=tuple(pontos))}

    def api_importacoes_programacao_yang_ming(
        navio: Annotated[str, Query(max_length=100)] = "",
        imo: Annotated[str, Query(pattern=r"^[0-9]{7}$")] = "",
        viagem: Annotated[str, Query(max_length=100)] = "",
        origem: Annotated[str, Query(max_length=100)] = "",
        destino: Annotated[str, Query(max_length=100)] = "",
    ):
        programacao = buscar_programacao_yang_ming(
            nome_navio=navio,
            imo=imo,
            viagem=viagem,
            origem=origem,
            destino=destino,
        )
        return {"programacao": programacao}

    dependency = getattr(_legacy_module, "get_tenant_id", None) if _legacy_module else None
    dependencies = [Depends(dependency)] if callable(dependency) else []
    importacoes_router.add_api_route(
        "/api/importacoes/rastreamento/navio",
        api_importacoes_rastrear_navio,
        methods=["GET"],
        name="api_importacoes_rastrear_navio",
        dependencies=dependencies,
    )
    importacoes_router.add_api_route(
        "/api/importacoes/rastreamento/navio/foto",
        api_importacoes_foto_navio,
        methods=["GET"],
        name="api_importacoes_foto_navio",
        dependencies=dependencies,
    )
    importacoes_router.add_api_route(
        "/api/importacoes/rastreamento/rota",
        api_importacoes_rota_maritima,
        methods=["GET"],
        name="api_importacoes_rota_maritima",
        dependencies=dependencies,
    )
    importacoes_router.add_api_route(
        "/api/importacoes/rastreamento/programacao-yang-ming",
        api_importacoes_programacao_yang_ming,
        methods=["GET"],
        name="api_importacoes_programacao_yang_ming",
        dependencies=dependencies,
    )
    return importacoes_router


__all__ = ["create_importacoes_router"]
