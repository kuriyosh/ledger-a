FROM node:24.22.3-bookworm-slim
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared/package.json packages/shared/package.json
RUN npm install -g pnpm@12.23.0 && pnpm install --prod --frozen-lockfile
COPY packages/shared/src packages/shared/src
COPY packages/abis/src packages/abis/src
COPY chain/execution/*.ts chain/execution/
ENV HOST=0.0.0.0 GENESIS_FILE=/genesis RECEIPT_KEY_FILE=/run/secrets/receipt
CMD ["node","chain/execution/node.ts"]
