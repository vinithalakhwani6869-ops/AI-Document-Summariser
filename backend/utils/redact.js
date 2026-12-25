const SECRET_ENV_NAMES = [
  "GROQ_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "COHERE_API_KEY",
  "HUGGINGFACE_API_KEY",
  "XAI_API_KEY",
  "GEMINI_KEY_ENCRYPTION_SECRET",
  "FIREBASE_PRIVATE_KEY",
  "SMTP_PASS",
  "WEB3FORMS_ACCESS_KEY",
];

const KEY_FRAGMENT_PATTERNS = [
  /AIza[0-9A-Za-z_-]{8,}/g,
  /gsk_[0-9A-Za-z_-]{8,}/g,
  /xai-[0-9A-Za-z_-]{8,}/g,
  /(?:api[_-]?key|access[_-]?token|bearer|authorization|password|secret)\s*[:=]\s*["']?[^\s"',;}]{6,}/gi,
  /\*{4,}[0-9A-Za-z_-]{2,}/g,
];

function collectSecretValues(extraSecrets = []) {
  const values = [];

  for (const name of SECRET_ENV_NAMES) {
    const raw = String(process.env[name] || "").trim();
    if (raw.length >= 6) {
      values.push(raw);
      const unquoted = raw.replace(/^["']|["']$/g, "");
      if (unquoted !== raw) values.push(unquoted);
    }
  }

  for (const extra of Array.isArray(extraSecrets) ? extraSecrets : [extraSecrets]) {
    if (typeof extra === "string" && extra.trim().length >= 6) {
      values.push(extra.trim(), extra.trim().replace(/^["']|["']$/g, ""));
    }
  }

  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

function redactSensitiveText(input, extraSecrets = []) {
  if (typeof input !== "string" || !input) {
    return input;
  }

  let result = input;

  for (const secret of collectSecretValues(extraSecrets)) {
    if (result.includes(secret)) {
      result = result.split(secret).join("[REDACTED]");
    }
  }

  for (const pattern of KEY_FRAGMENT_PATTERNS) {
    result = result.replace(pattern, "[REDACTED]");
  }

  return result;
}

function redactSensitiveData(value, extraSecrets = [], seen = new WeakSet(), depth = 0) {
  if (depth > 8 || value == null) {
    return value;
  }

  if (typeof value === "string") {
    return redactSensitiveText(value, extraSecrets);
  }

  if (typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, extraSecrets, seen, depth + 1));
  }

  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" && /authorization|token|api[_-]?key|password|secret/i.test(key)) {
      output[key] = "[REDACTED]";
    } else {
      output[key] = redactSensitiveData(item, extraSecrets, seen, depth + 1);
    }
  }
  return output;
}

function safeBodyPreview(body, extraSecrets = [], maxLength = 600) {
  let text = "";

  if (typeof body === "string") {
    text = body;
  } else if (body != null) {
    try {
      text = JSON.stringify(body) || "";
    } catch {
      text = String(body);
    }
  }

  return redactSensitiveText(text, extraSecrets).slice(0, maxLength);
}

module.exports = {
  redactSensitiveText,
  redactSensitiveData,
  safeBodyPreview,
};
