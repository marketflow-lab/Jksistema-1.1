"""Manual public-question generation and sending."""

from __future__ import annotations


from fastapi import Depends, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from backend.modules.perguntas_pos_venda.endpoints.runtime import runtime_adapter
from backend.modules.perguntas_pos_venda.endpoints.security import get_tenant_id
from backend.schemas import PerguntasEnviarRespostaRequest, PerguntasGerarRespostaRequest
from backend.services import perguntas_pos_venda_codex, perguntas_generation_preflight
from backend.services.perguntas_pos_venda_state import ML_RESPOSTA_PERGUNTA_MAX_CHARS, PerguntasIARespostaIndisponivel
from backend.modules.perguntas_pos_venda.endpoints.jobs import (
    _customer_reply_wait_or_raise,
)
from backend.modules.perguntas_pos_venda.endpoints.questions_loading_support import resolve_scope, validate_id
from backend.services.perguntas_loading_transport import read_budget
from backend.services.cadastro_compatibilidade import resolver_loja_ativa_para_leitura
from backend.modules.perguntas_pos_venda.ai.catalog_context import bind_official_listing_catalog_identity
from backend.services.perguntas_store_config import obter_cfg_ml_snapshot
from backend.modules.perguntas_pos_venda.research_failures import MANUAL_RESEARCH_RECOVERY, safe_research_failures

_ml_api_item = runtime_adapter("_ml_api_item")
_ml_api_item_com_oauth_tenant = runtime_adapter("_ml_api_item_com_oauth_tenant")
_ml_api_request = runtime_adapter("_ml_api_request")
_ml_extrair_sku = runtime_adapter("_ml_extrair_sku")
_ml_perguntas_completar_skus_itens = runtime_adapter("_ml_perguntas_completar_skus_itens")
_obter_cfg_ml = runtime_adapter("_obter_cfg_ml")
_perguntas_ia_enviar_resposta_ml = runtime_adapter("_perguntas_ia_enviar_resposta_ml")
_perguntas_ia_gerar_resposta = runtime_adapter("_perguntas_ia_gerar_resposta")
_perguntas_ia_marcar_processada = runtime_adapter("_perguntas_ia_marcar_processada")
_perguntas_ia_memoria_registrar_resposta_aprovada = runtime_adapter("_perguntas_ia_memoria_registrar_resposta_aprovada")
_perguntas_ia_resolver_aprovacoes_pendentes = runtime_adapter("_perguntas_ia_resolver_aprovacoes_pendentes")
_perguntas_ia_state_carregar = runtime_adapter("_perguntas_ia_state_carregar")
_perguntas_ia_state_salvar = runtime_adapter("_perguntas_ia_state_salvar")
logger = runtime_adapter("logger")


def _manual_generation_scope(
    request: Request | None,
    client_id: str,
    store_id: str,
    store_name: str,
):
    if request is None:
        return None
    exact_store_id = str(store_id or "").strip()
    if not exact_store_id:
        exact_store_id = str(
            resolver_loja_ativa_para_leitura(client_id, store_name).get("store_id") or ""
        ).strip()
    if not exact_store_id:
        raise HTTPException(status_code=400, detail="Informe o store_id exato da loja.")
    scope = resolve_scope(request, client_id, exact_store_id)
    return scope


def _manual_generation_context(canonical, contexto):
    context_status = canonical.get("context_status") or {}
    warnings = ([perguntas_generation_preflight.HISTORY_TRUNCATED_WARNING]
                if canonical.get("history_truncated") else [])
    if context_status.get("warning"):
        warnings.append(str(context_status["warning"]))
    hub_status = perguntas_pos_venda_codex.context_hub_status(
        contexto if isinstance(contexto, dict) else {}
    )
    if hub_status.get("warning"):
        warnings.append(str(hub_status["warning"]))
    if isinstance(contexto, dict):
        contexto["context_status"] = context_status
        contexto["context_hub_status"] = hub_status
    return context_status, hub_status, warnings


