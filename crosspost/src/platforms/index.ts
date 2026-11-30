import type { Posted } from "../ledger.ts";
import type { Platform, Post } from "../post-file.ts";
import * as instagram from "./instagram.ts";
import * as tiktok from "./tiktok.ts";
import * as youtube from "./youtube.ts";

export interface Adapter {
  ready: boolean;
  /** Why it can't post yet, shown instead of posting. */
  notReady?: string;
  login?: () => Promise<void>;
  whoami?: () => Promise<string>;
  upload?: (post: Post, log: (s: string) => void) => Promise<Posted>;
  /** For platforms that can't schedule: do the slow work now and return a function that publishes. */
  prepare?: (post: Post, log: (s: string) => void) => Promise<() => Promise<Posted>>;
  /** Whether the platform holds the post and publishes it itself at PUBLISH_AT. */
  nativeScheduling: boolean;
  /** Sends a draft you finish in the app (TikTok inbox), so there's nothing to hold until PUBLISH_AT. */
  draftOnly?: boolean;
}

export const adapters: Record<Platform, Adapter> = {
  youtube: { ready: true, login: youtube.login, whoami: youtube.whoami, upload: youtube.upload, nativeScheduling: true },
  instagram: {
    ready: true,
    login: instagram.login,
    whoami: instagram.whoami,
    upload: instagram.upload,
    prepare: instagram.prepare,
    nativeScheduling: false,
  },
  tiktok: { ready: true, login: tiktok.login, whoami: tiktok.whoami, upload: tiktok.upload, nativeScheduling: false, draftOnly: true },
};
