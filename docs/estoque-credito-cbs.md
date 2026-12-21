# Crédito CBS sobre o estoque de encerramento de 2026

## Fontes e critérios fiscais

O art. 381 exige que a empresa esteja no regime regular da CBS e que o bem em estoque se enquadre em uma das três hipóteses legais. O regime cumulativo de PIS/Cofins anterior permite simular o inciso I para aquisições sem crédito em razão desse regime. Os casos específicos de substituição tributária e monofasia são os do inciso II. O inciso III alcança apenas a parcela sujeita à vedação parcial prevista na legislação. Os arts. 382 e 383 tratam da preferência de compensação e do prazo de utilização. [Lei Complementar 214/2025, arts. 381 a 383](https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214compilado.htm#art381)

A simulação exclui aquisições com alíquota zero, isenção, suspensão ou sem incidência, inclusive quando o produto tem classificação monofásica. A hipótese do inciso II exige identificar o dispositivo aplicável à aquisição individual. Para o Simples com opção pelo regime regular, a opção satisfaz apenas o requisito do regime da CBS. A passagem pelo Simples em 2026 não equivale ao regime cumulativo exigido pelo inciso I. [Decreto 12.955/2026, arts. 605 a 613](https://www.planalto.gov.br/ccivil_03/_ato2023-2026/2026/decreto/d12955.htm#art605)

A alíquota de 9,25% vale para compra interna. A revenda interna devidamente identificada de mercadoria estrangeira, inclusive por trading brasileira, pode seguir esse cálculo. A nota da trading para quem contratou importação por conta e ordem acompanha a mercadoria e não comprova uma revenda interna. Para a importação direta, a estimativa usa somente o PIS/Cofins-Importação efetivamente pagos e atribuíveis às unidades inventariadas, excluindo o adicional da Cofins-Importação. [IN RFB 1.861/2018, arts. 7º e 8º](https://normas.receita.fazenda.gov.br/sijut2consulta/link.action?idAto=97727)

O inventário deve refletir os bens próprios no encerramento de 31/12/2026 e seu custo fiscal segundo as regras do IRPJ. A memória final precisa sustentar o custo, a titularidade, as aquisições, as exclusões e a origem das unidades. A orientação da Receita prevê a escrituração no F150 da EFD-Contribuições até 30/06/2027 e a utilização em 12 parcelas mensais sucessivas a partir do período seguinte ao da apropriação, exclusivamente contra CBS. Aplicam-se os ajustes de devoluções posteriores. [Nota Técnica EFD-Contribuições 013/2026](https://www.gov.br/sped/pt-br/assuntos/escrituracoes-digitais/efd-contribuicoes/documentos-tecnicos/nota-tecnica-013_2026-alteracoes-efd-contribuicoes-para-rtc-2027.pdf/@@display-file/file)

## Como iniciar a consulta

Abra **Estoque → Crédito CBS — Estoque 2026**, selecione a empresa e clique em **Iniciar consulta**. A empresa e o CNPJ são identificados pela conexão do Bling. Se o Bling recusar o acesso aos dados cadastrais, o JK confere o CNPJ do emitente de uma NF-e própria autorizada com o da conta de Mercado Livre da mesma loja. A busca de notas começa em 01/01/2024 e vai até a data da consulta, limitada a 31/12/2026. Altere o período nas opções da consulta se precisar procurar uma compra mais antiga. A API do Bling filtra pela emissão. O JK ordena as entradas pela data de operação registrada, quando disponível. [Referência da API Bling](https://developer.bling.com.br/referencia)

Na simulação corrente, o saldo próprio vem dos depósitos próprios do Bling. O saldo Full vem da API do Mercado Livre, nas contas vinculadas à empresa. O saldo Full registrado no Bling fica fora do cálculo. A consulta mostra quando o Full foi verificado e destaca contas ou SKUs pendentes. Se a posição Full estiver incompleta, a estimativa usa somente as quantidades com saldo confirmado e NF-e validada. A quantidade total fica em aberto.

Para o inventário preliminar, use **Baixar modelo JSON** e informe um arquivo com os saldos próprios e no Full por SKU. Registre cada unidade uma única vez. A data de referência deve ser 2026-12-31 e o CNPJ deve corresponder à empresa selecionada. Esse modo é liberado após o encerramento. Mantenha os SKUs como texto para preservar os zeros à esquerda.

```json
{
  "cnpj": "11222333000181",
  "data_referencia": "2026-12-31",
  "fonte": "Arquivo de inventário conferido pela empresa",
  "itens": [
    {
      "sku": "0005",
      "descricao": "Produto do inventário",
      "ncm": "87149990",
      "unidade": "UN",
      "saldo_proprio": "10",
      "saldo_full": "3"
    }
  ]
}
```

O progresso preserva o ponto da pesquisa de NF-e. Se interromper durante a captura do estoque atual, a retomada coleta o estoque desde o início para evitar combinar saldos de posições diferentes. Resultado parcial indica que parte dos valores ainda precisa de documentos, dados fiscais ou conciliação de saldos. O CSV inclui o estado, a fonte, as pendências por SKU e a memória de cálculo dos itens localizados. Para usar o Full do Mercado Livre em uma consulta anterior à mudança de fonte, inicie uma nova consulta.

## Dados usados na estimativa

- Use a simulação dos saldos correntes para projetar valores antes do fechamento. A visão preliminar depende de um inventário identificado como de 31/12/2026. Para a apuração definitiva a contabilidade deve conciliar os valores e documentos por item do inventário.
- O custo de cada SKU usa a aquisição mais recente localizada e validada dentro do período consultado. A estimativa pressupõe que o custo pode ser aplicado ao saldo informado para fins gerenciais. A atribuição fiscal da origem de todas as unidades depende dos documentos de aquisição e do inventário.
- O XML é vinculado por chave e protocolo. A análise exige CNPJ exato do estabelecimento selecionado, identifica o item, conserva zeros do SKU e marca correspondências ambíguas e CFOPs que exigem interpretação. O estado do documento no Bling também deve ser consultado para descartar notas canceladas depois da autorização. A revisão de autenticidade e titularidade pertence ao fechamento fiscal. [Portal Nacional da NF-e](https://www.nfe.fazenda.gov.br/portal/listaConteudo.aspx?tipoConteudo=ndIjl+iEFdE%3D)
- O custo soma mercadoria líquida de desconto, frete, seguro, despesas acessórias e tributos externos ao valor do produto. ICMS próprio, FCP próprio, PIS e Cofins destacados já estão embutidos no valor usual da mercadoria e entram como dedução se recuperáveis. ICMS-ST, FCP-ST, IPI e II são somados e deduzidos quando a política da aquisição os classifica como recuperáveis.
- Quando há diferença entre a unidade cadastrada e a unidade comercial da NF-e, o cálculo usa a unidade tributável do XML se ela coincide com a do estoque. Quando a NF-e não traz a relação necessária, informe quantas unidades de estoque correspondem a uma unidade comercial da aquisição. A quantidade convertida entra no denominador do custo unitário.
- O saldo sem custo não contribui para o valor estimado. A cobertura documental informa quantos SKUs têm XML utilizável dentro da consulta. A parcela mensal mostrada é uma estimativa do crédito dividido por 12. A escrituração pode ter diferenças de arredondamento por contribuição.

## Configuração por empresa e aquisição

Selecione o cenário de Lucro Presumido, Lucro Real, Simples ou Simples com CBS/IBS no regime regular. Lucro Presumido sugere PIS/Cofins cumulativo e Lucro Real sugere não cumulativo. Confirme a incidência efetiva da empresa em 2026 e a opção pela CBS regular. Indique os tributos recuperáveis nas opções fiscais, inclusive se a empresa não recuperar nenhum. Enquanto essa informação estiver em aberto, a consulta pode mostrar uma estimativa de estoque baseada nos valores brutos do XML. A confirmação do crédito pode exigir a escrituração fiscal da empresa.

Use **Baixar modelo de ajustes** e substitua a chave de exemplo pela chave da NF-e seguida de dois-pontos e do número do item. Remova campos do modelo que não se aplicam. Um ajuste pode mapear um código do fornecedor ao `sku_interno`, declarar `unidade_estoque` e `fator_conversao`, ou substituir a lista de `recuperaveis`. Para um enquadramento do inciso II, informe o código do dispositivo em `inciso_ii`. Para a vedação parcial, use `percentual_vedacao_parcial` e indique `credito_anterior_pis_cofins` quando houver.

Nas importações diretas, use `pis_importacao_pago_unidade`, `cofins_importacao_pago_unidade`, `quantidade_importada_comprovada` e `adicional_cofins_excluido`. Registre os valores por unidade do estoque e guarde o comprovante que permite vinculá-los às unidades examinadas. Use `bem_novo` e `destino_elegivel` para registrar a conclusão documentada da revisão desses critérios.

O relatório CSV conserva a referência do XML, os dados tributários da aquisição, a conversão, a composição do custo e a hipótese do cálculo. A etapa seguinte da conciliação pode cruzar o cadastro de participantes e produtos (0150 e 0200), documentos e itens (C100 e C170) e inventário (H005 e H010) da EFD ICMS/IPI com a memória do F150 da EFD-Contribuições.
