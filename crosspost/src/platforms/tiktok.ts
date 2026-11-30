// TikTok through the Content Posting API, "Upload" (inbox) mode.
// Unaudited apps can only Direct Post as private, so instead the video goes to your TikTok inbox
// as a draft. You get a notification in the app, add the caption (copied to your clipboard here),
// turn on auto captions, and tap Post. The API can't set a caption in this mode.
// Auth: Login Kit for Desktop, loopback redirect + PKCE (TikTok wants the challenge as hex SHA-256).
// Access tokens last 24 hours, refresh tokens a year; both are refreshed and stored here.

import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { readStore, requireEnv, writeStore } from "../config.ts";
import { captionFor, type Post } from "../post-file.ts";
import type { Posted } from "../ledger.ts";

const API = "https://open.tiktokapis.com/v2";
const SCOPES = "user.info.basic,video.upload";
const MB = 1024 * 1024;
const CHUNK = 10 * MB;

interface Stored {
  access_token: string;
  expires_at: number;
  refresh_token: string;
  open_id: string;
  display_name: string;
}

function client() {
  const hint = "Add it to crosspost/.env (see README, 'TikTok setup').";
  return { key: requireEnv("TIKTOK_CLIENT_KEY", hint), secret: requireEnv("TIKTOK_CLIENT_SECRET", hint) };
}

/** Must match a redirect URI registered in the app's Login Kit settings exactly. */
export const redirectUri = () => `http://127.0.0.1:${process.env.TIKTOK_LOGIN_PORT || "3455"}/callback/`;

export async function login(): Promise<void> {
  const { key, secret } = client();
  const verifier = randomBytes(48).toString("base64url"); // 64 chars from the allowed set
  const challenge = createHash("sha256").update(verifier).digest("hex");
  const state = randomBytes(16).toString("base64url");
  const redirect = new URL(redirectUri());

  const code = await new Promise<string>((resolveCode, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", redirect.origin);
      const got = url.searchParams.get("code");
      const err = url.searchParams.get("error");
      if (!got && !err) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(err ? `<p>Sign-in failed: ${err}. You can close this tab.</p>` : "<p>Signed in. You can close this tab and go back to the terminal.</p>");
      server.close();
      if (err) reject(new Error(`TikTok sign-in failed: ${url.searchParams.get("error_description") ?? err}`));
      else if (url.searchParams.get("state") !== state) reject(new Error("Sign-in state didn't match; try again."));
      else resolveCode(got!);
    });
    server.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "EADDRINUSE" ? new Error(`Port ${redirect.port} is busy. Set TIKTOK_LOGIN_PORT in .env and register that redirect URI too.`) : e));
    server.listen(Number(redirect.port), "127.0.0.1", () => {
      const auth = new URL("https://www.tiktok.com/v2/auth/authorize/");
      auth.search = new URLSearchParams({
        client_key: key, response_type: "code", scope: SCOPES, redirect_uri: redirect.toString(), state,
        code_challenge: challenge, code_challenge_method: "S256",
      }).toString();
      console.log("\nOpening TikTok sign-in. Use the @splitdecisionscoach account.\nIf no browser opens, paste this URL:\n\n" + auth + "\n");
      execFile(process.platform === "darwin" ? "open" : "xdg-open", [auth.toString()], () => {});
    });
  });

  const tok = await tokenRequest({
    client_key: key, client_secret: secret, code, grant_type: "authorization_code", redirect_uri: redirect.toString(), code_verifier: verifier,
  });
  if (!tok.scope.split(",").includes("video.upload")) throw new Error("TikTok didn't grant video.upload. Add Content Posting API to the app and sign in again.");
  const name = await displayName(tok.access_token);
  const file = writeStore("tiktok", { ...stored(tok), display_name: name } satisfies Stored);
  console.log(`Signed in to TikTok as "${name}". Token saved to ${file}`);
}

