# Roadmap

Ordem aprovada para o início do fork. O proprietário pode revisar as prioridades conforme surgirem novas evidências.

| Etapa | Situação | Entrega |
| --- | --- | --- |
| 0. Infraestrutura inicial | Concluída | Instalação experimental e checkout separado dos dados e das credenciais |
| 1. Diagnóstico técnico inicial | Concluída | Fluxo de chat e achados registrados em [BUGS.md](BUGS.md), com escopo de validação por evidência |
| 2. Documentação e organização | Concluída | Onboarding, instruções de desenvolvimento e fluxo de branches |
| 3. Contrato JSON/SSE e botão Test | Homologada com OpenAI API | 120 testes aprovados em 11 arquivos, incluindo 14 novos cenários. JSON, SSE e botão Test passaram com upstream simulado e com `gpt-6-luna`. |
| 4. Contabilização, persistência e custo | Homologada com OpenAI API | Uso, raciocínio e custo teórico conferidos. A coleta administrativa confirmou consumo incentivado e coincidiu com os totais locais no escopo testado. Faturamento definitivo segue pendente. |
| 5. Imagem Docker ARM64 | Homologação inicial concluída | Validação sintética e validação real dos cenários com `gpt-6-luna` na imagem `dev-7afe9d48`. Outros provedores e clientes CLI reais seguem pendentes. |
| 6. Eligibility Policies | v1 homologada e aprovada no escopo sintético | Restringir conexões por chave e aplicação em retries, combos e fallbacks. Definir políticas para usar apenas a franquia de assinatura quando o provedor permitir. [Escopo e verificação](ELIGIBILITY-POLICIES.md#validação) |
| 7. Smart Budget & Quota Management | Planejada | Quota Manager, Budget Manager, Smart Router e Cost & Savings Dashboard. Adotar inicialmente orçamento diário adaptativo para recursos mensais, com opções configuráveis. |
| 8. Expansão de provedores e contas | Planejada | Configurar conexões autorizadas e validar elegibilidade e fallback com Codex, GitHub Copilot, OpenRouter, outros provedores e clientes CLI. |
| 9. Hermes | Planejada | Integrar e validar com credenciais e política próprias |

O detalhamento da homologação está no [runbook](RUNBOOK.md#homologação-inicial-com-openai-api). A etapa 7 amplia o Daily Token Budget. A investigação de fontes da OpenAI pode começar em paralelo à especificação de elegibilidade. A proteção preventiva depende da conciliação das fontes e da aplicação da elegibilidade em todos os caminhos de roteamento. [Decisões de orçamento e elegibilidade](DECISIONS.md#smart-budget--quota-management)

## Incrementos do Quota Manager

| Etapa | Entrega | Situação |
| --- | --- | --- |
| 7.1.1 — Quota Collector | Coleta passiva por organização, com SQLite e API interna de leitura | Homologação real (7.1.1e) concluída em ARM64 com OpenAI Usage e Costs. Retomada após reinício e renovação diária UTC validadas. [Verificação retrospectiva](QUOTA-COLLECTOR.md#renovação-utc-homologada-retrospectivamente) |
| 7.1.2a — Investigação | Inventariar o consumo local e remoto e definir a estratégia de conciliação | Concluída e aprovada. |
| 7.1.2b — Cálculo passivo | Motor puro, saldo indicativo corrente ou histórico, qualidade da observação e avaliação pelo conhecimento disponível | Aprovado e consolidado localmente. [Contrato](QUOTA-RECONCILIATION.md) |
| 7.1.2b+ — Reconciliation Read Service | Adaptar a leitura dos snapshots dimensionais e do histórico local, com cobertura e proveniência explícitas | Aprovado e consolidado localmente. [Serviço de leitura](QUOTA-RECONCILIATION.md#serviço-interno-de-leitura) |
| 7.1.2b++ — API administrativa de conciliação | Expor diagnósticos de conciliação por organização e grupo, com sessão administrativa e leitura local | Aprovada e consolidada localmente. [Contrato da API](QUOTA-RECONCILIATION.md#api-administrativa-de-conciliação) |
| 7.1.2c1 — Especificação do Attempt Registry | Inventariar os despachos e definir identidade, estados e cobertura | Concluída e aprovada. |
| 7.1.2c2 — Migration, repositório e estados | Persistir tentativas, eventos e épocas de cobertura | Concluída e aprovada. [Attempt Registry](ATTEMPT-REGISTRY.md) |
| 7.1.2c3a — Piloto OpenAI direto | Instrumentar o primeiro envio do Chat Completions, JSON e SSE | Concluída e aprovada. [Escopo do piloto](ATTEMPT-REGISTRY.md#piloto-openai-direto) |
| 7.1.2c3b — Retries e reenvios | Registrar causalidade nos retries do executor, fallbacks de conexão, reenvios após refresh e replays explícitos do transporte piloto | Concluída e aprovada. [Matriz de cobertura](ATTEMPT-REGISTRY.md#piloto-openai-direto) |
| 7.1.2c3c — Recuperação e cobertura | Validar recuperação após crash, cobertura por caminho e desempenho sob concorrência | Aprovada no escopo de processos isolados e transporte simulado. [Benchmark](ATTEMPT-REGISTRY-BENCHMARK.md) |
| 7.1.2c3c+ — Profiling do Attempt Registry | Medir composição das transações e identificar candidatos de otimização | Concluída e aprovada. [Resultados e alternativas](ATTEMPT-REGISTRY-PROFILING.md) |
| 7.1.2c3c++ — Evidence-driven Optimization | Avaliar releituras e agrupar transações na mesma fronteira semântica | Concluída com a configuração C, agrupamento de modelo e uso com releitura comum. `RETURNING` preservado como checkpoint experimental. [Comparação](ATTEMPT-REGISTRY-PROFILING.md#comparação-do-agrupamento-semântico) |
| 7.1.2c4 — Registry na conciliação | Adaptar evidências locais e lacunas ao serviço de leitura e à API administrativa | Concluída e aprovada. [Contrato](QUOTA-RECONCILIATION.md#evidência-local-do-attempt-registry) |
| 7.1.2d — Homologação integrada | Validar Collector, Registry e Reconciliation na imagem do fork | Concluída no escopo sintético ARM64 e no piloto real OpenAI direto, com uma chamada JSON e uma SSE. [Resultados](RUNBOOK.md#homologação-integrada-do-quota-manager) |
| Conciliação fina | Avaliar buckets de minuto, revisões, chaves compartilhadas e virada em observação | Backlog. Coleta por minuto depende de homologação autorizada. |
| 7.1.3 — Quota Dashboard | Acompanhar franquias, configurar grupos e mostrar origem, cobertura e atualidade | Homologada no escopo de leitura, com dados sintéticos e dados reais já coletados. Modo escuro aprovado. A configuração administrativa pela interface é uma evolução de usabilidade da v1. [Aceite e verificações](RUNBOOK.md#homologação-do-quota-dashboard-v1) |
| 7.1.4 — Quota Enforcement | Núcleo de reservas e piloto de transporte simulado | Homologação ARM64 aprovada no escopo sintético. Quota Only real continua bloqueado até haver evidência operacional e cobertura de credenciais. [Aceite e rollback](QUOTA-ENFORCEMENT.md#aceite-da-homologação-arm64) |
| 7.1.5 — Quota Guard v1 | Gerenciar franquias de forma estimativa, aceitando o risco residual de modo explícito | Próximo incremento funcional, antes de Budget Manager e Smart Router. Pode avançar em paralelo à validação necessária para Quota Only real. [Proposta de implementação](QUOTA-ENFORCEMENT.md#quota-guard-v1) |
| 7.1.5a — Cálculo e diagnóstico | Motor puro para conciliação estimativa e teto exclusivamente local | Aprovado e consolidado localmente. [Contrato do motor](QUOTA-GUARD.md) |
| 7.1.5b — Reservas e transporte simulado | Usar o livro compartilhado, persistir consentimento e testar o despacho de uso único | Aprovado no piloto sintético. Ativação real continua pendente. [Contrato operacional](QUOTA-GUARD.md#piloto-transacional-715b) |
| 7.1.5c — Identidade e leitura operacional | Proteger credenciais gerenciadas e ler dados persistidos na transação da reserva | Aprovado no escopo sintético. Rotação protegida e despacho real seguem pendentes. [Contrato e limites](QUOTA-GUARD.md#identidade-de-credencial-e-leitura-operacional-715c) |
| 7.1.5d — Candidata nativa e cobertura prospectiva | Estimar o corpo final e validar o transporte e a admissão em loopback | Candidata nativa validada em loopback. Quota Only real segue bloqueado pelos requisitos estritos. [Procedimento e limites](QUOTA-GUARD.md#candidata-nativa-e-cobertura-prospectiva-715d) |
| 7.1.5e — Admissão isolada e credencial inicial | Preparar piloto pessoal, uma conexão, um modelo e teto local | Controlador e listener isolado validados com dados sintéticos. Piloto HTTPS depende de autorização e provisionamento pessoal. Rotação protegida, retomada automática, múltiplos proprietários e modalidades adicionais permanecem no backlog. [Homologação futura](RUNBOOK.md#piloto-pessoal-isolado-do-quota-guard) |
| 7.1.5f — Administração e candidata v1 | Configurar modalidades, política e aceite no Quota Dashboard e preparar piloto pessoal | Administração e diagnóstico separados de admissão e despacho. A primeira chamada real foi aceita no escopo do piloto isolado. [Pilot #001](QUOTA-GUARD-REAL-PILOT.md) · [Interface](QUOTA-GUARD.md#administração-no-quota-dashboard-715f) |
| 7.2a — Budget Manager calculation | Exact USD accounting for Fixed Daily, Adaptive Daily and Monthly Only | Pure calculation and diagnostics. [Contract and next increment](BUDGET-MANAGER.md) |
| 7.2b — Monetary reservations | Persist budget policies, daily openings and one atomic commitment across both limits | Local SQLite repository and offline verification. Transport, operational coverage and provider billing reconciliation remain planned. [Reservation contract](BUDGET-MANAGER.md#monetary-reservations-72b) |
| 7.2c — Simulated monetary submission | Reuse the protected OpenAI lifecycle with versioned opt-in, final-request pricing and atomic reservations | Direct JSON simulation only. Administrative UI, live transport, broader coverage and billing reconciliation remain planned. [Simulated submission](BUDGET-MANAGER.md#simulated-openai-submission-72c) |
| 7.2d — Budget Manager administration | Configure USD policies, tariffs, assignments and explicit risk acceptance in Budgets | Local administrative API and dashboard. Protected transport remains simulated. [Dashboard and homologation](BUDGET-MANAGER.md#administrative-dashboard-72d) |
| 7.3a — Smart Router planning | Filter and rank direct OpenAI candidates with explicit permissions and deterministic diagnostics | Pure local planner with synthetic fixtures. [Planning contract](SMART-ROUTER.md) |
| 7.3b — Smart Router snapshot adapter | Read local eligibility, availability and revision-bound financial estimates for direct OpenAI JSON | Internal read-only simulation input. [Adapter and administrative proposal](SMART-ROUTER.md#73b-read-only-snapshot-adapter) |
| 7.3c — Smart Router administration | Save route preferences and review local simulations in the dashboard | Planning only. [Administrative contract](SMART-ROUTER.md#73c-administrative-simulation) |
| Resource Economics — read foundation | Explain independent access, consumption, financial exposure and valuation facts | OpenAI direct, in Smart Router administrative simulation. [Evidence contract](RESOURCE-ECONOMICS.md) |
| Smart Router Execution v1 | Reuse the native Quota Guard admission, reserve and single-send pipeline | Real isolated pilot approved after synthetic validation. [Pilot evidence](PROTECTED-EXECUTION-PILOTS.md) [Execution contract](SMART-ROUTER-EXECUTION.md) |
| Smart Router Cold Start & Availability Management — initial policy | Allow an explicit opt-in for connections with no prior observations | Strict by default, with local administrative diagnostics and barrier revalidation. [Policy contract](SMART-ROUTER.md#cold-start-and-availability) |
| Smart Router Multi-Connection Execution | Route across independently admitted OpenAI Quota Guard scopes and replan after certified no-send | Isolated multi-connection mode with loopback validation. Shared organizations and post-barrier fallback stay out of scope. [Execution contract](SMART-ROUTER-EXECUTION.md#multi-connection-execution-and-controlled-fallback) |
| Budget Manager Execution v1 | Reuse monetary reservations and the native OpenAI single-send barrier in an isolated listener | Separate versioned live consent. Loopback validation only, with no cross-mode fallback. [Execution contract](BUDGET-MANAGER-EXECUTION.md) |
| First real Budget Manager Execution pilot | Validate a single personally authorized OpenAI direct submission on the isolated monetary ledger | Completed on 2026-12-19 after the Smart Router pilot shut down. One OpenAI submission returned HTTP 200 with complete measured usage. The monetary reservation settled at the approved tariff. Provider-reported billing remains unknown. The runner returned a shutdown warning; an independent check confirmed cleanup. [Operational contract](BUDGET-MANAGER-EXECUTION.md) |
| Unified Resource Routing v1 | Route an isolated OpenAI fleet across Quota Guard and explicitly authorized Budget Manager | Independent organizations and ledgers, fail-closed pre-send transition, no cross-mode price ranking. [Execution contract](UNIFIED-RESOURCE-ROUTING.md) |
| Protected Gateway Integration v1 | Route a dedicated opt-in local key at the main Chat Completions endpoint through the existing protected owners | Dedicated SQLite; one local key, OpenAI JSON, no conventional bypass. [Operational contract](PROTECTED-GATEWAY.md) |
| OpenRouter Resource Management v1 | Discover provider-scoped pricing, endpoints and credit evidence, and reuse protected monetary execution | OpenRouter text JSON with a single approved endpoint, no BYOK or fallback, and separate reported cost evidence. Controlled isolated validation only. [Execution contract](OPENROUTER-RESOURCE-MANAGEMENT.md) |
| First real OpenRouter Budget Manager pilot | One isolated free-route submission validated protected admission, reservation, exact usage and settlement | The generation API corroborated a reported zero charge. The model exhausted the 32-token output allowance on reasoning, with no visible answer. Evaluate reasoning controls or a verified non-reasoning route in a separately authorized pilot. |
| Dynamic Free Model Discovery & Verification v1 | Refresh exact OpenRouter models without inference and separate catalog and historic billing evidence | Smart Router diagnostics only. The isolated follow-up confirmed the expected response and zero reported cost. Scheduled collection, authoritative free request capacity and other providers remain follow-up work. |
| OpenRouter Protected Gateway integration | Route an opted-in key through the existing isolated Budget Manager on the application Chat Completions endpoint | Protected mode remains off by default. Hermes onboarding starts in a separate loopback-tested profile. Streaming, tools and automatic metadata refresh remain outside this increment. |
| Automated Resource Discovery & Model Lifecycle v1 | Schedule OpenRouter catalog, endpoint, and account metadata in the existing Collector | Opt-in per connection. Persist change history and retry state. Keep provider discovery evidence outside the protected execution store. Other providers and automatic tariff acceptance remain out of scope. |
| Hermes protected text client trial | Validate a standalone Hermes session and a protected OpenRouter Chat Completions text turn | The isolated interactive profile passed loopback and a single real zero-cost OpenRouter turn with complete measured settlement. See the [setup and daily-use priorities](HERMES-PROTECTED-CLIENT.md). |
| Hermes multi-turn text | Preserve textual history and revalidate each protected OpenRouter turn independently | The gateway checks catalog and endpoint context, admits each submission separately, and refuses oversized requests before dispatch. The isolated profile keeps titles, compression and background calls off. Three turns passed in loopback. The live pilot completed one turn and stopped at the reasoning metadata boundary. Plain-text alias replay was covered offline. |
| OpenRouter Protected Streaming | Stream opted-in text Chat Completions through the existing financial barrier and record attributable terminal usage | Preserve exposure when the stream is cancelled or incomplete. Generation comparison is read-only and deduplicated from settlement. See [Protected Streaming](OPENROUTER-PROTECTED-STREAMING.md). |
| OpenRouter Protected Tool Calling | Relay client-side JSON function calls and matching results with independent admission for each submission | [Protected Tool Calling](OPENROUTER-PROTECTED-TOOLS.md) covers exact model and endpoint capability, tool history and settlement. Hermes loopback and the isolated free-route trial completed a full two-submission tool round trip. Both live generations settled separately at USD 0. Tool calls over SSE remain pending. |
| OpenRouter response receipts and reconciliation | Separate transport, functional outcome, native measurement and financial settlement | Protected JSON persists scoped receipts before validation. Offline reconciliation requires an authenticated matching generation and preserves older or ambiguous commitments. |
| Hermes dogfooding | Dedicated persistent loopback gateway and isolated terminal profile | [Dogfooding runbook](HERMES-DOGFOODING.md) covers credential enrollment, exact zero-price routing, budgets and offline recovery. |
| Hermes dogfooding limits | Bound protected OpenRouter output and daily submissions independently of money | The approved OpenRouter profile can allow up to 1024 output tokens. Endpoint, context, tariff and budget checks still apply. An optional per-budget-scope daily submission limit counts persistent dispatch barriers, including zero-price and indeterminate submissions. The dedicated Hermes launcher defaults to zero automatic text continuations and can allow up to three. |
| Protected operations in Budgets | Inspect dedicated OpenRouter attempts, local UTC submission capacity, exact cost, refusals and evidence | Read-only Dashboard with a separate local login and SQLite scope. Broader admission diagnostics, multi-resource inventories and a version-aware live configuration workflow remain follow-ups. |
| 0.1.0-preview.5 | Integrated Docker and Native Linux installers for AMD64 and ARM64 | [Release notes and limits](RELEASE-PREVIEW-5.md). OpenRouter resource management, protected execution and Hermes administrative visibility. Next direction: multi-provider resource management. |
| Multi-Provider Resource Management · Gemini Developer API | Collect project-scoped economic evidence and credential-scoped model metadata | [Gemini Resource Management v1](GEMINI-RESOURCE-MANAGEMENT.md). |
| Gemini Verified Resource Execution | Verify key, project and unlinked Cloud Billing before admitting one isolated protected text request | Loopback only so far. [Verified execution and private pilot](GEMINI-VERIFIED-EXECUTION.md). Next: metadata preflight and separately approved single-request pilot, followed by effective quota evidence, applicable paid-tier pricing, and provider reporting attribution. |
| Gemini Live Compatibility | Verify authorization keys through IAM account identity and preserve unknown catalog capabilities | Dedicated-project metadata preflight and one completed manual inference. [Pilot evidence](PROTECTED-EXECUTION-PILOTS.md#gemini-verified-resource-execution-december-23-2026). IAM access is restricted to one inference service account. |
| Unified Multi-Provider Routing v1 | Plan protected JSON text across OpenRouter and Gemini with a configured logical model | Loopback-only Priority Order and durable pre-send fallback. [Contract and Hermes backlog](MULTI-PROVIDER-ROUTING.md). |
| Hermes Multi-Provider Integration | Replay Gemini JSON history and signed tool turns through the protected logical route | [Isolated profile](HERMES-MULTI-PROVIDER.md). Live rollout requires verifier renewal and separate approval. |
| Multi-Provider Live Validation | Prepare capped, operator-run Hermes trials and short-lived Gemini verifier renewal | [Dedicated trial procedure](MULTI-PROVIDER-LIVE-VALIDATION.md) covers staged SQLite provisioning and private transport diagnostics. One live Gemini turn settled and a second remains indeterminate at the local deadline. OpenRouter live validation, provider-scoped recovery and automatic token renewal remain pending. |
| GitHub Copilot Resource Management | Read personal AI Credits and historical premium request usage through official GitHub APIs | [Read-only collector, account scope, evidence and acceptance](COPILOT-RESOURCE-MANAGEMENT.md). Corporate license declarations remain separate. Manual three-month personal evidence and [SDK, CLI and ACP review](COPILOT-PROTECTED-EXECUTION-REVIEW.md) support authenticated personal read-only collection. The dedicated Plan: Read token and three monthly usage reports were validated. Receipt attribution remains separate. The effective plan, allotment, balance and invoice composition remain unknown. |
| GitHub Copilot Protected Execution | Step 235 experimentally validated in official SDK BYOK loopback | [Evidence](COPILOT-PROTECTED-EXECUTION-REVIEW.md). Step 236 remains in the backlog for native subscription protection and multi-provider integration. |
| Anthropic and Claude Resource Management | Steps 237–238 implement and validate read-only Console analytics and configured limits, with separate subscription declarations | [Evidence and personal validation](ANTHROPIC-RESOURCE-MANAGEMENT.md). Future work covers opt-in Enterprise analytics and protected Claude Messages API and Claude Agent SDK execution with independently verified financial scope. |
| Anthropic Protected Execution | Step 239 adds a loopback-only Claude Messages adapter with Budget Manager authorization, exact cache rates, single-send accounting and Attempt Registry | [Contract and live acceptance](ANTHROPIC-PROTECTED-EXECUTION.md). Native Console workspace verification and live acceptance remain pending. Claude Agent SDK subscription and API-key execution, SSE and tools require separate coverage. |
| Provider Token Count Evidence | Step 239.1 adds a counted Claude Haiku pilot with request-bound estimates, conservative reserves and manual approval | [Pilot contract](ANTHROPIC-HAIKU-PILOT.md). A real preflight verified the developer key and scope. The first live Messages submission was rejected on a documented Haiku geography incompatibility. The audit-backed release leaves reported charge unknown and preserves the submission count. The separately authorized follow-up reached HTTP 200 and the expected Haiku snapshot. Exact text acceptance and attributable usage remain unverified, so its reserve stays outstanding. Optional-response compatibility and native dispatch safeguards are covered in loopback. Evaluate equivalent official counting endpoints for other providers. |
| Step 240 — Anthropic Multi-Provider Routing | Add eligible Claude Messages resources to protected multi-provider planning and dispatch | Requires live acceptance and evidence-based reconciliation for Anthropic. Reuse existing controls, preserve isolated budgets, and forbid fallback after possible dispatch. |
| Step 241 — Munito AI Resource Management | Discover model identity, tariffs, Free Tier and effective limits with read-only evidence | Review the [Munito rate-limit contract](https://docs.munito.ai/rate-limits#free-tier-limits). Keep declared, observed and unknown capacity distinct. |
| Step 242 — Munito AI Protected Execution | Evaluate a verified single-submit text adapter and homologate in loopback | Requires approved tariffs, verified limits, scoped authorization, bounded dispatch and attributable usage. |
| Step 243 — Ollama & Self-hosted Resource Management | Identify model, host, capacity and operating cost evidence for local resources | Distinguish absence of a provider charge from hardware, energy and hosting costs. Evaluate availability and admission independently. |
| OpenAI Daily Use v1 | Persistent text-only Hermes route for one personal OpenAI model under Quota Guard, with resume after idle and daily window renewal | Implemented and verified in loopback with Hermes; no real inference. Every dispatch requires all earlier submissions settled, a current conventional credential inventory and verified project key metadata at provisioning. Awaiting final review. Estimative control with residual charge risk. [Runbook and limits](OPENAI-DAILY-USE.md) · [Backlog](#openai-daily-use-backlog). |
| Unified gateway v1 — OpenAI and OpenRouter | Serve both protected providers from the Hermes instance's single port, key and client, with separate ledgers and explicit choice of provider | Implemented and verified in loopback with Hermes and simulated providers. Includes admission inside the current UTC day. Homologated by the owner on 2026-12-29 with one real request per provider. The OpenAI incentive tier is confirmed. The [reported charge](#current-functional-priorities) is still unknown. [Runbook](HERMES-DOGFOODING.md#openai-in-the-same-gateway). |
| Second OpenAI organization — API credits | Spend another organization's API credits from the same gateway, with an independent store, budget and approval per credit grant | Issue #35. Implemented and verified in loopback; no real inference and not provisioned. Balance, expiry and renewal are owner declarations; provider balance and charge stay unknown. [Runbook](HERMES-DOGFOODING.md#api-credits-of-a-second-openai-organization) · [Contract](BUDGET-MANAGER-EXECUTION.md#api-credits-of-one-organization). |
| Operational Smart Router — unified gateway | Choose among approved text resources by the owner's order, and count the organization's shared allowance apart from the local cap | Issue #37, merged in PR #42. Homologated in operation by the owner on 2026-12-30 with one real automatic selection, answered by OpenRouter. An automatic selection answered by OpenAI is not homologated yet. [Runbook](HERMES-DOGFOODING.md#let-the-gateway-choose) · [Contract](PROTECTED-GATEWAY.md#automatic-selection). |
| Protected resources on the Dashboard | See every protected resource, approve limits and the automatic order, and update the daily summary in Budgets | Issue #38, merged in PR #43. Homologated in operation by the owner on 2026-12-30, in the existing gateway and Dashboard. Setup and recovery after an abrupt exit still need the server. [Runbook](HERMES-DOGFOODING.md#dashboard) · [Contract](PROTECTED-GATEWAY.md#control-socket). |
| Preview 6 — Daily Use | Validate the established OpenRouter dogfood with real everyday Hermes workflows before publishing | Use the [daily checklist](HERMES-DOGFOODING.md#daily-use-on-an-enrolled-instance). Keep the provider expansion items queued until this gate. |
| Preview 7 — One gateway | Publish everything since preview 6: the three protected resources, the main Hermes, the guided setup and recovery | Published on 2027-01-02 as `v0.1.0-preview.7`, commit `8aee993`. Munito (PR #32) is not included. [Release notes](RELEASE-PREVIEW-7.md) · [Acceptance](#preview-7-acceptance) |
| Hermes context, auxiliary requests and streaming tool calls | Extend the protected contract to bounded SSE tool fragments and explicitly authorized auxiliary requests | Real multi-turn text was confirmed in dogfooding. Truncated tool batches are not automatically resubmitted. Require individual admission, reservation, dispatch and accounting per model submission. |
| 7.4a — Cost & Savings calculation | Report separate reference costs, estimated and measured valuations, provider charges and their coverage for closed UTC days | Internal read-only service for OpenAI USD. [Indicator contract and limitations](COST-AND-SAVINGS.md) |
| 7.4b — Cost & Savings dashboard | Show expenses, reference prices and independent usage for one closed UTC day | Completed and accepted in the read-only administrative scope. ARM64 development upgrade verified at `31b665d`. [Dashboard contract](COST-AND-SAVINGS.md#74b-administrative-dashboard) |

Remaining multi-provider pilot work:

- Complete live Gemini multi-turn and tool calling homologation.
- Collect connection-phase transport diagnostics and review deadlines with evidence.
- Reconcile the unresolved Gemini attempt when attributable provider evidence is available.
- Design independent admission and recovery by verified financial scope.
- Complete OpenRouter trial B live homologation under an explicitly authorized policy.
- Renew the Gemini verifier automatically through a verified workload identity.

### Current functional priorities

Owner decision of 2026-12-29: put the existing product to daily use. No new
OpenAI projects, credentials or persistent instances, and no waiting for the UTC
rollover. The prepared `piporouter-openai` instance stays inactive and will not be
provisioned. The OpenRouter Hermes instance is the target.

1. **One operational gateway for OpenAI and OpenRouter.** Running in the operational
   Hermes instance since 2026-12-29 and functionally homologated that day with one real
   request per provider. OpenAI: 714 measured tokens and no unresolved submission.
   OpenRouter: 2,495 input and 87 output tokens, with USD 0 reported by the provider.
   The client chooses the provider. Each provider keeps its own ledger, controls and
   financial scope, and nothing falls over from one to the other.
   [Runbook](HERMES-DOGFOODING.md#openai-in-the-same-gateway) ·
   [Same-day admission](PROTECTED-GATEWAY.md#admission-inside-the-current-utc-day)
2. **OpenAI incentive tier confirmed.** The 2026-12-29 15:37 UTC Collector
   snapshot included one request, 702 input and 12 output tokens, scoped to the
   verified project, key and model. OpenAI reported `incentivized-tier`. Issue #34
   is complete. The closing of 2026-12-29, read on 2026-12-30, matches the ledger: 714
   tokens, one request. OpenAI Costs returned an **explicit zero** (USD 0) for the five
   `gpt-5.6-luna` lines of that project, covering 702 input and 12 output tokens, and
   Usage shows no other key for that model in the project. OpenAI sends no completeness
   marker, so a later adjustment stays possible.
3. **Daily resource reconciliation and end-of-day summary** (issue #36). Accepted in
   operation on 2026-12-30: `./manage summary` and the Budgets card run in the existing
   Hermes instance and its read-only Dashboard, over the existing Collector and ledgers.
   A closed day and the current day were read, with no new inference. Merged in PR #41.
   [Usage and meaning](HERMES-DOGFOODING.md#daily-resource-summary)
4. **Credits of the second authorized organization** (issue #35), as an independent
   financial scope. Implemented, verified in loopback and merged in PR #40. The
   dedicated key belongs to the existing project. Accepted in operation on 2026-12-30, at
   commit `e4d8e34`: the lane was provisioned under a local budget with an end date, and
   its first real request settled with a calculated cost and nothing pending. The three
   lanes stay available. Issue #35 is complete. The credit balance and the charge reported
   by the provider remain unknown.
   [Procedure](HERMES-DOGFOODING.md#provision)
5. **Operational Smart Router** (issue #37). Accepted in operation on 2026-12-30: a real
   automatic selection chose OpenRouter, the answer was correct, the submission settled
   and the provider reported zero charge. The policy with separate limits is in force and
   the personal OpenAI route is available. Merged in PR #42. Not covered: an automatic
   conversation answered by OpenAI.
   [How usage counts](HERMES-DOGFOODING.md#how-usage-by-other-keys-counts)
6. **Protected resources on the Dashboard** (issue #38). Accepted in operation on
   2026-12-30: the existing gateway and Dashboard run commit `12b2f59` and communicate over
   the private control socket, on loopback only. Ledgers, limits, policies and approvals
   were kept. Merged in PR #43. Issue #38 is complete. The items below stay open.
   [Runbook](HERMES-DOGFOODING.md#dashboard)

7. **Stable availability of the personal OpenAI route** (issue #45). Merged in PR #47 and
   confirmed in operation on 2026-12-30: two new reports were published without closing the
   route. Before that, a new Collector report used to close
   the route in the status and in automatic selection until the next 30-second maintenance.
   It stayed closed for 19 seconds after each of two reports, 62 seconds apart, always with
   a valid report. The status and the selection now count the same checked report as a
   submission.
   [Contract](PROTECTED-GATEWAY.md#local-cap-and-shared-allowance)
8. **PipoRouter in the owner's existing main Hermes** (issue #50). Homologated in operation by
   the owner on 2026-12-30 at `d029f0f`: the first real task with tools, through automatic
   selection, returned the expected answer with two settled submissions and nothing pending. The
   three resources stayed available. Merged in PR #51. Issue #50 is complete.
   [Procedure](HERMES-DOGFOODING.md#use-it-from-your-main-hermes)
9. **Recovery of submissions with an unknown result** (issue #52). Accepted in operation on
   2026-12-30: the gateway and the Dashboard run commit `3adde75`, the three resources are
   available, and recovery was validated in a simulated environment, because no real submission
   was pending. Merged in PR #53. Issue #52 is complete. The owner approves keeping the full
   reservation as estimated exposure, in the Dashboard or with `./manage resolve`. It counts in
   its own UTC day and in the next one, and another price tier is refused. Nothing is
   settled, released or sent again, and the resource opens only if its limits have room.
   [Procedure](HERMES-DOGFOODING.md#a-submission-with-an-unknown-result) ·
   [Contract](PROTECTED-GATEWAY.md#retained-exposure)

10. **Guided setup of resources** (issue #46). Merged in PR #54 at `228ea95` and updated in
   operation on 2027-01-02: the gateway and the Dashboard run that commit, the three resources are
   available, and the owner's main and Trader Hermes profiles got the new names with their default
   models kept. The setup itself was validated with synthetic data only, because every resource was
   already set up. Preview 7 adds the search for the other PipoRouter installations of the
   computer, so the settings file needs no manual edit. The Dashboard builds one
   command. In the terminal, the owner gives an Admin key and one approval. The setup finds the
   organization, projects and keys, and reuses or creates the key. The two Luna resources have
   their own names in Hermes v1.1.2, where earlier sessions and defaults, also in a named profile,
   kept working in a disposable test. Not verified against OpenAI: reading the organization, which has a
   fallback, and the listing of service accounts after an unconfirmed creation.
   [Procedure](HERMES-DOGFOODING.md#add-openai) ·
   [Contract](PROTECTED-GATEWAY.md#evidence-of-a-project-keys-identity)

### Next cycle — simple to install and operate

Product principle: simple outside, sophisticated inside. Somebody who installs PipoRouter for the
first time should use the protected resources without the manual steps of our own instance. Order
proposed on 2027-01-02, to be confirmed by the owner:

1. **Simpler installation and operation.** First increment: `./manage dashboard on`, in
   [acceptance](#dashboard-setup-acceptance). Next: one command that also installs the gateway, which
   today needs a Git checkout, a Hermes source tree and its Python.
2. **Limits of the second organization on the Dashboard.** Lower or raise them inside the approved
   budget and date, with the ledger and earlier approvals kept.
3. **Recovery after an abrupt exit**, without the server, and reopening the personal OpenAI
   resource on the same UTC day. Each submission with an unknown result still needs its own review.
4. **Automatic fallback only after a refusal proven to be before dispatch.** Anything that may have been
   sent stays unknown and is never sent again.
5. **Real streaming and agent compatibility**: token by token in the OpenAI lanes, then the
   Responses API and images.

Issue #46 stays open until a real guided setup of a new resource is homologated. The resources in
operation will not be provisioned again only for that test.

### Dashboard setup acceptance

CI runs [`dashboard-setup.sh`](../../tests/fixtures/dashboard-setup.sh) on native AMD64 and ARM64 runners, in
three situations: with a Docker PipoRouter, with a Native Linux one, and with none. It uses the
real systemd user manager, a gateway without resources and no provider.

| Criterion | Evidence |
| --- | --- |
| One command, with no container, variable or socket to configure | CI, all six jobs |
| The existing Docker or native program is reused, and its installation is not changed | CI, Docker and native jobs |
| Without a matching program, it is built from the gateway's source | CI, jobs with none |
| Repeating the command changes nothing | CI |
| A Dashboard set up by hand is adopted with its login and data | CI |
| A failed or interrupted update restores the previous Dashboard, and a busy port changes nothing | CI |
| No network, no Docker access, loopback only, private files, login required | CI |
| No resource, limit or approval is created or changed | CI |
| Adoption of the Dashboard in operation | Pending. After review, in the owner's instance |

### Preview 7 acceptance

**Published on 2027-01-02.** The tag `v0.1.0-preview.7` is on `8aee993`, the release workflow passed
and the website serves its installers. Issue #1 is closed. The gateway and the Dashboard in operation were
updated to that commit on the same day: the three resources are available, the automatic
order is still approved, and the credentials, policies, ledgers, conversations and both
Hermes profiles are unchanged. No inference was sent.

CI runs on native GitHub runners when `release/preview-7` is pushed. Nothing uses a real provider.
"Passed" refers to the six jobs of the [latest candidate run](https://github.com/RealBrubru/piporouter/actions/workflows/preview-7.yml).
The installers pin `56d5d7f`. A candidate without six successful jobs must not be published.

| Issue | Criterion | State |
| --- | --- | --- |
| #1 AMD64 | Docker and Native Linux install from the pinned commit and pass the health check | Passed |
| #1 | Login and SQLite data persist after a restart | Passed |
| #1 | ARM64 still passes the same checks | Passed |
| #1 | The optional Hermes gateway runs on AMD64, and now on ARM64 in CI | Passed |
| #1 | Independent installation on a real AMD64 server | Approved by a contributor in the issue on 2026-12-17, with an earlier preview |
| #46 | Guided setup, resource names and refresh of existing Hermes profiles in operation | Accepted on 2027-01-02 at `228ea95` |
| #46 | The setup finds a new Docker installation and asks only for a confirmation. A native one that the user cannot read is shown, not ignored | Passed |
| #46 | An earlier key is reused only when every installation found was checked. Otherwise the same approval creates a new dedicated key | Covered by unit tests |
| #46 | Several, stopped, unreadable or missing installations: the owner chooses, and at least one is required | Covered by unit tests |
| #46 | A real setup of a new resource with this version | Pending. Needs the owner's authorization |

**The unstable evidence-expiry test was a real defect**, not a short limit. When the last file
that Node looked at was a socket, such as the Dashboard's control socket, Node stopped following
the `node_modules` link and loaded `undici` without contents. The evidence refresh then failed
with `Agent is not a constructor` until the next restart, and the route closed when its evidence
expired. It failed closed, so nothing was sent or spent. `undici` is now loaded before that socket
exists. The 60-second validity and every financial control are unchanged. Under the CPU load that
made it fail every time, the complete test passed in both runs.

### Protected Dashboard backlog

- Setup and credential rotation without the terminal, once keys can be entered without
  passing through the Dashboard process.
- Recover after an abrupt exit without the server.
- Open the personal OpenAI resource on the same UTC day after an abrupt exit.
- Settle a retained exposure with attributable provider evidence, if OpenAI offers any for one
  request.
- Change the limits of the second organization. They are fixed once provisioned.
- A link between the everyday Dashboard and the protected one, so that the user does not have to
  know two addresses.

### Unified gateway backlog

- Automatic selection by quality, price or remaining allowance. It follows the owner's
  order today, because the lanes have different models, currencies and evidence.
- Try the next approved resource after a certified refusal before dispatch. Today that
  refusal ends the turn.
- Attribute the organization's usage by allowance group. Today every model counts.
- Read the credit balance and the reported charge of the second organization, if OpenAI
  exposes them to an administrative key, and settle a definitive
  `credit_balance_exhausted` refusal without leaving the lane closed.
- Responses API in the OpenAI lanes, for reasoning together with tools.
- Token-by-token streaming in the OpenAI lanes, and images.
- Reconcile late provider usage and preserve the distinction between report freshness
  and provider completeness. An attributable same-day snapshot expires after 30 minutes.

### Daily summary backlog

- Collector coverage of providers other than OpenAI. OpenRouter appears through the
  gateway ledger and the charge in each response. Gemini, Copilot and Anthropic evidence
  stays in its own views.
- Assign the GPT-6 models to an incentive group in the Collector configuration, once the
  provider's group list is confirmed. Until then they appear as unclassified.

### OpenAI daily use backlog

- Validate personal organization eligibility, the returned model, incentive tier and reported costs in a controlled live run.
- A completude da lista de bancos convencionais é declaração do proprietário. Um host sem nenhum banco convencional não pode usar esta versão. Avaliar descoberta verificável.
- Reassess detection of credential revocation and concurrent conventional store edits. Project key metadata is checked at provisioning. Dispatch rechecks local binding and inventory snapshots.
- **Recovery by verified economic scope.** Preserve submission records, unresolved commitments, and window consumption under the verified OpenAI organization and incentive group across credential or project changes, backups, and stores. Keep one admission owner and keep admission closed until prior exposure is enforced or reconciled with independently attributable provider evidence. Release only reservations proven to precede submission. Keep aggregate provider reports and estimates separate from attempt-level settlement.
- Rotate credentials while preserving the same ledger and coverage history.
- Ferramentas, streaming e saídas maiores, após confirmar o tratamento de chamadas de função no programa de franquia.
- Conventional inventory: the unified instance reads each container's store from inside that container, so no ACL is needed. A declared container that is stopped closes OpenAI admission.

Os três primeiros incrementos preservam o roteamento atual. A etapa 7.1.1 encerra o aceite da coleta passiva. A renovação UTC foi homologada retrospectivamente. Defasagem, classificação incompleta de modelos e observação direta dos estados transitórios da virada seguem abertas. [Homologação real e limitações](QUOTA-COLLECTOR.md#homologação-real-na-imagem-arm64) · [Experimento administrativo anterior](RUNBOOK.md#experimento-com-a-openai-admin-usage-api)

## Open Source Developer Preview

Plan the Developer Preview after the initial Smart Router and Cost & Savings Dashboard increments. Before making it public, review security, licenses and notices, documentation and the installation path. Full provider coverage and Hermes integration can follow the preview. This milestone records the release sequence and does not change repository visibility. See the [security audit, installation and quality verification](DEVELOPER-PREVIEW.md) for the launch checks and items that can follow.

## Backlog sem ordem rígida de implementação

- **Catalog and pricing.** Dynamic Model Discovery, Dynamic Pricing Discovery, Dynamic Free Model Discovery, and Dynamic Discount Discovery. Keep discovered models separate from account-specific quota eligibility.
- **Pricing UI e precisão monetária.** Oferecer edição manual com fonte, vigência e precisão adaptativa. Em Pricing Settings, investigar modal transparente, ausência de acesso pela navegação normal, lista restrita a GH e TOKENROUTER e texto da fórmula desatualizado. Verificar com fixtures a diferença entre a API de listagem e a resolução de preços por modelo. [Página](../../src/app/dashboard/settings/pricing/page.js) · [Repositório de preços](../../src/lib/db/repos/pricingRepo.js)
- **OpenAI incentive eligibility per model.** Verify experimentally which models are actually charged as complimentary: one explicitly approved, capped request per model, then compare the incentive tier and the reported costs for that project. Record model, group, date and evidence, and expire it. Nominal group membership and the sharing setting are not proof of zero charge.
- **Free Tier Verification.** Record account and model eligibility evidence separately from nominal quota configuration and final billing. Keep any experimental inference opt-in. [Proposed procedure](DECISIONS.md#verificação-experimental-de-elegibilidade)
- **Resource Economics evidence.** Investigate account-specific plan terms, promotional and purchased credits, overage terms and independently verified exclusion of additional charges. Make verified economic identity independent of Quota Guard mode while preserving temporal credential scope. Track revocation and expiry of binding evidence. Keep evidence scoped to the effective credential and model, and recover historical tariff and financial attribution separately from reference pricing.
- **Provider Branding.** Distinguish the provider brand from administrator-defined connection names. Track logo provenance and usage permissions.
- **Dynamic Quota Discovery.** Investigate account-specific quota groups, eligible models, and reset windows. Record source and freshness, and distinguish provider evidence from administrator declarations.
- **Provider Native Spend Limits.** Investigate discovery of organization, project, and API key limits via administrative APIs, including enforcement state and billing-specific `429` errors. Test how zero-value limits interact with free allowances. Account for enforcement propagation delay and possible spend above the configured limit. [OpenAI spend limits](https://developers.openai.com/api/docs/guides/spend-limits)
- **Credential Lifecycle and Expiration.** Track credential type, expiration, rotation and revocation status, and alert before expiry. Keep credentials and secret values out of logs and history.
- **Organization Management UI.** Manage provider organizations and opaque collector credential references in the administrative UI.
- **Quota Group Management UI.** Edit nominal quota groups, model membership, reset windows, and evidence provenance.
- **Connection Binding UI.** Manage temporal organization, project, and key tracking bindings. Distinguish administrator declarations from verified identities.
- **Quota Dashboard UX.** Show an organization-wide overview of all quota groups and allow friendly organization and group display names while retaining stable identifiers.
- **Unclassified Usage Details.** Show per-model usage and its classification evidence. Distinguish missing group membership from a missing provider service tier.
- **Quota Dashboard time display.** Present local time alongside UTC and retain UTC as the reference for quota renewal.
- **Quota Dashboard diagnostics and Guard configuration.** Make advanced diagnostics and Guard configuration collapsible or move them into separate views.
- **Providers responsive layout.** Investigate possible horizontal overflow on the Providers page at narrow widths.
- **Smart Router mobile results.** Consider more compact candidate cards at narrow widths.
- **Smart Router Cold Start & Availability Management.** Extend the initial new-connection policy with separate recovery rules for stale observations, known failures and credential changes. Keep unknown availability distinct from known unavailability. Evaluate any external checks separately and preserve eligibility, admission, and financial policy boundaries.
- **Shared-scope Smart Router coverage.** Validate one quota ledger and complete admission coverage for multiple credentials in a single organization before considering shared-scope execution.
- **Budgets usability.** Distinguish Not applicable from Unknown for daily indicators in Monthly Only mode. Distinguish missing provider data from other unknown states. Explain Calculated exposure. Improve navigation between diagnostics, policies, tariffs and connections. Clarify the initial create and select flows.
- **Diagnóstico e apresentação.** Granular Observability, Request Lifecycle Dashboard com matriz de cobertura e Request Inspector, e Timezone Management.
- **Operação do Attempt Registry.** Política configurável de falha, incluindo a futura opção Required, e retenção configurável de metadados. [Propostas](ATTEMPT-REGISTRY.md#integração-e-backlog)

Os escopos estão nas [propostas de descoberta e interface](DECISIONS.md#propostas-de-descoberta-e-interface).

## Transição para o PipoRouter

O workspace independente foi adotado, a primeira instalação isolada foi homologada e `master` foi publicada no repositório privado `RealBrubru/piporouter`. O fork 9Router conserva a linhagem original. Os dois READMEs, a identidade inicial e os avisos de terceiros fazem parte do checkpoint. [Primeira publicação](PIPOROUTER-TRANSITION.md#primeira-publicação-privada) · [Checkpoint](https://github.com/RealBrubru/piporouter/commit/f659bb791802a28f67c87fe37136a332bc6f733f)

A transição de identidade e infraestrutura foi concluída com o aceite visual do PipoRouter `0.1.0-dev` em ARM64. O PipoRouter é o ambiente principal de desenvolvimento. A logo definitiva, o redesign, a proteção da branch, a distribuição e a automação próprias permanecem no backlog. A implementação inicial de [Eligibility Policies](ELIGIBILITY-POLICIES.md) cobre chat direto e fallback entre conexões OpenAI autorizadas. A ampliação para combos, Responses API, Messages API, GitHub Copilot, Codex, outros provedores, inferências auxiliares e demais modalidades segue planejada. Os caminhos permanecem bloqueados para chaves restritas até a validação de cobertura. [Homologação e rollback](RUNBOOK.md#instância-principal-do-piporouter)

## Backlog estratégico do projeto independente

Propostas futuras para o [PipoRouter](PROJECT.md#direção-para-um-projeto-independente), sem ordem rígida de implementação.

- **Licenças e distribuição.** Auditar licenças, dependências e assets. Inventariar os componentes efetivamente distribuídos e incluir os avisos e licenças correspondentes nas imagens e nos pacotes.
- **Privacidade e comunicação externa.** Remover o Google Analytics vinculado ao upstream, revisar a telemetria e a comunicação com serviços externos e adotar telemetria desativada por padrão.
- **Builds e publicação.** Versionar o lockfile, buscar builds reproduzíveis, preparar infraestrutura própria de CI/CD e desenvolver mecanismos próprios de publicação e atualização.
- **Evolução técnica.** Modularizar a arquitetura incrementalmente, migrar gradualmente para TypeScript, redesenhar a interface e avaliar a arquitetura de persistência em etapa própria.
- **Redesign do Quota Dashboard.** Planejar cartões mais compactos, barras de progresso quando os dados sustentarem a comparação, linguagem acessível a usuários não técnicos, melhor hierarquia visual e distinção mais evidente entre consumo observado, informação desconhecida e disponibilidade indeterminada.

- **Refinamentos visuais do Quota Guard.** Melhorar a legibilidade da janela UTC em telas estreitas, padronizar datas e nomes de estados e formatar totais de tokens conforme o idioma. Manter visível a distinção entre configuração salva, admissão e autorização.

- **Pilot filename standardization.** Rename `provisionamento.json` to `provisioning.json` in a future documented revision. Keep the active pilot's private files and commands intact.
- **Node runtime warnings.** Investigate `MODULE_TYPELESS_PACKAGE_JSON` from source-based ESM entry points and the `node:sqlite` experimental warning. Keep module compatibility and SQLite diagnostics in scope for that review.

## Operational backlog

- **Protected Dashboard control recovery.** Make abandoned settings writes diagnosable in the existing status view. Evaluate stronger separation of the Dashboard process from the local control socket before supporting deployment beyond the dedicated loopback setup.

- **Dashboard API Error Handling.** Distinguish authentication failures, relay restrictions, backend errors, and genuinely empty data. Surface an actionable status and retry option for read-only views.
- **Administrative Relay Route Coverage.** Inventory navigation and each method it calls. Validate local reads, JavaScript chunks, authentication, server-sent events, and expected denials against the supported dashboard versions.
- **Model Version and Quota Classification.** Preserve requested, sent, and returned model identities. Map versioned responses to quota groups only with reviewed provider-specific evidence. Display organizational unclassified usage separately so group totals remain additive. Align reference pricing with the same verified model identity and keep estimates distinct from reported charges.

- **Persistent operational relays.** Restore the administrative ingress and restricted OpenAI egress safely after a restart. Start closed and revalidate the loopback listeners, private sockets, bridge process identity, and active routing policy before forwarding traffic.

- **Development artifact retention.** Review PipoRouter storage monthly and after each cutover. Keep the active runtime, one verified rollback per environment, its latest verified recovery backup, and unique pilot ledgers, evidence, and credentials. Record temporary artifact ownership, purpose, checkpoint, and expiry. After 14 days, review completed builds and test workspaces for removal. Remove only named project resources after checking running and stopped containers, image digests, mounts, consumers, and recovery dependencies. Keep uncertain items and record the actual disk recovery. Limit cleanup to project resources and exclude global Docker pruning.
- Move active preview dependencies out of temporary directories during a separately planned maintenance window. Confirm relay and mount dependencies before replacing either path.
- Remove obsolete project networks, relays and build artifacts only after verifying ownership and consumer references. Keep the private inventory and evidence for review.

- **Model lifecycle management.** Track source and effective date for model deprecation, provider shutdown dates and recommended successors. Keep model identity, pricing and quota evidence historical; require explicit policy review before substituting a retired model.
