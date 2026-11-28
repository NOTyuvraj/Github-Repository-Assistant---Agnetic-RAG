import axios from "axios";
import { retriever } from "./retriever.js";

const LEXICAL_SEARCH_URL =
  process.env.LEXICAL_SEARCH_URL || "http://127.0.0.1:8000";
const DEBUG = process.env.DEBUG_RAG === "1";

const RRF_K = 60;

// Pull a wide candidate list from each retriever, then fuse and keep the best.
// Fusing two top-5 lists means a chunk ranked #6 by both retrievers (which
// is often the right answer) is never even considered.
const CANDIDATES_PER_RETRIEVER = Number(process.env.RAG_CANDIDATES ?? 20);
const TOP_K = Number(process.env.RAG_TOP_K ?? 8);

// Code questions are full of exact identifiers (function names, env vars,
// routes), which BM25 matches better than embeddings. Nudge lexical up a bit.
// 1.0 / 1.0 = plain RRF. Tune with a few real questions.
const SEMANTIC_WEIGHT = Number(process.env.RAG_SEMANTIC_WEIGHT ?? 1.0);
const LEXICAL_WEIGHT = Number(process.env.RAG_LEXICAL_WEIGHT ?? 1.2);

const LEXICAL_TIMEOUT_MS = 8000;

const normalizePath = (p) => p?.replace(/\\/g, "/");

const getChunkKey = (metadata) =>
  `${normalizePath(metadata.filePath)}:${metadata.startLine}-${metadata.endLine}`;

const searchLexical = async (query, sessionId) => {
  const { data } = await axios.post(
    `${LEXICAL_SEARCH_URL}/search`,
    { query, sessionId, topK: CANDIDATES_PER_RETRIEVER },
    { timeout: LEXICAL_TIMEOUT_MS },
  );

  if (!Array.isArray(data?.results)) {
    throw new Error(
      `Lexical search returned no results array: ${JSON.stringify(data).slice(0, 300)}`,
    );
  }
  return data.results;
};

const searchSemantic = async (query, sessionId) => {
  // NOTE: pass the candidate count through if your retriever accepts it.
  const results = await retriever(query, sessionId, CANDIDATES_PER_RETRIEVER);
  if (!Array.isArray(results)) {
    throw new Error("Semantic retriever did not return an array.");
  }
  return results;
};

export const hybridRetriever = async (query, sessionId) => {
  // If one retriever is down, answer with the other instead of failing the request.
  const [semantic, lexical] = await Promise.allSettled([
    searchSemantic(query, sessionId),
    searchLexical(query, sessionId),
  ]);

  if (semantic.status === "rejected" && lexical.status === "rejected") {
    console.error("Semantic search failed:", semantic.reason);
    console.error("Lexical search failed:", lexical.reason);
    throw new Error("Both retrievers failed.");
  }
  if (semantic.status === "rejected") {
    console.warn(
      "Semantic search failed, using lexical only:",
      semantic.reason?.message,
    );
  }
  if (lexical.status === "rejected") {
    console.warn(
      "Lexical search failed, using semantic only:",
      lexical.reason?.message,
    );
  }

  const fused = new Map();

  const addResults = (results, source, weight) => {
    results.forEach((result, index) => {
      const raw = result.metadata ?? result;
      // Normalize the path on the metadata itself, so every downstream
      // consumer (agent.js dedupe, sources shown to the user) sees "a/b.js",
      // never "a\\b.js".
      const metadata = { ...raw, filePath: normalizePath(raw.filePath) };
      const key = getChunkKey(metadata);

      if (!fused.has(key)) {
        fused.set(key, {
          metadata,
          score: 0,
          semanticRank: null,
          lexicalRank: null,
        });
      }

      const item = fused.get(key);
      item.score += weight / (RRF_K + index + 1);
      item[source] = index + 1;

      // Prefer the semantic result's metadata when a chunk appears in both,
      // but never lose text that only the lexical side returned.
      if (source === "semanticRank") {
        item.metadata = {
          ...item.metadata,
          ...metadata,
          text: metadata.text ?? item.metadata.text,
        };
      }
    });
  };

  if (semantic.status === "fulfilled")
    addResults(semantic.value, "semanticRank", SEMANTIC_WEIGHT);
  if (lexical.status === "fulfilled")
    addResults(lexical.value, "lexicalRank", LEXICAL_WEIGHT);

  const results = [...fused.values()]
    .filter((r) => r.metadata.text) // a chunk with no text is useless to the LLM
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K);

  if (DEBUG) {
    console.log(`\n========== RRF RESULTS: ${query} ==========`);
    results.forEach((r, i) =>
      console.log({
        rank: i + 1,
        filePath: r.metadata.filePath,
        name: r.metadata.name,
        lines: `${r.metadata.startLine}-${r.metadata.endLine}`,
        rrfScore: r.score.toFixed(4),
        semanticRank: r.semanticRank,
        lexicalRank: r.lexicalRank,
      }),
    );
  }

  return { results };
};
