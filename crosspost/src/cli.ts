#!/usr/bin/env node
// Split Decisions cross-poster. Run from crosspost/:
//   npm run crosspost -- check   <post.md>              copy + video + schedule checks, no network
//   npm run crosspost -- post    <post.md> [--dry-run] [--wait] [--only youtube,instagram,tiktok]
//   npm run crosspost -- login   youtube|instagram|tiktok
//   npm run crosspost -- whoami  youtube|instagram|tiktok

import { checkCopy, checkPosting, feedPreview, printChecks } from "./checks.ts";
import { TZ } from "./config.ts";
import { spawn } from "node:child_process";
import { readLedger, record, type Posted } from "./ledger.ts";
import { adapters } from "./platforms/index.ts";
import { metadata } from "./platforms/youtube.ts";
import { captionFor, PLATFORMS, readPost, type Platform } from "./post-file.ts";

const MAX_WAIT_MS = 23 * 3_600_000;

/** Stops a Mac from idle-sleeping while --wait runs (macOS `caffeinate`); a no-op elsewhere. */
function keepAwake(): () => void {
  if (process.platform !== "darwin") return () => {};
  const child = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
  child.on("error", () => {});
  return () => child.kill();
}

const USAGE = `Usage:
  npm run crosspost -- check  <post.md>
  npm run crosspost -- post   <post.md> [--dry-run] [--wait] [--only youtube,instagram,tiktok]
  npm run crosspost -- login  <youtube|instagram|tiktok>
  npm run crosspost -- whoami <youtube|instagram|tiktok>`;

const fmtLocal = (d: Date) =>
  d.toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });

function platformArg(v: string | undefined): Platform {
  if (!v || !(PLATFORMS as readonly string[]).includes(v)) throw new Error(`Pick a platform: ${PLATFORMS.join(", ")}`);
  return v as Platform;
}

function runChecks(file: string, only: Platform[] | null = null) {
  const post = readPost(file, TZ);
  const ledger = readLedger(post.file);
  const pending = post.platforms.filter((p) => (!only || only.includes(p)) && !ledger[p]);
  console.log(`\n${post.title || "(no title)"}`);
  console.log(post.publishAt ? `Goes live ${fmtLocal(post.publishAt)}` : "Goes live as soon as it's posted (no PUBLISH_AT)");
  console.log(`\nWHAT THE FEED SHOWS BEFORE "more"\n  ${feedPreview(post)}…`);
  const checks = [...checkCopy(post), ...checkPosting(post, new Date(), pending)];
  printChecks("CHECKS", checks);
  const stops = checks.filter((c) => !c.ok && c.blocking).length;
  const fixes = checks.filter((c) => !c.ok && !c.blocking).length;
  console.log(stops ? `\n${stops} thing(s) stop this post.` : fixes ? `\nOK to post. ${fixes} thing(s) worth fixing.` : "\nAll checks pass.");
  return { post, stops, ledger };
}

async function main(argv: string[]): Promise<number> {
  const [cmd, arg, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const onlyIdx = rest.indexOf("--only");
  const only = onlyIdx >= 0 ? rest[onlyIdx + 1]?.split(",").map(platformArg) : null;

  switch (cmd) {
    case "check": {
      if (!arg) break;
      return runChecks(arg).stops ? 1 : 0;
    }
    case "login": {
      const a = adapters[platformArg(arg)];
      if (!a.login) throw new Error(a.notReady);
      await a.login();
      return 0;
    }
    case "whoami": {
      const a = adapters[platformArg(arg)];
      if (!a.whoami) throw new Error(a.notReady);
      console.log(await a.whoami());
      return 0;
    }
    case "post": {
      if (!arg) break;
      const { post, stops, ledger } = runChecks(arg, only);
      if (stops) return 1;
      const targets = post.platforms.filter((p) => !only || only.includes(p));
      const dry = flags.has("--dry-run");
      const wait = flags.has("--wait");
      const future = post.publishAt !== null && post.publishAt.getTime() > Date.now();
      const later: { p: Platform; publish: () => Promise<Posted> }[] = [];
      let failed = 0;
      const log = (p: Platform) => (s: string) => console.log(`${p}: ${s}`);
      const done = (p: Platform, res: Posted, scheduled: boolean) => {
        record(post.file, p, res);
        if (adapters[p].draftOnly) console.log(`${p}: draft sent${post.publishAt ? `; post it from the app at ${fmtLocal(post.publishAt)}` : ""}`);
        else console.log(`${p}: ${scheduled ? `scheduled for ${fmtLocal(post.publishAt!)}` : "posted"} ${res.url}`);
      };
      console.log("");
      for (const p of targets) {
        const a = adapters[p];
        if (ledger[p]) { console.log(`${p}: already posted ${ledger[p]!.url}, skipping`); continue; }
        if (!a.ready || !a.upload) { console.log(`${p}: skipped. ${a.notReady}`); continue; }
        const holdUntilTime = future && !a.nativeScheduling && !a.draftOnly;
        if (holdUntilTime && !wait) {
          console.log(`${p}: not posted yet. It can't schedule ahead, so either run this again with --wait (keeps running and posts at ${fmtLocal(post.publishAt!)}) or run it again after that time.`);
          continue;
        }
        if (holdUntilTime && post.publishAt!.getTime() - Date.now() > MAX_WAIT_MS) {
          console.log(`${p}: not posted yet. --wait can prepare a post at most 23 hours ahead (Instagram drops unpublished uploads after 24 hours).`);
          continue;
        }
        if (dry) {
          console.log(`${p}: dry run${holdUntilTime ? `, would prepare now and publish at ${fmtLocal(post.publishAt!)}` : ""}, would send:`);
          console.log(JSON.stringify(p === "youtube" ? metadata(post) : { caption: captionFor(post, p) }, null, 2));
          continue;
        }
        try {
          if (holdUntilTime && a.prepare) {
            later.push({ p, publish: await a.prepare(post, log(p)) });
            console.log(`${p}: ready, will publish at ${fmtLocal(post.publishAt!)}`);
          } else {
            done(p, await a.upload(post, log(p)), future && a.nativeScheduling);
          }
        } catch (e) {
          failed++;
          console.error(`${p}: FAILED. ${(e as Error).message}`);
        }
      }
      if (later.length) {
        const stopKeepAwake = keepAwake();
        console.log(`\nWaiting until ${fmtLocal(post.publishAt!)}. Leave this window open and the Mac on.`);
        await new Promise((r) => setTimeout(r, Math.max(0, post.publishAt!.getTime() - Date.now())));
        for (const { p, publish } of later) {
          try {
            done(p, await publish(), false);
          } catch (e) {
            failed++;
            console.error(`${p}: FAILED. ${(e as Error).message}`);
          }
        }
        stopKeepAwake();
      }
      return failed ? 1 : 0;
    }
  }
  console.log(USAGE);
  return cmd ? 2 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: Error) => { console.error(e.message); process.exit(1); },
);
