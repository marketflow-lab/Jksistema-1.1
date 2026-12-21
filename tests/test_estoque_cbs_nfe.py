import base64
import gzip
from datetime import date, datetime
import inspect
from types import SimpleNamespace
from decimal import Decimal

import pytest

from backend.services import estoque_cbs_consultas as consultas
from backend.services import estoque_cbs_identidade as identidade
from backend.services.estoque_cbs_nfe import (
    NFeDescartada,
    NFePendente,
    avaliar_item,
    chave_valida,
    decodificar_xml,
    mapear_skus_bling,
    normalizar_cnpj,
    parse_nfe,
    selecionar_item,
)


COMPRADOR = "12345678000195"
FORNECEDOR = "11222333000181"
PRODUTO = {
    "sku": "0012", "unidade": "UN", "descricao": "Detalhe automotivo",
    "ncm": "87089990", "quantidade_total": "600", "classificacao_monofasica": "sim",
}
CUMULATIVO = {"regime": "lucro_presumido", "recuperaveis": ["ICMS"]}


def _documento(
    *, sku="0012", cst="01", status="100", finalidade="1", protocolo="135260000000001",
    cfop="5102", quantidade="1000", unidade="UN", ncm="87089990", total="20000.00",
    emitente=FORNECEDOR, destinatario=COMPRADOR, tipo="1", repetir_item=False,
):
    base_chave = f"352612{emitente}55001000000042100000123"
    resto = sum((ord(caractere) - 48) * (2 + i % 8) for i, caractere in enumerate(reversed(base_chave))) % 11
    dv = str(11 - resto if resto > 1 else 0)
    chave = base_chave + dv
    grupo = "Aliq" if cst == "01" else "NT"
    item = f"""<det nItem="1"><prod><cProd>{sku}</cProd><xProd>Peça para uso automotivo</xProd>
      <NCM>{ncm}</NCM><CFOP>{cfop}</CFOP><uCom>{unidade}</uCom><qCom>{quantidade}</qCom><vProd>{total}</vProd>
      <uTrib>{unidade}</uTrib><qTrib>{quantidade}</qTrib><vFrete>300.00</vFrete></prod><imposto>
      <ICMS><ICMS00><vICMS>800.00</vICMS></ICMS00></ICMS><IPI><IPITrib><vIPI>2000.00</vIPI></IPITrib></IPI>
      <PIS><PIS{grupo}><CST>{cst}</CST><pPIS>1.65</pPIS><vPIS>330.00</vPIS></PIS{grupo}></PIS>
      <COFINS><COFINS{grupo}><CST>{cst}</CST><pCOFINS>7.6</pCOFINS><vCOFINS>1520.00</vCOFINS></COFINS{grupo}></COFINS>
      </imposto></det>"""
    itens = item + (item.replace('nItem="1"', 'nItem="2"') if repetir_item else "")
    xml = f"""<?xml version="1.0" encoding="UTF-8"?>
      <nfeProc xmlns="http://www.portalfiscal.inf.br/nfe">
      <NFe><infNFe Id="NFe{chave}"><ide><cUF>35</cUF><cNF>00000123</cNF><natOp>Mercadorias</natOp>
        <mod>55</mod><serie>1</serie><nNF>42</nNF><dhEmi>2026-12-10T10:00:00-03:00</dhEmi>
        <tpNF>{tipo}</tpNF><tpEmis>1</tpEmis><cDV>{dv}</cDV><tpAmb>1</tpAmb><finNFe>{finalidade}</finNFe>
      </ide><emit><CNPJ>{emitente}</CNPJ><xNome>Emitente de teste</xNome></emit>
      <dest><CNPJ>{destinatario}</CNPJ><xNome>Destinatário de teste</xNome></dest>{itens}
      </infNFe></NFe><protNFe><infProt><tpAmb>1</tpAmb><chNFe>{chave}</chNFe>
      <nProt>{protocolo}</nProt><cStat>{status}</cStat></infProt></protNFe></nfeProc>"""
    return chave, inspect.cleandoc(xml).encode()


def _nota(**kwargs):
    chave, xml = _documento(**kwargs)
    return parse_nfe(xml, chave=chave, cnpj=COMPRADOR)


def _avaliar(nota, *, produto=PRODUTO, config=CUMULATIVO):
    item = selecionar_item(nota, produto["sku"])
    return avaliar_item(produto, nota, item, config)


