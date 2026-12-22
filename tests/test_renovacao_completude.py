"""Renovacao completeness checks, with all remote boundaries simulated."""

import copy
from types import SimpleNamespace

import pytest
import requests
from fastapi import HTTPException

from backend.services import central_accounts_client
from backend.services import renovacao_promocoes as operations
from backend.services import renovacao_promocoes_helpers as helpers


TENANT = "tenant-completude-test"
STORE = "loja-completude-test"
SOURCE = "C-MLB998000001"
DESTINATION = "C-MLB998000002"
OTHER_CAMPAIGN = "C-MLB998000003"
CFG = {"user_id": 123, "site_id": "MLB"}
IDS = [f"MLB{998100000 + index}" for index in range(908)]


def _entry(item_id, status="started", **changes):
    return {
        "id": item_id, "item_id": item_id, "campaign_id": SOURCE,
        "promotion_type": "SELLER_CAMPAIGN", "status": status,
        "price": 80, "original_price": 100, "discount_percentage": 20,
        **changes,
    }


def _snapshot(item_ids):
    return [{"id": item} for item in item_ids], {item: _entry(item) for item in item_ids}


def _campaigns(include_destination=False):
    result = [{
        "id": SOURCE, "name": "Promo Outubro", "promotion_type": "SELLER_CAMPAIGN",
        "active_count": 908, "programmed_count": 0, "total_count": 908,
        "start_date": "2030-10-01T00:00:00", "finish_date": "2030-11-01T00:00:00",
    }]
    if include_destination:
        result.append({
            "id": DESTINATION, "name": "Promo Novembro", "promotion_type": "SELLER_CAMPAIGN",
            "active_count": 0, "programmed_count": 61, "total_count": 61,
            "start_date": "2030-11-01T00:00:00", "finish_date": "2030-11-15T23:59:59",
        })
    return result


@pytest.fixture(autouse=True)
def offline_runtime(monkeypatch):
    state = {"destination": {}}

    def forbidden(*args, **kwargs):
        pytest.fail("Unexpected network or mutation outside the simulated boundary")

    def exact_item(client, store, cfg, item, **kwargs):
        assert kwargs.get("strict") is True
        assert kwargs.get("force_refresh") is True
        records = [_entry(item)]
        if item in state["destination"]:
            records.append(copy.deepcopy(state["destination"][item]))
        return records, cfg

    monkeypatch.setattr(requests.sessions.Session, "request", forbidden)
    monkeypatch.setattr(helpers.ctx, "_ml_api_request", forbidden)
    monkeypatch.setattr(helpers.ctx, "_parse_float_flex",
                        lambda value: None if value is None else float(value))
    monkeypatch.setattr(helpers.ctx, "_ml_extrair_preco_promocao_raw",
                        lambda raw, **kwargs: (raw.get("price"), raw.get("discount_percentage")))
    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", exact_item)
    monkeypatch.setattr(helpers.ctx, "_ml_listar_ids_anuncios_ativos",
                        lambda client, store, cfg, seller, **kwargs: ([], cfg))
    monkeypatch.setattr(helpers.ctx, "_ml_extrair_ids_promocoes_item",
                        lambda records: {str(entry.get("campaign_id") or entry.get("id") or "").lower()
                                         for entry in records if isinstance(entry, dict)})
    monkeypatch.setattr(helpers.ctx, "_ml_encontrar_promocao_raw_item",
                        lambda records, campaign: next((entry for entry in records
                            if isinstance(entry, dict) and
                            str(entry.get("campaign_id") or entry.get("id") or "") == campaign), {}))
    monkeypatch.setattr(helpers.ctx, "_ml_obter_item_promocao_raw",
                        lambda client, store, cfg, *args: ({}, cfg))
    monkeypatch.setattr(helpers.ctx, "_ml_buscar_itens_batch",
                        lambda client, store, cfg, items: ([{
                            "id": item, "price": 80, "original_price": 100, "currency_id": "BRL",
                        } for item in items], cfg))
    monkeypatch.setattr(helpers.ctx, "_cache_invalidar_loja", lambda *args: None)
    return state


