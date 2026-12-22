// @vitest-environment node
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";

const HEALTHY: Record<string, string | Buffer> = {
  "/": "<title>Wreckterra</title><script type=\"module\" crossorigin src=\"/assets/index-a1.js\"></script>",
  "/assets/index-a1.js": "const game = 1;",
};

let server: Server | undefined;
afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

/** Serve the pages on a local port, after this many failed answers, and return what the real script said. */
async function liveCheck(pages: Record<string, string | Buffer>, failures = 0, cutOff = false): Promise<{ code: number | null; output: string }> {
  let left = failures;
  server = createServer((request, response) => {
    if (left-- > 0) return void response.writeHead(503).end();
    const body = pages[new URL(request.url ?? "/", "http://localhost").pathname];
    if (cutOff && body !== undefined) {
      response.writeHead(200, { "content-length": Buffer.byteLength(body) + 1 }).write(body, () => response.destroy());
      return;
    }
    response.writeHead(body === undefined ? 404 : 200).end(body);
  });
  await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn("bash", ["scripts/live-check.sh", base], { env: { ...process.env, LIVE_CHECK_TRIES: String(failures + 1), LIVE_CHECK_WAIT_SECONDS: "0" } });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, output };
}

it("a healthy site passes the live check", async () => {
  const { code, output } = await liveCheck(HEALTHY);
  expect(output).not.toContain("FAILED");
  expect(code).toBe(0);
});

it("a page with the wrong content fails the live check", async () => {
  for (const path of Object.keys(HEALTHY)) {
    // Every address answers 200, and one of them answers with nothing.
    const { code, output } = await liveCheck({ ...HEALTHY, [path]: "" });
    expect(output, path).toContain("FAILED");
    expect(code, path).toBe(1);
    await new Promise<void>((done) => server!.close(() => done()));
    server = undefined;
  }
});

it("one failed answer does not fail the live check", async () => {
  const { code, output } = await liveCheck(HEALTHY, 1);
  expect(output).not.toContain("FAILED");
  expect(code).toBe(0);
});

it("a page that is cut off fails the live check", async () => {
  // Every address answers 200 with the right first bytes, and the connection drops before the end.
  const { code, output } = await liveCheck(HEALTHY, 0, true);
  expect(output).toContain("the transfer did not finish");
  expect(output).not.toContain("ok:");
  expect(code).toBe(1);
});
