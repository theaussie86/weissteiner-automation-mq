# Weissteiner Automation MQ

Zentrale Job-Plattform auf BullMQ-Basis, die rechenintensive Aufgaben (FFmpeg) und Drittdienst-Integrationen (Google, Shopify, Supabase) ausführt und mittelfristig die bestehenden n8n-Instanzen ablöst. Die Plattform läuft unter `mq.weissteiner-automation.com` (Legacy-Dienst: `util.weissteiner-automation.com`).

## Language

### Jobs & Ausführung

**Job**:
Eine einzelne, asynchron ausgeführte Arbeitseinheit mit typisiertem Payload, eingereicht von einem Consumer.
_Avoid_: Task, Request, Auftrag

**Job-Typ**:
Die Definition einer Job-Art: Name (z.B. `media.extract-audio`), Payload-Schema (Zod), Processor, Queue-Zuordnung, benötigte Credential-Typen.
_Avoid_: Job-Klasse, Endpoint

**Job-Registry**:
Das Verzeichnis aller Job-Typen; einzige Quelle für API-Validierung, Worker-Dispatch und Doku.

**Queue**:
Ein nach Job-Art geschnittener BullMQ-Kanal (`media`, `integrations`, `agents`, `factory`, später `flows`). Mandant/Quelle ist Job-Attribut, nie eigene Queue.

**Worker**:
Ein Container, der Jobs aus per Env-Var zugewiesenen Queues konsumiert. Queue-agnostischer Code; Spezialisierung ist Betriebsentscheidung.

**Agent-Job**:
Ein Job, dessen Processor einen KI-Agent (Claude Code headless) mit festem Prompt und Skill laufen lässt, statt die Arbeit selbst im Code zu tun. Läuft in der Queue `agents` auf dem **Agent-Worker** (ADR-0012).
_Avoid_: Agent-Task, Bot-Job

**Agent-Worker**:
Der Worker-Container für die Queue `agents`: gleicher Code wie der **Worker**, eigenes Image-Target mit Agent-Werkzeugen. Der Container ist die Sandbox des Agents.
_Avoid_: Runner (reserviert für einen späteren externen Ausführungsort, z.B. Daytona)

**Factory-Lauf**:
Ein Job der Queue `factory`: Ein Coding-Agent aus dem Repo `factory` bearbeitet Linear-Tickets in einer Sandbox auf minibee (ADR-0013). mq nimmt den Job an und archiviert das Ergebnis, führt ihn aber nicht aus.
_Avoid_: Agent-Job (läuft auf dem Agent-Worker in mq)

**Flow**:
Ein mehrstufiger Ablauf aus verketteten Jobs (BullMQ Parent-Child). Ablöse-Ziel für n8n-Workflows.
_Avoid_: Workflow (reserviert für n8n-Altbestand)

**Retry**:
Automatische Wiederholung eines fehlgeschlagenen Job-Versuchs mit Backoff. `attempts` zählt den ersten Versuch mit (`attempts: 4` = 1 Versuch plus 3 Retries). Nur retriable Fehler (z.B. 429, 5xx, Timeout) lösen einen Retry aus; ein `UnrecoverableError` überspringt sie.
_Avoid_: Wiederholungsversuch, Neustart

**Endgültiges Scheitern**:
Der Zustand, in dem ein Job keinen weiteren Retry mehr bekommt (Versuche erschöpft oder `UnrecoverableError`). Erst jetzt laufen Archiv, Callback und der `onFinalFailure`-Hook (z.B. Fehler-Mail als Folge-Job).
_Avoid_: Fehlschlag (meint auch einzelne Versuche)

**Schedule**:
Ein wiederkehrender, cron- oder intervallgesteuerter Trigger, der automatisch einen Job eines bestimmten Job-Typs einreicht. Definition liegt als Source of Truth in Postgres, wird beim API-Boot idempotent in den BullMQ-Scheduler ge-upsertet.
_Avoid_: Cron-Job (zweideutig mit internen Repeatables wie Cleanup), Trigger

### Zugriff & Ergebnis

**Consumer**:
Ein externer Dienst (n8n-Instanz, Zapier, eigener Service) mit eigenem API-Key und Queue-Scopes.
_Avoid_: Client, User, Mandant

