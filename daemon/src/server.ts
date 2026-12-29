import { unlink } from "node:fs/promises";
import net, { type Server, type Socket } from "node:net";
import { dispatchRequest } from "./dispatcher.ts";
import type { Logger } from "./logger.ts";
import { type BackendFactory, PoolManager } from "./pool-manager.ts";
import type { AsyncEvent } from "./types.ts";
import {
  decodeRequestPayload,
  encodeAsyncEvent,
  encodeResponse,
  FrameDecoder,
} from "./wire.ts";

export interface DaemonServerOptions {
  readonly socketPath: string;
  readonly logger: Logger;
  readonly backendFactory?: BackendFactory;
  readonly workDir?: string;
}

export interface RunningDaemonServer {
  readonly socketPath: string;
  readonly manager: PoolManager;
  close(): Promise<void>;
}

function isUnixSocketPath(socketPath: string): boolean {
  return !socketPath.startsWith("\\\\.\\pipe\\");
}

export async function startDaemonServer(
  options: DaemonServerOptions,
): Promise<RunningDaemonServer> {
  const { socketPath, logger } = options;

  if (isUnixSocketPath(socketPath)) {
    await unlink(socketPath).catch(() => {});
  }

  let activeSocket: Socket | null = null;
  const pendingEvents: AsyncEvent[] = [];

  function writeToSocket(sock: Socket, buf: Buffer): void {
    if (!sock.destroyed && sock.writable) {
      sock.write(buf);
    }
  }

  function emitEvent(event: AsyncEvent): void {
    if (activeSocket && !activeSocket.destroyed && activeSocket.writable) {
      writeToSocket(activeSocket, encodeAsyncEvent(event));
      return;
    }
    pendingEvents.push(event);
  }

  const manager = new PoolManager({
    logger,
    emitEvent,
    ...(options.backendFactory
      ? { backendFactory: options.backendFactory }
      : {}),
    ...(options.workDir ? { workDir: options.workDir } : {}),
  });

  const server: Server = net.createServer((socket) => {
    activeSocket = socket;
    logger.info("shim_connected", { socketPath });

    // Flush any queued async events accumulated before reconnect.
    while (pendingEvents.length > 0) {
      const next = pendingEvents.shift();
      if (next) {
        writeToSocket(socket, encodeAsyncEvent(next));
      }
    }

    const decoder = new FrameDecoder();

    socket.on("data", (chunk: Buffer) => {
      let frames: Buffer[];
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        logger.error("wire_decode_error", {
          error: error instanceof Error ? error.message : String(error),
        });
        socket.destroy();
        return;
      }

      for (const payload of frames) {
        void handleFrame(socket, payload);
      }
    });

    socket.on("close", () => {
      if (activeSocket === socket) {
        activeSocket = null;
      }
      logger.info("shim_disconnected", { socketPath });
    });

    socket.on("error", (err) => {
      logger.warn("socket_error", { error: err.message });
    });
  });

  async function handleFrame(socket: Socket, payload: Buffer): Promise<void> {
    let requestId = 0;
    try {
      const decoded = decodeRequestPayload(payload);
      requestId = decoded.requestId;
      const response = await dispatchRequest(manager, decoded.request);
      writeToSocket(socket, encodeResponse(requestId, response));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("request_dispatch_failed", { requestId, error: message });
      writeToSocket(
        socket,
        encodeResponse(requestId, { kind: "error", code: 1, message }),
      );
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  logger.info("daemon_listening", { socketPath });

  return {
    socketPath,
    manager,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        if (activeSocket && !activeSocket.destroyed) {
          activeSocket.destroy();
        }
        server.close(() => resolve());
      });
      await manager.closeAll();
      if (isUnixSocketPath(socketPath)) {
        await unlink(socketPath).catch(() => {});
      }
      logger.info("daemon_stopped", { socketPath });
    },
  };
}
