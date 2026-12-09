import { UnrecoverableError } from "bullmq";
import { z } from "zod";
import { registerJobType } from "../registry.js";

// Läuft im Repo factory auf minibee (ADR-0013). Hier steht nur, was POST /jobs annimmt.
// Kein Retry: Ein abgebrochener Lauf kann schon etwas veröffentlicht haben.
registerJobType({
  name: "factory.explore",
  queue: "factory",
  payloadSchema: z.strictObject({
    tickets: z.array(z.string().regex(/^[A-Z]+-\d+$/)).min(1).max(5),
    // dry-run ohne Claude, run mit Claude, publish schreibt zusätzlich nach Linear.
    mode: z.enum(["dry-run", "run", "publish"]).default("dry-run"),
  }),
  process: async () => {
    throw new UnrecoverableError("factory-Jobs laufen auf minibee, nicht in mq");
  },
});
