# 🎮 NBA JASPER BOT

![NBA JASPER BOT](assets/menu-banner.webp)

**v3.0.0 — 403 Commands Edition** 🔥 403 commands · Naruto/Itachi banner menu · anime reactions · maker & audio effects · guided store orders · group protection · economy & levels · AI tools · premium · easy pairing server

Original WhatsApp MD-style bot for **NBA JASPER TECH STORE** — `.menu` with categories, store prices, group tools, games, fun, tools and owner controls.

**Owner:** NBAJASPER · **Website:** https://nbajasper.github.io/nba-jasper-bot/ · **Store:** https://nba-jasper-tech-store.neocities.org/ · **TikTok:** @nba_jasper

## 🚀 Get your bot online in 1 minute

**No Session ID. No zip. No stress.**

1. **Pairing site (live):** [👉 Deploy free](https://nba-jasper-bot-production.up.railway.app/) — enter your number, pair by code or QR, bot starts. No GitHub needed to pair.
2. **Save your 8-character bot password** shown at pairing — use number + password in Bot Settings to manage, or sign in with GitHub.
3. **Pair in WhatsApp** → Settings → Linked devices → Link a device → **Link with phone number** (or scan QR). Done — send `.menu`.

### Deploy options

[![Get pairing code](https://img.shields.io/badge/🔗_Get_pairing_code-Live-e8c476?style=for-the-badge)](https://nba-jasper-bot-production.up.railway.app/)
[![Deploy on Bot-Hosting](https://img.shields.io/badge/🚀_Deploy-Bot--Hosting_free_panel-2ea44f?style=for-the-badge)](https://bot-hosting.net/whatsapp-bot-hosting)
[![GitHub repo](https://img.shields.io/badge/⭐_GitHub-NBAJASPER%2Fnba--jasper--bot-181717?style=for-the-badge&logo=github)](https://github.com/NBAJASPER/nba-jasper-bot)

- **Pairing site (easiest for users, live):** https://nba-jasper-bot-production.up.railway.app/ — enter number, pair code/QR, manage with bot password or GitHub.
- **Secondary pairing site (Bot-Hosting):** https://nba-jasper-pairing.apps.bot-hosting.cloud/ - **Bot-Hosting free panel:** free Node.js deployment (256MB, renew every 4 days) — good for testing / a few users.
- **Solare VPS:** a free/cheap VPS (for example Solare, paid with Sun from daily check-ins/redeem codes) fits many more paired users than a free panel. Install Node.js 18+, clone this repo, set env vars, run `npm install && npm run pair`, keep it awake with a process manager (for example `pm2`).
- **PC / Termux / any VPS:** `git clone https://github.com/NBAJASPER/nba-jasper-bot.git && cd nba-jasper-bot && npm install && npm run pair` for the pairing site, or `npm start` for a single bot.
- **GitHub:** fork/star the repo: https://github.com/NBAJASPER/nba-jasper-bot — landing page live at https://nbajasper.github.io/nba-jasper-bot/ (source in [`docs/`](docs/index.html), GitHub Pages from the `/docs` folder).

> ⚠️ Unofficial bot — WhatsApp can ban paired numbers. Test with a spare number first, and only pair on a pairing site you trust.

## 🚀 Easiest way: pairing site (number → code/QR → bot online)

No Session ID, no zip, no setup for users. The owner deploys the pairing server once and shares the link:

1. User opens the pairing page and taps **Deploy Bots**.
2. User enters their WhatsApp number with country code and chooses **Pair code** or **QR code**. No GitHub sign-in is required to pair.
3. User pairs in WhatsApp → Settings → Linked devices → Link a device.
4. The page shows an **8-character bot password** — save it. Manage gate = bot number + password, or optional GitHub sign-in.
5. Done — the bot starts automatically and stays online. Send `.menu`.

The site includes Deploy, Manage Bot, Bot Settings toggles, commands catalogue with search, premium redeem on web, anonymized leaderboard, live real stats (bots paired / reachable servers / available slots / today / month / cumulative), services, tasks/spin (local points), community, API docs, FAQ/changelog, PWA install and theme. Phone numbers are never shown publicly.

### Set up GitHub sign-in (owner, one time)

1. On GitHub go to **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. **Application name:** NBA JASPER BOT · **Homepage URL:** your live pairing site address (your `PUBLIC_URL`)
3. **Authorization callback URL:** `https://your-domain/auth/github/callback` (replace `your-domain` with your real pairing domain; for local testing use `http://localhost:3000/auth/github/callback`).
4. Register the app, copy the **Client ID**, then generate and copy a **Client secret**.
5. Set these environment variables on the server (never commit them):

```bash
GITHUB_CLIENT_ID=your-client-id
GITHUB_CLIENT_SECRET=your-client-secret
SESSION_SECRET=a-long-random-secret-you-make-up
PUBLIC_URL=https://your-domain
```

`PUBLIC_URL` must match the domain in the callback URL, with no trailing slash. GitHub OAuth is **optional for pairing** (direct number pairing is on by default) and is used for dashboard/manage linking. Set `REQUIRE_GITHUB_PAIRING=1` to force GitHub before pairing, or legacy `ALLOW_GUEST_PAIRING=0`.

### Run the pairing server (owner)

```bash
npm install
npm run pair        # uses PORT env, default 3000
```

Environment variables: `PORT`, `MAX_SESSIONS` (default 20; use 5 on 256MB free panels), `ADMIN_TOKEN`, optional GitHub variables, plus multi-server variables below.

Deploy it once on a panel/VPS that stays online (for example a free [Bot-Hosting](https://bot-hosting.net/whatsapp-bot-hosting) Node deployment, renewing the free plan every 4 days), share the link, and users just pair. Paired sessions are stored in `pairing/sessions/<number>/` (gitignored), the number → GitHub username link is kept in `pairing/registry.json` (also gitignored), and sessions auto-resume when the server restarts. A number already paired under one GitHub account cannot be taken over by another account. Each paired user owns their instance (private mode by default, they are the owner of their bot).

**Linked-device identity:** the pairing page detects your device — iPhone/iPad/Mac Safari shows **Safari (Mac)** (`['Mac OS','Safari','17.0']`), Android shows **Chrome (Android)**, desktop Chrome shows **Chrome (Windows)**. The identity is stored per session and reused on reconnect. Server default can be overridden with `BROWSER_OS`, `BROWSER_NAME`, `BROWSER_VERSION`. Existing paired devices keep their old label until re-paired.

**Resources:** every online session uses RAM. A free 256MB panel only fits a few users — use a bigger server for many users and raise `MAX_SESSIONS`.

### Multi-server scaling (coordinator + workers)

Same code runs as one standalone server, or as a cluster. Stats are **real only**: servers = reachable workers (+ local if enabled); unreachable workers are not counted. To reach hundreds of servers, deploy many worker copies (free panels/VPS) — each worker holds `MAX_SESSIONS` bots (for example 700 servers × 5 = 3,500 slots; that capacity exists only if those 700 workers are actually deployed and reachable).

**Coordinator** (public link users open):
```bash
SERVER_ROLE=coordinator
SERVERS=https://worker1.example.com,https://worker2.example.com
WORKER_TOKEN=<long-random-shared-secret>
LOCAL_PAIRING=1        # 1 = coordinator also hosts bots; 0 = pure coordinator
MAX_SESSIONS=5
PUBLIC_URL=https://your-pairing-domain
```
**Each worker** (same repo, `npm run pair`):
```bash
SERVER_ROLE=worker
COORDINATOR_URL=https://your-pairing-domain
PUBLIC_URL=https://worker1.example.com
WORKER_TOKEN=<same-long-random-shared-secret>
MAX_SESSIONS=5
```
Workers auto-register with the coordinator on startup and every 5 minutes (`POST /api/servers/register`, token required), so new panels can join without editing `SERVERS`. The coordinator aggregates `/api/stats`, `/api/leaderboard` and dashboards, locates an existing number on its worker, and routes new pairing to the least-loaded reachable server with a free slot. Settings/redeem/disconnect/re-pair are proxied to the bot's server. Keep `WORKER_TOKEN` private; never commit it.

**Security:** the pairing server operator hosts everyone's sessions, so only pair on a pairing site you trust, and only share your pairing link with people who trust you. Admin endpoints (`GET /admin/sessions`, `DELETE /admin/sessions/:number`) need the `x-admin-token` header; numbers are never listed publicly.

## 🚀 Deploy your own single bot (free)

Anyone can also deploy their own copy:

1. **Fork / download this repo:** https://github.com/NBAJASPER/nba-jasper-bot
2. **Free panel:** create a free Node.js deployment on [Bot-Hosting](https://bot-hosting.net/whatsapp-bot-hosting) (256MB free, renew every 4 days), upload this code or connect GitHub, set environment variables `OWNER_NUMBER`, `PAIRING_NUMBER` (your spare number, country code, digits only), `MODE=private`, then start. The pairing code will appear in the console — enter it in WhatsApp → Linked devices → Link with phone number.
3. **Your PC / Termux / VPS:** follow Setup below (`npm install && npm start`).

Do not pair your number on any third-party "free bot" pairing website you do not trust. Use your own pairing server or deploy your own copy from this repo instead.

## ⚠️ IMPORTANT WARNING — READ FIRST

- This is an **unofficial bot**. It breaks WhatsApp's Terms of Service, and WhatsApp **can ban the number** you pair.
- **Test with a spare number first. Do not pair your main store number (0901 080 9436) until you understand the risk.**
- **Do not pair your number on any "free bot" website** run by someone else. The person who owns that site can control your WhatsApp account.
- The bot's default mode is **private** — only the owner can trigger it. This reduces ban risk. Public mode increases risk.
- Do not use it for spam or broadcasts. The broadcast command is disabled on purpose.
- You run this bot at your own risk.

## What you need

- Node.js 18 or newer (https://nodejs.org)
- One spare WhatsApp number for the pairing test
- Somewhere for the bot to run: your PC, Android phone with Termux, or panel/VPS

## Setup (PC / VPS / panel)

```bash
# 1. Unzip, enter folder
cd nba-jasper-bot

# 2. Copy config example
cp .env.example .env

# 3. Edit .env (BOT_NAME, OWNER_NUMBER, PAIRING_NUMBER)
#    OWNER_NUMBER = your own number with country code, e.g. 2349010809436
#    PAIRING_NUMBER = spare number to pair, e.g. 23480xxxxxxxx
#    Leave PAIRING_NUMBER empty if you want to scan a QR code instead.

# 4. Install + start
npm install
npm start
```

**Pairing code method:** the bot prints a code in the terminal. On the spare phone: WhatsApp → Settings → Linked devices → Link a device → **Link with phone number** → enter the code immediately (it expires quickly).

**QR method:** leave `PAIRING_NUMBER` empty and scan the QR code shown in the terminal: WhatsApp → Linked devices → Link a device → scan.

The session is saved in the `./session` folder. Do not share that folder with anyone — it is your login.

## Setup (Termux for Android)

```bash
pkg update && pkg install nodejs git
# copy/unzip the bot folder into Termux, then:
cd nba-jasper-bot
cp .env.example .env
nano .env        # edit numbers, save
npm install
npm start
```

Keep Termux open / allow background activity, or the bot will sleep when the phone locks.

## Panel / VPS deploy

Upload the zip, set the start command to `npm start`, Node 18+. Add the `.env` values in the panel environment settings if the panel does not allow a .env file. Use pm2 if you have a VPS:

```bash
npm install -g pm2
pm2 start ecosystem.config.cjs --only nba-jasper-bot     # single bot
pm2 start ecosystem.config.cjs --only nba-jasper-pairing # pairing server
pm2 save
pm2 startup   # restart automatically after a server reboot
```

## 🔋 How long does the bot last? Auto-reconnect & staying online

The bot is built to stay online for a long time and to recover by itself:

- **Auto-reconnect:** if the WhatsApp connection drops (network blip, server restart, phone offline), the bot reconnects automatically with exponential backoff + jitter (about 2s, 4s, 8s... capped at 60s), and the delay resets once it is back online. It does **not** reconnect if the device was unlinked (logged out), the account is banned/restricted, or another instance replaced the session — those need a fresh pairing or a different number.
- **Keep-alive + watchdog:** the socket sends a protocol keep-alive ping every 30 seconds, and a watchdog checks every minute and revives a socket that died silently.
- **Sessions persist on disk:** single-bot credentials live in `session/`, pairing-server credentials in `pairing/sessions/<number>/`. Restarting the process resumes the same paired device — no new pairing code, no Session ID. On pairing-server restart, every paired session auto-resumes (staggered, so WhatsApp is not hit by a reconnect storm).
- **Crash safety:** a stray error in one command/session is logged and does not kill the other bots. On a fatal error the process saves state and exits so pm2/systemd can restart it clean; settings and the pairing registry are written atomically, so a crash mid-save cannot wipe them.
- **Memory caps:** anti-delete cache, presence/online tracking, group-metadata cache and rate-limit maps are all capped, so a long-running bot does not grow until the host kills it.
- **Health check:** the pairing server answers `GET /health` with uptime, online/reconnecting/logged-out session counts, capacity and memory — point an uptime monitor at it.

### 🚪 Logout recovery — one-click re-pair, nothing lost

If WhatsApp logs a paired bot out (device unlinked, disconnect code 401), reconnecting can never revive the dead login — a fresh pairing code is required. The bot handles it without losing anything:

- **Status becomes `logged_out`** on the pairing dashboard and in `GET /health` (`loggedOut` count), even after a server restart.
- **Your data is kept:** the GitHub registry link, per-instance settings, premium, member rank/tenure and group settings all survive. Only the dead auth credentials are cleared.
- **Owner is notified:** the dashboard shows a “logged out” notice, and if the server owner sets `LOGOUT_WEBHOOK_URL`, a JSON alert (`event: "bot_logged_out"`, number, GitHub username, time, dashboard link) is POSTed there — point it at a Discord/Slack webhook or your own endpoint.
- **One-click re-pair:** on the dashboard, tap **🔗 Re-pair** next to the logged-out number. A fresh pairing code for the **same number** appears — no re-entering the number, no GitHub sign-in again (you are already signed in). Enter the code in WhatsApp → Linked devices → Link with phone number, and the bot comes back online with everything kept. If the code expires unused, the session simply returns to `logged_out` and you can tap Re-pair again.
- **Single-bot mode (`npm start`):** on logout the bot clears only the dead login in `session/` (your `data/` settings/premium/rank stay), prints clear re-pair instructions, sends the webhook alert if configured, and exits so pm2/systemd restarts it. On restart, if `PAIRING_NUMBER` is set, a fresh pairing code is generated automatically; otherwise scan the QR code.

**How long it actually lasts depends on the hosting, not the code:**

- The host must stay **awake** — a sleeping/scale-to-zero free tier means the bot is offline until something wakes it.
- It needs enough **RAM** — roughly one session fits a small panel; every extra paired user needs more memory (raise `MAX_SESSIONS` only with the RAM to match).
- Free panels/VPS plans must be **renewed**: Bot-Hosting free plans need manual renewal about every 4 days; Solare-style VPS servers consume Sun, so keep claiming daily rewards/redeem codes or the server stops when the balance runs out.
- Use a process manager with **restart-always** so crashes and reboots recover by themselves:

```bash
npm install -g pm2
pm2 start ecosystem.config.cjs --only nba-jasper-pairing
pm2 save && pm2 startup
```

Or with systemd, use `Restart=always` and `RestartSec=5` in the unit file.

⚠️ **Back up your sessions:** `session/` (single bot) and `pairing/sessions/` + `pairing/registry.json` (pairing server) *are* the paired devices. If the disk is wiped, everyone must pair again. Back them up privately, and never share/commit them — anyone with those files controls the WhatsApp account.


## Config (.env)

| Setting | Meaning |
|---|---|
| `BOT_NAME` | Name shown in the menu |
| `OWNER_NAME` | Your name |
| `OWNER_NUMBER` | Your number, country code, no `+` |
| `PREFIX` | Command prefix, default `.` |
| `MODE` | `private` (only owner, safest) / `self` (only bot number) / `public` (everyone, riskier) |
| `PAIRING_NUMBER` | Spare number to pair, or empty for QR |
| `OPENAI_API_KEY` | Optional, makes `.ai` work |

Store prices and accounts are in `config.js` + `lib/store.js` — edit there when prices change.

Pairing debug: `GET /api/logs` with header `x-admin-token: $ADMIN_TOKEN` returns the last pairing/socket events (close codes included). Fresh pairing always clears stale unregistered/logged-out auth creds first, requests one code per socket, and auto-issues a fresh code if the socket drops while you are entering it.

## Commands (403)

Type `.menu` to see everything in one straight list: the Naruto/Itachi anime legends banner image first, then every category and every command in order — no numbering and no reply-with-a-number step, just type the command you want. `.menu2` sends the same full list as text only. The list is sent in a few consecutive messages because WhatsApp limits message length.

- **GENERAL (25):** `.menu .ping .uptime .owner .joke .fact .quote .8ball .weather .jid .pair .script .menu2 .version .mypremium .support .donate .deploy .tutorial .faq .changelog .groupid .botinfo .commandcount .privacy`
- **STORE (21):** `.store .sensitivity .rank .diamonds .data .gear .website .pay .order .cancelorder .myorder .prices .promo .referral .carry1st .jforce .uidcheck .starcalc .datacalc .contact .delivery`
- **GROUP (48):** `.groupinfo .admins .adminbadge .ranktag .settag .deltag .myrank .ranks .topmembers .setjoindate .tagall .hidetag .promote .demote .kick .grouplink .antilink .welcome .antispam .antibadword .antiparentabuse .parentwarns .resetparentwarn .antifight .goodbye .setwelcome .setgoodbye .warn .warnings .resetwarn .groupstats .mute .unmute .setgname .setgdesc .resetlink .antitag .rules .setrules .poll .vote .addmember .setgicon .membercount .tagadmins .online .delmessage .slowmode`
- **FUN (38):** `.truth .dare .compliment .pickup .wyr .nhie .ship .character .meme .pokemon .insult .flirt .shayari .advice .roast .praise .handsome .beautiful .smart .cool .cute .legendcheck .couple .checkme .tod .riddle .readmore .say .echo .husbu .dadjoke .pun .lovecheck .luck .mood .gamertag .caption .hashtag`
- **GAMES (27):** `.rps .quiz .tictactoe .hangman .math .trivia .dice .coinflip .slots .casino .guessnumber .scramble .anagram .memory .minesweeper .connect4 .dino .snake .puzzle .reaction .typingtest .blackjack .roulette .lottery .wheel .higherlower .capitals`
- **ANIMALS (16):** `.cat .dog .fox .panda .bird .koala .raccoon .kangaroo .whale .lion .tiger .elephant .monkey .rabbit .frog .penguin`
- **ANIME (34):** `.waifu .neko .shinobu .megumin .bully .cuddle .cry .hug .awoo .kiss .lick .pat .smug .bonk .yeet .blush .smile .wave .highfive .handhold .nom .bite .glomp .slap .kill .happy .wink .poke .dance .cringe .facepalm .husbando .kitsune .animequote`
- **ECONOMY (21):** `.balance .daily .shop .buy .inventory .work .transfer .leaderboard .profile .weekly .monthly .beg .deposit .withdraw .networth .rob .gamble .mine .fish .hunt .cooldowns`
- **TOOLS (60):** `.qr .calc .translate .sticker .toimg .attp .ttp .logo .fancy .reverse .emojimix .tts .lyrics .define .crypto .password .uuid .base64 .unbase64 .shorten .currency .km2miles .miles2km .kg2lb .lb2kg .c2f .f2c .timecity .date .agecalc .bmi .percentage .discount .loan .tipcalc .binary .unbinary .hex .unhex .morse .unmorse .urlencode .urldecode .jsonformat .md5 .sha256 .synonym .antonym .btcprice .ethprice .ipinfo .screenshot .carbon .textbold .textitalic .textmono .textbubble .textsquare .wordcount .randomcolor`
- **AI (12):** `.ai .imagine .imagine2 .gemini .aiwrite .aisummarize .aitranslate .aicode .aistory .aipoem .aiquote .aiadvice`
- **MEDIA (14):** `.play .tiktok .songsearch .movieinfo .animesearch .mangasearch .wallpaper .imagesearch .ytsearch .news .football .pinterest .tiktokinfo .iginfo`
- **MAKER (19):** `.logoneon .logofire .logoice .logogold .logopurple .brat .qc .wanted .jail .triggered .wasted .circlecrop .blurimg .grayimg .invertimg .sepiaimg .resizeimg .rotateimg .flipimg`
- **AUDIO (10):** `.bass .nightcore .slowed .reverb .echoaudio .robotvoice .chipmunk .deepvoice .fastaudio .reverseaudio`
- **PREMIUM (21):** `.premium .bluetick .receiptwatch .redeem .removebg .toanime .ocr .aipro .setreply .listreply .delreply .schedule .custommenu .save .saved .delsaved .ffcoach .pricealert .premiumsticker .voice .translatevoice`
- **OWNER (29):** `.antidelete .autostatus .autobio .alwaysonline .maintenance .setpp .block .unblock .joingroup .leavegroup .backup .mode .autoread .autotyping .anticall .restart .broadcast .settings .autoreply .premiumlist .addpremium .delpremium .ban .unban .blocklist .stats .setbotname .setprefix .gencode`

Free users get 3 `.imagine` and 3 `.logo` per day; premium is unlimited. Premium-only commands are listed under PREMIUM above. Group admin commands require the bot to be a group admin, and only admins/the owner can use them. Three warnings (`.warn`) removes a member. With `.antiparentabuse on`, anyone who abuses another person's parents is warned automatically (message deleted when the bot is admin); 3 parent-abuse warnings removes the member. Check with `.parentwarns @user`, reset with `.resetparentwarn @user`.

**Anti-fight:** `.antifight on/off/status` (alias `.anticalm`) is ON by default in groups. If members start insulting each other (insults from 2+ members within 2 minutes, or 4+ insult messages in 2 minutes), the bot tags them and asks them to calm down. If insults continue within 5 minutes, the group switches to admin-only messages for 5 minutes, then reopens automatically with an announcement (bot must be a group admin to mute; otherwise it asks for admin). Group admins and the owner are exempt.

**Welcome/goodbye:** ON by default in groups. When a member joins, the bot welcomes them tagging @user with the group name and a rules hint; when a member leaves or is removed, the bot notifies the group tagging @user. Admins can turn them off separately with `.welcome off` / `.goodbye off` (back on with `.welcome on` / `.goodbye on`) and set custom texts with `.setwelcome <text>` / `.setgoodbye <text>` using `@user` and `@group` placeholders.

**Admin badge:** `.adminbadge on/off/status` is ON by default in groups (admin/owner only). When ON, the group creator gets 👑 and other admins get 🛡️ after their tag in bot messages — welcome/goodbye, `.online` list, `.admins`, `.tagadmins`, anti-fight/anti-parent-abuse warnings and `.groupstats` — and the bot account also shows WhatsApp's **native Admin badge next to its name** in the group (the `Admin` pill beside the name) when it is a group admin. `.adminbadge off` hides the native badge and makes bot-message tags plain again; the member label itself is kept either way.

**Member rank:** Members earn a rank from how long they have been in the group — 🌱 Newcomer (0–6 days), ⭐ Member (7–29), 🔥 Regular (30–89), 🎖️ Veteran (90–179), 💎 Elite (180–364), 🏆 Legend (365+). Join dates are recorded when a member joins; for members already in the group, the first message the bot sees is recorded as an estimated first-seen date. Check with `.myrank` or `.rank @user` in a group (plain `.rank` still shows the store Rank Up Deal), see all tiers with `.ranks`, and the longest-serving members with `.topmembers` (alias `.oldestmembers`). Admins can correct a date with `.setjoindate @user YYYY-MM-DD`. Rank emoji also shows in the `.online` list and welcome messages.

**Native member tag (rank/custom, next to your name):** `.ranktag on/off/status` puts your tenure rank as WhatsApp's native member tag next to your name in the group — e.g. `🏆 Legend` or `⭐ Member` beside your name, with the Admin badge too when `.adminbadge` is on and you are a group admin. The label updates automatically when your rank tier changes. `.settag <text>` sets a custom tag instead (max 30 characters) and `.deltag` removes it; these are owner commands. **Important — member tags are self-only on WhatsApp:** an account can only set the tag/badge for *itself*, so the paired bot sets it for its own owner account and **cannot force tags on other members**. Each member must set their own tag in the group, or pair their own bot and use `.ranktag` there. This uses Baileys `updateMemberLabel`; if the installed Baileys version does not support it, the bot says so cleanly and the tag next to the name is left unchanged (bot-message badges/ranks still work).

**Who is online?** In a group, anyone can ask **"who dey online"** (also "who is online", "who's online", "who online" — no prefix needed) or use `.online` (aliases `.whoonline`, `.onlinemembers`, `.onlinecount`), and the bot replies with the members it currently knows are online, plus a separate typing list when someone is typing. This is based on WhatsApp presence updates the bot subscribes to for group members, so it is best-effort: only members whose WhatsApp shows presence can be listed, and if no presence has been seen yet the bot says so and asks you to try again shortly. Replies are rate-limited to once per group every 30 seconds, and the phrase follows the bot mode like a command (private mode = owner only, public mode = everyone).


## ⌨️ Presence: autotyping, always online & blue tick

Owner-only toggles, separately for **group chat (gc)** and **private chat**:

- `.autotyping on/off` — both chat types · `.autotyping gc on/off` — groups only · `.autotyping private on/off` — private only (aliases: `group`, `dm`, `pc`) · `.autotyping status`
- `.alwaysonline on/off` — both · `.alwaysonline gc on/off` · `.alwaysonline private on/off` · `.alwaysonline status`
- `.bluetick on/off` — both · `.bluetick gc on/off` · `.bluetick private on/off` · `.bluetick status` (aliases `.autoreadblue`, `.readreceipts`) — **premium feature**: free users get the premium offer; the owner and premium users can toggle it. When on, incoming messages in that chat type are marked read, so the sender sees blue ticks. When off, the bot does not mark them read.
- `.ghost on/off/status` (alias `.ghostmode`) — **premium feature**: ghost mode turns read receipts/blue ticks off, never shows online (presence unavailable, always-online off) and turns autotyping off; `.ghost off` restores your previous settings. Free users get the premium offer (OPay pricing below).
- `.receiptwatch on/off` · `.receiptwatch status` — **premium feature**: the bot listens for delivered/read receipt events on your sent messages and alerts you privately when a message is delivered or seen, even if you keep your own read receipts off. **Best effort only, not a guaranteed bypass:** WhatsApp may simply not send read events when read receipts are off, so some (or all) read alerts may never arrive.

- `.antidelete on/off` — both · `.antidelete gc on/off` · `.antidelete private on/off` · `.antidelete status` (alias `.antidel`) — **owner feature**: when someone deletes a message for everyone in an enabled chat type, the bot forwards the recovered text and media (pictures, videos, audio/voice notes, stickers and documents) privately to the owner (never back into the group). Only messages received while the bot is online, anti-delete is on for that chat type, and still in the in-memory cache (last 500 messages / 24 hours, media up to 16MB per file) can be recovered; messages sent while the bot was offline, view-once media, and your own deleted messages are not recovered.

Notes: autotyping shows "typing…" before the bot replies in the enabled chat type. WhatsApp "online" presence is global, not per chat, so always-online is best-effort — the bot sends "available" when a message arrives from an enabled chat type and keeps a heartbeat while either toggle is on. Blue tick interacts with the older global `.autoread`: if `.autoread` is ON, everything is marked read regardless of the bluetick toggles; turn `.autoread` off if you only want blue ticks in one chat type.

## 👑 Premium

Premium unlocks outstanding features: unlimited AI images and HD logos, background remover, anime style, OCR, Pro AI, Free Fire coach plans, business keyword auto-replies, scheduled messages, custom menu, saved vault, price alerts, premium stickers, multi-voice TTS and blue-tick read receipts and receipt-watch delivered/read alerts (best effort — WhatsApp may not send read events when read receipts are off, so alerts are not guaranteed).

**Pricing:** ₦1,000 / 30 days · ₦2,500 / 90 days · ₦7,500 lifetime.

**How to buy:**
1. Pay to **OPay 9150984798 (Mubarak Ibrahim)**.
2. Send the payment screenshot to the owner on WhatsApp **0901 080 9436**.
3. The owner sends you a one-time activation code (generated with `.gencode 30`).
4. Activate in the bot with `.redeem NBA-XXXX-XXXX`. Done — premium starts immediately.

Owner tools: `.gencode <days>` (36500 = lifetime), `.addpremium @user <days>`, `.delpremium @user`, `.premiumlist`. Premium expiry is stored in the data file. Background removal uses remove.bg if `REMOVE_BG_API_KEY` is set in `.env`; OCR uses OCR.space (free key works, or set `OCR_SPACE_API_KEY`).

## Safety design

- Default **private mode**, minimal anti-spam rate-limit (1 command / 500ms per person, owner exempt)
- Clean replies: command outputs are sent as-is — no added header, footer, branding, signature or "please wait" processing messages around them (the menu banner/header and premium/order content are the reply itself)
- No view-once bypass, no stalk/doxx, no fake-message commands, no bulk spam
- The calculator uses a safe parser, no `eval()`
- Session, `data/`, `pairing/sessions/` + `.env` are gitignored
- Pairing server: rate limits, 10-minute unpaired expiry, `MAX_SESSIONS` cap, admin-token-only session list

## ⚡ Speed tips

Replies are sent immediately — no artificial typing delay, only a minimal 500ms anti-spam rate limit per sender (owner exempt). Group metadata, menu text, the menu banner and settings are cached in memory; presence/read-receipt updates and anti-delete media downloads run in the background and never block a reply; heavy image tools (`sharp`) load lazily only when used.

For the fastest replies when hosting:

- **Host close to your users** — a server/panel region near Nigeria (low latency) replies noticeably faster than a far-away free region.
- **Give it enough RAM** — every paired session uses memory; a cramped 256MB panel with several sessions will lag and restart. Use a bigger plan as users grow and raise `MAX_SESSIONS` to match.
- **Keep the pairing server awake** — use a host/plan that does not sleep or scale to zero; a sleeping server means slow first replies (or missed messages) while it wakes. On free panels that need manual renewal (e.g. every 4 days), renew before it expires.
- **One session per process at scale** — for many users, run separate processes/containers per session (or shard sessions across servers) so one busy bot cannot slow down everyone else.

## Troubleshooting

- **Bot logged out:** don't delete anything. Pairing server: open your dashboard and tap **🔗 Re-pair** for a fresh code (settings/premium/rank are kept). Single bot: restart it — with `PAIRING_NUMBER` set, a fresh pairing code appears in the console; otherwise scan the QR.
- **Pairing code expired:** restart the bot to get a new code and enter it immediately.
- **Command not responding:** check MODE — in private mode, only OWNER_NUMBER can trigger commands. Check the prefix is `.`
- **Group command failing:** make the bot an admin in the group.

---
Built for NBA JASPER TECH STORE · https://nba-jasper-tech-store.neocities.org/ · TikTok @nba_jasper

## Changelog

### v3.0.0 — 380 Commands Edition
- Expanded from 139 to **380 primary commands** (645 names including aliases) in 15 categories
- Anime reactions (hug, kiss, pat, bonk, dance...), animals, fun checks, 27 games
- 60 tools: currency/unit converters, morse/binary/hex, hashes, screenshot, carbon, text styles
- Maker: 5 logo styles, brat, quote card, wanted/jail/triggered/wasted posters, image effects (blur, grayscale, invert, sepia, circle crop...)
- Audio effects with ffmpeg: bass, nightcore, slowed, reverb, robot, chipmunk and more
- Economy+: weekly/monthly, bank deposit/withdraw, rob, gamble, mine/fish/hunt, cooldowns
- AI writing tools, media search (anime/manga/movie/news/football), store calculators (.starcalc, .datacalc, .uidcheck)
- Group: antitag, rules, polls, slowmode; Owner: maintenance mode, block/unblock, join/leave group, backup
- Menu stays one straight list with no numbers; long list is chunked across messages

### v2.1.0 — Premium Edition
- Premium system: OPay payment (₦1,000/30d, ₦2,500/90d, ₦7,500 lifetime), one-time activation codes (`.gencode` / `.redeem`), free daily limits for `.imagine`/`.logo`, premium unlimited
- Premium features: removebg, toanime, ocr, aipro, ffcoach, custom keyword auto-replies, scheduled messages, custom menu, saved vault, price alerts, premium stickers, multi-voice TTS

### v2.0.0 — Outstanding Edition
- Anime legends banner menu (`.menu` image + `.menu2` text)
- Easy pairing server (`npm run pair`): enter number → pairing code → bot online 24/7, multi-tenant, auto-resume on restart, no Session ID for users
- Guided store order flow (`.order`) with rank/data price calculation
- Store keyword auto-reply, group protection (antispam, antibadword, warnings, custom welcome/goodbye, mute, group settings)
- Economy+ (shop, inventory, work, transfer, leaderboard) and XP/levels/profile
- Real maker tools with sharp (sticker, toimg, attp/ttp, logo), fancy text, TTS, lyrics, dictionary, crypto, password/UUID/base64/shorten
- Free AI images (`.imagine`), more games/fun (hangman, math, wyr, nhie, ship, meme, pokemon)
- Premium system, bot ban list, stats, setbotname/setprefix
- Shared handler for single-bot and pairing-server modes; optional `SESSION_ID` restore for single-bot deploys

### v1.0.0
- First release: 60 commands, 12 categories, store commands, private mode default.