def _patch_direct(monkeypatch, item_ids, raw=None):
    entries, default_raw = _snapshot(item_ids)
    records = raw if raw is not None else default_raw

    def direct(client, store, cfg, campaign, **kwargs):
        assert (client, store) == (TENANT, STORE)
        assert campaign == SOURCE
        return copy.deepcopy(entries), copy.deepcopy(records), cfg

    monkeypatch.setattr(helpers.ctx, "_ml_listar_itens_promocao_com_raw", direct)


def _patch_incomplete_complement(monkeypatch):
    calls = []

    def complement(client, store, cfg, campaign, ids, raw, **kwargs):
        calls.append(list(ids))
        return list(ids), dict(raw), cfg

    monkeypatch.setattr(helpers, "_renovacao_complementar_itens_campanha_por_varredura", complement)
    return calls


def _assert_incomplete(error, expected, found):
    assert error.value.status_code == 409
    assert str(expected) in str(error.value.detail)
    assert str(found) in str(error.value.detail)


def test_parallel_confirmation_preserves_the_initiating_store_session(monkeypatch):
    session = SimpleNamespace(tenant=TENANT, provider_scoped=True,
                              providers=("mercadolivre",), owns_connection=lambda store, provider: store == STORE)
    def exact_item(client, store, cfg, item, **kwargs):
        assert central_accounts_client.current_for_provider(client, "mercadolivre", store) is session
        return [_entry(item)], cfg

    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", exact_item)
    token = central_accounts_client._current.set(session)
    try:
        consultas, _ = helpers._renovacao_confirmar_lote(TENANT, STORE, CFG, IDS[:7], [SOURCE])
    finally:
        central_accounts_client._current.reset(token)
    assert {item for item, registro in consultas.items()
            if registro[SOURCE]["situacao"] == "participante"} == set(IDS[:7])


@pytest.mark.parametrize("campanha", [SOURCE, DESTINATION])
def test_ambiguous_participation_reports_exact_items_before_any_copy(monkeypatch, campanha):
    items = IDS[:3]
    _patch_direct(monkeypatch, items)
    def exact_item(client, store, cfg, item, **kwargs):
        registros = [_entry(item)]
        if item in items[1:]:
            registros.append(_entry(item, "desconhecido", campaign_id=campanha))
        return registros, cfg

    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", exact_item)
    monkeypatch.setattr(operations, "_renovacao_adicionar_item_campanha",
                        lambda *a, **kw: pytest.fail("A copia com pendencias chegou ao destino"))
    with pytest.raises(helpers.RenovacaoParticipacaoInconclusiva) as error:
        operations._renovacao_copiar_mlbs_campanha(TENANT, STORE, CFG, SOURCE, DESTINATION,
                                                    expected_origem_count=len(items))
    assert error.value.status_code == 409
    assert error.value.falhas == [
        {"item_id": item, "campanha_id": campanha, "erro": "Estado de participacao nao confirmado"}
        for item in items[1:]
    ]


def test_candidate_record_is_not_a_campaign_participant():
    assert not helpers._renovacao_participante_campanha(
        _entry(IDS[0], "candidate"), SOURCE, IDS[0], contexto_campanha=True
    )


def test_exact_item_pending_record_without_offer_is_a_participant():
    raw = {"id": SOURCE, "type": "SELLER_CAMPAIGN", "status": "pending",
           "price": 80, "original_price": 100}
    assert helpers._renovacao_participante_campanha(raw, SOURCE, IDS[0])


def test_participant_gate_rejects_explicit_campaign_and_type_conflicts():
    assert not helpers._renovacao_participante_campanha(
        _entry(IDS[0], campaign_id=OTHER_CAMPAIGN), SOURCE, IDS[0], contexto_campanha=True
    )
    assert not helpers._renovacao_participante_campanha(
        _entry(IDS[0], promotion_type="SMART"), SOURCE, IDS[0], contexto_campanha=True
    )


