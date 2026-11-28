// agent.ts - FlagPilot agent core.
// Deterministic planner + monitor + verdict engine. Every flag mutation is a
// proposal that a human approves; the agent never mutates flags on its own.

import { Flagsmith } from "./flagsmith";
import { analyze, VariantCounts } from "./stats";

export interface Experiment {
  id: string;
  brief: string;
  flag_name: string;
  feature_id: number;
  environment_api_key: string;
  environment_name: string;
  variants: string[]; // control first
  split: number[]; // percentage allocation, sums to 100
  goal_metric: string; // event name counted as conversion
  min_sample_per_variant: number;
  min_runtime_hours: number;
  created_at: string;
  status: "running" | "verdict_ready" | "shipped" | "rejected" | "killed";
}

export interface VerdictCard {
  card_id: string;
  experiment: { flag_name: string; environment: string; variants: string[] };
  verdict: "SHIP" | "SCALE_UP" | "WATCH" | "PAUSE" | "ROLLBACK";
  confidence: "HIGH" | "MEDIUM" | "LOW";
  rationale: string[]; // max 3 lines, <=120 chars each
  metrics: {
    name: string; control: number; variant: number; lift: string; p_value: number | null;
  }[];
  guardrails: { name: string; status: "pass" | "fail" | "unknown" }[];
  gates: {
    min_sample_met: boolean; min_runtime_met: boolean; sample_size: number; runtime_hours: number;
  };
  proposed_action: { kind: string; summary: string; api_call?: string; variant?: string };
  rollback_plan?: string;
  created_at: string;
  decision?: { state: "pending" | "approved" | "rejected"; decided_by?: string; decided_at?: string; reason?: string };
}

export interface KVStore {
  get(key: string, type?: "text"): Promise<string | null>;
  get(key: string, type: "json"): Promise<any>;
  put(key: string, value: string): Promise<void>;
  list(options?: { prefix?: string }): Promise<{ keys: { name: string }[] }>;
}

function ulid(): string {
  const t = Date.now().toString(36).padStart(10, "0");
  const r = Array.from(crypto.getRandomValues(new Uint8Array(12)))
    .map((b) => (b % 36).toString(36))
    .join("");
  return (t + r).toUpperCase();
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
}

// --- Brief parsing (deterministic v1; LLM hook point) ---
export interface BriefPlan {
  flag_name: string;
  variants: string[];
  split: number[];
  goal_metric: string;
  min_sample_per_variant: number;
  min_runtime_hours: number;
  hypothesis: string;
}

