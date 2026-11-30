// Instagram Reels through the Instagram API with Instagram Login (graph.instagram.com).
// Needs a Business or Creator account; no Facebook Page. Permissions: instagram_business_basic and
// instagram_business_content_publish. For your own account, Meta's docs list App Review as not required.
//
// Flow: create a REELS container and send the file straight to Instagram (resumable upload). Meta's
// docs list that only for Facebook Login apps, so if Instagram refuses it and R2 is set up, the
// video goes to a temporary public URL instead and the container is created from that. Then wait
// for processing, publish, and delete any temporary file.
// Instagram's API can't schedule, so a scheduled post is prepared early and published at PUBLISH_AT
// by `post --wait` (see cli.ts).

import { createInterface } from "node:readline";
import { readFileSync, unlinkSync } from "node:fs";
import { readStore, writeStore } from "../config.ts";
import { captionFor, type Post } from "../post-file.ts";
import type { Posted } from "../ledger.ts";
import { fastStartCopy } from "../mp4.ts";
import * as r2 from "../r2.ts";

const API = "https://graph.instagram.com/v23.0";
// Tokens from Meta's newer "Unified login" setup (e.g. system-user tokens) may only work on the
// Facebook Graph host. Login detects which one the token works with and remembers it.
const FB_API = "https://graph.facebook.com/v23.0";
const DAY = 86_400_000;

interface Stored {
  token: string;
  /** Graph host the token works with; missing means graph.instagram.com. */
  api?: string;
  user_id: string;
  username: string;
  account_type: string;
  refreshed_at: string;
}

export async function login(): Promise<void> {
  console.log("\nPaste the Instagram access token from the Meta App Dashboard (see README, 'Instagram setup').");
  const token = (await askHidden("Token: ")).trim();
  if (!token) throw new Error("No token pasted.");
  let me: Omit<Stored, "token" | "refreshed_at">;
  try {
    me = await profile(token, API);
    if (!["BUSINESS", "MEDIA_CREATOR", "CREATOR"].includes(me.account_type)) {
      throw new Error(`@${me.username} is a ${me.account_type} account. Switch it to Creator or Business in the Instagram app first.`);
    }
  } catch (igError) {
    if (/Switch it to/.test((igError as Error).message)) throw igError;
    // Not an Instagram Login token. Try it as a Facebook Graph token for the Instagram account.
    console.log(`That token doesn't work on graph.instagram.com (${(igError as Error).message}).`);
    const id = (await askVisible("Instagram account ID (the number under the account name in the Meta dashboard): ")).trim();
    try {
      const j = await get<{ id: string; username: string }>(`${FB_API}/${id}`, { fields: "id,username", access_token: token });
      me = { user_id: j.id, username: j.username, account_type: "PROFESSIONAL", api: FB_API };
    } catch (fbError) {
      throw new Error(`The token didn't work on either Graph host.\n  instagram: ${(igError as Error).message}\n  facebook: ${(fbError as Error).message}`);
    }
  }
  const file = writeStore("instagram", { token, ...me, refreshed_at: new Date().toISOString() } satisfies Stored);
  console.log(`Signed in to Instagram as @${me.username} (${me.account_type}, via ${new URL(me.api ?? API).host}). Token saved to ${file}`);
}

async function profile(token: string, api: string): Promise<Omit<Stored, "token" | "refreshed_at">> {
  const j = await get<{ user_id: string; username: string; account_type: string }>(`${api}/me`, { fields: "user_id,username,account_type", access_token: token });
  return { user_id: j.user_id, username: j.username, account_type: j.account_type };
}

/** Loads the token and refreshes it once a day; long-lived Instagram tokens last 60 days from the last refresh. */
async function session(): Promise<Stored> {
  const stored = readStore<Stored>("instagram");
  if (!stored) throw new Error("Not signed in to Instagram. Run: npm run crosspost -- login instagram");
  if (!stored.api && Date.now() - Date.parse(stored.refreshed_at) > DAY) {
    try {
      const j = await get<{ access_token: string }>("https://graph.instagram.com/refresh_access_token", { grant_type: "ig_refresh_token", access_token: stored.token });
      const next = { ...stored, token: j.access_token, refreshed_at: new Date().toISOString() };
      writeStore("instagram", next);
      return next;
    } catch {
      // Not fatal: some tokens (e.g. system-user tokens) never expire and can't be refreshed, and an
      // expired token fails on the next real call with a clear error anyway. Retry tomorrow.
      writeStore("instagram", { ...stored, refreshed_at: new Date().toISOString() });
    }
  }
  return stored;
}

export async function whoami(): Promise<string> {
  const s = await session();
  const api = s.api ?? API;
  const j = await get<{ username: string }>(`${api}/${s.user_id}`, { fields: "username", access_token: s.token });
  return `@${j.username} (via ${new URL(api).host})`;
}

