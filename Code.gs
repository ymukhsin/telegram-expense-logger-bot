/**
 * Pocket Ledger Bot
 * Zero-cost, serverless Telegram Expense & Receipt Logger built on Google Apps Script.
 * Architecture: Multi-user isolation with Google Sheets as a private headless DB
 * and Google Drive for per-user receipt photo archiving.
 */

const SHEET_NAME = "Expenses";
const REPORT_CHAT_LIMIT = 15;
// Receipts above this size are OCR'd from the second-largest Telegram size;
// Drive still archives the full-resolution original.
const OCR_MAX_INLINE_BYTES = 3 * 1024 * 1024;
const CATEGORIES = [
  ["🍔 Food", "Food"],
  ["🚕 Transport", "Transport"],
  ["🧾 Bills", "Bills"],
  ["🛍️ Shopping", "Shopping"],
  ["📦 Other", "Other"]
];

function getConfig() {
  const props = PropertiesService.getScriptProperties();
  return {
    BOT_TOKEN: props.getProperty("BOT_TOKEN"),
    SPREADSHEET_ID: props.getProperty("SPREADSHEET_ID"),
    DRIVE_FOLDER_ID: props.getProperty("DRIVE_FOLDER_ID"),
    WEB_APP_URL: props.getProperty("WEB_APP_URL"),
    ADMIN_ID: (props.getProperty("ADMIN_ID") || "").trim(),
    ADMIN_USER_IDS: (props.getProperty("ADMIN_USER_IDS") || "").trim(),
    GEMINI_API_KEY: (props.getProperty("GEMINI_API_KEY") || "").trim()
  };
}

/**
 * Returns true when the Telegram user ID matches ADMIN_ID or is listed in
 * ADMIN_USER_IDS (comma-separated list, whitespace ignored).
 */
function isAdminUser(userId, config) {
  const combined = [
    (config && config.ADMIN_ID) || "",
    (config && config.ADMIN_USER_IDS) || ""
  ].join(",");

  return combined
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(String(userId));
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput("OK");
    }

    const update = JSON.parse(e.postData.contents);

    // Idempotency guard: ignore duplicate webhook retries of the same update_id
    if (!update.update_id || isDuplicateUpdate(update.update_id)) {
      return ContentService.createTextOutput("OK");
    }

    const config = getConfig();

    if (update.callback_query) {
      handleCallbackQuery(update.callback_query, config);
    } else if (update.message) {
      handleMessage(update.message, config);
    }
  } catch (err) {
    console.error("Webhook error:", err);
  }

  return ContentService.createTextOutput("OK");
}

function isDuplicateUpdate(updateId) {
  const cache = CacheService.getScriptCache();
  const key = "upd_" + updateId;
  if (cache.get(key)) return true;
  cache.put(key, "1", 600);
  return false;
}

function handleMessage(message, config) {
  const chatId = message.chat.id;
  const text = (message.text || "").trim();
  const firstName = escapeHtml((message.from && message.from.first_name) || "there");

  // 1. Personalized Welcome Onboarding (/start)
  if (text === "/start") {
    const welcome =
      `👋 <b>Welcome to Pocket Ledger, ${firstName}!</b>\n\n` +
      `Log expenses in seconds and export itemized PDF reports anytime.\n\n` +
      `• <b>Log text:</b> <code>12000 lunch with team</code>\n` +
      `• <b>Or just type it:</b> <code>paid 18,500 won for a taxi home</code> — AI parses it\n` +
      `• <b>Log receipt:</b> Send photo with <code>45000 groceries</code>\n` +
      `• <b>No caption needed:</b> just send the receipt photo — AI reads the total\n` +
      `• <b>Totals:</b> /summary (or <code>/summary 2026-11</code>)\n` +
      `• <b>Itemized / PDF:</b> /report (or <code>/report pdf</code>)\n\n` +
      `🔒 <i>All data is stored privately under your Telegram ID.</i>`;
    sendReply(chatId, welcome, config.BOT_TOKEN);
    return;
  }

  // 2. Quick Reference Guide (/help)
  if (text === "/help") {
    const helpText =
      `📖 <b>Pocket Ledger — Commands &amp; Formats</b>\n\n` +
      `<b>Log Expenses</b>\n` +
      `• <code>4500 iced americano</code> — Text entry\n` +
      `• <i>Photo</i> + <code>45000 groceries</code> — Archive receipt\n` +
      `• Send a natural sentence (e.g., <code>paid 18,500 won for a taxi home</code>) or a receipt photo with no caption — AI fills in the amount and category\n\n` +
      `<b>View &amp; Export</b>\n` +
      `• /summary or <code>/summary 2026-11</code> — Category totals\n` +
      `• /report or <code>/report 2026-11</code> — Itemized list (auto-PDF if &gt;15)\n` +
      `• <code>/report pdf</code> or <code>/report all</code> — Download PDF or full history`;

    const adminHelp = isAdminUser(String(message.from.id), config)
      ? `\n\n👑 <b>Admin</b>\n• /stats — Subscribers &amp; activity overview\n• /broadcast — Send announcement to all users`
      : "";

    sendReply(chatId, helpText + adminHelp, config.BOT_TOKEN);
    return;
  }

  // 3. Admin-only bot statistics (/stats)
  if (/^\/stats(@\w+)?(\s|$)/i.test(text)) {
    handleStatsCommand(message, config);
    return;
  }

  // 4. Stealth Admin Broadcast (/broadcast)
  if (/^\/broadcast(@\w+)?(\s|$)/i.test(text)) {
    handleBroadcastCommand(message, config);
    return;
  }

  // 5. Monthly summary command (/summary)
  if (text.startsWith("/summary")) {
    handleSummaryCommand(message, config);
    return;
  }

  // 6. Detailed itemized report command (/report)
  if (text.startsWith("/report")) {
    handleReportCommand(message, config);
    return;
  }

  // 7. Receipt photo (with or without caption)
  if (message.photo && message.photo.length > 0) {
    handlePhotoExpense(message, config);
    return;
  }

  // 8. Standard text expense
  if (text) {
    handleTextExpense(message, config);
  }
}

