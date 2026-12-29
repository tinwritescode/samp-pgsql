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

describe("Unix Socket Binary IPC E2E", () => {
  test("executes sync query, cache reads, format, and async tquery callback over socket", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "samp-pgsql-ipc-"));
    const sockPath = path.join(tmpDir, "bridge.sock");

    const server = await startDaemonServer({
      socketPath: sockPath,
      logger: createLogger("error"),
      backendFactory: () => ({
        async query(sql: string) {
          if (sql.includes("INSERT")) {
            return [
              {
                fields: [{ name: "id", oid: 23, fieldType: PgFieldType.INT4 }],
                rows: [["123"]],
                affectedRows: 1,
                insertId: 123,
              },
            ];
          }
          return [
            {
              fields: [
                { name: "id", oid: 23, fieldType: PgFieldType.INT4 },
                { name: "username", oid: 1043, fieldType: PgFieldType.VARCHAR },
                { name: "cash", oid: 700, fieldType: PgFieldType.FLOAT4 },
              ],
              rows: [["42", "Tin_VN", "999.5"]],
              affectedRows: 1,
              insertId: 0,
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
      // 1. Ping
      const pingRes = new WireReader(await client.call(Opcode.PING));
      expect(pingRes.readU8()).toBe(Opcode.RES_INT);
      pingRes.readU32();
      expect(pingRes.readU8()).toBe(1);
      expect(pingRes.readI32()).toBe(1);

      // 2. Connect
      const connRes = new WireReader(
        await client.call(Opcode.CONNECT, (w) => {
          w.writeString("127.0.0.1")
            .writeString("postgres")
            .writeString("secret")
            .writeString("gtavlc")
            .writeU32(0);
        }),
      );
      expect(connRes.readU8()).toBe(Opcode.RES_INT);
      connRes.readU32();
      expect(connRes.readU8()).toBe(1);
      const handleId = connRes.readI32();
      expect(handleId).toBe(1);

      // 3. Sync pg_query with INSERT RETURNING id
      const syncRes = new WireReader(
        await client.call(Opcode.QUERY, (w) => {
          w.writeU32(handleId)
            .writeString("INSERT INTO players(name) VALUES ('Tin') RETURNING id")
            .writeU8(1);
        }),
      );
      expect(syncRes.readU8()).toBe(Opcode.RES_INT);
      syncRes.readU32();
      syncRes.readU8();
      const syncCacheId = syncRes.readI32();
      expect(syncCacheId).toBeGreaterThan(0);

      const insertIdRes = new WireReader(
        await client.call(Opcode.CACHE_INSERT_ID),
      );
      insertIdRes.readU8();
      insertIdRes.readU32();
      insertIdRes.readU8();
      expect(insertIdRes.readI32()).toBe(123);

      // 4. Async pg_tquery + callback event + active cache lifecycle
      await client.call(Opcode.TQUERY, (w) => {
        w.writeU32(handleId)
          .writeU32(99) // amxId
          .writeString("SELECT id, username, cash FROM players WHERE id = 42")
          .writeString("OnAccountLoaded")
          .writeArgs([{ kind: "int", value: 5 }]);
      });

      // Wait briefly for server-push EVT_CALLBACK
      for (let i = 0; i < 20 && client.events.length === 0; i += 1) {
        await Bun.sleep(5);
      }
      expect(client.events.length).toBe(1);
      const evt = new WireReader(client.events[0]!);
      expect(evt.readU8()).toBe(Opcode.EVT_CALLBACK);
      expect(evt.readU32()).toBe(0); // requestId=0 for async event
      expect(evt.readU32()).toBe(99); // amxId
      const asyncCacheId = evt.readU32();
      expect(evt.readString()).toBe("OnAccountLoaded");
      expect(evt.readArgs()).toEqual([{ kind: "int", value: 5 }]);

      // Activate cache like C shim does right before amx_Exec
      await client.call(Opcode.CACHE_SET_ACTIVE, (w) =>
        w.writeU32(asyncCacheId),
      );

      const userRes = new WireReader(
        await client.call(Opcode.CACHE_GET_VALUE_NAME, (w) =>
          w.writeU32(0).writeString("username"),
        ),
      );
      expect(userRes.readU8()).toBe(Opcode.RES_STRING);
      userRes.readU32();
      expect(userRes.readU8()).toBe(1);
      expect(userRes.readString()).toBe("Tin_VN");

      const cashRes = new WireReader(
        await client.call(Opcode.CACHE_GET_VALUE_NAME_FLOAT, (w) =>
          w.writeU32(0).writeString("cash"),
        ),
      );
      expect(cashRes.readU8()).toBe(Opcode.RES_FLOAT);
      cashRes.readU32();
      expect(cashRes.readU8()).toBe(1);
      expect(cashRes.readF32()).toBeCloseTo(999.5, 4);

      // Complete callback frees unsaved cache
      await client.call(Opcode.CACHE_COMPLETE_CALLBACK, (w) =>
        w.writeU32(asyncCacheId),
      );
      const validRes = new WireReader(
        await client.call(Opcode.CACHE_IS_VALID, (w) =>
          w.writeU32(asyncCacheId),
        ),
      );
      validRes.readU8();
      validRes.readU32();
      validRes.readU8();
      expect(validRes.readI32()).toBe(0);
    } finally {
      client.close();
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
