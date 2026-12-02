"""Purchase planning invariants using synthetic sales and receipt calendars."""

from __future__ import annotations

import json
import math

import pytest

from medias_compras import calcular_reposicao_periodo


REFERENCIA = "2026-11-01"
MESES_FECHADOS = (
    "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04",
    "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10",
)


def historico(valores=None, *, mes_atual=100):
    valores = [100] * 12 if valores is None else valores
    meses = MESES_FECHADOS[-len(valores):] if valores else ()
    return {**dict(zip(meses, valores)), "2026-11": mes_atual}


def planejar(*, vendas=None, saldo=700, transito=0, entradas=None, periodo=6, total=None, **kwargs):
    vendas = historico() if vendas is None else vendas
    if total is None:
        meses_visiveis = (*MESES_FECHADOS, "2026-11")[-periodo:]
        total = sum(vendas.get(mes, 0) for mes in meses_visiveis)
    return calcular_reposicao_periodo(
        total_vendido_periodo=total,
        saldo_atual=saldo,
        estoque_em_transito=transito,
        periodo_meses=periodo,
        vendas_mensais=vendas,
        data_referencia=REFERENCIA,
        entradas_previstas=[] if entradas is None else entradas,
        **kwargs,
    )


def exigir_json_finito(resultado):
    # API/cache serialization must never receive NaN/Infinity from source data.
    json.dumps(resultado, allow_nan=False)
    for chave in (
        "media_mensal", "media_mensal_ajustada", "media_mensal_prevista", "estoque_previsto_antes_chegada",
        "estoque_previsto_apos_chegada", "estoque_alvo_apos_chegada",
        "reserva_antes_chegada_quantidade", "falta_antes_chegada_quantidade",
        "transito_sem_previsao_quantidade",
        "transito_em_analise_quantidade", "pedidos_considerados_quantidade",
        "abatimento_pedidos_quantidade",
    ):
        assert math.isfinite(resultado[chave]), chave
        assert resultado[chave] >= 0, chave
    assert isinstance(resultado["compra_sugerida"], int)
    assert resultado["compra_sugerida"] >= 0


def test_constant_sales_preserve_one_month_before_and_seven_total_after_receipt():
    resultado = planejar()

    assert resultado["planejamento_versao"] == 1
    assert resultado["data_chegada_prevista"] == "2027-05-01"
    assert resultado["media_mensal_prevista"] == pytest.approx(100)
    assert resultado["tendencia_vendas"] == "estavel"
    assert resultado["estoque_previsto_antes_chegada"] == pytest.approx(100)
    assert resultado["reserva_antes_chegada_quantidade"] == pytest.approx(100)
    assert resultado["reserva_antes_chegada_atendida"] is True
    assert resultado["risco_ruptura_antes_chegada"] is False
    assert resultado["compra_sugerida"] == 600
    assert resultado["estoque_alvo_apos_chegada"] == pytest.approx(700)
    assert resultado["estoque_previsto_apos_chegada"] == pytest.approx(700)


def test_lost_sales_before_arrival_do_not_inflate_new_order():
    resultado = planejar(saldo=200)

    assert resultado["estoque_previsto_antes_chegada"] == 0
    assert resultado["falta_antes_chegada_quantidade"] == pytest.approx(400)
    assert resultado["reserva_antes_chegada_atendida"] is False
    assert resultado["risco_ruptura_antes_chegada"] is True
    assert resultado["compra_sugerida"] == 700
    assert resultado["estoque_previsto_apos_chegada"] == pytest.approx(700)


def test_zero_at_arrival_is_below_reserve_even_without_prearrival_lost_sales():
    resultado = planejar(saldo=600)

    assert resultado["estoque_previsto_antes_chegada"] == 0
    assert resultado["falta_antes_chegada_quantidade"] == 0
    assert resultado["reserva_antes_chegada_atendida"] is False
    assert resultado["compra_sugerida"] == 700


