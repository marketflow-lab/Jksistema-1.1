"""Leitura de NF-e e estimativa gerencial do crédito de abertura da CBS."""

from __future__ import annotations

import base64
import binascii
from collections import Counter, defaultdict
from datetime import date, datetime
from decimal import Context, Decimal, InvalidOperation, ROUND_HALF_UP
import gzip
from io import BytesIO
import re
import unicodedata
import zlib

from lxml import etree

from backend.services.monofasico_rules import normalizar_ncm

FONTES_FISCAIS = (
    "https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214compilado.htm#art381",
    "https://www.planalto.gov.br/ccivil_03/_ato2023-2026/2026/decreto/d12955.htm#art605",
    "https://www.gov.br/sped/pt-br/assuntos/escrituracoes-digitais/efd-contribuicoes/"
    "documentos-tecnicos/nota-tecnica-013_2026-alteracoes-efd-contribuicoes-para-rtc-2027.pdf/@@display-file/file",
)
ALIQUOTA_INTERNA = Decimal("0.0925")
FIM_ESTOQUE = date(2026, 12, 31)
_LIMITE_XML = 12 * 1024 * 1024
_NAMESPACE = {"n": "http://www.portalfiscal.inf.br/nfe"}
_CNPJ = re.compile(r"[A-Z0-9]{12}[0-9]{2}")
_CHAVE = re.compile(r"[0-9]{6}[A-Z0-9]{12}[0-9]{26}")
_MERCADORIA_ENTRADA = frozenset({
    "1101", "1102", "1111", "1113", "1116", "1117", "1118", "1120", "1121", "1122",
    "1126", "1401", "1403", "1651", "1652", "1653",
})
_MERCADORIA_VENDA = frozenset({
    "5101", "5102", "5103", "5104", "5105", "5106", "5109", "5110", "5111", "5112",
    "5113", "5114", "5115", "5116", "5117", "5118", "5119", "5120", "5122", "5123",
    "5401", "5402", "5403", "5405", "5651", "5652", "5653", "5654", "5655", "5656",
})
_MERCADORIA_IMPORTADA = frozenset({"3101", "3102", "3126", "3651", "3652", "3653"})
_SEM_AQUISICAO = frozenset({
    "1151", "1152", "1153", "1154", "1201", "1202", "1203", "1204", "1410", "1411",
    "1408", "1409", "1503", "1551", "1556", "1901", "1902", "1903", "1904", "1905",
    "1906", "1908", "1909", "1910", "1911", "1912", "1913", "1914", "1915", "1916",
    "1917", "1918", "1919", "1920", "1921", "1922", "1923", "1924", "3201",
    "3202", "3551", "3556", "5151", "5152", "5153", "5155", "5156", "5201", "5202",
    "5208", "5209", "5408", "5409", "5410", "5411", "5551", "5556", "5901", "5902",
    "5903", "5904", "5905", "5906", "5908", "5909", "5910", "5911", "5912", "5913",
    "5914", "5915", "5916", "5917", "5918", "5919", "5920", "5921", "5922", "5923",
    "5924",
})
# Embedded in vProd: own ICMS/FCP and the supplier's ordinary PIS/Cofins.
_TRIBUTOS_EXTERNOS = frozenset({"ICMS_ST", "IPI", "II", "FCP_ST"})
TRIBUTOS_CONFIGURAVEIS = _TRIBUTOS_EXTERNOS | {"ICMS", "PIS", "COFINS", "FCP"}
_FUNDAMENTOS_INCISO_II = frozenset({
    "lei_10147_art1_i", "lei_10485_art1", "lei_10485_art3_ii", "lei_10485_art5",
    "mp_2158_35_art43", "lei_9532_art53", "lei_12402_art6_ii",
})
_CST_EXCLUIDOS = frozenset({"04", "06", "07", "08", "09", "71", "72", "73", "74"})
_UNIDADES = {
    "UNIDADE": "UN", "UNIDADES": "UN", "UNIDAD": "UN", "UND": "UN", "UNID": "UN", "PC": "UN",
    "PECA": "UN", "PECAS": "UN", "CAIXA": "CX", "CAIXAS": "CX", "KILO": "KG",
    "QUILO": "KG", "QUILOGRAMA": "KG", "LITRO": "L", "LT": "L",
}


class NFePendente(ValueError):
    """Documento que ainda pode conter a aquisição mais recente do SKU."""


class NFeDescartada(ValueError):
    """Documento cuja exclusão foi confirmada."""


def normalizar_cnpj(valor):
    cnpj = re.sub(r"[\s./-]", "", str(valor or "")).upper()
    return cnpj if _CNPJ.fullmatch(cnpj) and len(set(cnpj)) > 1 else ""


def chave_valida(valor):
    chave = str(valor or "").strip().upper()
    if not _CHAVE.fullmatch(chave):
        return False
    soma = sum((ord(caractere) - 48) * (2 + pos % 8) for pos, caractere in enumerate(reversed(chave[:-1])))
    resto = soma % 11
    return int(chave[-1]) == (11 - resto if resto > 1 else 0)