/** Uploads and processes the Reel; the returned function publishes it. */
export async function prepare(post: Post, log: (s: string) => void): Promise<() => Promise<Posted>> {
  const s = await session();
  const video = fastStartCopy(post.video);
  if (video !== post.video) log("Remuxed the video so Instagram can stream it (no quality change)");
  let hosted: { key: string; url: string } | null = null;
  const cleanup = async () => {
    if (video !== post.video) try { unlinkSync(video); } catch { /* already gone */ }
    if (hosted) await r2.remove(hosted.key).catch(() => log(`Couldn't delete the temporary file ${hosted!.key} from R2; delete it in the Cloudflare dashboard`));
  };
  try {
    let container: string;
    if (r2.configured()) {
      // Public link first when R2 is set up: Meta's dependable route for every token type. (The direct
      // upload failed with ProcessingFailedError for a Unified-login token on 2026-11-29.)
      log("Putting the video at a temporary public link");
      hosted = await r2.putPublic(video);
      log(`Creating the Reel on @${s.username}`);
      ({ id: container } = await postForm<{ id: string }>(`${s.api ?? API}/${s.user_id}/media`, {
        ...containerFields(post),
        video_url: hosted.url,
        access_token: s.token,
      }));
    } else {
      log(`Sending the video to Instagram (@${s.username})`);
      try {
        container = await createResumable(post, video, s);
      } catch (direct) {
        throw new Error(`${(direct as Error).message}. If Instagram won't take a direct upload for this account, set up the R2 public-link route (README, 'Instagram setup') and post again.`);
      }
    }
    await waitUntilProcessed(container, s, log);
    return async () => {
      try {
        const status = await containerStatus(container, s);
        if (status.status_code !== "FINISHED") throw new Error(`The Reel isn't ready to publish (${status.status_code}${status.status ? `: ${status.status}` : ""})`);
        const { id } = await postForm<{ id: string }>(`${s.api ?? API}/${s.user_id}/media_publish`, { creation_id: container, access_token: s.token });
        const { permalink } = await get<{ permalink: string }>(`${s.api ?? API}/${id}`, { fields: "permalink", access_token: s.token });
        return { id, url: permalink, at: new Date().toISOString(), publishAt: post.publishAt?.toISOString() ?? null };
      } finally {
        await cleanup();
      }
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

export async function upload(post: Post, log: (s: string) => void): Promise<Posted> {
  return (await prepare(post, log))();
}

function containerFields(post: Post) {
  return { media_type: "REELS", caption: captionFor(post, "instagram"), share_to_feed: "true" };
}

/** Creates the container with upload_type=resumable and sends the file to the rupload URL it returns. */
async function createResumable(post: Post, video: string, s: Stored): Promise<string> {
  const { id, uri } = await postForm<{ id: string; uri?: string }>(`${s.api ?? API}/${s.user_id}/media`, {
    ...containerFields(post),
    upload_type: "resumable",
    access_token: s.token,
  });
  if (!uri) throw new Error("Instagram didn't return an upload link");
  // rupload rejects chunked uploads that also carry file_size: it wants Content-Length plus
  // X-Entity-Length. Sending the file as one buffer (a Reel is at most 300 MB) gives it both.
  const data = readFileSync(video);
  const res = await fetch(uri, {
    method: "POST",
    headers: {
      authorization: `OAuth ${s.token}`,
      offset: "0",
      file_size: String(data.length),
      "x-entity-length": String(data.length),
    },
    body: data,
  });
  const text = await res.text();
  let j: { success?: boolean } = {};
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  // Keep Instagram's whole reply in the error: its short messages ("Request processing failed") say little.
  if (!res.ok || j.success === false) throw new Error(`Instagram refused the direct upload (${res.status}): ${text.slice(0, 600)}`);
  return id;
}

async function containerStatus(id: string, s: Stored) {
  return get<{ status_code: string; status?: string }>(`${s.api ?? API}/${id}`, { fields: "status_code,status", access_token: s.token });
}

async function waitUntilProcessed(id: string, s: Stored, log: (s: string) => void): Promise<void> {
  const started = Date.now();
  for (;;) {
    const st = await containerStatus(id, s);
    if (st.status_code === "FINISHED") { log("Instagram finished processing the video"); return; }
    if (st.status_code === "ERROR" || st.status_code === "EXPIRED") throw new Error(`Instagram couldn't process the video (${st.status_code}): ${st.status ?? "no details"}`);
    if (Date.now() - started > 10 * 60_000) throw new Error("Instagram was still processing after 10 minutes. Try again later.");
    log("Instagram is processing the video…");
    await new Promise((r) => setTimeout(r, 20_000));
  }
}

async function get<T>(url: string, params: Record<string, string>): Promise<T> {
  return parse<T>(await fetch(`${url}?${new URLSearchParams(params)}`));
}

async function postForm<T>(url: string, body: Record<string, string>): Promise<T> {
  return parse<T>(await fetch(url, { method: "POST", body: new URLSearchParams(body) }));
}

async function parse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let j: { error?: { message?: string; code?: number; error_user_msg?: string } } & Record<string, unknown> = {};
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || j.error) {
    const e = j.error;
    if (e?.code === 9 || /limit/i.test(e?.message ?? "")) throw new Error(`Instagram's posting limit was hit: ${e?.message}`);
    throw new Error(`Instagram API ${res.status}: ${e?.error_user_msg ?? e?.message ?? text.slice(0, 300)}`);
  }
  return j as T;
}

function askVisible(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (answer) => { rl.close(); resolve(answer); });
  });
}

function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    process.stdout.write(prompt);
    out._writeToOutput = () => {}; // don't echo the token
    rl.question("", (answer) => { rl.close(); process.stdout.write("\n"); resolve(answer); });
  });
}