@pytest.mark.parametrize(
    ("cnpj_ml", "tipo_xml", "status_xml", "aceita"),
    [
        (COMPRADOR, "0", "100", True),
        (FORNECEDOR, "0", "100", False),
        (COMPRADOR, "1", "100", False),
        (COMPRADOR, "0", "101", False),
    ],
)
def test_identidade_exige_cnpj_do_seller_em_entrada_propria_autorizada(
    monkeypatch, cnpj_ml, tipo_xml, status_xml, aceita,
):
    chave, xml = _documento(
        emitente=COMPRADOR, destinatario=FORNECEDOR, tipo=tipo_xml, status=status_xml, finalidade="4",
    )
    nota = {"id": "42", "chaveAcesso": chave, "dataEmissao": "2026-12-10 10:00:00", "tipo": "0", "situacao": "6"}
    conta = SimpleNamespace(seller_id="42", vinculo="vinculo-ml")
    cancelamentos = []
    conexao = SimpleNamespace(client_id="tenant-cbs", store_id="loja-cbs", loja="JK Peças")
    bl = SimpleNamespace(
        conexao=conexao,
        cancelar=lambda: cancelamentos.append(True),
        _pagina_entradas=lambda inicio, fim, pagina: [nota] if inicio <= date(2026, 12, 10) <= fim else [],
        _detalhar_nfe=lambda _id: nota,
        _obter_xml=lambda _chave, **kwargs: xml,
    )
    cancelar_original = bl.cancelar

    class Relogio(datetime):
        @classmethod
        def now(cls, tz):
            return cls(2026, 12, 16, tzinfo=tz)

    monkeypatch.setattr(identidade, "datetime", Relogio)
    monkeypatch.setattr(identidade, "_contas", lambda tenant, lojas: ([conta], 0))
    monkeypatch.setattr(identidade._LeituraML, "__init__", lambda self, tenant, conta, check: setattr(self, "conta", conta))
    monkeypatch.setattr(
        identidade._LeituraML, "get",
        lambda self, rota: {"id": "42", "site_id": "MLB", "identification": {"type": "CNPJ", "number": cnpj_ml}},
    )
    monkeypatch.setattr(identidade, "vinculos_mercado_livre", lambda tenant, lojas: {conexao.store_id: conta.vinculo})

    if aceita:
        prova = identidade.identificar_empresa_por_nfe(bl)
        assert (prova["cnpj"], prova["nome"], prova["vinculo_mercado_livre"]) == (
            COMPRADOR, "Emitente de teste", conta.vinculo,
        )
    else:
        with pytest.raises(identidade.BlingCBSError, match="NF-e própria autorizada"):
            identidade.identificar_empresa_por_nfe(bl)
    assert bl.cancelar is cancelar_original
    assert cancelamentos


def test_base64_gzip_bling_e_chave_alfanumerica():
    fornecedor = "AL234567000198"
    chave, xml = _documento(emitente=fornecedor)
    compactado = base64.b64encode(gzip.compress(xml)).decode()
    resposta = {"data": [{"nome": "nfe.xml", "conteudo": compactado}]}
    assert decodificar_xml(resposta) == xml
    assert normalizar_cnpj("AL.234.567/0001-98") == fornecedor
    assert chave_valida(chave)
    nota = parse_nfe(resposta, chave=chave, cnpj="12.345.678/0001-95")
    assert nota["fornecedor_cnpj"] == fornecedor
    assert nota["data_aquisicao"] == "2026-12-10"
    assert nota["itens"][0]["cst_pis"] == "01"

    with pytest.raises(NFePendente, match="ambíguos"):
        decodificar_xml({"data": resposta["data"] * 2})
    with pytest.raises(NFePendente, match="decodificado"):
        decodificar_xml(gzip.compress(xml)[:-8])


def test_validacao_chave_protocolo_periodo_e_cnpj():
    chave, xml = _documento()
    with pytest.raises(NFePendente, match="chave"):
        parse_nfe(xml, chave=chave[:-1] + str((int(chave[-1]) + 1) % 10), cnpj=COMPRADOR)
    with pytest.raises(NFePendente, match="não pertence"):
        parse_nfe(xml, chave=chave, cnpj="18118812000151")
    with pytest.raises(NFePendente, match="autorização"):
        _nota(protocolo="")
    with pytest.raises(NFeDescartada, match="fora do período"):
        parse_nfe(xml, chave=chave, cnpj=COMPRADOR, data_fim="2026-12-09")
    assert _nota(status="150")["protocolo"] == "135260000000001"

    dtd = b'<!DOCTYPE nfeProc [<!ENTITY teste "external">]>'
    xml_dtd = xml.replace(b"?>", b"?>" + dtd)
    with pytest.raises(NFePendente, match="processada"):
        parse_nfe(xml_dtd, chave=chave, cnpj=COMPRADOR)


