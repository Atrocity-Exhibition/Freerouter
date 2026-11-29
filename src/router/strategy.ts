import type { DatabaseSync } from "node:sqlite";
import { type Config, ROUTING_STRATEGIES, type RoutingStrategy } from "../config/schema";
import type { ResolvedModel } from "../gateway/resolve";
import { getModelUsageMetrics, type ModelUsageMetrics } from "../store/usage";

export interface StrategyMetadata {
  label: string;
  description: string;
}

export const ROUTING_STRATEGY_INFO: Record<RoutingStrategy, StrategyMetadata> = {
  priority: {
    label: "priority",
    description: "Try candidates in your configured order with session stickiness.",
  },
  "fill-first": {
    label: "fill-first",
    description: "Always start from the first available model until it cools down or fails.",
  },
  auto: {
    label: "auto",
    description: "Score candidates live by success rate, latency, context window, and tools.",
  },
  "context-optimized": {
    label: "context-optimized",
    description: "Try the largest known context window first.",
  },
  "least-used": {
    label: "least-used",
    description: "Pick the model with the fewest recorded requests.",
  },
  lkgp: {
    label: "lkgp",
    description: "Try the last known successful model first, then keep priority order.",
  },
  p2c: {
    label: "p2c",
    description: "Sample two models and put the better success-rate/latency model first.",
  },
  "round-robin": {
    label: "round-robin",
    description: "Rotate through models in order (3 successes per model by default).",
  },
  random: {
    label: "random",
    description: "Shuffle candidates on every request.",
  },
  "strict-random": {
    label: "strict-random",
    description: "Deal from a shuffled deck so each model leads once before repeating.",
  },
};

export interface RoundRobinState {
  index: number;
  streak: number;
  lastModel?: string;
}

export class StrategyRuntimeState {
  readonly stickyTarget = new Map<string, string>();
  readonly lastGood = new Map<string, { canonical: string; providerId: string }>();
  readonly roundRobin = new Map<string, RoundRobinState>();
  readonly deck = new Map<string, string[]>();

  recordSuccess(routeKey: string, candidate: ResolvedModel, totalCandidates: number): void {
    this.stickyTarget.set(routeKey, candidate.canonical);
    this.lastGood.set(routeKey, {
      canonical: candidate.canonical,
      providerId: candidate.provider.id,
    });

    if (totalCandidates > 0) {
      const current = this.roundRobin.get(routeKey) ?? { index: 0, streak: 0 };
      const sameModel = current.lastModel === candidate.canonical;
      const streak = sameModel ? current.streak + 1 : 1;
      if (streak >= 3) {
        this.roundRobin.set(routeKey, {
          index: (current.index + 1) % totalCandidates,
          streak: 0,
          lastModel: undefined,
        });
      } else {
        this.roundRobin.set(routeKey, {
          index: current.index % totalCandidates,
          streak,
          lastModel: candidate.canonical,
        });
      }
    }
  }
}

export function routeStrategyFor(config: Config, requested: string): RoutingStrategy {
  if (requested === "free/auto") {
    return config.auto_strategy;
  }
  if (requested.startsWith("freerouter/")) {
    const name = requested.slice("freerouter/".length);
    return Object.hasOwn(config.route_strategies, name)
      ? (config.route_strategies[name] ?? "priority")
      : "priority";
  }
  return "priority";
}

export function listRoutingStrategies(): Array<{
  id: RoutingStrategy;
  label: string;
  description: string;
}> {
  return ROUTING_STRATEGIES.map((id) => ({
    id,
    ...ROUTING_STRATEGY_INFO[id],
  }));
}

export interface OrderCandidatesOptions {
  strategy: RoutingStrategy;
  routeKey: string;
  candidates: ResolvedModel[];
  db?: DatabaseSync;
  runtime?: StrategyRuntimeState;
  rng?: () => number;
  now?: Date;
}

