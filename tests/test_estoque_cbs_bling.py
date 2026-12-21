from __future__ import annotations

import base64
import gzip
import json
from datetime import date, timedelta
from types import SimpleNamespace

import pytest
import requests

from backend.services import estoque_cbs_bling as fonte
from backend.services.estoque_cbs_nfe import decodificar_xml
from cloud.auth_gateway.app.central_accounts import CentralError
from cloud.auth_gateway.app.central_contracts import ProviderRequest
from cloud.auth_gateway.app.central_provider import ProviderTransport, assert_provider_permission


CNPJ = "04252011000110"
OUTRO_CNPJ = "11222333000181"
CHAVE = "35261212345678000123550010000000011000000010"


def _loja(store_id, token, vinculo="epoca-a"):
    return {"store_id": store_id, "nome": "Loja", "integracoes": {"bling": {
        "access_token": token, "oauth_connection_id": vinculo, "id": "app-a",
    }}}


def _resposta(url, dados, status=200):
    resposta = requests.Response()
    resposta.url = url
    resposta.status_code = status
    resposta._content = json.dumps({"data": dados}).encode()
    resposta._content_consumed = True
    return resposta


def test_empresas_janelas_e_documento_conservam_sku_e_nao_misturam_credenciais(monkeypatch):
    lojas = {"a": [_loja("s", "token-a")], "b": [_loja("s", "token-b")]}
    monkeypatch.setattr(fonte.integracoes, "ler_lojas", lojas.__getitem__)
    chamadas = []
    xml = b"<nfeProc>documento</nfeProc>"
    documento = base64.b64encode(gzip.compress(xml)).decode()

    def get(url, *, headers, params, **opcoes):
        token = headers["Authorization"].removeprefix("Bearer ")
        chamadas.append((token, url.split("/Api/v3")[1], params))
        assert opcoes["allow_redirects"] is False
        if url.endswith("/dados-basicos"):
            return _resposta(url, {"id": token, "cnpj": CNPJ if token == "token-a" else OUTRO_CNPJ})
        if url.endswith("/nfe"):
            return _resposta(url, [{"id": 7, "tipo": 0}] if params["pagina"] == 1 else [])
        if url.endswith("/nfe/7"):
            return _resposta(url, {"id": 7, "tipo": 0, "itens": [{"codigo": "000007"}]})
        return _resposta(url, [{"nome": "nfe.xml", "conteudo": documento}])

    monkeypatch.setattr(fonte, "_bling_get_with_adaptive_limit", get)
    maio = date(2026, 5, 1)
    julho = date(2026, 7, 9)
    janelas = list(fonte.janelas_entrada(maio, julho))
    assert janelas[0][1] == julho and janelas[-1][0] == maio
    assert all(janela[0] == anterior[1] + timedelta(days=1)
               for janela, anterior in zip(janelas, janelas[1:]))
    inicio, fim = janelas[0]
    cliente = fonte.BlingCBS(fonte.listar_conexoes_cbs("a")[0])
    with pytest.raises(fonte.BlingCBSError, match="Identifique"):
        cliente.pagina_entradas(inicio, fim, 1)
    assert cliente.identificar(CNPJ)["cnpj"] == CNPJ
    assert cliente.pagina_entradas(inicio, fim, 1) == [{"id": 7, "tipo": 0}]
    assert cliente.pagina_entradas(inicio, fim, 2) == []
    assert chamadas[2][2] == {
        "tipo": 0, "dataEmissaoInicial": f"{inicio} 00:00:00",
        "dataEmissaoFinal": f"{fim} 23:59:59", "pagina": 2, "limite": 100,
    }
    assert cliente.detalhar_nfe(7)["itens"][0]["codigo"] == "000007"
    assert decodificar_xml(cliente.obter_xml(CHAVE)) == xml
    assert all(token == "token-a" for token, _, _ in chamadas)
    outro = fonte.BlingCBS(fonte.listar_conexoes_cbs("b")[0])
    with pytest.raises(fonte.BlingCBSError, match="diferente da esperada"):
        outro.identificar(CNPJ)
    assert chamadas[-1][0] == "token-b"


def test_bling_sem_autenticacao_nao_usa_identidade_alternativa(monkeypatch):
    from backend.services import estoque_cbs_identidade

    cliente = fonte.BlingCBS(fonte.ConexaoBlingCBS("tenant", "loja", "Loja", "vinculo"))
    monkeypatch.setattr(
        estoque_cbs_identidade, "identificar_empresa_por_nfe",
        lambda *args, **kwargs: pytest.fail("Uma conexão sem autenticação tentou conferir o CNPJ."),
    )

    def pedir_reautenticacao(path):
        raise fonte.BlingCBSError(401, "bling_reautenticacao", "Conexão sem autenticação.")

    monkeypatch.setattr(cliente, "_get", pedir_reautenticacao)
    with pytest.raises(fonte.BlingCBSError) as erro:
        cliente.identificar()
    assert erro.value.status_code == 401


