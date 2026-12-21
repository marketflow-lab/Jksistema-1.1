# Rastreamento de embarques e navios

## Dados basicos

Para rastrear a carga no portal do armador:

- armador;
- tipo da referencia;
- Booking, BL ou numero do container.

Para consultar a posicao AIS do navio pela API:

- IMO com 7 numeros e digito verificador valido; ou
- MMSI com 9 numeros.

Nome do navio, viagem, POL, POD, ETD e ETA sao dados de conferencia e exibicao.
Eles nao substituem IMO/MMSI na identificacao tecnica do navio.

## Balao de rastreamento da carga

Ao clicar em **Rastrear carga**, a tela mostra primeiro os dados cadastrados no
embarque e, para referencias COSCO, consulta a pagina publica oficial em segundo
plano. O retorno disponivel e exibido no proprio balao: situacao do Booking e do
BL, ultimo status, origem, destino, equipamento, ETD, ETA e disponibilidade da
carga no destino.

Quando o retorno publico inclui portos e horarios, o balao tambem desenha uma
linha do tempo com origem, saida do porto, chegada prevista e disponibilidade
da carga. A saida mostra ATD quando a COSCO informa o horario realizado e ETD
quando ha apenas previsao. Marcos sem horario permanecem explicitamente sem
informacao; o desenho nao usa dados de outro embarque.

Essa consulta publica da COSCO nao exige chave, credito ou periodo de teste. Ela
roda somente no aplicativo Electron, em uma sessao de navegador isolada, sem
reutilizar a sessao do Mercado Livre e sem gravar o resultado no cadastro. Como
a pagina pertence ao armador, mudancas de layout, indisponibilidade ou desafios
de acesso podem impedir a leitura automatica. Nesses casos o balao informa a
falha e mantem o botao **Abrir portal oficial**.

Quando uma referencia cadastrada como BL nao e encontrada, o leitor reconhece a
resposta negativa do portal e tenta a mesma referencia como Booking. Se essa
segunda consulta encontrar a carga, o balao informa o tipo usado e o botao do
portal passa a abrir a consulta valida. O cadastro original nao e alterado
automaticamente.

Quando o armador estiver em branco ou não puder ser reconhecido, o botão
**Buscar armador** consulta os portais públicos da COSCO, CMA CGM, HMM e Yang
Ming em sessões isoladas do Electron. Se houver BL cadastrado, ele tem
prioridade nessa busca. O JK envia a referência aos portais após o clique e
mostra o resultado de cada consulta. Só confirma correspondência quando o
portal apresenta a mesma referência junto com dados do embarque. Portais
indisponíveis aparecem separados das respostas sem correspondência.

Quando houver correspondência, **Ver em [armador]** abre o resultado no
navegador do JK. Se mais de um portal encontrar a referência, selecione o
resultado correspondente ao seu embarque. A busca preserva o campo Armador.
A versão web oferece links oficiais para a consulta manual.

## Posicao AIS e mapa

**Atualizar posição AIS** consulta a Datalastic quando a API está configurada.
**Ver mapa AIS** compara os horários dos sinais confirmados pelas fontes
disponíveis e abre o satélite 2D com origem, posição mais recente e destino
enquadrados quando a rota está disponível. O cabeçalho mostra o navio, a rota
cadastrada, o horário do sinal e a fonte. Os detalhes técnicos e as fontes
consultadas podem ser expandidos. No mapa e no globo 3D, cada marcador mostra
o nome do navio e o tempo desde o sinal confirmado ou a estimativa. O tempo
aparece como “há 15 minutos”, “há 5h 29min” ou “há 9 dias, 17h 22min”. Sinais
com mais de 24 horas são destacados e têm um link para conferência no mapa
público. A foto identificada pelo IMO fica no cartão e no detalhe do embarque.

A trilha liga apenas as posições AIS recebidas durante as consultas. O JK
mantém até 40 pontos por navio em memória por até sete dias. O mapa indica
quando há apenas uma posição. O horário da previsão de chegada não participa
da comparação.

Ao consultar o mapa, o JK compara em paralelo os sinais gratuitos do
Shiptrail, da Fintraffic Digitraffic e da Kystverket quando tem o MMSI do
navio. Cada fonte tem sua cobertura. A Fintraffic cobre a Finlândia e o
Báltico próximo. A Kystverket cobre as águas da Noruega e as zonas indicadas
em sua licença. O sinal mais recente com identidade, coordenadas e horário
verificáveis é o que vale para a regra das 48 horas. Em **Fontes gratuitas
consultadas**, o painel mostra a hora de cada sinal que conseguiu validar.

