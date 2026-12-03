# Step Workspace agent instructions

## Product boundary

- Step Workspace is an independent Workspace Host for StepCode.
- Do not copy or modify StepCode's Agent Loop, provider adapters, tool runtime, or permission engine.
- StepCode remains the execution engine for sessions, models, tools, and permissions.
- Workspace owns goals, task graphs, context packets, artifacts, dependencies, human input, and the Web canvas.

## Source of truth

- `docs/PRD.md` is the current product source of truth.
- Keep implementation and demo behavior aligned with the PRD.
- Update the PRD when a product contract changes; do not let demo code become an undocumented second specification.

## Session canvas principles

- The default product is a session tree, not a workflow builder.
- One canvas node equals one StepCode Session.
- Users create root sessions and manually derive child sessions with a prompt.
- Child sessions automatically receive the parent task and result summary as handoff context.
- Agents may request child sessions through structured output; the Host validates and creates them.
- Do not auto-generate complex task graphs, dependencies, plans, or workflows in the default path.
- Keep the canvas a projection of Session state, not an independent state machine.
- Legacy Workflow code may remain for compatibility, but must not become the default UX again.

## Context and artifacts

- Share explicit Context Packets and Artifact references, not full transcripts by default.
- Version plans, context packets, decisions, and artifacts.
- Mark downstream tasks stale when upstream artifact versions change.
- Completion requires evidence; do not infer success from assistant text alone.

## Demo constraints

- `demo/index.html` must remain a self-contained, offline-capable static HTML file.
- Do not add build-time dependencies or external CDN requirements to the demo.
- The demo may simulate Main Agent behavior, but must label itself as a prototype.
- Demo state is in-memory only and must not read real credentials, sessions, or model services.

## Validation

- For demo changes, load the HTML in a browser and verify layout and interactions.
- Check at least: node selection, run/pause/reset, issue branch creation, human input, and plan version update.
- Keep protocol stdout and diagnostics separate if a local server is added later.
- Do not claim backend or StepCode integration from the static demo alone.