/**
 * Converts an amount to a Telegram-friendly string; values that arrive as
 * strings (e.g. from AI extraction) are not guaranteed to have toLocaleString.
 */
function formatAmount(amount) {
  return Number(amount).toLocaleString("en-US");
}

function handleTextExpense(message, config) {
  const chatId = message.chat.id;
  const userId = String(message.from.id);
  const rawText = (message.text || "").trim();

  // Never spend Gemini quota on empty input or unknown slash commands
  if (!rawText || rawText.startsWith("/")) {
    return;
  }

  // Fast path: "4500 iced americano" is logged instantly with zero AI calls
  let parsed = parseExpenseInput(rawText);
  let detectedCategory = "Uncategorized";
  let usedAi = false;

  // Natural-language fallback: "paid 18,500 won for a taxi home"
  if (!parsed && config.GEMINI_API_KEY) {
    const aiResult = extractExpenseWithGemini(rawText, null, config.GEMINI_API_KEY);
    if (aiResult) {
      parsed = { amount: aiResult.amount, description: aiResult.description };
      detectedCategory = aiResult.category;
      usedAi = true;
    }
  }

  if (!parsed) {
    sendReply(
      chatId,
      "⚠️ Invalid format. Start with a number, e.g.:\n<code>12000 lunch with team</code>\n" +
      "or just describe the purchase, e.g.:\n<code>paid 18,500 won for a taxi home</code>",
      config.BOT_TOKEN
    );
    return;
  }

  const entryId = Utilities.getUuid().slice(0, 8).toUpperCase();
  appendExpenseRow(config.SPREADSHEET_ID, {
    entryId: entryId,
    userId: userId,
    amount: parsed.amount,
    category: detectedCategory,
    description: parsed.description,
    receiptUrl: "-"
  });

  const aiCategoryLine = usedAi
    ? `🤖 <b>Auto-Category:</b> ${escapeHtml(detectedCategory)}\n`
    : "";
  const footerPrompt = usedAi
    ? "👇 <i>Tap below to change category:</i>"
    : "👇 <b>Select a category:</b>";

  const reply =
    `✅ <b>Expense Logged!</b>\n` +
    `💰 <b>Amount:</b> ${formatAmount(parsed.amount)}\n` +
    `📝 <b>Note:</b> ${escapeHtml(parsed.description)}\n` +
    aiCategoryLine +
    `🆔 <code>${entryId}</code>\n\n` +
    footerPrompt;

  sendReply(chatId, reply, config.BOT_TOKEN, buildCategoryKeyboard(entryId));
}

