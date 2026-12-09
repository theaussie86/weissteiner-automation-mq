import type { Redis } from "ioredis";
import { expect, it } from "vitest";
import { createQueues } from "./queues.js";

it("legt factory-Jobs ohne eigenes Redis nie ins gemeinsame", () => {
  expect(() => createQueues({} as Redis, {}).get("factory")).toThrow(/FACTORY_REDIS_URL/);
});