def test_partial_61_of_908_still_incomplete_after_complement_raises_409(monkeypatch):
    _patch_direct(monkeypatch, IDS[:61])
    scans = _patch_incomplete_complement(monkeypatch)
    with pytest.raises(HTTPException) as error:
        helpers._renovacao_listar_itens_campanha(
            TENANT, STORE, CFG, SOURCE, "SELLER_CAMPAIGN", expected_count=908
        )
    _assert_incomplete(error, 908, 61)
    assert len(scans) == 1
    assert set(scans[0]) == set(IDS[:61])


def test_partial_page_is_completed_before_any_item_mutation(monkeypatch, offline_runtime):
    _patch_direct(monkeypatch, IDS[:61])
    state = {"completed": False, "mutations": []}

    def complement(client, store, cfg, campaign, ids, raw, **kwargs):
        assert len(ids) == 61
        assert not state["mutations"]
        state["completed"] = True
        _, complete_raw = _snapshot(IDS)
        return list(IDS), complete_raw, cfg

    def apply(client, store, cfg, item, *args, **kwargs):
        assert state["completed"]
        state["mutations"].append(item)
        offline_runtime["destination"][item] = _entry(item, "pending", campaign_id=DESTINATION)
        return True, "", cfg

    monkeypatch.setattr(helpers, "_renovacao_complementar_itens_campanha_por_varredura", complement)
    monkeypatch.setattr(operations, "_renovacao_adicionar_item_campanha", apply)
    result, _ = operations._renovacao_copiar_mlbs_campanha(
        TENANT, STORE, CFG, SOURCE, DESTINATION,
        expected_origem_count=908, verificar_destino=False,
    )
    assert result["total_origem"] == 908
    assert result["incluidos"] == 908
    assert result["falhas_total"] == 0
    assert set(state["mutations"]) == set(IDS)


def _varredura_com_erro_400(monkeypatch, *, direto=False, mensagem="The item condition must be new"):
    from backend.services import mercadolivre_legacy_promocoes as leitor

    _patch_direct(monkeypatch, [IDS[0], IDS[2]] if direto else IDS[:1])
    monkeypatch.setattr(helpers.ctx, "_ml_listar_ids_anuncios_ativos",
                        lambda client, store, cfg, seller, **kw: (IDS[:6], cfg))
    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", leitor._ml_obter_promocoes_item)
    monkeypatch.setattr(leitor, "ML_ITEM_PROMOTIONS_CACHE", {}, raising=False)
    monkeypatch.setattr(leitor, "_cache_set", lambda *args: None, raising=False)
    gravados, consultados = [], set()

    def request(client, store, cfg, method, url, **kwargs):
        item = url.rsplit("/", 1)[-1]
        if method != "GET":
            gravados.append(item)
            assert method == "POST" and kwargs["json"]["promotion_id"] == DESTINATION
            return SimpleNamespace(status_code=201), cfg
        consultados.add(item)
        if item in IDS[2:6]:
            return SimpleNamespace(status_code=400, json=lambda: {"error": "bad_request", "message": mensagem}), cfg
        registros = [_entry(item, "started" if item == IDS[0] else "pending")]
        if item in gravados:
            registros.append(_entry(item, "pending", campaign_id=DESTINATION))
        return SimpleNamespace(status_code=200, json=lambda: registros), cfg

    monkeypatch.setattr(helpers.ctx, "_ml_api_request", request)
    return gravados, consultados


