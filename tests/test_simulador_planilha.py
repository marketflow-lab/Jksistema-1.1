"""Validação do arquivo de comparação sem persistir ou acessar dados de clientes."""

from io import BytesIO

import openpyxl
import pytest

from backend.schemas.simulador_importacao import ItemImportacao
from backend.services.simulador_planilha import MAX_BYTES, ler_planilha


def _planilha(alteracoes=None, produtos_st=()):
    livro = openpyxl.Workbook()
    aba = livro.active
    aba.title = "Imposto de Importação"
    aba["Y2"], aba["Z2"], aba["AE2"] = 4, 10, 5
    for coluna, titulo in {
        "A": "SKU", "B": "NCM", "C": "Qtd inv.", "D": "m³ 4P", "F": "F. intl.",
        "G": "F. rod.", "H": "Armaz.", "M": "ST Port", "O": "Status", "P": "Formal US$",
        "R": "II est.", "S": "IPI est.", "T": "PIS est.", "U": "COF est.",
        "V": "Siscomex est.", "W": "ICMS est.", "X": "Total est.",
        "Y": "Custo un. est. sem ST", "Z": "Custo un. + ST ref. (hip.)",
        "AF": "Valor total do produto por unidade (R$) - hipótese",
    }.items():
        aba[coluna + "4"] = titulo
    for coluna, tributo in zip("RSTUVW", (6, 4, 2, 6, 2, 2)):
        aba[coluna + "3"] = aba[coluna + "7"] = tributo
        aba[coluna + "5"] = aba[coluna + "6"] = tributo / 2
    for celula, valor in {
        "A5": "0007", "B5": "1234.56.78", "C5": 3, "D5": 1, "F5": 12, "G5": 6, "H5": 2,
        "M5": 0, "O5": "OK", "P5": 12, "X5": 11, "Y5": 28, "Z5": 28, "AF5": 48,
        "A6": "ABC-2", "B6": 22223344, "C6": 2, "D6": 0, "M6": 4, "O6": "m³ zero",
        "P6": 12, "X6": 11, "Y6": 32, "Z6": 34, "AF6": 64,
        "A7": "TOTAL", "C7": 5, "F7": 12, "G7": 6, "H7": 2, "P7": 24,
        "A8": "Nota após o total", **(alteracoes or {}),
    }.items():
        aba[celula] = valor
    if produtos_st:
        aba_st = livro.create_sheet("ProdutosST")
        colunas = ("B", "D", "E", "L", "M", "Q")
        for c, titulo in zip(colunas, ("SKU", "NCM", "Quant.", "Valor base", "Valor total", "MVA org.")):
            aba_st[c + "5"] = titulo
        for i, produto in enumerate(produtos_st, start=6):
            for c, valor in zip(colunas, produto):
                aba_st[f"{c}{i}"] = valor
    arquivo = BytesIO()
    livro.save(arquivo)
    return arquivo.getvalue()


def test_importa_referencias_sem_consolidar_st_pagamento_ou_volume_ausente():
    dados = ler_planilha(_planilha())
    a, b = dados["itens"]
    assert (a["sku"], a["ncm"], a["unitario_usd"], a["st"]) == ("0007", "12345678", 4, 0)
    assert (b["volume_m3"], b["unitario_usd"], b["st"]) == (0, 6, 4)
    assert b["referencia"] == {"sem_st": 32, "com_st": 34, "final": 64, "tributos": 11, "status": "m³ zero"}
    assert dados["parametros"] == {
        "cambio_fiscal": 4, "cambio_pago": 4, "ptax": 5, "outras": 10,
        "frete": 12, "rodoviario": 6, "armazenagem": 2, "siscomex": 2,
    }
    assert sum(dados["tributos_planilha"].values()) == 22
    assert any("cubagem zero" in aviso for aviso in dados["avisos"])


def test_mva_apenas_para_correspondencia_unica_com_bases_validas():
    item = ("ABC-2", 22223344, 2, 80, 85, 0.7234)
    for linhas in [
        [item, item], [("ABC-K", *item[1:])], [("ABC-2", 22223345, *item[2:])],
        [("ABC-2", 22223344, 5, *item[3:])], [item[:-1]], [(*item[:4], 0, item[5])],
    ]:
        b = ler_planilha(_planilha(produtos_st=linhas))["itens"][1]
        assert {"base_st", "base_propria", "mva"}.isdisjoint(b)
    b = ler_planilha(_planilha(produtos_st=[item]))["itens"][1]
    assert (b["mva"], b["base_st"], b["base_propria"]) == (72.34, 85, 80)


def test_preco_fracionario_e_cubagem_atendem_a_precisao_da_simulacao():
    dados = ler_planilha(_planilha({
        "C5": 9, "C7": 11, "D5": 0.1 + 0.2, "Y5": 84 / 9, "Z5": 84 / 9, "AF5": 16,
    }))
    item = ItemImportacao.model_validate(dados["itens"][0])
    assert round(float(item.unitario_usd) * item.quantidade, 2) == 12
    assert float(item.volume_m3) == 0.3


@pytest.mark.parametrize(("alteracoes", "mensagem"), [
    ({"A4": "Fornecedor"}, "cabeçalhos"),
    ({"A6": "0007"}, "repetido"),
    ({"B5": None}, "NCM.*linha 5"),
    ({"C5": 2.5}, "inteira"),
    ({"X6": "=SUM(R6:W6)"}, "X6"),
    ({"Y5": 99}, "Y5"),
    ({"AF5": 49}, "AF5"),
    ({"R3": 7}, "R7"),
    ({"A7": None}, "TOTAL"),
])
def test_rejeita_dados_incompletos_ou_inconsistentes(alteracoes, mensagem):
    with pytest.raises(ValueError, match=mensagem):
        ler_planilha(_planilha(alteracoes))


def test_limites_do_arquivo():
    with pytest.raises(ValueError, match="5 MB"):
        ler_planilha(bytes(MAX_BYTES + 1))
    with pytest.raises(ValueError, match="XLSX"):
        ler_planilha(b"sem estrutura Excel")