@pytest.mark.parametrize(
    "parametros",
    [
        {"status": "101"}, {"status": "110"}, {"finalidade": "4"}, {"cfop": "5202"},
        {"cfop": "5152"}, {"cfop": "5905"}, {"cfop": "5551"},
    ],
)
def test_cancelamento_denegacao_devolucao_transferencia_remessa_e_imobilizado(parametros):
    with pytest.raises(NFeDescartada):
        _nota(**parametros)


def test_sku_preserva_zeros_e_correspondencia_ambigua():
    nota = _nota()
    assert selecionar_item(nota, "0012")["numero_item"] == "1"
    assert selecionar_item(nota, "12") is None
    assert selecionar_item(nota, "COD-INTERNO", codigo_xml="0012")["numero_item"] == "1"
    with pytest.raises(NFePendente, match="mais de um item"):
        selecionar_item(_nota(repetir_item=True), "0012")


def test_custo_tributos_recuperaveis_e_parcela():
    nota = _nota()
    linha = _avaliar(nota)
    assert linha["xml_validado"]
    assert linha["situacao_fiscal"] == "elegivel"
    assert linha["custo_total_aquisicao"] == "21500.00"
    assert Decimal(linha["custo_unitario"]) == Decimal("21.50")
    assert linha["valor_estoque"] == "12900.00"
    assert linha["credito_potencial"] == "1193.25"
    assert linha["parcela_mensal"] == "99.44"
    assert linha["memoria_calculo"]["tributos_adicionados"] == {"IPI": "2000.00"}
    assert linha["memoria_calculo"]["tributos_deduzidos"] == {"ICMS": "800.00"}

    ajuste = {f"{nota['chave']}:1": {"recuperaveis": ["ICMS", "IPI"]}}
    revisado = _avaliar(nota, config={**CUMULATIVO, "ajustes_aquisicao": ajuste})
    assert revisado["custo_total_aquisicao"] == "19500.00"
    sem_revisao = _avaliar(nota, config={"regime": "lucro_presumido"})
    assert sem_revisao["situacao_fiscal"] == "pendente"
    assert sem_revisao["credito_potencial"] is None


def test_unidade_diferente_exige_conversao_documentada():
    nota = _nota(unidade="CX", quantidade="100")
    pendente = _avaliar(nota)
    assert not pendente["xml_validado"]
    assert pendente["valor_estoque"] is None
    ajuste = {f"{nota['chave']}:1": {"fator_conversao": "10"}}
    convertido = _avaliar(nota, config={**CUMULATIVO, "ajustes_aquisicao": ajuste})
    assert convertido["quantidade_aquisicao_convertida"] == "1000"
    assert convertido["valor_estoque"] == "12900.00"


def test_custo_e_ncm_invalidos():
    assert _avaliar(_nota(total="-1"))["custo_unitario"] is None
    assert not _avaliar(_nota(ncm="89082000"))["xml_validado"]


@pytest.mark.parametrize("cst", ["04", "06", "07", "08", "09"])
def test_vedacoes_tributarias_mesmo_com_produto_monofasico(cst):
    nota = _nota(cst=cst)
    confirmado = {f"{nota['chave']}:1": {"inciso_ii": "lei_10485_art3_ii"}}
    linha = _avaliar(nota, config={**CUMULATIVO, "ajustes_aquisicao": confirmado})
    assert linha["situacao_fiscal"] == "nao_elegivel"
    assert linha["credito_potencial"] == "0.00"


def test_monofasico_simples_e_regime_regular():
    nota = _nota()
    real = _avaliar(nota, config={"regime": "lucro_real", "recuperaveis": []})
    assert real["situacao_fiscal"] == "pendente"
    assert real["credito_potencial"] is None

    ajustes = {f"{nota['chave']}:1": {"inciso_ii": "lei_10485_art3_ii"}}
    tradicional = _avaliar(nota, config={"regime": "simples", "recuperaveis": [], "ajustes_aquisicao": ajustes})
    assert tradicional["situacao_fiscal"] == "nao_elegivel"
    hibrido = _avaliar(nota, config={"regime": "simples_hibrido", "recuperaveis": [], "ajustes_aquisicao": ajustes})
    assert hibrido["hipotese"] == "monofasico"
    assert hibrido["situacao_fiscal"] == "elegivel"