function handlePhotoExpense(message, config) {
  const chatId = message.chat.id;
  const userId = String(message.from.id);
  const caption = (message.caption || "").trim();

  // Fast path: "4500 iced americano" as the caption needs no AI
  let parsed = caption ? parseExpenseInput(caption) : null;
  let detectedCategory = "Uncategorized";
  let usedAi = false;

  // Full-resolution photo is always archived to Drive, exactly as in v1.0
  const largestPhoto = message.photo[message.photo.length - 1];
  const fullImageBlob = downloadTelegramFile(largestPhoto.file_id, config.BOT_TOKEN);

  // Zero-caption / note-only OCR: let Gemini read the receipt
  if (!parsed && config.GEMINI_API_KEY) {
    let ocrBlob = fullImageBlob;
    try {
      if (fullImageBlob.getBytes().length > OCR_MAX_INLINE_BYTES && message.photo.length >= 2) {
        const smallerPhoto = message.photo[message.photo.length - 2];
        ocrBlob = downloadTelegramFile(smallerPhoto.file_id, config.BOT_TOKEN);
      }
    } catch (err) {
      console.warn("Receipt OCR image size check failed; using full image:", err);
      ocrBlob = fullImageBlob;
    }

    const aiResult = extractExpenseWithGemini(caption || null, ocrBlob, config.GEMINI_API_KEY);
    if (aiResult) {
      parsed = { amount: aiResult.amount, description: aiResult.description };
      detectedCategory = aiResult.category;
      usedAi = true;
    }
  }

  const amount = parsed ? parsed.amount : 0;
  const description = parsed ? parsed.description : caption || "Receipt photo";

  const receiptUrl = saveReceiptToDrive(fullImageBlob, config.DRIVE_FOLDER_ID, userId);

  const entryId = Utilities.getUuid().slice(0, 8).toUpperCase();
  appendExpenseRow(config.SPREADSHEET_ID, {
    entryId: entryId,
    userId: userId,
    amount: amount,
    category: detectedCategory,
    description: description,
    receiptUrl: receiptUrl
  });

  const aiCategoryLine = usedAi
    ? `🤖 <b>Receipt OCR Category:</b> ${escapeHtml(detectedCategory)}\n`
    : "";
  const footerPrompt = usedAi
    ? "👇 <i>Tap below to change category:</i>"
    : "👇 <b>Select a category:</b>";

  const reply =
    `🧾 <b>Receipt Archived!</b>\n` +
    `💰 <b>Amount:</b> ${formatAmount(amount)}\n` +
    `📝 <b>Note:</b> ${escapeHtml(description)}\n` +
    aiCategoryLine +
    `🔗 <a href="${receiptUrl}">View Receipt in Drive</a>\n` +
    `🆔 <code>${entryId}</code>\n\n` +
    footerPrompt;

  sendReply(chatId, reply, config.BOT_TOKEN, buildCategoryKeyboard(entryId));
}

/**
 * Aggregates and formats monthly expenses strictly for the requesting User ID.
 * Usage: "/summary" (current month) or "/summary YYYY-MM"
 */
function handleSummaryCommand(message, config) {
  const chatId = message.chat.id;
  const userId = String(message.from.id);
  const tz = Session.getScriptTimeZone();

  const arg = (message.text || "").replace(/^\/summary(@\w+)?/i, "").trim();
  const targetMonth = /^\d{4}-\d{2}$/.test(arg)
    ? arg
    : Utilities.formatDate(new Date(), tz, "yyyy-MM");

  const summary = buildUserMonthlySummary(config.SPREADSHEET_ID, userId, targetMonth, tz);

  if (summary.count === 0) {
    sendReply(
      chatId,
      `📊 <b>Monthly Summary (${targetMonth})</b>\n\nNo expenses recorded for this month yet.`,
      config.BOT_TOKEN
    );
    return;
  }

  // Sort categories from highest spend to lowest
  const sortedCategories = Object.entries(summary.byCategory).sort((a, b) => b[1] - a[1]);

  const breakdownLines = sortedCategories.map(([cat, amt]) => {
    const pct = summary.total > 0 ? Math.round((amt / summary.total) * 100) : 0;
    return `• <b>${escapeHtml(cat)}:</b> ${amt.toLocaleString("en-US")} (${pct}%)`;
  });

  const reply =
    `📊 <b>Monthly Summary (${targetMonth})</b>\n\n` +
    `💰 <b>Total Spent:</b> ${summary.total.toLocaleString("en-US")}\n` +
    `🧾 <b>Transactions:</b> ${summary.count}\n\n` +
    `📂 <b>By Category:</b>\n` +
    breakdownLines.join("\n");

  sendReply(chatId, reply, config.BOT_TOKEN);
}

/**
 * Sends a detailed itemized expense report strictly for the requesting User ID.
 * Supports: /report, /report 2026-11, /report all, /report pdf, /report 2026-11 pdf
 */