def ml_perguntas_gerar_resposta_manual(
    req: PerguntasGerarRespostaRequest,
    request: Request,
    client_id: str = Depends(get_tenant_id),
):
    # Compatibility for both historical direct-call orders used internally.
    if isinstance(req, Request):
        req, request = request, req
    elif isinstance(request, str):
        client_id, request = request, None
    loja = str(req.loja or "").strip()
    pergunta = req.pergunta if isinstance(req.pergunta, dict) else {}
    resposta_atual = str(req.resposta_atual or "")
    if resposta_atual.strip():
        pergunta = {**pergunta, "_resposta_atual": resposta_atual}
    orientacao_usuario = str(req.orientacao_usuario or "").strip()
    if orientacao_usuario:
        pergunta = {**pergunta, "_orientacao_usuario": orientacao_usuario[:1200]}
    if not loja:
        raise HTTPException(status_code=400, detail="Informe a loja.")
    if not str(pergunta.get("id") or "").strip():
        raise HTTPException(status_code=400, detail="Informe a pergunta.")

    scope = _manual_generation_scope(request, client_id, str(req.store_id or ""), loja)
    loja = scope.name
    canonical = perguntas_generation_preflight.load_context(request, scope, str(pergunta["id"]))
    pergunta = dict(canonical["question"])
    if resposta_atual.strip():
        pergunta["_resposta_atual"] = resposta_atual
    if orientacao_usuario:
        pergunta["_orientacao_usuario"] = orientacao_usuario[:1200]

    if perguntas_pos_venda_codex.enabled():
        generation_session = perguntas_generation_preflight.remember_session(
            request, scope, str(pergunta["id"]), canonical,
        )
        job = perguntas_pos_venda_codex.create_job(
            client_id=client_id,
            task_type="question",
            store=loja,
            subject_key=str(pergunta.get("id") or "").strip(),
            request={
                "_generation_session": generation_session,
                "question_text": str(pergunta.get("text") or ""),
                "item_id": str(
                    pergunta.get("item_id") or (canonical.get("item") or {}).get("id") or ""
                ),
                "resposta_atual": resposta_atual,
                "orientacao_usuario": orientacao_usuario,
                "sku": str(pergunta.get("item_sku") or pergunta.get("sku") or ""),
            },
            store_id=scope.store_id if scope is not None else "",
            seller_id=scope.seller_id if scope is not None else "",
            site_id=scope.site_id if scope is not None else "",
            channel="app",
            created_by=scope.username,
        )
        if req.async_mode:
            return jsonable_encoder(job)
        job = _customer_reply_wait_or_raise(client_id, job)
        if str(job.get("status") or "") != "completed":
            return jsonable_encoder(job)
        result = job.get("result") if isinstance(job.get("result"), dict) else {}
        return jsonable_encoder({
            **job,
            "success": bool(
                job.get("success", str(job.get("status") or "") == "completed")
            ) and not bool(job.get("blocked_without_draft")),
            "loja": loja,
            "question_id": str(pergunta.get("id") or "").strip(),
            "resposta": result.get("resposta") or "",
            "contexto": result.get("contexto") or {},
            "job_id": job.get("job_id") or "",
            "agent_state": job.get("agent_state") or "aguardando_aprovacao",
            "subquestions": job.get("subquestions") or [],
            "evidence_status": job.get("evidence_status") or [],
            "data_sufficient": bool(job.get("data_sufficient")),
            "proposal_version": job.get("proposal_version") or 1,
            "warnings": job.get("warnings") or [],
            "context_status": (result.get("contexto") or {}).get("context_status") or {},
        })

    cfg = _obter_cfg_ml(client_id, loja, store_id=scope.store_id)
    item_id = str(pergunta.get("item_id") or "").strip()
    item = dict(canonical["item"])
    official_current_listing = True
    bind_official_listing_catalog_identity(
        client_id, loja, cfg, pergunta, item if official_current_listing else {}, extract_sku=_ml_extrair_sku,
    )
    if item and not _ml_extrair_sku(item):
        item = _ml_perguntas_completar_skus_itens(client_id, loja, cfg, [item])[0]
    item["_ppv_official_current_listing"] = official_current_listing
    pergunta["_manual_research_recovery"] = MANUAL_RESEARCH_RECOVERY

    try:
        resposta, cfg, contexto = _perguntas_ia_gerar_resposta(client_id, loja, cfg, pergunta, item)
    except PerguntasIARespostaIndisponivel as exc:
        failures = safe_research_failures(getattr(exc, "research_failures", None))
        if failures:
            return JSONResponse(
                status_code=503,
                content={
                    "detail": "A pesquisa nao permitiu concluir um rascunho para revisao.",
                    "research_failures": failures,
                },
            )
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    context_status, hub_status, warnings = _manual_generation_context(canonical, contexto)
    return {
        "success": True, "loja": loja,
        "question_id": str(pergunta.get("id") or "").strip(),
        "resposta": resposta, "contexto": contexto, "warnings": warnings,
        "context_status": context_status,
        "context_hub_status": hub_status,
    }


