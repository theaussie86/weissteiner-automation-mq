import { createHmac, timingSafeEqual } from "node:crypto";

// Linear-Webhook (ADR-0014): Das Label agent:explore an einem Ticket startet einen Explore-Lauf.
export const EXPLORE_LABEL = "agent:explore";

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

// Ticket-Kennung, wenn das Event agent:explore neu an ein Ticket hängt, sonst null.
// Neu heißt: Ticket mit dem Label angelegt, oder das Label fehlte vor dem Update.
// Explore nimmt das Label beim Veröffentlichen ab, das löst also keinen zweiten Lauf aus.
export function exploreTicket(event: IssueEvent): string | null {
  if (event.type !== "Issue") return null;
  const identifier = event.data?.identifier;
  if (typeof identifier !== "string") return null;
  const labels = Array.isArray(event.data?.labels) ? (event.data.labels as { id?: unknown; name?: unknown }[]) : [];
  const label = labels.find((l) => l.name === EXPLORE_LABEL);
  if (!label || typeof label.id !== "string") return null;
  if (event.action === "create") return identifier;
  if (event.action !== "update") return null;
  const before = event.updatedFrom?.labelIds;
  return Array.isArray(before) && !before.includes(label.id) ? identifier : null;
}
