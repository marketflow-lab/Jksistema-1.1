"""Consulta em lote para o simulador, em pontos percentuais e sem atualizar cadastros."""

from contextlib import closing
from functools import lru_cache
import json
from math import isfinite
from pathlib import Path
import re
import sqlite3

from openpyxl import load_workbook

from backend.services import impostos_ncm
from backend.services.impostos_common import _normalizar_aliquota_percentual, _normalizar_coluna_ncm_excel


_TRIBUTOS = ("ii", "ipi", "pis", "cofins")

# II (TEC/Gecex dez/2026), IPI (TIPI nov/2026), PIS e Cofins para revenda
# (Leis 10.485/2002 e 10.865/2004). Sem Ex ou destinação especial.
# A Cofins já inclui o adicional de 0,60 p.p. onde aplicável em 2026.
_REVENDAS_2026 = {
    "40093100": (12.60, 6.50, 2.10, 9.65),
    "82075011": (16.20, 5.20, 2.10, 9.65),
    "83012000": (16.00, 6.50, 3.12, 14.37),
    "84133010": (18.00, 3.25, 3.12, 14.97),
    "84133020": (18.00, 3.25, 3.12, 14.97),
    "84138100": (12.60, 0.00, 2.10, 10.25),
    "84139190": (12.60, 3.25, 2.10, 10.25),
    "84141000": (12.60, 0.00, 2.10, 10.25),
    "84189900": (12.60, 9.75, 2.10, 9.65),
    "84212300": (16.00, 5.20, 3.12, 14.97),
    "84213990": (12.60, 0.00, 2.10, 9.65),
    "84249090": (12.60, 3.25, 2.10, 10.25),
    "84812090": (12.60, 0.00, 2.10, 9.65),
    "84814000": (12.60, 0.00, 2.10, 10.25),
    "84818019": (16.20, 0.00, 2.10, 10.25),
    "84818092": (12.60, 0.00, 2.10, 10.25),
    "84821010": (16.00, 7.80, 2.10, 9.65),
    "84831020": (16.00, 0.00, 3.12, 14.97),
    "85122022": (18.00, 9.75, 3.12, 14.37),
    "85129000": (16.00, 9.75, 3.12, 14.37),
    "85291090": (16.00, 6.50, 2.10, 9.65),
    "85332190": (16.00, 6.50, 2.10, 9.65),
    "85353019": (16.00, 3.25, 2.10, 9.65),
    "85364100": (16.00, 3.25, 2.10, 9.65),
    "85365090": (16.00, 9.75, 2.10, 9.65),
    "85371090": (18.00, 9.75, 2.10, 9.65),
    "85399090": (12.60, 9.75, 2.10, 9.65),
    "85432000": (12.60, 3.25, 2.10, 9.65),
    "85444200": (8.00, 5.00, 2.10, 9.65),
    "87081000": (18.00, 3.25, 3.12, 14.37),
    "87082993": (18.00, 3.25, 3.12, 14.37),
    "87082994": (18.00, 3.25, 3.12, 14.37),
    "87082999": (18.00, 3.25, 3.12, 14.37),
    "87083090": (18.00, 3.25, 3.12, 14.37),
    "87084080": (18.00, 3.25, 3.12, 14.37),
    "87089100": (18.00, 3.25, 3.12, 14.37),
    "87089990": (18.00, 3.25, 3.12, 14.37),
    "90261029": (18.00, 0.00, 2.10, 10.25),
    "90262090": (18.00, 0.00, 2.10, 10.25),
    "90269010": (16.00, 15.00, 2.10, 10.25),
    "90303910": (12.60, 3.25, 2.10, 9.65),
    "90328925": (16.00, 9.75, 3.12, 14.37),
    "90328981": (12.60, 9.75, 2.10, 10.25),
    "90328982": (12.60, 9.75, 2.10, 10.25),
}


def _observacao(ncm: str) -> str:
    notas = []
    if ncm in {"90261029", "90262090", "84821010", "85291090"}:
        notas.append("Confira se há Ex de II aplicável ao produto.")
    if ncm in {"84133010", "84133020", "84139190", "84189900", "84212300", "85365090", "85432000"}:
        notas.append("Confira se há Ex de IPI aplicável ao produto.")
    if ncm in {"84812090", "84818092"}:
        notas.append("Revise PIS/Cofins conforme a destinação prevista no Anexo II, itens 12 e 13, da Lei 10.485.")
    if ncm in {"84139190", "85365090"}:
        notas.append("Revise PIS/Cofins se o produto se enquadrar no Ex 01 da Lei 10.485.")
    if ncm == "84249090":
        notas.append("Confira o adicional de Cofins de 0,60 p.p. A Lei 10.865, art. 8º, § 21, XIV, excetua o antigo 8424.90.00.")
    return " ".join(notas)


