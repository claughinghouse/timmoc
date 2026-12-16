import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

it("enforces rolling minute and 24-hour global AI caps and cleans up via alarms", async () => {
  const stub = env.QUOTA.getByName("quota-windows");
  const now = await runInDurableObject(stub, (instance) => {
    instance.configureLimits(2, 3);
    return instance.now;
  });

  expect(await stub.reserve()).toEqual({ status: "allowed" });
  expect(await stub.reserve()).toEqual({ status: "allowed" });
  expect(await stub.reserve()).toEqual({ status: "limited", retryAfter: 60 });

  // After a minute, minute slots reopen but the daily cap of 3 still allows only one more.
  await runInDurableObject(stub, (instance) => {
    instance.now = now + 60_000;
  });
  expect(await stub.reserve()).toEqual({ status: "allowed" });
  const dayLimited = await stub.reserve();
  expect(dayLimited.status).toBe("limited");
  if (dayLimited.status === "limited") {
    expect(dayLimited.retryAfter).toBe(24 * 60 * 60 - 60);
  }

  // Alarm after 2 minutes deletes minute counters while keeping active 24h counters.
  await runInDurableObject(stub, (instance) => {
    instance.now = now + 120_000;
  });
  await runDurableObjectAlarm(stub);
  expect(await runInDurableObject(stub, (_, state) => state.storage.get("minute"))).toBeUndefined();
  expect(await runInDurableObject(stub, (_, state) => state.storage.get("day"))).toHaveLength(3);

  // Alarm after 24h + 2m removes all storage and clears the alarm.
  await runInDurableObject(stub, (instance) => {
    instance.now = now + 24 * 60 * 60 * 1000 + 120_000;
  });
  await runDurableObjectAlarm(stub);
  expect(await runInDurableObject(stub, (_, state) => state.storage.list())).toEqual(new Map());
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
});
