const PROVIDER_NAME = "gemini";

function resolveGeminiModel() {
  const configured = process.env.GEMINI_MODEL;
  if (configured && String(configured).trim()) {
    return String(configured).trim();
  }

  /* Whole-document default. gemini-3.5-flash-lite supports 1,048,576 input tokens
     and uses thinkingLevel (thinkingBudget: 0 is rejected with 400 INVALID_ARGUMENT). */
  return "gemini-3.5-flash-lite";
}

function geminiGenerateUrl(model) {
  const safeModel = encodeURIComponent(model);
  return `https://generativelanguage.googleapis.com/v1beta/models/${safeModel}:generateContent`;
}

const REQUEST_TIMEOUT_MS = 120000;
const { normalizeSummaryOutput } = require("../utils/summaryText");
const { redactSensitiveText, safeBodyPreview } = require("../utils/redact");

function createProviderError(status, message, code, extraSecrets = []) {
  const error = new Error(redactSensitiveText(message, extraSecrets));
  error.status = status;
  error.code = code;
  error.provider = PROVIDER_NAME;
  return error;
}

function normalizeGeminiApiKey() {
  const raw =
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    "";

  const trimmed = String(raw).trim();

  if (!trimmed || trimmed === "your_key_here") {
    return "";
  }

  return trimmed.replace(/^["']|["']$/g, "");
}

function describeGeminiBlockOrFinish(responseBody) {
  const blockReason = responseBody?.promptFeedback?.blockReason;

  if (blockReason) {
    return `Gemini blocked the prompt (${blockReason}).`;
  }

  const candidates = Array.isArray(responseBody?.candidates) ? responseBody.candidates : [];

  for (const candidate of candidates) {
    const finish = candidate?.finishReason;

    if (finish && finish !== "STOP") {
      return `Gemini finished without usable text (${finish}).`;
    }

    const ratings = candidate?.safetyRatings;

    if (Array.isArray(ratings)) {
      const blocked = ratings.filter((rating) => rating?.blocked);

      if (blocked.length) {
        const labels = blocked.map((rating) => rating.category || "UNKNOWN").join(", ");
        return `Gemini safety ratings blocked output (${labels}).`;
      }
    }
  }

  return "";
}

function extractGeminiSummary(responseBody) {
  const candidates = Array.isArray(responseBody?.candidates) ? responseBody.candidates : [];
  const chunks = [];

  for (const candidate of candidates) {
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];

    for (const part of parts) {
      if (typeof part?.text === "string" && part.text.trim()) {
        chunks.push(part.text.trim());
      }
    }
  }

  return chunks.length ? normalizeSummaryOutput(chunks.join("\n\n")) : "";
}

function isEnglishLanguage(language) {
  return !language || String(language).trim().toLowerCase() === "english";
}

function resolveMaxOutputTokens(summaryType, language) {
  const english = isEnglishLanguage(language);
  switch (summaryType) {
    case "detailed":
      return 8192;
    case "bullets":
      return 4096;
    default:
      return english ? 1024 : 2048;
  }
}

function buildGenerationConfig(summaryType, language, model = resolveGeminiModel()) {
  const config = {
    temperature: 0.3,
    maxOutputTokens: resolveMaxOutputTokens(summaryType, language),
  };

  // Gemini 3.x models reject thinkingBudget: 0 with 400 INVALID_ARGUMENT and
  // use thinkingLevel instead. Keep thinkingBudget: 0 for Gemini 2.x models.
  config.thinkingConfig = /^gemini-3(?:\.|$|-)/i.test(model)
    ? { thinkingLevel: "MINIMAL" }
    : { thinkingBudget: 0 };

  return config;
}

// Conservative budget below the documented 1,048,576 input / 65,536 output
// limits of gemini-3.5-flash-lite and current Gemini Flash models.
function getTokenBudget() {
  return {
    maxInputTokens: 1000000,
    totalTokens: 1048576,
  };
}

async function summarize({ prompt, requestId, summaryType = "short", language = "English", customApiKey = null }) {
  const startedAt = Date.now();
  const apiKey = customApiKey || normalizeGeminiApiKey();

  if (!apiKey) {
    throw createProviderError(500, "Gemini API key is missing.", "missing_api_key");
  }

  // Google issues Gemini API keys in multiple formats (legacy 'AIza...' and
  // newer 'AQ....' AI Studio keys), so no format assumption is made here.
  // The API's own authentication result is the source of truth.

  console.log(
    JSON.stringify({
      requestId,
      event: "gemini_key_check",
      keyPresent: true,
      keyLength: apiKey.length,
      model: resolveGeminiModel(),
      endpoint: geminiGenerateUrl(resolveGeminiModel()),
      usingCustomKey: Boolean(customApiKey),
    })
  );

  const model = resolveGeminiModel();
  const url = geminiGenerateUrl(model);
  const generationConfig = buildGenerationConfig(summaryType, language, model);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    console.log(
      JSON.stringify({
        requestId,
        event: "provider_request_sent",
        provider: PROVIDER_NAME,
        model,
        summaryType,
        language,
        maxOutputTokens: generationConfig.maxOutputTokens,
        thinkingConfig: generationConfig.thinkingConfig,
      })
    );

    const requestBody = {
      generationConfig,
      contents: [
        {
          parts: [
            {
              text: `${prompt.system}\n\n${prompt.user}`,
            },
          ],
        },
      ],
    };

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let responseBody = null;

    try {
      responseBody = rawText ? JSON.parse(rawText) : null;
    } catch {
      responseBody = null;
    }

    const finishReason =
      responseBody?.candidates?.[0]?.finishReason || "UNKNOWN";
    const usageMetadata = responseBody?.usageMetadata || {};
    const candidatesTokenCount = usageMetadata.candidatesTokenCount || 0;
    const thoughtsTokenCount = usageMetadata.thoughtsTokenCount || 0;
    const promptTokenCount = usageMetadata.promptTokenCount || 0;

    console.log(
      JSON.stringify({
        requestId,
        event: "provider_response_received",
        provider: PROVIDER_NAME,
        status: response.status,
        ok: response.ok,
        durationMs: Date.now() - startedAt,
        bodyPreview: safeBodyPreview(rawText, apiKey, 600),
      })
    );

    if (!response.ok) {
      const apiMessage =
        responseBody?.error?.message ||
        (rawText && rawText.length < 600 ? rawText.trim() : "") ||
        `Gemini API request failed with status ${response.status}.`;
      const errorCode = responseBody?.error?.status || "api_error";
      const errorReason = responseBody?.error?.details?.[0]?.reason || "";

      console.error(
        JSON.stringify({
          requestId,
          event: "gemini_api_error",
          provider: PROVIDER_NAME,
          status: response.status,
          errorCode,
          errorReason,
          errorMessage: redactSensitiveText(apiMessage, apiKey),
          model,
        })
      );

      if (response.status === 403 && (errorCode === "PERMISSION_DENIED" || errorReason === "API_KEY_SERVICE_BLOCKED")) {
        throw createProviderError(
          403,
          "The Generative Language API is not enabled for this Google Cloud project. Enable it at https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com",
          "api_not_enabled",
          apiKey
        );
      }

      throw createProviderError(response.status, apiMessage, errorCode, apiKey);
    }

    const summary = extractGeminiSummary(responseBody);

    console.log(
      JSON.stringify({
        requestId,
        event: "gemini_output_metrics",
        provider: PROVIDER_NAME,
        language,
        summaryType,
        model,
        maxOutputTokens: generationConfig.maxOutputTokens,
        finishReason,
        outputLengthChars: summary.length,
        candidatesTokenCount,
        thoughtsTokenCount,
        promptTokenCount,
        outputTruncated: finishReason === "MAX_TOKENS",
      })
    );

    if (finishReason === "MAX_TOKENS") {
      console.warn(
        JSON.stringify({
          requestId,
          event: "gemini_output_truncated",
          hint: `finishReason=MAX_TOKENS. The ${language} summary was cut off at ${candidatesTokenCount} output tokens (maxOutputTokens=${generationConfig.maxOutputTokens}).`,
          language,
          summaryType,
          maxOutputTokens: generationConfig.maxOutputTokens,
          candidatesTokenCount,
        })
      );
      // Never present a truncated output as a complete summary.
      throw createProviderError(
        502,
        "The summary hit the output token limit before it was complete. Try a shorter summary style or split the document.",
        "output_truncated",
        apiKey
      );
    }

    if (!summary) {
      const detail = describeGeminiBlockOrFinish(responseBody);
      const hint =
        typeof thoughtsTokenCount === "number" && thoughtsTokenCount > 0 && (!candidatesTokenCount || candidatesTokenCount === 0)
          ? ` Output budget may have been consumed by reasoning tokens (thoughtsTokenCount=${thoughtsTokenCount}).`
          : "";
      throw createProviderError(
        502,
        `${detail || "Gemini returned an empty or invalid summary response."}${hint}`,
        "invalid_response",
        apiKey
      );
    }

    return summary;
  } catch (error) {
    if (error.name === "AbortError") {
      throw createProviderError(504, "Gemini request timed out.", "timeout", apiKey);
    }

    if (error.provider === PROVIDER_NAME) {
      throw error;
    }

    throw createProviderError(502, error.message || "Gemini request failed.", "network_error", apiKey);
  } finally {
    clearTimeout(timeoutId);
  }
}

module.exports = {
  name: PROVIDER_NAME,
  summarize,
  resolveGeminiModel,
  getMaxOutputTokens: resolveMaxOutputTokens,
  getTokenBudget,
};
