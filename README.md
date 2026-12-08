# <img width="48" height="48" alt="icon-48" src="https://github.com/user-attachments/assets/e81c1df6-8b89-4247-ac2e-3556e5c39ff3" /> Intersect Messenger

Private one-to-many chat PWA: you (admin) see a list of users, every user only sees a chat with you.</br>
Cloudflare Workers (API + static PWA) · D1 (queue) · R2 (encrypted media) · Durable Object (realtime pings) · Web Push.</br>
With Matrix protocol support and soon ability to deploy own Intersect server with 1 click deploy to Cloudflare,</br>
and ability to add users from other servers.</br></br>
What makes this web app different for now is microphone pitch shift for calls/recordings to protect voice from AI cloning,</br>
and virtual keyboard for more privacy. Native client has to be made to support earpiece speaker access, cause PWA's don't have access

## Deploy (about 10 minutes)

```bash
npm install
npx wrangler login

# 1. Database + media bucket
npx wrangler d1 create intersect          # copy database_id into wrangler.toml
npm run db:init
npx wrangler r2 bucket create intersect-media
npx wrangler r2 bucket lifecycle add intersect-media expire-24h --expire-days 1   # media auto-delete after 24 h

# 2. Push keys
node scripts/gen-vapid.mjs                # put VAPID_PUBLIC in wrangler.toml, then:
npx wrangler secret put VAPID_PRIVATE_JWK # paste the JSON line it printed

# 3. Secrets
npx wrangler secret put SETUP_KEY         # any long random string, used once to create your owner account
npx wrangler secret put KLIPY_KEY         # your KLIPY API key (https://klipy.com/developers)
# optional, for "Log in with Google" (public value, not a secret; also fine as a [vars] entry):
npx wrangler secret put GOOGLE_CLIENT_ID   # OAuth client ID of type "Web application"; add your site URL under Authorized JavaScript origins
# optional, for calls / direct transfer through Cloudflare TURN (dashboard -> Realtime -> TURN -> create key):
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN

# 4. Ship
npx wrangler deploy
```

Then open the deployed URL **on desktop**, tap "Owner setup", enter a username, a strong password and the SETUP_KEY.
You can remove the SETUP_KEY secret afterwards.

Create users from the `+` button. Give them the link, username and password. On phones they install the PWA first, then log in; notification permission is requested right after (needed on iOS).

**Updating an existing deployment:** re-run `npm run db:init` (adds the `devices` / `acks` tables; it is safe to repeat), then `npx wrangler deploy`.

Local dev: `npm run db:init:local && npx wrangler dev --local --var SETUP_KEY:dev`

## How the security works

```
password ─PBKDF2(salt enc/username)──► AES-256-GCM key  → stays on device (non-extractable CryptoKey in IndexedDB)
password ─PBKDF2(salt auth/username)─► authToken         → sent to server, server stores sha256(authToken)
```

* The two derivations are independent. Having the authToken (or the verifier in D1) gives **no** information about the AES key, so someone holding the "second hash" can upload but never decrypt. Your idea of two hashes is exactly this.
* Wrong password or unknown username is rejected at login (404 vs 401). If a session becomes invalid mid-use, or a message fails to decrypt, the app shows the 15 s "enter the password again" prompt and then logs out.
* Packed format for everything encrypted: `[version 1B][iv 12B][ciphertext+tag]`. Raw bytes for media (no base64). A per-message salt is not needed because the key is derived once; each message gets a fresh random IV. The message id is bound in as AES-GCM additional data, so ciphertexts can't be swapped between messages.
* The server sees only ciphertext, usernames, timing and sizes. Push notifications carry no payload at all.

## Flow

1. Sender encrypts (text JSON or file bytes) → media is `PUT` to the Worker → stored in R2 as `<user>/<id>.enc`.
2. Sender posts the encrypted JSON (`{t:"media", kind, mime, name, ...}`) to D1.
3. Receiver gets a WebSocket ping (and a push if the app is closed), pulls, decrypts, downloads and decrypts media, stores it locally, then **acks**. The server deletes the D1 row and the R2 object on ack. R2's 24 h lifecycle rule is the fallback.
4. Reactions and "delete for everyone" are encrypted control messages (`t:"ctrl"`).

## Calls and direct transfer (WebRTC)

* Voice/video calls and **Send directly (P2P)** files work only while both sides are online (the call buttons light up when the other side is). Direct files can be up to 200 MB and never touch R2/D1.
* Signaling (SDP offers/answers, ICE candidates) goes through the existing Durable Object WebSocket. Every signaling payload is AES-encrypted with the chat key first, so the server just relays opaque blobs and can't swap DTLS fingerprints.
* ICE servers come from `/api/rtc/ice`: Cloudflare TURN credentials (if `TURN_KEY_ID`/`TURN_KEY_API_TOKEN` are set; 4 h TTL) plus Google's public STUN as fallback. Without the TURN secrets, calls still work whenever a direct path exists, but may fail behind strict NATs / mobile carriers.
* Direct transfers are stored only on the device that accepted them (the admin's other devices don't get a copy). If two admin devices ring, the first to answer wins.
* A closed app can't ring; calls are not push-notified.

