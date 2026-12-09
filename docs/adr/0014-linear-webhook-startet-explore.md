# Linear-Webhook startet Explore über das Label agent:explore

Ein Ticket soll in die Factory, ohne dass jemand `POST /jobs` von Hand aufruft. Linear schickt Issue-Events an `POST /webhooks/linear`. Kommt das Label `agent:explore` neu an ein Ticket (beim Anlegen oder per Update), legt mq einen Factory-Lauf `factory.explore` für dieses eine Ticket im Modus `publish` an.

- **Signatur statt API-Key.** Linear kann keinen Bearer-Token mitschicken. Die Route prüft `Linear-Signature` (HMAC-SHA256 des rohen Bodys) mit `LINEAR_WEBHOOK_SECRET` und lehnt Zustellungen älter als eine Minute ab. Ohne Secret antwortet sie mit 503.
- **Direkt publish.** Das Label setzt Christoph bewusst, ein Trockenlauf würde nur Kontingent kosten und nichts in Linear hinterlassen. Explore entfernt `agent:explore` beim Veröffentlichen, das löst keinen zweiten Lauf aus.
- **Eine jobId je Ticket** (`explore-WEI-45`, `onExisting: skip`). Doppelte Zustellungen und erneutes Setzen während eines Laufs legen keinen zweiten Job an. Nach Abschluss wird die ID wieder frei.
- **Ein Ticket je Lauf.** Explore könnte bis zu fünf Tickets eines Projekts bündeln. Ein Sammelfenster wäre zusätzlicher Zustand für wenig Ersparnis.

## Consequences

- Tickets eines Linear-Projekts ohne Eintrag in `factory/agents/projects.ts` scheitern auf minibee und landen als Slack-Alarm (ADR-0013).
- Im Archiv steht als Consumer `linear-webhook`.
- Andere Agenten (Implement, Review) brauchen eigene Labels und Job-Typen.
