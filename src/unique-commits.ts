import type { DurableObjectStorage } from "@alchemy.run/cloudflare/Workers/DurableObjectStorage";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { GlobalAiQuota } from "./ai-quota.ts";
import { CommitGenerator } from "./commit-generator.ts";
import quotes from "./quotes.ts";

const retentionMs = 365 * 24 * 60 * 60 * 1000;
const windowMs = 60_000;
const maxGeneratedHistory = 100;
const maxCatalogExamples = 40;
const maxGeneratedExamples = 40;
const maxPromptBytes = 35_000;
const catalog = [...new Set(quotes.map((quote) => quote.trim()))];
const catalogSet = new Set(catalog);
const textEncoder = new TextEncoder();
const historySchema = Schema.Struct({
  expiresAt: Schema.Number,
  messages: Schema.Array(Schema.String),
});
const limitsSchema = Schema.Array(Schema.Number);

/** Serializable outcomes returned by the per-IP history RPC. */
export type CommitOutcome =
  | { readonly status: "ok"; readonly message: string }
  | { readonly status: "limited"; readonly retryAfter: number }
  | { readonly status: "unavailable" };

const appendHistory = (existing: readonly string[], message: string): string[] => {
  const seenCatalog: string[] = [];
  const seenCatalogSet = new Set<string>();
  const generated: string[] = [];

  for (const item of existing) {
    if (catalogSet.has(item)) {
      if (!seenCatalogSet.has(item)) {
        seenCatalogSet.add(item);
        seenCatalog.push(item);
      }
    } else if (item !== message) {
      generated.push(item);
    }
  }

  if (catalogSet.has(message)) {
    if (!seenCatalogSet.has(message)) seenCatalog.push(message);
  } else {
    generated.push(message);
  }

  return [...seenCatalog, ...generated.slice(-maxGeneratedHistory)];
};

const sampleCatalog = Effect.gen(function* () {
  if (catalog.length <= maxCatalogExamples) return catalog;
  const pool = [...catalog];
  const sample: string[] = [];
  for (let i = 0; i < maxCatalogExamples; i++) {
    const index = yield* Random.nextIntBetween(i, pool.length);
    const chosen = pool[index]!;
    pool[index] = pool[i]!;
    sample.push(chosen);
  }
  return sample;
});

const buildExamples = (historyMessages: readonly string[]) =>
  Effect.gen(function* () {
    const catalogSample = yield* sampleCatalog;
    const recentGenerated = historyMessages
      .filter((message) => !catalogSet.has(message))
      .slice(-maxGeneratedExamples);
    const combined = [...new Set([...catalogSample, ...recentGenerated])];
    while (
      combined.length > 1 &&
      textEncoder.encode(JSON.stringify(combined)).length > maxPromptBytes
    ) {
      combined.pop();
    }
    return combined;
  });

