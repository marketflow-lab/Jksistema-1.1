"""Leitura do demonstrativo de importação sem executar fórmulas ou gravar o arquivo."""

import re
from io import BytesIO
from math import isclose
from zipfile import ZipFile

import openpyxl
from openpyxl.utils import get_column_letter


MAX_BYTES = 5 * 1024 * 1024
MAX_ITENS = 500
_ABA = "Imposto de Importação"
_TRIBUTOS = dict(zip("RSTUVW", ("ii", "ipi", "pis", "cofins", "siscomex", "icms")))
_LOGISTICA = {"F": "frete", "G": "rodoviario", "H": "armazenagem"}
_CABECALHO = {
    "A": "SKU", "B": "NCM", "C": "Qtd inv.", "D": "m³ 4P", "F": "F. intl.",
    "G": "F. rod.", "H": "Armaz.", "M": "ST Port", "O": "Status", "P": "Formal US$",
    "R": "II est.", "S": "IPI est.", "T": "PIS est.", "U": "COF est.",
    "V": "Siscomex est.", "W": "ICMS est.", "X": "Total est.",
    "Y": "Custo un. est. sem ST", "Z": "Custo un. + ST ref.", "AF": "Valor total do produto por unidade",
}


def _ler_arquivo(conteudo):
    if not conteudo or len(conteudo) > MAX_BYTES:
        raise ValueError("Envie uma planilha .xlsx de até 5 MB.")
    arquivo = BytesIO(conteudo)
    try:
        with ZipFile(arquivo) as pacote:
            entradas = pacote.infolist()
            if (len(entradas) > 1000 or sum(e.file_size for e in entradas) > 32 * 1024 * 1024
                    or any(e.flag_bits & 1 for e in entradas)):
                raise ValueError
        livro = openpyxl.load_workbook(arquivo, read_only=True, data_only=True, keep_links=False)
        try:
            if _ABA not in livro.sheetnames:
                return [], {}
            colunas = [get_column_letter(i) for i in range(1, 33)]
            linhas = []
            for linha in livro[_ABA].iter_rows(min_row=2, max_row=MAX_ITENS + 5, max_col=32, values_only=True):
                linhas.append(dict(zip(colunas, linha)))
                if str(linha[0]).strip().upper() == "TOTAL":
                    break
            return linhas, _indice_st(livro)
        finally:
            livro.close()
    except Exception:
        raise ValueError("XLSX inválido, protegido ou maior que o limite de leitura.") from None


def _numero(valor, celula, *, limite=10_000_000_000, positivo=False, opcional=False):
    if opcional and valor in (None, ""):
        return None
    if type(valor) not in (int, float) or not 0 <= valor <= limite or (positivo and not valor):
        raise ValueError(f"Valor inválido ou ausente em {celula}. Recalcule e salve a planilha.")
    return float(valor)


def _conferir(valor, esperado, celula):
    if not isclose(valor, esperado, abs_tol=0.011, rel_tol=1e-9):
        raise ValueError(f"Valor divergente em {celula}. Confira os rateios e recalcule a planilha.")


def _texto(valor):
    if isinstance(valor, float) and valor.is_integer():
        return str(int(valor))
    return str(valor).strip() if valor is not None else ""


def _ncm(valor):
    texto = _texto(valor)
    return texto.replace(".", "") if re.fullmatch(r"[0-9]{4}\.?[0-9]{2}\.?[0-9]{2}", texto) else ""


def _indice_st(livro):
    """Usa a MVA original opcional apenas para mercadorias inequivocamente conciliadas."""
    if "ProdutosST" not in livro.sheetnames:
        return {}
    linhas = livro["ProdutosST"].iter_rows(min_row=5, max_col=17, values_only=True)
    cabecalho = next(linhas, ())
    if not cabecalho or tuple(cabecalho[i] for i in (1, 3, 4, 11, 12, 16)) != (
        "SKU", "NCM", "Quant.", "Valor base", "Valor total", "MVA org."
    ):
        return {}
    indice = {}
    for i, linha in enumerate(linhas, start=6):
        if i > 2 * MAX_ITENS + 5:
            return {}  # Não se pode garantir a unicidade com uma leitura parcial.
        sku = _texto(linha[1])
        if not sku or type(linha[4]) not in (int, float):
            continue
        chave = (sku, _ncm(linha[3]), linha[4])
        if chave in indice:
            indice[chave] = {}
            continue
        indice[chave] = {}
        try:
            indice[chave] = {
                "base_propria": _numero(linha[11], f"L{i}", positivo=True),
                "base_st": _numero(linha[12], f"M{i}", positivo=True),
                "mva": round(100 * _numero(linha[16], f"Q{i}", limite=10), 6),
            }
        except ValueError:
            continue
    return indice