function handleReportCommand(message, config) {
  const chatId = message.chat.id;
  const userId = String(message.from.id);
  const firstName = (message.from && message.from.first_name) || "User";
  const tz = Session.getScriptTimeZone();

  const rawArg = (message.text || "").replace(/^\/report(@\w+)?/i, "").trim().toLowerCase();
  const tokens = rawArg ? rawArg.split(/\s+/) : [];

  const forcePdf = tokens.includes("pdf");
  const isAllTime = tokens.includes("all");
  const monthToken = tokens.find((t) => /^\d{4}-\d{2}$/.test(t));

  const targetMonth = isAllTime
    ? "ALL"
    : monthToken || Utilities.formatDate(new Date(), tz, "yyyy-MM");

  const report = getUserExpenseItems(config.SPREADSHEET_ID, userId, targetMonth, tz);
  const periodLabel = isAllTime ? "All Time" : targetMonth;

  if (report.items.length === 0) {
    sendReply(
      chatId,
      `📋 <b>Expense Report (${periodLabel})</b>\n\nNo transactions found for this period.`,
      config.BOT_TOKEN
    );
    return;
  }

  // Send PDF if items exceed threshold OR user explicitly typed "/report pdf"
  if (forcePdf || report.items.length > REPORT_CHAT_LIMIT) {
    const fileSlug = isAllTime ? "All_Time" : targetMonth;
    const pdfBlob = buildReportPdfBlob(report, periodLabel, firstName, `PocketLedger_${fileSlug}.pdf`);
    const caption =
      `📄 <b>Expense Statement (${periodLabel})</b>\n` +
      `💰 <b>Total:</b> ${report.total.toLocaleString("en-US")} (${report.items.length} items)`;

    sendDocument(chatId, pdfBlob, caption, config.BOT_TOKEN);
    return;
  }

  // Otherwise send a fast, clean itemized list directly in chat
  const lines = report.items.map((item, idx) => {
    const receiptTag = item.receiptUrl !== "-" ? ` · <a href="${item.receiptUrl}">🧾 Receipt</a>` : "";
    return (
      `${idx + 1}. <b>${item.amount.toLocaleString("en-US")}</b> — ${escapeHtml(item.description)}\n` +
      `    <i>${item.shortDate} · ${escapeHtml(item.category)}</i>${receiptTag}`
    );
  });

  const reply =
    `📋 <b>Detailed Report (${periodLabel})</b>\n` +
    `💰 <b>Total:</b> ${report.total.toLocaleString("en-US")} (${report.items.length} items)\n\n` +
    lines.join("\n\n") +
    `\n\n💡 <i>Tip: Send <code>/report pdf</code> for a downloadable PDF copy.</i>`;

  sendReply(chatId, reply, config.BOT_TOKEN);
}

/**
 * Admin-only usage snapshot.
 * Usage: "/stats" (restricted to Telegram IDs in ADMIN_ID or ADMIN_USER_IDS)
 */
function handleStatsCommand(message, config) {
  const chatId = message.chat.id;
  const userId = String((message.from && message.from.id) || "");

  if (!isAdminUser(userId, config)) {
    sendReply(
      chatId,
      `⛔ <b>Access denied.</b>\n/stats is restricted to the bot admin.`,
      config.BOT_TOKEN
    );
    return;
  }

  const tz = Session.getScriptTimeZone();
  const stats = buildBotStats(config.SPREADSHEET_ID, tz);
  const weeklyRate = stats.subscribers > 0
    ? Math.round((stats.active7 / stats.subscribers) * 100)
    : 0;
  const stamp = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm");

  const reply =
    `📈 <b>Pocket Ledger — Admin Stats</b>\n` +
    `🕒 <i>${stamp} · ${escapeHtml(tz)}</i>\n\n` +
    `👥 <b>Subscribers:</b> ${stats.subscribers}\n` +
    `🆕 <b>New (last 7d):</b> ${stats.newSubscribers7}\n` +
    `😴 <b>Dormant (30d+):</b> ${stats.dormant30}\n\n` +
    `🟢 <b>Active today:</b> ${stats.activeToday}\n` +
    `🟢 <b>Active (7d):</b> ${stats.active7} (${weeklyRate}%)\n` +
    `🟢 <b>Active (30d):</b> ${stats.active30}\n\n` +
    `🧾 <b>Transactions (all-time):</b> ${stats.totalTransactions.toLocaleString("en-US")}\n` +
    `💰 <b>Logged (all-time):</b> ${stats.totalAmount.toLocaleString("en-US")}\n` +
    `📅 <b>This month (${stats.currentMonth}):</b> ` +
    `${stats.monthTransactions.toLocaleString("en-US")} txn · ` +
    `${stats.monthAmount.toLocaleString("en-US")}\n` +
    `🧾 <b>Receipts archived:</b> ${stats.receiptCount.toLocaleString("en-US")}\n\n` +
    `<i>Subscribers = users with at least one logged expense.</i>`;

  sendReply(chatId, reply, config.BOT_TOKEN);
}

/**
 * Stealth Admin Broadcast: sends an announcement to all unique User IDs
 * in the Expenses sheet. Supports replying to any message/photo OR "/broadcast <text>".
 */