def test_large_current_stock_never_creates_an_unnecessary_purchase():
    resultado = planejar(saldo=1600)

    assert resultado["compra_sugerida"] == 0
    assert resultado["estoque_previsto_antes_chegada"] == pytest.approx(1000)
    assert resultado["estoque_previsto_apos_chegada"] == pytest.approx(1000)


def test_current_partial_month_counts_for_demand_but_not_the_trend():
    pequeno = planejar(vendas=historico(mes_atual=1))
    grande = planejar(vendas=historico(mes_atual=121))

    assert pequeno["tendencia_vendas"] == grande["tendencia_vendas"] == "estavel"
    assert pequeno["variacao_vendas_percentual"] == grande["variacao_vendas_percentual"] == 0
    assert pequeno["media_mensal_prevista"] == 83.5
    assert grande["media_mensal_prevista"] == 103.5
    assert pequeno["compra_sugerida"] == 390
    assert grande["compra_sugerida"] == 650


@pytest.mark.parametrize("periodo,media,compra", [(3, 90, 470), (6, 85, 405), (12, 60, 80)])
def test_sales_window_determines_demand_and_preserves_trend_history(periodo, media, compra):
    vendas = historico([30] * 6 + [60] * 3 + [120] * 3, mes_atual=30)
    resultado = planejar(vendas=vendas, periodo=periodo)

    assert resultado["media_mensal"] == media
    assert resultado["media_mensal_prevista"] == media
    assert resultado["compra_sugerida"] == compra
    assert resultado["tendencia_vendas"] == "alta"


def test_equal_visible_totals_give_the_same_purchase_across_product_trends():
    estavel = planejar()
    alta = planejar(vendas=historico([80] * 3 + [120] * 3, mes_atual=80))
    queda = planejar(vendas=historico([120] * 3 + [80] * 3, mes_atual=120))

    assert alta["tendencia_vendas"] == "alta"
    assert alta["variacao_vendas_percentual"] > 0
    assert queda["tendencia_vendas"] == "queda"
    assert queda["variacao_vendas_percentual"] < 0
    assert estavel["tendencia_vendas"] == "estavel"
    for resultado in (alta, queda, estavel):
        assert resultado["media_mensal_prevista"] == 100
        assert resultado["compra_sugerida"] == 600


def test_decline_with_zero_current_stock_is_flagged_as_ambiguous():
    resultado = planejar(vendas=historico([100] * 6 + [120] * 3 + [80] * 3), saldo=0)

    assert resultado["tendencia_vendas"] == "indeterminada"
    assert resultado["planejamento_requer_revisao"] is True
    assert resultado["media_mensal_prevista"] >= 80


def test_recent_decline_is_not_stable_when_quarterly_averages_offset():
    # Synthetic six-month construction: similar quarter averages hide 72 -> 41 -> 22.
    resultado = planejar(vendas=historico([14, 49, 71, 72, 41, 22]), saldo=400)

    assert resultado["tendencia_vendas"] == "queda"
    assert resultado["variacao_vendas_percentual"] < 0
    assert resultado["media_mensal_prevista"] == pytest.approx(355 / 6)
    exigir_json_finito(resultado)


def test_recent_decline_with_zero_stock_requires_review_instead_of_demand_reduction():
    resultado = planejar(vendas=historico([14, 49, 71, 72, 41, 22]), saldo=0)

    assert resultado["tendencia_vendas"] == "indeterminada"
    assert resultado["variacao_vendas_percentual"] < 0
    assert resultado["planejamento_requer_revisao"] is True
    assert resultado["media_mensal_prevista"] == pytest.approx(resultado["media_mensal"])
    assert "falta" in resultado["tendencia_motivo"].casefold()


