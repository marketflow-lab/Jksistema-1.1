"""Leituras de estoque e NF-e para a simulação de CBS."""
from __future__ import annotations

import hashlib
import json
import re
import time
from collections import Counter
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Callable, Iterator
from urllib.parse import urlsplit

import requests
from fastapi import HTTPException

from . import bling_accounts, central_accounts_client, integracoes
from .bling import _BlingAdaptiveLimiter, _bling_get_with_adaptive_limit
from .bling_oauth import requires_bling_reauthorization
from .bling_vendas import _bling_executar_com_refresh
from .store_public_snapshot import provider_identity


_BASE = "https://api.bling.com.br/Api/v3"
_EMPRESA = "/empresas/me/dados-basicos"
_ROTAS_ESTOQUE = {"/produtos", "/depositos", "/estoques/saldos"}
_ID = re.compile(r"[1-9][0-9]{0,29}")
_CONTA_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_CHAVE = re.compile(r"[0-9]{6}[A-Z0-9]{12}[0-9]{26}")
_JANELA_DIAS = 31
PAGINA_NFE = 100
_HOSTS_XML = {"www.bling.com.br", "bling.com.br"}
_CAMINHO_XML = "/relatorios/nfe.xml.php"
_MAX_XML_REFERENCIA = 8 * 1024 * 1024


class BlingCBSError(Exception):
    def __init__(self, status_code: int, codigo: str, mensagem: str):
        super().__init__(mensagem)
        self.status_code = status_code
        self.codigo = codigo
        self.mensagem = mensagem


@dataclass(frozen=True)
class ConexaoBlingCBS:
    client_id: str
    store_id: str
    loja: str
    vinculo: str


def _erro_http(status: int) -> BlingCBSError:
    codigo, mensagem = {
        400: ("bling_requisicao_recusada", "O Bling ou a Central recusou a consulta."),
        401: ("bling_reautenticacao", "A conexão Bling precisa ser autenticada novamente."),
        403: ("bling_sem_permissao", "A sessão ou a integração Bling não permite esta consulta."),
        404: ("bling_nao_encontrado", "O documento ou a conexão Bling não foi encontrado."),
        409: ("bling_conexao_alterada", "A conexão Bling mudou ou precisa ser conferida."),
        413: ("bling_resposta_grande", "A resposta do Bling ultrapassou o limite da integração."),
        429: ("bling_limite", "O Bling limitou temporariamente as consultas desta conta."),
    }.get(status, ("bling_indisponivel", "O Bling não conseguiu responder à consulta."))
    return BlingCBSError(status, codigo, mensagem)


def _lojas(client_id: str) -> list[dict]:
    try:
        return integracoes.ler_lojas(client_id)
    except HTTPException as exc:
        raise _erro_http(exc.status_code) from None


def _config(loja: dict) -> dict:
    return ((loja.get("integracoes") or {}).get("bling") or {})


def _empresa_id(valor: object) -> str:
    texto = str(valor or "").strip()
    if not _CONTA_ID.fullmatch(texto) or texto == "0":
        return ""
    return texto.lower() if re.fullmatch(r"[A-Fa-f0-9]{32}", texto) else texto


def _vinculo(loja: dict) -> str:
    cfg = _config(loja)
    if not cfg.get("access_token") or "bling" in loja.get("_unavailable_providers", ()):
        return ""
    if central_accounts_client.is_marker(cfg["access_token"]):
        empresa_id = _empresa_id(cfg.get("user_id"))
        owner = str(loja.get("owner_client_id") or "").strip()
        if not empresa_id or not owner or loja.get("access") not in {"owner", "read", "write"}:
            return ""
        autoridade = json.dumps(["central", owner, empresa_id], separators=(",", ":"))
        return hashlib.sha256(autoridade.encode()).hexdigest()
    return provider_identity(loja, "bling")