## Log in with Google

Set `GOOGLE_CLIENT_ID` (Google Cloud console → APIs & Services → Credentials → OAuth client ID, *Web application*, with your site's URL as an authorized JavaScript origin). The login screen then shows the Google button above "Log in as guest". The Worker verifies Google's signed ID token itself (RS256 against Google's public keys, audience and expiry checked) and never sees a Google password.

* First sign-in creates a user named from the Google first + last name (accents removed) plus a random number, with the Google display name. The same Google account always maps to the same user.
* Until a chat password is set, the chat key is derived from the **username** (the owner's devices derive it automatically). This is obscurity, not secrecy: the owner and the server operator can derive it. Settings → *Set chat password* switches to a real shared password; tell the owner the new one (chat menu → Enter their password).
* Authentication for Google sessions uses a random server-issued token, so knowing a username never lets anyone log in. After a chat password is set, signing in with Google on another device asks for it to unlock the chats.
* Re-run `npm run db:init` for the new `google_ids` and `tokens` tables.

## Guest room

Settings → Guest room → *Allow guests* creates a special `guest` user. The login screen then offers **Log in as guest**: the visitor picks a nickname and joins one shared chat that appears in your list as "Guest room". Everyone in the room sees everyone's messages (delivered per device, deleted once all active devices have them; room history on the server is purged after 7 days). The room password is public by design, so it is not private from other guests or from anyone who reads the source; treat it as a public chat. Calls and direct transfers are disabled there. Turning the switch off deletes the account.

## Other features

* **Private keyboard** (Settings → Privacy): built-in HTML keyboard, system keyboard never sees input; optional shuffled layout.
* **Glass effects** are off by default (Settings → Appearance).
* **Backup / other devices (admin)**: Settings → Backup: export users (derived keys, locked with a passphrase; passwords are never stored), import on another device, or "Add existing user" (verifies the password with the server, changes nothing there). Log in as admin on the new device first.
* **Change password (users)**: Settings → Account. The admin must then enter the new password (chat menu → "Enter their password"); old keys are kept so earlier messages still decrypt.
* **Notifications troubleshooting**: Settings → Notifications → "Test notification → In 15 s", then close the app. On Android also set the app's battery usage to *Unrestricted*. A closed PWA can only be woken by Web Push, never by a socket.
* Albums (several photos at once, swipeable), location sharing, text-as-image (WebP when the browser can encode it).

## Limits implemented

Photo ≤ 2.5 MB after client-side resize/recompress (GIF passthrough) · video ≤ 35 MB · file ≤ 10 MB · voice ≤ 10 MB / 5 min.

## Known limitations

* **Free tier**: R2 needs a payment method on file even though the free allowance (10 GB) is generous. Workers free plan allows 100k requests/day, which is plenty with WebSockets (polling is only a 30 s fallback).
* Local messages are stored unencrypted in the browser's IndexedDB (protected by the device, not by the password).
* Admin keys live on each admin device; use Export/Import or "Add existing user" for more devices. Messages you sent from one device and chat history aren't mirrored to the others.
* Voice notes recorded as WebM (Android Chrome) need Safari 18.4+ to play on iOS.
* Add a Cloudflare rate-limiting rule for `/api/me` to slow password guessing.
* KLIPY response parsing is deliberately tolerant; verify GIF/sticker grids against your key once.


## Updating an existing deployment
This version adds a table (`echoes`, used to sync the admin's own messages between devices). Re-run the schema once, it is safe to repeat:

    npx wrangler d1 execute intersect --remote --file schema.sql

## Share into Intersect
On Android (Chrome, installed app) Intersect appears in the system Share sheet for text, links, photos, videos and files. Re-install or update the app once so the new manifest is picked up. iOS Safari does not support Web Share Target, so Intersect cannot appear in the iOS share sheet.


## Matrix chats (normal users)
Normal users get an inbox like the owner: the owner chat (through this server) plus any number of Matrix chats. In Settings → Matrix they log in with their Matrix account (matrix.org or any homeserver; password login only) and start chats with the + button. Those messages go directly from the browser to the Matrix homeserver and never touch this server. Rooms are plain Matrix rooms (the app cannot read Matrix's own end-to-end encryption); an optional shared chat password (⋮ → Chat password) encrypts every message, photo and file with AES-GCM before it is sent. Notifications for Matrix chats only arrive while the app is open (no push through this server).

## Call diagnostics
During a call, tap the status line (timer) to show connection state, whether the route is direct or relayed, audio bytes sent/received and the microphone state.
