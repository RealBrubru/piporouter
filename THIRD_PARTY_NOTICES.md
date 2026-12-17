# Third-party notices

The project and CLI retain their respective [MIT licenses](LICENSE) and [CLI license](cli/LICENSE). The notices below cover the identified code incorporated into the MiniMax Code client.

## Provider identification images

Marcelaopimenta contributed the provider images in [PR #4](https://github.com/RealBrubru/piporouter/pull/4). The submitted files matched the [9Router asset tree](https://github.com/decolua/9router/tree/44e0aa4ffabc1ea8665b12a5de2a5bfb127a9cfd/public/providers) byte for byte. The upstream [MIT notice](https://github.com/decolua/9router/blob/44e0aa4ffabc1ea8665b12a5de2a5bfb127a9cfd/LICENSE), copyright 2024–2026 decolua and contributors, is retained in the project [LICENSE](LICENSE).

The included images identify individual providers and tools in the interface. Their marks belong to their respective owners. Their display conveys no partnership, endorsement, or sponsorship. The project MIT license does not grant additional rights to those marks.

The OpenAI and Codex assets (`openai.png`, `codex.png`, `oai-cc.png`, `oai-r.png`) and the identical file submitted for AssemblyAI and OpenAI (`assemblyai.png`) were excluded. GitHub and Copilot (`github.png`, `copilot.png`) and the Google marks (`antigravity.png`, `gemini.png`, `gemini-cli.png`, `google-ai-plan.png`, `google-pse.png`, `google-tts.png`, `nanobanana.png`, `vertex.png`, `vertex-partner.png`) were kept out pending assets cleared for this usage. Qoder and Qoder CN remain outside this distribution. See the [OpenAI](https://openai.com/brand/), [GitHub](https://brand.github.com/foundations/logo) and [Google](https://about.google/brand-resource-center/brand-elements/) guidelines.

## MiniMax Code OAuth lease protocol

[The MiniMax lease client](open-sse/services/minimaxCodeLease.js) includes a JavaScript adaptation of the client-side subset of the MiniMax Code OAuth lease protocol. The original project identifies MiniMax Code as the copyright holder. Preserve its [MIT license](licenses/minimax-code/LICENSE) and [NOTICE](licenses/minimax-code/NOTICE). [Original protocol sources](https://github.com/MiniMax-AI/minimax-code/tree/c59cf5377045aa1a3e699c242d089b73b7cdc2ad/packages/oauth-lease-protocol)

## minimax-code2api

The lease client references the upstream notice for the intermediary JavaScript adaptation. Preserve the [MIT license](licenses/minimax-code2api/LICENSE) and [NOTICE](licenses/minimax-code2api/NOTICE) for the attributed intermediary material. The archived upstream NOTICE describes the intermediary project and the materials it incorporates. [Intermediary source and notice](https://github.com/syxscott/minimax-code2api/tree/43aab6b432815e4dc83840488b321641b147d5fc)

## Model capability data

The capability tables identify models.dev as a source. Preserve its [MIT notice](licenses/models-dev/LICENSE). The optional catalog refresh is disabled at first startup. [Publisher license at the reviewed revision](https://github.com/anomalyco/models.dev/blob/73ff812b66af2c3ed68de22a488f9fb72cdd2ed9/LICENSE)

## Additional source adaptations

The following files identify their source projects. The linked license texts are preserved from identified publisher revisions. Where an inherited adaptation lacks a commit reference, final historical attribution remains part of the release review.

| Adaptation | Publisher and retained notices |
| --- | --- |
| `open-sse/lib/deepseek-pow-hash.js`, Keccak implementation | [noble-hashes](https://github.com/paulmillr/noble-hashes/tree/17cbd0b0c9fad101aa03fe0a45035e98e917640c), [MIT](licenses/noble-hashes/LICENSE) |
| `open-sse/executors/grok-web-tools.js`, `uc-web.js`, `veoaifree-web.js` | [OmniRoute](https://github.com/diegosouzapw/OmniRoute/tree/a50dc1bc90a893afbebf248b0d5bdbda31b0b2f2), [historical MIT notice](licenses/omniroute/LICENSE-historical) and [current MIT notice](licenses/omniroute/LICENSE) |
| `open-sse/utils/claudeSignature.js` | [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/tree/2609fdf2c93df26c4178528166f14f9248c4f1b2), [MIT](licenses/cliproxyapi/LICENSE) |
| Adapted Ponytail prompts in `open-sse/rtk/ponytailPrompt.js` | [Ponytail](https://github.com/DietrichGebert/ponytail/tree/ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10), [MIT](licenses/ponytail/LICENSE) |
| Adapted Caveman prompts in `open-sse/rtk/cavemanPrompts.js` | [Caveman licensing history](https://github.com/JuliusBrussee/caveman/blob/41d4d9afb04a62a4ced3285326998b44895493b1/LICENSING.md), [Apache 2.0](licenses/caveman/LICENSE), [historical MIT](licenses/caveman/LICENSE-MIT), [publisher NOTICE](licenses/caveman/NOTICE) |

The private predecessor included Qoder adaptations attributed to CLIProxyAPIPlus and qoder2api. These integrations and derived fixtures were excluded from this independent source distribution.

The inherited system prompt identifies REA as the source of its responsible-use framing. Preserve the [REA MIT text](licenses/rea/LICENSE). [Publisher source](https://github.com/morluto/rea/tree/f7ee741fdb4feafa1736ed57e92586f11f7c6a9c)
