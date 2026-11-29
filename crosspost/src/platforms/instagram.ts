// Instagram Reels through the Instagram API with Instagram Login (graph.instagram.com).
// Auth: a long-lived (60-day) token generated in the Meta App Dashboard for the Split Decisions
// Instagram account, pasted once into `login instagram`. It is stored outside the repo and
// refreshed automatically whenever it is more than a day old, so it never runs out as long as
// you post at least once every 60 days.
// Upload: create a REELS container with upload_type=resumable, send the file to the rupload URL
// Instagram returns, wait for processing to finish, then media_publish.
// Instagram's API can't schedule, so the CLI only posts here once PUBLISH_AT has passed.

import { createReadStream, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { readStore, writeStore } from "../config.ts";
import { captionFor, type Post } from "../post-file.ts";
import type { Posted } from "../ledger.ts";

const API = "https://graph.instagram.com/v27.0";
export const MAX_BYTES = 300 * 1024 * 1024;
export const MIN_SECONDS = 3;
export const MAX_SECONDS = 15 * 60;
export const CAPTION_MAX = 2200;
const DAY = 24 * 60 * 60 * 1000;

interface Stored {
  access_token: string;
  user_id: string;
  username: string;
  account_type: string;
  /** When the token was issued or last refreshed (ISO). Refresh needs it to be at least 24h old. */
  refreshed_at: string;
  expires_at: string;
}

/** Timing knobs, so tests don't wait. */
export const timing = { pollMs: 15_000, maxPollMs: 10 * 60_000 };

async function graph<T>(method: "GET" | "POST", path: string, token: string, body?: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const j = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; code?: number; error_subcode?: number } };
  if (!res.ok || j.error) {
    const e = j.error;
    if (e?.code === 190) throw new Error("Instagram token expired or was revoked. Generate a new one in the Meta App Dashboard and run: npm run crosspost -- login instagram");
    throw new Error(`Instagram ${method} ${path.split("?")[0]} ${res.status}: ${e?.message ?? "no details"}${e?.code ? ` (code ${e.code}${e.error_subcode ? `/${e.error_subcode}` : ""})` : ""}`);
  }
  return j;
}

async function me(token: string) {
  return graph<{ user_id: string; username: string; account_type: string }>("GET", "/me?fields=user_id,username,account_type", token);
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolveAnswer) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    let muted = false;
    out._writeToOutput = (s: string) => { if (!muted || s.includes("\n")) out.output.write(muted ? "\n" : s); };
    rl.question(question, (answer) => { rl.close(); resolveAnswer(answer.trim()); });
    muted = true;
  });
}

export async function login(): Promise<void> {
  let token = process.env.INSTAGRAM_ACCESS_TOKEN?.trim();
  if (!token) {
    console.log("\nIn the Meta App Dashboard: Instagram > API setup with Instagram business login > Generate token");
    console.log("next to the Split Decisions account. Copy the token and paste it here (it won't be shown).\n");
    token = await promptHidden("Instagram access token: ");
  }
  if (!token) throw new Error("No token pasted.");
  const who = await me(token);
  if (who.account_type === "PERSONAL") throw new Error(`@${who.username} is a personal account. Switch it to a Creator or Business account in the Instagram app first.`);
  const now = new Date();
  const file = writeStore("instagram", {
    access_token: token,
    user_id: who.user_id,
    username: who.username,
    account_type: who.account_type,
    refreshed_at: now.toISOString(),
    // Dashboard tokens last 60 days. We don't know exactly when it was generated, so assume now.
    expires_at: new Date(now.getTime() + 60 * DAY).toISOString(),
  } satisfies Stored);
  console.log(`Signed in to Instagram as @${who.username} (${who.account_type.toLowerCase()} account). Token saved to ${file}`);
}