function handleBroadcastCommand(message, config) {
  const chatId = message.chat.id;
  const senderId = String((message.from && message.from.id) || "");

  // Bootstrap helper: reveals your Telegram ID if neither admin property is set yet
  if (!config.ADMIN_ID && !config.ADMIN_USER_IDS) {
    sendReply(
      chatId,
      `🔑 <b>Your Telegram ID:</b> <code>${senderId}</code>\n` +
      `Add it to Apps Script → <b>Project Settings → Script Properties</b> as <code>ADMIN_ID</code>.`,
      config.BOT_TOKEN
    );
    return;
  }

  // Silently ignore non-admin users
  if (!isAdminUser(senderId, config)) {
    return;
  }

  const replied = message.reply_to_message;
  const rawText = (message.text || "").replace(/^\/broadcast(@\w+)?/i, "").trim();

  if (!replied && !rawText) {
    sendReply(
      chatId,
      `📢 <b>Admin Broadcast Guide</b>\n\n` +
      `• <b>Reply</b> to any message or photo in this chat with <code>/broadcast</code>, or\n` +
      `• Send <code>/broadcast Your announcement text...</code>`,
      config.BOT_TOKEN
    );
    return;
  }

  const sheet = SpreadsheetApp.openById(config.SPREADSHEET_ID).getSheetByName(SHEET_NAME);
  const data = sheet.getDataRange().getValues();

  const uniqueUsers = new Set();
  for (let i = 1; i < data.length; i++) {
    const uid = String(data[i][1] || "").trim();
    if (/^\d+$/.test(uid)) {
      uniqueUsers.add(uid);
    }
  }

  if (uniqueUsers.size === 0) {
    sendReply(chatId, "⚠️ No users found in the Expenses sheet.", config.BOT_TOKEN);
    return;
  }

  const statusRes = JSON.parse(
    UrlFetchApp.fetch(`https://api.telegram.org/bot${config.BOT_TOKEN}/sendMessage`, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({
        chat_id: chatId,
        text: `📢 Broadcasting to <b>${uniqueUsers.size}</b> users...`,
        parse_mode: "HTML"
      })
    }).getContentText()
  );
  const statusMsgId = statusRes?.result?.message_id;

  let sent = 0;
  let failed = 0;

  uniqueUsers.forEach((targetChatId) => {
    let res;
    if (replied) {
      res = UrlFetchApp.fetch(`https://api.telegram.org/bot${config.BOT_TOKEN}/copyMessage`, {
        method: "post",
        contentType: "application/json",
        muteHttpExceptions: true,
        payload: JSON.stringify({
          chat_id: targetChatId,
          from_chat_id: chatId,
          message_id: replied.message_id
        })
      });
    } else {
      res = UrlFetchApp.fetch(`https://api.telegram.org/bot${config.BOT_TOKEN}/sendMessage`, {
        method: "post",
        contentType: "application/json",
        muteHttpExceptions: true,
        payload: JSON.stringify({
          chat_id: targetChatId,
          text: rawText,
          parse_mode: "HTML",
          disable_web_page_preview: true
        })
      });
    }

    if (res.getResponseCode() === 200) {
      sent++;
    } else {
      failed++;
      console.warn(`Broadcast skipped ${targetChatId}: ${res.getContentText()}`);
    }

    Utilities.sleep(100);
  });

  const summary =
    `✅ <b>Broadcast Complete!</b>\n\n` +
    `📨 <b>Delivered:</b> ${sent}\n` +
    `⚠️ <b>Failed / Blocked:</b> ${failed}`;

  if (statusMsgId) {
    editMessageText(chatId, statusMsgId, summary, config.BOT_TOKEN);
  } else {
    sendReply(chatId, summary, config.BOT_TOKEN);
  }
}

function handleCallbackQuery(callbackQuery, config) {
  // The original button message can be deleted or too old to edit
  if (!callbackQuery || !callbackQuery.message) {
    if (callbackQuery && callbackQuery.id) {
      answerCallbackQuery(callbackQuery.id, "Message unavailable.", config.BOT_TOKEN);
    }
    return;
  }

  const userId = String(callbackQuery.from.id);
  const chatId = callbackQuery.message.chat.id;
  const messageId = callbackQuery.message.message_id;

  // Payload must be "cat:<entryId>:<category>" with a category from CATEGORIES,
  // so tampered callback data can never write arbitrary text to Column E.
  const validCategories = CATEGORIES.map(([, value]) => value);

  const parts = (callbackQuery.data || "").split(":");
  if (parts.length !== 3 || parts[0] !== "cat" || !validCategories.includes(parts[2])) {
    answerCallbackQuery(callbackQuery.id, "Invalid action.", config.BOT_TOKEN);
    return;
  }

  const entryId = parts[1];
  const category = parts[2];
  const updated = updateRowCategory(config.SPREADSHEET_ID, entryId, userId, category);

  if (updated) {
    answerCallbackQuery(callbackQuery.id, `Saved as ${category}!`, config.BOT_TOKEN);

    const linkEntity = (callbackQuery.message.entities || []).find(
      (ent) => ent.type === "text_link"
    );

    // Drop any AI category line and the tap prompt so overriding an AI
    // auto-category never leaves stale or duplicate lines.
    const baseText = (callbackQuery.message.text || "")
      .replace(/\n*🤖\s*(?:Auto-Category|Receipt OCR Category):[^\n]*/g, "")
      .replace(/\n*👇\s*(?:Select a category:|Tap below to change category:)\s*$/g, "")
      .trim();

    let updatedText = escapeHtml(baseText);
    if (linkEntity && linkEntity.url) {
      updatedText = updatedText.replace(
        "🔗 View Receipt in Drive",
        `🔗 <a href="${escapeHtml(linkEntity.url)}">View Receipt in Drive</a>`
      );
    }
    updatedText += `\n🏷️ <b>Category:</b> ${escapeHtml(category)}`;

    editMessageText(chatId, messageId, updatedText, config.BOT_TOKEN);
  } else {
    answerCallbackQuery(callbackQuery.id, "⚠️ Entry not found.", config.BOT_TOKEN);
  }
}