def decodificar_xml(payload):
    """Aceita o documento Bling em Base64/GZIP ou XML já descompactado."""
    if isinstance(payload, dict):
        documentos = payload.get("data")
        if isinstance(documentos, list) and len(documentos) == 1 and isinstance(documentos[0], dict):
            payload = documentos[0].get("conteudo")
    if isinstance(payload, str):
        payload = payload.strip()
        if payload.startswith("<?xml"):
            payload = re.sub(r'(?i)^(<\?xml[^>]*encoding\s*=\s*)["\x27][A-Z0-9_-]+["\x27]', r'\1"UTF-8"', payload, count=1)
        payload = payload.encode("utf-8")
    if not isinstance(payload, bytes) or not payload:
        raise NFePendente("XML ausente ou resposta com documentos ambíguos.")
    if len(payload) > _LIMITE_XML * 2:
        raise NFePendente("Documento da NF-e excede o tamanho aceito.")
    try:
        if not payload.lstrip(b" \t\r\n\xef\xbb\xbf").startswith(b"<") and not payload.startswith(b"\x1f\x8b"):
            payload = base64.b64decode(b"".join(payload.split()), validate=True)
        if payload.startswith(b"\x1f\x8b"):
            with gzip.GzipFile(fileobj=BytesIO(payload)) as arquivo:
                payload = arquivo.read(_LIMITE_XML + 1)
    except (binascii.Error, OSError, EOFError, zlib.error) as exc:
        raise NFePendente("O documento da NF-e não pôde ser decodificado.") from exc
    if len(payload) > _LIMITE_XML:
        raise NFePendente("XML da NF-e excede o tamanho aceito.")
    if not payload:
        raise NFePendente("O documento retornou um XML vazio.")
    return payload


def _texto(no, caminho):
    if no is None:
        return ""
    return str(no.findtext(caminho, default="", namespaces=_NAMESPACE) or "").strip()


def _no_unico(no, caminho, mensagem):
    encontrados = no.findall(caminho, _NAMESPACE)
    if len(encontrados) != 1:
        raise NFePendente(mensagem)
    return encontrados[0]


def _normalizar_texto(valor):
    return "".join(c for c in unicodedata.normalize("NFKD", valor.upper()) if not unicodedata.combining(c))


def _decimal(valor, *, padrao=None):
    if valor is None or valor == "":
        return padrao
    try:
        numero = Decimal(str(valor))
    except InvalidOperation:
        return None
    if not numero.is_finite() or abs(numero) >= Decimal("1e18") or (numero and abs(numero) < Decimal("1e-12")):
        return None
    return numero


def _data_xml(valor):
    try:
        return datetime.fromisoformat(valor) if "T" in valor else datetime.combine(date.fromisoformat(valor), datetime.min.time())
    except ValueError as exc:
        raise NFePendente("A NF-e contém data fiscal inválida.") from exc


def _cfop_aquisicao(cfop, entrada_propria, declaracoes_importacao):
    if not re.fullmatch(r"[1-7][0-9]{3}", cfop):
        return "pendente", None
    cfop_base = {"2": "1", "6": "5"}.get(cfop[0], cfop[0]) + cfop[1:]
    if cfop_base in _SEM_AQUISICAO:
        return "ignorar", None
    if entrada_propria and cfop in _MERCADORIA_IMPORTADA:
        return "aquisicao", "importacao_direta"
    compra = cfop_base in (_MERCADORIA_ENTRADA if entrada_propria else _MERCADORIA_VENDA)
    if compra and (
        not declaracoes_importacao
        or (not entrada_propria and all(_texto(di, "n:tpIntermedio") in {"1", "3"} for di in declaracoes_importacao))
    ):
        return "aquisicao", "mercado_interno"
    return "pendente", None


def _contribuicao(impostos, nome):
    grupo = impostos.find("n:" + nome, _NAMESPACE)
    grupos = list(grupo) if grupo is not None else []
    principal = grupos[0] if len(grupos) == 1 else None
    st = impostos.find("n:" + nome + "ST", _NAMESPACE)
    return {
        "cst_" + nome.lower(): _texto(principal, "n:CST"),
        "aliquota_" + nome.lower(): _texto(principal, "n:p" + nome) or None,
        "aliquota_unidade_" + nome.lower(): _texto(principal, "n:vAliqProd") or None,
        "base_" + nome.lower(): _texto(principal, "n:vBC") or _texto(principal, "n:qBCProd") or None,
        "valor_" + nome.lower(): _texto(principal, "n:v" + nome) or None,
        "valor_" + nome.lower() + "_st": _texto(st, "n:v" + nome) or None,
        "somar_" + nome.lower() + "_st": _texto(st, "n:indSoma" + nome + "ST") == "1",
    }


