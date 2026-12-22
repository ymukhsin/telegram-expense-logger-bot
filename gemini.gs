/**
 * Pocket Ledger Bot — Gemini AI Extraction Module (v1.1)
 * Uses Gemini Flash Structured Outputs to parse natural-language expenses
 * and receipt images into strict JSON matching ledger categories.
 *
 * Loaded alongside Code.gs in the same Apps Script global scope: every
 * top-level identifier here is prefixed (GEMINI_ / EXPENSE_) to avoid clashes.
 */

// Tried in order; 429 / 404 / 5xx falls through to the next model.
const GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash"
];

// Must match the ledger values in CATEGORIES (Code.gs) exactly.
const GEMINI_VALID_CATEGORIES = ["Food", "Transport", "Bills", "Shopping", "Other"];

const GEMINI_PROMPT =
  "Extract expense details from the user message and/or receipt image " +
  "(supports English, Korean, Uzbek, and Russian). " +
  "Normalize currency shorthand (e.g., '18.5k', '18,500원', '18,500 won', or '2만원' -> numeric amount). " +
  "For receipts, extract ONLY the final total amount paid (e.g., 합계, 결제금액, 총액, Total)" +
  "—not subtotals, discounts, cash tendered, change, or card numbers. " +
  "Write a concise 2-to-5-word description (merchant or item). " +
  "If the input is casual chat, a greeting, or an unreadable non-expense image, set isExpense to false.";

const EXPENSE_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    isExpense: {
      type: "BOOLEAN",
      description: "True if the text or image represents a real purchase, bill, or expense."
    },
    amount: {
      type: "NUMBER",
      description: "Final numeric total paid (after discounts). Return 0 if unreadable or absent."
    },
    category: {
      type: "STRING",
      enum: GEMINI_VALID_CATEGORIES,
      description: "Best fitting category for the expense."
    },
    description: {
      type: "STRING",
      description: "Short merchant or item summary (2 to 5 words)."
    }
  },
  required: ["isExpense", "amount", "category", "description"]
};

/**
 * Sends text and/or an image blob to Gemini and returns a structured expense object.
 * Returns null if the API key is missing, the input is not an expense, or all models fail.
 *
 * @param {string|null} textInput Natural-language note (optional)
 * @param {Blob|null} imageBlob Receipt image (optional)
 * @param {string} apiKey Google AI Studio API key
 * @return {{amount: number, category: string, description: string}|null}
 */
function extractExpenseWithGemini(textInput, imageBlob, apiKey) {
  if (!apiKey) return null;

  const parts = [{ text: GEMINI_PROMPT }];

  if (textInput) {
    parts.push({ text: "User note: " + textInput });
  }

  if (imageBlob) {
    // Telegram can serve photos as application/octet-stream; Gemini needs a real image/* type.
    const rawMime = imageBlob.getContentType() || "";
    const mimeType = rawMime.startsWith("image/") ? rawMime : "image/jpeg";
    parts.push({
      inlineData: {
        mimeType: mimeType,
        data: Utilities.base64Encode(imageBlob.getBytes())
      }
    });
  }

  // No maxOutputTokens: Gemini 3 thinking tokens would otherwise truncate the JSON.
  const payload = {
    contents: [{ role: "user", parts: parts }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: EXPENSE_RESPONSE_SCHEMA,
      temperature: 0.1
    }
  };
  const payloadJson = JSON.stringify(payload);

  for (let i = 0; i < GEMINI_MODELS.length; i++) {
    const model = GEMINI_MODELS[i];
    try {
      const endpoint =
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const response = UrlFetchApp.fetch(endpoint, {
        method: "post",
        contentType: "application/json",
        headers: { "x-goog-api-key": apiKey },
        payload: payloadJson,
        muteHttpExceptions: true
      });

      const status = response.getResponseCode();

      if (status === 429 || status === 404 || status >= 500) {
        console.warn(`Gemini ${model} unavailable (HTTP ${status}), trying next model.`);
        Utilities.sleep(400);
        continue;
      }

      if (status !== 200) {
        console.error(`Gemini API rejected the request (HTTP ${status}):`, response.getContentText());
        return null;
      }

      const body = JSON.parse(response.getContentText());
      const rawJson = body?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawJson) {
        console.warn(`Gemini ${model} returned no text payload, trying next model.`);
        continue;
      }

      const parsed = JSON.parse(rawJson);
      if (!parsed || parsed.isExpense !== true) {
        return null;
      }

      const amount = Number(parsed.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return null;
      }

      const category = GEMINI_VALID_CATEGORIES.includes(parsed.category)
        ? parsed.category
        : "Other";

      const description =
        String(parsed.description || "").replace(/\s+/g, " ").trim().slice(0, 120) ||
        "AI-logged expense";

      return { amount: amount, category: category, description: description };
    } catch (err) {
      console.warn(`Gemini ${model} attempt failed:`, err);
    }
  }

  return null;
}