def test_varredura_400_usados_fora_da_origem_nao_bloqueiam_copia_nem_conferencia(monkeypatch):
    gravados, consultados = _varredura_com_erro_400(monkeypatch)
    for conferir in (False, True):
        resultado, _ = operations._renovacao_copiar_mlbs_campanha(
            TENANT, STORE, CFG, SOURCE, DESTINATION, expected_origem_count=2, somente_conferir=conferir)
        assert consultados == set(IDS[:6])
        assert sorted(gravados) == IDS[:2]
        assert resultado["success"] is True and resultado["falhas_total"] == 0
        assert resultado["incluidos"] == (0 if conferir else 2)
        conferencia = resultado["conferencia"]
        assert conferencia["estados_origem"] == {"started": 1, "pending": 1}
        assert conferencia["confirmados"] == 2 and not conferencia["inconclusivos"]
        consultados.clear()


@pytest.mark.parametrize("cenario", [
    pytest.param({"direto": True}, id="usado-indicado-como-participante"),
    pytest.param({"mensagem": "Invalid request"}, id="falha-generica-na-varredura"),
])
def test_varredura_400_sem_prova_de_exclusao_bloqueia_antes_da_copia(monkeypatch, cenario):
    gravados, consultados = _varredura_com_erro_400(monkeypatch, **cenario)
    with pytest.raises(helpers.RenovacaoParticipacaoInconclusiva) as erro:
        operations._renovacao_copiar_mlbs_campanha(
            TENANT, STORE, CFG, SOURCE, DESTINATION, expected_origem_count=2)
    assert set(IDS[:3]) <= consultados
    assert IDS[2] in {falha["item_id"] for falha in erro.value.falhas}
    assert not gravados


def test_ausencia_na_origem_dispensa_destino_inconclusivo_e_preserva_extras(monkeypatch):
    participante, fora, extra = IDS[:3]
    _patch_direct(monkeypatch, IDS[:3], {
        participante: _entry(participante), fora: _entry(fora, "candidate"), extra: _entry(extra, "candidate"),
    })
    leituras = []

    def consultar(client, store, cfg, item, **kwargs):
        leituras.append(item)
        if item == fora:
            return [_entry(item, "candidate"), _entry(item, "desconhecido", campaign_id=DESTINATION)], cfg
        origem = [_entry(item)] if item == participante else []
        return origem + [_entry(item, "pending", campaign_id=DESTINATION)], cfg

    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", consultar)
    resultado, _ = operations._renovacao_copiar_mlbs_campanha(
        TENANT, STORE, CFG, SOURCE, DESTINATION, expected_origem_count=1)
    assert resultado["success"] and resultado["falhas_total"] == 0
    assert resultado["conferencia"]["extras_destino"] == [extra]
    assert leituras.count(fora) == 1 and leituras.count(participante) == 2


def test_candidates_do_not_make_a_partial_source_look_complete(monkeypatch):
    raw = {item: _entry(item, "started" if index < 61 else "candidate")
           for index, item in enumerate(IDS)}
    _patch_direct(monkeypatch, IDS, raw)
    scans = _patch_incomplete_complement(monkeypatch)

    def exact_item(client, store, cfg, item, **kwargs):
        assert kwargs.get("strict") is True
        assert kwargs.get("force_refresh") is True
        return [copy.deepcopy(raw[item])], cfg

    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", exact_item)
    with pytest.raises(HTTPException) as error:
        helpers._renovacao_listar_itens_campanha(
            TENANT, STORE, CFG, SOURCE, "SELLER_CAMPAIGN", expected_count=908
        )
    _assert_incomplete(error, 908, 61)
    assert set(scans[0]) == set(IDS[:61])


def test_missing_direct_raw_can_be_confirmed_pending_by_fresh_exact_item_get(monkeypatch):
    _patch_direct(monkeypatch, IDS[:1], {})
    lookups = []

    def exact_item(client, store, cfg, item, **kwargs):
        assert (client, store, item) == (TENANT, STORE, IDS[0])
        assert kwargs.get("strict") is True
        assert kwargs.get("force_refresh") is True
        lookups.append(item)
        return [{"id": SOURCE, "type": "SELLER_CAMPAIGN", "status": "pending",
                 "price": 80, "original_price": 100, "discount_percentage": 20}], cfg

    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", exact_item)
    items, raw, _ = helpers._renovacao_listar_itens_campanha(
        TENANT, STORE, CFG, SOURCE, "SELLER_CAMPAIGN", expected_count=1
    )
    assert items == [{"id": IDS[0]}]
    assert raw[IDS[0]]["status"] == "pending"
    assert lookups