def _ler_item(detalhe, entrada_propria, consumidor_final):
    prod = _no_unico(detalhe, "n:prod", "A NF-e possui item sem identificação única.")
    impostos = _no_unico(detalhe, "n:imposto", "A NF-e possui item sem grupo único de tributos.")
    cfop = _texto(prod, "n:CFOP")
    operacao, origem = _cfop_aquisicao(cfop, entrada_propria, prod.findall("n:DI", _NAMESPACE))
    icms = impostos.find("n:ICMS/n:*", _NAMESPACE)
    ii = impostos.find("n:II", _NAMESPACE)
    ipi = impostos.find("n:IPI/n:IPITrib", _NAMESPACE)
    pis = _contribuicao(impostos, "PIS")
    cofins = _contribuicao(impostos, "COFINS")
    return {
        "numero_item": detalhe.get("nItem", ""),
        "sku_xml": _texto(prod, "n:cProd"),
        "descricao_xml": _texto(prod, "n:xProd"),
        "ncm_xml": _texto(prod, "n:NCM"),
        "cfop": cfop,
        "operacao": operacao,
        "consumidor_final": consumidor_final,
        "origem_aquisicao": origem,
        "origem_icms": _texto(icms, "n:orig") or None,
        "unidade_xml": _texto(prod, "n:uCom"),
        "quantidade_aquisicao_xml": _texto(prod, "n:qCom"),
        "unidade_tributavel_xml": _texto(prod, "n:uTrib"),
        "quantidade_tributavel_xml": _texto(prod, "n:qTrib"),
        "valor_mercadoria": _texto(prod, "n:vProd"),
        "frete": _texto(prod, "n:vFrete") or "0",
        "seguro": _texto(prod, "n:vSeg") or "0",
        "desconto": _texto(prod, "n:vDesc") or "0",
        "despesas_acessorias": _texto(prod, "n:vOutro") or "0",
        "icms_desonerado_deduzido": _texto(icms, "n:vICMSDeson") if _texto(icms, "n:indDeduzDeson") == "1" else "0",
        "tributos": {
            "ICMS": _texto(icms, "n:vICMS") or "0",
            "ICMS_MONOFASICO_RETENCAO": _texto(icms, "n:vICMSMonoReten") or "0",
            "ICMS_ST": _texto(icms, "n:vICMSST") or "0",
            "IPI": _texto(ipi, "n:vIPI") or "0",
            "II": _texto(ii, "n:vII") or "0",
            "FCP": _texto(icms, "n:vFCP") or "0",
            "FCP_ST": _texto(icms, "n:vFCPST") or "0",
            "PIS": pis["valor_pis"] or "0",
            "COFINS": cofins["valor_cofins"] or "0",
        },
        **pis,
        **cofins,
    }


def _nfe_autorizada(xml, chave):
    try:
        raiz = etree.fromstring(
            decodificar_xml(xml),
            parser=etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False),
        )
    except etree.XMLSyntaxError as exc:
        raise NFePendente("O XML da NF-e está inválido.") from exc
    if raiz.getroottree().docinfo.doctype or raiz.tag != f"{{{_NAMESPACE['n']}}}nfeProc":
        raise NFePendente("O XML não é uma NF-e processada com protocolo único.")
    info = _no_unico(raiz, "n:NFe/n:infNFe", "Dados da NF-e ausentes ou ambíguos.")
    prot = _no_unico(raiz, "n:protNFe/n:infProt", "Protocolo de autorização ausente ou ambíguo.")
    ide = _no_unico(info, "n:ide", "Identificação fiscal da nota ausente ou ambígua.")
    emit = _no_unico(info, "n:emit", "Emitente da NF-e não identificado.")
    dest = _no_unico(info, "n:dest", "Destinatário da NF-e não identificado.")
    chave = str(chave or "").strip().upper()
    if not chave_valida(chave) or info.get("Id") != f"NFe{chave}" or _texto(prot, "n:chNFe") != chave:
        raise NFePendente("A chave consultada diverge da chave da NF-e ou do protocolo.")
    status = _texto(prot, "n:cStat")
    if status in {"101", "110", "135", "151", "155", "205", "218", "301", "302", "303"}:
        raise NFeDescartada("NF-e cancelada ou com uso denegado.")
    protocolo = _texto(prot, "n:nProt")
    if status not in {"100", "150"} or not re.fullmatch(r"[0-9]{15,17}", protocolo):
        raise NFePendente("A autorização de uso da NF-e não foi confirmada no XML.")
    resumo_autorizado = _texto(prot, "n:digVal")
    assinatura = {"ds": "http://www.w3.org/2000/09/xmldsig#"}
    resumo_xml = raiz.findtext(
        "n:NFe/ds:Signature/ds:SignedInfo/ds:Reference/ds:DigestValue", namespaces=_NAMESPACE | assinatura,
    )
    if resumo_autorizado and resumo_xml and "".join(resumo_autorizado.split()) != "".join(resumo_xml.split()):
        raise NFePendente("O resumo da assinatura XML diverge do protocolo de autorização.")
    if _texto(ide, "n:tpAmb") != "1" or _texto(prot, "n:tpAmb") != "1":
        raise NFePendente("A NF-e e o protocolo devem pertencer ao ambiente de produção.")
    return info, ide, emit, dest, chave, protocolo


