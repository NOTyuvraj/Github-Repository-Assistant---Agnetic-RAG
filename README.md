# GitHub Repository Assistant — Agentic RAG
 
An AI assistant that ingests a GitHub repository and answers questions about the codebase, citing the files and line ranges it used.
 
**Live:** https://github-repository-assistant-agnetic.vercel.app/
*(Backend runs on Render's free tier — the first request after a while can take ~1 minute while the services wake up.)*
 
---
 
## What it does
 
Paste a GitHub URL → the system clones and indexes the repository → ask questions in plain English → get answers grounded in retrieved code, with the source files and line ranges listed (e.g. `lib/application.js:120-168`).
 
When the answer isn't in the repository, it says so instead of making one up (see [Evaluation](#evaluation)).
 
---
 
## Architecture
 
```
React (Vercel) ──► Express API (Render) ──► Pinecone (vector search)
                        │                └► Voyage AI (embeddings)
                        │                └► Groq (LLM)
                        └──────────────► Python BM25 service (Render)
```
 
### Ingestion pipeline
 
1. **Clone** — clones the repo's default branch (detected by Git, not assumed) into a temp directory with `simple-git`; the clone is deleted afterwards.
2. **Skip unchanged repos** — if the latest commit SHA was already indexed, embedding is skipped and the existing vectors are reused.
3. **Filter** — walks the file tree, skipping `node_modules`, `.git`, lock files and binaries.
4. **Chunk** — splits files by semantic unit, not token count:
   - `.js` / `.ts` — Babel AST parser extracts functions and arrow functions with exact line ranges
   - `.md` — split by headings
   - `.json` — split by top-level keys
5. **Index (two ways)**
   - **Semantic:** chunks are embedded with Voyage AI (`voyage-code-2`, a code-specific model) and stored in Pinecone with metadata (filePath, startLine, endLine, name, text)
   - **Lexical:** the same chunks are sent to a Python BM25 service for keyword search
Concurrent ingests of the same repository are de-duplicated and locked, so two users can't clone and embed the same repo at once.
 
### Retrieval & generation (agentic loop)
 
1. **Hybrid search** — the question is run against both Pinecone (semantic) and BM25 (lexical). Results are merged with **Reciprocal Rank Fusion (RRF)**, so a chunk ranked well by either method — or by both — rises to the top. BM25 catches exact identifiers (`createApplication`, `res.locals`) that embeddings often miss.
2. **Sufficiency check** — an LLM looks at the retrieved code and returns JSON: is this enough to answer, and if not, what's missing and what to search for next.
3. **Reformulate & retry** — if context is insufficient, the suggested query is searched and the results are added to the pool (up to 3 retrieval rounds).
4. **Answer** — the best-ranked chunks that fit a context budget go to the answer model, which responds in Markdown. The API returns `{ answer, sources }`.
### Isolation
 
Each repository + branch is hashed into a deterministic ID that names its Pinecone namespace and BM25 index. Repositories never mix, and re-ingesting the same repo reuses its index instead of duplicating it.
 
---
 
## Evaluation
 
The system is measured against a hand-labeled golden dataset of 20 questions about [`expressjs/express`](https://github.com/expressjs/express). Each question is labeled with the files and symbols that contain the answer, and a checklist of points a correct answer must cover. Two questions ask about things that don't exist in the repo, to test whether the system makes things up.
 
`ragEval.py` sends every question through the live `/ask` API, then scores:
 
- **Retrieval** — Hit@1, Hit@5, Recall@5 and MRR, computed from the ordered sources the API returns
- **Answers** — an LLM judge (`gpt-oss-120b`) checks each expected answer point separately, and flags fabricated claims
- **Refusals** — whether unanswerable questions are correctly declined
### Results
 
| Metric | Score |
|---|---|
| Hit@1 | 61.1% |
| Hit@5 | 83.3% |
| Recall@5 | 78.7% |
| MRR | 0.731 |
| Answer-point coverage | 81.5% |
| Fully correct answers | 61.1% |
| Correct refusal (unanswerable) | 100% (2/2) |
 
| Category | n | Hit@5 | MRR | Point coverage |
|---|---|---|---|---|
| Code understanding | 6 | 100% | 1.000 | 100% |
| Cross-file reasoning | 6 | 83.3% | 0.667 | 91.7% |
| Source navigation | 2 | 50.0% | 0.583 | 41.7% |
| Test discovery | 4 | 75.0% | 0.500 | 58.3% |
 
**Reading these honestly:**
 
- **20 questions is a small set** — each answerable question moves a percentage by ~6 points.
- **Single-function questions are solved; finding a specific file is the weak spot.** Questions like "which tests cover X?" depend on matching file names, which aren't currently part of the chunk text.
- **Known failure:** one test-discovery question retrieved the wrong test file and answered confidently from it, including some invented line numbers.
- **Latency isn't reported** — evaluation runs hit Groq free-tier rate limits, so the timings measured waiting on the rate limiter, not the system.
### Running it
 
```bash
pip install requests python-dotenv
python ragEval.py --label v1                       # ask all questions + score
python ragEval.py --label v1 --no-judge            # ask only (saves judge quota)
python ragEval.py --rescore results/v1.json        # re-grade saved answers
python ragEval.py --compare results/v1.json results/v2.json
```
 
Needs `API_URL`, `RAG_SESSION_ID` and `GROQ_API_KEY` in a `.env` next to the script.
 
---
 
## Tech Stack
 
| Layer | Tech |
|---|---|
| Frontend | React, Vite, Tailwind CSS, react-markdown |
| API | Node.js, Express.js, express-rate-limit |
| Lexical search | Python, FastAPI, BM25 (managed with `uv`) |
| Embeddings | Voyage AI — `voyage-code-2` |
| Vector DB | Pinecone (serverless) |
| LLM | Groq — `gpt-oss-20b` (answers), `gpt-oss-120b` (eval judge) |
| AST parsing | `@babel/parser` |
| Repo cloning | `simple-git` |
| Deployment | Vercel (frontend), Render (API + BM25 service) |
 
---
 
## Project Structure
 
```
server/
├── index.js                     # Express routes, CORS, rate limiting, validation
├── ingestion/
│   ├── cloner.js                # Clone default branch to temp dir
│   ├── filter.js                # Recursive file walker
│   ├── chunker.js               # Routes files to the right chunker
│   ├── embedder.js              # Voyage AI + Pinecone upsert
│   ├── ingestion.orchestrator.js
│   └── subChunker/
│       ├── jsChunker.js         # Babel AST function extraction
│       ├── mdChunker.js         # Heading-based markdown chunking
│       └── jsonChunker.js       # Top-level key chunking
└── retrieval/
    ├── retriever.js             # Embed query + Pinecone search
    ├── hybridRetriever.js       # Semantic + BM25 fused with RRF
    ├── agent.js                 # Agentic retrieval loop
    ├── agentPrompt.js           # Sufficiency-check prompt (JSON)
    └── resultPrompt.js          # Final answer prompt
 
lexical-search/                  # Python BM25 service
├── pyproject.toml
├── uv.lock
└── src/lexical_search/main.py
 
client/
└── src/App.jsx                  # Ingest + chat UI
 
eval/
├── ragEval.py                   # Evaluation harness
└── gdDataset.jsonl              # Golden dataset
```
 
---
 
## Local Setup
 
### Prerequisites
 
- Node.js 18+
- Python with [`uv`](https://docs.astral.sh/uv/)
- Pinecone, Voyage AI and Groq API keys
### 1. Lexical search service
 
```bash
cd lexical-search
uv sync
uv run uvicorn lexical_search.main:app --reload    # runs on http://127.0.0.1:8000
```
 
### 2. Backend
 
```bash
cd server
npm install
```
 
Create `server/.env`:
 
```
GROQ_API_KEY=your_key
VOYAGE_API_KEY=your_key
PINECONE_API_KEY=your_key
PINECONE_INDEX=your_index_name
PINECONE_HOST=your_pinecone_host_url
 
# Optional
LEXICAL_SEARCH_URL=http://127.0.0.1:8000           # BM25 service
ALLOWED_ORIGINS=http://localhost:5173              # comma-separated frontend origins (CORS)
GROQ_MODEL=openai/gpt-oss-20b
DEBUG_RAG=1                                        # log retrieved chunks
```
 
```bash
node index.js                                      # runs on http://localhost:1010
```
 
### 3. Frontend
 
```bash
cd client
npm install
npm run dev
```
 
The frontend calls `http://localhost:1010` in development. For a production build, set `VITE_API_URL` to your backend URL.
 
---
 
## Deployment Notes
 
- **Render (API):** set the variables above, plus `ALLOWED_ORIGINS` = your Vercel URL and `LEXICAL_SEARCH_URL` = your BM25 service URL.
- **Render (BM25 service):** root directory `lexical-search`, build `pip install uv && uv sync --frozen`, start `uv run uvicorn lexical_search.main:app --host 0.0.0.0 --port $PORT`.
- **Vercel (frontend):** root directory `client`, set `VITE_API_URL`. Vite reads it at build time, so redeploy after changing it.
---
 
## Known Limitations
 
- **File types:** only `.js`, `.ts`, `.md` and `.json` are indexed. Other files (`.py`, `.go`, `.tsx`, `.jsx`, `.css`, …) are skipped, so questions about them can't be answered.
- **JS chunking:** handles function declarations and arrow functions; some constructs (class methods, default exports) may be missed.
- **File-name questions:** chunk text doesn't include the file path, so "which file/test covers X?" questions retrieve less reliably (see evaluation).
- **Large Markdown sections:** changelogs like `History.md` can produce very large chunks that crowd out code.
- **BM25 index is in memory:** if the Python service restarts or sleeps, keyword search is empty until the repo is ingested again; questions still work using semantic search alone.
- **Updates:** a repo is re-indexed only when its latest commit changes. Changes to the chunker itself require clearing the stored index.
- **Free tiers:** Render services sleep when idle (slow first request), Groq rate limits cap throughput, and Pinecone's free tier limits vector count for large repos.
---
 
## What I learned
 
**Fixed-size chunking breaks code.** A function split across two chunks loses its signature in one half and its return value in the other. AST-based chunking keeps each function whole, and it meant learning how Babel represents JavaScript's syntax tree.
 
**Embeddings alone miss exact names.** Semantic search finds code that's "about" the question but can rank the exact function named in it low. Adding BM25 and fusing the rankings with RRF fixed that without having to tune score weights.
 
**The agentic loop matters more than it seems.** A single retrieval pass often misses context that a reformulated query finds on the second round.
 
**Measure before claiming.** Building the evaluation harness changed what I thought about the system. The first full run showed 0% correct refusals — but reading the raw answers showed the system was declining correctly, and the *judge* was wrong because of an ambiguously named field in its prompt. Checking the evaluator matters as much as checking the system. The run also showed that 10 questions weren't enough: scores dropped noticeably once the second, harder half was included.
 
