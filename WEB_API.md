# Kirimrasa Web – API contract

The web version runs inside the same Node server as the WhatsApp gateway (`server.js`).
It is **off unless `APP_PASSWORD` is set**. The owner's existing Render gateway has no
`APP_PASSWORD`, so it keeps behaving exactly as today for the Android app.

When on:
- `GET /` serves `web/index.html` (static files from `wa-gateway/web/`). `/health` stays the uptime ping.
- Everything under `/app/api/*` needs the session cookie, except `POST /app/api/login`. Apps without cookies (Sapa, via Capacitor native HTTP) send `Authorization: Bearer <APP_PASSWORD or API_KEY>` instead (see Auth).
- The Android-app routes (`/api/nodes/...`, WebSocket) take `Authorization: Bearer <API_KEY>`, or the `APP_PASSWORD` so a friend can set up the app with the password they chose. 10 wrong keys per IP per minute lock that IP out for the rest of the minute.

All bodies are JSON unless stated. Errors: `{ "error": "<message>", "code": "<CODE>" }` with a 4xx/5xx status.
Error messages are short English codes; the UI shows its own ID/TR text per `code`.

## Env vars

| Var | Meaning |
|---|---|
| `APP_PASSWORD` | Turns the web UI on; the login password. |
| `API_KEY` | Existing gateway key (Blueprint generates one). Also used as the cookie-signing secret together with APP_PASSWORD. |
| `DATA_DIR` | Where JSON data and uploads live. Default `./data`. (Render free: ephemeral, lost on restart.) |
| `AI_URL` | AI rewrite worker. Default `https://kirimrasa.jaegu108.workers.dev`. |
| `DEFAULT_COUNTRY` | `62` (default) or `90`; prefix for local numbers starting with 0. |

## Auth

- `POST /app/api/login` `{ password }` → `200 { ok: true }` and sets cookie `kr_session` (HttpOnly, SameSite=Lax, Secure when behind https, 30 days, HMAC-signed). Wrong password → `401 { code: "BAD_PASSWORD" }`. More than 5 failed tries per IP per minute → `429 { code: "TOO_MANY_TRIES" }`. Compare in constant time.
- `POST /app/api/logout` → clears cookie.
- Bearer instead of the cookie: every `/app/api/*` route accepts `Authorization: Bearer <APP_PASSWORD or API_KEY>`, compared in constant time. When the header is present it decides alone (a cookie is not looked at). Wrong token → `401 { code: "BAD_TOKEN" }`; it counts toward the same per-IP lockout as wrong passwords (5 a minute, then `429 TOO_MANY_TRIES` even for the right token until the minute is over). No header and no cookie → `401 LOGIN_REQUIRED`.
- `GET /app/api/me` → `{ ok: true, version: "<package version>" }` or `401 { code: "LOGIN_REQUIRED" }`.
- `GET /app/api/update` → `{ available, behind, dashboardUrl }`. Compares `RENDER_GIT_COMMIT` with `main` of `UPDATE_REPO` (default `jaegu504/kirimrasa-web`) via the GitHub compare API, cached 1 hour. `dashboardUrl` opens this service on Render (`RENDER_SERVICE_ID`). Not on Render → `available: false`.

## Accounts (WhatsApp)

Two fixed node ids on this server: `personal` and `business`.

- `GET /app/api/accounts` → `[{ id: "personal"|"business", status: "CONNECTED"|"STANDBY"|"CONNECTING"|"PAIRING"|"DISCONNECTED", phone: "62812..."|null }]`
  STANDBY means linked but the socket is idle-closed (treat as linked in the UI).
