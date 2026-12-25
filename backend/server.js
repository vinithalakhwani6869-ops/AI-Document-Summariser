const SERVER_BOOTED_AT = Date.now();
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const dotenv = require("dotenv");

const backendEnvPath = path.join(__dirname, ".env");
const rootEnvPath = path.join(__dirname, "..", ".env");

dotenv.config({ path: rootEnvPath });
dotenv.config({ path: backendEnvPath, override: true });

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const mammoth = require("mammoth");
const pdfParse = require("pdf-parse");
const { FieldValue } = require("firebase-admin/firestore");
const {
  getFirebaseAuth,
  getFirebaseDb,
  getPublicFirebaseConfig,
  hasAdminCredentials,
  hasPublicFirebaseConfig,
} = require("./firebaseAdmin");
const geminiProvider = require("./providers/gemini");
const {
  summarizeDocument,
  normalizeSummaryType,
} = require("./services/summarizerService");
const {
  encrypt,
  decrypt,
} = require("./utils/encryption");
const {
  redactSensitiveText,
  redactSensitiveData,
} = require("./utils/redact");

console.log(
  JSON.stringify({
    event: "startup_environment",
    backendDotenvExists: fs.existsSync(backendEnvPath),
    rootDotenvExists: fs.existsSync(rootEnvPath),
    nodeEnv: process.env.NODE_ENV || "development",
    renderService: process.env.RENDER_SERVICE_NAME || null,
    render: Boolean(process.env.RENDER),
    port: process.env.PORT || null,
    geminiKeyConfigured: Boolean(
      String(process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim()
    ),
    cohereKeyConfigured: Boolean(String(process.env.COHERE_API_KEY || "").trim()),
    huggingFaceKeyConfigured: Boolean(String(process.env.HUGGINGFACE_API_KEY || "").trim()),
    firebaseAdminConfigured: hasAdminCredentials(),
    firebasePublicConfigured: hasPublicFirebaseConfig(),
    firebaseApiKeyLoaded: Boolean(String(process.env.FIREBASE_API_KEY || "").trim()),
    firebaseAuthDomainLoaded: Boolean(String(process.env.FIREBASE_AUTH_DOMAIN || "").trim()),
    firebaseProjectIdLoaded: Boolean(String(process.env.FIREBASE_PROJECT_ID || "").trim()),
    firebaseStorageBucketLoaded: Boolean(String(process.env.FIREBASE_STORAGE_BUCKET || "").trim()),
    firebaseMessagingSenderIdLoaded: Boolean(
      String(process.env.FIREBASE_MESSAGING_SENDER_ID || "").trim()
    ),
    firebaseAppIdLoaded: Boolean(String(process.env.FIREBASE_APP_ID || "").trim()),
    encryptionSecretConfigured: Boolean(
      process.env.GEMINI_KEY_ENCRYPTION_SECRET && 
      process.env.GEMINI_KEY_ENCRYPTION_SECRET !== "your_encryption_secret_here"
    ),
  })
);

const geminiKeyRaw = String(
  process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || ""
).trim();
const geminiKeyNormalized = geminiKeyRaw.replace(/^["']|["']$/g, "");
const geminiKeyPresent = Boolean(geminiKeyNormalized && geminiKeyNormalized !== "your_key_here");

// No prefix-based format check: Google issues valid Gemini API keys in
// multiple formats ('AIza...' legacy and 'AQ....' newer AI Studio keys).
// Actual validity is proven by real API calls at request time.

console.log(
  JSON.stringify({
    event: "gemini_key_validation",
    keyPresent: geminiKeyPresent,
    keyLength: geminiKeyNormalized.length,
    hint: !geminiKeyPresent
      ? "GEMINI_API_KEY is missing from environment. Get a key from https://aistudio.google.com/apikey"
      : "GEMINI_API_KEY is configured.",
  })
);

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 25 * 1024 * 1024;
const MAX_FILES = 5;
const MAX_COMBINED_TEXT_LENGTH = 18000;
const HISTORY_LIMIT = 30;
const FREE_SUMMARY_DAILY_LIMIT = 6;
const DEFAULT_FILE_PLACEHOLDER = "document";
const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const supportedFileTypes = {
  ".pdf": ["application/pdf", "application/octet-stream"],
  ".txt": ["text/plain", "application/octet-stream"],
  ".docx": [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/zip",
    "application/octet-stream",
  ],
};

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES },
  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname || "").toLowerCase();
    const allowedMimeTypes = supportedFileTypes[extension];

    if (!allowedMimeTypes || !allowedMimeTypes.includes(file.mimetype)) {
      cb(createHttpError(400, "Only PDF, TXT, and DOCX files are supported."));
      return;
    }

    cb(null, true);
  },
});

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        callback(null, true);
        return;
      }

      if (!allowedOrigins.length || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }

      callback(createHttpError(403, `CORS blocked for origin: ${origin}`));
    },
  })
);
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "..")));

