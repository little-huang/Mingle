// mingle.build's Worker. Every page is a static asset served at the edge; only /ping runs this
// script (run_worker_first in site/wrangler.jsonc). /ping takes Mingle's anonymous daily usage
// ping (docs/spec.md 9.6): five public fields, checked against a fixed list, written to
// Analytics Engine. The request's IP address, User-Agent and every other header are never read.

const FIELDS = ["v", "anonId", "version", "os", "arch", "mode"];
const OS = new Set(["darwin", "win32", "linux", "other"]);
const ARCH = new Set(["arm64", "x64", "other"]);
const MODE = new Set(["desktop", "cli"]);
const MAX_BYTES = 512;

/** The ping when it is exactly the allowed shape, otherwise null. */
export function parsePing(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== FIELDS.length || !FIELDS.every((k) => keys.includes(k))) return null;
  const { v, anonId, version, os, arch, mode } = body;
  if (v !== 1) return null;
  if (typeof anonId !== "string" || !/^[0-9a-f]{64}$/.test(anonId)) return null;
  if (typeof version !== "string" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,24})?$/.test(version)) return null;
  if (!OS.has(os) || !ARCH.has(arch) || !MODE.has(mode)) return null;
  return { anonId, version, os, arch, mode };
}

export async function handlePing(request, env, now = Date.now()) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) return new Response(null, { status: 413 });
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BYTES) return new Response(null, { status: 413 });
  const ping = parsePing(new TextDecoder().decode(bytes));
  if (!ping) return new Response(null, { status: 400 });
  const iso = new Date(now).toISOString();
  env.TELEMETRY?.writeDataPoint({
    indexes: [ping.anonId],
    blobs: [iso.slice(0, 10), iso.slice(0, 7), ping.version, ping.os, ping.arch, ping.mode],
    doubles: [1],
  });
  return new Response(null, { status: 204 });
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/ping") return handlePing(request, env);
    return env.ASSETS.fetch(request);
  },
};
