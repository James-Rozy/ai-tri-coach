import type { Posted } from "../ledger.ts";
import type { Platform, Post } from "../post-file.ts";
import * as instagram from "./instagram.ts";
import * as youtube from "./youtube.ts";

export interface Adapter {
  ready: boolean;
  /** Why it can't post yet, shown instead of posting. */
  notReady?: string;
  login?: () => Promise<void>;
  whoami?: () => Promise<string>;
  upload?: (post: Post, log: (s: string) => void) => Promise<Posted>;
  /** Whether the platform holds the post and publishes it itself at PUBLISH_AT. */
  nativeScheduling: boolean;
}

export const adapters: Record<Platform, Adapter> = {
  youtube: { ready: true, login: youtube.login, whoami: youtube.whoami, upload: youtube.upload, nativeScheduling: true },
  // Instagram's API can't hold a post for later, so with PUBLISH_AT it posts on the first run after that time.
  instagram: { ready: true, login: instagram.login, whoami: instagram.whoami, upload: instagram.upload, nativeScheduling: false },
  tiktok: {
    ready: false,
    nativeScheduling: false,
    notReady: "TikTok is planned after Instagram (Content Posting API; public posts need TikTok's app audit). Post it by hand for now.",
  },
};
