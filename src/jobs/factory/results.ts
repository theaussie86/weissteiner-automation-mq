import type pg from "pg";
import { archiveFinished } from "../../archive.js";
import { FACTORY_QUEUE } from "../../queues.js";

// Der Worker auf minibee hat keinen Zugang zu Postgres. mq holt die Ergebnisse darum selbst
// aus dem Redis der Factory. Abfrage statt Events, damit während eines Deploys nichts verloren geht.

export interface FinishedJob {
  id?: string | undefined;
  name: string;
  data?: { tenant?: string | null; callbackUrl?: string | null };
  returnvalue: unknown;
  failedReason?: string | undefined;
  getState(): Promise<string>;
}

export type Outcome = { status: "completed"; result: unknown } | { status: "failed"; error: string };

export interface CollectDeps {
  /** Ids der Jobs, die im Archiv noch auf queued stehen. */
  openJobIds(): Promise<string[]>;
  getJob(id: string): Promise<FinishedJob | undefined | null>;
  archive(id: string, outcome: Outcome): Promise<void>;
  notify(job: FinishedJob, outcome: Outcome): void;
  /** Meldet endgültig gescheiterte Läufe, die Factory selbst kann nicht nach Slack schreiben. */
  alert(text: string): Promise<unknown>;
  /** Reiht nach einem fertigen Implement-Lauf mit Draft-PR automatisch factory.review ein. */
  enqueueReview?(pr: string): Promise<unknown>;
}

// Slack-Credential für Fehler der Factory, derselbe Kanal wie die Homelab-Alarme.
export const FACTORY_SLACK_CREDENTIAL = "slack-homelab";

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;

export function reviewPrFrom(job: Pick<FinishedJob, "name">, outcome: Outcome): string | null {
  if (job.name !== "factory.implement" || outcome.status !== "completed") return null;
  const res = outcome.result as { status?: unknown; pr?: unknown } | null;
  if (!res || res.status !== "done" || typeof res.pr !== "string") return null;
  return PR_URL.test(res.pr) ? res.pr : null;
}

export function reviewJobId(pr: string): string | undefined {
  const m = pr.match(PR_URL);
  if (!m) return undefined;
  return `review-${m[1]}-${m[2]}-${m[3]}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 200);
}

export async function collectResults({ openJobIds, getJob, archive, notify, alert, enqueueReview }: CollectDeps): Promise<void> {
  for (const id of await openJobIds()) {
    const job = await getJob(id);
    if (!job) {
      await archive(id, { status: "failed", error: "Job fehlt in Redis" });
      await alert(`Factory-Job ${id} fehlt in Redis`);
      continue;
    }
    const state = await job.getState();
    if (state !== "completed" && state !== "failed") continue;
    const outcome: Outcome =
      state === "completed"
        ? { status: "completed", result: job.returnvalue }
        : { status: "failed", error: job.failedReason ?? "unbekannter Fehler" };
    await archive(id, outcome);
    notify(job, outcome);
    if (outcome.status === "failed") {
      await alert(`Factory: ${job.name} (Job ${id}) fehlgeschlagen: ${outcome.error}`.slice(0, 3900));
      continue;
    }
    const pr = reviewPrFrom(job, outcome);
    if (pr && enqueueReview) await enqueueReview(pr);
  }
}

export function pgArchive(db: pg.Pool): Pick<CollectDeps, "openJobIds" | "archive"> {
  return {
    async openJobIds() {
      const { rows } = await db.query<{ job_id: string }>(
        "select job_id from job_archive where queue = $1 and status = 'queued' order by created_at",
        [FACTORY_QUEUE],
      );
      return rows.map((r) => r.job_id);
    },
    archive: (id, outcome) => archiveFinished(db, FACTORY_QUEUE, id, outcome),
  };
}