- `POST /app/api/accounts/:id/pair` `{ phone }` → `{ code: "ABCD1234" }` (8-char pairing code). Already linked → `409 { code: "ALREADY_CONNECTED" }`.
  Before asking WhatsApp for a code, the server looks for a session already logged in on this server with that phone (for example the Kirimrasa app's `node-personal-01`). If found, the account uses it → `{ linked: true, phone }` (no code), kept in `DATA_DIR/links.json`. `disconnect` on such a borrowed account only removes the link; on the app's own session reached through the personal/business alias it answers `409 { code: "SHARED_SESSION" }` instead of logging the app out.
- `POST /app/api/accounts/:id/check` → `{ ready: bool }` (wakes an idle socket and waits until WhatsApp accepts it; the readiness test).
- `POST /app/api/accounts/:id/disconnect` → `{ ok: true }` (logs out and deletes the session).

## Contacts

Stored in `DATA_DIR/contacts.json`. Contact shape:
`{ id, name, phone, nickname, company, custom1, tags: [string], relationship, context, selected: bool }`

`relationship` ∈ `"" | OLD_FRIEND | NETWORK | PROSPECT` (shown as Kenalan lama / Relasi / Calon pelanggan), `context` free text ≤ 1000 chars. Both default to `""` (older stored contacts get `""` on load).
`phone` is normalised digits with country code (e.g. `628123456789`). Duplicates are merged by phone; an import never overwrites a nickname or tags the user set.

- `GET /app/api/contacts` → `[Contact]` sorted by name.
- `POST /app/api/contacts/import` (body `text/csv` or a vCard `.vcf` file, detected from `BEGIN:VCARD`, ≤ 2 MB) → `{ added, updated, skipped }`.
  Accepts: our own export (`name,phone,nickname,company,custom1,tags` with tags `;`-separated), and Google Contacts CSV (`First Name`/`Last Name` or `Name`, plus `Phone 1 - Value`, `Phone 2 - Value`…; ` ::: ` separates several numbers in one cell, take the first mobile-looking one). Header matching is case-insensitive. New contacts get a nickname guessed from the first word of the name (skip if it looks like a number or title like dr./pak/bu/bapak/ibu/mas/mbak → use the next word).
- `POST /app/api/contacts` `{ name, phone, nickname? }` → `Contact` (manual add).
- `PATCH /app/api/contacts/:id` `{ nickname?, company?, custom1?, tags?, selected?, relationship?, context? }` → `Contact`. `relationship` takes a code or a label (ID/TR, any case) or `""`; anything else → `400 { code: "BAD_RELATIONSHIP" }`.
- `POST /app/api/contacts/select` `{ selected: bool, ids?: [id], tag?: string }` → `{ count }`. No ids and no tag = all contacts.
- `DELETE /app/api/contacts/:id` → `{ ok }`; `DELETE /app/api/contacts` → removes all.
- `GET /app/api/contacts/export` → `text/csv` in our own format: `name, phone, nickname, company, custom1, tags, Konteks, Hubungan` (Hubungan as the Indonesian label). Import reads `Konteks`/`context`/`Bağlam` and `Hubungan`/`relationship`/`İlişki`, accepting codes, Indonesian or Turkish labels.

## Uploads (attachments)

Files in `DATA_DIR/uploads/`.

- `POST /app/api/uploads?name=<file name>` with the raw file as body and its MIME type as `Content-Type`; max 16 MB → `{ id, name, mime, size }`. Too big → `413 { code: "FILE_TOO_LARGE" }`.
- `GET /app/api/uploads/:id` → the file (for previews).
- `DELETE /app/api/uploads/:id` → `{ ok }`.

## AI rewrite

- `POST /app/api/ai/rewrite` `{ message, tone, maxBubbles }` → `{ bubbles: [string] }`.
  `tone` ∈ `friendly | heartfelt | casual | polite | shorter | max_variance`. Server forwards to `AI_URL` (body `{ message, tone, maxBubbles }`), then rejects output that loses a `{Nickname}`/`{Company}`/`{Custom_1}`/`{Konteks}` present in the draft, invents another `{Word}`, or has nested/unbalanced braces → `502 { code: "AI_INVALID" }`. Worker down → `503 { code: "AI_BUSY" }`.

## Settings and draft

`DATA_DIR/settings.json`:

- `GET /app/api/settings` / `PUT /app/api/settings` (partial merge) →
  ```json
  {
    "language": "id",              // "id" | "tr"
    "theme": "system",             // "system" | "light" | "dark"
    "defaultCountry": "62",        // "62" | "90"
    "antiBan": { "preset": "OPTIMAL", "customMinSec": 30, "customMaxSec": 70, "typingSim": true, "pauseMin": 5, "batchSize": 25 },
    "aiTone": "friendly",
    "defaults": { "company": "", "custom1": "" },
    "personalMessages": false,     // "Pesan personal per kontak": context per contact, templates per relationship, review per person
    "trackReplies": true           // record delivery/read receipts, replies and opt-outs of campaign recipients (see Tracking)
  }
  ```
  Presets (seconds between contacts): `CONSERVATIVE` 35–75, `OPTIMAL` 25–65, `TURBO` 15–30, `CUSTOM` customMin–customMax clamped to 10–300 with max ≥ min + 5.
- `GET /app/api/draft` / `PUT /app/api/draft` →
  `{ bubbles: [string] (1–5), attachments: [{ uploadId, name, mime, size, bubbleIndex }], account: "personal"|"business"|"dual", byRelationship: bool, templates: { OLD_FRIEND?, NETWORK?, PROSPECT?: [string] (1–5) } }`
  `templates` are the per-relationship tabs (attachments shared); a contact with no relationship, or whose tab is empty, gets `bubbles` (Umum). The browser picks the tab; the server only stores them.
  `bubbleIndex` 0-based; `-1` = send separately after the last bubble. When a campaign starts, the draft is kept as "last sent" so the composer reopens with it.

## Campaign (server-side queue)

Only one campaign runs at a time. State kept in memory and mirrored to `DATA_DIR/campaign.json` after every change (a restart shows the last state but does not resume sending). When a new campaign starts, the previous one moves to `DATA_DIR/campaigns.json` (newest first, at most 50) so its receipts and replies keep being recorded; read it with `GET /app/api/campaign/:id`.

- `POST /app/api/campaign` `{ bubbles, attachments, account, contactIds?, recipients? }` → `{ id }`.
  `recipients` (from "Tinjau per orang") = `[{ contactId, bubbles: [string] (1–5, ≤ 4096 chars each) }]`, at most 10 000, the final text per person with spintax and variables already resolved. When present it replaces `contactIds`/selection: the queue holds exactly these people in this order and sends this text as is (unknown or repeated ids are dropped). Malformed → `400 { code: "BAD_RECIPIENTS" }`; every text empty and no attachment → `EMPTY_MESSAGE`. This request may be up to 10 MB.
  **Direct recipients** (Sapa banyak; contacts stay on the phone): `recipients: [{ ref, phone, name?, bubbles }]` with no `contactId` on any entry. 1–10 000 entries; `ref` = the caller's id, string 1–100 chars, unique in the request (`400 BAD_REF` / `400 { code: "DUPLICATE_REF", ref }`); `phone` normalized like contacts (`DEFAULT_COUNTRY` for a leading 0, `+`/`00` = international, 8–15 digits), invalid → `400 { code: "INVALID_PHONE", ref }`; `name` ≤ 200 chars (display only); `bubbles` 1–5 strings ≤ 4096 chars, else `400 { code: "BAD_RECIPIENTS", ref }`. Repeated phones are dropped (first wins). The text is sent exactly as given (no spintax or variables). `attachments` (upload ids) and `account` (`personal|business|dual`, with the dual fallback) work as for any campaign. The web draft is left untouched. Example:
  ```json
  { "account": "dual", "attachments": [], "recipients": [{ "ref": "sapa-17", "phone": "0812 3456 789", "name": "Budi", "bubbles": ["Halo Budi, apa kabar?"] }] }
  ```
  `contactIds` omitted = selected contacts, or all contacts when none are selected. Empty text and no attachment → `400 { code: "EMPTY_MESSAGE" }`. No contacts → `400 { code: "NO_CONTACTS" }`. One already running/paused → `409 { code: "CAMPAIGN_RUNNING" }`. No account linked → `400 { code: "NOT_CONNECTED" }`.
- `GET /app/api/campaign` →
  ```jsonc
  {
    "id": "c_...", "title": "Broadcast 26 Okt 14:05",
    "state": "idle|running|paused|cooling|done|stopped",
    "total": 40, "sent": 12, "failed": 1, "skipped": 1,
    "delivered": 11, "read": 9, "replied": 3, "optedOut": 1,
    "createdAt": 1761487000000, "finishedAt": null,   // finishedAt set when done/stopped
    "purged": false,                                 // true after retention: items [] and only the counts kept
    "current": "Budi" ,
    "phase": "waiting|typing|sending|cooldown|null",
    "nextAt": 1761487200000,
    "items": [{
      "id": "i_0", "ref": "sapa-17", "contactId": null, "name": "Budi", "phone": "628123456789",
      "status": "pending|sending|sent|failed|skipped", "error": null, "sentAt": 1761487100000, "account": "personal",
      "deliveredAt": 1761487101000, "readAt": 1761487300000,
      "reply": { "text": "Makasih ya!", "at": 1761487400000 }, "repliedAt": 1761487400000, "optOut": false
    }]
  }
  ```
  `ref` is null and `contactId` set for campaigns built from server contacts. `skipped` = the number has no WhatsApp (`error: "NOT_ON_WHATSAPP"`); it is not retried. Tracking fields are absent until something arrives.
- `GET /app/api/campaign/:id` → the same shape for the current or an earlier kept campaign; unknown id → `404 NO_CAMPAIGN`. Sapa keeps the `id` from `POST` and polls this route.
- `GET /app/api/replies?since=<ms>` → replies with `at > since`, newest first, across all kept campaigns (one per recipient, the latest):
  `[{ "ref": "sapa-17", "phone": "628123456789", "name": "Budi", "campaignId": "c_...", "text": "Makasih ya!", "at": 1761487400000, "optOut": false }]`
- `POST /app/api/campaign/pause`, `/resume`, `/stop` → new state. Pause and stop take effect immediately (cancel the running sleep).
- `POST /app/api/campaign/retry-failed` → requeues failed items and resumes.

### Tracking (receipts, replies, opt-out)

On while `trackReplies` is true (default). Nothing is sent or changed on WhatsApp; the server only listens.
- **Receipts**: the WhatsApp message ids of every sent bubble are kept on the item (not shown in the API). Baileys `messages.update` (status 3 delivered, 4 read, 5 played) and `message-receipt.update` set `deliveredAt` / `readAt` (first time only). People with read receipts turned off never produce `readAt`.
- **Replies**: an incoming 1:1 message (not from us, not a group, status or reaction) from a phone that got a campaign message in the last 14 days, written after that send, sets `reply` (`text` = first 500 chars, empty for media without caption; the latest reply wins) and `repliedAt` on the most recent such item. A reply also fills `deliveredAt`/`readAt` if missing. Chats addressed by LID (`…@lid`) are mapped to the phone with the message key's `remoteJidAlt` (or `senderPn`), else Baileys' LID mapping store; unmappable LIDs are ignored.
- **Opt-out**: `optOut: true` (sticky) when a reply is a stop word on its own — `stop`, `berhenti`, `unsubscribe`, `dur`, `durdur`, `gönderme`, `istemiyorum` — or contains a clear phrase such as `jangan kirim lagi`, `berhenti kirim`, `stop kirim`, `mesaj gönderme`, `artık gönderme`. Case, accents, punctuation and spaces are ignored; words inside normal sentences ("dur bir dakika", "kapan berhenti hujannya?") do not count. The server does not block anyone; the caller decides.
- **Replies can arrive late.** The WhatsApp socket closes after 2 idle minutes so the owner's phone keeps its notifications. While any campaign had a send in the last 48 h (and nothing is sending), the server opens a short catch-up connection per account that sent every 30 minutes (the normal standby wake; it closes again after 2 idle minutes). Offline replies and receipts arrive then, so expect up to ~30 minutes of delay, and none after 48 h without sends until the next campaign or send.
- **Retention**: 7 days after a campaign finishes (`finishedAt`), its names, phones, refs, texts, replies and message ids are deleted; only the counts stay (`purged: true`, `items: []`). Runs at start and every 30 minutes. Replies are only matched while the data still exists.

### Sending rules (mirror the Android `DispatchQueueManager`)

Per contact, in order:
1. Wait a random delay before every contact except the first: average of two uniform draws in the preset range (seconds). Every `batchSize` processed contacts, cool down `pauseMin` minutes (`state: "cooling"`).
2. Render text per contact: spintax `{a|b|c}` picks one option at random; `{Nickname}` → contact nickname, else `Kak` (id) / `efendim` (tr); `{Company}`/`{Custom_1}` → contact value, else `defaults.company`/`defaults.custom1`, else empty. `{Konteks}` → contact context, else empty. A reviewed campaign (`recipients`) skips this step: its text was rendered and locked in the browser.
3. Steps: each bubble is one step; attachments placed on bubble i go with that step (bubble text becomes the caption of the first attachment, further attachments of that bubble follow without caption); attachments with `bubbleIndex` past the last bubble or `-1` are sent alone after the last bubble. Empty bubbles are skipped.
4. If `typingSim`, send "composing" presence before each step and wait 3–6 s between steps of the same contact (also before the first step: 3–6 s typing).
5. Account: `personal`/`business` as chosen; `dual` alternates per contact and falls back to the other account when the chosen one is not linked.
6. Any step failing marks the item `failed` with the error; sending continues with the next contact.
7. Skip contacts with no valid phone (mark failed `INVALID_PHONE`).

## Implementation notes (server as built)

Details the contract above left open, decided in `webapp.js` / `lib/*.js`:

- **Extra error codes**: `INVALID_PHONE` (pair, manual add), `UNKNOWN_ACCOUNT` (404, id not `personal`/`business`), `PAIR_FAILED` (500), `UPLOAD_MISSING` (400, campaign start with an attachment whose upload is gone), `EMPTY_FILE` (400, empty import/upload body), `NO_CAMPAIGN` (404, pause/resume/stop/retry with no campaign), `NOT_FOUND` (404, unknown contact/upload/route), `BAD_JSON` (400), `BODY_TOO_LARGE` (413, JSON bodies are capped at 256 KB, 10 MB for `POST /campaign`), `SERVER_ERROR` (500), `BAD_TOKEN` (401, wrong Bearer token), `BAD_REF` / `DUPLICATE_REF` (400, direct recipients).
- **Login limit**: after 5 wrong passwords from one IP within a minute, every login from that IP gets 429 (even the right password) until the minute passes.
- **Account status**: `PAIRING` = a socket is open for this id but not registered yet (pairing code requested). `phone` falls back to the number in the saved credentials when the socket is idle.
- **Phones**: `00` international prefix is stripped like `+`; more than 15 digits is rejected too.
- **Import**: `skipped` = rows without a valid phone **plus** rows that matched an existing contact and changed nothing. An existing contact only gets blanks filled (name when it was just the phone, nickname, company, custom1, context, relationship) and new tags added. Also accepted: a `;`-separated file (detected from the header line), Google `Nickname` and `Organization Name` (→ `company`), and some header aliases (`nama`, `telepon`, `mobile`, `whatsapp`, …). Mobile-looking = label contains Mobile/Cell/Ponsel/HP/Cep, or the number starts with `628`/`905`.
- **Manual add** with a phone that already exists merges (fills a blank nickname/name) and returns the existing contact with 200.
- **Export** starts with a UTF-8 BOM so Excel shows non-ASCII names correctly.
- **Uploads** are served with `Content-Security-Policy: sandbox` and `nosniff`; anything not image/video/audio/PDF is sent as `attachment`.
- **Campaign controls** are no-ops (they just return the current state) when they don't apply: pause only while `running`/`cooling`, resume only while `paused`, stop only while active. `retry-failed` on a `done`/`stopped` campaign starts sending again.
- **Bubble pause**: the 3–6 s wait between two steps of one contact happens even with `typingSim` off (as in the Android app); `typingSim` adds the "typing…" presence and the 3–6 s before the first step.
- **Stop mid-contact**: a contact with nothing sent yet goes back to `pending`; one with some steps already sent is marked `failed` with `STOPPED`.
- **Item errors**: `INVALID_PHONE`, `EMPTY_MESSAGE` (text rendered empty and no file), `UPLOAD_MISSING`, `NOT_CONNECTED`, or the WhatsApp error message, `NOT_ON_WHATSAPP` (the number has no WhatsApp account; item status `skipped`, its other bubbles are skipped, it does not count as a failure and the next contact starts without the random wait), `FORBIDDEN` / `REPLACED` (WhatsApp refused the account, or it is open on another server).
- **Auto-pause**: the campaign pauses itself (`state: "paused"`, `pauseReason`) after 5 failed contacts in a row (`FAILURES`), on `FORBIDDEN` or `REPLACED`, and once per WhatsApp "can't start new chats" restriction (`RESTRICTED`, with `restrictedUntil` in ms). `resume` clears `pauseReason`.
- **Audio attachments** can't carry a caption on WhatsApp, so the bubble text is sent as a text message right before the audio.
- **Anti-ban settings** are read live each round (like the app), so a change applies to the next delay.
- **Campaign title** uses the settings language (`26 Okt` / `26 Eki`) and the time zone from `TZ`, else Asia/Jakarta (62) or Europe/Istanbul (90).
- **AI request** to the worker also carries `prompt` (= message) and `language` (`ID`/`TR`), like the app.
