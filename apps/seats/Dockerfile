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
RUN apt-get update && apt-get install -y --no-install-recommends \
  git python3 ca-certificates bash tar procps gcc libc6-dev fuse3 s3fs \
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
