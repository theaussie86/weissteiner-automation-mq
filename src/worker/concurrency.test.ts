import { describe, expect, it } from "vitest";
import { queueConcurrency } from "./concurrency.js";

describe("queueConcurrency", () => {
  it("lässt media und agents einzeln laufen", () => {
    expect(queueConcurrency("media")).toBe(1);
    expect(queueConcurrency("agents")).toBe(1);
  });

  it("lässt integrations parallel laufen", () => {
    expect(queueConcurrency("integrations")).toBe(5);
  });
});
