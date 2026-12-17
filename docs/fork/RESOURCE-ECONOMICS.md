# Resource Economics

The read service evaluates a direct OpenAI API key connection and the OpenAI model selected for a local Smart Router simulation. It describes the evidence available at the evaluation instant. It uses the existing database and has no independent schema or ledger.

## Read contract

`readOpenAiResourceEconomics(db, { connectionId, model, path, at, estimatedAmountNanoUsd })` takes server-owned context. `model` is an OpenAI-qualified identifier, `path` must be direct, and timestamps are UTC epoch milliseconds. The optional estimate is the Budget Manager quote already produced for the same request and connection. The caller supplies no provider secret or client-provided financial claim. The result contains four independent dimensions.

| Dimension | Facts and limits |
| --- | --- |
| Access | Connection configuration identifies API key access. Account plan and commercial terms remain unknown. |
| Consumption | The group's configured nominal limit is distinct from observed incentives. Promotional credits, purchased credits and attributable billed usage are unknown. An explicit observed zero tokens is preserved as a decimal string. |
| Financial exposure | A positive Budget Manager estimate or matching usage outside the incentivized tier makes additional charges possible. Other cases remain unknown. The current sources cannot demonstrate exclusion of additional charges. |
| Valuation | The applicable bundled catalog reference includes USD rates, basis and revision. A compatible Budget Manager quote is a separate estimate in integer nano-USD, serialized as a decimal string. Calculated cost remains unknown without measured usage and the applicable historical tariff. Organization Costs can be identified as unattributed evidence without projecting the total onto the connection, including when the provider reports zero. |

Facts carry status, source and scope where available. A provider observation identifies the observed UTC interval and the time of collection. Its validity ends at the earliest applicable collection freshness deadline, daily window boundary or credential binding deadline. Collection does not establish provider completeness. The configured quota group reflects current settings, with the temporal binding as context. The schema has no history of quota configuration revisions.

## Attribution

- Read the active temporal binding and current connection version. Require the same organization, project and tracking key in the provider Usage row. The existing verified OpenAI issuance contract is required to associate a tracking key with the local credential. Administrator declarations can support nominal quota context only. Version changes, incompatible bindings and expiry leave attribution unknown. An observed interval beginning before the active binding or credential version is excluded.
- Use the Collector's existing canonical daily Usage query and freshness configuration. Positive incentive evidence requires an explicit incentivized-tier result. Missing and stale data, conflicting rows, and omitted revisions cannot yield a positive fact. Usage in another tier can reveal potential exposure without proving a charge.
- Use reviewed, provider-specific canonical identity to associate a returned snapshot with the canonical model. A request explicitly targeting a snapshot requires usage for that exact identifier. Group membership and reviewed identity alone provide no incentive evidence. Conflicting group assignments leave the quota unknown.
- Keep organization Costs separate from credential and model evidence. No conversion between credits, tokens and USD is performed. No estimates or reference prices are used to settle costs.
- Use local reads only. There is no provider discovery, collection, quota tracker invocation, OAuth renewal, attempt mutation, reserve or admission.

## Consumers and authorization

Only the Smart Router administrative simulation asks for the projection. Its snapshot adapter reads the projection in the same SQLite snapshot and keeps it outside the planner input. The API attaches it later as `plan.considered[].evidence.resourceEconomics`. The response excludes binding and organization identifiers, tracking keys, internal credential references and request text. A diagnostic read error is isolated from the simulation.

Model Catalog supplies model identity and current reference tariffs. Quota Guard supplies the existing verified-binding contract. Quota Only retains the existing strict proof contract. Budget Manager supplies the optional request estimate and stays in simulation. Eligibility Policies, financial filters, dispatch revalidation and reservation remain separate. Simulation always returns `dispatch: not_authorized`.

## Follow-up

Extend the evidence only when a source can establish plan terms, incentive or credit eligibility, balance and restrictions for the actual resource. Historical rate validity and attributable measured costs require additional evidence. Reported charges, discounts, fixed subscription costs, credits and unknown external usage remain separate. See the [roadmap](ROADMAP.md) for discovery, enforcement and account administration work.