let firstRequestSeen = false;

app.use((req, res, next) => {
  req.requestId = randomUUID();
  req.startedAt = Date.now();
  const isFirstRequestAfterBoot = !firstRequestSeen;
  firstRequestSeen = true;

  console.log(
    JSON.stringify({
      requestId: req.requestId,
      event: "request_started",
      method: req.method,
      url: req.originalUrl,
      origin: req.headers.origin || null,
      userAgent: req.headers["user-agent"] || null,
      bootUptimeMs: req.startedAt - SERVER_BOOTED_AT,
      isFirstRequestAfterBoot,
    })
  );

  res.on("finish", () => {
    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "request_finished",
        method: req.method,
        url: req.originalUrl,
        status: res.statusCode,
        durationMs: Date.now() - req.startedAt,
        bootUptimeMs: Date.now() - SERVER_BOOTED_AT,
      })
    );
  });

  next();
});

function createHttpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function withTimeout(promise, timeoutMs, message) {
  let timeoutId;
  const timeout = new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => {
      const error = createHttpError(504, message);
      error.code = "external_call_timeout";
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function logServerError(error, req, context = "server") {
  const customKey = req?.customApiKey || null;

  console.error(
    JSON.stringify({
      requestId: req?.requestId || null,
      event: "server_error",
      context,
      message: redactSensitiveText(error.message, customKey),
      status: error.status || 500,
      code: error.code || null,
      provider: error.provider || null,
      details: redactSensitiveData(error.details || null, customKey),
      stack: error.stack ? redactSensitiveText(String(error.stack).slice(0, 2000), customKey) : null,
    })
  );
}

function escapeFirestoreTimestamp(timestamp) {
  if (!timestamp) {
    return null;
  }

  if (typeof timestamp.toDate === "function") {
    return timestamp.toDate().toISOString();
  }

  return timestamp;
}

async function requireAuth(req, res, next) {
  try {
    const authorizationHeader = req.headers.authorization || "";
    const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);

    if (!match) {
      throw createHttpError(401, "Authentication is required. Please sign in first.");
    }

    const decodedToken = await withTimeout(
      getFirebaseAuth().verifyIdToken(match[1]),
      15000,
      "Firebase sign-in verification timed out. Please retry."
    );
    req.user = {
      uid: decodedToken.uid,
      email: decodedToken.email || "",
    };

    next();
  } catch (error) {
    if (!error.status) {
      if (error.message.includes("Firebase Admin credentials are missing")) {
        error.status = 500;
      } else {
        error.status = 401;
        error.message = "Your session is invalid or expired. Please sign in again.";
      }
    }

    next(error);
  }
}

async function attachOptionalUser(req, res, next) {
  const authorizationHeader = req.headers.authorization || "";
  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    req.user = null;
    next();
    return;
  }

  const authStartedAt = Date.now();
  console.log(JSON.stringify({ requestId: req.requestId, event: "byok_auth_verify_started" }));
  try {
    const decodedToken = await withTimeout(
      getFirebaseAuth().verifyIdToken(match[1]),
      15000,
      "Firebase sign-in verification timed out. Please retry."
    );
    req.user = {
      uid: decodedToken.uid,
      email: decodedToken.email || "",
    };
    console.log(JSON.stringify({ requestId: req.requestId, event: "byok_auth_verify_finished", durationMs: Date.now() - authStartedAt, ok: true }));
  } catch (error) {
    console.log(JSON.stringify({ requestId: req.requestId, event: "byok_auth_verify_finished", durationMs: Date.now() - authStartedAt, ok: false, status: error.status || null, error: redactSensitiveText(error.message, match[1]) }));
    logServerError(error, req, "optional-auth");
    if (error.code === "external_call_timeout") {
      next(error);
      return;
    }
    req.user = null;
  }

  next();
}

