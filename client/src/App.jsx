import { useEffect, useRef, useState } from "react";
import axios from "axios";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Set VITE_API_URL in .env / your host's env settings. No more commenting URLs in and out.
const API_URL =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD
    ? "https://github-repository-assistant-agnetic-rag.onrender.com"
    : "http://localhost:1010");
const GITHUB_RE =
  /^https?:\/\/(www\.)?github\.com\/[\w.-]+\/[\w.-]+?(\.git)?\/?$/i;

// Ingest can be slow (cloning + embedding), and free hosts cold-start.
const api = axios.create({ baseURL: API_URL, timeout: 5 * 60 * 1000 });

function errorMessage(err) {
  if (err.code === "ECONNABORTED")
    return "Request timed out. The server may be waking up or the repo is large. Try again.";
  if (!err.response) return "Can't reach the server. Is the backend running?";
  return err.response.data?.error ?? err.message ?? "Something went wrong.";
}

// Backend may return a plain string or { answer, sources }. Handle both.
function normalizeAnswer(data) {
  if (typeof data === "string") return { content: data, sources: [] };
  return {
    content: data?.answer ?? JSON.stringify(data, null, 2),
    sources: Array.isArray(data?.sources) ? data.sources : [],
  };
}

function loadSession() {
  try {
    return JSON.parse(sessionStorage.getItem("repo-session")) ?? null;
  } catch {
    return null;
  }
}

function saveSession(session) {
  try {
    if (session)
      sessionStorage.setItem("repo-session", JSON.stringify(session));
    else sessionStorage.removeItem("repo-session");
  } catch {
    /* storage unavailable, ignore */
  }
}

function repoName(url) {
  return url
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/(\.git)?\/?$/, "");
}

const markdownComponents = {
  code({ inline, className, children, ...props }) {
    if (inline) {
      return (
        <code
          className="bg-zinc-800 rounded px-1.5 py-0.5 text-sm font-mono"
          {...props}
        >
          {children}
        </code>
      );
    }
    return (
      <pre className="bg-zinc-900 border border-zinc-800 rounded-lg p-4 overflow-x-auto my-3">
        <code className={`text-sm font-mono ${className ?? ""}`} {...props}>
          {children}
        </code>
      </pre>
    );
  },
  p: ({ children }) => <p className="mb-3 last:mb-0 leading-7">{children}</p>,
  ul: ({ children }) => (
    <ul className="list-disc pl-6 mb-3 space-y-1">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="list-decimal pl-6 mb-3 space-y-1">{children}</ol>
  ),
  a: ({ children, href }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="underline text-zinc-300"
    >
      {children}
    </a>
  ),
  h1: ({ children }) => (
    <h3 className="text-lg font-semibold mt-4 mb-2">{children}</h3>
  ),
  h2: ({ children }) => (
    <h3 className="text-lg font-semibold mt-4 mb-2">{children}</h3>
  ),
  h3: ({ children }) => <h4 className="font-semibold mt-3 mb-2">{children}</h4>,
};

