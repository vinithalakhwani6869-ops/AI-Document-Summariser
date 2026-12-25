const geminiProvider = require("../providers/gemini");
const cohereProvider = require("../providers/cohere");
const { redactSensitiveText } = require("../utils/redact");
const { estimateTokenCount, canHandlePrompt } = require("../utils/tokenBudget");

const DEFAULT_SUMMARY_ERROR =
  "Summarization service is temporarily unavailable. Please try again in a few seconds.";
const SUMMARY_TYPE_CONFIG = {
  short: {
    label: "Short",
    instruction:
      "Create a short executive summary in one compact paragraph with 3 to 4 sentences.",
  },
  detailed: {
    label: "Detailed",
    instruction:
      "Create a detailed summary with a short overview paragraph followed by several explanatory paragraphs covering the main ideas clearly.",
  },
  bullets: {
    label: "Bullet Points",
    instruction:
      "Create a concise summary using bullet points only. Start with a brief one-line overview, then add clear bullet points for the key takeaways.",
  },
};
// Hugging Face is intentionally excluded: its English-only summarization model
// has a small input limit and cannot process whole documents.
const PROVIDERS = [geminiProvider, cohereProvider];

function createHttpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function normalizeText(text) {
  return text.replace(/\s+/g, " ").trim();
}

function getSummaryTypeConfig(summaryType) {
  return SUMMARY_TYPE_CONFIG[summaryType] || SUMMARY_TYPE_CONFIG.short;
}

function normalizeSummaryType(summaryType) {
  return SUMMARY_TYPE_CONFIG[summaryType] ? summaryType : "short";
}

function buildUserFacingSummaryError(failureEvents = [], usingCustomKey = false) {
  if (!failureEvents.length) {
    return DEFAULT_SUMMARY_ERROR;
  }

  const statuses = failureEvents.map((failure) => Number(failure.status) || 0);
  const reasons = failureEvents
    .map((failure) => String(failure.reason || "").toLowerCase())
    .filter(Boolean);
  const codes = failureEvents
    .map((failure) => String(failure.code || "").toLowerCase())
    .filter(Boolean);

  if (codes.includes("missing_api_key") || reasons.some((reason) => reason.includes("api key is missing"))) {
    return "Missing API configuration.";
  }

  if (codes.includes("output_truncated") || reasons.some((reason) => reason.includes("output token limit"))) {
    return "The summary hit the output length limit before it was complete. Try a shorter summary style or split the document.";
  }

  // BYOK failures must read as failures of the user's own key, not of the app.
  if (usingCustomKey) {
    if (
      statuses.includes(401) ||
      codes.includes("invalid_api_key") ||
      codes.includes("api_key_invalid") ||
      reasons.some((reason) => reason.includes("api key not valid") || reason.includes("unauthenticated") || reason.includes("incorrect api key"))
    ) {
      return "Your connected Gemini API key was rejected by Google. Open Settings and reconnect a valid key from https://aistudio.google.com/apikey.";
    }

    if (
      codes.includes("api_not_enabled") ||
      reasons.some((reason) => reason.includes("generative language api is not enabled") || reason.includes("service_disabled"))
    ) {
      return "The Generative Language API is not enabled for the Google project that owns your Gemini API key. Enable it at https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com";
    }

    if (statuses.includes(429) || reasons.some((reason) => reason.includes("quota") || reason.includes("rate limit"))) {
      return "Your Gemini API key has reached its quota or rate limit. Try again shortly or check your quotas in Google AI Studio.";
    }

    if (statuses.includes(400)) {
      return "Google rejected the summarization request from your Gemini API key. Your key's project may use an older API version. Reconnect a key from https://aistudio.google.com/apikey and try again.";
    }

    if (statuses.includes(404)) {
      return "The AI model needed for summarization is not available. This may be due to model deprecation or API changes. The application may need a configuration update.";
    }
  }

  if (codes.includes("api_not_enabled") || reasons.some((reason) => reason.includes("generative language api is not enabled"))) {
    return "Gemini API access is not enabled for this project. Please enable the Generative Language API at https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com";
  }

  if (
    statuses.includes(401) ||
    reasons.some((reason) => reason.includes("invalid api key") || reason.includes("unauthorized") || reason.includes("incorrect api key"))
  ) {
    return "AI provider authentication failed. Please verify your API keys are valid.";
  }

  if (
    statuses.includes(402) ||
    reasons.some((reason) => reason.includes("quota") || reason.includes("credit"))
  ) {
    return "AI provider quota exceeded.";
  }

  if (
    statuses.includes(403) ||
    reasons.some((reason) => reason.includes("forbidden") || reason.includes("blocked"))
  ) {
    return "AI provider access is blocked. The Generative Language API may not be enabled. Enable it at https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com";
  }

  if (statuses.includes(429) || reasons.some((reason) => reason.includes("rate limit"))) {
    return "AI provider rate limit reached. Please try again shortly.";
  }

  if (statuses.includes(400)) {
    return "The AI provider rejected the request format. The summarization service may need an update.";
  }

  if (statuses.includes(404)) {
    return "The AI model required for summarization is not available. The service may need a configuration update.";
  }

  if (
    statuses.includes(408) ||
    statuses.includes(504) ||
    codes.includes("timeout") ||
    reasons.some((reason) => reason.includes("timed out"))
  ) {
    return "Request timeout while contacting the AI provider.";
  }

  if (
    statuses.some((status) => status >= 500) ||
    reasons.some((reason) => reason.includes("temporarily unavailable"))
  ) {
    return "Backend unavailable due to upstream AI provider failure.";
  }

  return DEFAULT_SUMMARY_ERROR;
}