def test_complement_uses_fresh_item_state_and_filters_candidates(monkeypatch):
    monkeypatch.setattr(helpers.ctx, "_ml_listar_ids_anuncios_ativos",
                        lambda client, store, cfg, seller, **kwargs: (IDS[:2], cfg))
    lookups = []

    def exact_item(client, store, cfg, item, **kwargs):
        assert kwargs.get("strict") is True
        assert kwargs.get("force_refresh") is True
        lookups.append(item)
        return [{"id": SOURCE, "type": "SELLER_CAMPAIGN",
                 "status": "pending" if item == IDS[0] else "candidate",
                 "price": 80, "original_price": 100}], cfg

    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", exact_item)
    ids, raw, _ = helpers._renovacao_complementar_itens_campanha_por_varredura(
        TENANT, STORE, CFG, SOURCE, [], {}
    )
    assert ids == IDS[:1]
    assert raw[IDS[0]]["status"] == "pending"
    assert set(lookups) == set(IDS[:2])


def test_fresh_record_from_another_campaign_cannot_complete_the_source(monkeypatch):
    _patch_direct(monkeypatch, IDS[:1], {})
    _patch_incomplete_complement(monkeypatch)
    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item",
                        lambda client, store, cfg, item, **kwargs: ([{
                            "id": OTHER_CAMPAIGN, "type": "SELLER_CAMPAIGN", "status": "pending",
                            "price": 80, "original_price": 100,
                        }], cfg))
    with pytest.raises(HTTPException) as error:
        helpers._renovacao_listar_itens_campanha(
            TENANT, STORE, CFG, SOURCE, "SELLER_CAMPAIGN", expected_count=1
        )
    _assert_incomplete(error, 1, 0)


def test_monthly_incomplete_source_blocks_campaign_creation_and_all_item_mutations(monkeypatch):
    _patch_direct(monkeypatch, IDS[:61])
    _patch_incomplete_complement(monkeypatch)
    monkeypatch.setattr(operations, "_renovacao_ml_listar_campanhas_usuario",
                        lambda client, store: (_campaigns(), CFG))

    def forbidden_mutation(*args, **kwargs):
        pytest.fail("Incomplete source must be detected before campaign or participation mutation")

    monkeypatch.setattr(operations, "_renovacao_criar_campanha_ml", forbidden_mutation)
    monkeypatch.setattr(operations, "_renovacao_adicionar_item_campanha", forbidden_mutation)
    with pytest.raises(HTTPException) as error:
        operations._renovacao_criar_ou_completar_proximo_mes(
            TENANT, STORE, SOURCE, "Promo Novembro"
        )
    _assert_incomplete(error, 908, 61)


def test_monthly_passes_expected_count_and_reuses_complete_preflight(monkeypatch, offline_runtime):
    source_calls = []
    items, raw = _snapshot(IDS)

    def listing(client, store, cfg, campaign, *args, **kwargs):
        assert campaign == SOURCE
        assert kwargs.get("expected_count") == 908
        source_calls.append(campaign)
        return copy.deepcopy(items), copy.deepcopy(raw), cfg

    monkeypatch.setattr(operations, "_renovacao_listar_itens_campanha", listing)
    monkeypatch.setattr(operations, "_renovacao_ml_listar_campanhas_usuario",
                        lambda client, store: (_campaigns(), CFG))
    monkeypatch.setattr(operations, "_renovacao_criar_campanha_ml",
                        lambda client, store, cfg, *args, **kwargs:
                        (DESTINATION, {"name": "Promo Novembro"}, cfg))
    def apply(client, store, cfg, item, *args, **kwargs):
        offline_runtime["destination"][item] = _entry(item, "pending", campaign_id=DESTINATION)
        return True, "", cfg

    monkeypatch.setattr(operations, "_renovacao_adicionar_item_campanha", apply)
    result = operations._renovacao_criar_ou_completar_proximo_mes(
        TENANT, STORE, SOURCE, "Promo Novembro"
    )
    assert result["total_origem"] == result["incluidos"] == 908
    assert source_calls == [SOURCE]


