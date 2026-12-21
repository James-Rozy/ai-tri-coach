# Cross-poster

Posts one vertical Short to YouTube Shorts, Instagram Reels and TikTok through their official APIs, so we don't pay for Metricool. It runs on your Mac from this folder, with no dependencies beyond Node 22.

| Platform | Status | Scheduling |
| --- | --- | --- |
| YouTube Shorts | Works | YouTube holds the upload private and makes it public at `PUBLISH_AT`, so your Mac can be off. |
| Instagram Reels | Works (untested against the real API until setup is done) | Instagram's API can't schedule. `post --wait` prepares the Reel right away and publishes it at `PUBLISH_AT` while your Mac stays on. Or run `post` again after that time. |
| TikTok | Built, untested until setup is done | Sends the video to your TikTok inbox as a draft (TikTok only lets audited apps post publicly). You finish it in the app: paste the caption (the tool copies it to your clipboard), turn on auto captions, post. |

## Each Short gets a `post.md`

It uses the same `TITLE`, `CAPTION` and `HASHTAGS` blocks as the playbook's `copy.md`, so `check_short.py` reads it too. It adds a few posting fields:

```
VIDEO: day1_final.mp4                 # path relative to this file
CAPTIONS: day1.srt                    # optional: uploaded as YouTube closed captions (not burned in)
PUBLISH_AT: 2026-11-22 09:00          # Central time (CROSSPOST_TZ); leave it out to post right away
PLATFORMS: youtube, instagram, tiktok
TOPIC_TAG: #running                   # replaces #shorts on Instagram and TikTok
TITLE: Day 1: My First Workout Coached by AI
CAPTION:
I missed sub-5 at 70.3 Michigan. ...
Follow along. splitdecisionscoach.com
HASHTAGS: #triathlon #ironman #triathlontraining #aicoach #shorts
```

The YouTube description is the caption with the hashtags on the last line, and the hashtags also become the video's tags. Category is Sports. "Made for kids" is set to no, and "altered or synthetic content" is set to no, because it's real camera footage. There's a full example in [examples/post.md](examples/post.md).

## Commands

```sh
cd crosspost
npm run crosspost -- check  ~/Documents/Shorts/Nov_1_2026/post.md      # copy, video and time checks, no upload
npm run crosspost -- post   ~/Documents/Shorts/Nov_1_2026/post.md --dry-run
npm run crosspost -- post   ~/Documents/Shorts/Nov_1_2026/post.md      # uploads (or schedules) it
npm run crosspost -- post   ~/Documents/Shorts/Nov_1_2026/post.md --wait   # also holds Instagram until PUBLISH_AT
npm run crosspost -- login  youtube      # or instagram, tiktok
npm run crosspost -- whoami youtube      # or instagram, tiktok
```

`post` runs every check first and stops on anything that would break the post: no title, more than 5 hashtags, an unfilled `{{placeholder}}`, a missing or horizontal video, one over 3 minutes, or a publish time less than 15 minutes away. Playbook nits such as a greeting at the start, no site link, or a cut longer than 45 s are printed but don't block it.

Once a Short is up, a `post.posted.json` file next to `post.md` records the link, so running `post` again skips anything already posted instead of uploading it twice. Use `--only youtube` to post to one platform.

## YouTube setup (one time, about 15 minutes)