function normalizeText(text) {
  return text.replace(/\s+/g, " ").trim();
}

// Mirrors pdf-parse's default pagerender so extracted text is unchanged while
// we also record which pages contained no extractable text.
async function renderPdfPage(pageData) {
  const textContent = await pageData.getTextContent({
    normalizeWhitespace: false,
    disableCombineTextItems: false,
  });

  let lastY;
  let text = "";

  for (const item of textContent.items) {
    if (lastY === item.transform[5] || !lastY) {
      text += item.str;
    } else {
      text += `\n${item.str}`;
    }
    lastY = item.transform[5];
  }

  return text;
}

async function extractPdfWithPageInfo(buffer) {
  const pageTexts = [];
  const pagerender = async (pageData) => {
    let pageText = "";
    try {
      pageText = await renderPdfPage(pageData);
    } catch {
      pageText = "";
    }
    pageTexts.push(normalizeText(pageText));
    return pageText;
  };

  const { text, numpages } = await pdfParse(buffer, { pagerender });
  const skippedPages = pageTexts
    .map((pageText, index) => (pageText ? null : index + 1))
    .filter((pageNumber) => pageNumber !== null);

  return {
    text: text.trim(),
    skippedPages,
    totalPages: numpages,
  };
}

function formatSkippedPagesWarning(fileName, skippedPages) {
  if (!Array.isArray(skippedPages) || !skippedPages.length) {
    return null;
  }

  const pageLabel = skippedPages.length === 1 ? "page" : "pages";
  const verb = skippedPages.length === 1 ? "was" : "were";
  return `${fileName}: ${pageLabel} ${skippedPages.join(", ")} had no extractable text and ${verb} not included (OCR is not available yet).`;
}

async function extractTextFromFile(file) {
  if (!file) {
    throw createHttpError(400, "Please upload a document before summarizing.");
  }

  const extension = path.extname(file.originalname || "").toLowerCase();

  if (file.mimetype === "text/plain" || extension === ".txt") {
    return {
      text: file.buffer.toString("utf-8").trim(),
      skippedPages: [],
      totalPages: null,
    };
  }

  if (file.mimetype === "application/pdf" || extension === ".pdf") {
    return extractPdfWithPageInfo(file.buffer);
  }

  if (
    file.mimetype ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    extension === ".docx"
  ) {
    const { value } = await mammoth.extractRawText({ buffer: file.buffer });
    return {
      text: value.trim(),
      skippedPages: [],
      totalPages: null,
    };
  }

  throw createHttpError(400, "Unsupported file type.");
}

function buildFileLog(files = []) {
  return (Array.isArray(files) ? files : []).map((file) => ({
    originalName: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
  }));
}

async function extractTextFromFiles(files, requestId = null) {
  if (!Array.isArray(files) || !files.length) {
    throw createHttpError(400, "Please upload at least one document before summarizing.");
  }

  const startedAt = Date.now();
  const fileResults = [];

  for (const file of files) {
    const fileStartedAt = Date.now();
    const extracted = await extractTextFromFile(file);
    const extractedText = normalizeText(extracted.text);
    const skippedPages = Array.isArray(extracted.skippedPages) ? extracted.skippedPages : [];

    console.log(
      JSON.stringify({
        requestId,
        event: "extraction_file_done",
        fileName: file.originalname,
        extension: path.extname(file.originalname || "").toLowerCase(),
        sizeBytes: file.size,
        durationMs: Date.now() - fileStartedAt,
        characterCount: extractedText.length,
        totalPages: extracted.totalPages || null,
        skippedPages,
      })
    );

    if (extractedText) {
      fileResults.push({
        fileName: file.originalname,
        extractedText,
        skippedPages,
      });
    }
  }

  if (!fileResults.length) {
    throw createHttpError(400, "The uploaded document does not contain readable text.");
  }

  const warnings = fileResults
    .map((file) => formatSkippedPagesWarning(file.fileName, file.skippedPages))
    .filter(Boolean);

  const durationMs = Date.now() - startedAt;
  console.log(
    JSON.stringify({
      requestId,
      event: "extraction_total_ms",
      durationMs,
      fileCount: files.length,
      characterCount: fileResults.reduce((total, file) => total + file.extractedText.length, 0),
      warnings,
    })
  );

  return {
    fileName: fileResults.length === 1 ? fileResults[0].fileName : `${fileResults.length} files`,
    fileNames: fileResults.map((file) => file.fileName),
    files: fileResults.map((file) => ({
      fileName: file.fileName,
      characterCount: file.extractedText.length,
      extractedText: file.extractedText,
      skippedPages: file.skippedPages,
    })),
    characterCount: fileResults.reduce((total, file) => total + file.extractedText.length, 0),
    warnings,
  };
}

