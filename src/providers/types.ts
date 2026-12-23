import type { Picture } from "./png.js";

export type Support = "unknown" | "yes" | "no";
export interface Capabilities {
  tools: Support;
  streaming: Support;
  streamingTools: Support;
  parallelTools: Support;
  images: Support;
  structuredOutput: Support;
  promptCaching?: Support;
  thinking?: Support;
  temperature?: Support;
  parameters?: string[];
  effort: string[];
  contextTokens?: number;
  maxOutputTokens?: number;
}
export interface Tariff {
  currency: string;
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  ceiling?: {
    maxRequestMicros: number;
    expiresAt: string;
    model: string;
    baseURL: string;
    protocol: string;
  };
  source?: string;
  version?: string;
}
export interface Profile {
  provider: string;
  protocol: string;
  model: string;
  baseURL: string;
  apiKeyEnv?: string;
  favorite?: boolean;
  thinking?: boolean;
  effort?: string;
  capabilities?: Partial<Capabilities>;
  promptCache?: {
    model: string;
    format: "responses-explicit";
    mode: "off" | "system";
  };
  params?: Record<string, unknown>;
  timeoutMs?: number;
  tariff?: Tariff;
}
export interface Profiles {
  version: 1;
  defaultProfile: string;
  profiles: Record<string, Profile>;
}
export interface Usage {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  reasoning?: number;
}
export interface Call {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}
export interface Message {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  calls?: Call[];
  callId?: string;
  native?: unknown[];
}
export interface ModelRequest {
  outputSchema?: Record<string, unknown>;
  /** Ephemeral single-turn visual input. Never present in dialogue history. */
  image?: Picture | [Picture, Picture];
  toolChoice?: "required";
  messages: Message[];
  tools?: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }[];
  maxOutputTokens?: number;
}
export type ModelEvent =
  | { type: "text.delta"; text: string }
  | { type: "tool.delta"; index: number; delta: string }
  | { type: "tool.complete"; call: Call }
  | { type: "usage"; usage: Usage; retries?: number }
  | { type: "completed"; native?: unknown[]; retries?: number }
  | { type: "error"; message: string; rejected?: true; retries?: number }
  | { type: "cancelled"; retries?: number; rejected?: true };
export interface ModelDescriptor {
  id: string;
  capabilities?: Partial<Capabilities>;
}
export interface TokenEstimate {
  input: number;
  output: number;
}
export interface Probe extends Capabilities {
  usage?: Usage;
  durationMs: number;
  cost?: number;
  costBasis?: "conservative-estimate" | "tariff-estimate";
  currency?: string;
  time: string;
}
interface ProbeTiming {
  durationMs: number;
  firstMs?: number;
  completed: boolean;
  retries?: number;
}
export type HttpObserver = (receipt: {
  request: string;
  number: number;
  started: number;
  result: "intent" | "withheld" | "headers" | "timeout" | "aborted" | "network";
  time?: number;
  status?: number;
  retryAfterMs?: number;
  bodyError?: "timeout" | "aborted" | "incomplete";
  failedAt?: number;
}) => void;
export interface ProbeHooks {
  observeHttp?(key: string): HttpObserver;
  beforeDispatch?(key: string): void;
  reserve(estimate: TokenEstimate): string;
  unknown?(key: string, meta: ProbeTiming): void;
  settle(
    key: string,
    usage: Usage,
    meta: ProbeTiming & {
      probe: true;
      model: string;
      rejected?: true;
    },
  ): void;
}
export interface ProviderAdapter {
  listModels(
    signal: AbortSignal,
    observe?: HttpObserver,
  ): Promise<ModelDescriptor[]>;
  probe(
    modelId: string,
    signal: AbortSignal,
    hooks?: ProbeHooks,
  ): Promise<Capabilities>;
  estimate(request: ModelRequest): TokenEstimate;
  generate(
    request: ModelRequest,
    signal: AbortSignal,
  ): AsyncIterable<ModelEvent>;
}
