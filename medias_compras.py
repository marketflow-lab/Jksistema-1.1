import calendar
import math
from datetime import date, datetime
from statistics import median
from typing import Any

ItemEntrada = dict[str, Any]
ItemResultado = dict[str, Any]
ResultadoCalculo = dict[str, Any]


def _to_float(value: Any, default: float = 0.0) -> float:
    if value is None:
        return default
    if isinstance(value, (int, float)):
        return float(value)

    texto = str(value).strip().replace(".", "").replace(",", ".")
    if not texto:
        return default
    try:
        return float(texto)
    except Exception:
        return default


def calcular_reposicao_periodo(
    total_vendido_periodo: Any,
    saldo_atual: Any,
    estoque_em_transito: Any = 0.0,
    periodo_meses: float = 6.0,
    lead_time_meses: float = 6.0,
    ciclo_compra_meses: float = 3.0,
    margem_seguranca_meses: float = 1.0,
    fator_crescimento: float = 1.0,
    *,
    vendas_mensais: dict[str, Any] | None = None,
    data_referencia: Any = None,
    entradas_previstas: list[dict[str, Any]] | None = None,
    primeira_venda: Any = None,
    ciclo_compra_dias: int | None = None,
    disponibilidade_mensal: dict[str, bool] | None = None,
) -> dict[str, Any]:
    """Plan stock by receipt date when given a purchase interval or sales history."""
    if ciclo_compra_dias is not None and ciclo_compra_dias not in (30, 60):
        raise ValueError("O intervalo entre compras deve ser de 30 ou 60 dias.")
    if vendas_mensais is not None or ciclo_compra_dias is not None:
        return _calcular_planejamento_reposicao(
            total_vendido_periodo, vendas_mensais or {}, saldo_atual, estoque_em_transito, periodo_meses,
            lead_time_meses, margem_seguranca_meses, fator_crescimento,
            data_referencia, entradas_previstas, primeira_venda, ciclo_compra_dias,
            disponibilidade_mensal or {},
        )
    periodo = max(_to_float(periodo_meses, 6.0), 1.0)
    lead = max(_to_float(lead_time_meses, 6.0), 0.0)
    ciclo = max(_to_float(ciclo_compra_meses, 3.0), 0.0)
    margem = max(_to_float(margem_seguranca_meses, 1.0), 0.0)
    fator = max(_to_float(fator_crescimento, 1.0), 0.0)
    total_periodo = max(_to_float(total_vendido_periodo, 0.0), 0.0)
    estoque_fisico = max(_to_float(saldo_atual, 0.0), 0.0)
    estoque_transito = max(_to_float(estoque_em_transito, 0.0), 0.0)

    vmm = total_periodo / periodo if periodo > 0 else 0.0
    vmm_ajustada = vmm * fator
    meses_cobertura = lead + ciclo + margem
    demanda_total = vmm_ajustada * meses_cobertura
    posicao_estoque = estoque_fisico + estoque_transito
    compra_bruta = demanda_total - posicao_estoque
    compra_sugerida = 0 if compra_bruta <= 0 else int(math.ceil(compra_bruta / 5.0) * 5)

    return {
        "periodo_meses": round(periodo, 2),
        "lead_time_meses": round(lead, 2),
        "ciclo_compra_meses": round(ciclo, 2),
        "margem_seguranca_meses": round(margem, 2),
        "meses_cobertura": round(meses_cobertura, 2),
        "fator_crescimento": round(fator, 4),
        "media_mensal": round(vmm, 2),
        "media_mensal_ajustada": round(vmm_ajustada, 2),
        "demanda_total": round(demanda_total, 2),
        "estoque_fisico": round(estoque_fisico, 2),
        "estoque_em_transito": round(estoque_transito, 2),
        "posicao_estoque": round(posicao_estoque, 2),
        "compra_sugerida": int(compra_sugerida),
    }


def _numero_planejamento(valor: Any, padrao: float = 0.0) -> float:
    """Accept finite quantities without interpreting a decimal dot as thousands."""
    try:
        if isinstance(valor, bool):
            return padrao
        if isinstance(valor, str):
            valor = valor.strip()
            if "," in valor:
                valor = valor.replace(".", "").replace(",", ".")
        numero = float(valor)
        return max(0.0, numero) if math.isfinite(numero) else padrao
    except (TypeError, ValueError, OverflowError):
        return padrao