export function orderCandidates(options: OrderCandidatesOptions): ResolvedModel[] {
  const { strategy, routeKey, candidates } = options;
  if (candidates.length <= 1 || strategy === "fill-first") {
    return [...candidates];
  }

  const rng = options.rng ?? Math.random;
  const runtime = options.runtime;
  const now = options.now ?? new Date();
  const usage =
    options.db && needsUsageMetrics(strategy)
      ? getModelUsageMetrics(options.db, 24, now)
      : new Map<string, ModelUsageMetrics>();

  switch (strategy) {
    case "priority":
      return orderSticky(candidates, runtime?.stickyTarget.get(routeKey));
    case "auto":
      return orderByScore(candidates, usage, now);
    case "context-optimized":
      return orderByContext(candidates);
    case "least-used":
      return orderByLeastUsed(candidates, usage);
    case "lkgp":
      return orderByLkgp(candidates, usage, runtime?.lastGood.get(routeKey));
    case "p2c":
      return orderByP2c(candidates, usage, rng);
    case "round-robin":
      return orderByRoundRobin(candidates, runtime?.roundRobin.get(routeKey));
    case "random":
      return shuffleCopy(candidates, rng);
    case "strict-random":
      return orderByStrictRandom(candidates, routeKey, runtime, rng);
  }
}

function needsUsageMetrics(strategy: RoutingStrategy): boolean {
  return (
    strategy === "auto" || strategy === "least-used" || strategy === "lkgp" || strategy === "p2c"
  );
}

function orderSticky(candidates: ResolvedModel[], stickyCanonical?: string): ResolvedModel[] {
  if (!stickyCanonical) {
    return [...candidates];
  }
  const idx = candidates.findIndex((candidate) => candidate.canonical === stickyCanonical);
  if (idx <= 0) {
    return [...candidates];
  }
  const sticky = candidates[idx];
  if (!sticky) {
    return [...candidates];
  }
  return [sticky, ...candidates.slice(0, idx), ...candidates.slice(idx + 1)];
}

function orderByContext(candidates: ResolvedModel[]): ResolvedModel[] {
  return candidates
    .map((candidate, index) => ({
      candidate,
      index,
      context: candidate.model.context_length ?? -1,
    }))
    .sort((a, b) => b.context - a.context || a.index - b.index)
    .map((entry) => entry.candidate);
}

function orderByLeastUsed(
  candidates: ResolvedModel[],
  usage: Map<string, ModelUsageMetrics>,
): ResolvedModel[] {
  return candidates
    .map((candidate, index) => ({
      candidate,
      index,
      requests: usage.get(candidate.canonical)?.requests ?? 0,
    }))
    .sort((a, b) => a.requests - b.requests || a.index - b.index)
    .map((entry) => entry.candidate);
}

function orderByLkgp(
  candidates: ResolvedModel[],
  usage: Map<string, ModelUsageMetrics>,
  runtimeGood?: { canonical: string; providerId: string },
): ResolvedModel[] {
  if (runtimeGood) {
    const exactIdx = candidates.findIndex((c) => c.canonical === runtimeGood.canonical);
    if (exactIdx >= 0) {
      const picked = candidates[exactIdx];
      if (picked) {
        return [picked, ...candidates.slice(0, exactIdx), ...candidates.slice(exactIdx + 1)];
      }
    }
    const providerIdx = candidates.findIndex((c) => c.provider.id === runtimeGood.providerId);
    if (providerIdx >= 0) {
      const picked = candidates[providerIdx];
      if (picked) {
        return [picked, ...candidates.slice(0, providerIdx), ...candidates.slice(providerIdx + 1)];
      }
    }
  }

  let bestIdx = -1;
  let bestTs = "";
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!candidate) continue;
    const ts = usage.get(candidate.canonical)?.lastSuccessTs;
    if (ts && ts > bestTs) {
      bestTs = ts;
      bestIdx = i;
    }
  }
  if (bestIdx <= 0) {
    return [...candidates];
  }
  const best = candidates[bestIdx];
  if (!best) {
    return [...candidates];
  }
  return [best, ...candidates.slice(0, bestIdx), ...candidates.slice(bestIdx + 1)];
}

