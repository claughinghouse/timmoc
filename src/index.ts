import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Output from "alchemy/Output";
import * as Stage from "alchemy/Stage";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import { aiQuota, GlobalAiQuota } from "./ai-quota.ts";
import { app } from "./app.ts";
import { CommitGenerator } from "./commit-generator.ts";
import { uniqueCommits } from "./unique-commits.ts";

const generatorLayer = Layer.unwrap(
  Effect.gen(function* () {
    const ai = yield* Cloudflare.Workers.AI();
    return CommitGenerator.layer(ai);
  }),
).pipe(Layer.provide(Cloudflare.Workers.AIBinding));

/** Singleton SQLite-backed global Workers AI quota across all callers. */
export class AiQuota extends Cloudflare.DurableObject<AiQuota>()(
  "AiQuota",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return aiQuota(state.storage);
  }),
) {}

const globalQuotaLayer = Layer.effect(
  GlobalAiQuota,
  Effect.gen(function* () {
    const quotas = yield* AiQuota;
    return GlobalAiQuota.of({
      reserve: () => quotas.getByName("global").reserve(),
    });
  }),
);

/** SQLite-backed history namespace, provisioned alongside the Worker by Alchemy. */
export class UniqueCommits extends Cloudflare.DurableObject<UniqueCommits>()(
  "UniqueCommits",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return yield* uniqueCommits(state.storage);
  }).pipe(Effect.provide(Layer.merge(generatorLayer, globalQuotaLayer))),
) {}

export default Cloudflare.Worker(
  "Worker",
  {
    main: import.meta.url,
    name: Stage.Stage.pipe(
      Effect.map((stage) => (stage === "production" ? "timmoc" : `timmoc-${stage}`)),
      Output.fromEffect,
    ),
    domain: Stage.Stage.pipe(
      Effect.map((stage) => (stage === "production" ? "timmoc.dev" : null)),
      Output.fromEffect,
    ),
    compatibility: { date: "2026-10-09", flags: ["nodejs_compat"] },
    workersDev: { enabled: true, previewsEnabled: true },
    placement: { mode: "smart" },
  },
  Effect.gen(function* () {
    const histories = yield* UniqueCommits;
    const ipHashSecret = yield* Config.schema(
      Schema.Redacted(Schema.NonEmptyString),
      "IP_HASH_SECRET",
    );
    return {
      fetch: Effect.suspend(() => {
        const seed = crypto.randomUUID();
        return app(histories, ipHashSecret).pipe(Random.withSeed(seed));
      }),
    };
  }).pipe(Effect.provide(Cloudflare.Telemetry({ headSamplingRate: 1 }))),
);