/** The stored token, refreshed first if it's more than a day old (each refresh gives another 60 days). */
async function session(now = new Date()): Promise<Stored> {
  const stored = readStore<Stored>("instagram");
  if (!stored) throw new Error("Not signed in to Instagram. Run: npm run crosspost -- login instagram");
  if (new Date(stored.expires_at) <= now) {
    throw new Error("The Instagram token has expired (60 days without a post). Generate a new one in the Meta App Dashboard and run: npm run crosspost -- login instagram");
  }
  if (now.getTime() - new Date(stored.refreshed_at).getTime() < DAY) return stored;
  const res = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(stored.access_token)}`);
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: { message?: string } };
  if (!res.ok || !j.access_token) {
    // Not fatal: the current token still works until expires_at.
    console.warn(`instagram: couldn't refresh the token (${j.error?.message ?? res.status}); using the current one`);
    return stored;
  }
  const next: Stored = {
    ...stored,
    access_token: j.access_token,
    refreshed_at: now.toISOString(),
    expires_at: new Date(now.getTime() + (j.expires_in ?? 60 * 24 * 3600) * 1000).toISOString(),
  };
  writeStore("instagram", next);
  return next;
}

export async function whoami(): Promise<string> {
  const s = await session();
  const who = await me(s.access_token);
  return `@${who.username} (${who.account_type.toLowerCase()} account), token good until ${s.expires_at.slice(0, 10)}`;
}

/** What goes in the container request (minus the upload type), for dry runs and the upload itself. */
export function containerParams(post: Post) {
  return {
    media_type: "REELS",
    caption: captionFor(post, "instagram"),
    // Show it in the main feed as well as the Reels tab.
    share_to_feed: true,
  };
}

export async function upload(post: Post, log: (s: string) => void): Promise<Posted> {
  const s = await session();
  const size = statSync(post.video).size;
  if (size > MAX_BYTES) throw new Error(`Video is ${(size / 1e6).toFixed(0)} MB; Instagram's limit for Reels is 300 MB. Export a smaller file.`);

  log(`Uploading to Instagram as @${s.username}`);
  const container = await graph<{ id: string; uri?: string }>("POST", `/${s.user_id}/media`, s.access_token, {
    ...containerParams(post),
    upload_type: "resumable",
  });
  const uri = container.uri ?? `https://rupload.facebook.com/ig-api-upload/v27.0/${container.id}`;

  const up = await fetch(uri, {
    method: "POST",
    headers: { authorization: `OAuth ${s.access_token}`, offset: "0", file_size: String(size), "content-length": String(size) },
    body: Readable.toWeb(createReadStream(post.video)) as ReadableStream,
    duplex: "half",
  } as RequestInit);
  const upBody = (await up.json().catch(() => ({}))) as { success?: boolean; message?: string; debug_info?: { message?: string } };
  if (!up.ok || !upBody.success) throw new Error(`Instagram video upload failed (${up.status}): ${upBody.debug_info?.message ?? upBody.message ?? "no details"}`);

  log("Video sent; waiting for Instagram to process it");
  const started = Date.now();
  for (;;) {
    const st = await graph<{ status_code: string; status?: string }>("GET", `/${container.id}?fields=status_code,status`, s.access_token);
    if (st.status_code === "FINISHED") break;
    if (st.status_code === "ERROR" || st.status_code === "EXPIRED") {
      throw new Error(`Instagram couldn't process the video (${st.status_code}${st.status ? `: ${st.status}` : ""}). Nothing was published.`);
    }
    if (Date.now() - started > timing.maxPollMs) {
      throw new Error(`Instagram was still processing after ${timing.maxPollMs / 60000} min (container ${container.id}). Nothing was published; run post again later.`);
    }
    await new Promise((r) => setTimeout(r, timing.pollMs));
  }

  const published = await graph<{ id: string; config_issue?: string }>("POST", `/${s.user_id}/media_publish`, s.access_token, { creation_id: container.id });
  if (published.config_issue === "CAPTION_NOT_ATTACHED") log("Published, but Instagram didn't attach the caption. Add it in the app.");
  let url = `https://www.instagram.com/${s.username}/reels/`;
  try {
    const media = await graph<{ permalink?: string }>("GET", `/${published.id}?fields=permalink`, s.access_token);
    if (media.permalink) url = media.permalink;
  } catch { /* published either way; fall back to the profile's reels tab */ }
  return { id: published.id, url, at: new Date().toISOString(), publishAt: post.publishAt?.toISOString() ?? null };
}
