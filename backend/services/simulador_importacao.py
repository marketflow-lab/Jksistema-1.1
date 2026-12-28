"""Custo bruto por SKU, sem persistir o pedido, a planilha ou alíquotas ajustadas."""

from decimal import Decimal, ROUND_HALF_UP, localcontext

from backend.schemas.simulador_importacao import ItemImportacao, Parametros, SimulacaoImportacao
from backend.services.simulador_tarifas import buscar_tarifas

CENTAVO = Decimal("0.01")
ZERO = Decimal(0)
TRIBUTOS = ("ii", "ipi", "pis", "cofins", "siscomex", "icms")


def _dinheiro(valor: Decimal) -> Decimal:
    return valor.quantize(CENTAVO, rounding=ROUND_HALF_UP)


def _rateio(total: Decimal, pesos: list[Decimal], skus: list[str]) -> list[Decimal]:
    """Maiores restos em centavos. Desempatar por SKU mantém o lote estável ao ordenar."""
    if not total:
        return [ZERO] * len(pesos)
    soma = sum(pesos)
    if not soma:
        raise ValueError("Informe o volume dos itens para distribuir a logística por m³.")
    partes = [_dinheiro(total) * 100 * peso / soma for peso in pesos]
    inteiros = [int(p) for p in partes]
    faltam = int(_dinheiro(total) * 100) - sum(inteiros)
    ordem = sorted(range(len(pesos)), key=lambda i: (inteiros[i] - partes[i], skus[i]))
    for i in ordem[:faltam]:
        inteiros[i] += 1
    return [CENTAVO * n for n in inteiros]


def _st(item: ItemImportacao, p: Parametros) -> tuple[Decimal, str, Decimal | None]:
    if p.modo_st == "sem":
        return ZERO, "Excluída", None
    if p.modo_st.startswith("mva") and item.mva is not None:
        if not item.base_st or not item.base_propria:
            raise ValueError(f"SKU {item.sku} precisa das duas bases da operação para calcular a ST.")
        margem = item.mva
        if p.interna > p.interestadual:
            margem = (100 + margem) * (100 - p.interestadual) / (100 - p.interna) - 100
            if p.modo_st == "mva":
                margem = _dinheiro(margem)
        retencao = item.base_st * (1 + margem / 100) * p.interna / 100
        propria = item.base_propria * p.interestadual / 100
        return max(ZERO, _dinheiro(retencao - propria)), "MVA", margem
    if item.st is None:
        raise ValueError(f"Informe a ST do SKU {item.sku} ou zero se não incidir.")
    return _dinheiro(item.st), "Informada", None


def _comparar(item: ItemImportacao, valores: dict, p: Parametros) -> dict | None:
    ref = item.referencia
    if ref is None:
        return None
    # A coluna AF soma 100% do formal pela PTAX sobre o custo com ST.
    if p.segundo_percentual == 100 and p.modo_st != "sem":
        unitario = ref.final
    elif p.segundo_percentual:
        unitario = None
    elif p.modo_st != "sem":
        unitario = ref.com_st
    else:
        unitario = ref.sem_st
    return {
        "tributos": ref.tributos,
        "delta_tributos": valores["tributos"] - ref.tributos,
        "unitario": unitario,
        "delta_unitario": valores["unitario"] - unitario if unitario is not None else None,
        "total": unitario * (ref.quantidade or item.quantidade) if unitario is not None else None,
        "status": ref.status,
    }


def simular_importacao(req: SimulacaoImportacao, client_id: str) -> dict:
    ncms = {i.ncm for i in req.itens}
    tarifas = buscar_tarifas(client_id, ncms - req.ajustes.keys())
    for codigo, ajuste in req.ajustes.items():
        tarifas[codigo] = dict(ajuste.model_dump(exclude_none=True), fonte="Ajuste manual", observacao="")
    faltam = sorted(ncms - tarifas.keys())
    if faltam:
        raise ValueError("Preencha as alíquotas ausentes em Revisar NCM. " + ", ".join(faltam))
    with localcontext() as ctx:
        ctx.prec = 48
        return _calcular(req, tarifas)