function buildSummaryPrompt(fileName, documentText, summaryType, language = "English") {
  const typeConfig = getSummaryTypeConfig(summaryType);
  const isEnglish = !language || String(language).trim().toLowerCase() === "english";

  const languageInstruction = isEnglish
    ? "Generate the summary directly in English."
    : `Translate the following summary into the selected language. Preserve every piece of information. Do not shorten, summarize, omit, simplify, or paraphrase the content. Return a complete translation only.\n\nGenerate the summary directly in ${language}. Do NOT translate from an intermediate language. Read the uploaded document regardless of its source language and produce the final answer directly in ${language}.`;

  return {
    system:
      "You summarize documents for a professional web app. Keep the output polished, readable, and useful.",
    user: `File name: ${fileName}\nSummary type: ${typeConfig.label}\nLanguage: ${language}\nInstructions: ${typeConfig.instruction}\n${languageInstruction}\n\nDocument text:\n${documentText}`,
  };
}

function logProviderFailure({ requestId, provider, summaryType, inputLength, error, durationMs, customApiKey = null }) {
  console.warn(
    JSON.stringify({
      requestId,
      event: "provider_failed",
      provider,
      summaryType,
      inputLength,
      durationMs,
      reason: redactSensitiveText(error?.message || "Unknown error", customApiKey),
      status: error?.status || 500,
      code: error?.code || null,
      stack: error?.stack ? redactSensitiveText(String(error.stack).slice(0, 1200), customApiKey) : null,
    })
  );
}

