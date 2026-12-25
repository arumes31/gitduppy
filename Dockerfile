# syntax=docker/dockerfile:1

# Compile natively on the build host for the target platform (no QEMU emulation
# of the Go toolchain in multi-arch builds).
FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine3.25@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS builder

WORKDIR /app

# Cache module downloads separately from the source for faster rebuilds.
COPY go.mod go.sum ./
RUN go mod download

COPY . .

# Declared here, not earlier: both platforms then share one module download.
ARG TARGETOS
ARG TARGETARCH
# Version metadata is injected at build time (docker build --build-arg ...).
ARG VERSION=dev
ARG BUILD_TIME=unknown
# -trimpath strips local filesystem paths; -s -w drop the symbol/debug tables to
# shrink the binary. CGO is disabled for a fully static build.
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build \
        -trimpath \
        -ldflags "-s -w -X main.Version=${VERSION} -X main.BuildTime=${BUILD_TIME}" \
        -o bin/gitduppy ./cmd/server

# git and git-lfs are required at runtime by the mirroring engine, so a
# distroless/scratch base is not viable; a pinned Alpine keeps the image small.
FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
LABEL org.opencontainers.image.source="https://github.com/arumes31/gitduppy"
# Part of the cache key of the RUN below: CI passes a new value per build, so apk
# upgrade really runs instead of coming from a stale layer cache.
ARG BUILD_TIME=unknown
# safe.directory '*' is baked into the system git config so the appuser can always
# operate on mirrored repositories regardless of their on-disk owner (e.g. repos
# created by a different UID, or when running under a read-only root filesystem
# where a per-user ~/.gitconfig could not be written). It is written at build time
# so no runtime write to /etc/gitconfig is needed.
# apk upgrade pulls security fixes published after the pinned base digest was built.
RUN apk --no-cache upgrade \
    && apk --no-cache add --upgrade 'busybox>=1.38.0-r13' 'busybox-binsh>=1.38.0-r13' 'ssl_client>=1.38.0-r13' \
    && apk --no-cache add ca-certificates su-exec git git-lfs wget \
    && git config --system --add safe.directory '*'

WORKDIR /app
COPY --from=builder /app/bin/gitduppy .
COPY --from=builder /app/internal/web ./internal/web
COPY --from=builder /app/static ./static

# Create appuser with explicit UID/GID 1000 to keep host mount ownership sane.
#
# No hard `USER appuser` directive is set on purpose: the entrypoint must run as
# root to chown the bind-mounted volumes (whose host-side ownership is arbitrary)
# before dropping to appuser via su-exec. A USER directive would run the entrypoint
# unprivileged and leave freshly-created, root-owned bind mounts unwritable — which
# would break the dev compose. The server process therefore still runs as the
# unprivileged UID 1000 (via su-exec), matching the industry-standard privilege-drop
# pattern used by the official postgres/redis images.
# The storage tree matches config.yaml's storage.* paths (base_path, ssh_path,
# backup_path) and the compose bind mounts; pre-creating it keeps a plain
# `docker run` (no mounts) working and gives bind mounts sane image-side parents.
# Only the writable data directories are owned by appuser; the binary, templates
# and static assets stay root-owned so the server process cannot modify them.
RUN addgroup -g 1000 -S appgroup && adduser -u 1000 -S appuser -G appgroup \
    && mkdir -p /app/storage/repos /app/storage/ssh /app/storage/backups /app/logs \
    && chown -R appuser:appgroup /app/storage /app/logs

COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

EXPOSE 8080

# Container-level liveness probe (compose/k8s may override with their own).
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget --quiet --tries=1 --spider http://localhost:8080/api/v1/health/live || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["./gitduppy"]