def test_recent_rise_is_not_stable_when_quarterly_averages_offset():
    resultado = planejar(vendas=historico([86, 51, 29, 28, 59, 78]), saldo=400)

    assert resultado["tendencia_vendas"] == "alta"
    assert resultado["variacao_vendas_percentual"] > 0
    assert resultado["media_mensal_prevista"] == 57.5
    exigir_json_finito(resultado)


@pytest.mark.parametrize("valores", [
    [80, 80, 80, 120, 110, 100],
    [120, 120, 120, 80, 90, 100],
])
def test_opposing_quarterly_and_recent_signals_require_review(valores):
    resultado = planejar(vendas=historico(valores), saldo=400)

    assert resultado["tendencia_vendas"] == "indeterminada"
    assert resultado["planejamento_requer_revisao"] is True
    assert resultado["media_mensal_prevista"] == pytest.approx(resultado["media_mensal"])
    assert "diverg" in resultado["tendencia_motivo"].casefold()


def test_partial_current_month_does_not_change_the_recent_decline_signal():
    valores = [14, 49, 71, 72, 41, 22]
    parcial_zerado = planejar(vendas=historico(valores, mes_atual=0), saldo=400)
    parcial_alto = planejar(vendas=historico(valores, mes_atual=100_000), saldo=400)

    assert parcial_zerado["tendencia_vendas"] == parcial_alto["tendencia_vendas"] == "queda"
    assert parcial_zerado["variacao_vendas_percentual"] == parcial_alto["variacao_vendas_percentual"]
    assert parcial_zerado["compra_sugerida"] < parcial_alto["compra_sugerida"]


@pytest.mark.parametrize("recente,tendencia", [(110, "alta"), (90, "queda")])
def test_ten_percent_consistent_change_is_classified_symmetrically(recente, tendencia):
    resultado = planejar(vendas=historico([100] * 9 + [recente] * 3))

    assert resultado["tendencia_vendas"] == tendencia
    assert abs(resultado["variacao_vendas_percentual"]) == pytest.approx(10)


def test_isolated_sales_spike_keeps_the_displayed_average_and_limits_the_forecast():
    resultado = planejar(vendas=historico([100] * 11 + [1000]))

    assert resultado["tendencia_vendas"] == "indeterminada"
    assert resultado["planejamento_requer_revisao"] is True
    assert resultado["media_mensal"] == 250
    assert resultado["media_mensal_prevista"] == 100
    assert resultado["compra_sugerida"] == 600


@pytest.mark.parametrize("mes_atual", [0, 500])
def test_concentrated_sales_use_recent_closed_months_and_ignore_open_month(mes_atual):
    vendas = historico([26, 70, 30, 3, 7, 0], mes_atual=mes_atual)
    resultado = planejar(
        vendas=vendas, saldo=0, transito=270, ciclo_compra_dias=30,
        entradas=[{"quantidade": 270, "confirmada": False}],
        disponibilidade_mensal={"2026-10": True},
    )

    assert resultado["media_mensal"] == pytest.approx((110 + mes_atual) / 6)
    assert resultado["media_mensal_prevista"] == pytest.approx(10 / 3)
    assert resultado["estoque_alvo_apos_chegada"] == 6.67
    assert resultado["posicao_estoque"] == 270
    assert resultado["falta_antes_chegada_quantidade"] == 20
    assert resultado["compra_sugerida"] == 10


@pytest.mark.parametrize(("valores", "previsao"), [
    ([5, 5, 5, 15, 30, 40], 10),
    ([5, 5, 6, 15, 30, 39], 95 / 6),
])
def test_concentration_threshold_includes_seventy_percent(valores, previsao):
    resultado = planejar(vendas=historico(valores, mes_atual=0), saldo=0, ciclo_compra_dias=30)

    assert resultado["media_mensal"] == pytest.approx(95 / 6)
    assert resultado["media_mensal_prevista"] == pytest.approx(previsao)