async function saveSummaryToHistory({ userId, fileName, summary, summaryType }) {
  const db = getFirebaseDb();
  const createdAt = new Date();

  const summaryRecord = {
    userId,
    fileName,
    summary,
    summaryType,
    createdAt,
  };

  const docRef = await db
    .collection("users")
    .doc(userId)
    .collection("summaries")
    .add(summaryRecord);

  return {
    id: docRef.id,
    ...summaryRecord,
    createdAt: createdAt.toISOString(),
  };
}

async function getUserHistory(userId) {
  const db = getFirebaseDb();
  const snapshot = await db
    .collection("users")
    .doc(userId)
    .collection("summaries")
    .orderBy("createdAt", "desc")
    .limit(HISTORY_LIMIT)
    .get();

  return snapshot.docs.map((doc) => {
    const data = doc.data();

    return {
      id: doc.id,
      userId: data.userId,
      fileName: data.fileName,
      summary: data.summary,
      summaryType: data.summaryType,
      createdAt: escapeFirestoreTimestamp(data.createdAt),
    };
  });
}

function getDailyUsageStart() {
  const todayKey = new Date().toISOString().slice(0, 10);
  return new Date(`${todayKey}T00:00:00.000Z`);
}

async function getRemainingDailySummaries(userId) {
  const db = getFirebaseDb();
  const snapshot = await db
    .collection("users")
    .doc(userId)
    .collection("summaries")
    .where("createdAt", ">=", getDailyUsageStart())
    .get();

  return Math.max(FREE_SUMMARY_DAILY_LIMIT - snapshot.size, 0);
}

async function getUserGeminiApiKey(userId) {
  try {
    const db = getFirebaseDb();
    const userDoc = await db.collection("users").doc(userId).get();
    
    if (!userDoc.exists) {
      console.log(
        JSON.stringify({
          event: "byok_key_no_user_doc",
          userId,
        })
      );
      return null;
    }

    if (!userDoc.data().geminiApiKey) {
      console.log(
        JSON.stringify({
          event: "byok_key_field_missing",
          userId,
        })
      );
      return null;
    }

    const encryptedKey = userDoc.data().geminiApiKey;
    
    try {
      return decrypt(encryptedKey);
    } catch (decryptionError) {
      console.error(
        JSON.stringify({
          event: "byok_key_decryption_failed",
          userId,
          error: decryptionError.message,
        })
      );
      // If decryption fails, the key might be corrupted or encryption secret changed
      // Return null to fall back to default key
      return null;
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "byok_key_retrieval_failed",
        userId,
        error: error.message,
      })
    );
    return null;
  }
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "..", "file.html"));
});

