// flagsmith.ts - Flagsmith Management API client (REST; the MCP server wraps
// this same surface). Auth: org API key in the Authorization header.
// https://docs.flagsmith.com/clients/rest

export interface FlagsmithEnv {
  FLAGSMITH_API_KEY: string; // org API key (ser.xxx)
  FLAGSMITH_API_BASE?: string; // default https://api.flagsmith.com/api/v1
  FLAGSMITH_PROJECT_ID: string; // 53983
  FLAGSMITH_ENVIRONMENT_ID?: string; // resolved lazily (Production)
  FLAGSMITH_ENVIRONMENT_API_KEY?: string; // client-side env key for the demo page
}

const DEFAULT_BASE = "https://api.flagsmith.com/api/v1";

// The v2 versioning endpoint wants the typed dict shape; the read endpoints
// return the raw value.
function toTypedFeatureStateValue(v: any): any {
  if (v && typeof v === "object" && "type" in v) return v;
  if (typeof v === "boolean") return { type: "bool", boolean_value: v };
  if (typeof v === "number") return { type: "int", integer_value: v };
  return { type: "unicode", string_value: String(v ?? "") };
}

export class Flagsmith {
  private base: string;
  private key: string;
  public projectId: number;

  constructor(env: FlagsmithEnv) {
    this.base = (env.FLAGSMITH_API_BASE || DEFAULT_BASE).replace(/\/$/, "");
    this.key = env.FLAGSMITH_API_KEY;
    this.projectId = parseInt(env.FLAGSMITH_PROJECT_ID, 10);
  }

  private async req(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Api-Key ${this.key}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Flagsmith ${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  // --- environments ---
  async getProductionEnvironment(): Promise<{ id: number; api_key: string; name: string }> {
    const envs = await this.req("GET", `/environments/?project=${this.projectId}`);
    const list = envs.results ?? envs;
    const prod =
      list.find((e: any) => /prod/i.test(e.name)) ?? list[0];
    if (!prod) throw new Error("No Flagsmith environment found for project");
    return prod;
  }

  // --- features (flags) ---
  async listFeatures(): Promise<any[]> {
    const r = await this.req("GET", `/projects/${this.projectId}/features/`);
    return r.results ?? r;
  }

  async getFeatureByName(name: string): Promise<any | null> {
    const all = await this.listFeatures();
    return all.find((f: any) => f.name === name) ?? null;
  }

  async createFeature(input: {
    name: string;
    description?: string;
    initial_value?: string;
    default_enabled?: boolean;
    multivariate_options?: { string_value: string; default_percentage_allocation: number }[];
  }): Promise<any> {
    return this.req("POST", `/projects/${this.projectId}/features/`, {
      project: this.projectId,
      type: input.multivariate_options ? "MULTIVARIATE" : "STANDARD",
      ...input,
    });
  }

  // Resolve the numeric environment id (needed by the v2 versioning endpoints)
  async resolveEnvironmentId(apiKey: string): Promise<number> {
    const envs = await this.req("GET", `/environments/?project=${this.projectId}`);
    const list = envs.results ?? envs;
    const env = list.find((e: any) => e.api_key === apiKey);
    if (!env) throw new Error(`No environment with api_key ${apiKey}`);
    return env.id;
  }

  // v2 versioning write path: create a version with feature_states_to_update, then publish.
  private async versionedFeatureStateUpdate(
    envPk: number,
    featureId: number,
    featureState: any,
    patch: {
      enabled?: boolean;
      feature_state_value?: any;
      multivariate_feature_state_values?: { multivariate_feature_option: number; percentage_allocation: number }[];
    }
  ): Promise<void> {
    const rawFsv = patch.feature_state_value ?? featureState.feature_state_value;
    const update: any = {
      id: featureState.id,
      enabled: patch.enabled ?? featureState.enabled,
      feature_state_value: toTypedFeatureStateValue(rawFsv),
    };
    if (patch.multivariate_feature_state_values) {
      update.multivariate_feature_state_values = patch.multivariate_feature_state_values;
    }
    const version = await this.req(
      "POST",
      `/environments/${envPk}/features/${featureId}/versions/`,
      { feature_states_to_update: [update] }
    );
    await this.req(
      "POST",
      `/environments/${envPk}/features/${featureId}/versions/${version.uuid}/publish/`
    );
  }

  // --- environment feature state ---
  async getFeatureState(envApiKey: string, featureId: number): Promise<any> {
    const states = await this.req(
      "GET",
      `/environments/${envApiKey}/featurestates/?feature=${featureId}`
    );
    const list = states.results ?? states;
    return list.find((s: any) => !s.identity && !s.feature_segment) ?? list[0];
  }

  async updateFeatureState(
    envApiKey: string,
    featureStateId: number,
    patch: { enabled?: boolean; feature_state_value?: string }
  ): Promise<any> {
    return this.req("PATCH", `/environments/${envApiKey}/featurestates/${featureStateId}/`, patch);
  }

  // Ship a variant: set MV allocations on the environment's default feature
  // state. Handles both legacy (PATCH) and v2-versioned environments.
  async updateMvFeatureState(
    envApiKey: string,
    featureId: number,
    featureStateId: number,
    mvOptions: { multivariate_feature_option: number; percentage_allocation: number }[]
  ): Promise<any> {
    try {
      return await this.req("PATCH", `/environments/${envApiKey}/featurestates/${featureStateId}/`, {
        multivariate_feature_state_values: mvOptions,
      });
    } catch (e: any) {
      if (!/v2 feature versioning/.test(e.message)) throw e;
      const featureState = await this.getFeatureState(envApiKey, featureId);
      const envPk = await this.resolveEnvironmentId(envApiKey);
      await this.versionedFeatureStateUpdate(envPk, featureId, featureState, {
        multivariate_feature_state_values: mvOptions,
      });
      return { versioned: true };
    }
  }

  async listMvOptions(featureId: number): Promise<any[]> {
    const r = await this.req(
      "GET",
      `/projects/${this.projectId}/features/${featureId}/mv-options/`
    );
    return r.results ?? r;
  }
}
