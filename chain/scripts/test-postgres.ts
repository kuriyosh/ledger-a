import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export async function withPostgres(
  run: (databaseUrl: string) => Promise<void>,
) {
  const image = process.env.POSTGRES_IMAGE;
  assert(image, "Run via mise");
  const docker = (...args: string[]) =>
    execFileSync("docker", args, { encoding: "utf8" }).trim();
  const password = randomBytes(24).toString("hex");
  const container = docker(
    "run",
    "-d",
    "--rm",
    "-e",
    `POSTGRES_PASSWORD=${password}`,
    "-p",
    "127.0.0.1::5432",
    "-v",
    `${resolve("chain/execution/journal.sql")}:/docker-entrypoint-initdb.d/journal.sql:ro`,
    "--health-cmd",
    "pg_isready -h 127.0.0.1 -U postgres",
    "--health-interval",
    "1s",
    image,
  );
  try {
    for (let i = 0; i < 60; i++) {
      if (
        docker("inspect", "--format", "{{.State.Health.Status}}", container) ===
        "healthy"
      ) {
        const addr = docker("port", container, "5432/tcp");
        await run(`postgres://postgres:${password}@${addr}/postgres`);
        return;
      }
      await sleep(250);
    }
    throw new Error("PostgreSQL startup timed out");
  } finally {
    docker("rm", "-f", container);
  }
}
