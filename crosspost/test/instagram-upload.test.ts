import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "crosspost-ig-"));
process.env.CROSSPOST_STORE = dir;
const video = join(dir, "v.mp4");
writeFileSync(video, Buffer.alloc(1000, 1));
const storeFile = join(dir, "instagram.json");
const day = 24 * 3600 * 1000;
const store = (refreshedAgoMs: number) =>
  writeFileSync(storeFile, JSON.stringify({
    access_token: "tok", user_id: "17841", username: "splitdecisionscoach", account_type: "MEDIA_CREATOR",
    refreshed_at: new Date(Date.now() - refreshedAgoMs).toISOString(),
    expires_at: new Date(Date.now() - refreshedAgoMs + 60 * day).toISOString(),
  }));

const post = {
  file: join(dir, "post.md"), video, captions: "", publishAt: null, platforms: ["youtube" as const, "instagram" as const],
  topicTag: "#running", title: "t", caption: "Easy means easy.", hashtags: ["#triathlon", "#shorts"],
};

test("Reels: container, rupload, wait for FINISHED, publish, permalink", async () => {
  const ig = await import("../src/platforms/instagram.ts");
  ig.timing.pollMs = 1;
  store(3600 * 1000); // an hour old: no refresh yet
  const calls: string[] = [];
  let polls = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const h = new Headers(init?.headers);
    if (u.endsWith("/17841/media")) {
      const body = JSON.parse(String(init?.body));
      calls.push(`container ${body.media_type} ${body.upload_type} feed=${body.share_to_feed} ${JSON.stringify(body.caption)} ${h.get("authorization")}`);
      return Response.json({ id: "c1", uri: "https://rupload.facebook.com/ig-api-upload/v27.0/c1" });
    }
    if (u.startsWith("https://rupload.facebook.com/")) {
      let n = 0;
      for await (const chunk of init?.body as unknown as AsyncIterable<Uint8Array>) n += chunk.length;
      calls.push(`rupload ${h.get("authorization")} offset=${h.get("offset")} size=${h.get("file_size")} sent=${n}`);
      return Response.json({ success: true, message: "Upload successful." });
    }
    if (u.includes("/c1?fields=status_code")) {
      polls++;
      calls.push("status");
      return Response.json({ id: "c1", status_code: polls < 2 ? "IN_PROGRESS" : "FINISHED" });
    }
    if (u.endsWith("/17841/media_publish")) {
      calls.push(`publish ${JSON.parse(String(init?.body)).creation_id}`);
      return Response.json({ id: "m1" });
    }
    if (u.includes("/m1?fields=permalink")) return Response.json({ id: "m1", permalink: "https://www.instagram.com/reel/ABC/" });
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;

  const res = await ig.upload(post, () => {});
  assert.equal(res.url, "https://www.instagram.com/reel/ABC/");
  assert.equal(res.id, "m1");
  assert.deepEqual(calls, [
    'container REELS resumable feed=true "Easy means easy.\\n\\n#triathlon #running" Bearer tok',
    "rupload OAuth tok offset=0 size=1000 sent=1000",
    "status",
    "status",
    "publish c1",
  ]);
});

test("a failed processing step publishes nothing", async () => {
  const ig = await import("../src/platforms/instagram.ts");
  store(3600 * 1000);
  let published = false;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith("/media")) return Response.json({ id: "c2", uri: "https://rupload.facebook.com/x/c2" });
    if (u.startsWith("https://rupload")) return Response.json({ success: true });
    if (u.includes("status_code")) return Response.json({ status_code: "ERROR", status: "2207026" });
    if (u.endsWith("/media_publish")) published = true;
    return Response.json({});
  }) as typeof fetch;
  await assert.rejects(ig.upload(post, () => {}), /ERROR: 2207026.*Nothing was published/);
  assert.equal(published, false);
});

test("a token more than a day old is refreshed and saved before posting", async () => {
  const ig = await import("../src/platforms/instagram.ts");
  store(2 * day);
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.startsWith("https://graph.instagram.com/refresh_access_token")) {
      assert.match(u, /grant_type=ig_refresh_token&access_token=tok/);
      return Response.json({ access_token: "tok2", token_type: "bearer", expires_in: 5184000 });
    }
    if (u.includes("/me?")) return Response.json({ user_id: "17841", username: "splitdecisionscoach", account_type: "MEDIA_CREATOR" });
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;
  assert.match(await ig.whoami(), /@splitdecisionscoach/);
  const saved = JSON.parse(readFileSync(storeFile, "utf8"));
  assert.equal(saved.access_token, "tok2");
  assert.ok(Date.now() - new Date(saved.refreshed_at).getTime() < 60_000);
});

test("a passed PUBLISH_AT only stops the post while YouTube still needs scheduling", async () => {
  // Imported here, not at the top, so config.ts sees CROSSPOST_STORE set above.
  const { checkPosting } = await import("../src/checks.ts");
  const p = { ...post, video: "", publishAt: new Date("2026-11-29T18:00:00Z") };
  const now = new Date("2026-11-30T01:00:00Z");
  const tooSoon = (c: { message: string }) => c.message.startsWith("Publish time");
  assert.ok(checkPosting(p, now, { schedulePending: true }).some(tooSoon));
  assert.ok(!checkPosting(p, now, { schedulePending: false }).some(tooSoon));
  assert.ok(checkPosting({ ...p, caption: "x".repeat(2300) }, now).some((c) => !c.ok && c.blocking && c.message.startsWith("Instagram caption")));
});