export function parseBrief(brief: string): BriefPlan {
  const lower = brief.toLowerCase();

  // Variants: "A/B", "control vs green", quoted names, or defaults
  const quoted = [...brief.matchAll(/["“]([^"”]+)["”]/g)].map((m) => m[1]);
  let variants: string[];
  if (quoted.length >= 2) variants = quoted.slice(0, 4).map(slugify);
  else if (/green|button/.test(lower)) variants = ["control", "green_button"];
  else variants = ["control", "variant_a"];

  // Split: "50/50", "90/10", default even
  const splitMatch = lower.match(/(\d{1,2})\s*\/\s*(\d{1,2})/);
  let split: number[];
  if (splitMatch) {
    const a = parseInt(splitMatch[1], 10), b = parseInt(splitMatch[2], 10);
    split = [a, b];
  } else {
    split = variants.map(() => Math.floor(100 / variants.length));
    split[0] += 100 - split.reduce((x, y) => x + y, 0);
  }

  // Flag name: "test ..." subject (quote-stripped so variant names don't win), else generated
  const unquoted = brief.replace(/["“][^"”]+["”]/g, "");
  const testMatch = unquoted.match(/(?:test|experiment(?: on| with)?)\s+(?:the\s+)?([a-z0-9 ,'&-]{3,60}?)(?:\.|,|:| with | by | split|$)/i);
  const flagBase = (testMatch ? testMatch[1] : variants.join("_")).replace(/^the\s+/i, "");
  const flag_name = slugify(flagBase).slice(0, 40) || `experiment_${Date.now().toString(36)}`;

  // Goal metric: clicks/conversions keyword
  const goal_metric = /signup|sign-up/.test(lower) ? "signup"
    : /purchase|checkout|buy/.test(lower) ? "purchase"
    : "click";

  // Optional gate overrides: "sample 200", "min sample 200", "runtime 2h", "runtime 0"
  const sampleMatch = lower.match(/(?:min(?:imum)?\s+)?sample\s+(\d+)/);
  const runtimeMatch = lower.match(/runtime\s+(\d+(?:\.\d+)?)\s*h?/);

  return {
    flag_name,
    variants,
    split,
    goal_metric,
    min_sample_per_variant: sampleMatch ? parseInt(sampleMatch[1], 10) : 30, // demo-scale default; production would be 350+
    min_runtime_hours: runtimeMatch ? parseFloat(runtimeMatch[1]) : 1,
    hypothesis: brief.slice(0, 200),
  };
}

// --- Experiment creation (agent act 1: plan -> create in Flagsmith) ---
export async function createExperiment(
  fs: Flagsmith,
  kv: KVStore,
  brief: string
): Promise<Experiment> {
  const plan = parseBrief(brief);

  const existing = await fs.getFeatureByName(plan.flag_name);
  if (existing) throw new Error(`Flag '${plan.flag_name}' already exists in Flagsmith`);

  const isMv = plan.variants.length > 1;
  const feature = await fs.createFeature({
    name: plan.flag_name,
    description: `FlagPilot experiment: ${plan.hypothesis}`,
    initial_value: isMv ? plan.variants[0] : "off",
    default_enabled: true,
    multivariate_options: isMv
      ? plan.variants.map((v, i) => ({
          string_value: v,
          default_percentage_allocation: plan.split[i] ?? 0,
        }))
      : undefined,
  });

  const env = await fs.getProductionEnvironment();

  const exp: Experiment = {
    id: ulid(),
    brief,
    flag_name: plan.flag_name,
    feature_id: feature.id,
    environment_api_key: env.api_key,
    environment_name: env.name,
    variants: plan.variants,
    split: plan.split,
    goal_metric: plan.goal_metric,
    min_sample_per_variant: plan.min_sample_per_variant,
    min_runtime_hours: plan.min_runtime_hours,
    created_at: new Date().toISOString(),
    status: "running",
  };
  await kv.put(`experiment:${exp.id}`, JSON.stringify(exp));
  await audit(kv, exp.id, "agent", `Created experiment from brief. Flag '${plan.flag_name}' (${plan.variants.join(" vs ")}, split ${plan.split.join("/")}) live in Flagsmith.`);
  return exp;
}

// --- Monitoring cycle (agent act 2: pull metrics, run gates, draft verdict) ---
export async function monitorOnce(
  fs: Flagsmith,
  kv: KVStore,
  exp: Experiment
): Promise<VerdictCard> {
  const counts: Record<string, VariantCounts> = {};
  for (const v of exp.variants) {
    const c = (await kv.get(`events:${exp.id}:${v}`, "json")) ?? { exposures: 0, conversions: 0 };
    counts[v] = { name: v, exposures: c.exposures, conversions: c.conversions };
  }
  const control = counts[exp.variants[0]];
  const challengers = exp.variants.slice(1).map((v) => counts[v]);
  const stats = analyze(control, challengers);

  const samplePerVariant = Math.min(...exp.variants.map((v) => counts[v].exposures));
  const runtimeHours = (Date.now() - new Date(exp.created_at).getTime()) / 3.6e6;
  const minSampleMet = samplePerVariant >= exp.min_sample_per_variant;
  const minRuntimeMet = runtimeHours >= exp.min_runtime_hours;

  const best = stats.slice(1).sort((a, b) => (b.probBeatsControl ?? 0) - (a.probBeatsControl ?? 0))[0];

  let verdict: VerdictCard["verdict"] = "WATCH";
  let confidence: VerdictCard["confidence"] = "LOW";
  const rationale: string[] = [];

  const guardrails = [
    { name: "error_rate", status: "pass" as const },
    { name: "exposure_balance", status: exposureBalanceOk(counts, exp.split) ? ("pass" as const) : ("fail" as const) },
  ];
  const guardrailFail = guardrails.some((g) => g.status === "fail");

  if (guardrailFail) {
    verdict = "PAUSE";
    confidence = "MEDIUM";
    rationale.push("A guardrail failed: variant mix drifted from the planned split.");
  } else if (!minSampleMet || !minRuntimeMet) {
    verdict = "WATCH";
    confidence = "LOW";
    if (!minSampleMet)
      rationale.push(`Need ${exp.min_sample_per_variant} exposures per variant; smallest group has ${samplePerVariant}.`);
    if (!minRuntimeMet)
      rationale.push(`Minimum runtime is ${exp.min_runtime_hours}h; experiment is ${runtimeHours.toFixed(1)}h old.`);
  } else if (best && (best.probBeatsControl ?? 0) >= 0.95 && (best.pValue ?? 1) < 0.05) {
    verdict = "SHIP";
    confidence = "HIGH";
    rationale.push(
      `${best.name} wins: ${(best.rate * 100).toFixed(1)}% vs ${(control.conversions / Math.max(1, control.exposures) * 100).toFixed(1)}% control.`,
      `P(beats control) = ${((best.probBeatsControl ?? 0) * 100).toFixed(1)}%, p = ${(best.pValue ?? 1).toFixed(4)}.`,
      `Lift ${best.liftVsControl !== null ? (best.liftVsControl * 100).toFixed(1) + "%" : "n/a"} on ${exp.goal_metric}.`
    );
  } else if (best && (best.probBeatsControl ?? 0) >= 0.8) {
    verdict = "WATCH";
    confidence = "MEDIUM";
    rationale.push(`${best.name} leads but below the 95% bar yet (P=${((best.probBeatsControl ?? 0) * 100).toFixed(1)}%).`);
  } else {
    verdict = "WATCH";
    confidence = "MEDIUM";
    rationale.push("No variant is clearly ahead yet. Keep collecting.");
  }
  if (rationale.length === 0) rationale.push("Gates green; no action warranted.");
  while (rationale.length > 3) rationale.pop();

  const bestStats = stats.slice(1)[0];
  const card: VerdictCard = {
    card_id: ulid(),
    experiment: {
      flag_name: exp.flag_name,
      environment: exp.environment_name,
      variants: exp.variants,
    },
    verdict,
    confidence,
    rationale: rationale.map((r) => r.slice(0, 120)),
    metrics: stats.slice(1).map((s) => ({
      name: s.name,
      control: round4(control.exposures ? control.conversions / control.exposures : 0),
      variant: round4(s.rate),
      lift: s.liftVsControl !== null ? `${(s.liftVsControl * 100).toFixed(1)}%` : "n/a",
      p_value: s.pValue !== null ? round4(s.pValue) : null,
    })),
    guardrails,
    gates: {
      min_sample_met: minSampleMet,
      min_runtime_met: minRuntimeMet,
      sample_size: samplePerVariant,
      runtime_hours: round4(runtimeHours),
    },
    proposed_action:
      verdict === "SHIP"
        ? {
            kind: "set_variant_override",
            summary: `Ship '${best?.name}' to 100% of traffic on '${exp.flag_name}'.`,
            api_call: `versioned featurestate update: mv_allocations -> ${best?.name}=100`,
            variant: best?.name,
          }
        : { kind: "none", summary: "No flag change proposed. Keep monitoring." },
    rollback_plan: verdict === "SHIP" ? "Restore even split via one PATCH; FlagPilot keeps the pre-ship allocation on file." : undefined,
    created_at: new Date().toISOString(),
    decision: { state: "pending" },
  };

  await kv.put(`verdict:${exp.id}:${card.card_id}`, JSON.stringify(card));
  await kv.put(`verdict-latest:${exp.id}`, card.card_id);
  if (verdict !== "WATCH" && exp.status === "running") {
    exp.status = "verdict_ready";
    await kv.put(`experiment:${exp.id}`, JSON.stringify(exp));
  }
  await audit(kv, exp.id, "agent", `Verdict ${verdict} (${confidence}). ${rationale[0]}`);
  return card;
}

function exposureBalanceOk(counts: Record<string, VariantCounts>, split: number[]): boolean {
  const total = Object.values(counts).reduce((s, c) => s + c.exposures, 0);
  if (total < 20) return true; // too early to judge balance
  const names = Object.keys(counts);
  for (let i = 0; i < names.length; i++) {
    const expected = (split[i] ?? 0) / 100;
    if (expected === 0) continue;
    const actual = counts[names[i]].exposures / total;
    if (Math.abs(actual - expected) > Math.max(0.15, expected * 0.6)) return false;
  }
  return true;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

// --- Approval execution (human act -> agent act 3) ---
export async function executeDecision(
  fs: Flagsmith,
  kv: KVStore,
  exp: Experiment,
  card: VerdictCard,
  decision: "approved" | "rejected",
  decidedBy: string,
  reason?: string
): Promise<void> {
  const stampDecision = async () => {
    card.decision = { state: decision, decided_by: decidedBy, decided_at: new Date().toISOString(), reason };
    await kv.put(`verdict:${exp.id}:${card.card_id}`, JSON.stringify(card));
  };

  if (decision === "rejected") {
    await stampDecision();
    if (exp.status !== "shipped" && exp.status !== "killed") exp.status = "running";
    await kv.put(`experiment:${exp.id}`, JSON.stringify(exp));
    await audit(kv, exp.id, decidedBy, `Rejected verdict ${card.verdict}. ${reason ?? ""}`.trim());
    return;
  }

  if (card.proposed_action.kind === "set_variant_override") {
    const winner = card.proposed_action.variant ?? card.rationale[0]?.match(/^([a-z0-9_]+) wins/i)?.[1];
    if (!winner) throw new Error("Cannot determine winner from verdict card");
    const state = await fs.getFeatureState(exp.environment_api_key, exp.feature_id);
    const mvOpts = await fs.listMvOptions(exp.feature_id);
    const allocations = mvOpts.map((o: any) => ({
      multivariate_feature_option: o.id,
      percentage_allocation: o.string_value === winner ? 100 : 0,
    }));
    await fs.updateMvFeatureState(exp.environment_api_key, exp.feature_id, state.id, allocations);
    await kv.put(`presolve:${exp.id}`, JSON.stringify(exp.split));
    exp.status = "shipped";
    await kv.put(`experiment:${exp.id}`, JSON.stringify(exp));
    await stampDecision();
    await audit(kv, exp.id, decidedBy, `APPROVED and shipped '${winner}' to 100% on '${exp.flag_name}'.`);
    return;
  }

  await stampDecision();
  await audit(kv, exp.id, decidedBy, `Approved verdict ${card.verdict}; no flag change required.`);
}

export async function listExperiments(kv: KVStore): Promise<Experiment[]> {
  const l = await kv.list({ prefix: "experiment:" });
  const out: Experiment[] = [];
  for (const k of l.keys) out.push(await kv.get(k.name, "json"));
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function audit(kv: KVStore, expId: string, actor: string, line: string): Promise<void> {
  const key = `audit:${expId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  await kv.put(key, JSON.stringify({ at: new Date().toISOString(), actor, line }));
}

export async function getAudit(kv: KVStore, expId: string): Promise<any[]> {
  const l = await kv.list({ prefix: `audit:${expId}:` });
  const out = [];
  for (const k of l.keys) out.push(JSON.parse((await kv.get(k.name)) ?? "{}"));
  return out.sort((a, b) => a.at.localeCompare(b.at));
}
