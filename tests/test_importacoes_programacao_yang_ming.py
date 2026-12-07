from datetime import datetime, timezone

from backend.services import importacoes_programacao_yang_ming as yang_ming


AGORA = datetime(2026, 12, 4, 14, tzinfo=timezone.utc)
IMO = "9660011"
NAVIO = "YM MOVEMENT"
CODIGO = "YMNT"


def escala(seq, codigo, nome, chegada, status="Estimated"):
    return {
        "seq": seq, "portCode": codigo, "portName": nome, "terminal": "Terminal da escala",
        "arrivalDate": chegada, "arrivalStatus": status,
        "departureStatus": "Actual" if status == "Actual" else "Estimated",
    }


class Portal:
    def __init__(self):
        escalas = [
            escala(1, "CNSHK", "SHEKOU", "2026/11/13 14:00", "Actual"),
            escala(2, "SGSIN", "SINGAPORE", "2026/11/21 19:25", "Actual"),
            escala(3, "BRRIO", "RIO DE JANEIRO", "2026/12/23 12:00"),
            escala(4, "BRSSZ", "SANTOS", "2026/12/25 23:00"),
            escala(5, "BRSSZ", "SANTOS", "2026/12/26 23:00"),
        ]
        self.respostas = {
            "Public/GetBlockStatus": {"isInBlackList": False, "isUnlocked": False},
            "Fleet/GetFleets": [{"vessel": CODIGO, "vesselName": NAVIO, "imoNo": int(IMO)}],
            "VesselTracking/GetVessels": [{"vesselCode": CODIGO, "vesselName": NAVIO}],
            "VesselTracking/GetVesselInfo": {"imoNo": IMO},
            "VesselTracking/GetVesselStatus": {
                "vesselName": NAVIO, "vesselCode": CODIGO, "blockStatus": None,
                "latestVesselPosition": {"berthDetail": [escalas[1]]},
                "detailedVesselPosition": {
                    "currentComnVoyage": "088W / 088E", "currentYMLVslVoy": "SSX2645W / SSX2645E",
                    "status": "CURRENT", "berthDetail": escalas,
                },
            },
        }
        self.chamadas = []
        self.status = {}

    def __call__(self, url, *, params, headers, timeout, allow_redirects):
        assert url.startswith("https://www.yangming.com/api/")
        assert headers == {"Accept": "application/json"}
        assert timeout == (2, 4)
        assert allow_redirects is False
        recurso = url.split("/api/", 1)[1]
        if recurso in {"VesselTracking/GetVesselInfo", "VesselTracking/GetVesselStatus"}:
            assert params == {"vesselCode": CODIGO}
        else:
            assert params is None
        self.chamadas.append(recurso)
        codigo_http = self.status.get(recurso, 200)
        resultado = self.respostas[recurso]

        class Resposta:
            status_code = codigo_http
            content = b"{}"
            headers = {"Content-Type": "application/json; charset=utf-8"}

            def json(self):
                return resultado

        return Resposta()

    def consultar(self, **kwargs):
        return yang_ming.buscar_programacao_yang_ming(http_get=self, agora=AGORA, **kwargs)


def test_encontra_programacao_por_imo_e_rotula_primeira_chamada_ao_destino():
    portal = Portal()
    dados = portal.consultar(imo=IMO, origem="Shekou", destino="Santos", viagem="088W")
    assert dados["navio"] == {"nome": NAVIO, "imo": IMO, "codigo": CODIGO}
    assert dados["atualizada_em"] == "2026-12-04T14:00:00+00:00"
    assert dados["proxima_escala"]["codigo"] == "BRRIO"
    assert dados["proxima_escala"]["chegada"] == "2026-12-23T12:00"
    assert dados["previsao"] == {
        "porto": "SANTOS", "codigo": "BRSSZ", "terminal": "Terminal da escala",
        "chegada": "2026-12-25T23:00", "status": "estimada", "tipo": "eta",
        "multiplas_escalas": True, "rotulo": "Primeira escala publicada em SANTOS",
    }
    assert "VesselTracking/GetVessels" not in portal.chamadas


def test_vincula_nome_exato_e_confere_imo_quando_navio_esta_fora_da_frota():
    portal = Portal()
    portal.respostas["Fleet/GetFleets"] = []
    assert portal.consultar(imo=IMO, nome_navio="YM  MOVEMENT", destino="BRRIO")["previsao"]["codigo"] == "BRRIO"
    portal.respostas["VesselTracking/GetVesselInfo"]["imoNo"] = "9660023"
    assert portal.consultar(imo=IMO, nome_navio=NAVIO, destino="BRRIO") is None
    assert portal.consultar(nome_navio="MOVEMENT", destino="SANTOS") is None


def test_recusa_conflito_de_identidade_viagem_e_respeita_bloqueio_do_portal():
    portal = Portal()
    assert portal.consultar(imo=IMO, nome_navio="OUTRO NAVIO") is None
    assert portal.consultar(imo=IMO, viagem="089W", destino="SANTOS") is None
    portal.chamadas.clear()
    portal.respostas["Public/GetBlockStatus"]["isInBlackList"] = True
    assert portal.consultar(imo=IMO) is None
    assert portal.chamadas == ["Public/GetBlockStatus"]
    portal.respostas["Public/GetBlockStatus"]["isInBlackList"] = False
    portal.status["VesselTracking/GetVesselStatus"] = 403
    assert portal.consultar(imo=IMO) is None


def test_escala_ja_realizada_nao_vira_previsao_da_seguinte_no_mesmo_porto():
    portal = Portal()
    bloco = portal.respostas["VesselTracking/GetVesselStatus"]["detailedVesselPosition"]
    bloco["berthDetail"][3] = escala(4, "BRSSZ", "SANTOS", "2026/12/04 01:00", "Actual")
    dados = portal.consultar(imo=IMO, origem="CNSHK", destino="Santos")
    assert dados["previsao"] is None
    assert dados["proxima_escala"]["chegada"] == "2026-12-26T23:00"


def test_resolve_nome_curto_de_porto_e_codigo_conhecido_pela_armadora():
    portal = Portal()
    escalas = portal.respostas["VesselTracking/GetVesselStatus"]["detailedVesselPosition"]["berthDetail"]
    escalas.extend([
        escala(6, "KRPUS", "PUSAN", "2027/01/15 01:30"),
        escala(7, "VNLHP", "LACH HUYEN DEEP SEA PORT", "2027/01/16 04:45"),
    ])
    assert portal.consultar(imo=IMO, destino="Busan")["previsao"]["codigo"] == "KRPUS"
    assert portal.consultar(imo=IMO, destino="VNLHP")["previsao"]["codigo"] == "VNLHP"


def test_programacao_persistente_na_memoria_preserva_hora_da_ultima_consulta(monkeypatch):
    portal = Portal()
    monkeypatch.setattr(yang_ming.requests, "get", portal)
    monkeypatch.setattr(yang_ming, "_CACHE", yang_ming.OrderedDict())
    dados = yang_ming.buscar_programacao_yang_ming(imo=IMO, agora=AGORA)
    posterior = datetime(2026, 12, 4, 14, 1, tzinfo=timezone.utc)
    assert yang_ming.buscar_programacao_yang_ming(imo=IMO, agora=posterior) == dados
    assert portal.chamadas == ["Public/GetBlockStatus", "Fleet/GetFleets", "VesselTracking/GetVesselStatus"]