app.get("/api/config", (req, res) => {
  res.json({
    firebase: getPublicFirebaseConfig(),
    firebaseConfigured: hasPublicFirebaseConfig(),
    // Public (non-secret) Web3Forms access key used for client-side contact
    // form submission. Web3Forms keys are intentionally public aliases for
    // the destination email address.
    web3formsAccessKey: String(process.env.WEB3FORMS_ACCESS_KEY || "").trim(),
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    requestId: req.requestId,
    nodeEnv: process.env.NODE_ENV || "development",
    renderService: process.env.RENDER_SERVICE_NAME || null,
    providers: {
      gemini: Boolean(
        String(process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim()
      ),
      cohere: Boolean(String(process.env.COHERE_API_KEY || "").trim()),
      huggingFace: Boolean(String(process.env.HUGGINGFACE_API_KEY || "").trim()),
    },
    firebase: {
      publicConfigured: hasPublicFirebaseConfig(),
      adminConfigured: hasAdminCredentials(),
    },
  });
});

app.get("/api/history", requireAuth, async (req, res, next) => {
  try {
    const items = await getUserHistory(req.user.uid);
    res.json({ items });
  } catch (error) {
    next(error);
  }
});

async function validateGeminiApiKey(apiKey, requestId) {
  const validationStartedAt = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  try {
    const url = "https://generativelanguage.googleapis.com/v1beta/models";

    const response = await fetch(url, {
      method: "GET",
      headers: {
        "x-goog-api-key": apiKey,
      },
      signal: controller.signal,
    });
    console.log(JSON.stringify({ requestId, event: "byok_gemini_headers_received", durationMs: Date.now() - validationStartedAt, status: response.status }));

    if (!response.ok) {
      const bodyStartedAt = Date.now();
      const errorText = await response.text();
      console.log(JSON.stringify({ requestId, event: "byok_gemini_error_body_read", durationMs: Date.now() - bodyStartedAt, status: response.status }));
      let errorBody = null;

      try {
        errorBody = errorText ? JSON.parse(errorText) : null;
      } catch {
        errorBody = null;
      }

      const diagnostics = {
        requestId,
        event: "gemini_key_validation_failed",
        status: response.status,
        statusText: response.statusText,
        errorCode: errorBody?.error?.status || null,
        errorMessage: errorBody?.error?.message
          ? redactSensitiveText(String(errorBody.error.message).slice(0, 300), apiKey)
          : null,
        errorReason: errorBody?.error?.details?.[0]?.reason || null,
        errorDetailMessage: errorBody?.error?.details?.[0]?.message
          ? redactSensitiveText(String(errorBody.error.details[0].message).slice(0, 300), apiKey)
          : null,
      };

      console.error(JSON.stringify(diagnostics));

      return {
        valid: false,
        status: response.status,
        errorCode: errorBody?.error?.status || null,
        errorReason: errorBody?.error?.details?.[0]?.reason || null,
        errorMessage: errorBody?.error?.message || null,
      };
    }

    console.log(JSON.stringify({ requestId, event: "byok_gemini_validation_finished", durationMs: Date.now() - validationStartedAt, status: response.status, ok: true }));
    return { valid: true };
  } catch (error) {
    if (error.name === "AbortError") {
      console.error(
        JSON.stringify({
          requestId,
          event: "gemini_key_validation_timeout",
          durationMs: Date.now() - validationStartedAt,
          timeoutMs: 15000,
        })
      );
      return { valid: false, status: 0, errorCode: "timeout", errorMessage: null };
    }

    console.error(
      JSON.stringify({
        requestId,
        event: "gemini_key_validation_error",
        durationMs: Date.now() - validationStartedAt,
        error: redactSensitiveText(error.message, apiKey),
      })
    );
    return { valid: false, status: 0, errorCode: "network_error", errorMessage: null };
  } finally {
    clearTimeout(timeoutId);
  }
}

function describeGeminiKeyValidationFailure(validation) {
  const reason = String(validation.errorReason || "").toLowerCase();
  const code = String(validation.errorCode || "").toLowerCase();
  const message = String(validation.errorMessage || "").toLowerCase();

  if (validation.status === 401 || code === "unauthenticated") {
    return "Google rejected this API key. Please double-check the key you pasted from https://aistudio.google.com/apikey and try again.";
  }

  if (code === "timeout") {
    return "Validating this key took too long. Check your connection and try again.";
  }

  if (
    validation.status === 400 &&
    (code === "invalid_argument" ||
      message.includes("api key") ||
      reason.includes("api key") ||
      reason.includes("service_disabled") ||
      reason.includes("api_key_service_blocked"))
  ) {
    if (reason.includes("service_disabled") || reason.includes("api_key_service_blocked")) {
      return "The Generative Language API is not enabled for the Google project that owns this API key. Enable it at https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com then reconnect.";
    }
    return "Google rejected this API key. Please double-check the key you pasted from https://aistudio.google.com/apikey and try again.";
  }

  if (
    validation.status === 403 ||
    code === "permission_denied" ||
    reason.includes("service_disabled") ||
    reason.includes("api_key_service_blocked")
  ) {
    if (reason.includes("service_disabled") || reason.includes("api_key_service_blocked")) {
      return "The Generative Language API is not enabled for the Google project that owns this API key. Enable it at https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com then reconnect.";
    }

    return "This API key is not allowed to use the Generative Language API. Check the key's restrictions in Google AI Studio or Cloud Console, then try again.";
  }

  if (validation.status === 429 || code === "resource_exhausted") {
    return "This API key has reached its quota or rate limit. Wait a moment in Google AI Studio, then try connecting again.";
  }

  if (validation.status === 0) {
    return "Could not reach Google to verify this API key. Check your connection and try again.";
  }

  if (validation.status >= 500) {
    return "Google's servers returned an error while verifying this key. Please try again in a moment.";
  }

  if (validation.status === 400) {
    return "Google rejected this API key. Please double-check the key you pasted from https://aistudio.google.com/apikey and try again.";
  }

  return "We couldn't connect this Gemini API key. Please check your key and try again.";
}

app.post("/api/settings/gemini-key", attachOptionalUser, async (req, res, next) => {
  try {
    const { apiKey } = req.body;
    
    if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
      throw createHttpError(400, "API key is required.");
    }

    const normalizedKey = apiKey.trim().replace(/^["']|["']$/g, "");

    // No prefix-based rejection: Google issues valid Gemini keys in multiple
    // formats ('AIza...' legacy and 'AQ....' newer AI Studio keys). Validity
    // is decided solely by the real Gemini API call below.

    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "byok_validation_started",
        userId: req.user?.uid || null,
        keyLength: normalizedKey.length,
      })
    );

    const validation = await validateGeminiApiKey(normalizedKey, req.requestId);

    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "byok_validation_result",
        valid: validation.valid,
        status: validation.status || null,
        errorCode: validation.errorCode || null,
        errorReason: validation.errorReason || null,
        errorMessage: validation.errorMessage
          ? redactSensitiveText(String(validation.errorMessage).slice(0, 300), normalizedKey)
          : null,
      })
    );

    if (!validation.valid) {
      throw createHttpError(400, describeGeminiKeyValidationFailure(validation));
    }

    // For authenticated users, persist the encrypted key in Firestore so it
    // survives page reloads and is available across sessions.  Unauthenticated
    // users can still validate & use their key for the current session — the
    // frontend stores it in sessionStorage.
    if (req.user) {
      let encryptedKey;
      const encryptionStartedAt = Date.now();
      try {
        encryptedKey = encrypt(normalizedKey);
        console.log(JSON.stringify({ requestId: req.requestId, event: "byok_encryption_finished", durationMs: Date.now() - encryptionStartedAt, ok: true }));
      } catch (encryptionError) {
        console.error(
          JSON.stringify({
            requestId: req.requestId,
            event: "byok_encryption_failed",
            durationMs: Date.now() - encryptionStartedAt,
            error: redactSensitiveText(encryptionError.message, normalizedKey),
          })
        );
        throw createHttpError(500, "Server encryption configuration is incomplete. Please contact the administrator.");
      }

      const db = getFirebaseDb();
      const firestoreStartedAt = Date.now();
      console.log(JSON.stringify({ requestId: req.requestId, event: "byok_firestore_write_started" }));
      try {
        await withTimeout(
          db.collection("users").doc(req.user.uid).set(
            {
              geminiApiKey: encryptedKey,
              geminiProvider: "gemini",
              updatedAt: new Date(),
            },
            { merge: true }
          ),
          15000,
          "Saving your Gemini key to Firebase timed out. Please retry."
        );
      } catch (error) {
        console.error(JSON.stringify({ requestId: req.requestId, event: "byok_firestore_write_finished", durationMs: Date.now() - firestoreStartedAt, ok: false, status: error.status || null, error: redactSensitiveText(error.message, normalizedKey) }));
        throw error;
      }
      console.log(JSON.stringify({ requestId: req.requestId, event: "byok_firestore_write_finished", durationMs: Date.now() - firestoreStartedAt, ok: true }));

      console.log(
        JSON.stringify({
          requestId: req.requestId,
          event: "byok_key_saved",
          userId: req.user.uid,
        })
      );
    } else {
      console.log(
        JSON.stringify({
          requestId: req.requestId,
          event: "byok_key_validated_guest",
          keyLength: normalizedKey.length,
        })
      );
    }

    res.json({
      success: true,
      message: "Gemini API key connected. Your future AI requests will use your own Gemini API quota.",
    });
  } catch (error) {
    logServerError(error, req, "byok_save");
    next(error);
  }
});