function scoreAutoCandidate(
  candidate: ResolvedModel,
  metrics: ModelUsageMetrics | undefined,
  now: Date,
): number {
  const requests = metrics?.requests ?? 0;
  const successes = metrics?.successes ?? 0;
  const successScore = requests > 0 ? (successes / requests) * 40 : 30;

  const avgLatency = metrics?.avgLatencyMs ?? null;
  const latencyScore = avgLatency !== null ? 25 * (1 / (1 + Math.max(0, avgLatency) / 2000)) : 12.5;

  const contextLength = candidate.model.context_length ?? 0;
  const contextScore = Math.min(15, (Math.max(0, contextLength) / 131_072) * 15);

  const toolsScore = candidate.model.supports_tools === 1 ? 10 : 0;

  let recencyScore = 0;
  if (metrics?.lastSuccessTs) {
    const ageMs = Math.max(0, now.getTime() - new Date(metrics.lastSuccessTs).getTime());
    const ageHours = ageMs / (60 * 60 * 1000);
    recencyScore = Math.max(0, 10 * (1 - ageHours / 24));
  }

  return successScore + latencyScore + contextScore + toolsScore + recencyScore;
}

function orderByScore(
  candidates: ResolvedModel[],
  usage: Map<string, ModelUsageMetrics>,
  now: Date,
): ResolvedModel[] {
  return candidates
    .map((candidate, index) => ({
      candidate,
      index,
      score: scoreAutoCandidate(candidate, usage.get(candidate.canonical), now),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.candidate);
}

function scoreP2cCandidate(metrics: ModelUsageMetrics | undefined): number {
  const requests = metrics?.requests ?? 0;
  const successes = metrics?.successes ?? 0;
  const successScore = requests > 0 ? (successes / requests) * 70 : 52.5;
  const avgLatency = metrics?.avgLatencyMs ?? null;
  const latencyScore = avgLatency !== null ? 30 * (1 / (1 + Math.max(0, avgLatency) / 2000)) : 15;
  return successScore + latencyScore;
}

function orderByP2c(
  candidates: ResolvedModel[],
  usage: Map<string, ModelUsageMetrics>,
  rng: () => number,
): ResolvedModel[] {
  if (candidates.length <= 2) {
    return candidates
      .map((candidate, index) => ({
        candidate,
        index,
        score: scoreP2cCandidate(usage.get(candidate.canonical)),
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((entry) => entry.candidate);
  }
  const firstIdx = Math.floor(clampUnit(rng()) * candidates.length);
  let secondIdx = Math.floor(clampUnit(rng()) * (candidates.length - 1));
  if (secondIdx >= firstIdx) {
    secondIdx += 1;
  }

  const first = candidates[firstIdx];
  const second = candidates[secondIdx];
  if (!first || !second) {
    return [...candidates];
  }

  const firstScore = scoreP2cCandidate(usage.get(first.canonical));
  const secondScore = scoreP2cCandidate(usage.get(second.canonical));
  const [winner, loser] =
    secondScore > firstScore || (secondScore === firstScore && secondIdx < firstIdx)
      ? [second, first]
      : [first, second];

  const rest = candidates.filter((candidate) => candidate !== winner && candidate !== loser);
  return [winner, loser, ...rest];
}

function orderByRoundRobin(candidates: ResolvedModel[], state?: RoundRobinState): ResolvedModel[] {
  const start = state ? state.index % candidates.length : 0;
  if (start === 0) {
    return [...candidates];
  }
  return [...candidates.slice(start), ...candidates.slice(0, start)];
}

function orderByStrictRandom(
  candidates: ResolvedModel[],
  routeKey: string,
  runtime: StrategyRuntimeState | undefined,
  rng: () => number,
): ResolvedModel[] {
  const byCanonical = new Map(candidates.map((candidate) => [candidate.canonical, candidate]));
  let deck = (runtime?.deck.get(routeKey) ?? []).filter((name) => byCanonical.has(name));
  if (deck.length === 0) {
    deck = shuffleCopy(candidates, rng).map((candidate) => candidate.canonical);
  }

  const leadName = deck.shift();
  if (runtime) {
    runtime.deck.set(routeKey, deck);
  }
  const lead = leadName ? byCanonical.get(leadName) : undefined;
  if (!lead) {
    return shuffleCopy(candidates, rng);
  }
  const remaining = shuffleCopy(
    candidates.filter((candidate) => candidate.canonical !== lead.canonical),
    rng,
  );
  return [lead, ...remaining];
}

function shuffleCopy<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(clampUnit(rng()) * (i + 1));
    const current = copy[i];
    const swap = copy[j];
    if (current !== undefined && swap !== undefined) {
      copy[i] = swap;
      copy[j] = current;
    }
  }
  return copy;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  if (value >= 1) return 0.999999999;
  return value;
}
