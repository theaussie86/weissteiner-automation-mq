import { describe, expect, it } from "vitest";
import {
  parseFilingReport,
  renderFailureMessage,
  renderFilingMessage,
  renderUnreadableMessage,
  type FilingReport,
} from "./filing-report.js";

// 30.11.2026, 08:03 in Berlin
const NOW = new Date("2026-11-30T07:03:00Z");

const report: FilingReport = {
  filed: [
    { old: "Gescannt_20261128-0915.pdf", new: "2026-11-28 Telekom Rechnung November.pdf", folder: "05 Finanzen/Telekom" },
    { old: "Gescannt_20261128-0916.pdf", new: "2026-11-20 AOK Beitragsbescheid.pdf", folder: "03 Versicherungen/AOK", note: "Jahr unsicher" },
  ],
  left: [{ name: "Gescannt_20261128-0917.pdf", reason: "unleserlich" }],
  trashed: [{ name: "Gescannt_20261128-0918.pdf", reason: "Duplikat" }],
  newFolders: ["03 Versicherungen/AOK"],
};

type Block = { type: string; text?: { type: string; text: string }; elements?: { type: string; text: string }[] };
const texts = (blocks: unknown[]) => JSON.stringify(blocks);

describe("parseFilingReport", () => {
  it("liest reines JSON", () => {
    expect(parseFilingReport(JSON.stringify(report))).toEqual({ ok: true, report });
  });

  it("liest JSON in einem Code-Block", () => {
    expect(parseFilingReport("```json\n" + JSON.stringify(report) + "\n```")).toEqual({ ok: true, report });
  });

  it("ergänzt fehlende Listen leer", () => {
    const parsed = parseFilingReport('{"filed":[],"left":[{"name":"a.pdf","reason":"Testdatei"}]}');
    expect(parsed).toEqual({ ok: true, report: { filed: [], left: [{ name: "a.pdf", reason: "Testdatei" }], trashed: [], newFolders: [] } });
  });

  it("lehnt Prosa und falsche Formen ab", () => {
    expect(parseFilingReport("| Alt | Neu |").ok).toBe(false);
    expect(parseFilingReport('{"filed":[{"old":"a"}]}').ok).toBe(false);
  });
});