def confirmar_emitente_nfe_propria(xml, *, chave, cnpj, data_emissao):
    """Confirma o emitente de uma entrada própria, inclusive em devoluções autorizadas."""
    _, ide, emit, _, chave, _ = _nfe_autorizada(xml, chave)
    emissao = _data_xml(_texto(ide, "n:dhEmi") or _texto(ide, "n:dEmi"))
    numero = _texto(ide, "n:nNF")
    cnpj_emit = normalizar_cnpj(_texto(emit, "n:CNPJ"))
    if (not cnpj_emit or cnpj_emit != normalizar_cnpj(cnpj)
            or _texto(ide, "n:tpNF") != "0" or _texto(ide, "n:mod") != "55"
            or emissao.date() != data_emissao or not numero.isdecimal()
            or not _coerencia_chave(chave, ide, emissao, cnpj_emit, emit, numero)):
        raise NFePendente("A NF-e não confirma a entrada de emissão própria para este CNPJ.")
    return _texto(emit, "n:xNome")


def parse_nfe(xml, *, chave, cnpj, data_inicio=None, data_fim=None):
    """Valida a estrutura e a identidade. A situação atual vem do Bling."""
    info, ide, emit, dest, chave, protocolo = _nfe_autorizada(xml, chave)
    finalidade = _texto(ide, "n:finNFe")
    if finalidade in {"2", "3", "4", "5", "6"}:
        raise NFeDescartada("NF-e complementar, de ajuste, devolução, crédito ou débito.")
    if finalidade != "1" or _texto(ide, "n:mod") != "55":
        raise NFePendente("Finalidade ou modelo da NF-e incompatível com a análise de aquisição.")
    natureza = _normalizar_texto(_texto(ide, "n:natOp"))
    if any(palavra in natureza for palavra in ("DEVOLU", "TRANSFERENCIA", "RETORNO", "BONIFICACAO")):
        raise NFeDescartada("A natureza de operação da NF-e não constitui compra.")
    if natureza.startswith("REMESSA") and "VENDA" not in natureza:
        raise NFeDescartada("A NF-e é uma remessa sem venda identificada.")
    emissao = _data_xml(_texto(ide, "n:dhEmi") or _texto(ide, "n:dEmi"))
    movimento = _texto(ide, "n:dhSaiEnt") or _texto(ide, "n:dSaiEnt")
    data_entrada = _data_xml(movimento) if movimento else None
    data_aquisicao = (data_entrada or emissao).date()
    if data_aquisicao > FIM_ESTOQUE or (data_inicio and data_aquisicao < date.fromisoformat(str(data_inicio))) or (
        data_fim and data_aquisicao > date.fromisoformat(str(data_fim))
    ):
        raise NFeDescartada("A aquisição está fora do período consultado.")
    numero = _texto(ide, "n:nNF")
    cnpj_emit = normalizar_cnpj(_texto(emit, "n:CNPJ"))
    cnpj_dest = normalizar_cnpj(_texto(dest, "n:CNPJ"))
    if not numero.isdecimal() or not _coerencia_chave(chave, ide, emissao, cnpj_emit, emit, numero):
        raise NFePendente("Os dados de emissão não correspondem à chave de acesso da NF-e.")
    cnpj = normalizar_cnpj(cnpj)
    tipo = _texto(ide, "n:tpNF")
    if not cnpj or tipo not in {"0", "1"} or (cnpj_emit if tipo == "0" else cnpj_dest) != cnpj:
        raise NFePendente("O CNPJ da entrada ou do destinatário não pertence à empresa consultada.")
    entrada_propria = tipo == "0"
    fornecedor = dest if entrada_propria else emit
    fornecedor_cnpj = cnpj_dest if entrada_propria else cnpj_emit
    if fornecedor_cnpj and fornecedor_cnpj[:8] == cnpj[:8]:
        raise NFeDescartada("Movimentação entre estabelecimentos da mesma pessoa jurídica.")
    itens = [
        _ler_item(detalhe, entrada_propria, _texto(ide, "n:indFinal") == "1")
        for detalhe in info.findall("n:det", _NAMESPACE)
    ]
    numeros = [item["numero_item"] for item in itens]
    if not numeros or len(set(numeros)) != len(numeros) or any(
        not re.fullmatch(r"[1-9][0-9]{0,2}", numero_item) for numero_item in numeros
    ):
        raise NFePendente("A NF-e não contém numeração de itens fiscalmente identificável.")
    if all(item["operacao"] == "ignorar" for item in itens):
        raise NFeDescartada("A NF-e contém somente operações que não constituem aquisições de estoque.")
    return {
        "chave": chave,
        "numero": numero,
        "data_nfe": emissao.isoformat(),
        "data_entrada": data_entrada.isoformat() if data_entrada else None,
        "data_aquisicao": data_aquisicao.isoformat(),
        "protocolo": protocolo,
        "fornecedor": _texto(fornecedor, "n:xNome"),
        "fornecedor_cnpj": fornecedor_cnpj,
        "cnpj": cnpj,
        "natureza_operacao": _texto(ide, "n:natOp"),
        "entrada_propria": entrada_propria,
        "itens": itens,
    }


def _coerencia_chave(chave, ide, emissao, cnpj_emit, emit, numero):
    cpf_emitente = _texto(emit, "n:CPF")
    doc_emitente = cnpj_emit or (cpf_emitente.zfill(14) if re.fullmatch(r"[0-9]{11}", cpf_emitente) else "")
    serie = _texto(ide, "n:serie")
    return bool(
        chave[:6] == _texto(ide, "n:cUF") + emissao.strftime("%y%m")
        and chave[6:20] == doc_emitente
        and chave[20:22] == _texto(ide, "n:mod")
        and serie.isdecimal()
        and chave[22:25] == serie.zfill(3)
        and chave[25:34] == numero.zfill(9)
        and chave[34] == _texto(ide, "n:tpEmis")
        and chave[35:43] == _texto(ide, "n:cNF")
        and chave[43] == _texto(ide, "n:cDV")
    )


