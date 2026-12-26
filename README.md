# 💸 Pocket Ledger Bot — Serverless Telegram Expense & Receipt Logger

[![Telegram](https://img.shields.io/badge/Telegram-@pocket__spendbot-26A5E4?logo=telegram&logoColor=white)](https://t.me/pocket_spendbot)

A zero-cost, serverless Telegram bot built on **Google Apps Script** that turns everyday chat messages and receipt photos into structured financial records inside **Google Sheets** and **Google Drive**.

Designed with a **multi-tenant headless architecture**, Google Sheets remains strictly private behind the backend while each Telegram user interacts exclusively with their own isolated spending data.

---

## ✨ Key Features

- **Natural Text Expense Logging:** Send messages like `12000 lunch with team` to automatically parse amounts, generate an 8-character UUID `Entry ID`, and log timestamped entries.
- **AI Natural-Language Parsing (v1.1):** Plain `number + note` messages (and captions) take an instant regex fast path with zero AI calls. Anything else — e.g. `paid 18,500 won for a taxi home`, `18.5k coffee`, `2만원 점심` — is sent to **Gemini Flash** (structured JSON output), which normalizes currency shorthand, picks one of the five ledger categories, and pre-fills it (tap any button to override). Greetings and non-expenses are rejected without writing a row.
- **One-Tap Inline Categorization & Delete:** Interactive Telegram inline keyboards (`🍔 Food`, `🚕 Transport`, `🧾 Bills`, `🛍️ Shopping`, `📦 Other`) update records via `callback_query` events with row-ownership verification. A separate **🗑 Delete** row uses a 2-step confirmation (`✅ Yes, Delete` / `↩️ Cancel`) to remove mistakes from your ledger and move any attached Drive receipt to Trash (30-day recovery), staying available even after you categorize an entry.
- **Persistent Bottom Menu & Inline Navigation:** A persistent reply keyboard (`📊 Summary`, `📋 Report`, `📄 Export PDF`, `❓ Help`) sits at the bottom of the chat for one-tap access. Summary messages include inline month navigation (`⬅️` / `➡️`), `Items`, and `PDF` buttons; itemized report messages include `Export PDF`, `Summary`, and `All-Time PDF` buttons.
- **Receipt Photo Archiving:** Send receipt photos (with or without captions) to automatically download the highest-resolution image, archive it inside a user-isolated Google Drive folder, and store the shareable link.
- **Zero-Caption Receipt OCR (v1.1):** Just send the receipt photo — no caption required. Gemini Flash reads the image and extracts the final amount paid (합계 / 결제금액 / 총액 / Total — never subtotals, discounts, cash tendered, change, or card numbers), a short merchant summary, and a suggested category. The full-resolution image is still archived to Drive; images larger than 3 MB are OCR'd from the next-smaller Telegram size to stay within Apps Script limits. Without `GEMINI_API_KEY`, photos keep the v1.0 behavior (archived with amount 0 and no category).
- **Isolated Monthly Analytics (`/summary`):** Aggregates monthly spending totals, transaction counts, and percentage breakdowns by category strictly filtered by the sender's Telegram `User ID`.
- **Adaptive Itemized Reports (`/report`):** Returns an itemized list in chat and automatically switches to an itemized **PDF statement** once a period exceeds 15 entries — or on demand with `/report pdf`.
- **Admin-Only Bot Stats (`/stats`):** A single-pass usage snapshot for the bot admin — subscribers, new users, active users today / 7d / 30d, dormant users, transaction volume, and receipts archived — computed directly from the existing ledger.
- **Stealth Admin Broadcast (`/broadcast`):** Announces news to every known user in one pass — either as `/broadcast <text>` or by replying to any message or photo. Non-admins are silently ignored, delivery progress is reported live, and blocked chats are counted instead of aborting the run.
- **Webhook Idempotency Guard:** Uses Apps Script `CacheService` to deduplicate Telegram `update_id` retries and prevent duplicate ledger entries.

---

## 🕹️ Commands

| Command | What it does |
| --- | --- |
| `/start` | Personalized onboarding + quick examples |
| `/help` | Command and input-format reference |
| `/summary` · `/summary YYYY-MM` | Category totals + percentage breakdown for the month |
| `/report` · `/report YYYY-MM` | Itemized list; auto-PDF when the period has >15 entries |
| `/report pdf` | Force the itemized PDF statement |
| `/report all` | Full history as a PDF statement |
| `/stats` | Admin-only subscriber & activity snapshot |
| `/broadcast` | Admin-only announcement to every user — text or reply-copy |

Any plain text starting with a number is logged as an expense; any photo is archived as a receipt (caption optional, and it is parsed as a note/amount when present).

### AI parsing & OCR (v1.1)

| You send | What happens |
| --- | --- |
| `4500 iced americano` / `18,500 taxi home` | Regex fast path — logged instantly, no AI call, category `Uncategorized` |
| `paid 18,500 won for a taxi home` | Gemini Flash parses amount, description, and category (`🚖 Transport`) |
| `18.5k coffee`, `2만원 점심`, `5천원 커피` | Gemini normalizes currency shorthand (won/krw/usd/eur/uzs, k/m, 만/천/원) |
| Receipt photo with **no caption** | Gemini OCR extracts the total + merchant + category |
| Receipt photo + `45000 groceries` | Regex fast path for the amount; no OCR |
| `hello how are you` | Gemini marks it non-expense — the bot replies with the format hint and logs nothing |

AI-suggested categories are written straight to the ledger (`Auto-Category:` / `Receipt OCR Category:` in the reply) and the inline keyboard stays available: tapping a category overrides the AI suggestion and refreshes the message. `extractExpenseWithGemini` tries the models in `GEMINI_MODELS` in order, falls through on 429 / 404 / 5xx, and stops immediately on auth errors (400/401/403). The API key is sent only in the `x-goog-api-key` header — never in the URL.

---

## 🏗️ System Architecture

```text
┌──────────────┐   HTTPS POST (Webhook)   ┌───────────────────────────┐
│   Telegram   │ ───────────────────────► │    Google Apps Script     │
│  User Client │ ◄─────────────────────── │      (doPost Router)      │
└──────────────┘   HTML Reply / Keyboards └─────────────┬─────────────┘
                                                        │
                              ┌─────────────────────────┴─────────────────────────┐
                              ▼                                                   ▼
               ┌─────────────────────────────┐                     ┌─────────────────────────────┐
               │        Google Sheets        │                     │        Google Drive         │
               │  (Private Headless Ledger)  │                     │  /Telegram_Receipts/<uid>/  │
               └─────────────────────────────┘                     └─────────────────────────────┘
```

Telegram retries webhooks and GAS answers redirects slowly, so `worker.js` sits in front of the deployment as a **Cloudflare Worker edge relay**: it ACKs Telegram immediately and forwards the update to GAS out of band.

```text
┌──────────────────────────┐   202 OK (instant)   ┌───────────┐
│ Cloudflare Worker relay  │ ───────────────────► │ Telegram  │
│      (worker.js)         │                      └───────────┘
└────────────┬─────────────┘
             │ waitUntil(fetch) → redirect: follow
             ▼
   Google Apps Script doPost
```

---

## 📁 Project Structure

```text
.
├── Code.gs      # Telegram router, Sheets CRUD, Drive archiving, /summary, /report + PDF, admin /stats & /broadcast
├── gemini.gs    # Gemini Flash structured-output extraction (v1.1: natural-language parsing + receipt OCR)
├── worker.js    # Cloudflare Worker edge relay (bypasses GAS 302 webhook timeouts)
├── .gitignore   # Keeps local Apps Script config / credentials out of the repo
└── README.md    # Architecture documentation and self-hosting guide
```

---

## 🚀 Self-Hosting Quick Start

1. **Create the backend:** add an `Expenses` tab to a Google Sheet with the header row `Entry ID | User ID | Timestamp | Amount | Category | Description | Receipt URL`, and a Drive folder for receipts.
2. **Set script properties** in Apps Script → **Project Settings** → **Script properties**:

   | Property | Purpose |
   | --- | --- |
   | `BOT_TOKEN` | Telegram token from BotFather |
   | `SPREADSHEET_ID` | ID from the Sheet URL |
   | `DRIVE_FOLDER_ID` | ID from the receipts folder URL |
   | `WEB_APP_URL` | Endpoint Telegram should POST to (the Worker URL when relaying) |
   | `ADMIN_ID` / `ADMIN_USER_IDS` | Optional admin allow-list |
   | `GEMINI_API_KEY` | Optional v1.1 AI key — natural-language parsing & zero-caption receipt OCR. Leave empty and the bot falls back to the regex-only flow. |

   To enable AI: create a free API key at [Google AI Studio](https://aistudio.google.com/apikey) in a **separate Google AI Studio project** (keeps AI usage off your other projects' quotas), paste it into `GEMINI_API_KEY`, and save. The key never enters the repo — it lives only in Script Properties.

   > ⚠️ Receipt images are sent to Gemini for OCR. Avoid sending photos of bank cards, ID documents, or other sensitive personal information.

3. **Deploy the Web App:** *Deploy → New deployment → Web app*, execute as yourself, access “Anyone”, and copy the `/exec` URL.
4. **Add the relay (recommended):** deploy `worker.js` as a Cloudflare Worker with `GAS_WEB_APP_URL` set to that `/exec` URL, then point `WEB_APP_URL` at the Worker.
5. **Wire Telegram:** run `registerWebhook()` once from the Apps Script editor — it calls `setWebhook` with `WEB_APP_URL`.

---

## 🔐 Admin Tools (`/stats` & `/broadcast`)

Both commands are restricted to the Telegram user IDs in the `ADMIN_ID` and/or `ADMIN_USER_IDS` script properties. The two properties are merged into one allow-list (comma-separated, whitespace-tolerant), so you can keep a single ID in `ADMIN_ID` and a longer list in `ADMIN_USER_IDS`.

**Configure it once:**

1. Open the Apps Script project → **Project Settings** → **Script properties**.
2. Add `ADMIN_ID` with your numeric Telegram ID, and/or `ADMIN_USER_IDS` with a comma-separated list, e.g. `123456789` or `123456789,987654321`.
3. Save — the properties are read on every request, so changing the admin list does not require another code deployment.

> **Don't know your ID?** Send `/broadcast` while neither property is set — the bot replies with your Telegram ID and where to paste it.

### `/stats` — usage snapshot

`/stats` is read-only. Everyone who is not on the allow-list receives an access-denied reply.

**What it reports** (intentionally simple, all derived from the existing `Expenses` sheet):

| Metric | Definition |
| --- | --- |
| Subscribers | Unique Telegram IDs with at least one logged expense |
| New (last 7d) | Subscribers whose first logged expense falls within the last 7 days |
| Dormant (30d+) | Subscribers with no expense in the last 30 days |
| Active today / 7d / 30d | Unique users with at least one expense in that window |
| Transactions / Logged (all-time) | Total entry count and total amount recorded |
| This month | Entry count and amount for the current month |
| Receipts archived | Entries with a stored Drive receipt link |

The report is built in one pass over the sheet, so it stays cheap as the ledger grows.

### `/broadcast` — announcements to every user

- **Text mode:** `/broadcast Service update: PDF export is now faster.`
- **Reply mode:** reply to any message or photo with `/broadcast`. The bot uses Telegram's `copyMessage`, so the original content — media included — is forwarded as-is.
- **Stealth by design:** non-admins are silently ignored, with no reply and no hint that the command exists.
- **Live delivery report:** a status message is edited from “Broadcasting to N users…” to a delivered / failed summary.
- **Pacing:** recipients are spaced with a short `Utilities.sleep`, and blocked or deleted chats are counted rather than aborting the run.
- **Audience:** every unique numeric user ID already present in the `Expenses` sheet.

---

## 🗺️ Roadmap

- [x] **v1.0:** Multi-user webhook architecture, Cloudflare edge relay, text expense parser, inline category keyboards, Drive receipt archiving, and `/summary` monthly reports.
- [x] **v1.0.1:** Adaptive `/report` command — itemized chat list with automatic PDF statement export and `all`-time history mode.
- [x] **v1.0.2:** Streamlined `/start` welcome and `/help` command guide.
- [x] **v1.1:** Gemini Flash natural-language expense parsing and zero-caption receipt OCR — `gemini.gs` wired into `handleTextExpense` / `handlePhotoExpense` with a regex fast path, model fallback, server-side category validation, stale AI-line cleanup on category override, persistent bottom menu + inline navigation buttons, and 2-step `🗑 Delete` button with Drive Trash cleanup.
- [x] **v1.2:** Admin-only `/stats` command with subscriber, activity, and volume metrics.
- [ ] **v2.0 (Planned):** Interactive Telegram Mini App spending dashboard.
