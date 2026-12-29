import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createLogger } from "../src/logger.ts";
import { startDaemonServer } from "../src/server.ts";
import { PgFieldType } from "../src/types.ts";
import {
  FrameDecoder,
  Opcode,
  WireReader,
  WireWriter,
} from "../src/wire.ts";

class TestWireClient {
  private readonly socket: net.Socket;
  private readonly decoder = new FrameDecoder();
  private readonly waiters = new Map<number, (payload: Buffer) => void>();
  readonly events: Buffer[] = [];
  private nextReqId = 1;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      for (const frame of this.decoder.push(chunk)) {
        const reqId = frame.readUInt32BE(1);
        if (reqId === 0) {
          this.events.push(frame);
        } else {
          const resolve = this.waiters.get(reqId);
          if (resolve) {
            this.waiters.delete(reqId);
            resolve(frame);
          }
        }
      }
    });
  }

  static async connect(socketPath: string): Promise<TestWireClient> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection(socketPath, () => resolve(s));
      s.once("error", reject);
    });
    return new TestWireClient(socket);
  }

  call(
    opcode: number,
    writePayload?: (w: WireWriter) => void,
  ): Promise<Buffer> {
    const reqId = this.nextReqId;
    this.nextReqId += 1;
    const w = new WireWriter().writeU8(opcode).writeU32(reqId);
    writePayload?.(w);
    const frame = w.toFramedBuffer();
    return new Promise<Buffer>((resolve) => {
      this.waiters.set(reqId, resolve);
      this.socket.write(frame);
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

describe("Unix Socket Binary IPC E2E v2", () => {
  test("delivers inline ResultBundle in 1 frame for sync EXEC_SYNC and async EXEC_ORDERED", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "samp-pgsql-ipc2-"));
    const sockPath = path.join(tmpDir, "bridge.sock");

    const server = await startDaemonServer({
      socketPath: sockPath,
      logger: createLogger("error"),
      backendFactory: () => ({
        async query(_sql, params) {
          return [
            {
              fields: [
                { name: "id", fieldType: PgFieldType.INT4 },
                { name: "name", fieldType: PgFieldType.VARCHAR },
                { name: "bio", fieldType: PgFieldType.TEXT },
              ],
              rows: [["42", String(params?.[0] ?? "Tin"), null]],
              affectedRows: 1,
              insertId: 42,
            },
          ];
        },
        async ping() {},
        async close() {},
        stats: () => ({ total: 1, idle: 1, waiting: 0 }),
      }),
    });

    const client = await TestWireClient.connect(sockPath);

    try {
      // Connect
      const connRes = new WireReader(
        await client.call(Opcode.CONNECT, (w) => {
          w.writeString("127.0.0.1")
            .writeString("postgres")
            .writeString("")
            .writeString("db")
            .writeU32(0);
        }),
      );
      expect(connRes.readU8()).toBe(Opcode.RES_INT);
      connRes.readU32();
      connRes.readU8();
      const handleId = connRes.readI32();
      expect(handleId).toBe(1);

      // Sync EXEC_SYNC -> inline OP_RES_RESULT
      const syncRes = new WireReader(
        await client.call(Opcode.EXEC_SYNC, (w) => {
          w.writeU32(handleId)
            .writeString("SELECT id, name, bio FROM players WHERE name = $1")
            .writeParams([{ kind: "string", value: "Tin_VN" }]);
        }),
      );
      expect(syncRes.readU8()).toBe(Opcode.RES_RESULT);
      syncRes.readU32();
      expect(syncRes.readString()).toContain("SELECT id, name, bio");
      syncRes.readU32(); // execTimeUs
      expect(syncRes.readU16()).toBe(1); // result set count
      expect(syncRes.readI32()).toBe(1); // affected
      expect(syncRes.readI32()).toBe(42); // insertId
      expect(syncRes.readU16()).toBe(3); // fields
      expect(syncRes.readString()).toBe("id");
      expect(syncRes.readI32()).toBe(PgFieldType.INT4);
      expect(syncRes.readString()).toBe("name");
      expect(syncRes.readI32()).toBe(PgFieldType.VARCHAR);
      expect(syncRes.readString()).toBe("bio");
      expect(syncRes.readI32()).toBe(PgFieldType.TEXT);
      expect(syncRes.readU32()).toBe(1); // rows
      expect(syncRes.readU8()).toBe(0); // not null
      expect(syncRes.readString()).toBe("42");
      expect(syncRes.readU8()).toBe(0); // not null
      expect(syncRes.readString()).toBe("Tin_VN");
      expect(syncRes.readU8()).toBe(1); // bio IS NULL

      // Async EXEC_ORDERED -> server-push EVT_CALLBACK with inline ResultBundle
      await client.call(Opcode.EXEC_ORDERED, (w) => {
        w.writeU32(handleId)
          .writeU32(7)
          .writeString("player:5")
          .writeString("SELECT id, name, bio FROM players WHERE name = $1")
          .writeParams([{ kind: "string", value: "Async_User" }])
          .writeString("OnAccountLoaded")
          .writeArgs([{ kind: "int", value: 5 }]);
      });

      for (let i = 0; i < 20 && client.events.length === 0; i += 1) {
        await Bun.sleep(5);
      }
      expect(client.events).toHaveLength(1);
      const evt = new WireReader(client.events[0]!);
      expect(evt.readU8()).toBe(Opcode.EVT_CALLBACK);
      expect(evt.readU32()).toBe(0);
      expect(evt.readU32()).toBe(7);
      expect(evt.readString()).toBe("OnAccountLoaded");
      expect(evt.readArgs()).toEqual([{ kind: "int", value: 5 }]);
      // Inline bundle follows immediately (0 extra IPC needed!)
      expect(evt.readString()).toContain("SELECT id, name, bio");
    } finally {
      client.close();
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