// ============================================================================
// GOOGLE SHEETS & GOOGLE DRIVE HELPERS
// ============================================================================

function appendExpenseRow(spreadsheetId, entry) {
  const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(SHEET_NAME);
  const tz = Session.getScriptTimeZone();
  const timestamp = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss");

  sheet.appendRow([
    entry.entryId,
    entry.userId,
    timestamp,
    entry.amount,
    entry.category,
    entry.description,
    entry.receiptUrl
  ]);
}

function updateRowCategory(spreadsheetId, entryId, userId, newCategory) {
  const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(SHEET_NAME);
  const data = sheet.getDataRange().getValues();

  for (let i = data.length - 1; i >= 1; i--) {
    if (String(data[i][0]) === entryId && String(data[i][1]) === userId) {
      sheet.getRange(i + 1, 5).setValue(newCategory);
      return true;
    }
  }
  return false;
}

function buildUserMonthlySummary(spreadsheetId, userId, targetMonth, tz) {
  const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(SHEET_NAME);
  const data = sheet.getDataRange().getValues();

  let total = 0;
  let count = 0;
  const byCategory = {};

  for (let i = 1; i < data.length; i++) {
    const rowUserId = String(data[i][1]);
    if (rowUserId !== userId) continue;

    const rawDate = data[i][2];
    const rowMonth = rawDate instanceof Date
      ? Utilities.formatDate(rawDate, tz, "yyyy-MM")
      : String(rawDate).slice(0, 7);

    if (rowMonth !== targetMonth) continue;

    const amount = Number(data[i][3]) || 0;
    const category = String(data[i][4] || "Uncategorized");

    total += amount;
    count += 1;
    byCategory[category] = (byCategory[category] || 0) + amount;
  }

  return { total, count, byCategory };
}

/**
 * Builds a lightweight usage snapshot from the Expenses sheet.
 * "Subscribers" are unique users with at least one logged expense; activity is
 * derived from their entry timestamps (today / last 7 days / last 30 days).
 *
 * @param {string} spreadsheetId
 * @param {string} tz Script time zone used to bucket entries by day and month
 * @param {Date} [now] Reference time; defaults to the current time (injectable for tests)
 * @return {Object} Aggregated bot statistics
 */
function buildBotStats(spreadsheetId, tz, now) {
  const reference = now instanceof Date ? now : new Date();
  const referenceMs = reference.getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  const todayKey = Utilities.formatDate(reference, tz, "yyyy-MM-dd");
  const currentMonth = Utilities.formatDate(reference, tz, "yyyy-MM");

  const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(SHEET_NAME);
  const data = sheet.getDataRange().getValues();

  const users = {};
  const activeTodayUsers = {};
  const active7Users = {};
  const active30Users = {};

  let totalTransactions = 0;
  let totalAmount = 0;
  let receiptCount = 0;
  let monthTransactions = 0;
  let monthAmount = 0;

  for (let i = 1; i < data.length; i++) {
    const userId = String(data[i][1] || "").trim();
    if (!userId) continue;

    if (!users[userId]) {
      users[userId] = { firstMs: 0, lastMs: 0 };
    }

    const amount = Number(data[i][3]) || 0;
    const receiptUrl = String(data[i][6] || "-");

    totalTransactions += 1;
    totalAmount += amount;
    if (receiptUrl !== "-") receiptCount += 1;

    const timestampMs = toTimestamp(data[i][2]);
    if (!timestampMs) continue;

    if (Utilities.formatDate(new Date(timestampMs), tz, "yyyy-MM") === currentMonth) {
      monthTransactions += 1;
      monthAmount += amount;
    }

    const user = users[userId];
    if (!user.firstMs || timestampMs < user.firstMs) user.firstMs = timestampMs;
    if (timestampMs > user.lastMs) user.lastMs = timestampMs;

    if (Utilities.formatDate(new Date(timestampMs), tz, "yyyy-MM-dd") === todayKey) {
      activeTodayUsers[userId] = true;
    }
    if (referenceMs - timestampMs <= 7 * dayMs) active7Users[userId] = true;
    if (referenceMs - timestampMs <= 30 * dayMs) active30Users[userId] = true;
  }

  const subscribers = Object.keys(users).length;
  let newSubscribers7 = 0;
  Object.values(users).forEach((user) => {
    if (user.firstMs && referenceMs - user.firstMs <= 7 * dayMs) newSubscribers7 += 1;
  });
  const active30 = Object.keys(active30Users).length;

  return {
    subscribers,
    newSubscribers7,
    activeToday: Object.keys(activeTodayUsers).length,
    active7: Object.keys(active7Users).length,
    active30,
    dormant30: Math.max(0, subscribers - active30),
    totalTransactions,
    totalAmount,
    monthTransactions,
    monthAmount,
    receiptCount,
    currentMonth
  };
}