app.get("/api/settings/gemini-key", requireAuth, async (req, res, next) => {
  try {
    const db = getFirebaseDb();
    const userDoc = await db.collection("users").doc(req.user.uid).get();
    
    if (!userDoc.exists || !userDoc.data().geminiApiKey) {
      res.json({
        connected: false,
        provider: null,
      });
      return;
    }

    res.json({
      connected: true,
      provider: "gemini",
    });
  } catch (error) {
    logServerError(error, req, "byok_get");
    next(error);
  }
});

app.delete("/api/settings/gemini-key", requireAuth, async (req, res, next) => {
  try {
    const db = getFirebaseDb();

    // set + merge with FieldValue.delete() is idempotent: it works whether or
    // not the user document/fields exist, and removes the fields entirely
    // instead of leaving null tombstones behind.
    await db
      .collection("users")
      .doc(req.user.uid)
      .set(
        {
          geminiApiKey: FieldValue.delete(),
          geminiProvider: FieldValue.delete(),
          updatedAt: new Date(),
        },
        { merge: true }
      );

    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "byok_key_deleted",
        userId: req.user.uid,
      })
    );

    res.json({
      success: true,
      message: "Gemini API key disconnected. Your requests will use the app's free plan again.",
    });
  } catch (error) {
    logServerError(error, req, "byok_delete");
    next(error);
  }
});