@pytest.mark.parametrize(("valores", "disponibilidade"), [
    ([26, 70, 30, 3, 7, 0], None),
    ([26, 70, 30, 3, 7, 0], {"2026-09": False, "2026-10": True}),
    ([120, 0, 0, 0, 0, 5], dict.fromkeys(MESES_FECHADOS[-5:-1], True)),
])
def test_concentrated_sales_require_review_when_forecast_is_unreliable(valores, disponibilidade):
    resultado = planejar(
        vendas=historico(valores), saldo=0, ciclo_compra_dias=30,
        disponibilidade_mensal=disponibilidade,
    )

    assert resultado["media_mensal_prevista"] is None
    assert resultado["compra_sugerida"] == 0
    assert resultado["planejamento_requer_revisao"] is True
    assert resultado["motivo_revisao_previsao"]
    json.dumps(resultado, allow_nan=False)


def test_months_without_sales_require_confirmation_of_product_availability():
    resultado = planejar(vendas=historico([100] * 6 + [100, 100, 0, 0, 100, 100]))

    assert resultado["tendencia_vendas"] == "indeterminada"
    assert resultado["planejamento_requer_revisao"] is True
    assert "disponibilidade" in resultado["tendencia_motivo"]
    exigir_json_finito(resultado)


@pytest.mark.parametrize("valores", [[100], [100, 110], [80, 90, 100, 110, 120]])
def test_short_history_is_identified_instead_of_claiming_a_reliable_trend(valores):
    resultado = planejar(vendas=historico(valores), saldo=0)

    assert resultado["tendencia_vendas"] == "insuficiente"
    exigir_json_finito(resultado)


def test_zero_sales_are_finite_and_do_not_generate_a_purchase():
    resultado = planejar(vendas=historico([0] * 12, mes_atual=0), saldo=0)

    assert resultado["compra_sugerida"] == 0
    assert resultado["media_mensal_prevista"] == 0
    assert resultado["tendencia_vendas"] in {"insuficiente", "indeterminada", "estavel"}
    exigir_json_finito(resultado)


def test_zero_comparison_period_does_not_generate_infinite_growth():
    resultado = planejar(vendas=historico([0] * 9 + [100] * 3), saldo=0)

    assert resultado["tendencia_vendas"] in {"insuficiente", "indeterminada"}
    assert resultado["variacao_vendas_percentual"] is None or math.isfinite(resultado["variacao_vendas_percentual"])
    exigir_json_finito(resultado)


def test_short_history_keeps_the_full_selected_period_in_the_denominator():
    resultado = planejar(
        vendas=historico([0] * 11 + [100], mes_atual=20), saldo=0, primeira_venda="2026-10-01",
    )

    assert resultado["tendencia_vendas"] == "insuficiente"
    assert resultado["media_mensal_prevista"] == 20
    assert resultado["compra_sugerida"] == 140
    assert resultado["planejamento_requer_revisao"] is True


def test_early_confirmed_receipt_can_preserve_prearrival_reserve():
    resultado = planejar(
        saldo=200, transito=500,
        entradas=[{"quantidade": 500, "data_prevista": "2026-12-01", "data_estimada": False}],
    )

    assert resultado["estoque_previsto_antes_chegada"] == pytest.approx(100)
    assert resultado["falta_antes_chegada_quantidade"] == 0
    assert resultado["reserva_antes_chegada_atendida"] is True
    assert resultado["compra_sugerida"] == 600
    assert resultado["estoque_previsto_apos_chegada"] == pytest.approx(700)


def test_late_receipt_never_hides_an_earlier_stockout():
    resultado = planejar(
        saldo=200, transito=500,
        entradas=[{"quantidade": 500, "data_prevista": "2027-04-01", "data_estimada": False}],
    )

    # The product runs out in January. An April delivery cannot undo those lost sales.
    assert resultado["risco_ruptura_antes_chegada"] is True
    assert resultado["falta_antes_chegada_quantidade"] > 0
    assert resultado["estoque_previsto_antes_chegada"] > 0