_ML_ITEM_INACTIVE = "ml_item_inactive"
_ML_ACTIVE_ITEM_REQUIRED = "O Mercado Livre só permite responder quando o anúncio está ativo."
_ML_LISTING_STATUS_MESSAGES = {
    "paused": "Anúncio pausado no Mercado Livre.",
    "closed": "Anúncio encerrado no Mercado Livre.",
    "under_review": "Anúncio em análise pelo Mercado Livre.",
    "inactive": "Anúncio desativado no Mercado Livre.",
}
_ML_LISTING_REASON_MESSAGES = {
    "paused": {
        "out_of_stock": "Anúncio pausado por falta de estoque no Mercado Livre.",
        "paused_by_seller": "Anúncio pausado pelo vendedor no Mercado Livre.",
        "picture_downloading_pending": "Anúncio pausado enquanto o Mercado Livre carrega as fotos.",
    },
    "closed": {
        "expired": "Anúncio encerrado no Mercado Livre porque o prazo da publicação terminou.",
    },
    "under_review": {
        "forbidden": "Anúncio desativado pelo Mercado Livre.",
        "waiting_for_patch": "Anúncio em análise pelo Mercado Livre, aguardando correções.",
        "pending_documentation": "Anúncio em análise pelo Mercado Livre, com documentação pendente.",
    },
}


def _motivo_anuncio_inativo_ml(client_id: str, loja: str, cfg: dict, question_id: str) -> str:
    store_id = str(cfg.get("_store_id_context") or "").strip()
    seller_id = str(cfg.get("user_id") or "").strip()
    site_id = str(cfg.get("site_id") or "").strip() or None
    if not store_id or not seller_id:
        return _ML_ACTIVE_ITEM_REQUIRED

    try:
        validate_id(question_id, "ID da pergunta", r"\d{1,30}")
        with read_budget(seconds=5):
            # The POST may have refreshed the token. Read the current credentials
            # for the same store and seller before consulting canonical records.
            current = obter_cfg_ml_snapshot(
                client_id, loja, store_id=store_id, seller_id=seller_id,
                site_id=site_id, require_name_match=True,
            )

            def consultar(path, *, params=None):
                response, _ = _ml_api_request(
                    client_id, loja, current, "GET", "https://api.mercadolibre.com" + path,
                    params=params, timeout=5, retry_unauthorized=False,
                )
                data = response.json() if response.status_code == 200 else None
                return data if isinstance(data, dict) else {}

            question = consultar(f"/questions/{question_id}", params={"api_version": 4})
            if str(question.get("id") or "") != question_id or str(question.get("seller_id") or "") != seller_id:
                return _ML_ACTIVE_ITEM_REQUIRED
            item_id = validate_id(question.get("item_id"), "ID do anúncio", r"[A-Z]{3}\d{1,20}")
            current_site = str(current.get("site_id") or "").strip()
            if current_site and item_id[:3] != current_site:
                return _ML_ACTIVE_ITEM_REQUIRED

            item = consultar(f"/items/{item_id}")
            if (item.get("id") != item_id
                    or str(item.get("seller_id") or "") != seller_id
                    or str(item.get("site_id") or item_id[:3]) != item_id[:3]):
                return _ML_ACTIVE_ITEM_REQUIRED
    except Exception:
        # The confirmed refusal still applies if its extra context is unavailable.
        return _ML_ACTIVE_ITEM_REQUIRED

    status = str(item.get("status") or "").strip().lower()
    sub_status = item.get("sub_status")
    if isinstance(sub_status, list):
        for reason, message in _ML_LISTING_REASON_MESSAGES.get(status, {}).items():
            if reason in sub_status:
                return message
    return _ML_LISTING_STATUS_MESSAGES.get(status, _ML_ACTIVE_ITEM_REQUIRED)


def _registrar_memoria_resposta_manual(
    client_id: str,
    loja: str,
    question_id: str,
    resposta: str,
    req: PerguntasEnviarRespostaRequest,
    resolvidas: list[dict],
) -> None:
    try:
        if resolvidas:
            for approval in resolvidas:
                registrado = _perguntas_ia_memoria_registrar_resposta_aprovada(
                    client_id,
                    loja,
                    resposta,
                    approval=approval,
                    origem="manual_com_aprovacao",
                    question_id=question_id,
                )
                if not registrado:
                    _perguntas_ia_memoria_registrar_resposta_aprovada(
                        client_id,
                        loja,
                        resposta,
                        pergunta=req.pergunta if isinstance(req.pergunta, dict) else {},
                        origem="manual_com_aprovacao",
                        sku=req.sku,
                        item_id=req.item_id,
                        question_id=question_id,
                    )
        else:
            _perguntas_ia_memoria_registrar_resposta_aprovada(
                client_id,
                loja,
                resposta,
                pergunta=req.pergunta if isinstance(req.pergunta, dict) else {},
                origem="manual",
                sku=req.sku,
                item_id=req.item_id,
                question_id=question_id,
            )
    except Exception as exc:
        logger.warning("[ML PERGUNTAS IA] evento=registrar_memoria_manual status=erro tipo=%s", type(exc).__name__)


