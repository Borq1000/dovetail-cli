import { isDeepStrictEqual } from "node:util";
import {
  cachedModels,
  capabilityReport,
  validateControls,
} from "./capabilities.js";
import type { ModelDescriptor, Profile } from "./types.js";

function sameCatalog(a: Profile, b: Profile) {
  return (
    a.provider === b.provider &&
    a.baseURL === b.baseURL &&
    a.protocol === b.protocol &&
    a.apiKeyEnv === b.apiKeyEnv
  );
}

export function catalogProfile(
  profiles: Record<string, Profile>,
  name: string,
): string | undefined {
  if (Object.hasOwn(profiles, name)) return name;
  const matches = Object.entries(profiles).filter(
    ([, p]) => p.provider === name,
  );
  if (matches.some(([, p]) => !sameCatalog(p, matches[0][1])))
    throw Error("Multiple accounts for this provider. Use /models PROFILE");
  return matches[0]?.[0];
}

// Keep local tariffs attached to their individual profiles. Neither the
// provider's catalog time nor the model name establishes a current price.
export function registeredModels(
  profiles: Record<string, Profile>,
  source: Profile,
  models: ModelDescriptor[],
) {
  const available = new Set(models.map((m) => m.id));
  return Object.entries(profiles)
    .filter(([, p]) => sameCatalog(p, source) && available.has(p.model))
    .map(([id, p]) => {
      const { effective, policy, outputLimit } = capabilityReport(p);
      let blocked: string | undefined;
      try {
        validateControls(p);
      } catch (e) {
        blocked = String(e);
      }
      return {
        id,
        model: p.model,
        tariff: p.tariff ?? "unknown",
        effective,
        policy,
        outputLimit,
        blocked,
      };
    });
}

export function selectCatalogModel(source: Profile, model: string) {
  // Only copy the connection. A new model cannot inherit another model's
  // price, controls, assertions, favorite status or legacy transport defaults.
  const { provider, protocol, baseURL, apiKeyEnv } = source;
  const profile: Profile = {
    provider,
    protocol,
    baseURL,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    model,
    capabilities: {
      tools: "unknown",
      streaming: "unknown",
      streamingTools: "unknown",
      parallelTools: "unknown",
    },
  };
  const lookup = () => {
    const catalog = cachedModels(profile);
    if (!catalog)
      throw Error("No fresh catalog for this account. Run /models PROFILE");
    const row = catalog.models.find((m) => m.id === model);
    if (!row) throw Error("Unknown model ID in this catalog");
    return row;
  };
  const selected = lookup();
  return {
    profile,
    verify() {
      if (!isDeepStrictEqual(selected, lookup()))
        throw Error(
          "Catalog changed during confirmation. Select the model again",
        );
    },
  };
}
