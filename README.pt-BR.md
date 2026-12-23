# PipoRouter

<img src="public/favicon.svg" alt="PipoRouter" width="72" height="72">

**Open Source AI Infrastructure**

*Your AI. Your resources. Your rules.*

[Site oficial](https://piporouter.com) · [Read in English](README.md)

![Paleta do PipoRouter](docs/fork/piporouter-palette.svg)

## Aproveite melhor seus recursos de IA.

Os recursos de IA se espalham por provedores, assinaturas, créditos e franquias. Fica difícil saber quanto cada aplicação consome, qual franquia se aplica e o que o provedor já reportou. O PipoRouter é um gateway auto-hospedado que reúne essas informações e mantém visíveis as observações do provedor e as medições locais como fontes distintas.

| Pilar | O que significa | Estado |
| --- | --- | --- |
| **Conectar** | Acesse provedores de IA por um gateway unificado. | Disponível |
| **Entender** | Veja consumo, franquias configuradas e custos administrativos reportados. | Disponível no escopo homologado |
| **Controlar** | Defina orçamentos, limites e políticas para seus recursos. | Ferramentas administrativas e simuladas disponíveis |
| **Otimizar** | Encaminhe requisições de acordo com seus recursos e suas regras. | Ferramentas administrativas e simuladas disponíveis |

## O que funciona hoje

- **Gateway de IA.** Encaminha requisições por uma API comum. O fluxo direto de OpenAI Chat Completions foi validado com JSON e eventos SSE.
- **Quota Collector.** Consulta periodicamente o consumo e os custos administrativos de organizações OpenAI e guarda os snapshots no SQLite.
- **Quota Reconciliation.** Compara as observações do provedor com as evidências locais. O motor apresenta saldo indicativo apenas quando os dados disponíveis o sustentam.
- **Quota Dashboard.** Exibe organizações, grupos configurados, consumo por fonte, custos administrativos reportados e a saúde das coletas. O painel de leitura foi homologado em ARM64 com dados sintéticos e dados reais já coletados.
- **Eligibility Policies** restringe chaves locais às conexões selecionadas no fluxo de chat direto suportado. Caminhos sem cobertura recusam chaves restritivas.
- **Quota Guard** tem interface administrativa e um piloto isolado de uma requisição. Suas estimativas envolvem risco residual de cobrança. Quota Only real está indisponível.
- **Budgets e Smart Router** simulam reservas monetárias e explicam a ordem dos candidatos. O tráfego convencional segue independente dessas simulações.
- **Cost & Savings** separa consumo medido, tarifas internas de referência e cobranças reportadas. A atribuição pode ser parcial. Cobranças e economias desconhecidas permanecem indeterminadas.

## Instalação rápida em Linux AMD64 ou ARM64

Docker Compose é o padrão. O [instalador opcional Native Linux 0.1.0-preview.5](NATIVE-LINUX.md) roda diretamente sob systemd.

Instale Git, Docker Engine com acesso ao socket local, Buildx, Compose v2, shell POSIX, curl e utilitários Linux incluindo `ss`.

> O Quick Install seleciona Docker Compose `0.1.0-preview.5` por padrão. O build e a instalação Docker passaram em runners Linux AMD64 e ARM64 nativos.

### Quick Install · Instalação rápida

```sh
curl -fsSL https://piporouter.com/install.sh | sh
```

**Native Linux · 0.1.0-preview.5**

```sh
curl -fsSL https://piporouter.com/install.sh | sh -s -- --native
```

O Quick Install executa o dispatcher recebido do domínio do projeto. O dispatcher baixa o instalador versionado completo e confere o SHA-256 fixado antes de executá-lo. O Verified Install usa o checksum obtido separadamente na documentação revisada e permite inspecionar o instalador antes de executá-lo.

### Verified Install · Instalação verificada

Siga as [instruções de download verificado e instalação manual](DOCKER.md#verified-install). Para instalar de um checkout com o instalador revisado da preview.5, execute:

```sh
echo '5ed6cc9190653b5a2fa3866e0c48d884016c7728b79778d3f55e67e3ce94ec5e  install.sh' | sha256sum -c - && PIPOROUTER_CHECKOUT="$PWD" sh ./install.sh
```

Abra `http://127.0.0.1:20128`. Consulte `INITIAL_PASSWORD` em privado no arquivo `~/.local/share/piporouter-preview/runtime.env`. O instalador gera segredos independentes para login e sessão. O SQLite persiste no volume do projeto. O registro de conteúdo começa desativado. Use o script `manage` da instalação com `ps`, `stop`, `start` ou `restart`. Consulte o [guia Docker](DOCKER.md) para download verificado, porta personalizada, backup, atualização manual e rollback.

## Prévia integrada

Docker e Native Linux instalam a mesma aplicação revisada. A preview.5 inclui descoberta de recursos e ciclo de vida de modelos do OpenRouter, streaming SSE protegido de texto e chamadas JSON de ferramentas, recibos e conciliação, além de limites locais de submissões e saída. O Hermes foi validado em uma rota real isolada. O Budgets dedicado apresenta operações protegidas e evidências em modo somente leitura. A execução protegida continua experimental e desativada por padrão. A configuração operacional é feita pelo CLI. Chamadas de ferramentas em SSE seguem pendentes. A disponibilidade de rotas e a cobrança final do provedor podem variar. Consulte as [notas da versão](docs/fork/RELEASE-PREVIEW-5.md), o [contrato do gateway](docs/fork/PROTECTED-GATEWAY.md) e o [guia do Hermes](docs/fork/HERMES-DOGFOODING.md).

## Segurança e contribuições

A versão do preview é **0.1.0-preview.5**. As telas administrativas exigem login. O Attempt Registry registra metadados operacionais e tem cobertura parcial. Os dados do provedor podem chegar com atraso. Atualizações automáticas e o Cloudflare Tunnel herdado estão desativados. Consulte o [roadmap](docs/fork/ROADMAP.md).

Para reportar problemas, informe o commit, a plataforma e uma reprodução sintética. Para vulnerabilidades, use **Report a vulnerability** em privado no GitHub quando disponível, ou solicite ao mantenedor um contato privado sem divulgar detalhes. Preserve segredos, dados privados e logs operacionais fora das issues e contribuições. Consulte o [guia de contribuição](docs/fork/README.md).

## Licença e créditos

O PipoRouter parte do [9Router](https://github.com/decolua/9router), de decolua e colaboradores. O histórico Git completo permanece no [fork de origem](https://github.com/RealBrubru/9router). O repositório independente registra a [proveniência e as atribuições](docs/fork/PIPOROUTER-TRANSITION.md). Consulte a [licença MIT](LICENSE), a [licença do CLI](cli/LICENSE) e os [avisos de terceiros](THIRD_PARTY_NOTICES.md).