def _id_loja(loja: dict) -> str:
    return str(loja.get("store_id") or "").strip()


def listar_conexoes_cbs(client_id: str, *, atualizar_acessos: bool = False) -> list[ConexaoBlingCBS]:
    """Retorna vínculos operacionais autorizados, sem credenciais."""
    lojas = _lojas(client_id)
    contagem = Counter(_id_loja(loja) for loja in lojas)
    central = central_accounts_client.current_for_provider(client_id, "bling")
    acessos = None
    if atualizar_acessos and central is not None:
        try:
            linhas = central.call("GET", "/bootstrap").get("stores")
            central_accounts_client.validate_public_stores(linhas)
            acessos = {loja["store_id"]: loja for loja in linhas}
        except HTTPException as exc:
            raise _erro_http(exc.status_code) from None
        except (AttributeError, ValueError):
            raise _erro_http(502) from None

    conexoes = []
    for loja in lojas:
        store_id, vinculo = _id_loja(loja), _vinculo(loja)
        if not store_id or contagem[store_id] != 1 or not vinculo:
            continue
        cfg = _config(loja)
        if acessos is not None and central_accounts_client.is_marker(cfg["access_token"]):
            atual = acessos.get(store_id) or {}
            bling = (atual.get("integracoes") or {}).get("bling") or {}
            if (atual.get("owner_client_id") != loja.get("owner_client_id")
                    or atual.get("access") not in {"owner", "read", "write"}
                    or _empresa_id(bling.get("user_id")) != _empresa_id(cfg.get("user_id"))):
                continue
        conexoes.append(ConexaoBlingCBS(client_id, store_id, str(loja.get("nome") or ""), vinculo))
    return sorted(conexoes, key=lambda conexao: conexao.store_id)


def janelas_entrada(inicio: date, fim: date) -> Iterator[tuple[date, date]]:
    """Gera janelas inclusivas, da mais recente à mais antiga."""
    if inicio > fim:
        raise ValueError("O início da consulta deve preceder o fim.")
    while True:
        desde = fim - timedelta(days=min(_JANELA_DIAS - 1, (fim - inicio).days))
        yield desde, fim
        if desde == inicio:
            return
        fim = desde - timedelta(days=1)


