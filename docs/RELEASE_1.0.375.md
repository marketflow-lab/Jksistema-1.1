# JK Sistema 1.0.375

Atualização pelo canal app-update.

- Pesquisa de Mercado reaproveita links oficiais e categorias por ID. O coletor reutiliza as abas da pesquisa e fecha as que abriu ao terminar.
- Renovação Fixa repete a consulta de participação após uma resposta HTTP 409, dentro do limite de tentativas e do prazo informado pelo serviço.
- Compartilhar consulta a presença das máquinas se a sincronização do Firebase ficar indisponível e informa quando o status está pendente.
- O JK guarda os certificados HTTPS do Windows em uma pasta persistente do perfil para recuperar a conexão após a limpeza de arquivos temporários.
- O primeiro envio de Cadastro de produtos pelo vínculo aceita até 128 MiB. O destinatário pode importar pelo vínculo recebido após conferir a prévia.
