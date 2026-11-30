# Agent-Worker mit Claude Code headless, der Container ist die Sandbox

Agent-Jobs (zuerst `agents.document-filing`, die tägliche Dokumentenablage aus Hermes, #31) laufen in einer eigenen Queue `agents` auf einem eigenen Service `agent-worker`. Der Worker-Code ist derselbe wie im `worker` (ADR-0003, `WORKER_QUEUES=agents`), das Image ist ein zweites Target `agent` im selben Dockerfile: Debian trixie (gws braucht glibc 2.39) mit Node, Claude Code CLI, `gws`, Python mit PyMuPDF und den Skills unter `/opt/agent/skills`. Pro Lauf startet der Job `claude -p` headless mit dem Abo-Token aus `claude setup-token` (Credential `claude-subscription`), in einem frischen temporären HOME, mit Zeitlimit 900 s und Concurrency 1.

Gründe: Hermes soll weg, und die Ablage ist sein letzter Job. Der mq hat Scheduler, Credential Store, Archiv und Slack-Folge-Job schon, ein eigener Agent-Host wäre doppelte Infrastruktur. Claude Code über das Abo kostet nichts zusätzlich und kann Seitenbilder lesen, was die Ablage auf Linux braucht (kein OCR).

## Entscheidungen

- **Container = Sandbox, kein Container pro Lauf.** Ein Container pro Lauf bräuchte den Docker-Socket im Worker, also faktisch root auf KVM2. Ein Lauf am Tag mit Concurrency 1 rechtfertigt das nicht. Isolation kommt aus: kein Docker-Socket, keine Host-Mounts, kein Shared Volume, `mem_limit`, `pids_limit`, `cap_drop: ALL` plus nur die nötigen Capabilities, `no-new-privileges`.
- **Eigene UID für den Agent.** Der Worker läuft als root mit beschnittenen Capabilities (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `KILL`, `SETUID`, `SETGID`) und startet `claude` als UID 10001. Liefe der Agent unter derselben UID wie der Worker, könnte er `/proc/<pid>/environ` lesen und käme an `CREDENTIAL_MASTER_KEY` und `DATABASE_URL`.
- **Env-Whitelist.** Der Agent-Prozess erbt nichts vom Worker. Er bekommt nur `PATH`, `HOME`, `TMPDIR`, `DF_PYTHON`, `DF_GWS_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN` und Schalter gegen Autoupdate und Telemetrie.
- **Credentials pro Lauf.** `claude-subscription` (`{token}`) und `gws-personal` (`{files: {Dateiname: base64}}`, Inhalt des gws-Config-Ordners) werden pro Lauf ins temporäre HOME geschrieben (Modus 600) und danach mit dem HOME gelöscht, auch bei Fehlern.
- **Kein Retry.** Ein abgebrochener Lauf kann schon Dokumente verschoben haben; der nächste Morgen holt Liegengebliebenes nach. Endgültiges Scheitern meldet `onFinalFailure` sofort als `slack.post-message`.
- **Bericht als Folge-Job.** Der Agent antwortet mit dem Bericht oder exakt `[SILENT]`. Nur ein Bericht wird als `slack.post-message` eingereiht (Credential `slack-ablage`), gekürzt auf 4000 Zeichen; vollständig steht er im Job-Archiv.
- **[SILENT] nur bei leerem Posteingang (#33).** Der Hermes-Prompt verlangte `[SILENT]` auch dann, wenn nichts eingeordnet wurde, und verschluckte damit "nicht einordenbar" und Werkzeugfehler. Jetzt: `[SILENT]` nur, wenn `df inbox` "(Posteingang ist leer)" meldet. Der Job prüft das hart an den Tool-Ergebnissen des Laufs und scheitert sonst. `FEHLER: ...` vom Agent ist endgültiges Scheitern mit Slack-Meldung.
- **Diagnose pro Lauf (#33).** Die CLI läuft mit `--output-format stream-json --verbose`, zeilenweise geparst. Turns, Dauer, Status und die letzten 30 Tool-Aufrufe (Eingabe und Ergebnis gekürzt, Token geschwärzt) stehen im Job-Ergebnis und als `agent.run` im Worker-Log. Tool-Ergebnisse können Dokumentinhalte enthalten, aber keine Zugangsdaten.
- **Geteiltes /tmp aufräumen (#33).** Nach jedem Lauf wird alles in `/tmp` gelöscht, was der Agent-UID gehört, damit kein späterer Lauf veraltete Dateien (z.B. einen alten Ordnerbaum) liest.
- **Bericht als JSON, Slack als Block Kit (#35).** Der Agent liefert `{filed, left, trashed, newFolders}` statt Markdown, der Job prüft es per Zod und rendert eine knappe Block-Kit-Nachricht (`filing-report.ts`): Header mit Datum und Kurzzahlen, pro Dokument neuer Name und Zielordner, der Rest klein. Nur `header`/`section`/`context`/`divider`, weil der `table`-Block für Incoming Webhooks nicht belegt ist. Unlesbares JSON führt zu einer knappen Ersatznachricht, nicht zu Stille.
- **Prozessgruppe.** `claude` läuft in eigener Prozessgruppe. Beim Zeitlimit und nach dem Lauf wird die ganze Gruppe beendet, sonst halten Bash-Kinder des Agents die Pipes offen.
- **Skill als Kopie im Repo.** `agent/skills/document-filing` ist eine Kopie aus `wa-executive-assistant/.agents/skills/document-filing` (ohne `ocr.swift`). Änderungen dort müssen von Hand nachgezogen werden.

## Consequences

- Abweichung von ADR-0006 (ein Image): Das Repo hat jetzt zwei Image-Targets aus einem Dockerfile. Der Code bleibt ein Package; nur die Laufzeit-Werkzeuge unterscheiden sich. `runtime` bleibt das letzte Stage, damit `build: .` ohne `target` unverändert ist.
- Coolify baut das Agent-Image auf KVM2 mit. Der Build lädt Claude Code, gws und PyMuPDF; KVM2 hat knapp 3 GB frei.
- Der Agent hat Netzzugriff (Anthropic, Google). Er kann Redis und Postgres erreichen, kennt aber keine Zugangsdaten.
- Abo-Token läuft nach einem Jahr ab, dann scheitert der Job mit Auth-Fehler und meldet das in Slack. Neuer Token per `claude setup-token`, Credential ersetzen.
- Später: Container pro Lauf oder externer Runner (z.B. Daytona für Code-Jobs), sobald mehr als ein Agent-Job oder fremder Code ins Spiel kommt.
