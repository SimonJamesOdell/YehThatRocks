# User-Facing Roadmap — "More Impressive to End Users"

> Created 2026-12-14 from a codebase review.
> Purpose: persist the improvement ideas surfaced in that review so they survive
> context resets and handoffs between working sessions.
>
> Companion tracks (do not duplicate — see each doc for its own scope):
> - `RELEASE_ROADMAP.md` — audit/security follow-ups, UTM, mobile polish, forum moderation.
> - `CATALOG_AVAILABILITY_ROADMAP.md` — catalog availability (A1–A7, complete).
> - `AUDIT_REMEDIATION_ROADMAP.md` — security/ops remediation.

---

## 1. Context — why this track exists

The platform is mature and feature-complete (persistent player, autoplay/watch-next,
live chat + presence + activity feed, forum, AI magazine, AI artist wikis, lyrics,
favourites/playlists/history, admin analytics). The catalogue asset is large:
~266k videos, ~139k artists, 153 genres.

However, the last ~2 months of commits are almost entirely **defensive** — bot-swarms,
proof-of-work challenges, Cloudflare rules, auth-session stability, analytics
classifiers. That work was necessary, but the user-facing surface stagnated while the
site got harder to scrape. This roadmap is a deliberate rebalance toward what a
visitor *feels* in the first 30 seconds and what makes a returning visitor stay.

**Guiding principle:** no defensive fix can produce the "this site knows me" reaction.
The highest-leverage work is personalization and a more alive, reactive presentation layer.

---

## 2. Confirmed gaps (grounded in code — read the referenced files before changing)

These were verified against source, not assumed:

- **Static ambient backdrop.** `apps/web/components/shell-dynamic-core.tsx` renders
  `<div className="backdrop" />` with a fixed CSS gradient; `shellStyle` is only used for
  the desktop-intro animation, not the thumbnail. The spec (`SPECIFICATION.md` §6.1)
  explicitly calls for the background to become the current video's blurred, darkened
  thumbnail. Data is already on every `Video` row (`thumbnail` column).
- **Lyrics are static text.** `apps/web/components/right-rail-lyrics-overlay.tsx` renders
  lyrics in a plain `<pre>` block — no line timing, no highlight.
- **Genre preferences are split across two stores, not surfaced as "taste".**
  Authenticated users' genre filters are already persisted server-side in
  `user_player_preferences.autoplay_genre_filters` (via `lib/player-preference-data.ts`
  and `/api/player-preferences`); anonymous users' preferences live in localStorage
  (`lib/genre-preference-store.ts`). `AutoplaySettingsEditor` already offers a
  genre-selection UI, but it's framed as "autoplay filtering" rather than a first-class
  taste profile, and nothing yet turns that signal into a recommendation surface.
- **DeepSeek is wired but unused for recommendations.** `apps/web/lib/llm-client.ts`
  (DeepSeek via OpenAI-compatible API) is consumed only by:
  - `catalog-data-video-ingestion.ts` — video artist/track/genre classification.
  - `magazine-comment-moderation.ts` — comment moderation.
  - `artist-wiki.ts` — artist bio/wiki generation (with MusicBrainz enrichment).
  There is no user-facing recommendation feature anywhere.
- **No PWA wiring.** `favicons/manifest.json` exists but is not referenced from
  `apps/web/app/layout.tsx`; no service worker or offline path. The `/m` route tree is
  already a complete responsive app — it just isn't installable.
- **Raw `<img>` thumbnails.** e.g. the magazine cover in
  `apps/web/app/(shell)/magazine/page.tsx` uses a raw `<img>`; this is also
  `RELEASE_ROADMAP.md` item #7.

**Already present (do not re-implement):** activity feed with "is now playing" /
"favourited" messages (`shell-dynamic-core.tsx` ~line 2955, `app/m/home-client.tsx`
~line 373), online presence (`lib/chat-data.ts`, `api/chat/route.ts`), "now playing"
overlay pulse (`player-experience-core.tsx`), desktop intro logo animation.

---

## 3. How to read the tiers

- **Effort:** S = hours, M = ~1 week, L = multi-week.
- **Status:** `not-started` → `in-progress` → `done`. Update in place as work lands.
- **Dependencies** are listed so work can be batched in the right order.

---

## 4. Tier 1 — quick wins (visible within days)

| ID | Item | What & why | Builds on | Effort | Status | Depends on |
|----|------|-----------|-----------|--------|--------|------------|
| T1-1 | Dynamic ambient backdrop | Feed now-playing thumbnail into a full-bleed, blurred, darkened layer that crossfades on track change. Highest "site is alive" win per line of code; already spec'd. | `videoId` via `lib/video-thumbnail-url.ts`; `.backdrop` in `shell-dynamic-core.tsx` | S | done | — |
| T1-2 | Thumbnail consistency | Consolidate the three divergent YouTube thumbnail URL builders into one (`lib/video-thumbnail-url.ts`). `YouTubeThumbnailImage` already handles lazy-load + broken detection, so `next/image` adds no value for YouTube CDN thumbs. | `video-thumbnail-url.ts`, `youtube-thumbnail-image.tsx`, `catalog-data-utils.ts`, `artist-wiki.ts` | S | done | — |
| T1-3 | "Listening now" timestamp share | "Start at {time}" copy link in the share modal; the player seeks to `?t=<seconds>` on load and the short `/s/` route forwards it. Free virality via existing OG cards. | share modal (`player-share-modal.tsx`, `player-experience-core.tsx`); `app/s/[videoId]/route.ts`; player `onReady` seek | M | done | — |

