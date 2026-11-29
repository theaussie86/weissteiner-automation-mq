// Parallelität pro Queue. media (FFmpeg) und agents (ein Agent-Lauf belegt CPU, RAM
// und Abo-Kontingent, ADR-0012) laufen einzeln, integrations sind leichte HTTP-Calls.
const CONCURRENCY: Record<string, number> = { media: 1, agents: 1 };

export function queueConcurrency(queue: string): number {
  return CONCURRENCY[queue] ?? 5;
}
