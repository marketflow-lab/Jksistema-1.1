"""Converte o GeoPackage do Eurostat e a resposta WPI do DOE nas bases do JK."""

from __future__ import annotations

import gzip
import json
import math
import re
import sqlite3
import struct
import sys
from pathlib import Path

DESTINO = Path(__file__).parent


def _linha(geometria: bytes) -> list[tuple[int, int]]:
    tamanho_envelope = (0, 32, 48, 48, 64)[(geometria[3] >> 1) & 7]
    inicio_wkb = 8 + tamanho_envelope
    ordem = "<" if geometria[inicio_wkb] else ">"
    tipo, tamanho = struct.unpack_from(ordem + "II", geometria, inicio_wkb + 1)
    if tipo != 2 or len(geometria) != inicio_wkb + 9 + tamanho * 16:
        raise ValueError("Esperava segmento LineString 2D no GeoPackage Eurostat.")
    coordenadas = struct.iter_unpack(ordem + "dd", geometria[inicio_wkb + 9:])
    return [(round(lat * 10_000), (round(lon * 10_000) + 1_800_000) % 3_600_000 - 1_800_000)
            for lon, lat in coordenadas]


def _peso(a: tuple[int, int], b: tuple[int, int]) -> int:
    lat_a, lon_a, lat_b, lon_b = [math.radians(x / 10_000) for x in (*a, *b)]
    angulo = (math.sin((lat_b - lat_a) / 2) ** 2
              + math.cos(lat_a) * math.cos(lat_b) * math.sin((lon_b - lon_a) / 2) ** 2)
    return max(1, round(6_880_130 * math.asin(min(1, math.sqrt(angulo)))))


def gerar_rede(arquivo: Path) -> None:
    indices: dict[tuple[int, int], int] = {}
    trechos: set[tuple[int, int, int]] = set()
    with sqlite3.connect(arquivo.resolve().as_uri() + "?mode=ro", uri=True) as banco:
        for (geometria,) in banco.execute('SELECT geometry FROM "type" ORDER BY fid'):
            pontos = _linha(geometria)
            for a, b in zip(pontos, pontos[1:]):
                if a == b:
                    continue
                origem = indices.setdefault(a, len(indices))
                destino = indices.setdefault(b, len(indices))
                menor, maior = sorted((origem, destino))
                trechos.add((menor, maior, _peso(a, b)))

    dados = {"nos": list(indices), "trechos": sorted(trechos)}
    bruto = json.dumps(dados, separators=(",", ":")).encode()
    (DESTINO / "rede-eurostat.json.gz").write_bytes(gzip.compress(bruto, mtime=0))
    print(len(indices), "nós e", len(trechos), "trechos na rede marítima.")


def gerar_portos(arquivo: Path) -> None:
    dados = json.loads(arquivo.read_text(encoding="utf-8"))
    registros = set()
    for item in dados["rows"]:
        atributos, geometria = item["attributes"], item["geometry"]
        nome = (atributos["main_port_name"] or "").strip()
        codigo = re.sub(r"\s", "", atributos["unlocode"] or "").upper()
        if not nome or not re.fullmatch(r"[A-Z]{2}[A-Z0-9]{3}", codigo):
            continue
        if not (-90 <= geometria["y"] <= 90 and -180 <= geometria["x"] <= 180):
            continue
        alternativo = (atributos["alternate_name"] or "").strip()
        pais = (atributos["wpi_cc"] or "").strip()
        registros.add((nome, alternativo, codigo, pais, round(geometria["y"], 6), round(geometria["x"], 6)))
    with (DESTINO / "portos-wpi.json").open("w", encoding="utf-8", newline="\n") as arquivo_saida:
        arquivo_saida.write("[\n")
        arquivo_saida.write(",\n".join(json.dumps(item, ensure_ascii=False) for item in sorted(registros)))
        arquivo_saida.write("\n]\n")
    print(len(registros), "locais com coordenadas e UN/LOCODE no catálogo de portos.")


if __name__ == "__main__":
    gerar_rede(Path(sys.argv[1]))
    gerar_portos(Path(sys.argv[2]))