1. Go to [Google Cloud Console](https://console.cloud.google.com/), create a project (for example "Split Decisions poster"), and enable **YouTube Data API v3** under APIs & Services, Library.
2. Under **OAuth consent screen**, pick **External** and fill in the app name and your email. Add the scopes `youtube.upload`, `youtube.readonly` and `youtube.force-ssl` (the last one is for closed captions).
3. Set the consent screen's publishing status to **In production**. If you leave it in **Testing**, Google expires the sign-in every 7 days. Google will warn that the app is unverified when you sign in. That's expected for an app only you use: click **Advanced**, then **Go to (app name)**.
4. Under **Credentials**, create an **OAuth client ID** of type **Desktop app**. Copy `.env.example` to `crosspost/.env` and paste the client ID and secret into it. That file is gitignored. Don't paste them in chat.
5. Run `npm run crosspost -- login youtube`. When Google asks which account or channel to use, pick **Split Decisions** (@splitdecisionscoach), not your personal channel. The command prints the channel it signed in to, so check it says Split Decisions.

`CAPTIONS` needs YouTube's `youtube.force-ssl` permission. If you signed in before captions support was added, `post` stops before uploading anything and asks you to run `login youtube` again. Instagram and TikTok captions are their own in-app auto captions, switched on when you post.

The sign-in token is saved in `~/.config/split-decisions/crosspost/`, outside the repo and readable only by you.

**Limits:** Google's docs give a new project 100 uploads a day, plenty for two Shorts a week. Google says uploads from unverified projects are no longer forced to private. If the first upload still comes back locked as private, fill in YouTube's [API audit form](https://support.google.com/youtube/contact/yt_api_form) for the project.

## Instagram setup (one time, about 20 minutes)

The tool sends the video straight to Instagram first. Meta's docs list that direct upload only for apps using Facebook Login, so it may not work with an Instagram Login token. If Instagram refuses it, the tool falls back to a public link: it puts the video in a Cloudflare R2 bucket under a random name, gives Instagram that link, and deletes the file once the Reel is up. Once R2 is set up, the tool uses the link route every time. On 2026-11-29 the direct upload failed for a Unified-login token with `ProcessingFailedError`, so set up R2 (steps 5 to 8) too.

**Instagram account**
1. In the Instagram app, make sure @splitdecisionscoach is a **Creator** (or Business) account: Settings, then **Account type and tools**.

**Meta app and token**
2. At [developers.facebook.com](https://developers.facebook.com/apps), create an app. Pick the use case for managing content on Instagram, and name it **Split Decisions Crosspost**.
3. In the app, go to **Use cases**, then **Customize** on "Manage messaging & content on Instagram", then **API setup with Unified login** (Meta's current name for it; skip the legacy "Facebook login" option). It asks for a **business portfolio**, which is free: create one named Split Decisions. Under **Roles**, add @splitdecisionscoach as an **Instagram Tester** and accept the invite on instagram.com. In **Step 1**, create a configuration with just `instagram_basic` and `instagram_content_publish` and select it. Then in **Step 2, Generate access tokens**, click **Generate token** next to the account.
4. Run `npm run crosspost -- login instagram` and paste the token. It isn't shown as you paste. The tool works out whether the token is for graph.instagram.com or the Facebook Graph host (for the second, it asks for the account ID shown under the account name in the dashboard), saves it outside the repo, and renews Instagram-host tokens automatically. If it ever expires, generate a new one and run login again.

**Cloudflare R2 (needed in practice)**
5. In the Cloudflare dashboard, open **R2** and create a bucket named `sd-crosspost`. Cloudflare may ask for a card to turn R2 on. This use stays far inside the free tier: one file of about 150 MB for a few minutes, twice a week.
6. In the bucket's settings, turn on the **Public Development URL** (r2.dev) and copy it. Also add a lifecycle rule that deletes objects after 1 day, as a safety net in case a post fails halfway.
7. Put both in `crosspost/.env`:
   ```
   R2_BUCKET=sd-crosspost
   R2_PUBLIC_BASE_URL=https://pub-xxxxxxxx.r2.dev
   ```
8. Run `npx wrangler login` once, so the tool can upload to the bucket.

**What it sends:** the caption with `#shorts` swapped for `TOPIC_TAG`, with "Also share to feed" turned on. Instagram wants the video's index at the front of the file, and iPhone and CapCut exports often put it at the end. When that happens, the tool makes a fast copy with ffmpeg first (no re-encode, no quality change), so it needs `brew install ffmpeg`. Instagram's API has no way to upload a captions file. Instagram makes its own auto-captions for Reels.

**Limits:** Meta's docs give 100 API posts per account per 24 hours, and videos up to 300 MB and 15 minutes.

## TikTok setup (one time)

TikTok's API needs a registered developer app. Public posting needs TikTok's audit, so the tool uses the inbox route: the video lands in your TikTok inbox as a draft and you tap Post in the app.

1. Sign in at developers.tiktok.com and open **Developer Portal**. Apps now live inside an organization, so the first time you'll see "My organizations" with nothing in it: click **Create an organization** and name it "Split Decisions". Then open the organization and create an app inside it. Name the app "Split Decisions Crosspost", category Entertainment or Lifestyle, a 1024x1024 icon (the SD logo), a one-line description.
2. Platform: **Desktop**, with the website `https://splitdecisionscoach.com`. TikTok also wants Terms of Service and Privacy Policy URLs on that site and asks you to verify the domain (needed for the Content Posting API, even in sandbox).
3. **Add products**: Login Kit and Content Posting API (leave Direct Post off). Under Login Kit, add the redirect URI `http://127.0.0.1:3455/callback/` exactly. Scopes: `user.info.basic`, `video.upload`.
4. Switch the toggle by the app name to **Sandbox** > Create Sandbox, then Sandbox settings > Target users > Add account, and sign in as @splitdecisionscoach. This lets the app work for your account without TikTok's review. If the sandbox refuses `video.upload`, submit the app for review with a short screen recording of the flow.
5. Copy the sandbox's Client key and Client secret into `crosspost/.env`:
   ```
   TIKTOK_CLIENT_KEY=...
   TIKTOK_CLIENT_SECRET=...
   ```
6. `npm run crosspost -- login tiktok` and sign in as @splitdecisionscoach.

**Limits:** at most 5 drafts waiting in your inbox per 24 hours, and the upload link from TikTok lasts an hour. The draft carries no caption (the API can't set one), so the tool copies the caption with `TOPIC_TAG` in place of `#shorts` to your clipboard.

## Tests

```sh
npm install        # only typescript and @types/node, for the type check
npm test
npm run typecheck
```
