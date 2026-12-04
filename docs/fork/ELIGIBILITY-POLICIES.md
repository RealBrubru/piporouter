# Eligibility Policies v1

A política indica quais conexões uma API key local pode usar. A autorização de modelos permanece independente e as duas restrições são aplicadas em conjunto. A elegibilidade não representa saldo, franquia disponível, autorização financeira ou prioridade corporativa.

## Estados e persistência

| Estado | Efeito |
| --- | --- |
| Legada | Preserva o comportamento anterior. O painel informa que as conexões são irrestritas. |
| Irrestrita | O operador autorizou explicitamente a seleção normal de conexões. As restrições de modelos continuam válidas. |
| Restrita | Somente os IDs salvos entram na seleção. Uma lista vazia bloqueia despachos. |
| Inválida ou indisponível | Erro de formato bloqueia o despacho com 403. Falha de leitura bloqueia com 503. |

O SQLite acrescenta a coluna anulável `apiKeys.connectionPolicy` pelo sincronizador de schema existente. Ausência do campo em backups anteriores é importada como estado legado. Backups atuais preservam a política e importam dados malformados em estado inválido. Revisar políticas após uma restauração antiga. Um binário anterior à funcionalidade não interpreta a coluna. A leitura do banco por um binário antigo continua possível, mas esse binário ignora a política. Antes de qualquer rollback desse tipo, isole todo o tráfego de inferência, inclusive clientes locais, relay e credenciais alternativas. Mantenha o isolamento durante a validação. Só restabeleça o tráfego depois de retornar a um binário que aplique a política ou de retirar de circulação as chaves protegidas e revisar as permissões dos clientes.

O Endpoint & Key cria chaves com restrição vazia por padrão. O operador pode escolher explicitamente o modo irrestrito. Clientes administrativos legados que criam chaves sem o campo preservam seu contrato. O seletor e a edição exigem sessão de administrador local. O seletor recebe metadados e IDs de conexões. Ele indica conexões removidas, inativas ou fora do recorte. A edição devolve a política, sem devolver credenciais.

## Cobertura de chaves restritas

| Caminho | Resultado |
| --- | --- |
| OpenAI Chat Completions de texto por conexão OpenAI API key | Permitido somente com modelo autorizado e conexão ativa elegível. Compatível com JSON, SSE e fallback entre conexões elegíveis. |
| Aliases para o chat direto | O modelo efetivamente resolvido deve passar pela restrição de modelo. Aliases para outros provedores ou combos são recusados. |
| GET /v1/models | Usa catálogo local das conexões elegíveis. Exclui combos e descoberta dinâmica. Sem contas elegíveis, retorna lista vazia. |
| Combos, System One, Fusion, judge, adaptadores de capacidade, mídia, Responses, Messages, Gemini, embeddings, busca e outras rotas | Bloqueados no ingresso para chaves com restrição de conexões. |

O gateway resolve a chave apresentada e captura a lista de IDs para a requisição. A seleção filtra antes da ordenação, da avaliação de bloqueios e da resolução de proxy da conexão. O fallback usa o mesmo conjunto de IDs e volta a conferir as conexões ativas. Uma edição passa a valer na requisição seguinte. Alterações administrativas, inclusive desativação da chave ou retirada de um ID permitido, não cancelam automaticamente uma requisição em andamento. Seus fallbacks usam o snapshot inicial da política e ainda verificam se as conexões continuam ativas. Headroom e PXPIPE ficam fora desse fluxo restrito.

A política se aplica à chave local apresentada. Se a requisição apresenta uma chave restrita, a política continua obrigatória mesmo quando Require API Key está desativado ou quando há uma credencial CLI na mesma requisição. Sem chave local, o modo local com Require API Key desativado e os canais administrativos legados podem operar fora da política. A rota remota System One exige a mesma autenticação de ingresso das outras rotas de inferência. Para segregar clientes, exija API key e login administrativo, mantenha o token CLI sob controle do operador e evite acesso direto de clientes não confiáveis à interface local. Recursos corporativos precisam de controles de franquia, prioridade e cobrança antes do uso real. A ampliação futura inclui combos, Responses API, Messages API, GitHub Copilot, Codex, outros provedores, inferências auxiliares e demais modalidades. Cada caminho continua bloqueado para chaves restritas até ter cobertura validada.


## Validação

A seleção offline passou com 210 testes em 12 arquivos, incluindo SQLite temporário, mocks de segurança, catálogo e credenciais efetivamente selecionadas no transporte OpenAI simulado. Foram exercitados JSON, SSE, fallback e rejeição sem despacho. A prévia ARM64 validou a edição e persistência no Chromium, nos dois temas, e o bloqueio de rotas após as reescritas reais do Next.js. A suíte offline também cobre saída de áudio, configuração Require API Key, credencial alternativa, restauração de política inválida e autenticação no ingresso de System One.

A imagem `piporouter:dev-3000eea2` foi instalada no ambiente principal após o aceite visual e aprovada no escopo sintético. O healthcheck passou pelo relay restrito a loopback. No volume principal, a verificação confirmou a nova coluna, a integridade do SQLite, as chaves estrangeiras e a preservação dos registros das 20 tabelas comparadas. No volume sintético, foram validados o catálogo legado, o padrão restritivo do editor e sua gravação com lista vazia, a atualização para uma conexão permitida, a persistência após reinício e o retorno ao modo irrestrito. A API recusou chaves de inferência como autorização administrativa. As respostas do seletor e da edição ficaram restritas aos campos esperados. Responses, Messages, embeddings e System One recusaram a chave restrita. O volume de teste foi removido. Nenhuma conexão ou chave de teste foi criada no volume principal.
