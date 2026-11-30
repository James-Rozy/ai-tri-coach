import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "crosspost-tt-"));
process.env.CROSSPOST_STORE = dir;
process.env.TIKTOK_CLIENT_KEY = "K";
process.env.TIKTOK_CLIENT_SECRET = "S";

const { chunkPlan, upload } = await import("../src/platforms/tiktok.ts");
const MB = 1024 * 1024;

test("chunk plan follows TikTok's rules", () => {
  assert.deepEqual(chunkPlan(30 * MB), { chunkSize: 30 * MB, count: 1 });
  assert.deepEqual(chunkPlan(64 * MB), { chunkSize: 64 * MB, count: 1 });
  // 105 MB: ten 10 MB pieces, the last one carries the extra 5 MB
  assert.deepEqual(chunkPlan(105 * MB), { chunkSize: 10 * MB, count: 10 });
});

test("refreshes an expired token, uploads to the inbox and waits for it to land", async () => {
  const video = join(dir, "v.mp4");
  writeFileSync(video, Buffer.alloc(1000, 1));
  writeFileSync(join(dir, "tiktok.json"), JSON.stringify({ access_token: "OLD", expires_at: Date.now() - 1, refresh_token: "R1", open_id: "o", display_name: "Split Decisions" }));
  const calls: string[] = [];
  let polls = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const h = new Headers(init?.headers);
    if (u.pathname === "/v2/oauth/token/") {
      const b = new URLSearchParams(String(init!.body));
      calls.push(`refresh ${b.get("refresh_token")}`);
      return Response.json({ access_token: "NEW", expires_in: 86400, refresh_token: "R2", open_id: "o", scope: "user.info.basic,video.upload" });
    }
    if (u.pathname === "/v2/post/publish/inbox/video/init/") {
      assert.equal(h.get("authorization"), "Bearer NEW");
      calls.push(`init ${JSON.stringify(JSON.parse(String(init!.body)).source_info)}`);
      return Response.json({ data: { publish_id: "v_inbox_file~1", upload_url: "https://upload.example/x?sig=1" }, error: { code: "ok" } });
    }
    if (u.hostname === "upload.example") {
      calls.push(`put ${h.get("content-range")} ${h.get("content-type")}`);
      return new Response(null, { status: 201 });
    }
    if (u.pathname === "/v2/post/publish/status/fetch/") {
      polls++;
      return Response.json({ data: { status: polls < 2 ? "PROCESSING_UPLOAD" : "SEND_TO_USER_INBOX" }, error: { code: "ok" } });
    }
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;
  const origTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => origTimeout(fn, 0)) as typeof setTimeout;
  try {
    const post = { file: join(dir, "p.md"), video, captions: "", publishAt: null, platforms: ["tiktok" as const], topicTag: "#running", title: "t", caption: "c", hashtags: ["#shorts"] };
    const res = await upload(post, () => {});
    assert.equal(res.id, "v_inbox_file~1");
  } finally {
    globalThis.setTimeout = origTimeout;
  }
  assert.deepEqual(calls, [
    "refresh R1",
    'init {"source":"FILE_UPLOAD","video_size":1000,"chunk_size":1000,"total_chunk_count":1}',
    "put bytes 0-999/1000 video/mp4",
  ]);
  assert.equal(polls, 2);
  assert.equal(JSON.parse(readFileSync(join(dir, "tiktok.json"), "utf8")).refresh_token, "R2");
});