def ml_perguntas_responder_manual(req: PerguntasEnviarRespostaRequest, client_id: str = Depends(get_tenant_id)):
    loja = str(req.loja or "").strip()
    question_id = str(req.question_id or "").strip()
    resposta = str(req.resposta or "")
    if not loja:
        raise HTTPException(status_code=400, detail="Informe a loja.")
    if not question_id:
        raise HTTPException(status_code=400, detail="Informe a pergunta.")
    if not resposta.strip():
        raise HTTPException(status_code=400, detail="Informe a resposta.")

    # Resolve published identity/credentials without a store maintenance write.
    # All preparation failures stay before the single remote publication.
    cfg = obter_cfg_ml_snapshot(
        client_id, loja, store_id=str(req.store_id or ""), require_name_match=True,
    )
    proposal_info = None
    if str(req.proposal_id or "").strip():
        try:
            proposal_info = perguntas_pos_venda_codex.approve_or_refresh_proposal(
                client_id=client_id,
                proposal_id=str(req.proposal_id or "").strip(),
                proposal_version=int(req.proposal_version or 0),
                proposal_hash=str(req.proposal_hash or "").strip(),
                answer=resposta,
                store=loja,
                subject_key=question_id,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Proposta de resposta nao encontrada.") from exc
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    if proposal_info:
        proposal_store_id = str((proposal_info.get("job") or {}).get("store_id") or "")
        if proposal_store_id and proposal_store_id != str(cfg.get("_store_id_context") or ""):
            raise HTTPException(status_code=403, detail="A proposta nao pertence a esta loja.")
    try:
        resposta_ml, cfg = _perguntas_ia_enviar_resposta_ml(client_id, loja, cfg, question_id, resposta)
    except Exception as error:
        if proposal_info:
            try:
                perguntas_pos_venda_codex.mark_verified(
                    client_id=client_id,
                    job_id=str(req.proposal_id or ""),
                    success=False,
                )
            except Exception:
                logger.warning("[ML PERGUNTAS] evento=registrar_falha_envio status=erro")
        if isinstance(error, HTTPException) and isinstance(error.detail, str) and any(
            part.strip().rstrip(".").casefold() == "item must be active" for part in error.detail.split("|")
        ):
            raise HTTPException(
                status_code=error.status_code,
                detail={"code": _ML_ITEM_INACTIVE, "message": _motivo_anuncio_inativo_ml(client_id, loja, cfg, question_id)},
                headers=error.headers,
            ) from error
        raise
    # Mercado Livre confirmed the POST. Local bookkeeping must not report a
    # send failure and invite the operator to publish the same answer again.
    warnings = []
    if proposal_info:
        try:
            perguntas_pos_venda_codex.mark_verified(
                client_id=client_id,
                job_id=str(req.proposal_id or ""),
                success=True,
                evidence={"question_id": question_id, "mercadolivre": resposta_ml},
            )
        except Exception:
            warnings.append("local_verification_pending")
            logger.warning("[ML PERGUNTAS] evento=registrar_confirmacao_envio status=erro")
    resolvidas = []
    try:
        resolvidas = _perguntas_ia_resolver_aprovacoes_pendentes(
            client_id,
            loja,
            question_id=question_id,
            status="sent_manual",
            motivo="pergunta_respondida_manualmente",
            resposta=resposta,
        )
    except Exception:
        warnings.append("local_approvals_pending")
        logger.warning("[ML PERGUNTAS] evento=registrar_aprovacoes_envio status=erro")
    _registrar_memoria_resposta_manual(client_id, loja, question_id, resposta, req, resolvidas)
    try:
        state = _perguntas_ia_state_carregar(client_id)
        _perguntas_ia_marcar_processada(state, loja, question_id, "sent_manual")
        _perguntas_ia_state_salvar(client_id, state)
    except Exception:
        warnings.append("local_state_pending")
        logger.warning("[ML PERGUNTAS] evento=registrar_estado_envio status=erro")
    return {
        "success": True,
        "loja": loja,
        "question_id": question_id,
        "resposta": resposta,
        "mercadolivre": resposta_ml,
        "warnings": warnings,
        "proposal_version": (proposal_info or {}).get("proposal_version") if proposal_info else None,
        "proposal_hash": (proposal_info or {}).get("proposal_hash") if proposal_info else "",
    }


__all__ = [
    "ml_perguntas_gerar_resposta_manual",
    "ml_perguntas_responder_manual",
]