def test_credito_importacao_direta_por_contribuicoes_pagas():
    nota = _nota(emitente=COMPRADOR, destinatario=FORNECEDOR, tipo="0", cfop="3102")
    pendente = _avaliar(nota)
    assert pendente["situacao_fiscal"] == "pendente"
    assert pendente["percentual"] is None
    ajustes = {f"{nota['chave']}:1": {
        "pis_importacao_pago_unidade": "0.25", "cofins_importacao_pago_unidade": "0.75",
        "quantidade_importada_comprovada": "600", "adicional_cofins_excluido": True,
    }}
    comprovado = _avaliar(nota, config={**CUMULATIVO, "ajustes_aquisicao": ajustes})
    assert comprovado["origem_aquisicao"] == "importacao_direta"
    assert comprovado["credito_potencial"] == "600.00"
    assert comprovado["percentual"] is None


def test_importacao_por_encomenda_e_conta_e_ordem_tem_tratamento_distinto():
    chave, xml = _documento()
    marcador = b"</prod>"
    di = b"<DI><tpIntermedio>3</tpIntermedio></DI>"
    revenda = parse_nfe(xml.replace(marcador, di + marcador), chave=chave, cnpj=COMPRADOR)
    assert _avaliar(revenda)["origem_aquisicao"] == "mercado_interno"
    assert _avaliar(revenda)["percentual"] == "9.25"

    di = di.replace(b">3<", b">2<")
    conta_e_ordem = parse_nfe(xml.replace(marcador, di + marcador), chave=chave, cnpj=COMPRADOR)
    assert _avaliar(conta_e_ordem)["situacao_fiscal"] == "pendente"
    assert _avaliar(conta_e_ordem)["percentual"] is None


def test_vedacao_parcial_restringe_base_e_credito():
    nota = _nota()
    config = {
        "regime": "lucro_real", "recuperaveis": ["ICMS"],
        "ajustes_aquisicao": {f"{nota['chave']}:1": {"percentual_vedacao_parcial": "40"}},
    }
    linha = _avaliar(nota, config=config)
    assert linha["hipotese"] == "vedacao_parcial"
    assert linha["valor_elegivel"] == "5160.00"
    assert linha["credito_potencial"] == "477.30"


def test_custo_inclui_pis_cofins_st_apenas_se_compuserem_valor_de_nfe():
    chave, xml = _documento()
    tributos_st = (
        b"<PISST><vPIS>70.00</vPIS><indSomaPISST>0</indSomaPISST></PISST>"
        b"<COFINSST><vCOFINS>300.00</vCOFINS><indSomaCOFINSST>1</indSomaCOFINSST></COFINSST>"
    )
    xml = xml.replace(b"</imposto>", tributos_st + b"</imposto>")
    linha = _avaliar(parse_nfe(xml, chave=chave, cnpj=COMPRADOR))
    assert linha["valor_pis_st"] == "70.00"
    assert linha["custo_total_aquisicao"] == "21800.00"
    assert linha["memoria_calculo"]["tributos_adicionados"]["COFINS_ST"] == "300.00"


def _item_bling(**campos):
    return {
        "codigo": "0012", "descricao": " PEÇa  para uso automotivo ", "classificacaoFiscal": "8708.99.90",
        "unidade": "UN", "quantidade": 1000, "valor": 20, **campos,
    }


def test_vinculo_automatico_exige_cinco_campos_da_mesma_nfe_e_preserva_zeros():
    nota = _nota(sku="FOR-5", unidade="UNIDAD")
    detalhe = {"chaveAcesso": nota["chave"], "itens": [_item_bling()]}
    assert mapear_skus_bling(detalhe, nota, {"0012", "12"}, {}) == {"1": "0012"}
    for campo, divergencia in (
        ("codigo", 12), ("descricao", "Peça para outro uso"), ("classificacaoFiscal", "8708.99.91"),
        ("unidade", "PAR"), ("quantidade", 999), ("valor", 19.99),
    ):
        detalhe_divergente = {**detalhe, "itens": [_item_bling(**{campo: divergencia})]}
        assert mapear_skus_bling(detalhe_divergente, nota, {"0012", "12"}, {}) == {}
    assert mapear_skus_bling({**detalhe, "chaveAcesso": ""}, nota, {"0012"}, {}) == {}


