import "dotenv/config";

import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { agent } from "./retrieval/agent.js";
import { ingestionOrchestrator } from "./ingestion/ingestion.orchestrator.js";

const PORT = process.env.PORT || 1010;
const IS_PROD = process.env.NODE_ENV === "production";

// Comma-separated, e.g. "https://your-frontend.vercel.app,http://localhost:5173"
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "http://localhost:5173")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Main site + every Vercel preview of this project (…-agnetic-xxxx.vercel.app)
const VERCEL_RE =
  /^https:\/\/github-repository-assistant-agnetic(-[a-z0-9-]+)?\.vercel\.app$/;

app.use(
  cors({
    origin: (origin, cb) =>
      cb(
        null,
        !origin || ALLOWED_ORIGINS.includes(origin) || VERCEL_RE.test(origin),
      ),
  }),
);

const GITHUB_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?\/?$/i;
// No leading "-" so a branch name can never be parsed as a git flag.
const BRANCH_RE = /^(?!-)[\w./-]{1,100}$/;
const MAX_QUERY_LENGTH = 2000;

const app = express();
app.set("trust proxy", 1); // behind Render's proxy; needed for per-IP rate limiting

app.use(cors({ origin: ALLOWED_ORIGINS }));
app.use(express.json({ limit: "20kb" }));

// Ingest is the expensive call (clone + embeddings), so keep it tight.
const ingestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many ingest requests. Try again in a few minutes." },
});

const askLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Slow down — too many questions per minute." },
});

// If two requests ingest the same repo+branch at once, run the work once and
// share the result instead of cloning/embedding twice and racing on the index.
const inFlight = new Map();

function normalizeRepoURL(url) {
  return url
    .trim()
    .replace(/(\.git)?\/?$/, "")
    .toLowerCase();
}

function ingestOnce(repoURL, branch) {
  const key = `${normalizeRepoURL(repoURL)}#${branch ?? ""}`;
  if (!inFlight.has(key)) {
    const job = ingestionOrchestrator(repoURL, branch).finally(() =>
      inFlight.delete(key),
    );
    inFlight.set(key, job);
  }
  return inFlight.get(key);
}

function validateIngestBody(body) {
  const { repoURL, branch } = body ?? {};
  if (typeof repoURL !== "string" || !GITHUB_RE.test(repoURL.trim())) {
    return { error: "repoURL must look like https://github.com/owner/repo" };
  }
  if (
    branch !== undefined &&
    (typeof branch !== "string" || !BRANCH_RE.test(branch))
  ) {
    return { error: "Invalid branch name." };
  }
  return { repoURL: repoURL.trim(), branch };
}

function sendServerError(res, label, err) {
  console.error(`${label}:`, err);
  res.status(500).json({
    error: IS_PROD ? "Something went wrong on the server." : err.message,
  });
}

async function handleIngest(req, res) {
  console.log("Ingest body:", req.body);
  const parsed = validateIngestBody(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });

  try {
    const result = await ingestOnce(parsed.repoURL, undefined);
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendServerError(res, "Ingest error", err);
  }
}

app.get("/health", (_req, res) => res.json({ ok: true }));

// /refresh was a copy of /ingest. The orchestrator already detects whether
// the commit changed ("updated"), so both routes share one handler.
app.post("/ingest", ingestLimiter, handleIngest);
app.post("/refresh", ingestLimiter, handleIngest);

app.post("/ask", askLimiter, async (req, res) => {
  const { query, sessionId } = req.body ?? {};

  if (typeof query !== "string" || !query.trim()) {
    return res.status(400).json({ error: "query is required" });
  }
  if (query.length > MAX_QUERY_LENGTH) {
    return res
      .status(400)
      .json({ error: `query must be under ${MAX_QUERY_LENGTH} characters` });
  }
  if (typeof sessionId !== "string" || !sessionId) {
    return res
      .status(400)
      .json({ error: "sessionId is required. Ingest a repo first." });
  }

  try {
    const result = await agent(query.trim(), sessionId);
    // Always send JSON so the client gets one consistent shape.
    return res.json(typeof result === "string" ? { answer: result } : result);
  } catch (err) {
    return sendServerError(res, "Ask error", err);
  }
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
