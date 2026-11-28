# FlagPilot

An approval-gated release agent for Flagsmith feature flags, built for Toggle Wars (WeMakeDevs x Flagsmith hackathon, AI Agents and Feature Flags track).

You describe an experiment in plain English. FlagPilot creates the flag and the multivariate experiment in Flagsmith, collects live traffic events, watches the numbers, and writes a verdict card with real statistics. Then it stops. Nothing ships until a human reads the card and taps Approve. Only then does FlagPilot publish the winner to 100% in Flagsmith, with a full audit trail.

The agent proposes. You dispose.

## How FlagPilot uses Flagsmith

Flagsmith is the system of record for everything FlagPilot does:

- Experiments start as real Flagsmith multivariate flags, created through the Flagsmith Management API from a plain-English brief.
- Live traffic is evaluated against Flagsmith (the demo storefront reads its variant from the public flags endpoint).
- Verdicts end as published Flagsmith feature versions: on human approval, the winning variant is rolled out to 100% through Flagsmith v2 feature versioning.
- The Flagsmith org API key is the only credential the agent holds, and every flag mutation still requires a human decision.

## Setup

Prereqs: Node 20+, a Cloudflare account, a Flagsmith account (free cloud tier works).

1. In Flagsmith, create an organisation API key (Organisation Settings > API Access > Create API Key, with admin rights) and a project. Note the project ID.
2. Clone this repo and run `npm install`.
3. Create a KV namespace: `npx wrangler kv namespace create FLAGPILOT_KV`, and put the returned id in `wrangler.toml`.
4. Put your Flagsmith project ID in `wrangler.toml` under `[vars]`.
5. Set the two secrets:

   ```
   npx wrangler secret put FLAGSMITH_API_KEY    # your Flagsmith org API key
   npx wrangler secret put APPROVER_PASSCODE    # a strong passcode you choose
   ```

6. `npm run deploy`. Open the Worker URL for the console, and `/demo` for the demo storefront.

For local dev, copy `.dev.vars.example` to `.dev.vars`, fill it in, and run `npm run dev`.

## The loop

1. `POST /api/brief` with a plain-English brief (passcode required). FlagPilot parses variants, split, goal metric, and optional gate overrides ("sample 200", "runtime 2h"), creates the flag and experiment in Flagsmith, and starts monitoring.
2. The demo page (or your app) evaluates the flag and posts events to `POST /api/event`.
3. The 5-minute cron loop (or `POST /api/monitor`) recomputes statistics with a two-proportion z-test. When the sample and runtime gates are met, it writes a verdict card: SHIP, SCALE_UP, WATCH, PAUSE, or ROLLBACK, with confidence, rationale, lift, and p-value.
4. A human reviews the card in the console and approves or rejects (`POST /api/decide`, passcode required). On approval, FlagPilot publishes a new feature version in Flagsmith that rolls the winner to 100%. On rejection, the experiment closes and the flag stays as it was.
5. Every step lands in an append-only audit log readable from the console.

## Architecture

- Cloudflare Worker (TypeScript, no framework) serves the console, the demo storefront, the JSON API, and the cron monitor loop.
- Workers KV holds experiment state, event counts, verdict cards, and the audit log.
- The demo storefront (`/demo`) is a small flag-driven page that fires exposure and conversion events back to the Worker, so the whole loop runs on live traffic.
- The agent core is deterministic and explainable: every verdict lists its rationale and numbers. `parseBrief` is the documented hook point where an LLM planner could slot in later.

## Security

- The approver passcode is required on every write route (`/api/brief`, `/api/monitor`, `/api/decide`) and compared in constant time. The event sink is public because browsers need to post events.
- Secrets live in Worker secrets or `.dev.vars` (gitignored). This repo contains no credentials.
- The agent can never change a flag without a recorded human decision: the only flag-mutating code path runs inside the passcode-gated decision route.

## License

MIT
