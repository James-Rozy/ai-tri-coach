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

test("Reel: hosts the file, creates a container, waits, publishes, then deletes the file", async () => {
  writeFileSync(join(dir, "instagram.json"), JSON.stringify({ token: "T", user_id: "17841", username: "splitdecisionscoach", account_type: "MEDIA_CREATOR", refreshed_at: new Date().toISOString() }));
  const { prepare } = await import("../src/platforms/instagram.ts");
  const calls: string[] = [];
  let polls = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const body = init?.body ? new URLSearchParams(String(init.body)) : null;
    if (u.pathname.endsWith("/17841/media")) {
      calls.push(`create ${body!.get("media_type")} ${body!.get("video_url")?.startsWith("https://pub-test.r2.dev/crosspost/")} ${body!.get("caption")}`);
      return Response.json({ id: "C1" });
    }
    if (u.pathname.endsWith("/C1")) {
      polls++;
      return Response.json({ status_code: polls < 2 ? "IN_PROGRESS" : "FINISHED" });
    }
    if (u.pathname.endsWith("/17841/media_publish")) { calls.push(`publish ${body!.get("creation_id")}`); return Response.json({ id: "M1" }); }
    if (u.pathname.endsWith("/M1")) return Response.json({ permalink: "https://www.instagram.com/reel/abc/" });
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;

  const origTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => origTimeout(fn, 0)) as typeof setTimeout;
  try {
    const post = { file: join(dir, "p.md"), video: fast, captions: "", publishAt: null, platforms: ["instagram" as const], topicTag: "#running", title: "t", caption: "Day 1.", hashtags: ["#triathlon", "#shorts"] };
    const publish = await prepare(post, () => {});
    const res = await publish();
    assert.equal(res.url, "https://www.instagram.com/reel/abc/");
    assert.deepEqual(calls, ["create REELS true Day 1.\n\n#triathlon #running", "publish C1"]);
    const npx = readFileSync(npxLog, "utf8").trim().split("\n");
    assert.match(npx[0], /^--yes wrangler@4 r2 object put sd-crosspost\/crosspost\/[0-9a-f]{32}\.mp4 --file .*fast\.mp4 --content-type video\/mp4 --remote$/);
    assert.match(npx[1], /^--yes wrangler@4 r2 object delete sd-crosspost\/crosspost\/[0-9a-f]{32}\.mp4 --remote$/);
  } finally {
    globalThis.setTimeout = origTimeout;
  }
});