function toTimestamp(value) {
  if (value instanceof Date) return value.getTime();
  const text = String(value || "").trim();
  if (!text) return 0;
  const parsed = new Date(text.replace(" ", "T"));
  const ms = parsed.getTime();
  return isNaN(ms) ? 0 : ms;
}

function getUserExpenseItems(spreadsheetId, userId, targetMonth, tz) {
  const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(SHEET_NAME);
  const data = sheet.getDataRange().getValues();

  let total = 0;
  const items = [];

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][1]) !== userId) continue;

    const rawDate = data[i][2];
    const rowMonth = rawDate instanceof Date
      ? Utilities.formatDate(rawDate, tz, "yyyy-MM")
      : String(rawDate).slice(0, 7);

    if (targetMonth !== "ALL" && rowMonth !== targetMonth) continue;

    const shortDate = rawDate instanceof Date
      ? Utilities.formatDate(rawDate, tz, "yyyy-MM-dd HH:mm")
      : String(rawDate).slice(0, 16);

    const amount = Number(data[i][3]) || 0;
    const category = String(data[i][4] || "Uncategorized");
    const description = String(data[i][5] || "-");
    const receiptUrl = String(data[i][6] || "-");

    total += amount;
    items.push({
      entryId: String(data[i][0]),
      shortDate: shortDate,
      amount: amount,
      category: category,
      description: description,
      receiptUrl: receiptUrl
    });
  }

  return { total, items };
}

function buildReportPdfBlob(report, periodLabel, userName, fileName) {
  const rowsHtml = report.items
    .map((item, idx) => {
      const receiptCell =
        item.receiptUrl !== "-"
          ? `<a href="${item.receiptUrl}">View</a>`
          : "-";
      return (
        `<tr>` +
        `<td>${idx + 1}</td>` +
        `<td>${escapeHtml(item.shortDate)}</td>` +
        `<td>${escapeHtml(item.category)}</td>` +
        `<td>${escapeHtml(item.description)}</td>` +
        `<td style="text-align:right;">${item.amount.toLocaleString("en-US")}</td>` +
        `<td style="text-align:center;">${receiptCell}</td>` +
        `</tr>`
      );
    })
    .join("");

  const html =
    `<!DOCTYPE html><html><head><meta charset="utf-8">` +
    `<style>` +
    `body { font-family: Arial, sans-serif; font-size: 11px; color: #222; }` +
    `h2 { margin: 0 0 4px 0; color: #14532d; }` +
    `.meta { margin-bottom: 14px; color: #555; }` +
    `table { width: 100%; border-collapse: collapse; }` +
    `th { background-color: #14532d; color: #fff; text-align: left; padding: 6px; }` +
    `td { border-bottom: 1px solid #ddd; padding: 6px; }` +
    `.total-row td { font-weight: bold; background-color: #f3f4f6; border-top: 2px solid #14532d; }` +
    `</style></head><body>` +
    `<h2>Pocket Ledger — Expense Statement</h2>` +
    `<div class="meta">Account: <b>${escapeHtml(userName)}</b> | Period: <b>${escapeHtml(periodLabel)}</b> | Transactions: <b>${report.items.length}</b></div>` +
    `<table>` +
    `<thead><tr>` +
    `<th>#</th><th>Date</th><th>Category</th><th>Description</th><th style="text-align:right;">Amount</th><th style="text-align:center;">Receipt</th>` +
    `</tr></thead>` +
    `<tbody>${rowsHtml}` +
    `<tr class="total-row"><td colspan="4">Total Spent</td><td style="text-align:right;">${report.total.toLocaleString("en-US")}</td><td></td></tr>` +
    `</tbody></table></body></html>`;

  return Utilities.newBlob(html, "text/html", "report.html")
    .getAs("application/pdf")
    .setName(fileName);
}