def _data_planejamento(valor: Any) -> date | None:
    if isinstance(valor, datetime):
        return valor.date()
    if isinstance(valor, date):
        return valor
    try:
        return date.fromisoformat(str(valor or "").strip()[:10])
    except ValueError:
        return None


def _somar_meses_planejamento(referencia: date, meses: int) -> date:
    ordinal = referencia.year * 12 + referencia.month - 1 + meses
    ano, mes_zero = divmod(ordinal, 12)
    mes = mes_zero + 1
    return date(ano, mes, min(referencia.day, calendar.monthrange(ano, mes)[1]))


def _classificar_tendencia_vendas(vendas, referencia, saldo, primeira_venda):
    """Compare completed months to describe the sales trend."""
    refs = [_somar_meses_planejamento(referencia.replace(day=1), i).strftime("%Y-%m")
            for i in range(-12, 0)]
    valores = {}
    for mes in refs:
        if mes not in vendas:
            continue
        valor = _numero_planejamento(vendas[mes], -1.0)
        if valor >= 0:
            valores[mes] = valor
    primeira = _data_planejamento(primeira_venda)
    inicio = primeira.strftime("%Y-%m") if primeira else next(
        (mes for mes in refs if valores.get(mes, 0) > 0), refs[0])
    disponiveis = [mes for mes in refs if mes >= inicio and mes in valores]
    resultado = {
        "tendencia_vendas": "insuficiente",
        "variacao_vendas_percentual": None,
        "meses_historico": len(disponiveis),
        "tendencia_motivo": "Histórico insuficiente para comparar dois períodos de três meses completos.",
    }
    ultimos = refs[-6:]
    if not all(mes in disponiveis for mes in ultimos):
        return resultado
    serie = [valores[mes] for mes in ultimos]
    if sum(serie) < 12 or sum(valor > 0 for valor in serie) < 4:
        resultado["tendencia_motivo"] = "Vendas baixas ou esporádicas; revise a previsão antes de comprar."
        return resultado
    if any(valor == 0 for valor in serie):
        resultado.update(
            tendencia_vendas="indeterminada",
            tendencia_motivo=(
                "Há meses sem vendas; confirme a disponibilidade do produto antes de interpretar alta ou queda."
            ),
        )
        return resultado
    anterior, recente = sum(serie[:3]) / 3, sum(serie[3:]) / 3
    if anterior <= 0:
        resultado["tendencia_motivo"] = "Não há vendas suficientes no período anterior para estimar a tendência."
        return resultado
    variacao = round((recente / anterior - 1) * 100, 10)
    direcao = 1 if variacao >= 10 else -1 if variacao <= -10 else 0
    primeiro, meio, ultimo = serie[3:]
    variacao_recente = round((ultimo / primeiro - 1) * 100, 10)
    direcao_recente = (
        1 if variacao_recente >= 10 and meio >= primeiro * 1.05 - 1e-9
        and ultimo >= meio * 1.05 - 1e-9 else
        -1 if variacao_recente <= -10 and meio <= primeiro * 0.95 + 1e-9
        and ultimo <= meio * 0.95 + 1e-9 else 0
    )
    if direcao and direcao_recente and direcao != direcao_recente:
        resultado.update(
            tendencia_vendas="indeterminada",
            variacao_vendas_percentual=variacao_recente,
            tendencia_motivo=(
                "O movimento dos três últimos meses completos diverge da comparação entre trimestres; "
                "revise a tendência antes de ajustar a compra."
            ),
        )
        return resultado
    sinal_recente = not direcao and bool(direcao_recente)
    if sinal_recente:
        direcao, variacao = direcao_recente, variacao_recente
    resultado["variacao_vendas_percentual"] = variacao
    if direcao < 0 and saldo <= 0:
        resultado.update(
            tendencia_vendas="indeterminada",
            tendencia_motivo="Queda recente com estoque atual zerado; confirme se houve falta de produto.",
        )
        return resultado
    if sinal_recente:
        resultado.update(
            tendencia_vendas="alta" if direcao > 0 else "queda",
            tendencia_motivo=(
                "Os três últimos meses completos se movem no mesmo sentido, com variação acumulada "
                "de pelo menos 10%."
            ),
        )
        return resultado
    consistentes = sum((valor - anterior) * direcao > anterior * 0.05 for valor in serie[3:])
    if direcao and consistentes < 2:
        resultado.update(
            tendencia_vendas="indeterminada",
            tendencia_motivo="A variação está concentrada em um mês.",
        )
        return resultado
    resultado.update(
        tendencia_vendas="alta" if direcao > 0 else "queda" if direcao < 0 else "estavel",
        tendencia_motivo=(
            "Os três últimos meses completos são comparados aos três anteriores. "
            "Alta ou queda exige variação de pelo menos 10% e movimento consistente em pelo menos dois meses."
        ),
    )
    return resultado