def selecionar_item(nota, sku, *, codigo_xml=None, numero_item=None):
    """Faz correspondência inequívoca e preserva os zeros à esquerda."""
    codigo = str(codigo_xml if codigo_xml is not None else sku or "").strip()
    candidatos = [
        item for item in nota["itens"]
        if item["operacao"] != "ignorar"
        and (not codigo or item["sku_xml"] == codigo)
        and (numero_item is None or item["numero_item"] == str(numero_item))
    ]
    if not codigo and numero_item is None:
        raise NFePendente("O SKU não possui correspondência identificada com o XML.")
    if len(candidatos) > 1:
        raise NFePendente("O SKU corresponde a mais de um item da mesma NF-e.")
    return candidatos[0] if candidatos else None


def _arredondar(valor, escala):
    return valor.quantize(Decimal(escala), context=Context(prec=64, rounding=ROUND_HALF_UP))


def _moeda(valor):
    return format(_arredondar(valor, "0.01"), "f")


def _unidade(valor):
    unidade = _normalizar_texto(str(valor or "").strip()).replace(".", "")
    return _UNIDADES.get(unidade, unidade)


def _codigo_textual(valor):
    return valor.strip() if isinstance(valor, str) else ""


def _campos_identidade_item(descricao, ncm, unidade, quantidade, mercadoria):
    descricao = " ".join(unicodedata.normalize("NFKC", _codigo_textual(descricao)).casefold().split())
    ncm = _codigo_textual(ncm)
    unidade = _unidade(_codigo_textual(unidade))
    if (
        not descricao or not re.fullmatch(r"[0-9]{4}(?:\.?[0-9]{2}){2}", ncm)
        or not unidade or not quantidade or quantidade <= 0 or not mercadoria or mercadoria <= 0
    ):
        return None
    return descricao, ncm.replace(".", ""), unidade, quantidade, mercadoria


def mapear_skus_bling(detalhe, nota, skus_estoque, ajustes_sku):
    """Identifica itens por cinco campos concordantes na mesma NF-e validada."""
    chave = nota["chave"]
    if not chave_valida(chave) or _codigo_textual(detalhe.get("chaveAcesso")).upper() != chave:
        return {}
    itens_bling = detalhe.get("itens")
    if not isinstance(itens_bling, list) or not itens_bling:
        return {}
    skus_informados = set(ajustes_sku.values())
    frequencias_sku = Counter()
    grupos_bling = defaultdict(list)
    for item in itens_bling:
        if not isinstance(item, dict):
            continue
        sku = _codigo_textual(item.get("codigo"))
        frequencias_sku[sku] += 1
        quantidade = _decimal(item.get("quantidade"))
        unitario = _decimal(item.get("valor"))
        if not quantidade or quantidade <= 0 or not unitario or unitario <= 0:
            continue
        valor_bruto = Context(prec=64).multiply(quantidade, unitario)
        identidade = _campos_identidade_item(
            item.get("descricao"), item.get("classificacaoFiscal"), item.get("unidade"),
            quantidade, _arredondar(valor_bruto, "0.01"),
        )
        if identidade:
            grupos_bling[identidade].append(sku)

    grupos_xml = defaultdict(list)
    for item in nota["itens"]:
        identidade = _campos_identidade_item(
            item.get("descricao_xml"), item.get("ncm_xml"), item.get("unidade_xml"),
            _decimal(item.get("quantidade_aquisicao_xml")), _decimal(item.get("valor_mercadoria")),
        )
        if identidade:
            grupos_xml[identidade].append(item)

    mapeamento = {}
    for identidade, candidatos_bling in grupos_bling.items():
        candidatos_xml = grupos_xml.get(identidade, ())
        if len(candidatos_bling) != 1 or len(candidatos_xml) != 1:
            continue
        sku, = candidatos_bling
        item, = candidatos_xml
        numero = item["numero_item"]
        if (
            sku in skus_estoque and frequencias_sku[sku] == 1 and sku not in skus_informados
            and numero not in ajustes_sku and item["sku_xml"] not in skus_estoque
            and item["operacao"] == "aquisicao"
        ):
            mapeamento[numero] = sku
    return mapeamento


