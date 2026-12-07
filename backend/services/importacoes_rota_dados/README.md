# Bases da rota marítima estimada

## Rede marítima Eurostat SeaRoute / MARNET

- Arquivo originário [marnet.gpkg](https://raw.githubusercontent.com/eurostat/searoute/88a2e568a8e0144d1f5a81c3931a7bc2bcce6901/modules/marnet/src/main/resources/marnet.gpkg), versão fixada no commit do link. SHA-256 do GeoPackage original: ed59e79a37914415f2a7a6adf8f2ec3493525878fa54fbaadbd3532742c737b1.
- Dados Eurostat SeaRoute / MARNET © União Europeia, licenciados sob [EUPL-1.2](EUPL-1.2.txt). A rede é baseada no conjunto Global Shipping Lane Network, World, 2000, do Oak Ridge National Laboratory, enriquecido pelo Eurostat. [Projeto e descrição da rede](https://github.com/eurostat/searoute/blob/88a2e568a8e0144d1f5a81c3931a7bc2bcce6901/README.md).
- A cópia em `rede-eurostat.json.gz` deriva da camada `type`. Contém coordenadas em graus multiplicados por 10.000 e trechos entre vértices consecutivos com peso em milésimos de milha náutica. Pontos que coincidem após arredondamento são unidos. As geometrias da fonte não trazem indicação de sentido de navegação, e os trechos entram na estimativa nos dois sentidos.

## Catálogo de portos

- World Port Index, NGA Publication 150. Cópia pública fornecida pela [camada World Port Index do Departamento de Energia dos EUA](https://arcgis.netl.doe.gov/server/rest/services/Hosted/CCS_EJ_SJ_Data/FeatureServer/17), consultada em 03/12/2026. A publicação do governo federal dos EUA não reivindica direitos autorais sob o Título 17. [Publicação da NGA](https://msi.nga.mil/Publications/WPI).
- O catálogo conserva nome, nome alternativo, código UN/LOCODE, país e coordenadas. Os códigos e nomes aceitam correspondência exata após normalização. Nomes ambíguos não selecionam automaticamente um porto. O catálogo é complementado pelo código SGSIN e pelas coordenadas de Singapura do [UN/LOCODE](https://unlocode.unece.org/directory/locodes/?country=SG).

## Reprodução

Com a versão fixada do GeoPackage e a resposta espacial WPI, rode `python backend/services/importacoes_rota_dados/gerar_dados.py marnet.gpkg wpi-esri.json`. O arquivo de entrada WPI é um JSON com uma chave `rows` que agrega os registros `features` da camada 17. Consulte os campos `main_port_name,alternate_name,unlocode,wpi_cc,wpinumber` com `where=1=1`, `orderByFields=objectid`, `outSR=4326`, paginação por `resultOffset` e retorno da geometria. A geração não é executada no JK instalado.

A linha fica limitada aos trechos existentes entre os nós mais próximos dos portos. As coordenadas dos portos são retornadas separadamente para os marcadores. O limite de aproximação é 50 milhas náuticas, e a linha resulta de uma estimativa por corredores marítimos.