def ler_planilha(conteudo: bytes) -> dict:
    """Importa os custos originais como referências independentes da simulação por NCM."""
    linhas, st_por_produto = _ler_arquivo(conteudo)
    if len(linhas) < 3 or any(not _texto(linhas[2][c]).startswith(t) for c, t in _CABECALHO.items()):
        raise ValueError(f'Use o modelo com a aba "{_ABA}" e os cabeçalhos na linha 4.')
    if len(linhas) < 5 or _texto(linhas[-1]["A"]).upper() != "TOTAL":
        raise ValueError(f"Inclua de 1 a {MAX_ITENS} produtos e encerre com a linha TOTAL.")
    configuracao, bases, _, *produtos, total = linhas

    cambio = _numero(configuracao["Y"], "Y2", limite=1000, positivo=True)
    ptax = _numero(configuracao["AE"], "AE2", limite=1000, positivo=True)
    outras = _numero(configuracao["Z"], "Z2")
    tributos = {nome: _numero(bases[c], f"{c}3") for c, nome in _TRIBUTOS.items()}
    linha_total = len(produtos) + 5
    valor_lote = _numero(total["P"], f"P{linha_total}", positivo=True)
    somas = dict.fromkeys(["C", "P", *_LOGISTICA, *_TRIBUTOS], 0.0)
    itens = []
    vistos = set()
    for i, linha in enumerate(produtos, start=5):
        sku = _texto(linha["A"])
        if not 1 <= len(sku) <= 80 or sku.startswith("#") or sku.casefold() in vistos:
            raise ValueError(f"SKU inválido ou repetido na linha {i}.")
        vistos.add(sku.casefold())
        ncm = _ncm(linha["B"])
        if not ncm:
            raise ValueError(f"Informe o NCM de oito dígitos na linha {i}.")
        quantidade = _numero(linha["C"], f"C{i}", limite=10_000_000, positivo=True)
        if not quantidade.is_integer():
            raise ValueError(f"Informe uma quantidade inteira na linha {i}.")
        volume = round(_numero(linha["D"], f"D{i}", limite=1_000_000), 10)
        valor = _numero(linha["P"], f"P{i}", limite=min(10_000_000_000, quantidade * 10_000_000), positivo=True)
        unitario = round(valor / quantidade, 12)
        if not unitario:
            raise ValueError(f"Preço unitário inferior à precisão do simulador na linha {i}.")
        somas["C"] += quantidade
        somas["P"] += valor
        logistica = 0.0
        for c in _LOGISTICA:
            parcela = _numero(linha[c], f"{c}{i}", opcional=volume == 0) or 0.0
            somas[c] += parcela
            logistica += parcela
        impostos = _numero(linha["X"], f"X{i}")
        rateio = 0.0
        for c in _TRIBUTOS:
            parcela = _numero(linha[c], f"{c}{i}")
            somas[c] += parcela
            rateio += parcela
        _conferir(impostos, rateio, f"X{i}")
        st = _numero(linha["M"], f"M{i}", opcional=True)
        sem_st = _numero(linha["Y"], f"Y{i}")
        com_st = _numero(linha["Z"], f"Z{i}", opcional=st is None)
        final = _numero(linha["AF"], f"AF{i}", opcional=True)
        _conferir(sem_st, (valor * cambio + logistica + valor / valor_lote * outras + impostos) / quantidade, f"Y{i}")
        if st is None and (com_st is not None or final is not None):
            raise ValueError(f"Falta o ICMS-ST de referência na linha {i}.")
        if st is not None:
            _conferir(com_st, sem_st + st / quantidade, f"Z{i}")
        if final is not None:
            _conferir(final, com_st + valor / quantidade * ptax, f"AF{i}")
        itens.append({
            "sku": sku, "ncm": ncm, "quantidade": int(quantidade),
            "unitario_usd": unitario, "volume_m3": volume, "st": st,
            **st_por_produto.get((sku, ncm, quantidade), {}),
            "referencia": {
                "sem_st": sem_st, "com_st": com_st, "final": final,
                "tributos": impostos, "status": _texto(linha["O"])[:120],
            },
        })

    for c, soma in somas.items():
        celula = f"{c}{linha_total}"
        _conferir(_numero(total[c], celula), soma, celula)
        if c in _TRIBUTOS:
            _conferir(soma, tributos[_TRIBUTOS[c]], celula)

    avisos = [
        "O câmbio pago foi preenchido com o fiscal. Confirme a cotação da compra.",
        "Fretes e armazenagem usam a soma dos rateios arredondados. Confira os totais do embarque.",
        "Confira se o ICMS-ST pertence ao mesmo lote e se houve segundo pagamento antes de incluí-los.",
    ]
    if any(not item["volume_m3"] for item in itens):
        avisos.append("Há itens com cubagem zero. O custo de referência pode estar sem frete e armazenagem.")
    return {
        "itens": itens,
        "parametros": {
            "cambio_fiscal": cambio, "cambio_pago": cambio, "ptax": ptax,
            "outras": outras, "siscomex": tributos["siscomex"],
            **{nome: round(somas[c], 2) for c, nome in _LOGISTICA.items()},
        },
        "tributos_planilha": tributos,
        "avisos": avisos,
    }
