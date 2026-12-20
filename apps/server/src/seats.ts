// VM seats executor (plan task 12): the managed executor without
// Cloudflare Containers. The Worker's wakeSeat() enqueues `{ jobId }` on
// SEAT_QUEUE (a DbQueue here); this pool drains it and runs each job
// with the same runSeatJob() the ContainerSeat Durable Object runs —
// claim, checkout, steps, cache, artifacts, checks, rollup — against a
// fresh Docker container per job (LocalContainer), destroyed afterwards.
//
// Isolation: one container per job, resource-limited (--cpus, --memory,
// --pids-limit), no privileged mode, no Docker socket, and an optional
// sandbox runtime (FLARE_SEAT_RUNTIME=runsc for gVisor). Not supported
// off Cloudflare yet: snapshots, retain-on-failure SSH, Artifacts
// mirrors, browser checks (jobs that need them fail closed as today).

import { LocalContainer } from "../../seats/src/local-docker.ts";
import { DEFAULT_TIMING, SEAT_MAX_RUNNING, runSeatJob, type SeatDeps, type SeatOutcome } from "../../seats/src/seat.ts";
import type { WorkerEnv } from "../../worker/src/env.ts";
import type { DbQueue, QueueMessage } from "./queue.ts";

export interface SeatPoolConfig {
  image: string;
  // Concurrent jobs on this VM (FLARE_SEATS; 0 = seats off).
  slots: number;
  cpus?: string;
  memory?: string;
  pidsLimit?: number;
  runtime?: string;
}

export function seatPoolConfigFromEnv(env: Record<string, string | undefined>): SeatPoolConfig | null {
  const image = env.FLARE_SEAT_IMAGE?.trim();
  const slots = Number(env.FLARE_SEATS ?? (image ? 2 : 0));
  if (!image || !Number.isInteger(slots) || slots <= 0) return null;
  // Same rule as the Cloudflare seats: tags must be immutable.
  if (/:latest$/.test(image) || !/[:@]/.test(image)) throw new Error("FLARE_SEAT_IMAGE must be pinned (tag or digest), never :latest");
  return {
    image,
    slots,
    cpus: env.FLARE_SEAT_CPUS || "2",
    memory: env.FLARE_SEAT_MEMORY || "6g",
    pidsLimit: Number(env.FLARE_SEAT_PIDS || 4096),
    runtime: env.FLARE_SEAT_RUNTIME || undefined,
  };
}

export function dockerRunArgs(cfg: SeatPoolConfig): string[] {
  const args = ["--security-opt", "no-new-privileges", "--cap-drop", "NET_RAW"];
  if (cfg.cpus) args.push("--cpus", cfg.cpus);
  if (cfg.memory) args.push("--memory", cfg.memory, "--memory-swap", cfg.memory);
  if (cfg.pidsLimit) args.push("--pids-limit", String(cfg.pidsLimit));
  if (cfg.runtime) args.push("--runtime", cfg.runtime);
  args.push("--label", "flare.seat=1");
  return args;
}

// The env fields seats read (WorkerEnv narrows to this).
export type SeatPoolEnv = Pick<WorkerEnv, "DB" | "RUN_QUEUE"> &
  Partial<Pick<WorkerEnv, "CACHE" | "ANALYTICS" | "EMAIL" | "GITHUB_APP_ID" | "GITHUB_PRIVATE_KEY" | "NOTIFY_FROM_EMAIL" | "SECRETS_KEY" | "FLARE_CLOUD">>;

type RunJob = (deps: SeatDeps, jobId: string) => Promise<SeatOutcome>;

export class SeatPool {
  private readonly cfg: SeatPoolConfig;
  private readonly env: SeatPoolEnv;
  private readonly queue: DbQueue;
  private readonly run: RunJob;
  private readonly makeContainer: () => LocalContainer;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly log: (level: string, msg: string, extra?: Record<string, unknown>) => void;

  constructor(
    cfg: SeatPoolConfig,
    env: SeatPoolEnv,
    queue: DbQueue,
    log: (level: string, msg: string, extra?: Record<string, unknown>) => void,
    opts: { run?: RunJob; makeContainer?: () => LocalContainer } = {},
  ) {
    this.cfg = cfg;
    this.env = env;
    this.queue = queue;
    this.log = log;
    this.run = opts.run ?? runSeatJob;
    this.makeContainer = opts.makeContainer ?? (() => new LocalContainer(cfg.image, undefined, dockerRunArgs(cfg)));
  }

  busy(): number {
    return this.inFlight.size;
  }

  private deps(container: LocalContainer): SeatDeps {
    const env = this.env;
    return {
      db: env.DB,
      cache: env.CACHE,
      queue: env.RUN_QUEUE,
      seatQueue: this.queue,
      ai: undefined,
      analytics: env.ANALYTICS,
      appId: env.GITHUB_APP_ID,
      appKey: env.GITHUB_PRIVATE_KEY,
      mail: { EMAIL: env.EMAIL, NOTIFY_FROM_EMAIL: env.NOTIFY_FROM_EMAIL, SECRETS_KEY: env.SECRETS_KEY },
      secretsKey: env.SECRETS_KEY,
      hosted: env.FLARE_CLOUD === "1" ? true : undefined,
      container,
      containerStart: { entrypoint: ["sleep", "infinity"] },
      maxRunning: SEAT_MAX_RUNNING,
      timing: DEFAULT_TIMING,
      // Follow-on jobs (promoted needs, retries) wake through the queue.
      spawn: async (id) => {
        await this.queue.send({ jobId: id });
      },
    };
  }

  private start(jobId: string): void {
    const container = this.makeContainer();
    const task = (async () => {
      try {
        const out = await this.run(this.deps(container), jobId);
        this.log("info", "seat job finished", { jobId, status: out.status, ...("detail" in out ? { detail: out.detail } : {}) });
      } catch (err) {
        this.log("error", "seat job crashed", { jobId, error: String(err) });
      } finally {
        try {
          container.destroy();
        } catch {
          // Already gone.
        }
      }
    })();
    this.inFlight.add(task);
    void task.finally(() => this.inFlight.delete(task));
  }

  // One drain pass: take wakes while slots are free; ack each started
  // job (runSeatJob owns the claim, so a duplicate wake just skips);
  // wakes beyond capacity are retried in 15s, never dropped.
  async tick(): Promise<number> {
    const free = this.cfg.slots - this.inFlight.size;
    if (free <= 0) return 0;
    return this.queue.consume(
      async (messages: QueueMessage[]) => {
        for (const msg of messages) {
          const body = msg.body;
          const jobId = typeof body === "object" && body !== null && "jobId" in body ? (body as { jobId: unknown }).jobId : null;
          if (typeof jobId !== "string" || !jobId) {
            msg.ack();
            continue;
          }
          if (this.inFlight.size >= this.cfg.slots) {
            msg.retry({ delaySeconds: 15 });
            continue;
          }
          this.start(jobId);
          msg.ack();
        }
      },
      { max: free, maxRetries: 1000 },
    );
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }
}
