import { describe, expect, it } from "vitest";
import { collectResults, type FinishedJob, type Outcome, reviewJobId } from "./results.js";

const job = (id: string, state: string, rest: Partial<FinishedJob> = {}): FinishedJob => ({
  id,
  name: "factory.explore",
  returnvalue: null,
  getState: async () => state,
  ...rest,
});

describe("collectResults", () => {
  it("archiviert und meldet nur beendete Jobs", async () => {
    const jobs = [
      job("1", "completed", { returnvalue: { ok: true } }),
      job("2", "failed", { failedReason: "kaputt" }),
      job("3", "active"),
      job("4", "waiting"),
    ];
    const archived: Record<string, Outcome> = {};
    const notified: (string | undefined)[] = [];
    const alerts: string[] = [];
    await collectResults({
      openJobIds: async () => ["1", "2", "3", "4", "5"],
      getJob: async (id) => jobs.find((j) => j.id === id),
      archive: async (id, outcome) => void (archived[id] = outcome),
      notify: (j) => void notified.push(j.id),
      alert: async (text) => alerts.push(text),
    });
    expect(archived).toEqual({
      "1": { status: "completed", result: { ok: true } },
      "2": { status: "failed", error: "kaputt" },
      "5": { status: "failed", error: "Job fehlt in Redis" },
    });
    expect(notified).toEqual(["1", "2"]);
    expect(alerts).toEqual(["Factory: factory.explore (Job 2) fehlgeschlagen: kaputt", "Factory-Job 5 fehlt in Redis"]);
  });

  it("reiht nach einem fertigen factory.implement mit PR automatisch factory.review ein", async () => {
    const pr = "https://github.com/weissteiner-automation/futterkammer-crm/pull/42";
    const jobs = [
      job("1", "completed", { name: "factory.implement", returnvalue: { status: "done", pr } }),
      job("2", "completed", { name: "factory.implement", returnvalue: { status: "blocked", reason: "unklar" } }),
      job("3", "completed", { name: "factory.implement", returnvalue: { status: "done" } }),
    ];
    const reviews: string[] = [];
    await collectResults({
      openJobIds: async () => ["1", "2", "3"],
      getJob: async (id) => jobs.find((j) => j.id === id),
      archive: async () => {},
      notify: () => {},
      alert: async () => {},
      enqueueReview: async (url) => void reviews.push(url),
    });
    expect(reviews).toEqual([pr]);
    expect(reviewJobId(pr)).toBe("review-weissteiner-automation-futterkammer-crm-42");
  });
});
