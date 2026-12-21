from backend.services import importacoes_rota_maritima as rota_maritima
from backend.services.importacoes_rota_maritima import _rede, calcular_rota_maritima


def test_shekou_santos_pela_rede_maritima():
    rota = calcular_rota_maritima("Shekou, China", "Porto de Santos")
    assert rota is not None
    assert rota == calcular_rota_maritima("CN SHK", "BRSSZ")
    assert rota["origem"]["codigo"] == "CNSHK"
    assert rota["destino"]["codigo"] == "BRSSZ"
    assert "Eurostat" in rota["fonte"]
    assert rota["indice_ultima_posicao"] is None

    pontos = [(p["latitude"], p["longitude"]) for p in rota["pontos"]]
    assert len(pontos) > 20
    assert any(lat < -34 and 15 < lon < 30 for lat, lon in pontos)
    rede = _rede()
    indices = {coordenada: i for i, coordenada in enumerate(rede.coordenadas)}
    for ponto, seguinte in zip(pontos, pontos[1:]):
        assert any(no == indices[seguinte] for no, _ in rede.vizinhos[indices[ponto]])


def test_rota_passa_pelos_pontos_do_ym_movement_em_ordem():
    ais = (2.134, 102.0526)
    estimativa = (-18.27064, 59.03188)

    rota = calcular_rota_maritima("SHEKOU", "SANTOS", pontos_navio=(ais, estimativa))

    assert rota is not None
    assert rota["ancorada_em_ais"]
    pontos = [(p["latitude"], p["longitude"]) for p in rota["pontos"]]
    indice = rota["indice_ultima_posicao"]
    assert 0 < pontos.index(ais) < indice < len(pontos) - 1
    assert pontos[indice] == estimativa
    assert any(lat < -34 and 15 < lon < 30 for lat, lon in pontos[indice:])
    trechos = list(zip(pontos, pontos[1:]))
    assert len({frozenset(trecho) for trecho in trechos}) == len(trechos)


def test_distancia_usa_so_o_trecho_maritimo_ate_o_destino_sem_exigir_origem():
    mapa = {
        "viagem": {"destino": "BRRIO"},
        "posicao": {"latitude": 2.134, "longitude": 102.0526, "atualizada_em_utc": "2026-08-10T12:00:00Z"},
        "posicao_estimada": {
            "latitude": -18.27064, "longitude": 59.03188, "atualizada_em_utc": "2026-08-20T12:00:00Z",
        },
    }
    resultado = rota_maritima.incluir_destino_mapa(mapa, "Santos, Brasil")
    trecho = resultado["trecho_destino"]
    assert resultado["comparacao_destino"]["status"] == "portos_distintos"
    assert trecho["referencia"] == "posicao_estimada"
    # O caminho contorna a África. A distância direta atravessaria o continente.
    assert 5800 < trecho["distancia_mn"] < 6000
    assert 3400 < trecho["percurso_anterior_mn"] < 3600
    assert trecho["inicio_media_utc"] == "2026-08-10T12:00:00Z"
    assert "trecho_destino" not in mapa
    assert "trecho_destino" not in rota_maritima.incluir_destino_mapa(mapa, "Sydney")
    assert rota_maritima.incluir_destino_mapa(mapa, "")["trecho_destino"]["distancia_mn"] < trecho["distancia_mn"]


def test_aproximacao_do_porto_nao_faz_navio_voltar_ao_ultimo_no_da_rede():
    mapa = {"posicao": {"latitude": -23.96, "longitude": -46.3, "atualizada_em_utc": "2026-08-20T12:00:00Z"}}
    trecho = rota_maritima.incluir_destino_mapa(mapa, "BRSSZ")["trecho_destino"]
    assert trecho["referencia"] == "posicao"
    assert 0.59 < trecho["distancia_mn"] < 0.61
    assert "percurso_anterior_mn" not in trecho


def test_portos_ambiguos_ou_invalidos_nao_geram_estimativa():
    assert calcular_rota_maritima("Sydney", "BRSSZ") is None
    assert calcular_rota_maritima("Alexandria", "BRSSZ") is None
    assert calcular_rota_maritima("porto inexistente", "BRSSZ") is None
    assert calcular_rota_maritima("CNSHK", "Shekou") is None
    assert calcular_rota_maritima("Alexandria EG", "BRSSZ") is not None


def test_alias_localizado_e_rota_cruzando_antimeridiano():
    rota = calcular_rota_maritima("Singapura", "Rio de Janeiro")
    assert rota is not None
    assert rota["origem"]["codigo"] == "SGSIN"
    assert rota["destino"]["codigo"] == "BRRIO"

    rota = calcular_rota_maritima("Seattle", "Tokyo")
    assert rota is not None
    pontos = rota["pontos"]
    assert any(abs(a["longitude"] - b["longitude"]) > 180 for a, b in zip(pontos, pontos[1:]))

def test_indice_da_ultima_posicao_quando_coincide_com_nos_dos_portos():
    base = calcular_rota_maritima("SHEKOU", "SANTOS")
    assert base is not None

    for indice_base in (0, -1):
        no = base["pontos"][indice_base]
        posicao = (no["latitude"], no["longitude"])
        rota = calcular_rota_maritima("SHEKOU", "SANTOS", pontos_navio=(posicao,))

        assert rota is not None
        indice = rota["indice_ultima_posicao"]
        assert indice == (0 if indice_base == 0 else len(rota["pontos"]) - 1)
        assert rota["pontos"][indice] == no


def test_indice_preserva_a_passagem_mesmo_se_a_coordenada_reaparecer(monkeypatch):
    origem, via, intermediario, destino = (0.0, 0.0), (0.0, 1.0), (1.0, 0.0), (1.0, 1.0)
    coordenadas = (origem, via, intermediario, via, destino)
    rede = rota_maritima._Rede(
        coordenadas, (),
        ([(1, 1)], [(0, 1), (2, 1)], [(1, 1), (3, 1)], [(2, 1), (4, 1)], [(3, 1)]),
    )
    monkeypatch.setattr(rota_maritima, "_rede", lambda: rede)
    monkeypatch.setattr(
        rota_maritima, "_no_proximo", lambda porto: 0 if porto.codigo == "CNSHK" else 4
    )
    monkeypatch.setattr(
        rota_maritima, "_passagem_navio", lambda ponto: rota_maritima._Passagem(ponto, ((1, 0),))
    )
    monkeypatch.setattr(
        rota_maritima, "_menor_caminho_conectado", rota_maritima._menor_caminho_conectado.__wrapped__
    )

    rota = calcular_rota_maritima("SHEKOU", "SANTOS", pontos_navio=(via,))

    assert rota is not None
    assert [(p["latitude"], p["longitude"]) for p in rota["pontos"]] == list(coordenadas)
    assert rota["indice_ultima_posicao"] == 1