> **T1-1 shipped (2026-12-14).** `components/ambient-backdrop.tsx` (two-slot crossfade),
> wired into `shell-dynamic-core.tsx` below the existing `.backdrop` gradient. Desktop
> shell only — the `/m` mobile shell (`components/mobile/mobile-shell`) is a separate
> surface and can adopt the same layer as a follow-up. Covered by
> `lib/video-thumbnail-url.test.ts`, `components/ambient-backdrop.test.tsx`, and the
> shell-decomposition + thumbnail-preflight invariants.

## 5. Tier 2 — differentiators

| ID | Item | What & why | Builds on | Effort | Status | Depends on |
|----|------|-----------|-----------|--------|--------|------------|
| T2-1 | Taste profile (elevate existing preference) | Promote the already-persisted genre preference into a first-class, visible, editable "taste" surface — distinct from autoplay settings, with a clearer signup flow. | `player-preference-data.ts`, `genre-preference-store.ts`, `taste-editor.tsx` | M | done | — |
| T2-2 | Personalized "For You" rail | Rank videos from watch history + favourites + genre prefs with a one-line reason ("because you like X"). Deterministic ranking first; optional DeepSeek explanation later. The single biggest perception shift. | `player-preference-data.ts`, `WatchHistory`, `Favourite`; `lib/recommendation-ranking.ts` | M | done | T2-1 (partial) |
| T2-3 | Artist page elevation | Wrap AI wiki bios into a destination: "essential tracks" auto-playlist, similar-artists strip, clickable genre chips, discography list. Compounds SEO + first impression across 139k pages. | `artist-wiki.ts`, `artist-routing.ts`, `ArtistStat` | M | done | — |

> **T2-2 shipped v1 (2026-12-14).** Deterministic engine (`lib/recommendation-ranking.ts`,
> 9 tests), data layer (`lib/recommendations.ts`, 3 tests), API
> (`/api/recommendations`), and a `/for-you` overlay surface (nav item + loader).
> Taste resolves from `user_player_preferences.autoplay_genre_filters` (explicit) or
> favourite genres (inferred); excludes already-favourited/hidden/seen. Follow-ups:
> surface the per-item `reason` in the cards, add a genre-card onboarding flow (T2-1),
> and optionally a DeepSeek explanation layer.

> **T2-3 shipped (2026-12-15).** The artist page is now a destination: clickable genre
> chip (via `VideoGenreLink`), "Similar artists" and "Artist wiki" links, and an
> "Essential tracks" strip (the artist's top 5 most-favourited videos via
> `LeaderboardVideoLink`). Discography list deferred — the schema has no release-date or
> album data to drive it.

> **T2-1 shipped (2026-12-15).** Inline "Tune your taste" editor on `/for-you`
> (`components/taste-editor.tsx`) — pick genres and recommendations re-rank on save.
> Persists via `autoplayGenreFilters` (server, authed) or localStorage (guests);
> covered by `taste-editor.test.tsx`. Remaining follow-up: a clearer genre-card signup flow.

> **T3-1 installable shipped (2026-12-15).** `public/manifest.webmanifest` + app icons +
> manifest/apple-touch-icon links in the root layout, so the app is installable. Offline
> favourites (service worker) deferred — a service worker needs careful cache-invalidation
> testing before it ships, so it's out of scope for a blind-fire change.

> **T3-3 weekly charts shipped (2026-12-15).** "Trending" route (`lib/trending.ts`,
> `/api/videos/trending`, `TrendingLoader`, nav item) ranks videos by favourited-count in
> the last 7 days. Taste-match % between users remains deferred — it needs user discovery
> plus a similarity surface, a separate social feature.

## 6. Tier 3 — bigger bets

| ID | Item | What & why | Builds on | Effort | Status | Depends on |
|----|------|-----------|-----------|--------|--------|------------|
| T3-1 | Installable PWA + offline favourites | Make the `/m` experience installable with an offline queue. Cheapest "we have an app" story without building React Native. | `/m` route tree, `public/manifest.webmanifest`, `public/icons/` | L | in-progress | T1-2 (image perf) |
| T3-2 | "Loud" identity moment | Playback-state-reactive ambient effect (pulsing gradient / beat bars) leaning into the brand. True audio-reactive is hard cross-origin; a style-reactive pulse on play/volume gets most of the feel. | `.ambientBackdropPlaying` (T1-1), `player-experience-core.tsx`, `events-contract.ts` | L | done | T1-1 |
| T3-3 | Community taste | Taste match % between users; weekly community charts. Turns passive listening into belonging; matches the "community-driven" positioning. | `Favourite`, `lib/trending.ts`, `/api/videos/trending` | L | in-progress | T2-1 |

---

## 7. Recommended sequence

1. **T1-1 (ambient backdrop)** — done (see note above).
2. **T2-2 (For You rail)** — the net-new recommendation work: deterministic ranking first
   (`lib/recommendation-ranking.ts`), then a data layer + API + `/for-you` surface.
3. **T2-1 (taste profile)** — elevate the already-persisted genre preference into a
   visible, editable taste surface; feeds T2-2 with cleaner signal.
4. **T2-3, T1-2, T1-3** — parallelizable.
5. **T3-2** after T1-1; **T3-1** after T1-2; **T3-3** after T2-1/T2-2.

The compounding bet is **T2-1 → T2-2**: a visible taste profile plus recommendations that
explain themselves. Genre signal is already server-persisted for authenticated users, so
the recommendation engine can start without a new migration.

---

## 8. Keeping this current

- Update the `Status` column as work lands; add a short note under the relevant section
  when scope changes or a dependency shifts.
- Reference `T1-1`, `T2-1`, etc. in commit messages (e.g. `feat(ux): T1-1 ambient
  thumbnail backdrop`) so history maps back to this doc.
- If a tier's work reveals sub-problems, append them under that tier rather than
  starting a new doc.