Com um sinal gratuito de até 48 horas, o mapa usa esse ponto e preserva os
créditos do Wingo. Com o sinal gratuito mais recente há mais de 48 horas,
pode consultar o Wingo se houver chave. Sem sinal gratuito válido, o JK
também preserva os créditos. A Datalastic, quando configurada, pode ajudar
a identificar o MMSI ou fornecer uma posição confirmada de contingência.

Dados da Fintraffic / digitraffic.fi sob CC BY 4.0. Dados públicos da
Kystverket sob a licença norueguesa para dados governamentais abertos
(NLOD). O painel atribui cada posição à fonte consultada.

Uma estimativa mais recente do Wingo aparece no mapa com o raio informado,
ao lado do último ponto confirmado. As estimativas ficam fora da trilha AIS.
Se nenhuma fonte confirmar posição e horário, o JK oferece a consulta
pública do navio. A consulta envia apenas o identificador do navio.

## Rota marítima estimada

Ao abrir o mapa de um embarque com origem e destino cadastrados, o JK calcula
um caminho pela rede marítima do Eurostat. Os portos são identificados pelo nome
ou pelo UN/LOCODE no catálogo World Port Index. O controle **Ver rota
completa** volta ao enquadramento inicial. Quando a posição mais recente
faz parte da rota, o traço verde contínuo indica o percurso estimado até
esse ponto, e o lilás tracejado indica o restante estimado. O azul pontilhado
liga os sinais AIS registrados.

A linha da rota estimada passa pelas posições AIS disponíveis para o embarque
em ordem de horário e pelo ponto do Wingo quando há uma estimativa mais
recente. Se a data completa da partida estiver cadastrada, o cálculo usa os
pontos a partir desse dia no horário de Brasília. Entre os pontos, o percurso
é calculado pela rede marítima e pode diferir das escalas do armador. A trilha
AIS mostra apenas posições confirmadas. O cálculo da rota usa a rede local
e os pontos que o rastreamento já retornou.

## Previsão de chegada pela velocidade

O mapa mostra a chegada calculada no horário de Brasília, o tempo restante
no momento da consulta, a distância marítima desde o último ponto e a
velocidade usada. O destino é o porto cadastrado no embarque. Se o campo
estiver vazio, o JK identifica o destino do sinal AIS quando possível e
indica essa origem no título. Um nome preenchido e ambíguo exige correção.

A conta parte do horário da posição mais recente, confirmada ou estimada.
O JK soma a esse horário o tempo de navegação, em horas, obtido ao dividir
as milhas náuticas até o destino pela velocidade em nós. A rede marítima
permite calcular esse trecho mesmo sem porto de origem. A distância inclui
a aproximação entre o fim da rede e o porto.

Quando falta a velocidade do ponto, o JK tenta estimar a média entre as duas
últimas posições da viagem e identifica essa média no painel. Se o navio
estiver parado, faltarem dados ou a hora projetada já tiver passado, o
painel explica o motivo. A projeção considera velocidade constante, sem
escalas ou esperas. A previsão da armadora e a ETA do AIS continuam separadas.

## Programação do embarque e satélite

O painel acima do mapa mostra a próxima escala publicada e a previsão da
armadora quando disponíveis. A Yang Ming é consultada pela programação pública
do navio e da viagem. O painel usa a hora local informada no porto. Se a mesma
viagem publicar mais de uma escala no destino cadastrado, o painel identifica
a primeira como tal. No aplicativo desktop, o retorno oficial da COSCO fornece
a previsão disponível para a referência da carga.

O JK guarda a última previsão verificável daquele embarque no cache local da
conta. Quando consulta novamente a mesma viagem e o mesmo destino, o painel
mostra adiantamento ou atraso em relação à previsão anterior. Na primeira
consulta, compara com a data cadastrada no JK quando ela está completa e é
para o mesmo porto. Uma previsão reaproveitada após falha inclui a data da
última consulta.

O aviso de destino compara o porto cadastrado com o porto do sinal AIS
confirmado. Quando somente o destino AIS está disponível para indicar a
próxima escala, o painel identifica a fonte. A divergência pode representar
uma escala intermediária.

