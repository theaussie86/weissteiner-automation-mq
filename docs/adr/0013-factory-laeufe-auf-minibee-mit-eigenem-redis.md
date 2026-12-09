# Factory-Läufe auf minibee, eigenes Redis für die Queue factory

Die Coding-Agenten der Software-Factory (Repo `factory`) brauchen pro Lauf einen eigenen Docker-Container und eine Wegwerf-Supabase. KVM2 hat dafür zu wenig RAM, und ein Container pro Lauf bräuchte den Docker-Socket (ADR-0012). Darum nimmt mq die Jobs nur an, und ein BullMQ-Worker aus dem Repo `factory` holt sie auf minibee über Tailscale ab.

- **Eigenes Redis `factory-redis`.** minibee führt Code aus Tickets und Repos aus und soll die Jobs von Pinfinity und der Dokumentenablage weder lesen noch anlegen können. Ein ACL-Benutzer im gemeinsamen Redis hätte Umbau und Neustart des produktiven, von Coolify verwalteten Redis verlangt.
- **Nur im Tailnet.** Der Port hängt an `127.0.0.1:6380` auf KVM2, `tailscale serve --tcp` reicht ihn ins Tailnet.
- **mq holt die Ergebnisse ab.** minibee bekommt keinen Zugang zu Postgres. Der Service `worker` vergleicht alle 15 Sekunden offene Archiv-Einträge mit Redis und schreibt Archiv und Callback. Endgültig gescheiterte Läufe meldet er als `slack.post-message` über das Credential `slack-homelab`.
- **Kein Retry.** Ein abgebrochener Lauf kann schon etwas veröffentlicht haben und kostet Kontingent.

## Consequences

- Das Payload-Schema steht hier und im Repo `factory`. Beide Seiten prüfen, Änderungen müssen in beide Repos.
- Die Hooks `onFinalFailure` und `onRetryScheduled` laufen für factory-Jobs nicht, die Slack-Meldung übernimmt der Abgleich.
- Ohne `FACTORY_REDIS_URL` antwortet `POST /jobs` für factory-Jobs mit 503.
