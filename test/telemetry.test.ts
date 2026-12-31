import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error: plain JavaScript Worker module without type declarations
import worker, { handlePing, parsePing } from "../site/worker.mjs";
import {
  anonId,
  PING_URL,
  pingArch,
  pingOs,
  pingPayload,
  pingVersion,
  Telemetry,
  telemetryBlock,
} from "../src/core/telemetry.ts";
import { Store } from "../src/store/store.ts";
import { type Rig, rig, runCliNode } from "./helpers.ts";

const SECRET = "a".repeat(64);
const JAN_1 = Date.UTC(2027, 0, 1, 10);
const JAN_31 = Date.UTC(2027, 0, 31, 23, 59);
const FEB_1 = Date.UTC(2027, 1, 1, 0, 1);
const DAY = 24 * 60 * 60_000;

describe("the anonymous id", () => {
  it("is the same all month and changes with the month", () => {
    expect(anonId(SECRET, JAN_1)).toBe(anonId(SECRET, JAN_31));
    expect(anonId(SECRET, JAN_31)).not.toBe(anonId(SECRET, FEB_1));
    expect(anonId(SECRET, JAN_1)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("comes from the random secret alone", () => {
    expect(anonId(SECRET, JAN_1)).not.toBe(anonId("b".repeat(64), JAN_1));
    const payload = JSON.stringify(
      pingPayload({ secret: SECRET, now: JAN_1, version: "0.4.29", platform: "darwin", arch: "arm64", mode: "cli" }),
    );
    for (const personal of [hostname(), userInfo().username, SECRET]) {
      if (personal.length > 2) expect(payload).not.toContain(personal);
    }
  });
});

describe("the ping payload", () => {
  it("has exactly the five public fields and the format version", () => {
    const payload = pingPayload({
      secret: SECRET,
      now: JAN_1,
      version: "0.4.29",
      platform: "darwin",
      arch: "arm64",
      mode: "desktop",
    });
    expect(Object.keys(payload).sort()).toEqual(["anonId", "arch", "mode", "os", "v", "version"]);
    expect(payload).toMatchObject({ v: 1, version: "0.4.29", os: "darwin", arch: "arm64", mode: "desktop" });
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(200);
  });

  it("maps everything else to a fixed value", () => {
    expect(pingOs("freebsd")).toBe("other");
    expect(pingOs("win32")).toBe("win32");
    expect(pingArch("ia32")).toBe("other");
    expect(pingArch("x64")).toBe("x64");
    expect(pingVersion("0.5.0-beta.1")).toBe("0.5.0-beta.1");
    expect(pingVersion("0.4.29 /Users/alex")).toBe("0.0.0");
    expect(pingVersion("")).toBe("0.0.0");
  });
});

describe("turning it off from the environment", () => {
  it("is off under tests and CI", () => {
    expect(telemetryBlock({ NODE_ENV: "test" })).toBe("test");
    expect(telemetryBlock({ VITEST: "true" })).toBe("test");
    expect(telemetryBlock({ CI: "1" })).toBe("test");
  });

  it("honours DO_NOT_TRACK and MINGLE_TELEMETRY", () => {
    expect(telemetryBlock({ DO_NOT_TRACK: "1" })).toBe("do_not_track");
    expect(telemetryBlock({ DO_NOT_TRACK: "true" })).toBe("do_not_track");
    expect(telemetryBlock({ DO_NOT_TRACK: "0" })).toBeNull();
    for (const off of ["0", "false", "off", "OFF"]) {
      expect(telemetryBlock({ MINGLE_TELEMETRY: off })).toBe("mingle_telemetry");
    }
    expect(telemetryBlock({ MINGLE_TELEMETRY: "1" })).toBeNull();
    expect(telemetryBlock({})).toBeNull();
  });
});

describe("sending", () => {
  let dir: string | undefined;
  let store: Store | undefined;
  afterEach(() => {
    store?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    store = undefined;
    dir = undefined;
  });

  function setup(options: { env?: Record<string, string | undefined>; respond?: () => Promise<Response> } = {}) {
    dir = mkdtempSync(join(tmpdir(), "mingle-telemetry-"));
    store = new Store(join(dir, "mingle.db"));
    const clock = { now: JAN_1 };
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      options.respond ? options.respond() : new Response(null, { status: 204 }),
    );
    const telemetry = new Telemetry({
      store,
      version: "0.4.29",
      mode: "cli",
      env: options.env ?? {},
      platform: "linux",
      arch: "x64",
      fetch: fetch as unknown as typeof globalThis.fetch,
      now: () => clock.now,
    });
    return { telemetry, fetch, clock, store };
  }

  it("sends at most once a UTC day, and again the next day", async () => {
    const { telemetry, fetch, clock, store } = setup();
    expect(await telemetry.check()).toBe("sent");
    expect(await telemetry.check()).toBe("skipped");
    clock.now += 12 * 60 * 60_000;
    expect(await telemetry.check()).toBe("skipped");
    clock.now = JAN_1 + DAY;
    expect(await telemetry.check()).toBe("sent");
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(PING_URL);
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      v: 1,
      anonId: anonId(store.telemetry().secret, JAN_1),
      version: "0.4.29",
      os: "linux",
      arch: "x64",
      mode: "cli",
    });
    expect(parsePing(String(init?.body))).not.toBeNull();
  });

  it("sends nothing when the owner turns it off", async () => {
    const { telemetry, fetch } = setup();
    expect(telemetry.setEnabled(false)).toMatchObject({ enabled: false, active: false });
    expect(await telemetry.check()).toBe("skipped");
    expect(fetch).not.toHaveBeenCalled();
    expect(telemetry.setEnabled(true).active).toBe(true);
  });

  it("sends nothing under DO_NOT_TRACK, MINGLE_TELEMETRY=0 or tests", async () => {
    for (const env of [{ DO_NOT_TRACK: "1" }, { MINGLE_TELEMETRY: "0" }, { VITEST: "true" }, { CI: "true" }]) {
      const { telemetry, fetch } = setup({ env });
      expect(telemetry.view()).toMatchObject({ active: false, enabled: true });
      expect(await telemetry.check()).toBe("skipped");
      expect(fetch).not.toHaveBeenCalled();
      store?.close();
      store = undefined;
    }
  });

  it("is silent when the network fails, and tries again at a later check", async () => {
    let fail: "throw" | "500" | null = "throw";
    const { telemetry, fetch, store } = setup({
      respond: async () => {
        if (fail === "throw") throw new TypeError("fetch failed");
        return fail === "500" ? new Response("no", { status: 500 }) : new Response(null, { status: 204 });
      },
    });
    expect(await telemetry.check()).toBe("failed");
    fail = "500";
    expect(await telemetry.check()).toBe("failed");
    expect(store.telemetry().lastDay).toBeNull();
    fail = null;
    expect(await telemetry.check()).toBe("sent");
    expect(store.telemetry().lastDay).toBe("2027-01-01");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("checks a few minutes after start, then hourly, and stops", async () => {
    vi.useFakeTimers();
    try {
      const { telemetry, fetch } = setup();
      telemetry.start();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(1);
      telemetry.stop();
      await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one random secret per install", () => {
    const { store: first } = setup();
    const secret = first.telemetry().secret;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    first.setTelemetryEnabled(false);
    first.close();
    store = new Store(join(dir as string, "mingle.db"));
    expect(store.telemetry()).toMatchObject({ secret, enabled: false });
  });
});

describe("the /ping Worker", () => {
  const good = () =>
    JSON.stringify({ v: 1, anonId: "c".repeat(64), version: "0.4.29", os: "darwin", arch: "arm64", mode: "desktop" });

  function ping(body: string, init: RequestInit = {}) {
    return new Request("https://mingle.build/ping", { method: "POST", body, ...init });
  }

  it("writes the five fields and nothing about the sender", async () => {
    const writeDataPoint = vi.fn();
    const request = ping(good(), {
      headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9", "user-agent": "node" },
    });
    const get = vi.spyOn(request.headers, "get");
    const response = await handlePing(request, { TELEMETRY: { writeDataPoint } }, Date.UTC(2027, 2, 4, 8));
    expect(response.status).toBe(204);
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ["c".repeat(64)],
      blobs: ["2027-03-04", "2027-03", "0.4.29", "darwin", "arm64", "desktop"],
      doubles: [1],
    });
    const read = get.mock.calls.map(([name]) => String(name).toLowerCase());
    expect(read).not.toContain("cf-connecting-ip");
    expect(read).not.toContain("x-forwarded-for");
    expect(read).not.toContain("user-agent");
    expect(JSON.stringify(writeDataPoint.mock.calls)).not.toContain("203.0.113.9");
  });

  it("accepts a ping when Analytics Engine is not bound", async () => {
    expect((await handlePing(ping(good()), {})).status).toBe(204);
  });

  it("rejects anything but the exact shape", async () => {
    const base = JSON.parse(good());
    const bad = [
      "not json",
      "[]",
      JSON.stringify({ ...base, hostname: "alex-mbp" }),
      JSON.stringify({ ...base, v: 2 }),
      JSON.stringify({ ...base, anonId: "C".repeat(64) }),
      JSON.stringify({ ...base, version: "0.4.29; rm -rf" }),
      JSON.stringify({ ...base, os: "freebsd" }),
      JSON.stringify({ ...base, arch: "ia32" }),
      JSON.stringify({ ...base, mode: "server" }),
      JSON.stringify({ v: 1, anonId: base.anonId }),
    ];
    const writeDataPoint = vi.fn();
    for (const body of bad) {
      expect((await handlePing(ping(body), { TELEMETRY: { writeDataPoint } })).status).toBe(400);
    }
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("rejects bodies over 512 bytes and methods other than POST", async () => {
    expect((await handlePing(ping(`${good()}${" ".repeat(600)}`), {})).status).toBe(413);
    const get = await handlePing(new Request("https://mingle.build/ping"), {});
    expect(get.status).toBe(405);
  });

  it("hands every other path to the static assets", async () => {
    const assets = vi.fn(async () => new Response("page"));
    const response = await worker.fetch(new Request("https://mingle.build/zh/"), { ASSETS: { fetch: assets } });
    expect(await response.text()).toBe("page");
    expect(assets).toHaveBeenCalledOnce();
  });
});

describe("the owner's controls", () => {
  let current: Rig | undefined;
  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  it("shows and switches it through the admin API and the CLI", async () => {
    current = await rig(async () => {});
    const view = await current.admin("GET", "/v1/admin/telemetry");
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({ enabled: true, active: false, blockedBy: "test", url: PING_URL });
    const off = await current.admin("PUT", "/v1/admin/telemetry", { enabled: false });
    expect(off.json).toMatchObject({ enabled: false });
    expect((await current.admin("PUT", "/v1/admin/telemetry", { enabled: "no" })).status).toBe(400);

    writeFileSync(
      join(current.home, "runtime.json"),
      JSON.stringify({ url: current.url, adminToken: current.mingle.adminToken, pid: process.pid }),
    );
    const env = { ...process.env, MINGLE_HOME: current.home } as Record<string, string>;
    delete env.MINGLE_TOKEN;
    delete env.MINGLE_API;
    const on = await runCliNode(env, ["telemetry", "on"]);
    expect(on.code).toBe(0);
    expect(current.mingle.telemetry.view().enabled).toBe(true);
    const status = await runCliNode(env, ["telemetry"]);
    expect(status.stdout).toContain("anonymous usage ping: off: running under a test or CI environment");
    expect(status.stdout).toContain(PING_URL);
    expect(status.stdout).toContain('"anonId"');
    const json = await runCliNode(env, ["telemetry", "status", "--json"]);
    expect(Object.keys(JSON.parse(json.stdout).payload).sort()).toEqual([
      "anonId",
      "arch",
      "mode",
      "os",
      "v",
      "version",
    ]);
  });
});
