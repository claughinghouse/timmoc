import type { DurableObjectStorage } from "@alchemy.run/cloudflare/Workers/DurableObjectStorage";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const minuteWindowMs = 60_000;
const dayWindowMs = 24 * 60 * 60 * 1000;
export const defaultGlobalMinuteLimit = 30;
export const defaultGlobalDayLimit = 1_000;

const timestampsSchema = Schema.Array(Schema.Number);

/** Outcome returned by the global Workers AI quota check. */
export type GlobalQuotaOutcome =
  | { readonly status: "allowed" }
  | { readonly status: "limited"; readonly retryAfter: number };

/** Global Workers AI rate limit and daily cap shared across all IPs. */
export class GlobalAiQuota extends Context.Service<
  GlobalAiQuota,
  {
    readonly reserve: () => Effect.Effect<GlobalQuotaOutcome, unknown, RuntimeContext>;
  }
>()("timmoc/GlobalAiQuota") {}

/** Build global rolling minute + 24-hour AI quota handlers on Durable Object storage. */
export const aiQuota = (
  storage: DurableObjectStorage,
  limits?: { readonly minuteLimit?: number; readonly dayLimit?: number },
) => {
  const minuteLimit = limits?.minuteLimit ?? defaultGlobalMinuteLimit;
  const dayLimit = limits?.dayLimit ?? defaultGlobalDayLimit;

  return Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const readTimestamps = (key: "minute" | "day") =>
      Effect.gen(function* () {
        const stored = yield* storage.get(key);
        return stored === undefined
          ? []
          : yield* Schema.decodeUnknownEffect(timestampsSchema)(stored).pipe(Effect.orDie);
      });
    const scheduleCleanup = Effect.fnUntraced(function* (at: number) {
      const alarm = yield* storage.getAlarm();
      yield* storage.setAlarm(Math.min(alarm ?? at, at));
    });

    return {
      reserve: Effect.fn("aiQuota.reserve")(function* (): Effect.fn.Return<
        GlobalQuotaOutcome,
        never,
        RuntimeContext
      > {
        const now = yield* Clock.currentTimeMillis;
        const minute = (yield* readTimestamps("minute")).filter((at) => at > now - minuteWindowMs);
        const day = (yield* readTimestamps("day")).filter((at) => at > now - dayWindowMs);

        let retryAfter = 0;
        if (minute.length >= minuteLimit) {
          const oldest = Math.min(...minute);
          retryAfter = Math.max(retryAfter, Math.ceil((oldest + minuteWindowMs - now) / 1000));
        }
        if (day.length >= dayLimit) {
          const oldest = Math.min(...day);
          retryAfter = Math.max(retryAfter, Math.ceil((oldest + dayWindowMs - now) / 1000));
        }
        if (retryAfter > 0) {
          return { status: "limited", retryAfter: Math.max(1, retryAfter) } as const;
        }

        minute.push(now);
        day.push(now);
        yield* scheduleCleanup(now + minuteWindowMs);
        yield* storage.put("minute", minute);
        yield* storage.put("day", day);
        return { status: "allowed" } as const;
      }, lock.withPermits(1)),

      alarm: Effect.fnUntraced(function* () {
        const now = yield* Clock.currentTimeMillis;
        const minute = (yield* readTimestamps("minute")).filter((at) => at > now - minuteWindowMs);
        const day = (yield* readTimestamps("day")).filter((at) => at > now - dayWindowMs);
        if (minute.length > 0 || day.length > 0) {
          if (minute.length > 0) yield* storage.put("minute", minute);
          else yield* storage.delete("minute");
          if (day.length > 0) yield* storage.put("day", day);
          else yield* storage.delete("day");
          yield* storage.setAlarm(
            Math.min(
              minute.length > 0 ? Math.max(...minute) + minuteWindowMs : Infinity,
              day.length > 0 ? Math.max(...day) + dayWindowMs : Infinity,
            ),
          );
          return;
        }
        yield* storage.deleteAlarm();
        yield* storage.deleteAll();
      }, lock.withPermits(1)),
    };
  });
};

export type GlobalAiQuotaHandlers = Effect.Success<ReturnType<typeof aiQuota>>;
