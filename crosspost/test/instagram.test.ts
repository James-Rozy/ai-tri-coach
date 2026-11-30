import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFastStart } from "../src/mp4.ts";
import { checkPosting } from "../src/checks.ts";

const dir = mkdtempSync(join(tmpdir(), "crosspost-ig-"));
process.env.CROSSPOST_STORE = dir;
process.env.R2_BUCKET = "sd-crosspost";
process.env.R2_PUBLIC_BASE_URL = "https://pub-test.r2.dev/";

const box = (type: string, payload = 0) => {
  const b = Buffer.alloc(8 + payload);
  b.writeUInt32BE(8 + payload, 0);
  b.write(type, 4, "latin1");
  return b;
};
const fast = join(dir, "fast.mp4");
writeFileSync(fast, Buffer.concat([box("ftyp", 8), box("moov", 16), box("mdat", 64)]));
const slow = join(dir, "slow.mp4");
writeFileSync(slow, Buffer.concat([box("ftyp", 8), box("free"), box("mdat", 64), box("moov", 16)]));

// A fake `npx` on PATH records the Wrangler calls instead of talking to Cloudflare.
const bin = join(dir, "bin");
const npxLog = join(dir, "npx.log");
import { mkdirSync } from "node:fs";
mkdirSync(bin);
writeFileSync(join(bin, "npx"), `#!/bin/sh\necho "$@" >> "${npxLog}"\n`);
chmodSync(join(bin, "npx"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

test("fast-start detection reads the top-level box order", () => {
  assert.equal(isFastStart(fast), true);
  assert.equal(isFastStart(slow), false);
});

test("YouTube needs lead time; Instagram alone posts now once PUBLISH_AT has passed", () => {
  const post = { file: join(dir, "p.md"), video: fast, captions: "", publishAt: new Date("2026-11-29T12:00:00Z"), platforms: ["youtube" as const, "instagram" as const], topicTag: "#running", title: "t", caption: "c", hashtags: ["#shorts"] };
  const now = new Date("2026-11-29T13:00:00Z");
  assert.ok(checkPosting(post, now, ["youtube", "instagram"]).some((c) => !c.ok && c.blocking && /YouTube/.test(c.message)));
  assert.ok(!checkPosting(post, now, ["instagram"]).some((c) => !c.ok && c.blocking));
});

function fakeInstagram(calls: string[], ruploadOk: boolean, hosts: string[] = []) {
  let polls = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    hosts.push(u.hostname);
    if (u.hostname === "rupload.facebook.com") {
      const h = new Headers(init?.headers);
      const len = (init!.body as Uint8Array).length;
      assert.equal(h.get("x-entity-length"), String(len));
      assert.equal(h.get("file_size"), String(len));
      calls.push(`rupload ${h.get("authorization")}`);
      return ruploadOk ? Response.json({ success: true }) : Response.json({ success: false, debug_info: { message: "Unsupported login" } }, { status: 400 });
    }
    const body = init?.body ? new URLSearchParams(String(init.body)) : null;
    if (u.pathname.endsWith("/17841/media")) {
      const how = body!.get("upload_type") ?? (body!.get("video_url")?.startsWith("https://pub-test.r2.dev/crosspost/") ? "r2-url" : "?");
      calls.push(`create ${body!.get("media_type")} ${how} ${body!.get("caption")}`);
      return Response.json({ id: "C1", uri: "https://rupload.facebook.com/ig-api-upload/v23.0/C1" });
    }
    if (u.pathname.endsWith("/C1")) {
      polls++;
      return Response.json({ status_code: polls < 2 ? "IN_PROGRESS" : "FINISHED" });
    }
    if (u.pathname.endsWith("/17841/media_publish")) { calls.push(`publish ${body!.get("creation_id")}`); return Response.json({ id: "M1" }); }
    if (u.pathname.endsWith("/M1")) return Response.json({ permalink: "https://www.instagram.com/reel/abc/" });
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;
}

async function runReel(extra: Record<string, string> = {}) {
  writeFileSync(join(dir, "instagram.json"), JSON.stringify({ token: "T", user_id: "17841", username: "splitdecisionscoach", account_type: "MEDIA_CREATOR", refreshed_at: new Date().toISOString(), ...extra }));
  const { prepare } = await import("../src/platforms/instagram.ts");
  const origTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => origTimeout(fn, 0)) as typeof setTimeout;
  try {
    const post = { file: join(dir, "p.md"), video: fast, captions: "", publishAt: null, platforms: ["instagram" as const], topicTag: "#running", title: "t", caption: "Day 1.", hashtags: ["#triathlon", "#shorts"] };
    return await (await prepare(post, () => {}))();
  } finally {
    globalThis.setTimeout = origTimeout;
  }
}

test("Reel without R2: sends the file straight to Instagram, waits, publishes", async () => {
  const calls: string[] = [];
  fakeInstagram(calls, true);
  const saved = { b: process.env.R2_BUCKET, u: process.env.R2_PUBLIC_BASE_URL };
  delete process.env.R2_BUCKET; delete process.env.R2_PUBLIC_BASE_URL;
  try {
    const res = await runReel();
    assert.equal(res.url, "https://www.instagram.com/reel/abc/");
    assert.deepEqual(calls, ["create REELS resumable Day 1.\n\n#triathlon #running", "rupload OAuth T", "publish C1"]);
    assert.equal(existsSync(npxLog), false);
  } finally {
    process.env.R2_BUCKET = saved.b; process.env.R2_PUBLIC_BASE_URL = saved.u;
  }
});

test("Reel with R2: uses a temporary public link, then deletes it", async () => {
  const calls: string[] = [];
  fakeInstagram(calls, false);
  const res = await runReel();
  assert.equal(res.url, "https://www.instagram.com/reel/abc/");
  assert.deepEqual(calls, ["create REELS r2-url Day 1.\n\n#triathlon #running", "publish C1"]);
  const npx = readFileSync(npxLog, "utf8").trim().split("\n");
  assert.match(npx[0], /^--yes wrangler@4 r2 object put sd-crosspost\/crosspost\/[0-9a-f]{32}\.mp4 --file .*fast\.mp4 --content-type video\/mp4 --remote$/);
  assert.match(npx[1], /^--yes wrangler@4 r2 object delete sd-crosspost\/crosspost\/[0-9a-f]{32}\.mp4 --remote$/);
});

test("a token saved for the Facebook Graph host posts through graph.facebook.com", async () => {
  const calls: string[] = [];
  const hosts: string[] = [];
  fakeInstagram(calls, true, hosts);
  const saved = { b: process.env.R2_BUCKET, u: process.env.R2_PUBLIC_BASE_URL };
  delete process.env.R2_BUCKET; delete process.env.R2_PUBLIC_BASE_URL;
  try { await runReel({ api: "https://graph.facebook.com/v23.0" }); }
  finally { process.env.R2_BUCKET = saved.b; process.env.R2_PUBLIC_BASE_URL = saved.u; }
  assert.deepEqual([...new Set(hosts)].sort(), ["graph.facebook.com", "rupload.facebook.com"]);
});
