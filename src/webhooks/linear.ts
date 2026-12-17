import { createHmac, timingSafeEqual } from "node:crypto";

// Linear-Webhook (ADR-0014): Trigger-Labels an einem Ticket starten den passenden Factory-Lauf.
export const EXPLORE_LABEL = "agent:explore";
export const IMPLEMENT_LABEL = "agent:implement";

const TRIGGERS = [
  { label: EXPLORE_LABEL, kind: "explore" },
  { label: IMPLEMENT_LABEL, kind: "implement" },
] as const;

export type LinearTrigger = { kind: (typeof TRIGGERS)[number]["kind"]; ticket: string };

// Linear empfiehlt, Zustellungen älter als eine Minute abzulehnen (Replay-Schutz).
const MAX_AGE_MS = 60_000;

// Linear-Signature ist das HMAC-SHA256 des rohen Bodys in Hex.
export function verifyLinearSignature(raw: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

export function isFresh(webhookTimestamp: unknown, now: number): boolean {
  return typeof webhookTimestamp === "number" && Math.abs(now - webhookTimestamp) <= MAX_AGE_MS;
}

interface IssueEvent {
  type?: unknown;
  action?: unknown;
  data?: { identifier?: unknown; labels?: unknown };
  updatedFrom?: { labelIds?: unknown };
}

// Alle Factory-Trigger, deren Label neu an ein Ticket gehängt wurde (create oder update).
// Die Agenten nehmen das jeweilige Trigger-Label beim Abschluss ab, das löst keinen zweiten Lauf aus.
export function linearTriggers(event: IssueEvent): LinearTrigger[] {
  if (event.type !== "Issue") return [];
  const identifier = event.data?.identifier;
  if (typeof identifier !== "string") return [];
  if (event.action !== "create" && event.action !== "update") return [];
  const before =
    event.action === "update"
      ? Array.isArray(event.updatedFrom?.labelIds)
        ? event.updatedFrom.labelIds
        : null
      : null;
  if (event.action === "update" && !before) return [];
  const labels = Array.isArray(event.data?.labels) ? (event.data.labels as { id?: unknown; name?: unknown }[]) : [];
  const matched: LinearTrigger[] = [];
  for (const { label: name, kind } of TRIGGERS) {
    const found = labels.find((l) => l.name === name);
    if (!found || typeof found.id !== "string") continue;
    if (!before || !before.includes(found.id)) {
      matched.push({ kind, ticket: identifier });
    }
  }
  return matched;
}
