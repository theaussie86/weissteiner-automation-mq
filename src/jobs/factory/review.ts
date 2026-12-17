import { UnrecoverableError } from "bullmq";
import { z } from "zod";
import { registerJobType } from "../registry.js";

// Läuft im Repo factory auf minibee (ADR-0013). Hier steht nur, was POST /jobs annimmt.
// Kein Retry: Ein abgebrochener Lauf kann schon Fixes gepusht oder ein Review geschrieben haben.
registerJobType({
  name: "factory.review",
  queue: "factory",
  payloadSchema: z.strictObject({
    pr: z.string().url(),
    // dry-run ohne Claude, run mit Claude, publish pusht Fixes, postet Review und nimmt PR aus dem Draft.
    mode: z.enum(["dry-run", "run", "publish"]).default("dry-run"),
  }),
  process: async () => {
    throw new UnrecoverableError("factory-Jobs laufen auf minibee, nicht in mq");
  },
});
