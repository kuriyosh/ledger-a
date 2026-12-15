FROM rust:1.98.1-bookworm AS execution
RUN apt-get update && apt-get install -y --no-install-recommends libclang-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY chain/execution/Cargo.toml chain/execution/Cargo.lock ./
COPY chain/execution/src src
RUN cargo build --locked && cp target/debug/ledgera-execution /bin/ledgera-execution

FROM node:24.22.3-bookworm-slim
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN npm install -g pnpm@12.23.0 && pnpm install --prod --frozen-lockfile
COPY packages/shared/src/receipt.ts packages/shared/src/receipt.ts
COPY chain/execution/*.ts chain/execution/
COPY --from=execution /bin/ledgera-execution /usr/local/bin/ledgera-execution
ENV LEDGERA_EXECUTION_BIN=/usr/local/bin/ledgera-execution HOST=0.0.0.0 DATA_DIR=/data GENESIS_FILE=/genesis RECEIPT_KEY_FILE=/run/secrets/receipt
CMD ["node","chain/execution/node.ts"]