/** Build the history handlers against the current Durable Object and generator services. */
export const uniqueCommits = Effect.fnUntraced(function* (storage: DurableObjectStorage) {
  const generator = yield* CommitGenerator;
  const globalQuota = yield* GlobalAiQuota;

  return Effect.gen(function* () {
    // Serialize inference as well as storage: an AI await releases DO input gates.
    const lock = yield* Semaphore.make(1);
    const readHistory = Effect.gen(function* () {
      const stored = yield* storage.get("history");
      return stored === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(historySchema)(stored).pipe(Effect.orDie);
    });
    const readLimits = Effect.gen(function* () {
      const stored = yield* storage.get("limits");
      return stored === undefined
        ? []
        : yield* Schema.decodeUnknownEffect(limitsSchema)(stored).pipe(Effect.orDie);
    });
    const scheduleCleanup = Effect.fnUntraced(function* (at: number) {
      const alarm = yield* storage.getAlarm();
      yield* storage.setAlarm(Math.min(alarm ?? at, at));
    });
    // Called only while holding the instance lock. Check per-IP first, then reserve
    // global quota, then persist the per-IP timestamp before inference (including failures).
    const reserve = Effect.fnUntraced(function* () {
      const now = yield* Clock.currentTimeMillis;
      const stored = yield* readLimits;
      const timestamps = stored.filter((at) => at > now - windowMs);
      if (timestamps.length >= 5) {
        const oldest = Math.min(...timestamps);
        return {
          status: "limited",
          retryAfter: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
        } as const;
      }
      const globalAllowance = yield* globalQuota
        .reserve()
        .pipe(Effect.catch(() => Effect.succeed({ status: "unavailable" } as const)));
      if (globalAllowance.status !== "allowed") return globalAllowance;

      const recordedAt = yield* Clock.currentTimeMillis;
      const active = timestamps.filter((at) => at > recordedAt - windowMs);
      active.push(recordedAt);
      yield* scheduleCleanup(recordedAt + windowMs);
      yield* storage.put("limits", active);
      return { status: "allowed" } as const;
    });

    // One request owns at most three attempts and one shared 15-second budget.
    // Reserve each attempt separately so retries cannot bypass per-IP or global limits.
    const generate = Effect.fn("commits.generateWithRetries")(
      function* (
        examples: readonly string[],
      ): Effect.fn.Return<CommitOutcome, never, RuntimeContext> {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) yield* Effect.sleep(attempt * 250);
          const allowance = yield* reserve();
          if (allowance.status !== "allowed") return allowance;
          yield* Effect.annotateCurrentSpan("generation.attempts", attempt + 1);
          const result = yield* generator.generate(examples).pipe(Effect.result);
          if (result._tag === "Success") return { status: "ok", message: result.success };
          yield* Effect.annotateCurrentSpan("generation.failure_reason", result.failure.reason);
          // Bad input will not improve on a retry; don't spend the remaining allowance.
          if (result.failure.reason === "invalid-examples") break;
        }
        return { status: "unavailable" };
      },
      Effect.timeout("15 seconds"),
      Effect.catchTag("TimeoutError", () =>
        Effect.annotateCurrentSpan("generation.failure_reason", "timeout").pipe(
          Effect.as({ status: "unavailable" } as const),
        ),
      ),
    );

    return {
      next: Effect.fn("commits.next")(function* (): Effect.fn.Return<
        CommitOutcome,
        never,
        RuntimeContext
      > {
        const now = yield* Clock.currentTimeMillis;
        const stored = yield* readHistory;
        const history =
          stored !== undefined && stored.expiresAt > now
            ? stored
            : { expiresAt: now + retentionMs, messages: [] };
        // Set cleanup before writing history, including on failed inference.
        yield* scheduleCleanup(history.expiresAt);
        const seen = new Set(history.messages);
        const remaining = catalog.filter((message) => !seen.has(message));
        let message: string;

        if (remaining.length > 0) {
          message = yield* Random.choice(remaining).pipe(Effect.orDie);
        } else {
          const examples = yield* buildExamples(history.messages);
          const outcome = yield* generate(examples);
          if (outcome.status !== "ok") return outcome;
          message = outcome.message;
        }

        // Persist before returning, keeping generated history bounded.
        yield* storage.put("history", {
          ...history,
          messages: appendHistory(history.messages, message),
        });
        return { status: "ok", message };
      }, lock.withPermits(1)),
      alarm: Effect.fnUntraced(function* () {
        const history = yield* readHistory;
        const now = yield* Clock.currentTimeMillis;
        const stored = yield* readLimits;
        const timestamps = stored.filter((at) => at > now - windowMs);
        const activeHistory =
          history !== undefined && history.messages.length > 0 && history.expiresAt > now;
        if (activeHistory || timestamps.length > 0) {
          if (!activeHistory) yield* storage.delete("history");
          if (timestamps.length > 0) yield* storage.put("limits", timestamps);
          else yield* storage.delete("limits");
          yield* storage.setAlarm(
            Math.min(
              activeHistory ? history.expiresAt : Infinity,
              timestamps.length > 0 ? Math.max(...timestamps) + windowMs : Infinity,
            ),
          );
          return;
        }
        yield* storage.deleteAlarm();
        yield* storage.deleteAll();
      }, lock.withPermits(1)),
    };
  });
});

/** Public history handlers exposed by the per-IP Durable Object. */
export type UniqueCommitHistory = Effect.Success<Effect.Success<ReturnType<typeof uniqueCommits>>>;