def test_vinculo_automatico_preserva_ajuste_explicito_e_itens_ambiguos():
    nota = _nota(sku="FOR-5")
    detalhe = {"chaveAcesso": nota["chave"], "itens": [_item_bling()]}
    assert mapear_skus_bling(detalhe, nota, {"0012", "FOR-5"}, {}) == {}
    assert mapear_skus_bling(detalhe, nota, {"0012", "12"}, {"1": "12"}) == {}
    assert mapear_skus_bling(detalhe, nota, {"0012", "12"}, {"2": "0012"}) == {}
    detalhe_ambiguo = {**detalhe, "itens": [_item_bling(), _item_bling(codigo="12")]}
    assert mapear_skus_bling(detalhe_ambiguo, nota, {"0012", "12"}, {}) == {}
    detalhe_codigo_repetido = {**detalhe, "itens": [_item_bling(), _item_bling(descricao="Outro item")]}
    assert mapear_skus_bling(detalhe_codigo_repetido, nota, {"0012"}, {}) == {}
    assert mapear_skus_bling(detalhe, _nota(sku="FOR-5", repetir_item=True), {"0012"}, {}) == {}


def _compra_bling(*, tipo_xml="1", recebimento="2026-12-13", detalhe_extra=None):
    campos = {"emitente": COMPRADOR, "destinatario": FORNECEDOR, "cfop": "1102"} if tipo_xml == "0" else {}
    chave, xml = _documento(sku="FOR-5", unidade="UNIDAD", tipo=tipo_xml, **campos)
    xml = xml.replace(b"<tpNF>", b"<dhSaiEnt>2026-12-11T09:00:00-03:00</dhSaiEnt><tpNF>")
    resumo = {
        "id": "42", "chaveAcesso": chave, "dataEmissao": "2026-12-10", "dataOperacao": recebimento,
        "situacao": 5, "tipo": 0,
    }
    detalhe = {**resumo, "itens": [_item_bling()], **(detalhe_extra or {})}
    bl = SimpleNamespace(detalhar_nfe=lambda _: detalhe)
    db = SimpleNamespace(ler_xml=lambda registro, chave: xml)
    config = {**CUMULATIVO, "data_inicio": "2026-12-01", "data_fim": "2026-12-31"}
    return db, {"cnpj": COMPRADOR}, bl, consultas._metadados_nfe(resumo), detalhe, config


@pytest.mark.parametrize("sku_explicito", [None, "12"])
def test_consulta_avalia_compra_com_saida_e_recebimento_em_dias_distintos(sku_explicito):
    db, registro, bl, resumo, _, config = _compra_bling()
    if sku_explicito:
        config["ajustes_aquisicao"] = {f"{resumo['chave']}:1": {"sku_interno": sku_explicito}}
    dados = {
        "config": config, "linhas": [PRODUTO, {**PRODUTO, "sku": "12"}],
        "resultados": {}, "pisos_bloqueados": {},
    }
    consultas._processar_nota(db, registro, bl, dados, resumo, {"0012": "0", "12": "1"})
    linha = dados["resultados"]["1" if sku_explicito else "0"]
    assert linha["xml_validado"] is True
    assert linha["sku_xml"] == "FOR-5"
    assert linha["data_aquisicao"] == "2026-12-13"
    assert linha["valor_estoque"] == "12900.00"
    assert linha["credito_potencial"] == "1193.25"


@pytest.mark.parametrize(
    "compra",
    [
        {"tipo_xml": "0"}, {"recebimento": "2026-12-10"}, {"recebimento": "2027-01-01"},
        {"detalhe_extra": {"dataOperacao": "2026-12-12"}},
        {"detalhe_extra": {"chaveAcesso": ""}},
        {"detalhe_extra": {"situacao": 1}},
    ],
)
def test_consulta_mantem_data_divergente_pendente_sem_vinculo_ou_cronologia_confirmados(compra):
    db, registro, bl, resumo, detalhe, config = _compra_bling(**compra)
    nota, localizado, erro = consultas._xml_nota(db, registro, bl, resumo, detalhe, config)
    assert nota is None
    assert localizado
    assert "data da operação no Bling diverge" in erro