def test_synchronization_passes_expected_source_and_destination_counts(monkeypatch):
    calls = []

    def copy_campaign(client, store, cfg, source, destination, *args, **kwargs):
        calls.append((source, destination, kwargs))
        return {"total_origem": 908, "incluidos": 847, "atualizados": 0,
                "mlbs_ja_presentes": 61, "falhas": [], "falhas_total": 0}, cfg

    monkeypatch.setattr(operations, "_renovacao_ml_listar_campanhas_usuario",
                        lambda client, store: (_campaigns(include_destination=True), CFG))
    monkeypatch.setattr(operations, "_renovacao_copiar_mlbs_campanha", copy_campaign)
    result = operations._renovacao_sincronizar_promocao_existente(
        TENANT, STORE, SOURCE, DESTINATION
    )
    assert result["success"]
    assert len(calls) == 1
    assert calls[0][:2] == (SOURCE, DESTINATION)
    assert calls[0][2]["expected_origem_count"] == 908
    assert calls[0][2]["expected_destino_count"] == 61


def test_expected_count_covers_active_programmed_and_total_fallback():
    assert helpers._renovacao_contagem_esperada({"active_count": 900, "programmed_count": 8}) == 908
    assert helpers._renovacao_contagem_esperada({"active_count": 0, "scheduled_count": 908}) == 908
    assert helpers._renovacao_contagem_esperada({"total_count": 908}) == 908


def test_complete_908_source_keeps_31_item_failures_separate_from_missing_collection(monkeypatch, offline_runtime):
    items, raw = _snapshot(IDS)
    failed = set(IDS[:31])

    def listing(client, store, cfg, campaign, *args, **kwargs):
        return (copy.deepcopy(items), copy.deepcopy(raw), cfg) if campaign == SOURCE else ([], {}, cfg)

    def apply(client, store, cfg, item, *args, **kwargs):
        if item in failed:
            return False, "Simulated participation failure", cfg
        offline_runtime["destination"][item] = _entry(item, "pending", campaign_id=DESTINATION)
        return True, "", cfg

    monkeypatch.setattr(operations, "_renovacao_listar_itens_campanha", listing)
    monkeypatch.setattr(operations, "_renovacao_adicionar_item_campanha", apply)
    result, _ = operations._renovacao_copiar_mlbs_campanha(
        TENANT, STORE, CFG, SOURCE, DESTINATION,
        expected_origem_count=908, verificar_destino=False,
    )
    assert result["total_origem"] == 908
    assert result["incluidos"] == 877
    assert result["falhas_total"] == 31
    assert {entry["item_id"] for entry in result["falhas"]} == failed
    assert result["erros_operacao"] == {item: "Simulated participation failure" for item in failed}
    assert result["conferencia"]["pendentes"] == 31


@pytest.mark.parametrize("status_fields", [
    {"state": "pending"},
    {"status": {"id": "pending"}},
])
def test_exact_participant_gate_accepts_explicit_promotion_state(status_fields):
    raw = _entry(IDS[0])
    raw.pop("status")
    raw.update(status_fields)
    result = helpers._renovacao_selecionar_participacao_exata([raw], SOURCE, IDS[0])
    assert result["situacao"] == "participante"


def test_listing_status_alone_is_inconclusive_for_exact_campaign_membership():
    raw = _entry(IDS[0])
    raw.pop("status")
    raw["status_item"] = "active"
    result = helpers._renovacao_selecionar_participacao_exata([raw], SOURCE, IDS[0])
    assert result["situacao"] == "inconclusivo"