def test_receipt_after_the_new_delivery_does_not_cover_the_prearrival_period():
    resultado = planejar(
        saldo=200, transito=500,
        entradas=[{"quantidade": 500, "data_prevista": "2027-06-01", "data_estimada": False}],
    )

    assert resultado["estoque_previsto_antes_chegada"] == 0
    assert resultado["falta_antes_chegada_quantidade"] == pytest.approx(400)
    assert resultado["reserva_antes_chegada_atendida"] is False
    assert resultado["risco_ruptura_antes_chegada"] is True
    assert resultado["compra_sugerida"] == 700


def test_same_day_receipt_completes_target_but_is_not_old_stock_reserve():
    resultado = planejar(
        transito=500,
        entradas=[{"quantidade": 500, "data_prevista": "2027-05-01", "data_estimada": False}],
    )

    assert resultado["estoque_previsto_antes_chegada"] == pytest.approx(100)
    assert resultado["reserva_antes_chegada_atendida"] is True
    assert resultado["compra_sugerida"] == 100
    assert resultado["estoque_previsto_apos_chegada"] == pytest.approx(700)


def test_receipts_without_a_date_reduce_planned_purchase_but_require_review():
    sem_pedido = planejar()
    sem_data = planejar(
        transito=500,
        entradas=[{"quantidade": 500, "data_prevista": None, "data_estimada": True}],
    )

    assert sem_data["estoque_previsto_antes_chegada"] == pytest.approx(100)
    assert sem_data["transito_sem_previsao_quantidade"] == pytest.approx(500)
    assert sem_data["planejamento_requer_revisao"] is True
    assert sem_data["compra_sugerida"] < sem_pedido["compra_sugerida"]


def test_unknown_receipt_does_not_claim_to_prevent_a_stockout():
    resultado = planejar(
        saldo=200, transito=500,
        entradas=[{"quantidade": 500, "data_prevista": None, "data_estimada": True}],
    )

    assert resultado["reserva_antes_chegada_atendida"] is False
    assert resultado["risco_ruptura_antes_chegada"] is True
    assert resultado["falta_antes_chegada_quantidade"] == pytest.approx(400)
    assert resultado["planejamento_requer_revisao"] is True


def test_existing_quote_offsets_the_sku79_example_without_guaranteeing_delivery():
    vendas = historico([73, 16, 75, 147, 253, 182], mes_atual=97)
    sem_pedidos = planejar(vendas=vendas, saldo=0)
    resultado = planejar(
        vendas=vendas, saldo=0, transito=700,
        entradas=[{"quantidade": 700, "data_prevista": None, "confirmada": False}],
    )

    assert resultado["media_mensal_prevista"] == pytest.approx(770 / 6)
    assert sem_pedidos["compra_sugerida"] == 900
    assert resultado["compra_sugerida"] == 200
    assert resultado["transito_em_analise_quantidade"] == 700
    assert resultado["pedidos_considerados_quantidade"] == 700
    assert resultado["abatimento_pedidos_quantidade"] == 700
    assert resultado["transito_confirmado"] == 0
    assert resultado["estoque_previsto_antes_chegada"] == 0
    assert resultado["falta_antes_chegada_quantidade"] == 770
    assert resultado["reserva_antes_chegada_atendida"] is False
    assert resultado["planejamento_requer_revisao"] is True
    assert any("700 un consideradas provisoriamente" in aviso for aviso in resultado["avisos_planejamento"])
    exigir_json_finito(resultado)