def _registro(valores, fonte, observacao=""):
    return {**dict(zip(_TRIBUTOS, valores)), "fonte": fonte, "observacao": observacao}


def _explicitas(valores):
    # O importador de NCM grava 0 nas colunas numéricas quando a célula está vazia.
    return all(re.fullmatch(r"[0-9]+(?:[.,][0-9]+)?\s*%?", str(v).strip()) for v in valores)


def _do_cadastro(linha):
    try:
        extras = json.loads(linha["dados_extras_json"] or "{}")
    except (TypeError, ValueError):
        return None
    if not isinstance(extras, dict):
        return None
    originais = {_normalizar_coluna_ncm_excel(k): v for k, v in extras.items()}
    if not _explicitas(originais.get(t) for t in _TRIBUTOS):
        return None
    valores = tuple(linha[t] for t in _TRIBUTOS)
    if not all(isinstance(v, (int, float)) and isfinite(v) and v >= 0 for v in valores):
        return None
    return _registro(map(float, valores), "Cadastro NCM do JK")


def _consultar_banco(client_id, ncms):
    """None identifica uma instalação sem base. Um cadastro existente é soberano."""
    arquivo = Path(impostos_ncm._arquivo_db_ncm_impostos(client_id))
    if not arquivo.is_file():
        return None
    with closing(sqlite3.connect(arquivo.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        tabela = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ncm_referencia'").fetchone()
        if not tabela or not db.execute("SELECT 1 FROM ncm_referencia LIMIT 1").fetchone():
            return None
        resultado = {}
        for inicio in range(0, len(ncms), 500):
            lote = ncms[inicio:inicio + 500]
            parametros = ",".join("?" for _ in lote)
            linhas = db.execute(
                "SELECT ncm, ii, ipi, pis, cofins, dados_extras_json FROM ncm_referencia "
                f"WHERE ncm IN ({parametros})", lote,
            )
            for linha in linhas:
                if registro := _do_cadastro(linha):
                    resultado[linha["ncm"]] = registro
        return resultado


@lru_cache(maxsize=1)
def _indice_excel(arquivo: Path, versao_ns: int):
    """Apenas a planilha distribuída com o aplicativo é compartilhada em memória."""
    indice = {}
    with closing(load_workbook(arquivo, read_only=True, data_only=True, keep_links=False)) as livro:
        linhas = livro.worksheets[0].iter_rows(values_only=True)
        colunas = {_normalizar_coluna_ncm_excel(c): i for i, c in enumerate(next(linhas, ()))}
        codigo = colunas.get("ncmclean", colunas.get("ncm"))
        if codigo is None or not all(t in colunas for t in _TRIBUTOS):
            return {}
        limite = max(codigo, *(colunas[t] for t in _TRIBUTOS))
        for linha in linhas:
            if len(linha) <= limite:
                continue
            ncm = str(linha[codigo]).strip().replace(".", "")
            if not re.fullmatch("[0-9]{8}", ncm):
                continue
            valores = tuple(linha[colunas[t]] for t in _TRIBUTOS)
            if _explicitas(valores):
                indice[ncm] = tuple(_normalizar_aliquota_percentual(v) for v in valores)
    return indice


def buscar_tarifas(client_id: str, ncms: set[str]) -> dict[str, dict]:
    """Devolve apenas NCM exatos com os quatro tributos informados."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", client_id or ""):
        return {}
    codigos = {n for n in ncms if isinstance(n, str) and re.fullmatch("[0-9]{8}", n)}
    resultado = {
        n: _registro(_REVENDAS_2026[n], "TEC/TIPI · revenda 2026", _observacao(n))
        for n in codigos & _REVENDAS_2026.keys()
    }
    pendentes = sorted(codigos - resultado.keys())
    if not pendentes:
        return resultado
    cadastro = _consultar_banco(client_id, pendentes)
    if cadastro is not None:
        resultado.update(cadastro)
    else:
        arquivo = Path(getattr(impostos_ncm, "ARQUIVO_NCM_XLSX", "") or "")
        if arquivo.is_file():
            indice = _indice_excel(arquivo, arquivo.stat().st_mtime_ns)
            resultado.update({n: _registro(indice[n], "NCM.xlsx do JK") for n in pendentes if n in indice})
    return resultado
