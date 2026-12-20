// Workflow step port: the slice of Cloudflare's WorkflowStep the forge
// workflows call (do with/without config, sleep). Workflow bodies take
// this, so the Node host can drive the same code with its own durable
// step runner (apps/server/src/workflows.ts). See platform.ts.

export type StepBackoff = "constant" | "linear" | "exponential";

export interface StepConfigPort {
  retries?: { limit: number; delay: string | number; backoff?: StepBackoff };
  timeout?: string | number;
}

export interface WorkflowStepPort {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, config: StepConfigPort, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: number | string): Promise<void>;
}

// The Workflow binding slice callers use to start an instance.
export interface WorkflowLauncher<P> {
  create(options?: { id?: string; params?: P }): Promise<unknown>;
}