describe("renderFilingMessage", () => {
  const msg = renderFilingMessage(report, NOW);
  const blocks = msg.blocks as Block[];

  it("beginnt mit einem Header mit Datum und Kurzzahlen", () => {
    expect(blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "Ablage 30.11. · 2 abgelegt · 1 liegen geblieben · 1 Papierkorb", emoji: true },
    });
  });

  it("nutzt die Header-Zeile als Text-Fallback", () => {
    expect(msg.text).toBe("Ablage 30.11. · 2 abgelegt · 1 liegen geblieben · 1 Papierkorb");
  });

  it("zeigt pro abgelegtem Dokument neuen Namen und Zielordner, den alten Namen klein", () => {
    const section = blocks.find((b) => b.type === "section" && b.text!.text.includes("Telekom Rechnung"))!;
    expect(section.text!.text).toBe("*2026-11-28 Telekom Rechnung November.pdf*\n05 Finanzen/Telekom");
    const ctx = blocks[blocks.indexOf(section) + 1]!;
    expect(ctx.type).toBe("context");
    expect(ctx.elements![0]!.text).toBe("Gescannt_20261128-0915.pdf");
  });

  it("hängt Unsicherheiten klein an den alten Namen", () => {
    expect(texts(blocks)).toContain("Gescannt_20261128-0916.pdf · Jahr unsicher");
  });

  it("listet liegen gebliebene Dokumente mit Grund in einem eigenen Abschnitt", () => {
    expect(texts(blocks)).toContain("*Liegen geblieben*");
    expect(texts(blocks)).toContain("Gescannt_20261128-0917.pdf - unleserlich");
  });

  it("nennt Papierkorb und neue Ordner nur klein", () => {
    const contexts = blocks.filter((b) => b.type === "context").map((b) => b.elements![0]!.text);
    expect(contexts).toContain("Papierkorb: Gescannt_20261128-0918.pdf (Duplikat)");
    expect(contexts).toContain("Neuer Ordner: 03 Versicherungen/AOK");
  });

  it("lässt leere Abschnitte weg", () => {
    const only = renderFilingMessage({ filed: [], left: [{ name: "a.pdf", reason: "nur Testdatei" }], trashed: [], newFolders: [] }, NOW);
    expect(only.text).toBe("Ablage 30.11. · 1 liegen geblieben");
    expect(texts(only.blocks)).not.toContain("Papierkorb");
    expect(texts(only.blocks)).not.toContain("Neuer Ordner");
  });

  it("maskiert Slack-Steuerzeichen in Namen", () => {
    const m = renderFilingMessage({ filed: [{ old: "a<b>.pdf", new: "R&D <x>.pdf", folder: "A & B" }], left: [], trashed: [], newFolders: [] }, NOW);
    expect(texts(m.blocks)).toContain("R&amp;D &lt;x&gt;.pdf");
    expect(texts(m.blocks)).toContain("A &amp; B");
  });

  it("bleibt bei vielen Dokumenten unter 50 Blöcken und nennt den Rest", () => {
    const many: FilingReport = {
      filed: Array.from({ length: 60 }, (_, i) => ({ old: `Scan_${i}.pdf`, new: `2026-11-${String(i).padStart(2, "0")} Brief ${i}.pdf`, folder: "07 Sonstiges" })),
      left: Array.from({ length: 30 }, (_, i) => ({ name: `Rest_${i}.pdf`, reason: "unklar" })),
      trashed: [],
      newFolders: [],
    };
    const m = renderFilingMessage(many, NOW);
    expect(m.blocks.length).toBeLessThanOrEqual(50);
    expect(m.text).toBe("Ablage 30.11. · 60 abgelegt · 30 liegen geblieben");
    expect(texts(m.blocks)).toMatch(/\+\d+ weitere/);
    expect(texts(m.blocks)).toContain("Brief 0.pdf");
  });

  it("kürzt überlange Texte auf die Slack-Grenzen", () => {
    const long = "x".repeat(5000);
    const m = renderFilingMessage({ filed: [{ old: long, new: long, folder: long }], left: [{ name: long, reason: long }], trashed: [], newFolders: [] }, NOW);
    for (const b of m.blocks as Block[]) {
      if (b.type === "header") expect(b.text!.text.length).toBeLessThanOrEqual(150);
      if (b.type === "section") expect(b.text!.text.length).toBeLessThanOrEqual(3000);
      if (b.type === "context") for (const e of b.elements!) expect(e.text.length).toBeLessThanOrEqual(2000);
    }
  });
});

describe("renderFailureMessage", () => {
  it("zeigt Header, eine Zeile Grund und die Job-ID", () => {
    const m = renderFailureMessage("Zeitlimit von 900 s überschritten", "42");
    expect(m.text).toBe("Ablage fehlgeschlagen");
    expect(m.blocks).toEqual([
      { type: "header", text: { type: "plain_text", text: "Ablage fehlgeschlagen", emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: "Zeitlimit von 900 s überschritten" } },
      { type: "context", elements: [{ type: "mrkdwn", text: "Job 42" }] },
    ]);
  });

  it("kürzt einen langen Grund auf eine knappe Zeile", () => {
    const m = renderFailureMessage("y".repeat(5000), undefined);
    expect(texts(m.blocks).length).toBeLessThan(800);
    expect(texts(m.blocks)).not.toContain("Job ");
  });
});

describe("renderUnreadableMessage", () => {
  it("meldet knapp, dass der Bericht nicht lesbar war, mit kurzem Auszug", () => {
    const m = renderUnreadableMessage("Ich habe alles erledigt. ".repeat(100), NOW);
    expect(m.text).toBe("Ablage 30.11. · Bericht nicht lesbar");
    expect(texts(m.blocks).length).toBeLessThan(1000);
  });
});
