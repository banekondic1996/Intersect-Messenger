# <img width="48" height="48" alt="icon-48" src="https://github.com/user-attachments/assets/e81c1df6-8b89-4247-ac2e-3556e5c39ff3" /> Intersect Messenger

Private chat PWA web app (self hosted with Matrix protocol support)</br>
Uses less then 100Mb of ram on PC compared to 1GB that Viber uses</br>
Cloudflare Workers (API + static PWA) · D1 (queue) · R2 (encrypted media) · Durable Object (real-time pings) · Web Push.</br>
</br>
What makes this web app different for now is microphone pitch shift for calls/recordings to protect voice from AI cloning,</br>
and virtual keyboard for more privacy (not tested on ios). It has optional menstrual calendar option that will add emoji state to persons name based on their menstrual cycle. </br>
**Native client has to be made to support earpiece speaker access, cause PWA's don't have access.**</br>
**There's bug when calling from my PC at least to smartphone, but calling from smartphone to PC works for some reason**</br>
Log in via Matrix so you don't use Cloudflare workers limits, for calls/files Cloudflare TURN server with 1TB month bandwidth will be used.
Also klipy gifs and stickers API keys are on the Intersect server</br>
Glass UI is disabled by default, because of the performance, use it only on PC. </br>
Virtual keyboard is just to prevent keystrokes being collected by OS, even though browsers might have AI in them and analyse text like they do. There's option </br>
to send text as image, so AI has to OCR it and use CPU to do it, so at least it makes it spend more resources to spy on you. It isn't tested on iphone devices </br>
As for chat encryption, both can users reach agreement on password in person so password can't be collected on first exchange like other services. </br>
Yes Matrix is encrypted, but how can i know first key exchange is not collected (i cant!) </br>
Either way, this app still doesn't have native client and Gemini can see the screen if it want's on Android. </br>
P2P is enabled by default in settings for image/files sending, so chat with people you trust won't abuse your IP. </br>
As for Android app, if you login via Matrix, to have calls/gif/stickers, you need to login into Intersect server that's hosted on Cloudflare (you can host it). </br>
When you do login and if P2P is enabled, the Cloudflare TURN is also used for file transfer, so you don't use Matrix server bandwidth limits (not added yet). 


## The App: 
<img width="240" height="532" alt="GIF-25256f341f698275d2e9a49370015a52" src="https://github.com/user-attachments/assets/dc1ad378-0155-4455-a6f4-93ffb095a2ba" />



## One-click deploy (made it not so hard to deploy)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/banekondic1996/Intersect-Messenger)

The button forks this repo into your GitHub account, creates the D1 database and R2 bucket, asks for the secrets listed in
`.dev.vars.example` (only `SETUP_KEY` is needed; the rest are optional) and deploys the Worker. Database tables and Web Push keys
are created automatically on the first request, so there is nothing else to run.

Then open the deployed URL **on desktop**, tap "Owner setup", enter a username, a strong password and your `SETUP_KEY`
(you can delete the secret afterwards). Create users with the `+` button.

Normal users can also add chats on other Intersect servers (`+` → Intersect server → address) and Matrix contacts, and can
remove the owner chat from their list (hold it) and bring it back by entering this server's address.

## Manual deploy (CLI)

```bash
npm install
npx wrangler login
npx wrangler secret put SETUP_KEY         # any long random string, used once to create your owner account
npx wrangler deploy                       # creates D1 + R2 automatically (wrangler >= 4.45); tables and push keys are created on first request
# optional secrets: KLIPY_KEY, GOOGLE_CLIENT_ID, TURN_KEY_ID, TURN_KEY_API_TOKEN (see .dev.vars.example)
```

Own Web Push keys instead of the auto-generated ones: `node scripts/gen-vapid.mjs`, put `VAPID_PUBLIC` in `wrangler.toml` and store
the printed JSON with `npx wrangler secret put VAPID_PRIVATE_JWK`. After editing `schema.sql` run `npm run schema`.

## Updating

Just deploy again; new tables are created automatically.
