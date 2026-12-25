// Conservative token estimation for whole-document request budget checks.
// Never used to truncate text: it only decides whether a provider can accept
// the entire request in one call.

const CJK_OR_COMPLEX_SCRIPT = /[\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
const NON_LATIN_SCRIPT = /[^\u0000-\u024F]/;
const FRAMING_TOKEN_OVERHEAD = 128;

function estimateTokenCount(text) {
  if (typeof text !== "string" || !text) {
    return 0;
  }

  let estimated = 0;
  let nonLatinChars = 0;

  for (const char of text) {
    if (CJK_OR_COMPLEX_SCRIPT.test(char)) {
      // CJK characters commonly map to ~1 token each in modern tokenizers.
      estimated += 1;
      nonLatinChars += 1;
    } else if (NON_LATIN_SCRIPT.test(char)) {
      // Cyrillic, Arabic, Hebrew, Devanagari, emoji, etc.: budget conservatively.
      estimated += 1.5;
      nonLatinChars += 1;
    } else {
      estimated += 0.25;
    }
  }

  // Non-English text can tokenize much denser than Latin text. Apply an extra
  // safety margin whenever a meaningful share of the text is non-Latin.
  const nonLatinRatio = nonLatinChars / Math.max([...text].length, 1);
  const margin = nonLatinRatio > 0.15 ? 1.5 : 1.25;

  return Math.ceil(estimated * margin) + FRAMING_TOKEN_OVERHEAD;
}

function canHandlePrompt(provider, prompt, options = {}) {
  if (typeof provider?.getTokenBudget !== "function") {
    return true;
  }

  const budget = provider.getTokenBudget();
  const maxOutputTokens = Number(options.maxOutputTokens) || 0;
  const promptText = `${prompt?.system || ""}\n\n${prompt?.user || ""}`;
  const promptTokens = estimateTokenCount(promptText);

  return (
    promptTokens <= budget.maxInputTokens &&
    promptTokens + maxOutputTokens <= budget.totalTokens
  );
}

module.exports = {
  estimateTokenCount,
  canHandlePrompt,
};
