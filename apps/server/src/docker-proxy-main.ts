// Entry for the docker-proxy compose service (bundled as docker-proxy.mjs).
import { startDockerProxy } from "./docker-proxy.ts";

const image = process.env.FLARE_SEAT_IMAGE?.trim();
if (!image) {
  console.error(JSON.stringify({ level: "error", msg: "FLARE_SEAT_IMAGE is required" }));
  process.exit(2);
}
const port = Number(process.env.PROXY_PORT ?? 2375);
startDockerProxy(
  {
    socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock",
    image,
    runtimes: (process.env.FLARE_SEAT_RUNTIME ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  },
  port,
);
console.log(JSON.stringify({ level: "info", msg: "docker proxy listening", port, image }));
