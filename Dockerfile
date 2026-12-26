FROM rust:1.92-bookworm AS hyperconnect-builder

WORKDIR /hyperconnect
RUN apt-get update && apt-get install -y --no-install-recommends protobuf-compiler && rm -rf /var/lib/apt/lists/*
COPY native/hyperconnect/ ./
RUN cargo build --locked --release -p hyperconnect-bridge

FROM scratch AS hyperconnect-export
ARG TARGETARCH
COPY --from=hyperconnect-builder /hyperconnect/target/release/hyperconnect-bridge /hyperconnect-bridge-linux-${TARGETARCH}

FROM oven/bun:1.5.0 AS deps

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM deps AS builder

COPY . .
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
RUN bun run check && bun test && bun run build
ARG BUILD_MODE=aot
RUN bun run compile:${BUILD_MODE} --outfile ./awsl-webadb

FROM debian:bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends adb ffmpeg ca-certificates libstdc++6 \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/awsl-webadb ./awsl-webadb
COPY --from=hyperconnect-builder /hyperconnect/target/release/hyperconnect-bridge ./hyperconnect-bridge
COPY docker/entrypoint.sh ./docker-entrypoint.sh

RUN chmod +x ./docker-entrypoint.sh ./awsl-webadb ./hyperconnect-bridge \
  && ln -s awsl-webadb webadb

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV HOME=/var/lib/awsl-webadb
ENV ADB_SERVER_HOST=127.0.0.1
ENV ADB_SERVER_PORT=5037

VOLUME ["/var/lib/awsl-webadb"]

EXPOSE 3000

CMD ["./docker-entrypoint.sh"]
