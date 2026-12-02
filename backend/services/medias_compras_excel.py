"""Excel helpers for Medias Compras pedido lists."""

from __future__ import annotations

import io
import os
import re
import textwrap
import unicodedata
from datetime import datetime

import openpyxl
from openpyxl.cell.rich_text import CellRichText, TextBlock
from openpyxl.cell.text import InlineFont
from openpyxl.drawing.image import Image as XLImage
from openpyxl.drawing.spreadsheet_drawing import AnchorMarker, OneCellAnchor
from openpyxl.drawing.xdr import XDRPositiveSize2D
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils.units import pixels_to_EMU, points_to_pixels

from backend.services import medias_compras_common as medias_common
from backend.services.fornecedor_origem import identificar_pais_fornecedor
from backend.services.medias_compras_common import *
from backend.services.runtime_bridge import bind_runtime_globals

_RUNTIME_NAMES = (
    "logger",
    "get_tenant_path",
    "TEMP_FILES_STORAGE",
    "TEMP_FILES_META",
    "LISTA_PEDIDO_XLSX_CACHE",
    "LISTA_PEDIDO_XLSX_CACHE_MAX_ITENS",
    "PASTA_INFO",
)


def _sync_common_names() -> None:
    for name in medias_common.COMMON_EXPORTS:
        globals()[name] = getattr(medias_common, name)
    for name in _RUNTIME_NAMES:
        globals()[name] = getattr(medias_common, name)


def _configure_runtime_globals(runtime_module=None):
    runtime = medias_common.configure_medias_compras_common_runtime(runtime_module)
    bind_runtime_globals(globals(), runtime)
    _sync_common_names()
    return runtime

