# Glyph REST API on Vercel

This repository is the API project. The React website remains on Firebase Hosting and does not proxy or execute API code. Android calls this Vercel API with a Firebase Authentication ID token; the API verifies the token and uses Firebase Admin to perform trusted Firestore mutations. Android Firestore listeners remain for realtime reads.

The Vercel function entry point is `api/index.js`; request routing lives in `src/router.ts`. `vercel.json` rewrites every `/api/:route*` request to this function and passes the original path as `__glyph_route`, so nested routes do not depend on Vercel dynamic-function filename matching. The handler restores that path before dispatch. Keep the router module named `router.ts` because Vercel may interpret a `server.ts` file as a separate application server entry point. The Vercel build runs `npm run build` to compile `src/` into the checked-in `dist/` bundle. `public/` satisfies the static output directory requirement and only serves a small API status page; API requests continue through the function rewrite.

## Deploy

From this folder, link the project to Vercel and deploy a preview first:

```powershell
vercel link
vercel deploy
```

After setting the production environment variables below and checking the preview routes, deploy production:

```powershell
vercel deploy --prod
```

The Android API base is `https://glyph-api-six.vercel.app/api`. To override it for another deployment, build Android with `-PglyphApiBaseUrl=https://<your-vercel-domain>/api`.

## Required Vercel environment variables

- `FIREBASE_PROJECT_ID=glyph-48c66`
- `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY`: service account email and private key for Firebase Admin (Firestore and Firebase Auth permissions).
- `ADMOB_REWARDED_AD_UNIT_ID` (optional): the full production rewarded ad unit ID. It defaults to `ca-app-pub-4715061326676029/4247062180`; server verification accepts AdMob's numeric unit ID from the SSV callback.
- `CRON_SECRET`: long random secret for the optional scheduled reconciliation endpoint.
- `PLAY_RTDN_OIDC_AUDIENCE` and `PLAY_RTDN_SERVICE_ACCOUNT`: Google OIDC audience and service-account email configured on the Play RTDN Pub/Sub push subscription.
- `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`: service account authorized for the Google Play Developer API and granted access to this app in Play Console. If omitted, it falls back to `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY` if that account has also been granted the Play permissions.

If Vercel logs report “Could not load the default credentials”, add `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` under Project Settings → Environment Variables as Secrets for Production (and Preview if used), then redeploy; Vercel applies environment changes to new deployments. Never paste the key into chat or commit it.

Add secrets in Vercel Project Settings → Environment Variables. Never commit service-account JSON or `.env` files.

## AdMob rewarded ad verification

In AdMob, enable server-side verification for the production rewarded ad unit and set its callback URL to `https://glyph-api-six.vercel.app/api/ads/admob-ssv`. Enable it for mediation networks too if those networks serve this unit. Endless plays and hint credits use the same rewarded unit; the API associates the signed callback with the one-time reward session created by the app. AdMob sends the numeric ad unit ID in `ad_unit`, even though Android configures the full `ca-app-pub-.../...` ID. Do not manually add `user_id` or `custom_data` to the callback URL; the app supplies both through the SDK for each reward session.

The Android app calls a scoped reconciliation endpoint while players are active and again when they return. This avoids requiring a paid, per-minute Vercel Cron plan. If you later enable Vercel Pro, you can schedule `POST /api/internal/reconcile` every minute and set `CRON_SECRET` to settle matches even while every player is offline.

The CLI must be logged into the Vercel account that owns `glyph-api-six` before linking or deploying. Use `npx vercel login`, then `npx vercel link` and `npx vercel deploy --prod` from this directory.

## Local development

```powershell
npm ci
npm run build
$env:FIREBASE_PROJECT_ID = 'glyph-48c66'
# Local .env sets FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY
$env:CRON_SECRET = 'local-only-secret'
npm start
```

Do not commit local credential files.

## Routes

- `POST /api/social/username`
- `POST /api/social/profile/photo`
- `POST /api/leaderboards/sync`
- `GET /api/leaderboards/{daily|monthly|overall|friends|duels}`
- `POST /api/social/friend-requests`
- `POST|PATCH /api/social/friend-requests/:senderUid/response`
- `DELETE /api/social/friends/:friendUid`
- `PUT /api/social/blocks/:targetUid`
- `PUT /api/social/presence`
- `POST /api/matches/lobbies`
- `POST /api/matches/quick-match` with `{ ranked, timerSeconds }` to join a queue
- `GET /api/matches/quick-match/status` to poll the caller's queue ticket
- `POST /api/matches/quick-match/cancel` to leave a waiting queue
- `POST /api/matches/reconcile`
- `POST /api/matches/duel-challenges`
- `POST|PATCH /api/matches/duel-challenges/:challengeId/response`
- `POST|PUT /api/matches/:matchId/{join|ready|start|guesses|expire|leave|advance}`
- `POST /api/billing/verify`
- Service-authenticated: `POST /api/internal/reconcile` and `POST /api/billing/play-notifications`

All player routes require `Authorization: Bearer <Firebase ID token>`. The API never trusts a uid supplied in the JSON body.

API behavior is versioned with the `X-Glyph-API-Version` request header. Requests without the header use version 1, preserving compatibility with previously released Android builds. Version 2 enables the quick-match ready countdown. Version 3 adds the server-owned Endless wallet, idempotent play consumption, and rewarded-ad sessions; the current Android client sends version 3. Supported values are `1`, `2`, and `3`. Quick-match documents without `quickMatchApiVersion` remain on version 1 behavior.

Friend duels are single-round matches. Custom lobbies remain best-of-five.

Quick matchmaking pairs only players who selected the same ranked/custom rules and round timer. Queue matching, match creation, both player tickets, and room notifications are committed in one Firestore transaction. Waiting tickets expire after ten minutes; direct clients cannot read or write matchmaking queue documents.

Lobby joins are idempotent and use match membership as the source of truth, so a delayed inbox update or retried tap does not invalidate a valid invite. Duel acceptance returns the existing match when the client retries after a network timeout. Outgoing invites are rate limited to 12 recipients per 10 minutes, three invitations per friend per day, and a one-minute per-friend cooldown. Leaderboard projections are refreshed from the signed-in player's saved Daily game history; Endless games are excluded from ranked boards.





## Online board games

The Android client uses `POST /api/board-games/matchmake`, `POST /api/board-games/action`, and `POST /api/board-games/cancel` for Ludo and Pong. Firestore snapshots deliver match updates and participant paddle positions. Deploy the matching Firestore rules with the API.

New Word Guess online matches are disabled. Daily and Endless remain available.
