from datetime import datetime, timezone

from backend.services import importacoes_ais_publico


class Resposta:
    status_code = 200

    def __init__(self, dados):
        self.dados = dados

    def json(self):
        return self.dados


def _contato_digitraffic(mmsi, latitude, longitude, instante, *, modo=20):
    return {
        "mmsi": int(mmsi),
        "geometry": {"type": "Point", "coordinates": [longitude, latitude]},
        "properties": {
            "mmsi": int(mmsi), "timestamp": modo, "timestampExternal": instante,
        },
    }


def test_digitraffic_seleciona_horario_do_sinal_do_mmsi_pedido():
    mmsi = "230044550"
    desejado = 1796243360000
    chamadas = []

    def get(url, **opcoes):
        chamadas.append((url, opcoes))
        if url.endswith("/locations"):
            return Resposta({"features": [
                _contato_digitraffic("230044551", 61.0, 26.0, desejado + 2000),
                _contato_digitraffic(mmsi, 62.0, 27.0, desejado + 1000, modo=62),
                _contato_digitraffic(mmsi, 60.0, 25.0, desejado - 1000),
                _contato_digitraffic(mmsi, 60.1, 25.2, desejado),
            ], "dataUpdatedTime": "2026-12-04T00:00:00Z"})
        return Resposta({"mmsi": int(mmsi), "imo": 9660011, "name": "NAVIO TESTE"})

    resultado = importacoes_ais_publico.ler_digitraffic(get, mmsi=mmsi, imo="9660011")

    assert chamadas[0][1]["params"]["mmsi"] == int(mmsi)
    assert chamadas[0][1]["headers"]["Accept-Encoding"] == "gzip"
    assert chamadas[1][0].endswith("/vessels/230044550")
    assert resultado["navio"] == {"imo": "9660011", "mmsi": mmsi, "nome": "NAVIO TESTE"}
    assert resultado["posicao"] == {
        "latitude": 60.1,
        "longitude": 25.2,
        "atualizada_em_utc": datetime.fromtimestamp(desejado / 1000, timezone.utc)
        .isoformat().replace("+00:00", "Z"),
    }


def test_digitraffic_descarta_imo_conflitante():
    mmsi = "230044550"

    def get(url, **_):
        if url.endswith("/locations"):
            return Resposta({"features": [_contato_digitraffic(mmsi, 60.1, 25.2, 1796243360000)]})
        return Resposta({"mmsi": int(mmsi), "imo": 9349863})

    assert importacoes_ais_publico.ler_digitraffic(get, mmsi=mmsi, imo="9660011") is None


def _congelar_relogio(monkeypatch):
    class Relogio(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 12, 3, 9, tzinfo=tz)

    monkeypatch.setattr(importacoes_ais_publico, "datetime", Relogio)


def test_kystverket_consulta_dia_anterior_e_usa_o_horario_da_posicao(monkeypatch):
    _congelar_relogio(monkeypatch)
    chamadas = []

    def post(url, *, json, **_):
        chamadas.append(json)
        if url.endswith("/statinfo/for-mmsis-time"):
            return Resposta({"success": True, "data": []})
        if json["date"].startswith("2026-12-03"):
            return Resposta({
                "mmsi": 259222000,
                "tstampPrev": None,
                "tstampNext": "2026-12-03T09:10:45+00:00",
                "latNext": 55.1,
                "lngNext": 11.1,
            })
        return Resposta({
            "mmsi": 259222000,
            "tstamp": "2026-12-02T23:59:59.999999+00:00",
            "tstampPrev": "2026-12-02T16:09:58+00:00",
            "lngPrev": 10.71613,
            "latPrev": 58.98293,
        })

    resultado = importacoes_ais_publico.ler_kystverket(
        None, mmsi="259222000", imo="9349863", http_post=post
    )

    assert chamadas[:2] == [
        {"mmsi": 259222000, "date": "2026-12-03T09:00:00+00:00"},
        {"mmsi": 259222000, "date": "2026-12-02T23:59:59.999999+00:00"},
    ]
    assert chamadas[2]["mmsiIds"] == [259222000]
    assert resultado["navio"] == {"imo": "", "mmsi": "259222000", "nome": ""}
    assert resultado["posicao"] == {
        "latitude": 58.98293, "longitude": 10.71613, "atualizada_em_utc": "2026-12-02T16:09:58Z",
    }


def test_kystverket_descarta_imo_conflitante(monkeypatch):
    _congelar_relogio(monkeypatch)

    def post(url, **_):
        if url.endswith("/statinfo/for-mmsis-time"):
            return Resposta({
                "success": True, "data": [{"mmsi": 259222000, "imo_num": 9349863}],
            })
        return Resposta({
            "mmsi": 259222000, "tstampPrev": "2026-12-03T08:54:02",
            "lngPrev": 10.71613, "latPrev": 58.98293,
        })

    assert importacoes_ais_publico.ler_kystverket(
        None, mmsi="259222000", imo="9660011", http_post=post
    ) is None
