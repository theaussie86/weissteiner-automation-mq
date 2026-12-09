import Fastify from "fastify";
import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { FastifyAdapter } from "@bull-board/fastify";
import { loadConfig } from "../config.js";
import { createRedis } from "../redis.js";
import { createQueues, FACTORY_QUEUE } from "../queues.js";
import { QUEUES } from "../jobs/registry.js";

// Bull Board läuft als eigener Service ohne öffentliche Domain.
// Production: Port nur auf 127.0.0.1 des Hosts gebunden — Zugriff via SSH-Tunnel.
const config = loadConfig();
const queues = createQueues(createRedis(config.REDIS_URL), config);
const names = QUEUES.filter((name) => name !== FACTORY_QUEUE || config.FACTORY_REDIS_URL);

const serverAdapter = new FastifyAdapter();
createBullBoard({
  queues: names.map((name) => new BullMQAdapter(queues.get(name))),
  serverAdapter,
});

const app = Fastify({ logger: true });
await app.register(serverAdapter.registerPlugin(), { prefix: "/" });
await app.listen({ port: config.PORT, host: "0.0.0.0" });