def test_pending_direct_alias_requires_strict_item_get_before_counting_participation(monkeypatch):
    raw = _entry(IDS[0])
    raw.pop("status")
    raw["statusItem"] = "pending"
    _patch_direct(monkeypatch, IDS[:1], {IDS[0]: raw})

    lookups = []

    def exact_item(client, store, cfg, item, **kwargs):
        assert kwargs.get("strict") is True
        assert kwargs.get("force_refresh") is True
        lookups.append(item)
        return [_entry(item, "pending")], cfg

    monkeypatch.setattr(helpers.ctx, "_ml_obter_promocoes_item", exact_item)
    items, collected, _ = helpers._renovacao_listar_itens_campanha(
        TENANT, STORE, CFG, SOURCE, "SELLER_CAMPAIGN", expected_count=1
    )
    assert items == [{"id": IDS[0]}]
    assert collected[IDS[0]]["status"] == "pending"
    assert lookups == IDS[:1]


def test_partly_unknown_metadata_refreshes_both_counts_before_accepting_908_items(monkeypatch):
    metadata = {"active_count": None, "programmed_count": 61, "total_count": 908}
    expected = helpers._renovacao_contagem_esperada(metadata)
    assert expected is None
    queries = []

    def count(client, store, cfg, campaign, kind, status):
        assert (client, store, campaign, kind) == (TENANT, STORE, SOURCE, "SELLER_CAMPAIGN")
        queries.append(status)
        return (847 if status == "started" else 61), cfg

    items, _ = _snapshot(IDS)
    raw = {item: _entry(item, "started" if index < 847 else "pending")
           for index, item in enumerate(IDS)}

    def direct(client, store, cfg, campaign, **kwargs):
        assert queries == ["started", "pending"]
        return copy.deepcopy(items), copy.deepcopy(raw), cfg

    monkeypatch.setattr(helpers.ctx, "_ml_contar_itens_promocao_status", count)
    monkeypatch.setattr(helpers.ctx, "_ml_listar_itens_promocao_com_raw", direct)
    collected, _, _ = helpers._renovacao_listar_itens_campanha(
        TENANT, STORE, CFG, SOURCE, "SELLER_CAMPAIGN", expected_count=expected
    )
    assert len(collected) == 908
    assert queries == ["started", "pending"]


def test_campaign_metadata_queries_missing_programmed_count_even_when_campaign_is_started(monkeypatch):
    source = {"id": SOURCE, "name": "Promo Outubro", "type": "SELLER_CAMPAIGN",
              "status": "started", "total_count": 908}
    queries = []

    def request(client, store, cfg, method, url, **kwargs):
        assert (client, store, method) == (TENANT, STORE, "GET")
        return SimpleNamespace(status_code=200, json=lambda: {"results": [copy.deepcopy(source)]}), cfg

    def extract(raw, keys):
        return next((raw[key] for key in keys if raw.get(key) is not None), None)

    def count(client, store, cfg, campaign, kind, status):
        assert (client, store, campaign, kind) == (TENANT, STORE, SOURCE, "SELLER_CAMPAIGN")
        queries.append(status)
        return (61 if status == "started" else 847), cfg

    monkeypatch.setattr(helpers.ctx, "_agent_service_only", lambda: False)
    monkeypatch.setattr(helpers.ctx, "_obter_cfg_ml", lambda client, store: CFG)
    monkeypatch.setattr(helpers.ctx, "_ml_api_request", request)
    monkeypatch.setattr(helpers.ctx, "_ml_extrair_contagem_campanha", extract)
    monkeypatch.setattr(helpers.ctx, "_ml_contar_itens_promocao_status", count)
    campaigns, _ = helpers._renovacao_ml_listar_campanhas_usuario(TENANT, STORE)
    assert len(campaigns) == 1
    assert campaigns[0]["active_count"] == 61
    assert campaigns[0]["programmed_count"] == 847
    assert helpers._renovacao_contagem_esperada(campaigns[0]) == 908
    assert queries == ["started", "pending"]