def _quantidade_convertida(produto, item, ajustes):
    qtd_com = _decimal(item["quantidade_aquisicao_xml"])
    origem = _unidade(item["unidade_xml"])
    alvo = _unidade(ajustes.get("unidade_estoque") or produto.get("unidade"))
    if not qtd_com or qtd_com <= 0 or not origem or not alvo:
        raise NFePendente("Identifique a unidade do estoque e a quantidade comercial da NF-e.")
    unidade_trib = _unidade(item["unidade_tributavel_xml"])
    qtd_trib = _decimal(item["quantidade_tributavel_xml"])
    if unidade_trib == origem and qtd_trib is not None and qtd_trib != qtd_com:
        raise NFePendente("Quantidade comercial e tributável divergem para a mesma unidade.")
    fator = _decimal(ajustes.get("fator_conversao"))
    if "fator_conversao" in ajustes and (fator is None or fator <= 0):
        raise NFePendente("Fator de conversão para a unidade de estoque inválido.")
    qtd_xml_convertida = qtd_com if origem == alvo else qtd_trib if unidade_trib == alvo else None
    if fator is not None:
        qtd_configurada = qtd_com * fator
        if qtd_xml_convertida is not None and abs(qtd_configurada - qtd_xml_convertida) > Decimal("0.0001"):
            raise NFePendente("O fator informado diverge da conversão registrada no XML.")
        return qtd_configurada
    if qtd_xml_convertida is None or qtd_xml_convertida <= 0:
        raise NFePendente("Unidades diferentes. Informe uma conversão comprovada para a unidade do estoque.")
    return qtd_xml_convertida


def _componentes_custo(item, recuperaveis):
    vprod = _decimal(item["valor_mercadoria"])
    componentes = {
        campo: _decimal(item[campo])
        for campo in ("frete", "seguro", "desconto", "despesas_acessorias", "icms_desonerado_deduzido")
    }
    tributos = {tributo: _decimal(valor) for tributo, valor in item["tributos"].items()}
    tributos_externos = {nome: tributos[nome] for nome in sorted(_TRIBUTOS_EXTERNOS | {"ICMS_MONOFASICO_RETENCAO"})}
    for nome in ("pis", "cofins"):
        if item["somar_" + nome + "_st"]:
            tributos_externos[nome.upper() + "_ST"] = _decimal(item["valor_" + nome + "_st"])
    if vprod is None or vprod <= 0 or any(
        valor is None or valor < 0 for valor in (*componentes.values(), *tributos.values(), *tributos_externos.values())
    ):
        raise NFePendente("A NF-e possui valores de mercadoria, despesas ou tributos inválidos.")
    deducoes = {nome: tributos[nome] for nome in sorted(recuperaveis)}
    for nome, recuperavel in (("PIS_ST", "PIS"), ("COFINS_ST", "COFINS"), ("ICMS_MONOFASICO_RETENCAO", "ICMS")):
        if recuperavel in recuperaveis and tributos_externos.get(nome):
            deducoes[nome] = tributos_externos[nome]
    custo = (
        vprod + componentes["frete"] + componentes["seguro"] + componentes["despesas_acessorias"]
        - componentes["desconto"] - componentes["icms_desonerado_deduzido"]
        + sum(tributos_externos.values()) - sum(deducoes.values())
    )
    if custo <= 0:
        raise NFePendente("O custo de aquisição calculado é inválido.")
    return custo, {
        "valor_mercadoria": _moeda(vprod),
        **{campo: _moeda(valor) for campo, valor in componentes.items()},
        "tributos_adicionados": {nome: _moeda(valor) for nome, valor in tributos_externos.items() if valor},
        "tributos_deduzidos": {nome: _moeda(valor) for nome, valor in deducoes.items() if valor},
        "custo_total_aquisicao": _moeda(custo),
    }


def _contribuicao_positiva(item, nome):
    cst = item["cst_" + nome]
    valor = _decimal(item["valor_" + nome], padrao=Decimal(0))
    valor_st = _decimal(item["valor_" + nome + "_st"], padrao=Decimal(0))
    aliquota = _decimal(item["aliquota_" + nome], padrao=Decimal(0))
    aliquota_unidade = _decimal(item["aliquota_unidade_" + nome], padrao=Decimal(0))
    return bool(
        cst in {"01", "02", "03", "05", "75"}
        and None not in (valor, valor_st, aliquota, aliquota_unidade)
        and (
            (valor > 0 and (aliquota > 0 or aliquota_unidade > 0))
            or (cst in {"05", "75"} and valor_st > 0)
        )
    )


def _importacao_por_unidade(ajustes, quantidade_estoque):
    pis = _decimal(ajustes.get("pis_importacao_pago_unidade"))
    cofins = _decimal(ajustes.get("cofins_importacao_pago_unidade"))
    quantidade = _decimal(ajustes.get("quantidade_importada_comprovada"))
    if (
        pis is None or pis <= 0 or cofins is None or cofins <= 0
        or quantidade is None or quantidade < quantidade_estoque
        or ajustes.get("adicional_cofins_excluido") is not True
    ):
        raise NFePendente("Importação direta: comprovar PIS/Cofins efetivamente pagos para o saldo, sem o adicional de Cofins.")
    return pis + cofins