async function summarizeDocument(text, fileName, summaryType, requestId, language = "English", customApiKey = null) {
  const startedAt = Date.now();
  const normalizedText = normalizeText(text);

  if (!normalizedText) {
    throw createHttpError(400, "The uploaded document does not contain readable text.");
  }

  // Every provider receives the entire extracted document in one request.
  // There is no character truncation anywhere in this path.
  const documentText = normalizedText;
  const prompt = buildSummaryPrompt(fileName, documentText, summaryType, language);
  const estimatedInputTokens = estimateTokenCount(`${prompt.system}\n\n${prompt.user}`);

  const failureEvents = [];
  let lastError = null;

  // When the caller supplies a user's own API key (BYOK), that key must be the
  // one actually used. Never silently fall back to app-configured providers,
  // otherwise the user thinks their quota is being used while it is not.
  const activeProviders = customApiKey ? [geminiProvider] : PROVIDERS;
  const providerEligibility = activeProviders.map((provider) => {
    const maxOutputTokens =
      typeof provider.getMaxOutputTokens === "function"
        ? provider.getMaxOutputTokens(summaryType, language)
        : 0;
    return {
      provider,
      maxOutputTokens,
      canHandle: canHandlePrompt(provider, prompt, { maxOutputTokens }),
    };
  });
  const eligibleProviders = providerEligibility
    .filter((entry) => entry.canHandle)
    .map((entry) => entry.provider);

  console.log(
    JSON.stringify({
      requestId,
      event: "summarization_started",
      fileName,
      summaryType,
      language,
      inputLength: documentText.length,
      estimatedInputTokens,
      providerOrder: activeProviders.map((provider) => provider.name),
      eligibleProviders: eligibleProviders.map((provider) => provider.name),
      usingCustomKey: Boolean(customApiKey),
    })
  );

  if (!eligibleProviders.length) {
    const userMessage =
      "This document is too long to summarize in full with the available AI models. Please split it into smaller files; no text will be truncated.";
    console.error(
      JSON.stringify({
        requestId,
        event: "document_too_large",
        inputLength: documentText.length,
        estimatedInputTokens,
        providerBudgets: providerEligibility.map((entry) => ({
          provider: entry.provider.name,
          ...entry.provider.getTokenBudget(),
        })),
        durationMs: Date.now() - startedAt,
        userMessage,
      })
    );
    const error = createHttpError(413, userMessage);
    error.details = { userMessage, estimatedInputTokens };
    throw error;
  }

  for (const provider of eligibleProviders) {
    const providerStartedAt = Date.now();

    try {
      const summary = await provider.summarize({
        documentText,
        fileName,
        prompt,
        requestId,
        summaryType,
        language,
        customApiKey,
      });

      const providerDurationMs = Date.now() - providerStartedAt;

      console.log(
        JSON.stringify({
          requestId,
          event: "provider_timing",
          provider: provider.name,
          durationMs: providerDurationMs,
          ok: true,
          status: 200,
          inputLengthChars: documentText.length,
        })
      );

      console.log(
        JSON.stringify({
          requestId,
          event: "summarization_succeeded",
          provider: provider.name,
          summaryType,
          language,
          durationMs: Date.now() - startedAt,
          inputLengthChars: documentText.length,
          outputLengthChars: summary.length,
          languageIsEnglish: !language || String(language).trim().toLowerCase() === "english",
        })
      );

      return summary;
    } catch (error) {
      const providerDurationMs = Date.now() - providerStartedAt;
      lastError = error;
      failureEvents.push({
        provider: provider.name,
        status: error?.status || 500,
        code: error?.code || null,
        reason: redactSensitiveText(error?.message || "Unknown error", customApiKey),
      });

      console.log(
        JSON.stringify({
          requestId,
          event: "provider_timing",
          provider: provider.name,
          durationMs: providerDurationMs,
          ok: false,
          status: error?.status || 500,
          code: error?.code || null,
        })
      );

      logProviderFailure({
        requestId,
        provider: provider.name,
        summaryType,
        inputLength: documentText.length,
        durationMs: providerDurationMs,
        error,
        customApiKey,
      });
    }
  }

  console.error(
    JSON.stringify({
      requestId,
      event: "summarization_failed",
      summaryType,
      language,
      inputLength: documentText.length,
      durationMs: Date.now() - startedAt,
      failures: failureEvents,
      lastReason: redactSensitiveText(lastError?.message || "Unknown error", customApiKey),
    })
  );
  const userMessage = buildUserFacingSummaryError(failureEvents, Boolean(customApiKey));

  console.error(
    JSON.stringify({
      requestId,
      event: "user_facing_error_mapped",
      mappedMessage: userMessage,
      originalFailures: failureEvents.map((f) => ({
        provider: f.provider,
        status: f.status,
        code: f.code,
        reason: f.reason,
      })),
    })
  );

  const error = createHttpError(502, userMessage);
  error.details = {
    userMessage,
    providerFailures: failureEvents,
    providerReason: redactSensitiveText(lastError?.message || "Unknown error", customApiKey),
  };
  throw error;
}

module.exports = {
  summarizeDocument,
  normalizeSummaryType,
};