interface TokenResponse { access_token: string; expires_in: number; refresh_token: string; open_id: string; scope: string }

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(`${API}/oauth/token/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const j = (await res.json()) as Partial<TokenResponse> & { error?: string; error_description?: string };
  if (!res.ok || j.error || !j.access_token) {
    if (body.grant_type === "refresh_token") throw new Error(`TikTok sign-in expired (${j.error_description ?? j.error}). Run: npm run crosspost -- login tiktok`);
    throw new Error(`TikTok token error ${res.status}: ${j.error_description ?? j.error}`);
  }
  return j as TokenResponse;
}

const stored = (t: TokenResponse) => ({
  access_token: t.access_token,
  expires_at: Date.now() + t.expires_in * 1000,
  refresh_token: t.refresh_token,
  open_id: t.open_id,
});

async function session(): Promise<Stored> {
  const s = readStore<Stored>("tiktok");
  if (!s) throw new Error("Not signed in to TikTok. Run: npm run crosspost -- login tiktok");
  if (s.expires_at - Date.now() > 10 * 60_000) return s;
  const { key, secret } = client();
  // TikTok may rotate the refresh token; always keep the newest one.
  const fresh = { ...s, ...stored(await tokenRequest({ client_key: key, client_secret: secret, grant_type: "refresh_token", refresh_token: s.refresh_token })) };
  writeStore("tiktok", fresh);
  return fresh;
}

async function api<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json; charset=UTF-8" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = (await res.json()) as { data?: T; error?: { code: string; message: string; log_id?: string } };
  if (!res.ok || (j.error && j.error.code !== "ok")) {
    const code = j.error?.code ?? String(res.status);
    if (code === "spam_risk_too_many_pending_share") throw new Error("TikTok allows 5 drafts waiting in your inbox per 24 hours. Post or delete some in the app, then try again.");
    if (code === "access_token_invalid") throw new Error("TikTok sign-in is no longer valid. Run: npm run crosspost -- login tiktok");
    throw new Error(`TikTok ${path} ${res.status} ${code}: ${j.error?.message ?? ""}`.trim());
  }
  return j.data as T;
}

async function displayName(token: string): Promise<string> {
  const d = await api<{ user: { display_name: string } }>(token, "GET", "/user/info/?fields=open_id,display_name");
  return d.user.display_name;
}

export async function whoami(): Promise<string> {
  const s = await session();
  return displayName(s.access_token);
}

/** TikTok's chunk rules: one piece under 64 MB, otherwise 10 MB pieces with the remainder in the last. */
export function chunkPlan(size: number): { chunkSize: number; count: number } {
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  return { chunkSize: CHUNK, count: Math.floor(size / CHUNK) };
}

function readRange(file: string, start: number, length: number) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, start);
    return buf;
  } finally {
    closeSync(fd);
  }
}

function copyToClipboard(text: string): boolean {
  if (process.platform !== "darwin") return false;
  try {
    const p = spawn("pbcopy", { stdio: ["pipe", "ignore", "ignore"] });
    p.on("error", () => {});
    p.stdin.end(text);
    return true;
  } catch {
    return false;
  }
}

export async function upload(post: Post, log: (s: string) => void): Promise<Posted> {
  const s = await session();
  const size = statSync(post.video).size;
  const { chunkSize, count } = chunkPlan(size);
  const mime = /\.mov$/i.test(post.video) ? "video/quicktime" : /\.webm$/i.test(post.video) ? "video/webm" : "video/mp4";

  const init = await api<{ publish_id: string; upload_url: string }>(s.access_token, "POST", "/post/publish/inbox/video/init/", {
    source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: chunkSize, total_chunk_count: count },
  });
  log(`uploading ${(size / MB).toFixed(1)} MB${count > 1 ? ` in ${count} pieces` : ""}`);
  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const end = i === count - 1 ? size : start + chunkSize;
    const body = readRange(post.video, start, end - start);
    let res: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(init.upload_url, {
        method: "PUT",
        headers: { "content-type": mime, "content-range": `bytes ${start}-${end - 1}/${size}` },
        body,
      });
      if (res.status < 500) break;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
    if (!res || (res.status !== 201 && res.status !== 206 && !res.ok)) {
      throw new Error(`TikTok upload of bytes ${start}-${end - 1} failed: ${res?.status} ${await res?.text()}`);
    }
  }

  // Wait (briefly) for TikTok to accept it into the inbox.
  let status = "PROCESSING_UPLOAD";
  for (let i = 0; i < 12 && status.startsWith("PROCESSING"); i++) {
    await new Promise((r) => setTimeout(r, 10_000));
    const st = await api<{ status: string; fail_reason?: string }>(s.access_token, "POST", "/post/publish/status/fetch/", { publish_id: init.publish_id });
    status = st.status;
    if (status === "FAILED") throw new Error(`TikTok couldn't process the video: ${st.fail_reason ?? "no reason given"}`);
  }
  if (status.startsWith("PROCESSING")) log("TikTok is still processing it; the draft should show up in your inbox shortly.");

  const caption = captionFor(post, "tiktok");
  const copied = copyToClipboard(caption);
  log(`sent to your TikTok inbox as a draft. Open TikTok, tap the notification, ${copied ? "paste the caption (it's on your clipboard)" : "paste this caption"}, turn on auto captions, and post${post.publishAt ? " at the scheduled time" : ""}.`);
  if (!copied) log(`\n${caption}\n`);
  return { id: init.publish_id, url: "TikTok inbox draft (finish posting in the app)", at: new Date().toISOString(), publishAt: post.publishAt?.toISOString() ?? null };
}