def _elegibilidade(produto, nota, item, config, ajustes, quantidade_estoque, valor_estoque):
    regime = config.get("regime")
    cbs_regular = config.get("cbs_regular_2027")
    if regime == "simples":
        cbs_regular = False
    elif cbs_regular is None and regime in {"lucro_real", "lucro_presumido", "simples_hibrido"}:
        cbs_regular = True
    if cbs_regular is False:
        return "nao_elegivel", "Empresa fora do regime regular da CBS no cenário selecionado."
    if cbs_regular is not True:
        return "pendente", "Confirme se a empresa estará no regime regular da CBS."
    if item["cst_pis"] in _CST_EXCLUIDOS or item["cst_cofins"] in _CST_EXCLUIDOS:
        return "nao_elegivel", "Aquisição com alíquota zero, isenção, suspensão ou sem incidência de PIS/Cofins."
    descricoes = [_normalizar_texto(texto.strip()) for texto in (produto.get("descricao") or "", item["descricao_xml"])]
    indicio_de_usado = any(re.search(r"\bRECONDICIONAD[OA]S?\b|\bUSAD[OA]S?$", texto) for texto in descricoes)
    if ajustes.get("bem_novo") is False or (indicio_de_usado and ajustes.get("bem_novo") is not True):
        return "nao_elegivel", "O crédito de abertura exige bem novo."
    if ajustes.get("destino_elegivel") is False:
        return "nao_elegivel", "Bem destinado a uso pessoal, imobilizado ou outra finalidade fora do art. 381, § 1º."
    if item["consumidor_final"] and ajustes.get("destino_elegivel") is not True:
        return "pendente", "O XML indica consumidor final. Confirme a destinação exigida no art. 381, § 1º."
    if ajustes.get("credito_anterior_pis_cofins") is True and not ajustes.get("percentual_vedacao_parcial"):
        return "nao_elegivel", "Esta aquisição já deu direito a crédito de PIS/Cofins e não tem parcela vedada comprovada."
    origem = item["origem_aquisicao"]
    hipotese, proporcao = _hipotese(config, ajustes)
    if hipotese is None:
        return proporcao
    if origem == "mercado_interno":
        if not nota["fornecedor_cnpj"]:
            return "nao_elegivel", "Aquisição no mercado interno sem fornecedor pessoa jurídica."
        if not all(_contribuicao_positiva(item, nome) for nome in ("pis", "cofins")):
            motivo = "O XML não comprova a incidência positiva de PIS/Cofins na aquisição."
            if item["cst_pis"] in {"01", "02", "03"} and item["cst_cofins"] in {"01", "02", "03"}:
                valores = [_decimal(item["valor_" + nome]) for nome in ("pis", "cofins")]
                if Decimal(0) in valores:
                    motivo = "Contribuições zeradas no XML. Confirme se houve incidência e eventual arredondamento."
            return "pendente", motivo
        return "elegivel", (hipotese, proporcao, valor_estoque * proporcao * ALIQUOTA_INTERNA)
    try:
        importacao = _importacao_por_unidade(ajustes, quantidade_estoque)
    except NFePendente as exc:
        return "pendente", str(exc)
    return "elegivel", (hipotese, proporcao, quantidade_estoque * proporcao * importacao)


def _hipotese(config, ajustes):
    regime = config.get("regime")
    pis_cofins = config.get("pis_cofins_2026")
    if not pis_cofins or pis_cofins == "desconhecido":
        pis_cofins = {
            "lucro_presumido": "cumulativo",
            "lucro_real": "nao_cumulativo",
            "simples": "simples",
            "simples_hibrido": "simples",
        }.get(regime)
    if ajustes.get("inciso_ii") in _FUNDAMENTOS_INCISO_II and not ajustes.get("credito_anterior_pis_cofins"):
        return "monofasico", Decimal(1)
    if pis_cofins == "cumulativo" and regime not in {"simples", "simples_hibrido"} and not ajustes.get("credito_anterior_pis_cofins"):
        return "cumulativo", Decimal(1)
    if "percentual_vedacao_parcial" in ajustes:
        percentual = _decimal(ajustes["percentual_vedacao_parcial"])
        if percentual is not None and 0 < percentual < 100:
            return "vedacao_parcial", percentual / 100
        return None, ("pendente", "Parcela de vedação de crédito inválida. Informe o percentual comprovado, entre 0 e 100.")
    return None, ("pendente", "A hipótese do art. 381, I, II ou III, depende de comprovação para esta aquisição.")


