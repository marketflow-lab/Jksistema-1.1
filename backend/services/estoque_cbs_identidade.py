"""Confirma a empresa do CBS pelo XML de entrada próprio e pelo seller da loja."""

from datetime import datetime, timedelta
from itertools import islice
import re
from time import monotonic

from .estoque_cbs_bling import BlingCBSError, PAGINA_NFE, janelas_entrada
from .estoque_cbs_full import _ConsultaFullIncompleta, _LeituraML, _contas, vinculos_mercado_livre
from .estoque_cbs_nfe import (
    NFeDescartada,
    NFePendente,
    chave_valida,
    confirmar_emitente_nfe_propria,
    normalizar_cnpj,
)
from .estoque_cbs_saldos import FUSO_BRASIL


_PRAZO_IDENTIDADE = 25
_MAX_JANELAS = 6
_MAX_PAGINAS = 2
_MAX_XMLS = 4
_SITUACOES_AUTORIZADAS = {"5", "6", "7"}
_ID_NOTA = re.compile(r"[1-9][0-9]{0,29}")


def _identidade_mercado_livre(conexao, check):
    try:
        contas, pendentes = _contas(conexao.client_id, [conexao.store_id])
        if len(contas) != 1 or pendentes:
            raise _ConsultaFullIncompleta("A conta do Mercado Livre desta loja não pôde ser confirmada.")
        conta, = contas
        cnpj = _LeituraML(conexao.client_id, conta, check).cnpj_confirmado()
    except _ConsultaFullIncompleta as exc:
        raise BlingCBSError(403, "cbs_mercado_livre_sem_identidade", str(exc)) from None
    return cnpj, conta.vinculo


def _data_emissao(valor):
    try:
        return datetime.fromisoformat(str(valor)).date()
    except ValueError:
        return None


def _notas_proprias(bl, cnpj, hoje):
    inicio = hoje - timedelta(days=_MAX_JANELAS * 31 - 1)
    vistos = set()
    for desde, ate in janelas_entrada(inicio, hoje):
        for pagina in range(1, _MAX_PAGINAS + 1):
            notas = bl._pagina_entradas(desde, ate, pagina)
            for nota in notas:
                identificador = str(nota.get("id") or "")
                chave = str(nota.get("chaveAcesso") or "").strip().upper()
                emissao = _data_emissao(nota.get("dataEmissao"))
                if (
                    str(nota.get("tipo")) == "0"
                    and str(nota.get("situacao")) in _SITUACOES_AUTORIZADAS
                    and _ID_NOTA.fullmatch(identificador)
                    and identificador not in vistos
                    and chave_valida(chave)
                    and chave[6:20] == cnpj
                    and emissao is not None and desde <= emissao <= ate
                ):
                    vistos.add(identificador)
                    yield identificador, chave, emissao
            if len(notas) < PAGINA_NFE:
                break


def _nome_emitente_confirmado(bl, cnpj, hoje):
    for identificador, chave, emissao in islice(_notas_proprias(bl, cnpj, hoje), _MAX_XMLS):
        try:
            detalhe = bl._detalhar_nfe(identificador)
            if (
                str(detalhe.get("situacao")) not in _SITUACOES_AUTORIZADAS
                or str(detalhe.get("chaveAcesso") or "").strip().upper() != chave
                or (detalhe.get("dataEmissao") and _data_emissao(detalhe["dataEmissao"]) != emissao)
            ):
                continue
            xml = bl._obter_xml(chave, referencia=detalhe.get("xml"))
            return confirmar_emitente_nfe_propria(xml, chave=chave, cnpj=cnpj, data_emissao=emissao)
        except (NFeDescartada, NFePendente):
            continue
        except BlingCBSError as exc:
            if exc.status_code not in {400, 404, 422} and exc.codigo not in {
                "bling_documento_ambiguo", "bling_xml_invalido",
            }:
                raise
    raise BlingCBSError(
        403, "cbs_nfe_propria_sem_identidade",
        "Não foi possível confirmar o CNPJ do Mercado Livre em uma NF-e própria autorizada no Bling.",
    )


def identificar_empresa_por_nfe(bl, *, cnpj_esperado=None):
    """Usa leituras limitadas nas conexões da mesma loja para confirmar seu CNPJ."""
    prazo = monotonic() + _PRAZO_IDENTIDADE
    cancelar = bl.cancelar

    def check():
        if cancelar:
            cancelar()
        if monotonic() >= prazo:
            raise BlingCBSError(
                504, "cbs_identidade_tempo_limite",
                "O tempo de conferência da empresa por NF-e e Mercado Livre se esgotou.",
            )

    bl.cancelar = check
    try:
        check()
        cnpj, vinculo = _identidade_mercado_livre(bl.conexao, check)
        if cnpj_esperado is not None and cnpj != normalizar_cnpj(cnpj_esperado):
            raise BlingCBSError(
                409, "bling_empresa_divergente",
                "O CNPJ do Mercado Livre diverge do CNPJ da empresa consultada.",
            )
        nome_emitente = _nome_emitente_confirmado(bl, cnpj, datetime.now(FUSO_BRASIL).date())
        check()
        atual = vinculos_mercado_livre(bl.conexao.client_id, [bl.conexao.store_id])
        if atual.get(bl.conexao.store_id) != vinculo:
            raise BlingCBSError(
                409, "cbs_mercado_livre_vinculo_alterado",
                "A conexão do Mercado Livre mudou durante a conferência da empresa.",
            )
        check()
        return {
            "id": "",
            "cnpj": cnpj,
            "nome": nome_emitente or bl.conexao.loja,
            "fonte_identidade": "nfe_mercado_livre",
            "vinculo_mercado_livre": vinculo,
        }
    finally:
        bl.cancelar = cancelar
