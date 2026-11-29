// Fallback for Instagram: if a direct (resumable) upload isn't accepted, Instagram fetches the video
// from a public URL instead. The file goes to a Cloudflare R2 bucket with public access for a few
// minutes, under a random name, and is deleted after publishing.
// Uses Wrangler (Cloudflare's CLI) so there are no keys to manage: run `npx wrangler login` once.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { requireEnv } from "./config.ts";

const run = promisify(execFile);
const WRANGLER = ["--yes", "wrangler@4"];

function settings() {
  const hint = "Add it to crosspost/.env (see README, 'Instagram setup').";
  return {
    bucket: requireEnv("R2_BUCKET", hint),
    publicBase: requireEnv("R2_PUBLIC_BASE_URL", hint).replace(/\/+$/, ""),
  };
}

export function configured(): boolean {
  return Boolean(process.env.R2_BUCKET && process.env.R2_PUBLIC_BASE_URL);
}

export async function putPublic(file: string): Promise<{ key: string; url: string }> {
  const { bucket, publicBase } = settings();
  const key = `crosspost/${randomBytes(16).toString("hex")}.mp4`;
  try {
    await run("npx", [...WRANGLER, "r2", "object", "put", `${bucket}/${key}`, "--file", file, "--content-type", "video/mp4", "--remote"], { maxBuffer: 1 << 24 });
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    const text = `${err.stderr ?? ""}${err.message}`;
    if (/not logged in|login|authenticat/i.test(text)) throw new Error("Wrangler isn't signed in to Cloudflare. Run: npx wrangler login");
    throw new Error(`Couldn't upload the video to R2: ${text.trim().split("\n").slice(-3).join(" ")}`);
  }
  return { key, url: `${publicBase}/${key}` };
}

export async function remove(key: string): Promise<void> {
  const { bucket } = settings();
  await run("npx", [...WRANGLER, "r2", "object", "delete", `${bucket}/${key}`, "--remote"]);
}
