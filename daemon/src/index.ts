import { createLogger, parseLogLevel } from "./logger.ts";
import { startDaemonServer } from "./server.ts";

function defaultSocketPath(): string {
  if (process.platform === "win32") {
    return "\\\\.\\pipe\\samp-pgsql-bridge";
  }
  return "/tmp/samp-pgsql.sock";
}

function parseArgs(argv: readonly string[]): {
  readonly socketPath: string;
  readonly workDir: string;
} {
  let socketPath = process.env.PG_BRIDGE_SOCK?.trim() || defaultSocketPath();
  let workDir = process.cwd();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--socket" && argv[i + 1]) {
      socketPath = argv[i + 1] ?? socketPath;
      i += 1;
    } else if (arg === "--workdir" && argv[i + 1]) {
      workDir = argv[i + 1] ?? workDir;
      i += 1;
    }
  }

  return { socketPath, workDir };
}

async function main(): Promise<void> {
  const logger = createLogger(parseLogLevel(process.env.PG_LOG_LEVEL));
  const { socketPath, workDir } = parseArgs(process.argv.slice(2));

  const running = await startDaemonServer({
    socketPath,
    workDir,
    logger,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("daemon_shutdown_signal", { signal });
    await running.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "fatal", error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exit(1);
});
