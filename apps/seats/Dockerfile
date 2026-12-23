# Flare Actions seat image: a plain Linux toolchain box. The seat Durable
# Object drives everything through exec calls, so the entrypoint just
# sleeps — no agent code lives in here, and runner logic changes never
# require an image rebuild.
FROM node:26-slim

# Per-domain egress shim (egress.c): compiled in-image so the .so always
# matches the runtime glibc, then the toolchain is purged in the same
# layer — the final image carries only /opt/flare/egress.so (~70KB).
# Sandbox SDK 1.0 guest side: the shim serves Files/DirectoryBackup
# container RPCs, and fuse3+s3fs back S3Mount R2 mounts. Pinned to
# the sandbox 1.0.0 release; the setup content tag rebuilds on any
# change here, same as the egress shim.
COPY --from=docker.io/cloudflare/sandbox:1.0.0 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY egress.c /tmp/egress.c
# python3-pip puts `pip`/`pip3` on PATH so GitHub-style `pip install x`
# steps work (setup-python images ship pip; exit 127 without it). Debian
# marks the system Python externally managed (PEP 668); seats are
# throwaway per-job containers, so let pip install into it like GHA does.
# This lives in /etc/pip.conf, not ENV: Cloudflare does not pass image ENV
# to exec'd steps, so an ENV here works in local Docker and not on seats.
# python-is-python3 adds the bare `python` command setup-python provides;
# curl is on every GitHub-hosted image and workflow steps assume it.
RUN apt-get update && apt-get install -y --no-install-recommends \
  git python3 python3-pip python3-venv python-is-python3 curl ca-certificates bash tar procps gcc libc6-dev fuse3 s3fs \
  && printf '[global]\nbreak-system-packages = true\ndisable-pip-version-check = true\n' > /etc/pip.conf \
  && mkdir -p /opt/flare \
  && gcc -O2 -Wall -Wextra -shared -fPIC -o /opt/flare/egress.so /tmp/egress.c -ldl \
  && rm /tmp/egress.c \
  && apt-get purge -y gcc libc6-dev && apt-get autoremove -y --purge \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/*

# Playwright's Chromium system deps + browser, baked in so e2e jobs skip
# the ~2-3 min `npx playwright install --with-deps chromium` (apt-get of
# ~100 packages + a 170MB download) on every job. Browsers live at a
# fixed path; a job pinning a different Playwright version still works
# (its install just downloads its own build next to this one).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ARG PLAYWRIGHT_VERSION=1.62.1
RUN npx -y playwright@${PLAYWRIGHT_VERSION} install --with-deps chromium \
  && chmod -R a+rX /ms-playwright \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /root/.npm

WORKDIR /work
CMD ["sleep", "infinity"]