def _normalizar_cabecalho_excel(texto: str) -> str:
    base = unicodedata.normalize("NFKD", str(texto or ""))
    base = "".join(ch for ch in base if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", "", base.lower())


def _to_float_excel(v) -> float | None:
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip()
    if not s:
        return None
    try:
        s = s.replace("\u00a0", " ")
        s = re.sub(r"(?i)(r\$|us\$|usd|brl|\$)", "", s)
        s = re.sub(r"[^0-9,.\-]+", "", s.replace(" ", ""))
        if s in {"", "-", ".", ","}:
            return None
        if "," in s and "." in s:
            if s.rfind(",") > s.rfind("."):
                s = s.replace(".", "").replace(",", ".")
            else:
                s = s.replace(",", "")
        elif "," in s:
            s = s.replace(",", ".")
        return float(s)
    except Exception:
        return None


def _linha_resumo_excel_sku(sku: str) -> bool:
    txt = str(sku or "").strip()
    if not txt:
        return False
    base = unicodedata.normalize("NFKD", txt)
    base = "".join(ch for ch in base if not unicodedata.combining(ch))
    base = re.sub(r"[^a-z0-9]+", "", base.lower())
    return base in {"total", "totais", "subtotal", "subtotais"}


def _texto_excel_seguro(valor) -> str:
    texto = str(valor or "").strip()
    return texto


def _atribuir_texto_excel(celula, valor) -> None:
    celula.value = _texto_excel_seguro(valor)
    # Forca texto literal para impedir que dados externos iniciados por =, +,
    # - ou @ sejam interpretados como formulas ao abrir o arquivo.
    celula.data_type = "s"


def _formatar_ncm_commercial_invoice(valor) -> str:
    texto = str(valor or "").strip()
    digitos = re.sub(r"\D", "", texto)
    if len(digitos) == 8:
        return f"{digitos[:4]}.{digitos[4:6]}.{digitos[6:]}"
    return texto


def _formatar_data_commercial_invoice(valor) -> str:
    texto = str(valor or "").strip()
    if not texto:
        return ""
    try:
        data = (
            datetime.strptime(texto, "%d/%m/%Y")
            if re.fullmatch(r"\d{2}/\d{2}/\d{4}", texto)
            else datetime.fromisoformat(texto.replace("Z", "+00:00"))
        )
        meses = (
            "January",
            "February",
            "March",
            "April",
            "May",
            "June",
            "July",
            "August",
            "September",
            "October",
            "November",
            "December",
        )
        return f"{meses[data.month - 1]} {data.day}, {data.year}"
    except ValueError:
        return texto


def _cadastro_fornecedor_commercial_invoice(lista: dict, client_id: str | None) -> dict:
    fornecedor_id = str(lista.get("fornecedor_id") or "").strip()
    if not client_id or not fornecedor_id:
        return {}

    from backend.services.cadastro_fornecedores import ler_fornecedor_por_id

    return ler_fornecedor_por_id(
        client_id,
        fornecedor_id,
        pasta_tenant=get_tenant_path(client_id),
    ) or {}


def _cabecalho_fornecedor_commercial_invoice(
    lista: dict, client_id: str | None, *, cadastro: dict | None = None,
):
    nome_historico = str(lista.get("supplier") or lista.get("fornecedor") or "").strip()
    if cadastro is None:
        cadastro = _cadastro_fornecedor_commercial_invoice(lista, client_id)
    if not cadastro:
        return nome_historico, 93

    nome = str(cadastro.get("nome_empresa") or "").strip() or nome_historico
    linhas = [nome]
    for rotulo, chave in (
        ("Contact Name", "nome_contato"),
        ("Registered company address", "endereco_empresa"),
        ("Company Tel", "telefone"),
        ("E-mail", "email"),
    ):
        valor = str(cadastro.get(chave) or "").strip()
        if valor:
            linhas.append(f"{rotulo}: {valor}")

    texto = CellRichText(
        TextBlock(InlineFont(rFont="Arial", sz=14, b=True, color="000000"), nome),
        TextBlock(
            InlineFont(rFont="Arial", sz=11, b=True, color="000000"),
            "".join(f"\n{linha}" for linha in linhas[1:]),
        ),
    )
    # A altura automatica do Excel nao funciona em celulas mescladas.
    # Estima tambem as quebras de texto para enderecos extensos.
    linhas_nome = sum(max(1, len(textwrap.wrap(linha, width=85))) for linha in nome.splitlines()) or 1
    linhas_dados = sum(
        max(1, len(textwrap.wrap(linha, width=110)))
        for dado in linhas[1:]
        for linha in dado.splitlines()
    )
    altura = max(93, 12 + linhas_nome * 18 + linhas_dados * 14)
    return texto, min(409.5, altura)


def _rodape_fornecedor_commercial_invoice(cadastro: dict, numero_invoice: str = "") -> str:
    if not cadastro:
        return ""
    observacao = str(cadastro.get("observacao_pagamento") or "").strip()
    if numero_invoice:
        if observacao:
            if not observacao.endswith((".", "!", "?")):
                observacao += "."
            observacao += " "
        observacao += f"Please include the order invoice number {numero_invoice}"
    partes = []
    for rotulo, chave in (
        ("Payment currency", "moeda_pagamento"),
        ("Beneficiary account number", "conta_beneficiario"),
        ("Swift code", "swift"),
        ("Beneficiary country/region", "pais_regiao_beneficiario"),
        ("Beneficiary name", "nome_beneficiario"),
        ("Beneficiary address", "endereco_beneficiario"),
        ("Beneficiary bank", "banco_beneficiario"),
        ("Beneficiary bank address", "endereco_banco"),
        ("Bank code", "codigo_banco"),
        ("Branch code", "codigo_agencia"),
        ("Remark", "observacao_pagamento"),
    ):
        valor = observacao if chave == "observacao_pagamento" else str(cadastro.get(chave) or "").strip()
        if valor:
            parte = f"{rotulo}: {valor}"
            partes.append(parte if parte.endswith((".", "!", "?")) else f"{parte}.")
    return " ".join(partes)


def _bloco_nacionalizador_commercial_invoice(lista: dict, client_id: str | None):
    cadastro = {"nome_empresa": str(lista.get("nacionalizador") or "").strip()}
    nacionalizador_id = str(lista.get("nacionalizador_id") or "").strip()
    if client_id and nacionalizador_id:
        from backend.services.cadastro_nacionalizadores import ler_nacionalizador_por_id

        cadastro = ler_nacionalizador_por_id(
            client_id,
            nacionalizador_id,
            pasta_tenant=get_tenant_path(client_id),
        ) or cadastro

    nome = str(cadastro.get("nome_empresa") or "").strip()
    linhas = [textwrap.fill(f"IMPORTER: {nome}", width=50, break_long_words=False, break_on_hyphens=False)] if nome else []
    endereco = str(cadastro.get("endereco_empresa") or "").strip()
    if endereco:
        linhas.append(f"ADDRESS: {endereco}")
    contato = " ".join(
        valor
        for campo in ("nome_contato", "telefone")
        if (valor := str(cadastro.get(campo) or "").strip())
    )
    if contato:
        linhas.append(f"CONTACT: {contato}")
    cnpj = str(cadastro.get("cnpj") or "").strip()
    if cnpj:
        linhas.append(f"CNP.J. {cnpj}")

    texto = "\n".join(linhas)
    # Excel nao ajusta automaticamente a altura de A4:E6, que sao mescladas.
    # As linhas 4 e 5 somam 24 pontos; a altura usual total e 171 pontos.
    linhas_visuais = sum(max(1, len(textwrap.wrap(linha, width=50))) for linha in texto.splitlines())
    altura = max(171, 12 + linhas_visuais * 12)
    return texto, altura


def _resolver_caminho_foto_cadastro_seguro(
    client_id: str | None,
    foto_ref: str,
    sku: str,
    store_id: str | None = None,
    *,
    permitir_default: bool = True,
) -> str | None:
    diretorios: list[tuple[str, bool]] = []
    if client_id:
        diretorios.append((os.path.realpath(os.path.join(get_tenant_path(client_id), "cadastro_fotos")), False))
    if PASTA_INFO and permitir_default:
        diretorios.append((os.path.realpath(os.path.join(PASTA_INFO, "default", "cadastro_fotos")), True))

    foto_txt = (
        _resolver_foto_cadastro_sku(client_id, sku, foto_ref, store_id)
        if store_id
        else _resolver_foto_cadastro_sku(client_id, sku, foto_ref)
    )
    foto_txt = str(foto_txt or "").replace("\\", "/").strip()
    if not foto_txt:
        return None
    if re.match(r"^https?://", foto_txt, re.IGNORECASE) or foto_txt.startswith("/api/"):
        return None

    if os.path.isabs(foto_txt):
        caminho_real = os.path.realpath(foto_txt)
        for diretorio, eh_default in diretorios:
            try:
                if os.path.commonpath([caminho_real, diretorio]) == diretorio:
                    relativo = os.path.relpath(caminho_real, diretorio).replace("\\", "/")
                    partes = relativo.strip("/").split("/")
                    if any(
                        not parte or parte in {".", ".."} or ":" in parte
                        for parte in partes
                    ):
                        return None
                    scoped = partes[0].lower() == "lojas"
                    if scoped:
                        if len(partes) != 3 or eh_default:
                            return None
                    elif len(partes) != 1:
                        return None
                    return caminho_real if os.path.isfile(caminho_real) else None
            except ValueError:
                continue
        return None

    relativo = foto_txt
    if relativo.lower().startswith("cadastro_fotos/"):
        relativo = relativo.split("/", 1)[1]
    relativo = relativo.strip("/")
    partes = relativo.split("/")
    if any(not parte or parte in {".", ".."} or ":" in parte for parte in partes):
        return None
    scoped = partes[0].lower() == "lojas"
    if scoped:
        if len(partes) != 3 or not client_id:
            return None
    elif len(partes) != 1:
        # A compatibilidade antiga aceita apenas basename na raiz.
        return None

    for diretorio, eh_default in diretorios:
        if scoped and eh_default:
            continue
        candidato = os.path.realpath(os.path.join(diretorio, *partes))
        try:
            if os.path.commonpath([candidato, diretorio]) != diretorio:
                continue
        except ValueError:
            continue
        if os.path.isfile(candidato):
            return candidato
    return None


def _resolver_caminho_foto_commercial_invoice(
    client_id: str | None,
    foto_ref: str,
    sku: str,
    store_id: str | None = None,
) -> str | None:
    return _resolver_caminho_foto_cadastro_seguro(
        client_id,
        foto_ref,
        sku,
        store_id,
        permitir_default=not bool(client_id),
    )


def _gerar_commercial_invoice_bytes(
    lista: dict,
    *,
    client_id: str | None = None,
    data_aprovacao: str = "",
) -> bytes:
    lista = lista if isinstance(lista, dict) else {}
    contexto_documentos = None
    store_id_cadastro = ""
    if client_id:
        from backend.services.medias_compras_documentos_cadastro import (
            _contexto_cadastro_documentos,
            _dados_produto_documento,
        )

        contexto_documentos = _contexto_cadastro_documentos(lista, client_id)
        store_id_cadastro = str(contexto_documentos.get("store_id") or "").strip()
    itens = [
        (item, _normalizar_item_lista_pedido(item))
        for item in (lista.get("itens") or [])
        if isinstance(item, dict)
    ]

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Commercial"
    ws.sheet_view.zoomScale = 100
    ws.sheet_view.showGridLines = True
    ws.freeze_panes = None
    ws.page_setup.orientation = "portrait"
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.sheet_properties.pageSetUpPr.fitToPage = True

    borda = Border(
        left=Side(style="thin", color="000000"),
        right=Side(style="thin", color="000000"),
        top=Side(style="thin", color="000000"),
        bottom=Side(style="thin", color="000000"),
    )
    fonte_base = Font(name="Times New Roman", size=9, color="000000")
    fonte_negrito = Font(name="Times New Roman", size=9, bold=True, color="000000")
    alinhamento_centro = Alignment(horizontal="center", vertical="center", wrap_text=True)

    for intervalo in (
        "A1:I1",
        "A2:I2",
        "A3:B3",
        "F3:G3",
        "H3:I3",
        "A4:E6",
        "F4:I6",
        "A7:H7",
        "D8:E8",
    ):
        ws.merge_cells(intervalo)

    cadastro_fornecedor = _cadastro_fornecedor_commercial_invoice(lista, client_id)
    cabecalho_fornecedor, altura_cabecalho = _cabecalho_fornecedor_commercial_invoice(
        lista, client_id, cadastro=cadastro_fornecedor,
    )
    texto_nacionalizador, altura_nacionalizador = _bloco_nacionalizador_commercial_invoice(lista, client_id)
    numero_invoice = str(lista.get("numero_invoice") or lista.get("invoice") or "").strip()
    nome_lista = str(lista.get("nome_lista") or "").strip()
    loja = str(lista.get("loja") or "").strip()
    if loja == "__todas":
        loja = ""

    texto_comprador = f"STORE: {loja}" if loja else ""
    if client_id and store_id_cadastro:
        from backend.services.cadastro_importador_loja import ler_importador_loja_por_store_id

        cadastro_comprador = ler_importador_loja_por_store_id(client_id, store_id_cadastro)
        if cadastro_comprador:
            campos_comprador = (
                ("Buyer", "nome_empresa"),
                ("TAX ID", "tax_id"),
                ("Phone", "telefone"),
                ("E-mail", "email"),
                ("Contact Personal", "contato"),
                ("Address", "logradouro"),
                ("Neighborhood", "bairro"),
                ("City", "cidade"),
                ("ZIP CODE", "cep"),
                ("State", "estado"),
                ("Country", "pais"),
            )
            texto_comprador = "\n".join(
                f"{rotulo}: {valor}"
                for rotulo, chave in campos_comprador
                if (valor := str(cadastro_comprador.get(chave) or "").strip())
            )

    ws["A1"].value = cabecalho_fornecedor
    ws["A1"].data_type = "s"
    _atribuir_texto_excel(ws["A2"], "COMMERCIAL INVOICE")
    _atribuir_texto_excel(ws["A3"], "INV. No.:")
    _atribuir_texto_excel(ws["C3"], numero_invoice)
    _atribuir_texto_excel(ws["D3"], "DATE:")
    data_invoice = str(lista.get("order_date") or "").strip() or data_aprovacao
    _atribuir_texto_excel(ws["E3"], _formatar_data_commercial_invoice(data_invoice))
    _atribuir_texto_excel(ws["F3"], "FROM:")
    _atribuir_texto_excel(ws["H3"], identificar_pais_fornecedor(cadastro_fornecedor))
    _atribuir_texto_excel(ws["A4"], texto_nacionalizador or (f"LIST: {nome_lista}" if nome_lista else ""))
    _atribuir_texto_excel(ws["F4"], texto_comprador)
    _atribuir_texto_excel(ws["A7"], "Descriptions")

    cabecalhos = {
        "A8": "NO",
        "B8": "OE NO",
        "C8": "HSCODE",
        "D8": "PRODUCT DESCRIPTION",
        "F8": "PIC",
        "G8": "Quantity",
        "H8": "Price Unit",
        "I8": "Amount",
    }
    for endereco, texto in cabecalhos.items():
        _atribuir_texto_excel(ws[endereco], texto)

    ws.row_dimensions[1].height = altura_cabecalho
    ws.row_dimensions[2].height = 12
    ws.row_dimensions[3].height = 17.25
    altura_restante = max(0, altura_nacionalizador - 171)
    for linha, altura_base in ((6, 147), (4, 12.75), (5, 11.25)):
        altura_extra = min(altura_restante, 409.5 - altura_base)
        ws.row_dimensions[linha].height = altura_base + altura_extra
        altura_restante -= altura_extra
    ws.row_dimensions[7].height = 11.25
    ws.row_dimensions[8].height = 21.75

    for coluna, largura in {
        "A": 6,
        "B": 15.63,
        "C": 15.88,
        "D": 14.38,
        "E": 27.75,
        "F": 18.25,
        "G": 13,
        "H": 13.13,
        "I": 12.38,
    }.items():
        ws.column_dimensions[coluna].width = largura

    primeira_linha_item = 9
    total_unidades = 0
    subtotal = 0.0
    for indice, (item_original, item) in enumerate(itens, start=1):
        linha = primeira_linha_item + indice - 1
        ws.merge_cells(start_row=linha, start_column=4, end_row=linha, end_column=5)

        def _valor_numerico_presente(chaves: list[str]) -> float | None:
            for chave in chaves:
                if chave not in item_original:
                    continue
                bruto = item_original.get(chave)
                if bruto is None or (isinstance(bruto, str) and not bruto.strip()):
                    continue
                numero = _to_float_excel(bruto)
                return max(0.0, numero) if numero is not None else None
            return None

        quantidade_numero = _valor_numerico_presente(["Quantidade", "quantity", "Qtd", "Qtde", "Qty"])
        preco = _valor_numerico_presente(
            ["Valor unidade", "Valor unitario", "Valor unitário", "Cost", "Custo", "Preco", "Preço"]
        )
        valor_total = _valor_numerico_presente(
            ["Valor total", "Sub-total(USD)", "Subtotal USD", "Sub total", "Subtotal"]
        )
        quantidade = int(quantidade_numero) if quantidade_numero is not None else None
        valor_informado = item.get("valor_total_informado") is True
        unitario_informado = item.get("valor_unitario_informado") is True
        if (preco is None or (preco <= 0 and not unitario_informado)) and quantidade and valor_total is not None and valor_total > 0:
            preco = valor_total / quantidade
        montante = None
        if valor_informado and valor_total is not None:
            montante = valor_total
        elif quantidade is not None and preco is not None:
            montante = quantidade * preco
        elif valor_total is not None:
            montante = valor_total

        dados_cadastro = (
            _dados_produto_documento(contexto_documentos, item.get("SKU", "")) or {}
            if contexto_documentos is not None
            else None
        )
        if dados_cadastro is not None:
            descricao = str(dados_cadastro.get("descricao") or "").strip()
            foto_ref = str(dados_cadastro.get("foto") or "").strip()
            sku_foto = str(dados_cadastro.get("sku") or item.get("SKU") or "").strip()
        else:
            descricao = str(item.get(TITULO_PRODUTO_INGLES_KEY) or "").strip() or _primeiro_texto_item(
                item,
                [
                    "Título em português",
                    "Titulo em portugues",
                    "Título do produto em português",
                    "Titulo do produto em portugues",
                    "Descrição",
                    "Descricao",
                    "Descricao do NCM",
                ],
            )
            foto_ref = item.get("Foto", "")
            sku_foto = item.get("SKU", "")
        ncm = _primeiro_texto_item(item, ["NCM", "Código NCM", "Codigo NCM", "HS Code", "HSCODE"])
        sku = str(item.get("SKU") or "").strip()
        oe_no = sku if re.match(r"(?i)^sku(?:\s|$)", sku) else (f"SKU {sku}" if sku else "")

        _atribuir_texto_excel(ws.cell(linha, 1), indice)
        _atribuir_texto_excel(ws.cell(linha, 2), oe_no)
        _atribuir_texto_excel(ws.cell(linha, 3), _formatar_ncm_commercial_invoice(ncm))
        _atribuir_texto_excel(ws.cell(linha, 4), descricao)
        if quantidade is not None:
            ws.cell(linha, 7).value = quantidade
            total_unidades += quantidade
        if preco is not None:
            ws.cell(linha, 8).value = preco
        if montante is not None:
            ws.cell(linha, 9).value = montante
            subtotal += montante

        ws.cell(linha, 7).number_format = "#,##0"
        ws.cell(linha, 8).number_format = "0.00"
        ws.cell(linha, 9).number_format = '"US$"#,##0.00'
        ws.row_dimensions[linha].height = 60

        caminho_foto = (
            _resolver_caminho_foto_commercial_invoice(
                client_id,
                foto_ref,
                sku_foto,
                store_id_cadastro or None,
            )
            if contexto_documentos is None or foto_ref
            else None
        )
        if caminho_foto:
            try:
                imagem = XLImage(caminho_foto)
                largura = float(getattr(imagem, "width", 0) or 0)
                altura = float(getattr(imagem, "height", 0) or 0)
                if largura > 0 and altura > 0:
                    # Usa uma caixa interna conservadora para a coluna PIC
                    # e uma unica escala para preservar a proporcao da foto.
                    largura_celula = int(ws.column_dimensions["F"].width * 7)
                    altura_celula = points_to_pixels(ws.row_dimensions[linha].height)
                    margem = 4
                    escala = min(
                        (largura_celula - 2 * margem) / largura,
                        (altura_celula - 2 * margem) / altura,
                    )
                    imagem.width = largura * escala
                    imagem.height = altura * escala
                    imagem.anchor = OneCellAnchor(
                        _from=AnchorMarker(
                            col=5,
                            row=linha - 1,
                            colOff=pixels_to_EMU((largura_celula - imagem.width) / 2),
                            rowOff=pixels_to_EMU((altura_celula - imagem.height) / 2),
                        ),
                        ext=XDRPositiveSize2D(
                            cx=pixels_to_EMU(imagem.width),
                            cy=pixels_to_EMU(imagem.height),
                        ),
                    )
                    ws.add_image(imagem)
            except Exception:
                pass

    primeira_linha_resumo = primeira_linha_item + len(itens)
    linha_peso_liquido = primeira_linha_resumo
    linha_peso_bruto = primeira_linha_resumo + 1
    linha_cbm = primeira_linha_resumo + 2
    linha_ctns = primeira_linha_resumo + 3
    linha_rodape = primeira_linha_resumo + 4

    for linha in (linha_peso_liquido, linha_peso_bruto, linha_cbm, linha_ctns):
        ws.merge_cells(start_row=linha, start_column=3, end_row=linha, end_column=4)
        ws.row_dimensions[linha].height = 15.75
    ws.merge_cells(start_row=linha_peso_bruto, start_column=6, end_row=linha_peso_bruto, end_column=8)
    ws.merge_cells(start_row=linha_cbm, start_column=6, end_row=linha_cbm, end_column=8)

    _atribuir_texto_excel(ws.cell(linha_peso_liquido, 3), "TOTAL NET WEIGHT")
    _atribuir_texto_excel(ws.cell(linha_peso_liquido, 6), "Units Total")
    ws.cell(linha_peso_liquido, 7).value = total_unidades
    _atribuir_texto_excel(ws.cell(linha_peso_liquido, 8), "Subtotal")
    ws.cell(linha_peso_liquido, 9).value = subtotal

    _atribuir_texto_excel(ws.cell(linha_peso_bruto, 3), "TOTAL GROSS WEIGHT")
    _atribuir_texto_excel(ws.cell(linha_peso_bruto, 6), "Freight USD")
    _atribuir_texto_excel(ws.cell(linha_peso_bruto, 9), "")

    _atribuir_texto_excel(ws.cell(linha_cbm, 3), "CBM:")
    _atribuir_texto_excel(ws.cell(linha_cbm, 6), "Insurance USD")
    _atribuir_texto_excel(ws.cell(linha_cbm, 9), "")

    _atribuir_texto_excel(ws.cell(linha_ctns, 3), "CTNS TOTAL")
    _atribuir_texto_excel(ws.cell(linha_ctns, 6), "Shipping:")
    _atribuir_texto_excel(ws.cell(linha_ctns, 7), "")
    _atribuir_texto_excel(ws.cell(linha_ctns, 8), "TOTAL:")
    ws.cell(linha_ctns, 9).value = subtotal

    rodape_fornecedor = _rodape_fornecedor_commercial_invoice(cadastro_fornecedor, numero_invoice)
    moeda = (
        str(cadastro_fornecedor.get("moeda_pagamento") or "").strip()
        or str(lista.get("currency") or "").strip()
    )
    incoterm = str(lista.get("incoterm") or "").strip() or "EXW"
    rodape_condicoes = "\n".join(
        texto
        for texto in (
            "Commercial Use - Formal",
            f"Within 45 days after full payment of Incoterms: - {incoterm}",
            "Payment terms: 100% prepaid",
            f"Note - invoice {numero_invoice}" if numero_invoice else "",
            " ".join(filter(None, (
                f"Payment Currency: {moeda}" if moeda else "",
                "Payment Method: Bank transfer",
            ))),
        )
        if texto
    )
    # Celulas mescladas nao ajustam altura automaticamente. Reserva espaco para
    # as quebras de texto e distribui a altura respeitando o limite do Excel.
    linhas_visuais = max(
        sum(max(1, len(textwrap.wrap(linha, width=70))) for linha in rodape_fornecedor.splitlines()),
        sum(max(1, len(textwrap.wrap(linha, width=50))) for linha in rodape_condicoes.splitlines()),
    )
    altura_restante_rodape = max(101.25, 12 + linhas_visuais * 12)
    ultima_linha_rodape = linha_rodape
    while altura_restante_rodape > 0:
        altura_linha = min(409.5, altura_restante_rodape)
        ws.row_dimensions[ultima_linha_rodape].height = altura_linha
        altura_restante_rodape -= altura_linha
        if altura_restante_rodape > 0:
            ultima_linha_rodape += 1

    ws.merge_cells(start_row=linha_rodape, start_column=1, end_row=ultima_linha_rodape, end_column=4)
    ws.merge_cells(start_row=linha_rodape, start_column=5, end_row=ultima_linha_rodape, end_column=8)
    if ultima_linha_rodape > linha_rodape:
        ws.merge_cells(start_row=linha_rodape, start_column=9, end_row=ultima_linha_rodape, end_column=9)
    _atribuir_texto_excel(ws.cell(linha_rodape, 1), rodape_condicoes)
    _atribuir_texto_excel(ws.cell(linha_rodape, 5), rodape_fornecedor)
    _atribuir_texto_excel(ws.cell(linha_rodape, 9), "Company stamp and signature")

    for linha in range(1, ultima_linha_rodape + 1):
        for coluna in range(1, 10):
            celula = ws.cell(linha, coluna)
            celula.border = borda
            celula.font = fonte_base
            celula.alignment = alinhamento_centro

    ws["A1"].font = Font(name="Arial", size=11, bold=True, color="000000")
    ws["A2"].font = fonte_negrito
    for endereco in ("C3", "E3", "A4", "F4", "A7"):
        ws[endereco].font = fonte_negrito
    for coluna in range(1, 10):
        ws.cell(8, coluna).font = fonte_negrito
    for linha in range(primeira_linha_item, primeira_linha_resumo):
        for coluna in range(1, 10):
            ws.cell(linha, coluna).font = fonte_negrito
    for linha in range(primeira_linha_resumo, ultima_linha_rodape + 1):
        for coluna in range(1, 10):
            ws.cell(linha, coluna).font = fonte_negrito
    ws.cell(linha_peso_liquido, 7).number_format = "#,##0"
    ws.cell(linha_peso_liquido, 9).number_format = '"US$"#,##0.00'
    ws.cell(linha_ctns, 9).number_format = '"US$"#,##0.00'
    ws.cell(linha_rodape, 5).alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
    ws.print_area = f"A1:I{ultima_linha_rodape}"

    buffer = io.BytesIO()
    wb.save(buffer)
    return buffer.getvalue()


def _gerar_excel_lista_pedido_bytes(
    nome_lista: str,
    itens: list[dict],
    client_id: str | None = None,
    *,
    loja: str = "",
    alertas_estoque: list[tuple] | None = None,
) -> bytes:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Import 54"
    ws.sheet_view.zoomScale = 110

    headers = list(C54_HEADERS_LISTA_PEDIDO)
    ws.append(headers)

    cabecalho_fill = PatternFill(fill_type="solid", fgColor="B4E4E8")
    cabecalho_font = Font(color="000000", bold=False, size=11)
    cabecalho_alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    borda_fina = Border(
        left=Side(style="thin", color="D9E1E2"),
        right=Side(style="thin", color="D9E1E2"),
        top=Side(style="thin", color="D9E1E2"),
        bottom=Side(style="thin", color="D9E1E2"),
    )

    for col_idx in range(1, len(headers) + 1):
        cell = ws.cell(row=1, column=col_idx)
        cell.fill = cabecalho_fill
        cell.font = cabecalho_font
        cell.alignment = cabecalho_alignment
        cell.border = borda_fina
    ws.row_dimensions[1].height = 25.5

    store_id_cadastro = ""
    if client_id:
        from backend.services.cadastro_compatibilidade import (
            visao_produtos_cadastro_contexto_loja,
        )

        try:
            contexto_cadastro = visao_produtos_cadastro_contexto_loja(
                client_id,
                loja,
            )
        except RuntimeError:
            contexto_cadastro = {"store_id": "", "scope": "unavailable"}
        store_id_cadastro = str(contexto_cadastro.get("store_id") or "").strip()

    def _resolver_caminho_foto_lista(foto_ref: str, sku: str) -> str | None:
        return _resolver_caminho_foto_cadastro_seguro(
            client_id,
            foto_ref,
            sku,
            store_id_cadastro or None,
        )

    itens_norm = [_normalizar_item_lista_pedido(i) for i in (itens or [])]
    for idx, item in enumerate(itens_norm, start=2):
        quantidade = int(max(0.0, _to_float(item.get("Quantidade", 0), 0.0)))
        valor_unidade = max(0.0, _to_float(item.get("Valor unidade", 0), 0.0))
        ws.append([
            item.get("SKU", ""),
            "",
            item.get(TITULO_PRODUTO_INGLES_KEY, ""),
            item.get("OEM", ""),
            item.get(COR_LADO_LISTA_PEDIDO_KEY, ""),
            item.get("Link", ""),
            quantidade,
            valor_unidade if valor_unidade > 0 or item.get("valor_unitario_informado") is True or item.get("valor_total_informado") is True else None,
            None,
            item.get(CBM_LISTA_PEDIDO_KEY, ""),
            item.get(PESO_LISTA_PEDIDO_KEY, ""),
            item.get(EMBALAGEM_LISTA_PEDIDO_KEY, ""),
        ])
        faixa_fill = PatternFill(fill_type="solid", fgColor=("F7FAFC" if idx % 2 == 0 else "FFFFFF"))
        for col_idx in range(1, len(headers) + 1):
            c = ws.cell(row=idx, column=col_idx)
            c.fill = faixa_fill
            c.border = borda_fina
            c.alignment = Alignment(
                vertical="center",
                horizontal=("center" if col_idx in (2, 7) else "left"),
                wrap_text=(col_idx in (3, 4, 5, 6, 12)),
            )

        ws.cell(row=idx, column=7).number_format = "#,##0"
        ws.cell(row=idx, column=8).number_format = '"$" #,##0.00'
        ws.cell(row=idx, column=9).number_format = '"$" #,##0.00'
        ws.cell(row=idx, column=10).number_format = "#,##0.000"
        ws.cell(row=idx, column=11).number_format = "#,##0.000"
        ws.row_dimensions[idx].height = max(float(ws.row_dimensions[idx].height or 0), 84.75)

        cel_sku = ws.cell(row=idx, column=1)
        cel_sku.font = Font(bold=True, color="0F2D52")
        cel_sku.fill = PatternFill(fill_type="solid", fgColor="EAF2FB")

        link_val = str(item.get("Link", "") or "").strip()
        if link_val:
            cel_link = ws.cell(row=idx, column=6)
            cel_link.value = link_val
            cel_link.hyperlink = link_val
            cel_link.style = "Hyperlink"
            cel_link.alignment = Alignment(vertical="center", horizontal="left")

        caminho_foto = _resolver_caminho_foto_lista(item.get("Foto", ""), item.get("SKU", ""))
        if caminho_foto:
            try:
                img = XLImage(caminho_foto)
                altura_alvo_px = 82
                largura_original = float(getattr(img, "width", 0) or 0)
                altura_original = float(getattr(img, "height", 0) or 0)

                if largura_original > 0 and altura_original > 0:
                    proporcao = largura_original / altura_original
                    img.height = altura_alvo_px
                    img.width = max(42, min(130, int(altura_alvo_px * proporcao)))
                else:
                    img.height = altura_alvo_px
                    img.width = 82

                ws.add_image(img, f"B{idx}")
            except Exception:
                ws[f"B{idx}"] = str(item.get("Foto", "") or "")
        else:
            ws[f"B{idx}"] = str(item.get("Foto", "") or "")

        ws[f"I{idx}"] = (item.get("Valor total", 0) if item.get("valor_total_informado") is True else f"=G{idx}*H{idx}")

    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:L{max(1, len(itens_norm) + 1)}"
    for col, width in {
        "A": 12.57,
        "B": 17.43,
        "C": 34,
        "D": 18,
        "E": 16,
        "F": 24,
        "G": 13,
        "H": 13,
        "I": 16,
        "J": 13,
        "K": 13,
        "L": 18,
    }.items():
        ws.column_dimensions[col].width = width

    if alertas_estoque is not None:
        alertas = wb.create_sheet("Alertas de estoque")
        alertas.append(("SKU", "Conta", "Chegada prevista", "Unidades em falta", "Alerta"))
        for valores in alertas_estoque:
            alertas.append(valores)
            for celula in alertas[alertas.max_row]:
                if isinstance(celula.value, str):
                    celula.data_type = "s"
        for celula in alertas[1]:
            celula.fill = cabecalho_fill
            celula.font = cabecalho_font
            celula.alignment = cabecalho_alignment
        for coluna, largura in {"A": 16, "B": 32, "C": 21, "D": 23, "E": 76}.items():
            alertas.column_dimensions[coluna].width = largura
        alertas.freeze_panes = "A2"
        alertas.auto_filter.ref = alertas.dimensions

    buffer = io.BytesIO()
    wb.save(buffer)
    return buffer.getvalue()



def configure_medias_compras_excel_runtime(runtime_module=None):
    return _configure_runtime_globals(runtime_module)


configure_medias_compras_excel_runtime()

__all__ = [
    "configure_medias_compras_excel_runtime",
    "_normalizar_cabecalho_excel",
    "_to_float_excel",
    "_linha_resumo_excel_sku",
    "_gerar_excel_lista_pedido_bytes",
    "_formatar_ncm_commercial_invoice",
    "_gerar_commercial_invoice_bytes",
]
