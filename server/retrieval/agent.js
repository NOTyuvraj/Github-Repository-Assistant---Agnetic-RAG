import { evalPrompt } from "./agentPrompt.js";
import { answerPrompt } from "./resultPrompt.js";
import { hybridRetriever } from "./hybridRetriever.js";
import Groq from "groq-sdk";
import PQueue from "p-queue";

const MODEL = process.env.GROQ_MODEL ?? "openai/gpt-oss-20b";
const DEBUG = process.env.DEBUG_RAG === "1";

const MAX_ITERATIONS = 3;

// What the evaluator sees (it only needs enough to judge sufficiency).
const EVAL_MAX_CHUNKS = 6;
const EVAL_CHARS_PER_CHUNK = 1500;

// What the answer model sees. Budget in characters (~4 chars per token).
// Raise this if your Groq tier allows more tokens per minute.
const ANSWER_CHAR_BUDGET = Number(process.env.ANSWER_CHAR_BUDGET ?? 14000);
const ANSWER_MAX_CHUNKS = 8;

// The Groq SDK already retries 429 / 5xx with backoff and honours retry-after.
// That replaces the hand-rolled retry loop (which also retried 400s pointlessly).
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY, maxRetries: 4 });

// Small concurrency cap instead of a global "one call per 8 seconds" choke.
const groqQueue = new PQueue({
  concurrency: Number(process.env.GROQ_CONCURRENCY ?? 2),
});

const callLLM = (messages, options = {}) =>
  groqQueue.add(() =>
    groq.chat.completions.create({ model: MODEL, messages, ...options }),
  );

const meta = (chunk) => chunk.metadata ?? chunk;

const chunkKey = (chunk) => {
  const m = meta(chunk);
  return `${m.filePath}:${m.startLine}-${m.endLine}`;
};

const withText = (chunk, text) => ({
  ...chunk,
  metadata: { ...meta(chunk), text },
});

/*
 * Pool of every chunk retrieved across iterations, ranked with reciprocal
 * rank fusion: a chunk ranked high in any search, or found by several
 * searches, rises to the top. Fixes the old slice(-N), which took the
 * LAST chunks added (the lowest ranked) instead of the best ones.
 */
const addToPool = (pool, results) => {
  results.forEach((chunk, rank) => {
    const key = chunkKey(chunk);
    const entry = pool.get(key) ?? { chunk, score: 0 };
    entry.score += 1 / (60 + rank);
    pool.set(key, entry);
  });
};

const rankedChunks = (pool) =>
  [...pool.values()].sort((a, b) => b.score - a.score).map((e) => e.chunk);

/*
 * Take whole chunks, best first, until the character budget is used.
 * Half a function is worse than no function, so chunks are only cut
 * when the very first one alone is over budget.
 */
const pickWithinBudget = (chunks, budget, maxChunks) => {
  const picked = [];
  let used = 0;

  for (const chunk of chunks) {
    if (picked.length >= maxChunks) break;
    const text = meta(chunk).text ?? "";

    if (used + text.length <= budget) {
      picked.push(chunk);
      used += text.length;
    } else if (picked.length === 0) {
      picked.push(withText(chunk, `${text.slice(0, budget)}\n// ...truncated`));
      break;
    }
    // Otherwise skip it and try smaller chunks further down.
  }

  return picked;
};

const evaluatorChunks = (chunks) =>
  chunks.slice(0, EVAL_MAX_CHUNKS).map((chunk) => {
    const text = meta(chunk).text ?? "";
    return text.length > EVAL_CHARS_PER_CHUNK
      ? withText(
          chunk,
          `${text.slice(0, EVAL_CHARS_PER_CHUNK)}\n// ...truncated`,
        )
      : chunk;
  });

/*
 * Never let a malformed evaluator reply crash the request.
 * If it can't be parsed, stop searching and answer with what we have.
 */
