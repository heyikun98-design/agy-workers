# Changelog

Notable changes to agy-workers are recorded here.

## [Unreleased]

- Upgrade both `codex-worker` and `dsh-worker` sidecars with Swarm-style delegation flow, live activity cards, board agent filtering, and collapsible model controls.
- Add explicit Codex model selection (`--model` / JSON `model`, wake/resume inheritance) and a cached-model selector in the Codex sidecar with persisted overrides; document `dsh` model-selection limitations.

- 2026-12-07 (Codex): Add a source-pinned [DeerFlow dispatch and budget research note](docs/DEERFLOW_DISPATCH_INSIGHTS.md), including proposed agy-workers experiments and verification limits; no runtime behavior changes.
- Add a bilingual AI setup entry point, an acceptance playbook, and reusable rules and Codex profile guidance.
- Add `--with-rules` to installation and uninstall, and extend `doctor.sh` with plugin enablement, rule checks, and live read-only `--smoke` verification.
- Align both plugin manifests at version 0.2.0.
- Guard the nested macOS Seatbelt boundary with preflight and report blocked workers correctly.
- Classify 429 responses in reports and publish preliminary benchmark results with limitations and reproduction commands.
- Add a demo walkthrough and an informational macOS sandbox diagnostic.

- Add installation, uninstall, and environment diagnostic scripts with safe plugin target handling.
- Add GitHub issue and pull request templates plus contributor guidance.

## [0.1.4] - 2026-12-04

- Align `land --apply` and `kill` behavior across both workers.
- Improve lock safety and preserve complete output when applying output caps.

## [0.1.3] - 2026-12-04

- Add Swarm `--auto-kill`, reasoning effort overrides, and token breakdowns to both workers.

## [0.1.2] - 2026-12-04

- Add dsh Desktop and API Key authentication modes, estimated CNY cost, and an API balance indicator.

## [0.1.1] - 2026-12-03

- Isolate Sidecar conversations and prevent ghost tasks in both workers.

## [0.1.0] - 2026-12-03

- Initial release of Codex and dsh workers, including native-style Swarms and Sidecar panels.