def _previsao_vendas_concentradas(vendas, referencia, primeira_venda, disponibilidade):
    meses = [_somar_meses_planejamento(referencia, offset).strftime("%Y-%m")
             for offset in range(-6, 0)]
    primeira = _data_planejamento(primeira_venda)
    if primeira and primeira.strftime("%Y-%m") > meses[0]:
        return None, ""
    serie = [_numero_planejamento(vendas.get(mes), -1.0) for mes in meses]
    total = sum(serie)
    if min(serie) < 0 or not total or sum(sorted(serie)[-2:]) < total * 0.7:
        return None, ""

    if any(disponibilidade.get(mes) is False for mes in meses):
        return None, "Houve registro de saldo zerado na loja. Revise a demanda antes de comprar."
    if any(venda == 0 and disponibilidade.get(mes) is not True for mes, venda in zip(meses, serie)):
        return None, "Não há saldo confirmado para todos os meses sem venda. Revise a demanda antes de comprar."

    tipico = median(serie)
    recentes = sum(serie[-3:])
    if tipico == 0 and recentes > 0:
        return None, "As vendas são esporádicas. Revise a quantidade antes de comprar."
    return min(tipico, recentes / 3), ""


def _calcular_planejamento_reposicao(
    total_vendido_periodo, vendas, saldo_atual, estoque_em_transito, periodo_meses, lead_time_meses,
    margem_seguranca_meses, fator_crescimento, data_referencia, entradas,
    primeira_venda, ciclo_compra_dias, disponibilidade_mensal,
):
    referencia = _data_planejamento(data_referencia) or date.today()
    periodo = min(12, max(1, int(_numero_planejamento(periodo_meses, 6))))
    lead = min(36, max(0, int(_numero_planejamento(lead_time_meses, 6))))
    reserva_meses = _numero_planejamento(margem_seguranca_meses, 1)
    fator = _numero_planejamento(fator_crescimento, 1)
    fisico = _numero_planejamento(saldo_atual)
    transito_legado = _numero_planejamento(estoque_em_transito)
    tendencia = _classificar_tendencia_vendas(vendas, referencia, fisico, primeira_venda)
    media = _numero_planejamento(total_vendido_periodo) / periodo
    conservadora, motivo_revisao = _previsao_vendas_concentradas(
        vendas, referencia, primeira_venda, disponibilidade_mensal,
    )
    revisao_previsao = bool(motivo_revisao)
    ritmo = (min(media, conservadora) if conservadora is not None else media) * fator
    chegada = _somar_meses_planejamento(referencia, lead)
    ciclo_meses = ciclo_compra_dias // 30 if ciclo_compra_dias is not None else 6.0
    meses_alvo = ciclo_meses + reserva_meses if ciclo_compra_dias is not None else 7
    alvo = ritmo * meses_alvo
    reserva = ritmo * reserva_meses
    avisos = []
    revisar = tendencia["tendencia_vendas"] in {"insuficiente", "indeterminada"}
    if revisar:
        avisos.append(tendencia["tendencia_motivo"])
    if revisao_previsao:
        avisos.append(motivo_revisao)
        revisar = True
    elif conservadora is not None and conservadora < media:
        avisos.append("Vendas concentradas em poucos meses. A previsão segue o ritmo de venda mais baixo.")
    eventos = []
    eventos_apos_chegada = []
    mesmo_dia = sem_data = confirmado = em_analise = analise_abatida = posteriores = 0.0
    for entrada in entradas or []:
        if not isinstance(entrada, dict):
            continue
        quantidade = _numero_planejamento(entrada.get("quantidade"))
        if quantidade <= 0:
            continue
        prevista = _data_planejamento(entrada.get("data_prevista"))
        if entrada.get("confirmada", True) is False:
            em_analise += quantidade
            if ciclo_compra_dias is None:
                if prevista is not None and prevista > chegada:
                    posteriores += quantidade
                else:
                    analise_abatida += quantidade
            continue
        confirmado += quantidade
        if prevista is None or prevista < referencia:
            sem_data += quantidade
            continue
        if entrada.get("data_estimada"):
            revisar = True
            if "Há recebimentos com data estimada; confirme o prazo antes de fechar a compra." not in avisos:
                avisos.append("Há recebimentos com data estimada; confirme o prazo antes de fechar a compra.")
        if prevista == chegada:
            mesmo_dia += quantidade
        elif prevista > chegada:
            dias_apos_chegada = (prevista - chegada).days
            if ciclo_compra_dias is not None and dias_apos_chegada < ciclo_compra_dias:
                eventos_apos_chegada.append((dias_apos_chegada, quantidade))
            else:
                posteriores += quantidade
        else:
            meses = 0
            while _somar_meses_planejamento(referencia, meses + 1) <= prevista:
                meses += 1
            inicio = _somar_meses_planejamento(referencia, meses)
            fim = _somar_meses_planejamento(referencia, meses + 1)
            instante = meses + (prevista - inicio).days / (fim - inicio).days
            eventos.append((instante, quantidade))
    saldo, faltante, instante_anterior = fisico, 0.0, 0.0
    for instante, quantidade in sorted(eventos):
        consumo = ritmo * (instante - instante_anterior)
        faltante += max(0.0, consumo - saldo)
        saldo = max(0.0, saldo - consumo) + quantidade
        instante_anterior = instante
    consumo = ritmo * (lead - instante_anterior)
    faltante += max(0.0, consumo - saldo)
    antes = max(0.0, saldo - consumo)
    saldo_na_chegada = antes + mesmo_dia
    if ciclo_compra_dias is None:
        saldo_na_chegada = saldo_na_chegada + sem_data + analise_abatida
        necessidade = max(0.0, alvo - antes - mesmo_dia - sem_data - analise_abatida)
        pedidos_considerados = confirmado + em_analise
    else:
        # Before each receipt, the reserve must still be covered by stock already available.
        recebimentos = necessidade = 0.0
        for dias, quantidade in sorted(eventos_apos_chegada):
            consumo_ate_entrega = ritmo * (dias / 30)
            necessidade = max(necessidade, reserva + consumo_ate_entrega - saldo_na_chegada - recebimentos)
            recebimentos += quantidade
        necessidade = max(necessidade, alvo - saldo_na_chegada - recebimentos)
        pedidos_considerados = mesmo_dia + recebimentos + sum(quantidade for _, quantidade in eventos)
    # Ignore floating point dust at exact pack boundaries.
    compra = 0 if revisao_previsao else max(0, int(math.ceil((necessidade - 1e-9) / 5) * 5))
    depois = saldo_na_chegada + compra
    sem_pedidos = max(0.0, alvo - max(0.0, fisico - ritmo * lead))
    compra_sem_pedidos = 0 if revisao_previsao else max(0, int(math.ceil((sem_pedidos - 1e-9) / 5) * 5))
    if em_analise:
        revisar = True
        if ciclo_compra_dias is not None:
            avisos.append("Há pedidos em análise. Confirme a compra e o prazo antes de fechar a sugestão.")
        elif analise_abatida:
            quantidade_texto = f"{analise_abatida:g}".replace(".", ",")
            avisos.append(
                f"Pedidos em análise: {quantidade_texto} un consideradas provisoriamente. "
                "O estoque após a chegada depende de confirmar a compra e o prazo."
            )
    if sem_data:
        revisar = True
        orientacao = (
            "Confirme as datas para atualizar a quantidade sugerida."
            if ciclo_compra_dias is not None
            else "Elas reduzem provisoriamente o novo pedido, mas não garantem a reserva antes da chegada; confirme as datas."
        )
        avisos.append("Há compras confirmadas sem previsão válida de recebimento. " + orientacao)
    if transito_legado > confirmado + em_analise + 0.01:
        avisos.append("Quantidades fora do saldo pendente não reduzem a compra. Confira a loja e os recebimentos.")
    if posteriores:
        avisos.append("Há recebimentos posteriores à nova chegada; revise o estoque acumulado nas próximas entregas.")
    if not revisao_previsao:
        if faltante > 1e-7:
            avisos.append("Há previsão de falta antes da chegada. A nova compra não repõe as vendas perdidas nesse intervalo.")
        elif antes + 1e-7 < reserva:
            avisos.append("A sobra prevista antes da chegada é menor que a reserva de um mês.")
    resultado = {
        "periodo_meses": periodo,
        "lead_time_meses": lead,
        "ciclo_compra_meses": ciclo_meses,
        "margem_seguranca_meses": reserva_meses,
        "meses_cobertura": lead + meses_alvo,
        "fator_crescimento": round(fator, 4),
        "media_mensal": media,
        "media_mensal_ajustada": None if revisao_previsao else ritmo,
        "demanda_total": None if revisao_previsao else round(ritmo * (lead + meses_alvo), 2),
        "estoque_fisico": round(fisico, 2),
        "estoque_em_transito": round(transito_legado, 2),
        "posicao_estoque": round(fisico + transito_legado, 2),
        "compra_sugerida": compra,
        "planejamento_versao": 1,
        "media_mensal_prevista": None if revisao_previsao else ritmo,
        "tendencia_vendas": tendencia["tendencia_vendas"],
        "variacao_vendas_percentual": (
            round(tendencia["variacao_vendas_percentual"], 2)
            if tendencia["variacao_vendas_percentual"] is not None else None
        ),
        "tendencia_motivo": tendencia["tendencia_motivo"],
        "meses_historico": tendencia["meses_historico"],
        "data_chegada_prevista": chegada.isoformat(),
        "meses_estoque_apos_chegada": meses_alvo,
        "reserva_antes_chegada_quantidade": None if revisao_previsao else round(reserva, 2),
        "estoque_previsto_antes_chegada": None if revisao_previsao else round(antes, 2),
        "estoque_previsto_apos_chegada": None if revisao_previsao else round(depois, 2),
        "estoque_alvo_apos_chegada": None if revisao_previsao else round(alvo, 2),
        "falta_antes_chegada_quantidade": None if revisao_previsao else round(faltante, 2),
        "reserva_antes_chegada_atendida": not revisao_previsao and antes + 1e-7 >= reserva,
        "risco_ruptura_antes_chegada": not revisao_previsao and faltante > 1e-7,
        "avisos_planejamento": avisos,
        "transito_confirmado": round(confirmado, 2),
        "transito_em_analise_quantidade": round(em_analise, 2),
        "pedidos_considerados_quantidade": round(pedidos_considerados, 2),
        "abatimento_pedidos_quantidade": max(0, compra_sem_pedidos - compra),
        "transito_sem_previsao_quantidade": round(sem_data, 2),
        "planejamento_requer_revisao": revisar,
    }
    if ciclo_compra_dias is not None:
        resultado["ciclo_compra_dias"] = ciclo_compra_dias
    if revisao_previsao:
        resultado["motivo_revisao_previsao"] = motivo_revisao
    return resultado