function downloadTelegramFile(fileId, botToken) {
  const metaUrl = `https://api.telegram.org/bot${botToken}/getFile?file_id=${fileId}`;
  const metaRes = JSON.parse(UrlFetchApp.fetch(metaUrl).getContentText());

  if (!metaRes.ok) {
    throw new Error("Failed to fetch file path from Telegram");
  }

  const filePath = metaRes.result.file_path;
  const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
  const blob = UrlFetchApp.fetch(downloadUrl).getBlob();

  const tz = Session.getScriptTimeZone();
  const stamp = Utilities.formatDate(new Date(), tz, "yyyyMMdd_HHmmss");
  blob.setName(`receipt_${stamp}.jpg`);
  return blob;
}

function saveReceiptToDrive(blob, rootFolderId, userId) {
  const userFolder = getOrCreateUserFolder(rootFolderId, userId);
  const file = userFolder.createFile(blob);
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (e) {
    console.warn("Link sharing restricted by domain policy:", e);
  }
  return file.getUrl();
}

function getOrCreateUserFolder(rootFolderId, userId) {
  const rootFolder = DriveApp.getFolderById(rootFolderId);
  const existing = rootFolder.getFoldersByName(String(userId));
  if (existing.hasNext()) {
    return existing.next();
  }
  return rootFolder.createFolder(String(userId));
}

// ============================================================================
// PARSING & TELEGRAM API HELPERS
// ============================================================================

function parseExpenseInput(rawText) {
  // Currency multipliers that may attach to the digits ("18.5k", "2만원", "18,500원")
  const ATTACHED_MULTIPLIER = /^[kKmM만천원₩$€£¥]/;
  // Standalone currency words/codes that may follow the digits ("18,500 won taxi")
  const CURRENCY_TOKEN = /^(?:won|krw|usd|eur|uzs|sum|so['’]?m|rmb|cny|jpy|yen|원|천|만|₩|\$|€|£|¥)$/i;

  // <amount> <note>: the regex fast path; anything with currency shorthand is
  // rejected here so Gemini can normalize it instead of storing e.g. "won taxi".
  const match = String(rawText).trim().match(/^([\d,]+(?:\.\d{1,2})?)(\s+|$)(.*)$/);
  if (!match) return null;

  const amountToken = match[1];
  const rest = match[3] || "";

  // "18.5k", "2만원", "5천원", "18,500원": multiplier glued to the digits
  if (match[2] === "" && ATTACHED_MULTIPLIER.test(rest)) return null;

  // "18,500 won taxi": the first word after the number is a currency word
  const firstWord = (rest.split(/\s+/)[0] || "");
  if (ATTACHED_MULTIPLIER.test(firstWord) || CURRENCY_TOKEN.test(firstWord)) return null;

  const amount = parseFloat(amountToken.replace(/,/g, ""));
  if (isNaN(amount) || amount <= 0) return null;

  const description = rest.trim() || "General expense";
  return { amount, description };
}

function buildCategoryKeyboard(entryId) {
  const buttons = CATEGORIES.map(([label, value]) => ({
    text: label,
    callback_data: `cat:${entryId}:${value}`
  }));

  const rows = [];
  for (let i = 0; i < buttons.length; i += 3) {
    rows.push(buttons.slice(i, i + 3));
  }
  return { inline_keyboard: rows };
}

function sendReply(chatId, htmlText, token, replyMarkup) {
  const payload = {
    chat_id: chatId,
    text: htmlText,
    parse_mode: "HTML",
    disable_web_page_preview: true
  };
  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }

  UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload)
  });
}

function sendDocument(chatId, fileBlob, captionHtml, token) {
  UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: "post",
    payload: {
      chat_id: String(chatId),
      document: fileBlob,
      caption: captionHtml,
      parse_mode: "HTML"
    }
  });
}

function editMessageText(chatId, messageId, htmlText, token) {
  UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text: htmlText,
      parse_mode: "HTML",
      disable_web_page_preview: true
    })
  });
}

function answerCallbackQuery(callbackQueryId, text, token) {
  UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({
      callback_query_id: callbackQueryId,
      text: text
    })
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ============================================================================
// DEPLOYMENT & SETUP UTILITIES
// ============================================================================

function authorizeServices() {
  const config = getConfig();
  const sheet = SpreadsheetApp.openById(config.SPREADSHEET_ID).getSheetByName(SHEET_NAME);
  const folder = DriveApp.getFolderById(config.DRIVE_FOLDER_ID);
  console.log(`Authorized! Sheet: ${sheet.getName()}, Folder: ${folder.getName()}`);
}

function registerWebhook() {
  const config = getConfig();
  const url = `https://api.telegram.org/bot${config.BOT_TOKEN}/setWebhook?url=${encodeURIComponent(config.WEB_APP_URL)}&drop_pending_updates=true`;
  console.log(UrlFetchApp.fetch(url).getContentText());
}