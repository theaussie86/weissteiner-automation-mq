// Ablage-Bericht als Block-Kit-Nachricht (#35). Der Agent liefert JSON, das hier per Zod
// geprüft und in eine knappe, rein informative Slack-Nachricht übersetzt wird: Header mit
// Kurzzahlen, pro Dokument neuer Name und Zielordner, der Rest klein. Keine Prosa.
//
// Nur header/section/context/divider: Der neuere table-Block ist laut Slack-Doku für
// chat.postMessage belegt, für Incoming Webhooks nicht.

import { z } from "zod";

export const SLACK_MAX_BLOCKS = 50;
const HEADER_MAX = 150;
const SECTION_MAX = 3000;
const CONTEXT_MAX = 2000;
const NAME_MAX = 200;
const REASON_MAX = 120;
// Bis zu so vielen abgelegten Dokumenten steht unter jedem der alte Name als context.
const OLD_NAME_UP_TO = 15;

const filingReportSchema = z.object({
  filed: z
    .array(z.object({ old: z.string(), new: z.string().min(1), folder: z.string().min(1), note: z.string().optional() }))
    .default([]),
  left: z.array(z.object({ name: z.string().min(1), reason: z.string() })).default([]),
  trashed: z.array(z.object({ name: z.string().min(1), reason: z.string() })).default([]),
  newFolders: z.array(z.string().min(1)).default([]),
});

export type FilingReport = z.infer<typeof filingReportSchema>;

export type SlackBlock = Record<string, unknown>;
export interface SlackMessage {
  /** Fallback für Notifications: nur die Header-Zeile. */
  text: string;
  blocks: SlackBlock[];
}

export function parseFilingReport(answer: string): { ok: true; report: FilingReport } | { ok: false } {
  const trimmed = answer.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  let candidate = fenced ? fenced[1]! : trimmed;
  if (!candidate.startsWith("{")) {
    const first = candidate.indexOf("{");
    const last = candidate.lastIndexOf("}");
    if (first < 0 || last <= first) return { ok: false };
    candidate = candidate.slice(first, last + 1);
  }
  let json: unknown;
  try {
    json = JSON.parse(candidate);
  } catch {
    return { ok: false };
  }
  const parsed = filingReportSchema.safeParse(json);
  return parsed.success ? { ok: true, report: parsed.data } : { ok: false };
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

// mrkdwn-Steuerzeichen laut Slack-Doku.
function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function header(text: string): SlackBlock {
  return { type: "header", text: { type: "plain_text", text: clip(text, HEADER_MAX), emoji: true } };
}

function section(mrkdwn: string): SlackBlock {
  return { type: "section", text: { type: "mrkdwn", text: clip(mrkdwn, SECTION_MAX) } };
}

function context(mrkdwn: string): SlackBlock {
  return { type: "context", elements: [{ type: "mrkdwn", text: clip(mrkdwn, CONTEXT_MAX) }] };
}

export function berlinDate(now: Date): string {
  // de-DE liefert "30.11." samt Schlusspunkt.
  return new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", timeZone: "Europe/Berlin" }).format(now);
}

export function renderFilingMessage(report: FilingReport, now: Date): SlackMessage {
  const counts = [
    report.filed.length ? `${report.filed.length} abgelegt` : "",
    report.left.length ? `${report.left.length} liegen geblieben` : "",
    report.trashed.length ? `${report.trashed.length} Papierkorb` : "",
  ].filter(Boolean);
  const title = clip([`Ablage ${berlinDate(now)}`, ...counts].join(" · "), HEADER_MAX);

  // Ende der Nachricht zuerst bauen, damit die Dokumentzeilen den Rest des Budgets bekommen.
  const tail: SlackBlock[] = [];
  if (report.left.length) {
    const lines: string[] = [];
    let length = "*Liegen geblieben*".length;
    for (const doc of report.left) {
      const line = `• ${esc(clip(doc.name, NAME_MAX))} - ${esc(clip(doc.reason, REASON_MAX))}`;
      if (length + line.length + 40 > SECTION_MAX) break;
      lines.push(line);
      length += line.length + 1;
    }
    const rest = report.left.length - lines.length;
    if (rest > 0) lines.push(`+${rest} weitere`);
    tail.push(section(["*Liegen geblieben*", ...lines].join("\n")));
  }
  if (report.trashed.length) {
    tail.push(context("Papierkorb: " + report.trashed.map((d) => `${esc(clip(d.name, NAME_MAX))} (${esc(clip(d.reason, REASON_MAX))})`).join(", ")));
  }
  if (report.newFolders.length) {
    const label = report.newFolders.length === 1 ? "Neuer Ordner" : "Neue Ordner";
    tail.push(context(`${label}: ` + report.newFolders.map((f) => esc(clip(f, NAME_MAX))).join(", ")));
  }

  const blocks: SlackBlock[] = [header(title)];
  if (report.filed.length) {
    const withOldName = report.filed.length <= OLD_NAME_UP_TO;
    const perDoc = withOldName ? 2 : 1;
    // Header, Ende, Trenner und eine "+N weitere"-Zeile freihalten.
    const budget = SLACK_MAX_BLOCKS - 1 - tail.length - 1 - 1;
    const shown = Math.min(report.filed.length, Math.floor(budget / perDoc));
    for (const doc of report.filed.slice(0, shown)) {
      blocks.push(section(`*${esc(clip(doc.new, NAME_MAX))}*\n${esc(clip(doc.folder, NAME_MAX))}`));
      if (withOldName) {
        const small = [doc.old, doc.note].filter((s): s is string => Boolean(s)).map((s) => esc(clip(s, NAME_MAX)));
        if (small.length) blocks.push(context(small.join(" · ")));
      }
    }
    if (report.filed.length > shown) blocks.push(context(`+${report.filed.length - shown} weitere abgelegt`));
    if (tail.length) blocks.push({ type: "divider" });
  }
  blocks.push(...tail);
  return { text: title, blocks: blocks.slice(0, SLACK_MAX_BLOCKS) };
}

export function renderFailureMessage(reason: string, jobId: string | undefined): SlackMessage {
  const title = "Ablage fehlgeschlagen";
  const firstLine = reason.split("\n")[0]!.trim() || "unbekannter Fehler";
  const blocks: SlackBlock[] = [header(title), section(esc(clip(firstLine, 300)))];
  if (jobId) blocks.push(context(`Job ${esc(jobId)}`));
  return { text: title, blocks };
}

export function renderUnreadableMessage(answer: string, now: Date): SlackMessage {
  const title = `Ablage ${berlinDate(now)} · Bericht nicht lesbar`;
  const excerpt = esc(clip(answer.replace(/\s+/g, " ").trim(), 300));
  return { text: title, blocks: [header(title), context(`${excerpt}\nVolltext im Job-Ergebnis`)] };
}