O mapa abre com o mosaico Sentinel-2 de 2016 da EOX. **Satélite** alterna
entre o mosaico e o mapa de ruas. Se as imagens estiverem indisponíveis,
o mapa usa o OpenStreetMap. [Condições da camada EOX](https://cloudless.eox.at/documentation/faq)

**Globo 3D** mostra as mesmas posições e rotas sobre uma esfera que pode ser
girada e aproximada. O globo começa centrado na posição mais recente. A
textura de visão global é solicitada apenas ao abrir esse modo. **Voltar
ao mapa 2D** recupera o enquadramento e a camada anteriores.

## Configuracao da API

O backend usa o endpoint `GET /api/v0/vessel` da Datalastic e envia a credencial
somente pelo header `x-api-key`. Configure no `.env` carregado pelo backend:

```dotenv
JK_DATALASTIC_API_KEY=sua_chave_aqui
```

Opcoes:

```dotenv
JK_DATALASTIC_TIMEOUT_SECONDS=8
JK_DATALASTIC_CACHE_TTL_SECONDS=300
```

- O timeout aceito pelo sistema fica entre 2 e 30 segundos.
- O cache aceito fica entre 30 e 3600 segundos e reduz consultas repetidas e
  consumo de creditos.
- A chave nao deve ser colocada no HTML, localStorage ou repositorio.

Para incluir o Wingo Marine no mapa, configure `JK_WINGO_MARINE_API_KEY` no
backend. A consulta usa a API oficial e consome um crédito por chamada
externa. O JK reutiliza o resultado da API na mesma janela de um minuto.
A chave é opcional. O mapa faz a consulta padrão, sem solicitar
a verificação paga por satélite.

Sem chave da Datalastic, a consulta de **Atualizar posição AIS** retorna o
código `api_nao_configurada` e oferece a consulta pública.

## Endpoint interno

```text
GET /api/importacoes/rastreamento/navio?imo=9996678
GET /api/importacoes/rastreamento/navio?mmsi=249369000
GET /api/importacoes/rastreamento/navio?imo=9660011&mmsi=636026610&mapa=1&porto_destino=SANTOS
GET /api/importacoes/rastreamento/rota?origem=CNSHK&destino=BRSSZ
GET /api/importacoes/rastreamento/programacao-yang-ming?imo=9660011&navio=YM%20MOVEMENT&origem=CNSHK&destino=BRSSZ
```

No backend real, a rota reutiliza a dependencia de autenticacao do JK Sistema.
A resposta normalizada contem identificadores, coordenadas, velocidade, curso,
estado de navegacao, horario do ultimo sinal, destino e ETA informados pelo AIS.

No modo `mapa=1`, `posicao` contém o ponto confirmado selecionado e
`trajeto` lista os pontos confirmados em ordem de horário. Quando houver
uma estimativa mais recente, `posicao_estimada` inclui a fonte, a hora,
as coordenadas, `raio_metros` e, quando disponíveis, `velocidade_nos` e
`status_navegacao`. Quando `porto_destino` é enviado no modo
mapa, `comparacao_destino` inclui os portos identificados e um estado entre
`mesmo_porto`, `portos_distintos` e `indeterminado`.

No modo mapa, `porto_destino=` permite usar o destino AIS. Se o parâmetro
for omitido, o retorno mantém o formato anterior. Com porto identificado
e caminho disponível, `trecho_destino` traz `referencia` (`posicao` ou
`posicao_estimada`) e `distancia_mn`. Para o cálculo da média, também pode
trazer `inicio_media_utc` e `percurso_anterior_mn`.

A programação da Yang Ming usa a mesma autenticação do JK. O retorno
`programacao` contém a fonte, o horário da consulta e, quando encontrados,
`proxima_escala` e `previsao` para o navio e a viagem consultados.

A rota marítima usa a mesma autenticação e devolve origem, destino, pontos
do caminho estimado e fonte. O parâmetro opcional `via` aceita até
41 ocorrências em ordem de passagem, cada uma no formato `latitude,longitude`.
O campo `ancorada_em_ais` indica se a rota passa pelos pontos enviados.
O campo `indice_ultima_posicao` marca o último `via` na lista `pontos`,
a partir de zero. Quando a rota vem sem pontos de passagem, o índice é nulo.
Quando um porto é desconhecido, ambíguo ou não tem caminho na rede, a
resposta contém `{"rota": null}`.