@pytest.mark.parametrize("data_prevista", [None, "inválida", "2026-10-01", "2026-12-01", "2027-05-01"])
def test_unconfirmed_supply_never_protects_the_prearrival_stock(data_prevista):
    resultado = planejar(
        saldo=200, transito=500,
        entradas=[{"quantidade": 500, "data_prevista": data_prevista, "confirmada": False}],
    )

    assert resultado["compra_sugerida"] == 200
    assert resultado["estoque_previsto_antes_chegada"] == 0
    assert resultado["falta_antes_chegada_quantidade"] == 400
    assert resultado["reserva_antes_chegada_atendida"] is False
    assert resultado["transito_confirmado"] == 0
    assert resultado["planejamento_requer_revisao"] is True


def test_unconfirmed_supply_after_new_arrival_does_not_reduce_the_order():
    resultado = planejar(
        saldo=200, transito=500,
        entradas=[{"quantidade": 500, "data_prevista": "2027-06-01", "confirmada": False}],
    )

    assert resultado["compra_sugerida"] == 700
    assert resultado["abatimento_pedidos_quantidade"] == 0
    assert resultado["transito_em_analise_quantidade"] == 500
    assert resultado["estoque_previsto_apos_chegada"] == 700
    assert resultado["falta_antes_chegada_quantidade"] == 400
    assert resultado["planejamento_requer_revisao"] is True
    assert any("posteriores" in aviso for aviso in resultado["avisos_planejamento"])


def test_mixed_confirmed_and_provisional_supply_is_counted_once():
    resultado = planejar(
        saldo=200, transito=1000,
        entradas=[
            {"quantidade": 500, "data_prevista": "2026-12-01"},
            {"quantidade": 500, "data_prevista": None, "confirmada": False},
        ],
    )

    assert resultado["compra_sugerida"] == 100
    assert resultado["transito_confirmado"] == 500
    assert resultado["transito_em_analise_quantidade"] == 500
    assert resultado["pedidos_considerados_quantidade"] == 1000
    assert resultado["abatimento_pedidos_quantidade"] == 600
    assert resultado["estoque_previsto_antes_chegada"] == 100
    assert resultado["estoque_previsto_apos_chegada"] == 700


def test_confirmed_supply_consumed_before_arrival_is_not_a_second_discount():
    resultado = planejar(
        vendas=historico([73, 16, 75, 147, 253, 182], mes_atual=97), saldo=0, transito=700,
        entradas=[{"quantidade": 700, "data_prevista": REFERENCIA}],
    )

    assert resultado["compra_sugerida"] == 900
    assert resultado["pedidos_considerados_quantidade"] == 700
    assert resultado["abatimento_pedidos_quantidade"] == 0
    assert resultado["falta_antes_chegada_quantidade"] == 70


def test_provisional_supply_larger_than_target_does_not_create_negative_orders():
    resultado = planejar(
        saldo=0, transito=1500,
        entradas=[{"quantidade": 1500, "confirmada": False}],
    )

    assert resultado["compra_sugerida"] == 0
    assert resultado["abatimento_pedidos_quantidade"] == 700
    assert resultado["estoque_previsto_apos_chegada"] == 1500
    assert resultado["estoque_previsto_antes_chegada"] == 0
    assert resultado["planejamento_requer_revisao"] is True
    exigir_json_finito(resultado)


def test_purchase_rounds_up_to_five_without_adding_an_extra_month_of_reserve():
    resultado = planejar(saldo=699)

    assert resultado["compra_sugerida"] == 605
    assert resultado["estoque_alvo_apos_chegada"] == pytest.approx(700)
    assert resultado["estoque_previsto_apos_chegada"] == pytest.approx(704)
    assert resultado["estoque_alvo_apos_chegada"] <= resultado["estoque_previsto_apos_chegada"] < resultado["estoque_alvo_apos_chegada"] + 5


@pytest.mark.parametrize("total", ["9.6", "9,6"])
def test_decimal_sales_totals_accept_a_dot_or_comma(total):
    resultado = planejar(vendas=historico([1.6] * 12, mes_atual=1.6), total=total, saldo=0)

    assert resultado["media_mensal_prevista"] == pytest.approx(1.6)
    assert resultado["estoque_alvo_apos_chegada"] == pytest.approx(11.2)
    assert resultado["compra_sugerida"] == 15