def test_troca_oauth_durante_resposta_descarta_identidade(monkeypatch):
    lojas = [_loja("s", "token-a")]
    monkeypatch.setattr(fonte.integracoes, "ler_lojas", lambda _: lojas)
    cliente = fonte.BlingCBS(fonte.listar_conexoes_cbs("a")[0])

    def get(url, **_):
        lojas[0] = _loja("s", "token-b", vinculo="outra-epoca")
        return _resposta(url, {"id": "conta-a", "cnpj": CNPJ})

    monkeypatch.setattr(fonte, "_bling_get_with_adaptive_limit", get)
    with pytest.raises(fonte.BlingCBSError) as exc:
        cliente.identificar()
    assert exc.value.codigo == "bling_conexao_alterada"


def test_bootstrap_atual_restringe_resultados_central_revogados(monkeypatch):
    store_id = "b" * 32
    public = {"store_id": store_id, "nome": "Loja", "owner_client_id": "a", "access": "read",
              "integracoes": {"bling": {"connected": True, "central": True,
                                       "user_id": "conta-a", "site_id": ""}}}
    store = {**public, "integracoes": {"bling": {**public["integracoes"]["bling"],
                                                 "access_token": "jk-central:opaque"}}}
    monkeypatch.setattr(fonte.integracoes, "ler_lojas", lambda _: [store])
    bootstrap = [public]
    central = SimpleNamespace(call=lambda method, path: {"stores": bootstrap})
    monkeypatch.setattr(fonte.central_accounts_client, "current_for_provider", lambda *_: central)
    assert len(fonte.listar_conexoes_cbs("a", atualizar_acessos=True)) == 1
    bootstrap.clear()
    assert fonte.listar_conexoes_cbs("a", atualizar_acessos=True) == []


def _pedido_gateway(path, *, method="GET", params=None):
    return ProviderRequest(provider="bling", method=method, path=path, params=params or {},
                           request_id="a" * 32)


def test_gateway_libera_apenas_identificacao_e_preserva_regra_fiscal(monkeypatch):
    path = "/empresas/me/dados-basicos"
    permissao = SimpleNamespace(permissions={"estoque": True})
    conexao = {"seller_id": "conta-a", "access_token": "token-a"}
    consulta = _pedido_gateway(path)
    ProviderTransport.validate(consulta, conexao)
    assert_provider_permission(permissao, consulta)
    with pytest.raises(CentralError, match="central_permission_denied"):
        assert_provider_permission(permissao, _pedido_gateway("/nfe"))
    with pytest.raises(CentralError, match="central_permission_denied"):
        assert_provider_permission(SimpleNamespace(permissions={"vendas": True}), consulta)
    for pedido in (_pedido_gateway("/empresas"), _pedido_gateway(path, method="POST"),
                   _pedido_gateway(path, params={"cnpj": OUTRO_CNPJ})):
        with pytest.raises(CentralError, match="central_endpoint_denied"):
            ProviderTransport.validate(pedido, conexao)

    transporte = ProviderTransport()

    def get(*args, **kwargs):
        return 200, {}, json.dumps({"data": {"id": "conta-a", "nome": "Loja",
                                             "cnpj": CNPJ, "email": "ignorar@example.test"}}).encode()

    monkeypatch.setattr(transporte, "_http", get)
    resposta = transporte.request(conexao, consulta)
    assert json.loads(base64.b64decode(resposta["body_base64"])) == {
        "data": {"id": "conta-a", "nome": "Loja", "cnpj": CNPJ},
    }
    with pytest.raises(CentralError, match="central_account_identity_invalid"):
        transporte.request({**conexao, "seller_id": "conta-b"}, consulta)



def test_xml_por_referencia_oficial_sem_enviar_oauth(monkeypatch):
    from contextlib import nullcontext

    consulta = fonte.BlingCBS(fonte.ConexaoBlingCBS("tenant", "loja", "Loja", "vinculo"))
    consulta._empresa = {"id": "conta-a"}
    calls = []

    def baixar(url, **params):
        calls.append((url, params))
        return nullcontext(SimpleNamespace(status_code=200, iter_content=lambda **kw: [b"<nfeProc/>"]))

    def api(path, params):
        calls.append((path, params))
        return [{"conteudo": "base64-do-xml"}]

    monkeypatch.setattr(consulta._sessao_xml, "get", baixar)
    monkeypatch.setattr(consulta, "_get", api)
    chave = "1" * 44
    oficial = "https://www.bling.com.br/relatorios/nfe.xml.php?s=referencia"
    assert consulta.obter_xml(chave, referencia=oficial) == b"<nfeProc/>"
    assert calls == [(oficial, {"stream": True, "timeout": (4, 12), "allow_redirects": False})]
    calls.clear()
    assert consulta.obter_xml(chave, referencia="https://example.com/relatorios/nfe.xml.php?s=referencia") == "base64-do-xml"
    assert calls == [(f"/nfe/documento/{chave}", {"formato": "xml"})]