def _calcular(req: SimulacaoImportacao, tarifas: dict) -> dict:
    p, itens = req.parametros, req.itens
    skus = [i.sku for i in itens]
    fob = [i.quantidade * i.unitario_usd for i in itens]
    volumes = [i.volume_m3 for i in itens]
    pesos_log = volumes if len(itens) > 1 else [Decimal(1)]
    parcial = len(itens) > 1 and not all(volumes) and bool(
        p.frete_usd or p.frete or p.rodoviario or p.armazenagem
    )
    avisos = []
    if parcial:
        avisos.append("Custo parcial nos itens sem m³. A logística foi distribuída entre os volumes conhecidos.")
    if p.segundo_percentual:
        avisos.append("Segundo pagamento adicional hipotético. Confira se já integra o valor da mercadoria.")
    if p.modo_st != "sem":
        avisos.append("A ST usa a operação da trading. Confirme mercadoria, CEST, bases e enquadramento.")
    if any(i.referencia and i.referencia.status not in ("", "OK") for i in itens):
        avisos.append("Confira os itens sinalizados pela planilha, inclusive rateios de kits e cubagem.")
    if any(i.referencia and i.referencia.quantidade not in (None, i.quantidade) for i in itens):
        avisos.append("Quantidade alterada. A planilha mantém a quantidade original. Revise o volume e a ST total.")
    total_usd = sum(fob)
    mercadorias = _rateio(total_usd * p.cambio_pago, fob, skus)
    frete = _rateio(p.frete, pesos_log, skus)
    rodoviario = _rateio(p.rodoviario, pesos_log, skus)
    armazenagem = _rateio(p.armazenagem, pesos_log, skus)
    outras = _rateio(p.outras, fob, skus)
    aduaneiras = _rateio(p.aduaneiras_em_outras, fob, skus)
    adicional = _rateio(total_usd * (p.ptax or ZERO) * p.segundo_percentual / 100, fob, skus)
    # Frete e seguro fiscais compõem as bases. O desembolso entra apenas nas despesas em reais.
    fiscal = _rateio(total_usd * p.cambio_fiscal, fob, skus)
    frete_fiscal = _rateio(p.frete_usd * p.cambio_fiscal, pesos_log, skus)
    seguro_fiscal = _rateio(p.seguro_usd * p.cambio_fiscal, fob, skus)
    vas = [a + b + c for a, b, c in zip(fiscal, frete_fiscal, seguro_fiscal)]
    siscomex = _rateio(p.siscomex, vas, skus)
    linhas = []
    for j, item in enumerate(itens):
        tarifa = tarifas[item.ncm]
        taxas = {k: Decimal(str(tarifa[k])) / 100 for k in ("ii", "ipi", "pis", "cofins")}
        taxa_icms = Decimal(str(tarifa.get("icms", p.icms))) / 100
        va = vas[j]
        ii = _dinheiro(va * taxas["ii"])
        ipi = _dinheiro((va + ii) * taxas["ipi"])
        pis = _dinheiro(va * taxas["pis"])
        cofins = _dinheiro(va * taxas["cofins"])
        federais = ii + ipi + pis + cofins
        base = (va + federais + siscomex[j] + aduaneiras[j] + armazenagem[j]) / (1 - taxa_icms)
        icms = _dinheiro(base * taxa_icms)
        tributos = federais + siscomex[j] + icms
        st, origem_st, mva = _st(item, p)
        logistica = frete[j] + rodoviario[j] + armazenagem[j]
        sem_st = mercadorias[j] + logistica + outras[j] + tributos
        total = sem_st + st + adicional[j]
        linha = {
            "sku": item.sku, "ncm": item.ncm, "quantidade": item.quantidade,
            "parcial": parcial and not volumes[j],
            "tarifa": {**tarifa, "icms": taxa_icms * 100},
            "fob_usd": fob[j], "mercadoria": mercadorias[j],
            "frete_fiscal": frete_fiscal[j], "seguro_fiscal": seguro_fiscal[j],
            "va": va, "base_ipi": va + ii, "base_icms": _dinheiro(base),
            "ii": ii, "ipi": ipi, "pis": pis, "cofins": cofins, "siscomex": siscomex[j],
            "icms": icms, "tributos": tributos, "st": st, "origem_st": origem_st,
            "mva_aplicada": mva, "logistica": logistica, "outras": outras[j],
            "segundo": adicional[j], "sem_st": sem_st / item.quantidade,
            "unitario": total / item.quantidade, "total": total,
        }
        linha["comparacao"] = _comparar(item, linha, p)
        linhas.append(linha)
    if p.modo_st.startswith("mva") and any(l["origem_st"] == "Informada" for l in linhas):
        avisos.append("Sem MVA, foi usada a ST informada por SKU. Veja a origem no detalhamento.")
    somar = (*TRIBUTOS, "tributos", "mercadoria", "logistica", "outras", "va", "st", "segundo", "total")
    totais = {k: sum(l[k] for l in linhas) for k in somar}
    totais.update(fob_usd=total_usd, volume_m3=sum(volumes), quantidade=sum(i.quantidade for i in itens))
    refs = [l["comparacao"] for l in linhas if l["comparacao"]]
    if len(refs) == len(linhas):
        totais["tributos_planilha"] = _dinheiro(sum(r["tributos"] for r in refs))
        if all(r["total"] is not None for r in refs):
            totais["planilha"] = _dinheiro(sum(r["total"] for r in refs))
            totais["diferenca"] = totais["total"] - totais["planilha"]
        else:
            avisos.append("A planilha não tem custo equivalente para este cenário. Compare os tributos.")
    elif refs:
        avisos.append("Há itens sem referência. A comparação está disponível apenas por SKU.")
    return {"itens": linhas, "totais": totais, "avisos": avisos, "parcial": parcial}