def calcular_medias_compras(itens: list[ItemEntrada], meses_cobertura: float = 2.0) -> ResultadoCalculo:
    """Calcula compra sugerida por SKU com base em media mensal e estoque atual."""
    meses = max(_to_float(meses_cobertura, 2.0), 0.1)

    resultados: list[ItemResultado] = []
    total_compra = 0
    total_investimento = 0.0

    for item in itens:
        sku = str(item.get("sku") or "").strip()
        descricao = str(item.get("descricao") or "").strip()
        media_mensal = max(_to_float(item.get("media_mensal"), 0.0), 0.0)
        estoque_atual = max(_to_float(item.get("estoque_atual"), 0.0), 0.0)
        custo_unitario = max(_to_float(item.get("custo_unitario"), 0.0), 0.0)
        lead_time_dias = max(int(_to_float(item.get("lead_time_dias"), 15)), 0)

        consumo_diario = media_mensal / 30.0
        demanda_lead_time = consumo_diario * lead_time_dias
        estoque_alvo = media_mensal * meses

        compra_sugerida = max(0, math.ceil((estoque_alvo + demanda_lead_time) - estoque_atual))
        investimento = compra_sugerida * custo_unitario

        total_compra += compra_sugerida
        total_investimento += investimento

        resultados.append({
            "sku": sku,
            "descricao": descricao,
            "media_mensal": round(media_mensal, 2),
            "estoque_atual": round(estoque_atual, 2),
            "lead_time_dias": lead_time_dias,
            "meses_cobertura": round(meses, 2),
            "estoque_alvo": round(estoque_alvo, 2),
            "demanda_lead_time": round(demanda_lead_time, 2),
            "compra_sugerida": int(compra_sugerida),
            "custo_unitario": round(custo_unitario, 2),
            "investimento": round(investimento, 2),
        })

    return {
        "success": True,
        "resumo": {
            "itens": len(resultados),
            "total_compra_sugerida": int(total_compra),
            "total_investimento": round(total_investimento, 2),
            "meses_cobertura": round(meses, 2),
        },
        "itens": resultados,
    }
