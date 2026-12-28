"""Integração do simulador com cadastros NCM temporários e isolados."""

from contextlib import closing
import json

from openpyxl import Workbook
import pytest

from backend.services import impostos_ncm
from backend.services.simulador_tarifas import buscar_tarifas


@pytest.fixture
def base(tmp_path, monkeypatch):
    for cliente in ("cliente-a", "cliente-b"):
        (tmp_path / cliente).mkdir()
    monkeypatch.setattr(impostos_ncm, "get_tenant_path", lambda cliente: tmp_path / cliente)
    monkeypatch.setattr(impostos_ncm, "ARQUIVO_NCM_XLSX", tmp_path / "NCM.xlsx", raising=False)
    return tmp_path


def _gravar(cliente, *registros):
    with closing(impostos_ncm._conexao_db_ncm_impostos(cliente)) as db:
        db.executemany(
            "INSERT OR REPLACE INTO ncm_referencia (ncm, ii, ipi, pis, cofins, dados_extras_json) "
            "VALUES (?, ?, ?, ?, ?, ?)", registros,
        )
        db.commit()


def _linha(ncm, ii=12.6, ipi=0):
    extras = {"II (%)": str(ii), "IPI (%)": "0%", "PIS (%)": "0.021", "COFINS (%)": "9,65%"}
    return ncm, ii, ipi, 2.1, 9.65, json.dumps(extras)


def test_consulta_exata_isola_clientes_e_nao_reutiliza_ajuste(base):
    _gravar("cliente-a", _linha("01010101"), _linha("01010102", ii=7))
    _gravar("cliente-b", _linha("01010101", ii=9))
    solicitar = {"01010101", "01010102", "010101", "12345678", "x01010101"}
    a = buscar_tarifas("cliente-a", solicitar)
    b = buscar_tarifas("cliente-b", solicitar)
    assert set(a) == {"01010101", "01010102"}
    assert set(b) == {"01010101"}
    assert a["01010101"]["ii"] == 12.6
    assert b["01010101"]["ii"] == 9
    assert a["01010102"]["ii"] == 7
    _gravar("cliente-a", _linha("01010101", ii=6))
    assert buscar_tarifas("cliente-a", solicitar)["01010101"]["ii"] == 6
    assert buscar_tarifas("../cliente-b", solicitar) == {}


def test_zero_explicito_e_distinto_de_ausencia_ou_erro(base):
    valida = _linha("12345678")
    originais = json.loads(valida[-1])
    ausente = {k: v for k, v in originais.items() if k != "IPI (%)"}
    registros = [valida, _linha("12345679", ipi=None)]
    for i, dado in enumerate((json.dumps(ausente), "{", "[]", json.dumps({**ausente, "IPI (%)": "#N/A"}))):
        registros.append((f"2234567{i}", *valida[1:-1], dado))
    _gravar("cliente-a", *registros)
    tarifas = buscar_tarifas("cliente-a", {r[0] for r in registros})
    assert set(tarifas) == {"12345678"}
    assert tarifas["12345678"]["ipi"] == 0
    assert tarifas["12345678"]["pis"] == 2.1


def test_instalacao_nova_le_planilha_sem_gravar_nem_completar_cadastro_existente(base):
    livro = Workbook()
    aba = livro.active
    aba.append(["NCM_Clean", "II (%)", "IPI (%)", "PIS (%)", "COFINS (%)"])
    aba.append(["01234567", 0.16, 0, "2,1%", "9,65%"])
    aba.append(["12345678", 0.16, None, 0.021, 0.0965])
    aba.append(["83012000", 0.99, 0, 0, 0])
    livro.save(base / "NCM.xlsx")
    livro.close()
    arquivo = base / "NCM.xlsx"
    conteudo = arquivo.read_bytes()
    ncms = {"01234567", "12345678", "83012000"}
    tarifas = buscar_tarifas("cliente-a", ncms)
    assert set(tarifas) == {"01234567", "83012000"}
    assert [tarifas["01234567"][t] for t in ("ii", "ipi", "pis", "cofins")] == [16, 0, 2.1, 9.65]
    assert tarifas["83012000"]["ii"] == 16
    assert not list((base / "cliente-a").iterdir())
    _gravar("cliente-b")
    assert buscar_tarifas("cliente-b", ncms) == tarifas
    _gravar("cliente-b", _linha("12345678"), _linha("83012000", ii=2))
    resultado = buscar_tarifas("cliente-b", ncms)
    assert set(resultado) == {"12345678", "83012000"}
    assert resultado["83012000"]["ii"] == 16
    assert arquivo.read_bytes() == conteudo


def test_revenda_2026_distingue_destinacao_ex_e_adicional_sem_cadastro(base):
    tarifas = buscar_tarifas("cliente-a", {"84133010", "87082999", "84249090", "84812090", "85365090", "90261029"})
    assert (tarifas["84133010"]["pis"], tarifas["84133010"]["cofins"]) == (3.12, 14.97)
    assert (tarifas["87082999"]["pis"], tarifas["87082999"]["cofins"]) == (3.12, 14.37)
    assert (tarifas["84249090"]["pis"], tarifas["84249090"]["cofins"]) == (2.1, 10.25)
    assert (tarifas["84812090"]["pis"], tarifas["84812090"]["cofins"]) == (2.1, 9.65)
    assert "8424.90.00" in tarifas["84249090"]["observacao"]
    assert "destinação" in tarifas["84812090"]["observacao"]
    assert "Ex 01" in tarifas["85365090"]["observacao"]
    assert "IPI" in tarifas["85365090"]["observacao"]
    assert "II" in tarifas["90261029"]["observacao"]
    assert all("2026" in tarifa["fonte"] for tarifa in tarifas.values())