app.post("/api/upload", attachOptionalUser, upload.array("document", MAX_FILES), async (req, res, next) => {
  try {
    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "upload_route_hit",
        userId: req.user?.uid || null,
        files: buildFileLog(req.files),
      })
    );
    const uploadResult = await extractTextFromFiles(req.files, req.requestId);
    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "upload_processed",
        fileName: uploadResult.fileName,
        fileCount: uploadResult.fileNames.length,
        characterCount: uploadResult.characterCount,
        warnings: uploadResult.warnings,
        durationMs: Date.now() - req.startedAt,
      })
    );
    res.json(uploadResult);
  } catch (error) {
    next(error);
  }
});

app.post("/api/summarize", attachOptionalUser, async (req, res, next) => {
  try {
    const summarizeStartedAt = Date.now();
    const {
      text,
      fileName = DEFAULT_FILE_PLACEHOLDER,
      files,
      summaryType = "short",
      language = "English",
    } = req.body;

    const normalizedSummaryType = normalizeSummaryType(summaryType);
    const normalizedLanguage = language && typeof language === "string" ? language.trim() : "English";
    const summaryTargets = Array.isArray(files) && files.length
      ? files
      : [{ fileName, extractedText: text }];

    if (!summaryTargets.length) {
      throw createHttpError(400, "No document text was provided for summarization.");
    }

    const requestedSummaryCount = summaryTargets.filter(
      (target) => typeof target?.extractedText === "string" && target.extractedText.trim()
    ).length;

    const byokLookupStartedAt = Date.now();
    const storedUserKey = req.user ? await getUserGeminiApiKey(req.user.uid) : null;
    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "byok_lookup_timing",
        durationMs: Date.now() - byokLookupStartedAt,
        found: Boolean(storedUserKey),
      })
    );
    // Unauthenticated guests may supply their own Gemini key in the request
    // body (stored in sessionStorage on the client after validation).
    const clientSuppliedKey = !storedUserKey && req.body?.apiKey
      ? String(req.body.apiKey).trim().replace(/^["']|["']$/g, "")
      : null;
    const userKey = storedUserKey || clientSuppliedKey;
    const usingByok = Boolean(userKey);
    const geminiApiKey = userKey || geminiKeyNormalized;

    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "key_source_determined",
        usingByok,
        keySource: usingByok ? "user" : "application",
      })
    );

    if (req.user && requestedSummaryCount > 0 && !usingByok) {
      const remainingSummaries = await getRemainingDailySummaries(req.user.uid);

      if (remainingSummaries <= 0) {
        throw createHttpError(
          429,
          "You've reached today's free limit. Come back tomorrow or use your own Gemini API key."
        );
      }

      if (requestedSummaryCount > remainingSummaries) {
        throw createHttpError(
          429,
          `You have ${remainingSummaries} summar${remainingSummaries === 1 ? "y" : "ies"} remaining today. Select fewer files or try again tomorrow.`
        );
      }
    }

    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "summarize_route_hit",
        userId: req.user?.uid || null,
        fileName,
        summaryType,
        normalizedSummaryType,
        language: normalizedLanguage,
        fileCount: summaryTargets.length,
        textLength: typeof text === "string" ? text.length : null,
        usingByok,
      })
    );
    req.customApiKey = usingByok ? userKey : null;
    const targetKey = usingByok ? userKey : null;
    const results = [];

    for (const target of summaryTargets) {
      const targetStartedAt = Date.now();
      const targetFileName = target?.fileName || DEFAULT_FILE_PLACEHOLDER;
      const targetText = typeof target?.extractedText === "string" ? target.extractedText : "";
      const skippedPages = Array.isArray(target?.skippedPages) ? target.skippedPages : [];
      const extractionWarning = formatSkippedPagesWarning(targetFileName, skippedPages);

      if (!targetText) {
        results.push({
          fileName: targetFileName,
          summaryType: normalizedSummaryType,
          status: "error",
          error: "No readable text was extracted for this file.",
        });
        continue;
      }

      try {
        const summary = await summarizeDocument(
          targetText,
          targetFileName,
          normalizedSummaryType,
          req.requestId,
          normalizedLanguage,
          // Only a genuine user BYOK key is passed as customApiKey. The
          // application key is resolved inside the provider chain so the
          // default path keeps its multi-provider fallback behavior.
          targetKey
        );
        const historyItem = req.user
          ? await saveSummaryToHistory({
              userId: req.user.uid,
              fileName: targetFileName,
              summary,
              summaryType: normalizedSummaryType,
            })
          : null;

        console.log(
          JSON.stringify({
            requestId: req.requestId,
            event: "summarize_file_timing",
            fileName: targetFileName,
            durationMs: Date.now() - targetStartedAt,
            status: "success",
          })
        );

        results.push({
          fileName: targetFileName,
          summaryType: normalizedSummaryType,
          summary,
          status: "success",
          historyItem,
          ...(skippedPages.length ? { skippedPages, extractionWarning } : {}),
        });
      } catch (error) {
        logServerError(error, req, `summarize_file:${targetFileName}`);
        console.log(
          JSON.stringify({
            requestId: req.requestId,
            event: "summarize_file_timing",
            fileName: targetFileName,
            durationMs: Date.now() - targetStartedAt,
            status: "error",
          })
        );
        results.push({
          fileName: targetFileName,
          summaryType: normalizedSummaryType,
          status: "error",
          error: redactSensitiveText(error.message || "This file could not be summarized.", req.customApiKey),
          ...(skippedPages.length ? { skippedPages, extractionWarning } : {}),
        });
      }
    }

    console.log(
      JSON.stringify({
        requestId: req.requestId,
        event: "summarize_completed",
        fileCount: results.length,
        successCount: results.filter((result) => result.status === "success").length,
        errorCount: results.filter((result) => result.status === "error").length,
        durationMs: Date.now() - summarizeStartedAt,
        totalDurationMs: Date.now() - req.startedAt,
        usingByok,
      })
    );

    res.json({ results });
  } catch (error) {
    logServerError(error, req, "summarize_route");
    next(error);
  }
});