export default function App() {
  const [repoURL, setRepoURL] = useState("");
  const [session, setSession] = useState(loadSession); // { sessionId, repo }
  const [ingesting, setIngesting] = useState(false);
  const [ingestError, setIngestError] = useState("");

  const [query, setQuery] = useState("");
  const [messages, setMessages] = useState([]); // { role, content, sources?, error? }
  const [asking, setAsking] = useState(false);

  const bottomRef = useRef(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, asking]);

  const handleIngest = async (e) => {
    e.preventDefault();
    const url = repoURL.trim();

    if (!GITHUB_RE.test(url)) {
      setIngestError(
        "That doesn't look like a GitHub repo URL (https://github.com/owner/repo).",
      );
      return;
    }

    setIngestError("");
    setIngesting(true);

    try {
      const { data } = await api.post("/ingest", { repoURL: url });
      if (!data?.success || !data?.sessionId) {
        throw new Error(data?.error ?? "Ingest failed without a session ID.");
      }
      const next = { sessionId: data.sessionId, repo: repoName(url) };
      setSession(next);
      saveSession(next);
      setMessages([]); // new repo, fresh conversation
      setRepoURL("");
    } catch (err) {
      setIngestError(errorMessage(err));
    } finally {
      setIngesting(false);
    }
  };

  const handleAsk = async (e) => {
    e.preventDefault();
    const q = query.trim();
    if (!q || !session || asking) return;

    setQuery("");
    setMessages((m) => [...m, { role: "user", content: q }]);
    setAsking(true);

    try {
      const { data } = await api.post("/ask", {
        query: q,
        sessionId: session.sessionId,
      });
      setMessages((m) => [
        ...m,
        { role: "assistant", ...normalizeAnswer(data) },
      ]);
    } catch (err) {
      // Session expired on the server (restart, TTL) — make the user re-ingest.
      if (err.response?.status === 404 || err.response?.status === 410) {
        setSession(null);
        saveSession(null);
      }
      setMessages((m) => [
        ...m,
        { role: "assistant", content: errorMessage(err), error: true },
      ]);
    } finally {
      setAsking(false);
    }
  };

  const resetRepo = () => {
    setSession(null);
    saveSession(null);
    setMessages([]);
  };

  return (
    <div className="min-h-screen bg-black text-white px-4 sm:px-6 py-10">
      <div className="w-full max-w-4xl mx-auto space-y-8">
        <header className="text-center space-y-3">
          <h1 className="text-4xl sm:text-5xl font-bold tracking-tight">
            GitHub Repository Assistant
          </h1>
          <p className="text-zinc-500 text-lg">
            Ingest any GitHub repository and chat with its codebase.
          </p>
        </header>

        {/* Repository */}
        <section className="bg-zinc-950 border border-zinc-800 rounded-2xl p-6 sm:p-8">
          <div className="flex items-center justify-between mb-5">
            <h2 className="text-xl font-semibold">Repository</h2>
            {session && (
              <button
                onClick={resetRepo}
                className="text-sm text-zinc-500 hover:text-white transition"
              >
                Clear
              </button>
            )}
          </div>

          {session && !ingesting && (
            <div className="mb-5 flex items-center gap-2 text-sm">
              <span className="h-2 w-2 rounded-full bg-green-400" />
              <span className="text-zinc-400">Indexed:</span>
              <span className="font-mono text-zinc-200">{session.repo}</span>
            </div>
          )}

          <form
            onSubmit={handleIngest}
            className="flex flex-col sm:flex-row gap-3"
          >
            <label htmlFor="repo-url" className="sr-only">
              GitHub repository URL
            </label>
            <input
              id="repo-url"
              type="url"
              placeholder="https://github.com/owner/repo"
              value={repoURL}
              onChange={(e) => {
                setRepoURL(e.target.value);
                if (ingestError) setIngestError("");
              }}
              disabled={ingesting}
              className="flex-1 bg-black border border-zinc-800 rounded-xl px-5 py-3 placeholder:text-zinc-600 outline-none focus:border-white transition disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={ingesting || !repoURL.trim()}
              className="bg-white text-black font-semibold rounded-xl px-7 py-3 hover:bg-zinc-200 active:scale-95 transition disabled:opacity-40 disabled:cursor-not-allowed disabled:active:scale-100"
            >
              {ingesting ? "Indexing…" : session ? "Switch repo" : "Ingest"}
            </button>
          </form>

          {ingesting && (
            <p className="mt-4 text-sm text-zinc-500">
              Cloning and embedding the repo. Big repos can take a few minutes.
            </p>
          )}
          {ingestError && (
            <p className="mt-4 text-sm text-red-400">{ingestError}</p>
          )}
        </section>

        {/* Chat */}
        <section className="bg-zinc-950 border border-zinc-800 rounded-2xl p-6 sm:p-8">
          <h2 className="text-xl font-semibold mb-5">Ask Questions</h2>

          {!session ? (
            <p className="text-zinc-500">Index a repository first.</p>
          ) : (
            <>
              <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-1 mb-5">
                {messages.length === 0 && (
                  <div className="text-zinc-500 text-sm space-y-2">
                    <p>Try something like:</p>
                    {[
                      "What does this project do?",
                      "Where is the entry point?",
                      "How is authentication handled?",
                    ].map((s) => (
                      <button
                        key={s}
                        onClick={() => setQuery(s)}
                        className="block text-left text-zinc-400 hover:text-white transition"
                      >
                        → {s}
                      </button>
                    ))}
                  </div>
                )}

                {messages.map((m, i) =>
                  m.role === "user" ? (
                    <div key={i} className="flex justify-end">
                      <div className="bg-zinc-800 rounded-2xl rounded-br-md px-4 py-2.5 max-w-[85%] whitespace-pre-wrap">
                        {m.content}
                      </div>
                    </div>
                  ) : (
                    <div
                      key={i}
                      className={`border rounded-xl p-5 ${
                        m.error
                          ? "border-red-900 bg-red-950/30 text-red-400"
                          : "border-zinc-800 bg-black text-zinc-200"
                      }`}
                    >
                      {m.error ? (
                        <p>{m.content}</p>
                      ) : (
                        <ReactMarkdown
                          remarkPlugins={[remarkGfm]}
                          components={markdownComponents}
                        >
                          {m.content}
                        </ReactMarkdown>
                      )}

                      {m.sources?.length > 0 && (
                        <div className="mt-4 pt-4 border-t border-zinc-800">
                          <div className="text-xs uppercase tracking-widest text-zinc-500 mb-2">
                            Sources
                          </div>
                          <ul className="space-y-1">
                            {m.sources.map((s, j) => (
                              <li
                                key={j}
                                className="font-mono text-sm text-zinc-400"
                              >
                                {typeof s === "string"
                                  ? s
                                  : (s.path ?? s.file ?? JSON.stringify(s))}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  ),
                )}

                {asking && (
                  <p className="text-zinc-500 animate-pulse">Thinking…</p>
                )}
                <div ref={bottomRef} />
              </div>

              <form
                onSubmit={handleAsk}
                className="flex flex-col sm:flex-row gap-3"
              >
                <label htmlFor="query" className="sr-only">
                  Question about the repository
                </label>
                <input
                  id="query"
                  type="text"
                  placeholder="Ask anything about the repository…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  disabled={asking}
                  className="flex-1 bg-black border border-zinc-800 rounded-xl px-5 py-3 placeholder:text-zinc-600 outline-none focus:border-white transition disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={asking || !query.trim()}
                  className="bg-white text-black font-semibold rounded-xl px-7 py-3 hover:bg-zinc-200 active:scale-95 transition disabled:opacity-40 disabled:cursor-not-allowed disabled:active:scale-100"
                >
                  Ask
                </button>
              </form>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
