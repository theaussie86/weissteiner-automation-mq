import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Config } from "./config.js";
import { createRedis } from "./redis.js";

// Die Queue factory liegt in einem eigenen Redis (ADR-0013), alle anderen im gemeinsamen.
export const FACTORY_QUEUE = "factory";

export class QueueNotConfiguredError extends Error {
  readonly statusCode = 503;
  constructor() {
    super("Queue factory not configured (FACTORY_REDIS_URL missing)");
  }
}

export interface Queues {
  get(name: string): Queue;
  close(): Promise<void>;
}

export function createQueues(redis: Redis, config: Pick<Config, "FACTORY_REDIS_URL">): Queues {
  const factoryRedis = config.FACTORY_REDIS_URL ? createRedis(config.FACTORY_REDIS_URL) : undefined;
  const queues = new Map<string, Queue>();
  return {
    get(name) {
      let queue = queues.get(name);
      if (!queue) {
        const connection = name === FACTORY_QUEUE ? factoryRedis : redis;
        if (!connection) throw new QueueNotConfiguredError();
        queue = new Queue(name, { connection });
        queues.set(name, queue);
      }
      return queue;
    },
    async close() {
      await Promise.all([...queues.values()].map((q) => q.close()));
      await factoryRedis?.quit();
    },
  };
}