app.use("/api", (req, res) => {
  res.status(404).json({
    error: "API route not found.",
  });
});

app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({
        error: "File is too large. Please upload documents smaller than 25 MB each.",
      });
      return;
    }

    if (error.code === "LIMIT_FILE_COUNT") {
      res.status(400).json({
        error: `Please upload no more than ${MAX_FILES} files at a time.`,
      });
      return;
    }
  }

  if (error.message === "Unexpected field") {
    res.status(400).json({
      error: "Invalid upload field. Please use the document upload form.",
    });
    return;
  }

  if (error instanceof SyntaxError && error.type === "entity.parse.failed") {
    res.status(400).json({
      error: "Invalid JSON body. Please check the request payload and try again.",
    });
    return;
  }

  logServerError(error, req);

  const status = error.status || 500;
  const message = redactSensitiveText(
    error.message || "Something went wrong while processing your request.",
    req?.customApiKey || null
  );

  res.status(status).json({
    error: message,
    requestId: req?.requestId || null,
    details: redactSensitiveData(error.details || null, req?.customApiKey || null),
  });
});

process.on("uncaughtException", (error) => {
  logServerError(error, null, "uncaughtException");
});

process.on("unhandledRejection", (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  logServerError(error, null, "unhandledRejection");
});

app.listen(PORT, () => {
  console.log(
    JSON.stringify({
      event: "server_listening",
      port: PORT,
      corsConfigured: allowedOrigins.length > 0,
      allowedOrigins,
    })
  );
});
