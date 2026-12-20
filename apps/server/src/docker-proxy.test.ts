import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { checkCreate, checkPull, startDockerProxy } from "./docker-proxy.ts";

const IMG = "flare-seat:abc";
const ok = () => ({
  Image: IMG,
  Labels: { "flare.seat": "1" },
  HostConfig: { SecurityOpt: ["no-new-privileges"], Memory: 512 << 20, PidsLimit: 256, CapDrop: ["NET_RAW"] },
});

describe("checkCreate", () => {
  const cfg = { image: IMG, runtimes: ["runsc"] };
  it("accepts a seat-shaped create", () => {
    expect(checkCreate(ok(), cfg)).toBeNull();
    const g = ok();
    Object.assign(g.HostConfig, { Runtime: "runsc" });
    expect(checkCreate(g, cfg)).toBeNull();
  });
  it.each([
    ["other image", (b: ReturnType<typeof ok>) => (b.Image = "alpine:3")],
    ["no seat label", (b: ReturnType<typeof ok>) => (b.Labels = {} as { "flare.seat": string })],
    ["privileged", (b: ReturnType<typeof ok>) => Object.assign(b.HostConfig, { Privileged: true })],
    ["host bind", (b: ReturnType<typeof ok>) => Object.assign(b.HostConfig, { Binds: ["/:/host"] })],
    ["mounts", (b: ReturnType<typeof ok>) => Object.assign(b.HostConfig, { Mounts: [{ Type: "bind", Source: "/var/run/docker.sock" }] })],
    ["devices", (b: ReturnType<typeof ok>) => Object.assign(b.HostConfig, { Devices: [{ PathOnHost: "/dev/sda" }] })],
    ["cap add", (b: ReturnType<typeof ok>) => Object.assign(b.HostConfig, { CapAdd: ["SYS_ADMIN"] })],
    ["host pid", (b: ReturnType<typeof ok>) => Object.assign(b.HostConfig, { PidMode: "host" })],
    ["host net", (b: ReturnType<typeof ok>) => Object.assign(b.HostConfig, { NetworkMode: "host" })],
    ["unconfined", (b: ReturnType<typeof ok>) => (b.HostConfig.SecurityOpt = ["no-new-privileges", "seccomp=unconfined"])],
    ["no nnp", (b: ReturnType<typeof ok>) => (b.HostConfig.SecurityOpt = [])],
    ["no memory limit", (b: ReturnType<typeof ok>) => (b.HostConfig.Memory = 0)],
    ["unknown runtime", (b: ReturnType<typeof ok>) => Object.assign(b.HostConfig, { Runtime: "kata" })],
  ])("refuses %s", (_name, mutate) => {
    const b = ok();
    mutate(b);
    expect(checkCreate(b, cfg)).not.toBeNull();
  });
  it("pulls only the seat image", () => {
    expect(checkPull(new URLSearchParams("fromImage=flare-seat&tag=abc"), IMG)).toBeNull();
    expect(checkPull(new URLSearchParams("fromImage=docker.io/library/alpine&tag=3"), IMG)).not.toBeNull();
  });
});

// Real daemon + real docker CLI through the proxy (skips without a socket).
const SOCK = "/var/run/docker.sock";
const E2E_IMAGE = process.env.FLARE_PROXY_E2E_IMAGE;
describe.runIf(existsSync(SOCK) && E2E_IMAGE)("docker proxy against the real daemon", () => {
  const docker = (host: string, ...args: string[]) =>
    new Promise<{ ok: boolean; out: string; err: string }>((resolve) =>
      execFile("docker", args, { env: { ...process.env, DOCKER_HOST: host }, timeout: 60_000 }, (e, o, er) =>
        resolve({ ok: !e, out: String(o), err: String(er) }),
      ).stdin?.end("piped-input\n"),
    );

  it("runs the seat lifecycle and refuses escapes", async () => {
    const image = E2E_IMAGE ?? "";
    const server = startDockerProxy({ socketPath: SOCK, image, runtimes: [] }, 0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const host = `tcp://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const seat = ["--security-opt", "no-new-privileges", "--memory", "256m", "--pids-limit", "128", "--label", "flare.seat=1"];
    const name = `proxy-e2e-${Date.now()}`;

    const run = await docker(host, "run", "-d", "--rm", "--name", name, ...seat, image, "sleep", "60");
    expect(run.err).toBe("");
    const exec = await docker(host, "exec", "-i", name, "sh", "-c", "cat; echo -n done");
    expect(exec.ok).toBe(true);
    expect(exec.out).toBe("piped-input\ndone");
    expect((await docker(host, "inspect", "-f", "{{.State.Running}}", name)).out.trim()).toBe("true");

    for (const bad of [
      ["run", "-d", "--rm", "--privileged", ...seat, image, "true"],
      ["run", "-d", "--rm", "-v", "/:/host", ...seat, image, "true"],
      ["run", "-d", "--rm", ...seat, "alpine:3", "true"],
      ["run", "-d", "--rm", "--security-opt", "no-new-privileges", "--memory", "256m", "--pids-limit", "128", image, "true"],
      ["ps"],
      ["volume", "ls"],
    ]) {
      const r = await docker(host, ...bad);
      expect(r.ok, bad.join(" ")).toBe(false);
      expect(r.err).toMatch(/flare docker proxy|403|Forbidden/);
    }

    // A non-seat container on the same daemon is untouchable.
    const outside = await docker(`unix://${SOCK}`, "run", "-d", "--rm", image, "sleep", "60");
    const outsideId = outside.out.trim();
    expect((await docker(host, "exec", outsideId, "true")).ok).toBe(false);
    expect((await docker(host, "rm", "-f", outsideId)).ok).toBe(false);
    await docker(`unix://${SOCK}`, "rm", "-f", outsideId);

    expect((await docker(host, "rm", "-f", name)).ok).toBe(true);
    server.close();
  }, 120_000);
});
