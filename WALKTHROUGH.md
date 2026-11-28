# FlagPilot code walkthrough (for Calvin, before repo/video approval)

About 700 lines of TypeScript, five files, no framework, no dependencies beyond Cloudflare's runtime. Everything below matches the deployed Worker at flagpilot.cet3001.workers.dev exactly; the repo was rebuilt from the deployed source map, so what you read is what runs.

## src/index.ts - the entrypoint (routes + cron)
- Serves the console at /, the demo storefront at /demo, and a small JSON API.
- The approver gate: POST to /api/brief, /api/monitor, or /api/decide requires your passcode in the X-Approver-Passcode header, compared in constant time. The event sink /api/event stays open because browsers post events to it.
- A cron runs every 5 minutes and re-scores every running experiment.

## src/flagsmith.ts - the Flagsmith client
- Thin wrapper over the Flagsmith HTTP API using your org API key (stored as a Worker secret).
- Handles the project's v2 feature versioning: shipping a winner creates a new feature version and publishes it (legacy PATCH is refused by this project; we hit that on day one and solved it).

## src/agent.ts - the agent core
- parseBrief: deterministic parser. "Test the pricing banner: control vs green button, 50/50, goal is clicks, sample 200, runtime 2h" becomes a structured plan: flag name, variants, split, goal metric, gates. (This is the documented hook point where an LLM planner could slot in later.)
- createExperiment: creates the flag and the multivariate experiment in Flagsmith and records it in KV.
- monitorOnce: pulls live event counts from KV, runs the stats, and writes a verdict card: SHIP / SCALE_UP / WATCH / PAUSE / ROLLBACK with confidence, up to 3 rationale lines, lift and p-value, guardrails, and whether the sample and runtime gates are met.
- executeDecision: runs ONLY on your approval. On approve it ships the winner to 100% via a published feature version. On reject it closes the experiment and leaves the flag alone. Either way it writes an audit record with your name and the time.

## src/stats.ts - the math
- Two-proportion z-test on conversion rates, plus lift and guardrail checks. The verdicts come from real numbers, not vibes: the first live run shipped with P=99.6%, p=0.0074.

## src/ui.ts - the console and demo storefront
- The console is a single mobile-web page (this was the iOS fallback; it became the main UI). It lists experiments, shows the verdict card, and has the Approve / Reject buttons. Your tap there is the human decision.
- The demo storefront is a tiny shop page driven by a live flag. It fires exposure and click events back to the Worker, so the loop runs on real traffic.

## What the agent can never do
- It cannot change any flag without a recorded human decision. The only code path that mutates a live flag runs inside executeDecision, which is reachable only from the passcode-gated /api/decide route with a valid verdict card.

## Secrets
- None in the repo. Flagsmith org key and your approver passcode live in Worker secrets and your vault. The Flagsmith key was rotated on 11-28 as part of the publish checklist (old key revoked).