class BlingCBS:
    def __init__(self, conexao: ConexaoBlingCBS, *, cancelar: Callable[[], None] | None = None):
        self.conexao = conexao
        self.cancelar = cancelar
        self._empresa: dict = {}
        self._sessao_xml = requests.Session()
        self._sessao_xml.trust_env = False
        self._limiter = _BlingAdaptiveLimiter(min_interval=0.35, start_interval=0.35)

    def _config_atual(self) -> dict:
        loja_id = self.conexao.store_id
        lojas = [loja for loja in _lojas(self.conexao.client_id) if _id_loja(loja) == loja_id]
        if len(lojas) != 1 or _vinculo(lojas[0]) != self.conexao.vinculo:
            raise _erro_http(409)
        cfg = _config(lojas[0])
        if requires_bling_reauthorization(cfg):
            raise _erro_http(401)
        return cfg

    def _get(self, path: str, params: dict | None = None):
        if self.cancelar:
            self.cancelar()
        cfg = self._config_atual()

        def chamar(token: str):
            if token != self._config_atual().get("access_token"):
                raise _erro_http(409)
            if self._empresa.get("id") and not central_accounts_client.is_marker(token):
                bling_accounts.register_bling_account(token, self._empresa["id"])
            resposta = _bling_get_with_adaptive_limit(
                _BASE + path, headers={"Authorization": f"Bearer {token}"}, params=params,
                limiter=self._limiter, cancel_callback=self.cancelar, total_timeout=35,
                allow_redirects=False,
            )
            if resposta is None:
                raise _erro_http(503)
            if resposta.status_code != 200:
                return None, resposta.status_code
            destino = urlsplit(resposta.url)
            if (destino.scheme != "https" or destino.netloc != "api.bling.com.br"
                    or destino.path != "/Api/v3" + path):
                raise BlingCBSError(502, "bling_destino_invalido", "O Bling retornou um destino inesperado.")
            try:
                corpo = resposta.json()
            except ValueError:
                corpo = None
            if not isinstance(corpo, dict) or "data" not in corpo:
                raise BlingCBSError(502, "bling_resposta_invalida", "O Bling retornou uma resposta incompleta.")
            return corpo["data"], resposta.status_code

        try:
            if central_accounts_client.is_marker(cfg["access_token"]):
                # O proxy faz refresh e verifica a permissão efetiva da loja.
                data, status = chamar(cfg["access_token"])
            else:
                data, status, _ = _bling_executar_com_refresh(
                    self.conexao.client_id, self.conexao.loja, cfg, chamar,
                    on_refresh=self.cancelar, store_id=self.conexao.store_id,
                )
        except HTTPException as exc:
            raise _erro_http(exc.status_code) from None
        if status != 200:
            raise _erro_http(status if status >= 400 else 502)
        self._config_atual()
        if self.cancelar:
            self.cancelar()
        return data

    def identificar(self, cnpj_esperado: str | None = None) -> dict:
        from .estoque_cbs_nfe import normalizar_cnpj

        self._empresa = {}
        try:
            data = self._get(_EMPRESA)
        except BlingCBSError as exc:
            if exc.status_code != 403:
                raise
            from .estoque_cbs_identidade import identificar_empresa_por_nfe

            identidade = identificar_empresa_por_nfe(self, cnpj_esperado=cnpj_esperado)
            self._config_atual()
            self._empresa = identidade
            return dict(identidade)
        if not isinstance(data, dict):
            raise BlingCBSError(502, "bling_empresa_invalida", "O Bling não confirmou a empresa da conexão.")
        id_empresa = _empresa_id(data.get("id"))
        cnpj = normalizar_cnpj(data.get("cnpj"))
        nome = str(data.get("nome") or "").strip()
        if not id_empresa or not cnpj:
            raise BlingCBSError(502, "bling_empresa_invalida", "O Bling não confirmou o ID e o CNPJ da empresa.")
        cfg = self._config_atual()
        conta_verificada = _empresa_id(bling_accounts.remember_bling_configuration(cfg))
        if (conta_verificada and conta_verificada != id_empresa) or (
                cnpj_esperado is not None and normalizar_cnpj(cnpj_esperado) != cnpj):
            raise BlingCBSError(409, "bling_empresa_divergente", "O Bling retornou uma empresa diferente da esperada.")
        if not central_accounts_client.is_marker(cfg["access_token"]):
            bling_accounts.register_bling_account(cfg["access_token"], id_empresa)
        self._empresa = {"id": id_empresa, "cnpj": cnpj, "nome": nome or self.conexao.loja}
        return dict(self._empresa)

    def _exigir_empresa(self) -> None:
        if not self._empresa:
            raise BlingCBSError(409, "bling_empresa_nao_identificada", "Identifique a empresa antes da consulta.")

    def ler_json(self, path: str, params: dict | None = None):
        self._exigir_empresa()
        if path not in _ROTAS_ESTOQUE and not re.fullmatch(r"/produtos/[1-9][0-9]{0,29}", path):
            raise ValueError("Rota de estoque Bling não autorizada.")
        return self._get(path, params)

    def pagina_entradas(self, inicio: date, fim: date, pagina: int) -> list[dict]:
        self._exigir_empresa()
        return self._pagina_entradas(inicio, fim, pagina)

    def _pagina_entradas(self, inicio: date, fim: date, pagina: int) -> list[dict]:
        if (fim - inicio).days not in range(_JANELA_DIAS) or pagina < 1:
            raise ValueError("Página ou período inválido para a listagem de NF-e.")
        dados = self._get("/nfe", {
            "tipo": 0,
            "dataEmissaoInicial": f"{inicio.isoformat()} 00:00:00",
            "dataEmissaoFinal": f"{fim.isoformat()} 23:59:59",
            "pagina": pagina,
            "limite": PAGINA_NFE,
        })
        if (not isinstance(dados, list) or len(dados) > PAGINA_NFE
                or any(not isinstance(item, dict) or str(item.get("tipo", "0")) != "0" for item in dados)):
            raise BlingCBSError(502, "bling_lista_nfe_invalida", "O Bling retornou uma página inválida de NF-e.")
        return dados

    def detalhar_nfe(self, id_nota: str | int) -> dict:
        self._exigir_empresa()
        return self._detalhar_nfe(id_nota)

    def _detalhar_nfe(self, id_nota: str | int) -> dict:
        identificador = str(id_nota)
        if not _ID.fullmatch(identificador):
            raise BlingCBSError(422, "bling_nfe_id_invalido", "A nota não possui um identificador Bling válido.")
        dados = self._get(f"/nfe/{identificador}")
        if (not isinstance(dados, dict) or str(dados.get("id")) != identificador
                or str(dados.get("tipo")) != "0"):
            raise BlingCBSError(502, "bling_nfe_divergente", "O detalhe do Bling não corresponde à NF-e de entrada.")
        return dados

    def _baixar_referencia_xml(self, referencia: str | None) -> bytes | None:
        if not isinstance(referencia, str) or len(referencia) > 4096:
            return None
        try:
            url = urlsplit(referencia)
        except ValueError:
            return None
        if (
            url.scheme != "https" or url.netloc not in _HOSTS_XML or url.path != _CAMINHO_XML
            or not url.query or url.fragment
        ):
            return None
        limite = time.monotonic() + 25
        self._limiter.wait_turn(cancel_callback=self.cancelar, deadline=limite)
        try:
            with self._sessao_xml.get(referencia, stream=True, timeout=(4, 12), allow_redirects=False) as resposta:
                if resposta.status_code != 200:
                    return None
                xml = bytearray()
                for trecho in resposta.iter_content(chunk_size=64 * 1024):
                    if self.cancelar:
                        self.cancelar()
                    if len(xml) + len(trecho) > _MAX_XML_REFERENCIA or time.monotonic() >= limite:
                        return None
                    xml.extend(trecho)
                conteudo = bytes(xml)
                if conteudo.lstrip().startswith((b"<", b"\xef\xbb\xbf<")) or conteudo.startswith(b"\x1f\x8b"):
                    return conteudo
        except requests.RequestException:
            return None
        return None

    def obter_xml(self, chave: str, *, referencia: str | None = None) -> str | bytes:
        self._exigir_empresa()
        return self._obter_xml(chave, referencia=referencia)

    def _obter_xml(self, chave: str, *, referencia: str | None = None) -> str | bytes:
        if not _CHAVE.fullmatch(chave):
            raise BlingCBSError(422, "bling_chave_invalida", "A nota não possui uma chave de acesso válida.")
        conteudo_referencia = self._baixar_referencia_xml(referencia)
        if conteudo_referencia is not None:
            return conteudo_referencia
        dados = self._get(f"/nfe/documento/{chave}", {"formato": "xml"})
        if dados == []:
            raise BlingCBSError(404, "bling_xml_ausente", "O Bling não disponibilizou o XML da nota.")
        if not isinstance(dados, list) or len(dados) != 1 or not isinstance(dados[0], dict):
            raise BlingCBSError(502, "bling_documento_ambiguo", "O Bling não retornou um único XML para a chave.")
        conteudo = dados[0].get("conteudo")
        if not isinstance(conteudo, str) or not conteudo.strip():
            raise BlingCBSError(502, "bling_xml_invalido", "O documento do Bling não contém o XML original.")
        return conteudo