@pytest.mark.parametrize("invalido", [-10, float("nan"), float("inf"), float("-inf")])
def test_invalid_source_quantities_never_escape_as_nonfinite_or_negative(invalido):
    vendas = historico()
    vendas["2026-08"] = invalido
    resultado = planejar(
        vendas=vendas, total=invalido, saldo=invalido, transito=invalido,
        entradas=[{"quantidade": invalido, "data_prevista": "2026-12-01", "data_estimada": False}],
    )

    exigir_json_finito(resultado)


def test_manual_growth_scales_the_forecast_instead_of_disabling_product_trend():
    vendas = historico([100] * 6 + [80] * 3 + [120] * 3)
    base = planejar(vendas=vendas, saldo=0)
    acrescimo = planejar(vendas=vendas, saldo=0, fator_crescimento=1.2)

    assert acrescimo["tendencia_vendas"] == base["tendencia_vendas"] == "alta"
    assert acrescimo["media_mensal_prevista"] == pytest.approx(base["media_mensal_prevista"] * 1.2, abs=0.02)
    assert acrescimo["compra_sugerida"] > base["compra_sugerida"]


@pytest.mark.parametrize("ciclo,meses_alvo,compra", [(30, 2, 25), (60, 3, 35)])
def test_purchase_interval_sets_the_target_without_adding_prearrival_lost_sales(ciclo, meses_alvo, compra):
    resultado = planejar(total=65, saldo=55, ciclo_compra_dias=ciclo)

    assert resultado["ciclo_compra_dias"] == ciclo
    assert resultado["meses_estoque_apos_chegada"] == meses_alvo
    assert resultado["reserva_antes_chegada_quantidade"] == pytest.approx(65 / 6, abs=0.01)
    assert resultado["estoque_previsto_antes_chegada"] == 0
    assert resultado["falta_antes_chegada_quantidade"] == 10
    assert resultado["risco_ruptura_antes_chegada"] is True
    assert resultado["compra_sugerida"] == compra


@pytest.mark.parametrize("data_entrega,compra,consideradas", [
    ("2027-05-01", 0, 500),
    ("2027-05-16", 50, 500),
    ("2027-05-31", 100, 0),
])
def test_confirmed_supply_is_available_only_from_its_receipt_date(data_entrega, compra, consideradas):
    resultado = planejar(
        ciclo_compra_dias=30, transito=500,
        entradas=[{"quantidade": 500, "data_prevista": data_entrega}],
    )

    assert resultado["risco_ruptura_antes_chegada"] is False
    assert resultado["pedidos_considerados_quantidade"] == consideradas
    assert resultado["compra_sugerida"] == compra


def test_provisional_supply_does_not_reduce_order_or_hide_prearrival_shortage():
    resultado = planejar(
        ciclo_compra_dias=60, saldo=200, transito=700,
        entradas=[
            {"quantidade": 200, "data_prevista": "2026-12-01", "confirmada": False},
            {"quantidade": 500, "data_prevista": None},
        ],
    )

    assert resultado["falta_antes_chegada_quantidade"] == 400
    assert resultado["transito_em_analise_quantidade"] == 200
    assert resultado["transito_sem_previsao_quantidade"] == 500
    assert resultado["pedidos_considerados_quantidade"] == 0
    assert resultado["compra_sugerida"] == 300
    assert resultado["planejamento_requer_revisao"] is True


def test_calls_without_monthly_history_preserve_the_legacy_calculation():
    resultado = calcular_reposicao_periodo(
        total_vendido_periodo=600, saldo_atual=700, estoque_em_transito=0, periodo_meses=6,
    )

    assert resultado["media_mensal"] == 100
    assert resultado["meses_cobertura"] == 10
    assert resultado["compra_sugerida"] == 300