const parseEvaluation = (content) => {
  try {
    const cleaned = (content ?? "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    const parsed = JSON.parse(cleaned);
    return {
      sufficient: Boolean(parsed.sufficient),
      searchQuery:
        typeof parsed.searchQuery === "string" ? parsed.searchQuery.trim() : "",
      missing: parsed.missing ?? null,
    };
  } catch {
    console.warn("Evaluator returned invalid JSON:", content);
    return { sufficient: true, searchQuery: "", missing: null };
  }
};

/*
 * Turn a follow-up ("where is that called?") into a standalone search
 * query using recent conversation turns. Skipped on the first question.
 * (You were importing reformulatePrompt but never using it. This does that
 * job; swap your prompt in here if you prefer it.)
 */
const toStandaloneQuery = async (query, history) => {
  if (!history.length) return query;

  const transcript = history
    .slice(-6)
    .map((m) => `${m.role}: ${String(m.content).slice(0, 800)}`)
    .join("\n");

  try {
    const res = await callLLM(
      [
        {
          role: "system",
          content:
            "Rewrite the user's latest question as a standalone search query about the codebase. " +
            "Resolve references like 'it', 'that function' or 'this file' using the conversation. " +
            "Reply with the query only, no explanation.",
        },
        {
          role: "user",
          content: `Conversation:\n${transcript}\n\nLatest question: ${query}`,
        },
      ],
      { reasoning_effort: "low" },
    );
    return res.choices[0].message.content?.trim() || query;
  } catch (err) {
    console.warn("Query reformulation failed, using raw query:", err.message);
    return query;
  }
};

const sourcesFrom = (chunks) => [
  ...new Set(
    chunks.map((c) => {
      const m = meta(c);
      return m.startLine != null
        ? `${m.filePath}:${m.startLine}-${m.endLine}`
        : m.filePath;
    }),
  ),
];

const logChunks = (label, chunks) => {
  if (!DEBUG) return;
  console.log(`\n========== ${label} ==========`);
  chunks.forEach((chunk, i) => {
    const m = meta(chunk);
    console.log({
      rank: i + 1,
      filePath: m.filePath,
      name: m.name,
      lines: `${m.startLine}-${m.endLine}`,
      score: chunk.score,
      preview: m.text?.slice(0, 150),
    });
  });
};

/**
 * @param {string} query     the user's question
 * @param {string} sessionId the repo index ID
 * @param {{role: "user"|"assistant", content: string}[]} history earlier turns
 * @returns {Promise<{answer: string, sources: string[]}>}
 */
export const agent = async (query, sessionId, history = []) => {
  const standalone = await toStandaloneQuery(query, history);
  const pool = new Map();
  const triedQueries = new Set();
  let searchQuery = standalone;
  let contextSufficient = false; // did the evaluator ever say the context covers the question?

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    triedQueries.add(searchQuery.toLowerCase());

    const { results = [] } = await hybridRetriever(searchQuery, sessionId);
    logChunks(`RETRIEVAL ${i + 1}: ${searchQuery}`, results);
    addToPool(pool, results);

    // Last iteration: no point asking whether to search again.
    if (i === MAX_ITERATIONS - 1) break;

    const evalResponse = await callLLM(
      [
        {
          role: "system",
          content: evalPrompt(evaluatorChunks(rankedChunks(pool)), standalone),
        },
        { role: "user", content: `Question: ${standalone}` },
      ],
      {
        response_format: { type: "json_object" },
        reasoning_effort: "low",
        reasoning_format: "hidden", // required by Groq when using JSON mode
      },
    );

    const evaluation = parseEvaluation(evalResponse.choices[0].message.content);
    if (DEBUG) console.log("EVALUATION:", evaluation);

    if (evaluation.sufficient) {
      contextSufficient = true;
      break;
    }

    // Stop if the evaluator has nothing new to search for.
    const next = evaluation.searchQuery;
    if (!next || triedQueries.has(next.toLowerCase())) break;
    searchQuery = next;
  }

  const contextChunks = pickWithinBudget(
    rankedChunks(pool),
    ANSWER_CHAR_BUDGET,
    ANSWER_MAX_CHUNKS,
  );
  logChunks("ANSWER CONTEXT", contextChunks);

  if (contextChunks.length === 0) {
    return {
      answer:
        "I couldn't find any code in this repository related to that question. Try rephrasing it or naming a file or function.",
      sources: [],
    };
  }

  // Retrieval always returns *something*, even when nothing relevant exists.
  // Without these rules the model fills the gap from general knowledge of the
  // library and confidently describes code that isn't there.
  const groundingRules = [
    "",
    "GROUNDING RULES (these override anything above):",
    "- Answer ONLY from the code context provided. Do not use general knowledge about this library or framework.",
    "- If the context does not contain what the question asks about, say plainly that you could not find it in this repository. " +
      "Do not describe how it might work, and do not invent functions, files, settings or default values.",
    "- If the context covers only part of the question, answer that part and say which part you could not find.",
    "- If something is implemented in an external dependency rather than this repository, say so instead of describing its internals.",
    "- Mention the file paths your answer is based on.",
  ];
  if (!contextSufficient) {
    groundingRules.push(
      "- NOTE: the retrieval step judged this context as likely insufficient for the question. " +
        "Be especially careful: unless the context clearly answers it, say you could not find it.",
    );
  }

  const response = await callLLM([
    {
      role: "system",
      content:
        answerPrompt(query, contextChunks) + "\n" + groundingRules.join("\n"),
    },
    // Recent turns so the answer can reference what was already said.
    ...history.slice(-6).map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: String(m.content).slice(0, 2000),
    })),
    { role: "user", content: `Query: ${query}` },
  ]);

  return {
    answer: response.choices[0].message.content?.trim() ?? "",
    sources: sourcesFrom(contextChunks),
  };
};
