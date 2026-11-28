// index.ts - FlagPilot Worker entrypoint.
// Routes: console UI, demo target page, JSON API, cron monitoring loop.

import { Flagsmith, FlagsmithEnv } from "./flagsmith";
import {
  createExperiment, monitorOnce, executeDecision, listExperiments, getAudit,
  Experiment, VerdictCard, KVStore,
} from "./agent";
import { renderUi, renderDemoPage } from "./ui";

export interface Env extends FlagsmithEnv {
  FLAGPILOT_KV: KVStore;
  DEMO_FLAG_NAME?: string; // flag driving /demo (default: most recent experiment)
  APPROVER_PASSCODE?: string; // required header on write routes
  APPROVER_NAME?: string; // recorded on decisions (default "calvin")
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function getExperiment(kv: KVStore, id: string): Promise<Experiment | null> {
  return kv.get(`experiment:${id}`, "json");
}

async function getLatestVerdict(kv: KVStore, expId: string): Promise<VerdictCard | null> {
  const cardId = await kv.get(`verdict-latest:${expId}`);
  if (!cardId) return null;
  return kv.get(`verdict:${expId}:${cardId}`, "json");
}

async function runMonitorAll(env: Env): Promise<void> {
  const fs = new Flagsmith(env);
  const experiments = await listExperiments(env.FLAGPILOT_KV);
  for (const exp of experiments) {
    if (exp.status !== "running") continue;
    try {
      await monitorOnce(fs, env.FLAGPILOT_KV, exp);
    } catch (e) {
      console.error(`monitor failed for ${exp.id}:`, e);
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const kv = env.FLAGPILOT_KV;

    try {
      // --- approver gate: every write route except the public event sink ---
      const gated = ["/api/brief", "/api/monitor", "/api/decide"];
      if (request.method === "POST" && gated.includes(url.pathname)) {
        const given = request.headers.get("X-Approver-Passcode") ?? "";
        const want = env.APPROVER_PASSCODE ?? "";
        let diff = given.length ^ want.length;
        for (let i = 0; i < Math.max(given.length, want.length); i++) diff |= (given.charCodeAt(i) || 0) ^ (want.charCodeAt(i) || 0);
        if (!want || diff !== 0) return json({ error: "approver passcode required" }, 401);
      }

      // --- console UI ---
      if (url.pathname === "/" && request.method === "GET") {
        return new Response(renderUi(), { headers: { "Content-Type": "text/html" } });
      }

      // --- demo target page (flag-driven) ---
      if (url.pathname === "/demo" && request.method === "GET") {
        const fs = new Flagsmith(env);
        const flagName = env.DEMO_FLAG_NAME || "checkout_copy_test";
        const environment = await fs.getProductionEnvironment();
        return new Response(
          renderDemoPage(environment.api_key, flagName, env.FLAGSMITH_API_BASE || "https://api.flagsmith.com/api/v1"),
          { headers: { "Content-Type": "text/html" } }
        );
      }

      // --- event sink from the demo page ---
      if (url.pathname === "/api/event" && request.method === "POST") {
        const body: any = await request.json();
        if (!body.flag || !body.variant || !body.kind) return json({ error: "flag, variant, kind required" }, 400);
        const experiments = await listExperiments(kv);
        const exp = experiments.find((e) => e.flag_name === body.flag);
        if (!exp) return json({ ok: false, reason: "no experiment for flag" }, 404);
        const key = `events:${exp.id}:${body.variant}`;
        const counts = (await kv.get(key, "json")) ?? { exposures: 0, conversions: 0 };
        if (body.kind === "exposure") counts.exposures += 1;
        else counts.conversions += 1;
        await kv.put(key, JSON.stringify(counts));
        return json({ ok: true, counts });
      }

      // --- launch an experiment from a brief ---
      if (url.pathname === "/api/brief" && request.method === "POST") {
        const body: any = await request.json();
        if (!body.brief || typeof body.brief !== "string") return json({ error: "brief required" }, 400);
        const fs = new Flagsmith(env);
        const exp = await createExperiment(fs, kv, body.brief);
        return json({ ok: true, experiment: exp });
      }

      // --- manual monitor trigger ---
      if (url.pathname === "/api/monitor" && request.method === "POST") {
        const body: any = await request.json().catch(() => ({}));
        const fs = new Flagsmith(env);
        if (body.experiment_id) {
          const exp = await getExperiment(kv, body.experiment_id);
          if (!exp) return json({ error: "experiment not found" }, 404);
          if (exp.status === "shipped" || exp.status === "killed")
            return json({ error: `experiment is ${exp.status}; monitoring closed` }, 409);
          const card = await monitorOnce(fs, kv, exp);
          return json({ ok: true, verdict: card });
        }
        await runMonitorAll(env);
        return json({ ok: true });
      }

      // --- human decision ---
      if (url.pathname === "/api/decide" && request.method === "POST") {
        const body: any = await request.json();
        const exp = await getExperiment(kv, body.experiment_id);
        if (!exp) return json({ error: "experiment not found" }, 404);
        const card = await getLatestVerdict(kv, exp.id);
        if (!card || card.card_id !== body.card_id) return json({ error: "verdict card not found" }, 404);
        if (!["approved", "rejected"].includes(body.decision)) return json({ error: "decision must be approved|rejected" }, 400);
        const fs = new Flagsmith(env);
        await executeDecision(fs, kv, exp, card, body.decision, env.APPROVER_NAME || "calvin", body.reason);
        return json({ ok: true, card });
      }

      // --- state for the console UI ---
      if (url.pathname === "/api/state" && request.method === "GET") {
        const experiments = await listExperiments(kv);
        const out = [];
        for (const e of experiments) {
          const counts = [];
          for (const v of e.variants) {
            const c = (await kv.get(`events:${e.id}:${v}`, "json")) ?? { exposures: 0, conversions: 0 };
            counts.push({ name: v, ...c });
          }
          out.push({
            ...e,
            brief: undefined,
            environment_api_key: undefined,
            counts,
            latest_verdict: await getLatestVerdict(kv, e.id),
            audit: await getAudit(kv, e.id),
          });
        }
        return json({ experiments: out });
      }

      return json({ error: "not found" }, 404);
    } catch (e: any) {
      return json({ error: e.message ?? String(e) }, 500);
    }
  },

  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    await runMonitorAll(env);
  },
};
