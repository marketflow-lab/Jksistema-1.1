# Custo de importação por NCM

Em **Simulador → Importação por NCM**, preencha um lote ou abra um XLSX no modelo UAI 53. **Revisar NCM** mostra as alíquotas, a origem e os pontos que exigem conferência. Um ajuste vale para todos os itens daquele NCM na simulação. **Calcular por NCM** apresenta o custo bruto, antes de créditos. Selecione o SKU para conferir a memória de cálculo.

**Salvar cenário** baixa os parâmetros, itens, ajustes manuais e referências em JSON. Ao reabrir o arquivo, o JK consulta novamente as tarifas automáticas. Os cálculos e as consultas de tarifas aceitam a permissão Simulador ou Importações. O envio de XLSX exige Simulador. O cálculo não grava preços, tributos ou arquivos no cadastro do cliente.

## Direto no pedido

Em **Importações → Pedidos**, abra uma lista em dólar e clique em **Simular por NCM**. A coluna **Custo por NCM / un.** mostra o custo de cada produto. Clique no valor para abrir o detalhamento. Use **Ajustar simulação** para completar dados e escolher outro cenário. Os parâmetros se aplicam somente à prévia. Ao alterar o pedido, refaça o cálculo.

O simulador aproveita o preço integral dos produtos com quantidade positiva, a cubagem e as despesas do resumo. Completa NCM e MVA disponíveis na base fiscal da mesma loja e do mesmo pedido. Usa o câmbio da compra ou, na ausência dele, a cotação do dia. Se houver câmbio fiscal no pedido, ele entra separadamente. **Usar dados da lista** descarta os ajustes temporários e carrega de novo os dados do pedido.

O frete em dólar informado no pedido tem prioridade. Na ausência dele, o simulador usa o valor por m³ preenchido na lista e a cubagem conhecida. O frete automático por SKU pode repetir o valor da mercadoria rateado pelo volume e fica fora do cálculo. Sem uma fonte de frete, a prévia fica parcial. Ao informar o frete fiscal, o simulador sugere o frete em reais, o seguro e as demais despesas. Valores editados manualmente prevalecem. Confira o ICMS sugerido antes de adotar o custo. A ST e o segundo pagamento começam desativados.

## Importação e comparação

O leitor aceita até 500 SKUs distintos e XLSX de até 5 MB, com os resultados das fórmulas salvos pelo aplicativo de origem. Na aba **Imposto de Importação**, o cabeçalho fica na linha 4 e a linha TOTAL encerra a lista. O leitor confere somas e custos antes de aceitar os valores. Preencha os campos fiscais que faltam e confira os totais dos fretes e da armazenagem, pois a soma dos rateios da planilha pode incluir diferenças de arredondamento.

| Referência | Uso |
| --- | --- |
| A, B, C, D e P | SKU, NCM, quantidade, m³ e valor formal em dólar |
| F, G e H | Fretes internacional e rodoviário e armazenagem, em reais |
| Y2, Z2 e AE2 | Câmbio fiscal, outras despesas e PTAX |
| R3 a W3, X | Totais de controle e soma dos tributos rateados no arquivo |
| Y | Custo unitário sem ST |
| M e Z | ST atribuída ao SKU e custo unitário com ST |
| AF | Custo com ST e pagamento adicional de 100% do formal pela PTAX |

A comparação usa o resultado original da coluna correspondente. Outras combinações mostram apenas a comparação tributária. O valor adicionado pela PTAX representa uma hipótese de desembolso separado. Confira a composição do preço e os pagamentos efetivos para evitar duplicidade. Quando o adicional faz parte do preço da mercadoria, a base fiscal também requer revisão.

## Critérios de cálculo

1. O valor aduaneiro soma mercadoria, frete e seguro em dólar convertidos pelo câmbio fiscal. O custo pago usa a cotação de compra e as despesas em reais. Inclua o seguro pago em **Outras despesas** uma única vez.
2. No modelo proporcional ao valor, II, PIS e Cofins incidem sobre o valor aduaneiro. O IPI incide sobre esse valor acrescido do II. Consulte o [glossário da Receita Federal](https://www4.receita.fazenda.gov.br/simulador/glossario.html).
3. O ICMS é calculado por dentro. Some valor aduaneiro, tributos federais, Siscomex, armazenagem e a parcela aduaneira indicada dentro de outras despesas. Divida pela diferença entre um e a alíquota decimal, depois aplique a alíquota. A operação e o regime determinam a taxa. A referência é o [RICMS de Minas Gerais](https://www.fazenda.mg.gov.br/empresas/legislacao_tributaria/ricms_2023_seco/regulamento2023_1.html).
4. Fretes e armazenagem seguem o volume. Siscomex segue o valor aduaneiro. Seguro e demais despesas seguem o valor da mercadoria. Trata-se de rateio gerencial, inclusive para o AFRMM sem peso líquido por item. Os centavos restantes vão aos maiores restos, com desempate por SKU. Quando falta a cubagem de parte do lote, esses itens ficam sem logística por volume e o resultado fica marcado como parcial.
5. A ST da trading é opcional. É possível informar o valor por SKU ou calcular pela margem de valor agregado (MVA). Quando a alíquota interna supera a interestadual, o fator ajustado é `(1 + MVA original) × (1 − interestadual) / (1 − interna)`, com taxas em frações. A margem ajustada em percentual usa duas casas. A opção de comparação mantém a precisão até o final. A ST é o valor total da operação com a margem aplicado à alíquota interna, menos o imposto próprio, limitado a zero como mínimo. Confira o [Anexo VII do RICMS/MG, arts. 20 e 22](https://www.fazenda.mg.gov.br/empresas/legislacao_tributaria/ricms_2023_seco/anexovii2023_2.html). A aba ProdutosST fornece bases e MVA somente quando SKU, NCM e quantidade identificam uma única linha. Sem MVA, exige-se ST explícita, inclusive zero.

## Referências das tarifas

O recorte de 44 NCM em `backend/services/simulador_tarifas.py` é estático, para revenda em 2026, sem benefícios ou exceções específicas. O II usa a [tabela da Gecex de 10 de dezembro de 2026](https://www.gov.br/mdic/pt-br/assuntos/camex/estrategia-comercial/arquivos-listas/10-12-2026-anexos-i-a-x-resolucao-gecex-272-21.xlsx). O IPI usa a [TIPI da Receita Federal](https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/legislacao/tipi-tabela-de-incidencia-do-imposto-sobre-produtos-industrializados/) consultada na versão de novembro de 2026. Para PIS e Cofins, foram considerados os [Anexos I e II da Lei 10.485](https://www.planalto.gov.br/ccivil_03/leis/2002/l10485.htm) e o [art. 8º da Lei 10.865](https://www.planalto.gov.br/ccivil_03/_ato2004-2006/2004/lei/l10.865compilado.htm), incluindo o adicional de 2026 nos códigos indicados. Confira a vigência na data do registro, a descrição da mercadoria, os Ex, o perfil do importador e a destinação.

Os demais códigos usam o cadastro NCM do cliente ou, na ausência de uma base inicializada, a planilha NCM.xlsx distribuída com o JK. Quando faltam alíquotas, o simulador solicita preenchimento explícito. O modelo cobre tributos proporcionais ao valor. Tratamentos específicos por peso, por unidade ou por regime especial exigem análise própria.
