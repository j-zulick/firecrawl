import express from "express";
import expressWs from "express-ws";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

// The crawl status socket is served by express-ws (ws 7) and used by clients
// on ws 8. Both lines had high advisories up to 7.5.15 and 8.23.3.
describe("WebSocket packages", () => {
  const { app } = expressWs(express());
  let server: ReturnType<typeof app.listen>;
  let url: string;

  beforeAll(async () => {
    app.ws("/echo", ws => {
      ws.on("message", message => ws.send(message));
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise(resolve => server.close(resolve)));

  it("locks only versions without known high advisories", () => {
    const lock = readFileSync(
      path.join(__dirname, "../../pnpm-lock.yaml"),
      "utf8",
    );
    const versions = [...lock.matchAll(/^ {2}ws@(\d+)\.(\d+)\.(\d+):$/gm)].map(
      m => m.slice(1, 4).map(Number),
    );
    expect(versions.map(v => v[0]).sort()).toEqual([7, 8]);
    for (const [major, minor, patch] of versions) {
      const [fixedMinor, fixedPatch] = major === 7 ? [5, 16] : [23, 4];
      expect(
        minor > fixedMinor || (minor === fixedMinor && patch >= fixedPatch),
        `ws ${major}.${minor}.${patch}`,
      ).toBe(true);
    }
  });

  it.each([true, false])(
    "carries whole, fragmented and large messages (compression %s)",
    async perMessageDeflate => {
      const client = new WebSocket(`${url}/echo`, { perMessageDeflate });
      const received: string[] = [];
      const big = "crawl ".repeat(200_000);
      await new Promise<void>((resolve, reject) => {
        client.on("error", reject);
        client.on("message", data => {
          received.push(data.toString());
          if (received.length === 3) resolve();
        });
        client.on("open", () => {
          client.send("whole");
          client.send("frag", { fin: false });
          client.send("mented", { fin: true });
          client.send(big);
        });
      });
      expect(received).toEqual(["whole", "fragmented", big]);
      const closed = new Promise(resolve => client.once("close", resolve));
      client.close(1000);
      expect(await closed).toBe(1000);
    },
  );
});
