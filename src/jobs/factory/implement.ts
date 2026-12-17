import { UnrecoverableError } from "bullmq";
import { z } from "zod";
import { registerJobType } from "../registry.js";

// Läuft im Repo factory auf minibee (ADR-0013). Hier steht nur, was POST /jobs annimmt.
// Kein Retry: Ein abgebrochener Lauf kann schon einen Branch gepusht oder einen PR geöffnet haben.
registerJobType({
  name: "factory.implement",
  queue: "factory",
  payloadSchema: z.strictObject({
    ticket: z.string().regex(/^[A-Z]+-\d+$/),
    // dry-run ohne Claude, run mit Claude, publish öffnet Draft-PR und aktualisiert Linear.
    mode: z.enum(["dry-run", "run", "publish"]).default("dry-run"),
  }),
  process: async () => {
    throw new UnrecoverableError("factory-Jobs laufen auf minibee, nicht in mq");
  },
});
