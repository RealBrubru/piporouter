# Transição para o PipoRouter

A nova linhagem foi reconstruída em um checkout temporário, sem importar objetos do fork. O fork `RealBrubru/9router` permanece como arquivo integral. A linhagem foi adotada como workspace definitivo em `~/piporouter/source`. A primeira publicação privada foi concluída em 27/11/2026. [Checkpoint publicado](https://github.com/RealBrubru/piporouter/commit/f659bb791802a28f67c87fe37136a332bc6f733f)

## Retomada

- No VS Code Remote SSH, abra a pasta remota `~/piporouter/source` e inicie uma nova sessão do Codex nesse workspace. Confira `git status --short --branch` e `git log -1 --oneline`. O checkout `~/9router/source` é referência preservada. O [mapa de proveniência](PIPOROUTER-PROVENANCE.md) registra o upstream, o checkpoint e os commits reaplicados.
- A etapa 7.1.3 foi homologada no fork. Na linhagem limpa, OAuth Gemini, Antigravity e iFlow e Edge TTS ficam indisponíveis. O Gemini por chave de API é separado. A homologação da instalação do PipoRouter deve usar uma instância nova, sem bancos ativos e com mocks.
- `origin` aponta para o PipoRouter. Use `upstream` e `fork-archive` como referências de leitura em um checkout apartado. Não incorpore seus objetos ou refs à linhagem que será publicada. Confira o conteúdo alcançável antes de qualquer envio autorizado.
- Conserve credenciais, configuração de operação, dados e relatórios privados fora do Git. Consulte o [runbook](RUNBOOK.md) para testes e rollback e [PROJECT.md](PROJECT.md), [DECISIONS.md](DECISIONS.md) e [ROADMAP.md](ROADMAP.md) para decisões, limites e backlogs.

## Histórico, licenças e ativos

O Gitleaks encontrou 93 ocorrências no histórico, agrupadas por igualdade de valor em 18 grupos. Os valores foram comparados em memória. O relatório privado `triagem.md` fica no diretório de auditoria ao lado do checkout. Ele mantém apenas classificação e referências, com os valores ocultos.

| Classe | Ocorrências | Valores distintos | Evidência principal |
| --- | ---: | ---: | --- |
| Fixtures e exemplos | 41 | 11 | Documentação traduzida, exemplos do importador e valores sintéticos em testes. |
| Falsos positivos | 2 | 1 | Um identificador de cabeçalho de recurso Anthropic. |
| Identificadores e valores públicos de aplicações | 24 | 2 | Um ID de cliente OAuth e um valor de cliente nativo publicado no código oficial do Gemini CLI. |
| Credenciais potencialmente reais | 23 | 3 | Uma chave com formato Google Cloud usada como chave Firebase e dois segredos de cliente OAuth embutidos. |
| Procedência sem autorização confirmada | 3 | 1 | O token de cliente compartilhado do Edge TTS também aparece em uma implementação pública. A fonte verificável é comunitária. |

Uma varredura independente de 9.215 blobs alcançáveis confirmou a chave Firebase em dois caminhos históricos e separou um marcador de chave privada de teste. A comparação exata do valor Gemini encontrou correspondência no código oficial do Gemini CLI em `v0.20.0` e na revisão consultada de `main`. Isso estabelece sua origem como valor distribuído no cliente nativo. A permissão de uso do cliente por uma aplicação independente deve ser avaliada separadamente. [Gemini CLI v0.20.0](https://github.com/google-gemini/gemini-cli/tree/v0.20.0) · [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252.html#section-8.5)

### Valores encontrados no checkpoint arquivado

Os cinco valores revisados já estavam em `5ae63d22` e estavam presentes no checkpoint homologado e no rascunho anterior. Nenhum dos cinco ficou restrito ao histórico. Algumas localizações antigas desapareceram, mas o conteúdo é repetido em módulos correntes e, no caso dos segredos OAuth, em fixtures e baselines. A comparação percorreu arquivos locais por igualdade exata, sem testar os valores.

| Grupo | Uso encontrado | Origem e substituição possível |
| --- | --- | --- |
| Windsurf Firebase | Campo `firebaseApiKey` em dois objetos de configuração. O fluxo atual recebe o token Firebase por callback e usa `RegisterUser`. A busca estática encontrou apenas as declarações desse campo. | O código associa o campo ao Windsurf, com titularidade da chave e restrições ainda por confirmar. Um projeto Firebase próprio não é intercambiável com a autenticação do provedor. Remover o campo aparentemente sem uso é a opção a validar com testes de login. [Firebase](https://firebase.google.com/docs/projects/api-keys) |
| Gemini e Gemini CLI | O cliente Google aparece no registry e nas configurações de login, troca e renovação OAuth, além de testes. A chave de API Gemini é outro modo de acesso. | O valor coincide com o cliente oficial Gemini CLI. Uma credencial OAuth própria dependeria de suporte aos endpoints e escopos usados, configuração explícita e nova autenticação. Alternativamente, manter apenas o modo de chave de API na primeira distribuição. |
| Antigravity | O valor integra login OAuth, renovação e caminhos de leitura de uso que compartilham o cliente. | A licença de uso ou a titularidade desse cliente não foi confirmada. Usar cliente próprio somente com suporte do provedor e reautorizar sessões. A outra opção é desabilitar essa integração na primeira versão. |
| iFlow | O valor aparece no OAuth, incluindo troca e renovação com credenciais de cliente. | Titularidade e autorização de distribuição não confirmadas. Usar cliente próprio se houver cadastramento suportado, ou desabilitar o OAuth iFlow na primeira versão. |
| Edge TTS | Token estático enviado na consulta do catálogo de vozes. A síntese Edge obtém um token por outro caminho. | O valor coincide com o cliente comunitário Edge TTS. O uso autorizado por um produto independente não foi estabelecido. A configuração de conta própria exigiria um adaptador para uma API suportada. Para a primeira versão, é possível retirar a listagem Edge ou desabilitar o adaptador inteiro. Os demais adaptadores de áudio ficam separados. [Edge TTS comunitário](https://github.com/rany2/edge-tts) |

A inspeção não demonstrou que qualquer um dos cinco seja exclusivo de uma infraestrutura operada pelo 9Router. O impacto esperado está nas integrações acima. OpenAI direto, Usage e Costs administrativos, Attempt Registry, Reconciliation e Quota Dashboard não dependem dos valores encontrados. Uma eventual substituição deve ser validada com fixtures e regressões nessas rotas. A reconstrução removeu os cinco valores da nova linhagem. Testes de retomada devem preservar os fluxos homologados.

### Avisos e ativos visuais

Os arquivos MIT do [projeto](../../LICENSE) e do [CLI](../../cli/LICENSE) permanecem intactos. Os textos originais de licença e aviso do MiniMax Code e do intermediário minimax-code2api foram adicionados ao [inventário de terceiros](../../THIRD_PARTY_NOTICES.md), com as revisões de origem e a ligação à adaptação incorporada. Antes de distribuir Docker ou npm, verificar que esses textos entram em cada artefato que inclui o cliente.

| Família | Tratamento proposto para a base |
| --- | --- |
| Identidade do produto | Trocar favicons, ícones do manifesto PWA, ícones do tray e imagens próprias do 9Router por arte original do PipoRouter ou alternativa neutra. Preservar referências de arquivo e dimensões necessárias à instalação PWA e às plataformas do tray. Revisar precache, metadados e empacotamento. |
| Ícones de provedores | Verificar a autorização de cada marca que for mantida. Usar nomes, iniciais ou um ícone genérico onde os direitos não estiverem estabelecidos. O [componente ProviderIcon](../../src/shared/components/ProviderIcon.js) já tem fallback em alguns caminhos. Revisar também consumidores diretos de `/providers/` e confirmar que os identificadores de roteamento continuam iguais. |
| Templates e capturas | Os cinco SVGs de template coincidem com o Next.js `v16.1.1`. Incluir os avisos aplicáveis e tratar as marcas separadamente, ou excluir os arquivos dispensáveis da base. Trocar capturas por imagens próprias com dados sintéticos. A faixa dos READMEs é original do PipoRouter. |

[Template Next.js](https://github.com/vercel/next.js/tree/v16.1.1/packages/create-next-app/templates/app/js/public) · [Licença Next.js](https://github.com/vercel/next.js/blob/v16.1.1/license.md) · [Exemplo de condições de marca](https://openai.com/brand/)

## Estratégia de histórico

| Opção | Preservação e segurança | Integração futura |
| --- | --- | --- |
| Importar o histórico integral | Mantém hashes e ligações. Depende de liberação dos objetos antigos, inclusive cópias que desapareceram da árvore corrente. | Mantém o ancestral upstream e o merge convencional. O histórico distribuído ainda inclui todo o material antigo. |
| Sanitizar o histórico integral | Mantém a sequência e metadados dos commits que puderem ser mantidos. Exige revisar todos os objetos e referências distribuídos. Commits reescritos ganham hashes novos, e commits vazios ou assinaturas podem se perder. | Pode sobrar um ancestral seguro anterior às primeiras mudanças. O merge com o upstream pode trazer de volta os objetos retirados e exige revisão. |
| Base limpa com reaplicação seletiva | Mantém o arquivo integral no fork 9Router. O PipoRouter passa a carregar um snapshot revisado e os commits próprios que forem reaplicados. Os hashes mudam. | A nova raiz não tem ancestral comum com o upstream. Buscar mudanças por commit, intervalo de patches ou revisão de arquivos. Manter um mapa de origem para rastrear correções já adotadas. |

**Estratégia aprovada.** A reconstrução partiu de um snapshot revisado de `5ae63d22847e07042e235b40e1d926b65e509013`. Essa é a revisão upstream que antecede exatamente os **25 commits lineares** do fork até `35e43bf1cdd547d9a7a190f749c15d4dc420f5c8`. Ela minimiza a distância dos patches validados. Os cinco valores já existem nessa revisão. Sanitizar credenciais, baselines, ativos e automações antes do primeiro commit, mantendo avisos e atribuições.

A reaplicação por árvore projetada aplicou a mesma sanitização antes de cada commit. O [mapa de proveniência](PIPOROUTER-PROVENANCE.md) registra as correspondências. A adoção e o primeiro envio privado passaram pela revisão de segurança e pela homologação ARM64.

Manter o remote upstream como referência de leitura. Para correções futuras, registrar a revisão de origem e aplicar seletivamente os deltas revisados. Importar o upstream por merge de histórias não relacionadas tornaria o histórico que se quer excluir alcançável. Um checkout separado do upstream pode ajudar a revisar atualizações grandes sem ligar as duas linhagens. A nova raiz já existe no checkout temporário. [Git cherry-pick](https://git-scm.com/docs/git-cherry-pick) · [Git merge](https://git-scm.com/docs/git-merge)

## Consolidação dos ambientes

O PipoRouter `0.1.0-dev` é o único gateway de desenvolvimento em execução. O gateway principal mantém o volume, as credenciais, o relay e o acesso em loopback do ambiente validado. O container anterior permanece parado para rollback. [Runbook](RUNBOOK.md#instância-principal-do-piporouter)

Em 28/11/2026, as homologações do 9Router, os relays antigos e a instalação original foram desligados de forma reversível após verificação de dependências e consumidores. Containers, dados, backups e credenciais aguardam revisão separada para remoção definitiva. O checkout original e o fork remoto preservam a linhagem original. O mapa de commits, os relatórios redigidos e as evidências de homologação permanecem arquivados em área privada.

## Automações e serviços externos

Os workflows executáveis de Docker, GitBook e tray foram removidos da árvore local e continuam acessíveis no histórico. O Dependabot já tem lista de atualizações vazia. A integração Google Analytics foi removida do layout e do manifesto de dependências. O atualizador herdado foi desativado no painel, na API e no CLI. As demais integrações remanescentes precisam de revisão antes de oferecer instalação ou atualização própria.

| Classe | Serviços e referências |
| --- | --- |
| Necessários ao recurso configurado | Endpoints dos provedores de inferência e, com o Collector habilitado, APIs administrativas OpenAI. npm, registries de imagens base e o download da fonte Inter por `next/font` são fontes de dependências para o build atual. |
| Opcionais | Catálogo `models.dev`, Tailscale, provedores de autenticação federada e integrações habilitadas pelo operador. A sincronização de catálogo atual pode ser desligada com `MODEL_CATALOG_SYNC=off`. |
| Específicos do upstream | Referências documentais ao instalador npm de `9router`, imagens Docker do 9Router, changelog e Skills do GitHub upstream, doações em `9router.com`, infraestrutura do Cloudflare Tunnel desativado, download do tray nas releases do 9Router e publicação GitBook para o site original. |

Antes de distribuir binários ou imagens, revisar caminhos de instalação e atualização para evitar instalar artefatos do upstream por engano. Links de atribuição ao projeto original permanecem apropriados.

## Recursos herdados para revisão

| Recurso | Função e dependências | Recomendação |
| --- | --- | --- |
| 9Remote | Link externo e código de promoção para `9remote.cc`. A navegação leva a um serviço separado do gateway. | Link retirado da navegação. Os componentes legados de promoção estão sem consumidor ativo. |
| 9English | Link de navegação para `9english.net`, sem dependência do fluxo de quotas ou do roteamento. | Link retirado da navegação. |
| Tunnel Cloudflare | Publica a instância via `cloudflared` e depende da infraestrutura herdada em `abc-tunnel.us`. | Ativação direta, retomada, download e monitoramento desativados enquanto a infraestrutura depender do upstream. |
| Tailscale | Integração de acesso remoto com configuração e gerenciamento próprios. | Preservar como opção de acesso remoto. |
| Quota Tracker | Consulta limites por conexão e usa adaptadores de consumo. Expõe ações de renovação e agendamento de auto-ping em provedores compatíveis. | Manter o diagnóstico por conexão. Rever auto-pings e ações que consomem quota antes de expô-los como padrão. O Quota Dashboard continua sendo a visão administrativa por organização. |
| Headroom | Integração opcional de compressão com serviço separado. | Manter o suporte sob configuração explícita. O desenvolvimento do PipoRouter usa o Dockerfile e o runbook. O Compose herdado foi removido porque iniciava imagens externas com nomes de containers fixos. |

As revisões de auto-pings e da infraestrutura de acesso externo continuam no backlog.

## Primeira publicação privada

O destino foi [RealBrubru/piporouter](https://github.com/RealBrubru/piporouter). O proprietário confirmou a visibilidade privada e o GitHub Actions desativado. O remoto estava vazio na leitura SSH antes do envio. A única referência publicada foi `refs/heads/master`, em `f659bb791802a28f67c87fe37136a332bc6f733f`. A leitura posterior do remoto confirmou o mesmo hash. [Commit publicado](https://github.com/RealBrubru/piporouter/commit/f659bb791802a28f67c87fe37136a332bc6f733f)

O conteúdo publicado inclui os avisos do código distribuído no repositório e exclui a ancestralidade antiga. Tags, releases, pacotes, imagens e automações próprias seguem para etapas separadas. Revisar dependências e avisos de distribuição antes de publicar artefatos Docker ou npm.

O aceite visual da identidade `0.1.0-dev` concluiu a transição para o PipoRouter como ambiente principal. O próximo incremento funcional é Eligibility Policies. A remoção definitiva dos dados e a revogação das credenciais antigas seguem para aprovação específica.