def avaliar_item(produto, nota, item, config):
    """Produz uma linha serializável, com custo e crédito calculados em Decimal."""
    ajustes = config.get("ajustes_aquisicao", {}).get(f"{nota['chave']}:{item['numero_item']}", {})
    linha = {
        **item,
        "chave": nota["chave"],
        "numero": nota["numero"],
        "numero_nfe": nota["numero"],
        "data_nfe": nota["data_nfe"],
        "data_aquisicao": nota["data_aquisicao"],
        "protocolo": nota["protocolo"],
        "fornecedor": nota["fornecedor"],
        "fornecedor_cnpj": nota["fornecedor_cnpj"],
        "xml_localizado": True,
        "xml_validado": True,
        "situacao_documental": "validada",
        "situacao_fiscal": "pendente",
        "motivo": "",
        "pendencias": [],
        "custo_unitario": None,
        "custo_total_aquisicao": None,
        "quantidade_adquirida": item["quantidade_aquisicao_xml"],
        "quantidade_aquisicao_convertida": None,
        "tributos_recuperaveis": None,
        "valor_estoque": None,
        "valor_elegivel": None,
        "percentual": None,
        "credito_potencial": None,
        "parcela_mensal": None,
        "hipotese": None,
        "fundamento_inciso_ii": ajustes.get("inciso_ii"),
        "memoria_calculo": None,
    }
    if item["operacao"] != "aquisicao":
        return _pendencia(linha, "O CFOP ou a origem da operação exige validação da aquisição.", documental=True)
    ncm_xml = item["ncm_xml"] if re.fullmatch(r"[0-9]{8}", item["ncm_xml"]) else ""
    ncm_estoque = normalizar_ncm(produto.get("ncm"))
    if not ncm_xml or (ncm_estoque and ncm_estoque != ncm_xml):
        return _pendencia(linha, "NCM do XML ausente ou divergente do cadastro.", documental=True)
    recuperaveis = ajustes.get("recuperaveis", config.get("recuperaveis"))
    if recuperaveis is not None and (
        not isinstance(recuperaveis, (list, tuple, set)) or any(t not in TRIBUTOS_CONFIGURAVEIS for t in recuperaveis)
    ):
        return _pendencia(linha, "A configuração de tributos recuperáveis é inválida.")
    estoque = _decimal(produto.get("quantidade_total"))
    if estoque is None or estoque <= 0:
        return _pendencia(linha, "Saldo disponível para o cálculo ausente ou inválido.")
    try:
        quantidade = _quantidade_convertida(produto, item, ajustes)
        custo_total, memoria = _componentes_custo(item, set(recuperaveis or ()))
    except NFePendente as exc:
        return _pendencia(linha, str(exc), documental=True)
    custo_unitario = custo_total / quantidade
    valor_estoque = estoque * custo_unitario
    memoria.update(
        origem=item["origem_aquisicao"],
        quantidade_comercial=item["quantidade_aquisicao_xml"],
        unidade_comercial=item["unidade_xml"],
        quantidade_aquisicao_convertida=format(quantidade, "f"),
        quantidade_estoque=format(estoque, "f"),
        unidade_estoque=_unidade(ajustes.get("unidade_estoque") or produto.get("unidade")),
        valor_estoque=_moeda(valor_estoque),
    )
    linha.update(
        custo_total_aquisicao=_moeda(custo_total),
        quantidade_aquisicao_convertida=format(quantidade, "f"),
        tributos_recuperaveis=sorted(set(recuperaveis)) if recuperaveis is not None else None,
        custo_unitario=format(_arredondar(custo_unitario, "0.00000001"), "f"),
        valor_estoque=_moeda(valor_estoque),
        memoria_calculo=memoria,
    )
    resultado, fundamento = _elegibilidade(produto, nota, item, config, ajustes, estoque, valor_estoque)
    if resultado == "nao_elegivel":
        linha.update(
            situacao_fiscal=resultado, motivo=fundamento, valor_elegivel="0.00",
            credito_potencial="0.00", parcela_mensal="0.00",
        )
        if recuperaveis is None:
            linha["pendencias"].append("Configure os tributos recuperáveis para ajustar a estimativa do custo.")
        return linha
    if resultado == "pendente":
        _pendencia(linha, fundamento)
    if recuperaveis is None:
        return _pendencia(linha, "Informe os tributos recuperáveis. O custo mostrado usa os valores brutos da NF-e.")
    if resultado == "pendente":
        return linha
    hipotese, proporcao, credito = fundamento
    if hipotese == "cumulativo" and {"PIS", "COFINS"} & set(recuperaveis):
        return _pendencia(linha, "Revise PIS/Cofins recuperáveis diante da hipótese de ausência de crédito do regime cumulativo.")
    credito = _arredondar(credito, "0.01")
    fundamentos = {
        "cumulativo": "Art. 381, I: cenário de PIS/Cofins cumulativo em 31/12/2026.",
        "monofasico": "Art. 381, II: enquadramento da aquisição informado na revisão fiscal.",
        "vedacao_parcial": "Art. 381, III: percentual de vedação informado na revisão fiscal.",
    }
    linha.update(
        situacao_fiscal="elegivel",
        motivo=fundamentos[hipotese],
        hipotese=hipotese,
        valor_elegivel=_moeda(valor_estoque * proporcao),
        percentual="9.25" if item["origem_aquisicao"] == "mercado_interno" else None,
        credito_potencial=_moeda(credito),
        parcela_mensal=_moeda(credito / 12),
    )
    memoria.update(
        hipotese=hipotese,
        proporcao_elegivel=format(proporcao, "f"),
        aliquota_interna_aplicada=linha["percentual"],
        credito_potencial=linha["credito_potencial"],
        parcela_mensal=linha["parcela_mensal"],
    )
    if item["origem_aquisicao"] == "importacao_direta":
        memoria.update(
            pis_importacao_pago_unidade=str(ajustes["pis_importacao_pago_unidade"]),
            cofins_importacao_pago_unidade=str(ajustes["cofins_importacao_pago_unidade"]),
            quantidade_importada_comprovada=str(ajustes["quantidade_importada_comprovada"]),
        )
    return linha


def _pendencia(linha, motivo, *, documental=False):
    linha["pendencias"].append(motivo)
    linha["motivo"] = linha["pendencias"][0]
    if documental:
        linha.update(xml_validado=False, situacao_documental="pendente")
    return linha