**Mandant**:
Der Kunde, dessen Daten ein Job betrifft (z.B. `wachmacherei`) — optionales Job-Attribut (`tenant`), nie eigene Queue. Filterbar im Job-Archiv.
_Avoid_: Customer, Kunde (als Fachbegriff), eigene Queue pro Mandant

**Callback**:
Optionaler Webhook pro Job; Worker POSTet das Ergebnis an die `callbackUrl` des Consumers.

**Job-Archiv**:
Persistierte Job-Historie in Postgres (Status, Ergebnis, Consumer, Timing) für Audit und Analytics — unabhängig vom flüchtigen Redis-State.

**Temp-URL**:
Signierte, ablaufende URL, über die der API-Container Ergebnis-Dateien ausliefert.
_Avoid_: Download-Link, Base64-Response

### Credentials

**Credential**:
Ein verschlüsselt gespeicherter Zugang zu einem Drittdienst (Google-Konto, Shopify-Shop, Supabase-Instanz, API-Key), inkl. OAuth-Refresh-Token wo nötig.
_Avoid_: Secret (reserviert für App-Secrets)

**Credential Store**:
Postgres-Tabelle mit AES-256-GCM-verschlüsselten Credentials; ein Master-Key (App-Secret) entschlüsselt. Übernimmt zentral den OAuth-Token-Refresh.

**App-Secret**:
Statische Deployment-Konfiguration (Redis-Passwort, Master-Key, Admin-Key) — via Env/Coolify, nie im Credential Store.

### Migration

**Legacy-Dienst**:
Der bestehende ffmpeg-docker-api Express-Server; läuft unverändert bis zum Cutover.

**Cutover**:
Der Zeitpunkt, ab dem ein Consumer (oder der letzte) vom Legacy-Dienst bzw. einer n8n-Instanz auf die Plattform umgestellt ist.

## Relationships

- Ein **Consumer** reicht **Jobs** ein; sein API-Key-Scope bestimmt die erlaubten **Queues**
- Ein **Job** gehört zu genau einem **Job-Typ**; die **Job-Registry** kennt alle **Job-Typen**
- Ein **Job-Typ** gehört zu genau einer **Queue**; ein **Worker** konsumiert eine oder mehrere **Queues**
- Ein **Job** referenziert null bis n **Credentials** aus dem **Credential Store**
- Ein **Flow** besteht aus mehreren verketteten **Jobs**
- Ein **Agent-Job** läuft nur auf dem **Agent-Worker**; sein Ergebnis geht als Folge-Job weiter (z.B. `slack.post-message`)
- Ein **Schedule** reicht zeitgesteuert **Jobs** eines **Job-Typs** ein; er ersetzt externe Scheduler (pg_cron, Trigger.dev) und gehört einem **Consumer**
- Jeder **Job** landet im **Job-Archiv**; Datei-Ergebnisse werden als **Temp-URL** ausgeliefert, optional zusätzlich per **Callback** gemeldet

## Example dialogue

> **Dev:** "Wenn eine n8n-Instanz einen `media.extract-audio`-**Job** einreicht — woher weiß der **Worker**, welches Google-Konto er nutzen soll?"
> **Domain expert:** "Gar nicht über den Payload-Inhalt selbst — der **Job** referenziert ein **Credential** per ID. Der **Worker** holt es aus dem **Credential Store**, der refresht bei Bedarf auch das OAuth-Token. Der **Consumer** schickt nie Klartext-Zugänge mit."
> **Dev:** "Und das fertige MP3 geht im **Callback** mit?"
> **Domain expert:** "Nein, im **Callback** steht nur Status plus **Temp-URL**. Dateien laufen nie durch den Webhook-Body."

## Flagged ambiguities

- "Secrets Management" wurde für zwei Konzepte verwendet — aufgelöst: **App-Secret** (statisch, Env/Coolify) vs. **Credential** (dynamisch, Credential Store).
- "Workflow" meinte sowohl n8n-Bestand als auch künftige Plattform-Abläufe — aufgelöst: n8n-Altbestand heißt Workflow, Plattform-Äquivalent heißt **Flow**.
- n8n war zugleich als Client und als Ablöse-Ziel beschrieben — aufgelöst: n8n-Instanzen sind übergangsweise **Consumer**, werden aber pro Workflow durch **Flows** abgelöst (Migrationspfad).
