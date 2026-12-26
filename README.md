# 💸 Pocket Ledger Bot

[![Telegram](https://img.shields.io/badge/Telegram-@pocket__spendbot-26A5E4?logo=telegram&logoColor=white)](https://t.me/pocket_spendbot)

A zero-cost, serverless Telegram expense and receipt logger built on **Google Apps Script**, **Cloudflare Workers**, **Google Sheets**, **Google Drive**, and **Gemini Flash**. It turns everyday chat messages and receipt photos into structured records behind a private, multi-tenant ledger where every Telegram user accesses only their own rows and Drive folder.

---

## ✨ Key Features

- **Dual Text Expense Parsing (Regex Fast Path + Gemini AI)**
  - Plain `<amount> <note>` messages (e.g., `4500 iced americano`, `12,000 lunch with team`) take an instant regex fast path with zero AI calls and log as `Uncategorized`.
  - Natural sentences, currency shorthand (`18.5k coffee`, `2만원 점심`, `5천원 커피`, `18,500 won taxi`), and multilingual input (**EN / KR / UZ / RU**) fall back to **Gemini Flash Structured Outputs** (`extractExpenseWithGemini`), which normalizes the amount, summarizes the note to 2–5 words (capped at 120 characters), selects a category (`Food`, `Transport`, `Bills`, `Shopping`, `Other`), and rejects casual chat / non-expenses without writing a row.
- **Receipt Photo Archiving & Zero-Caption OCR**
  - Every photo is archived at **full resolution** inside a per-user Google Drive subfolder (`<DRIVE_FOLDER_ID>/<userId>/`).
  - When no numeric caption is given and `GEMINI_API_KEY` is configured, Gemini Flash OCR extracts the final amount paid (합계 / 결제금액 / 총액 / Total — ignoring subtotals, discounts, cash tendered, change, and card numbers), a concise merchant/item description, and a suggested category.
  - **3 MB OCR size guard (`OCR_MAX_INLINE_BYTES`):** images larger than 3 MB are OCR'd from the second-largest Telegram photo size while Drive still archives the full-resolution original. Without `GEMINI_API_KEY`, receipts are still archived with amount `0` and category `Uncategorized`.
- **3-Layer Button UX**
  1. **Persistent bottom menu keyboard** (`📊 Summary`, `📋 Report`, `📄 Export PDF`, `❓ Help`) routed before commands, regex parsing, and Gemini so button taps never trigger AI calls.
  2. **Inline category picker & 2-step Delete undo:** tap any category button to save or override an AI auto-category (cleanly stripping stale `Auto-Category:` / `Receipt OCR Category:` lines and tap prompts while preserving the Drive hyperlink). A separate bottom row (`🗑 Delete`) opens a 2-step confirmation (`✅ Yes, Delete` / `↩️ Cancel`) that remains available even after categorizing, verifies row ownership, removes the Sheet row under `LockService`, and moves any linked Drive receipt to Trash (30-day recovery).
  3. **Inline summary & report navigation:** `/summary` includes previous/next month buttons (`⬅️ YYYY-MM` / `YYYY-MM ➡️`, hiding the forward button on the current month) plus `📋 Items` and `📄 PDF`; itemized `/report` responses include `📄 Export PDF`, `📊 Summary`, and `🗂 All-Time PDF` (or `📄 All-Time PDF` and `📊 This Month` for all-time views).
- **Adaptive `/report` (Chat + PDF Statement)**
  - Sends a clean itemized list in chat for up to 15 items (`REPORT_CHAT_LIMIT`) and automatically renders an HTML-to-PDF statement (`PocketLedger_<period>.pdf`) when a period exceeds 15 items or when PDF export is requested explicitly.
- **Reliability, Security & Multi-Tenancy**
  - **Cloudflare Worker edge relay (`worker.js`):** immediately returns HTTP `200 OK` to Telegram and forwards the update to Apps Script via `ctx.waitUntil(fetch(..., { redirect: "follow" }))`, avoiding GAS 302 webhook retries.
  - **Idempotency guard:** `CacheService` deduplicates Telegram `update_id` values for 10 minutes.
  - **Concurrency safety:** `deleteExpenseRow` guards Sheet deletion with `LockService.getScriptLock()` (reusing an outer lock if already held).
  - **Strict isolation:** every summary, report, category update, and delete filters on the sender's Telegram `User ID`.
  - **3-model Gemini fallback chain:** tries `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → `gemini-3.8-flash` in order, sending the API key only in the `x-goog-api-key` header (never in the URL). Retries on `429`, `404`, and `5xx`; stops immediately on `400`/`401`/`403`.
- **Admin Utilities (Allow-List Only)**
  - `/stats`: single-pass subscriber, activity (`today` / `7d` / `30d`), dormant (`30d+`), transaction volume, and receipt count snapshot (non-admins receive access denied).
  - `/broadcast`: stealth announcement command supporting direct text (`/broadcast <text>`) or replying to any message/photo (`copyMessage`). Non-admins are silently ignored.

---

## 🏗️ System Architecture

```text
┌──────────────┐     HTTPS POST      ┌──────────────────────────┐
│   Telegram   │ ──────────────────► │    Cloudflare Worker     │
│  User Client │ ◄────────────────── │   Edge Relay (worker.js) │
└──────────────┘   200 OK (instant)  └────────────┬─────────────┘
                                                  │ ctx.waitUntil(fetch)
                                                  │ redirect: follow
                                                  ▼
                                   ┌──────────────────────────────┐
                                   │      Google Apps Script      │
                                   │    Code.gs  +  gemini.gs     │
                                   │  (doPost / Cache / Lock)     │
                                   └───────┬──────────────┬───────┘
                                           │              │
                     ┌─────────────────────┤              └─────────────────────┐
                     ▼                     ▼                                    ▼
      ┌───────────────────────┐ ┌─────────────────────┐          ┌─────────────────────────┐
      │     Google Sheets     │ │    Google Drive     │          │    Gemini Flash API     │
      │  (Expenses tab, DB)   │ │  /<root>/<userId>/  │          │  (Structured JSON OCR)  │
      └───────────────────────┘ └─────────────────────┘          └─────────────────────────┘
```

---

## 📁 Repository Structure

```text
.
├── Code.gs      # Telegram router, bottom/inline keyboards, Sheets CRUD, Drive archiving, PDF export, admin tools
├── gemini.gs    # Gemini Flash client (3-model fallback chain, JSON schema, text parsing & receipt OCR)
├── worker.js    # Cloudflare Worker edge relay (instant 200 OK ACK, async GAS forwarding)
└── README.md    # Project overview, schema, and self-hosting guide
```

---

## 🗄️ Database Schema (`Expenses` Tab)

| Column | Header | Type / Format | Notes |
| --- | --- | --- | --- |
| **A** | `Entry ID` | 8-char uppercase UUID prefix | Unique identifier used in inline callbacks |
| **B** | `User ID` | String (Telegram numeric ID) | Multi-tenant isolation key |
| **C** | `Timestamp` | `yyyy-MM-dd HH:mm:ss` | Formatted in Apps Script timezone |
| **D** | `Amount` | Number | Parsed total (`0` if receipt OCR is unavailable) |
| **E** | `Category` | String | `Food`, `Transport`, `Bills`, `Shopping`, `Other`, or `Uncategorized` |
| **F** | `Description` | String | User note or AI 2–5 word summary (max 120 chars) |
| **G** | `Receipt URL` | URL string or `"-"` | Shareable Google Drive link when a photo is attached |

---

## 🕹️ Commands, Buttons & Examples

### Bottom Menu Keyboard

| Button | Action |
| --- | --- |
| `📊 Summary` | Opens current month category summary with inline month navigation |
| `📋 Report` | Opens current month itemized report (or PDF if >15 items) |
| `📄 Export PDF` | Generates and sends the current month PDF statement |
| `❓ Help` | Shows the quick-start guide and custom-month command examples |

### Slash Commands

| Command | Description |
| --- | --- |
| `/start` | Concise welcome message, examples, privacy note, and persistent bottom menu |
| `/help` | Quick guide covering text/AI/photo logging, Delete, bottom buttons, and custom months |
| `/summary` · `/summary YYYY-MM` | Monthly category totals with percentage breakdown and inline nav (`⬅️`, `➡️`, `📋 Items`, `📄 PDF`) |
| `/report` · `/report YYYY-MM` | Itemized list (auto-PDF if >15 entries) with inline actions (`📄 Export PDF`, `📊 Summary`, `🗂 All-Time PDF`) |
| `/report pdf` · `/report YYYY-MM pdf` | Forces an itemized PDF statement download |
| `/report all` | All-time history report or PDF statement |
| `/stats` | Admin-only usage snapshot |
| `/broadcast` | Stealth admin announcement (text or reply-copy) |

### Logging Examples

| You Send | Result |
| --- | --- |
| `4500 iced americano` | Instant regex fast path — logged as `Uncategorized`, 0 AI calls |
| `12,000 lunch with team` | Instant regex fast path — logged as `Uncategorized`, 0 AI calls |
| `paid 18,500 won for a taxi home` | Gemini Flash extracts amount, note, and category (`Transport`) |
| `18.5k coffee`, `2만원 점심`, `5천원 커피` | Gemini normalizes currency shorthand and pre-fills category |
| Receipt photo *(no caption)* | Archives full-res photo to Drive; Gemini OCR reads final total + merchant + category |
| Receipt photo + `45000 groceries` | Archives full-res photo to Drive; regex fast path logs amount with no OCR call |
| `hello how are you` | Gemini marks `isExpense: false` — replies with format hint, logs nothing |

---

## 🚀 Setup & Self-Hosting Guide

1. **Create the Google Sheet & Drive folder**
   - Create a Google Sheet with a tab named `Expenses` and header row:
     `Entry ID | User ID | Timestamp | Amount | Category | Description | Receipt URL`
   - Create a root Google Drive folder for archived receipts.
2. **Add Apps Script files & Script Properties**
   - Paste `Code.gs` and `gemini.gs` into a new Google Apps Script project.
   - In **Project Settings → Script properties**, configure:

   | Property | Required | Purpose |
   | --- | --- | --- |
   | `BOT_TOKEN` | Yes | Telegram bot token from `@BotFather` |
   | `SPREADSHEET_ID` | Yes | Google Sheet ID from the URL |
   | `DRIVE_FOLDER_ID` | Yes | Root Google Drive folder ID for receipts |
   | `WEB_APP_URL` | Yes | Public webhook URL Telegram should POST to (your Cloudflare Worker URL) |
   | `GEMINI_API_KEY` | Optional | Enables v1.1 natural-language parsing & zero-caption receipt OCR (falls back to regex-only when unset) |
   | `ADMIN_ID` | Optional | Single Telegram user ID for `/stats` and `/broadcast` |
   | `ADMIN_USER_IDS` | Optional | Comma-separated allow-list of admin Telegram user IDs (merged with `ADMIN_ID`) |
   | `WEBHOOK_SECRET` | Recommended | Shared secret for webhook authentication. When set, `doPost` rejects any POST whose URL lacks `?s=<secret>` — set the same value as a Worker variable/secret so the relay appends it |

   > **Tip & Privacy Note:** Create `GEMINI_API_KEY` in a **separate Google AI Studio Free Tier project** so usage stays isolated from other projects' quotas. Receipt images are sent to Gemini when OCR runs — avoid uploading photos of bank cards, IDs, or other sensitive documents.

3. **Authorize & deploy Google Apps Script**
   - Run `authorizeServices()` once from the Apps Script editor to grant Sheets and Drive permissions.
   - Deploy via **Deploy → New deployment → Web app** (*Execute as: Me*, *Who has access: Anyone*) and copy the `/exec` URL.
4. **Deploy the Cloudflare Worker relay**
   - Paste `worker.js` into a Cloudflare Worker and replace the `GAS_WEB_APP_URL` placeholder with your Apps Script `/exec` URL.
   - Set `WEB_APP_URL` in Script Properties to your deployed Worker URL.
   - Set a random `WEBHOOK_SECRET` on the Worker (Settings → Variables) **and** the same value in Script Properties, then redeploy the Worker. Forged POSTs without the secret are then rejected.
5. **Register the Telegram webhook**
   - Run `registerWebhook()` once from the Apps Script editor to bind Telegram to `WEB_APP_URL` (`drop_pending_updates=true`); it appends `?s=<WEBHOOK_SECRET>` automatically when the secret is configured.

---

## 🗺️ Roadmap

- [x] **v1.0:** Multi-tenant Google Apps Script webhook, Cloudflare Worker relay (`worker.js`), regex expense parser, inline category keyboards, Drive receipt archiving, `/summary`, adaptive `/report` + HTML-to-PDF export, and admin `/stats` + stealth `/broadcast`.
- [x] **v1.1:** Gemini Flash natural-language parsing & zero-caption receipt OCR (`gemini.gs`, 3-model fallback, >3 MB OCR size guard), persistent bottom menu keyboard, inline `/summary` & `/report` navigation, clean AI header override handling, and 2-step `🗑 Delete` undo with Drive Trash cleanup.
- [ ] **Planned:** Voice-note expense logging (audio transcription → structured entry).
- [ ] **Planned:** Quick edit, `/recent`, and `/budget` quality-of-life upgrades.
- [ ] **v2.0 (Planned):** Interactive Telegram Mini App spending dashboard.
