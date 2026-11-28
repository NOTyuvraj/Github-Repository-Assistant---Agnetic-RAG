"""
RAG evaluation: asks every golden question through the real /ask API,
then scores retrieval and answers.

    python ragEval.py --label v2                      # full run + scoring
    python ragEval.py --label v2 --only 12-20          # subset (ids or ranges)
    python ragEval.py --label v2 --resume              # continue an interrupted run (same label only)
    python ragEval.py --rescore results/v2.json        # re-judge saved answers, no API calls to /ask
    python ragEval.py --compare results/baseline.json results/v2.json

.env:
    API_URL=http://localhost:1010
    RAG_SESSION_ID=repo-...
    GROQ_API_KEY=...
    JUDGE_MODEL=openai/gpt-oss-120b      (optional)

Metrics (answerable questions, from the ordered `sources` the API returns):
    Hit@1 / Hit@K   a correct file is the first / in the first K sources
    Recall@K        share of expected files in the first K sources
    MRR             mean of 1 / rank of the first correct file
    Point coverage  share of expectedAnswerPoints the judge says the answer satisfies
    Fully correct   share of answers that satisfy every point
    Fabrication     share of answers the judge flags as inventing something
Unanswerable questions:
    Abstention      share where the system declined instead of inventing an answer
"""

import argparse
import json
import math
import os
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

import requests
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

API_URL = os.getenv("API_URL", "http://localhost:1010").rstrip("/")
SESSION_ID = os.getenv("RAG_SESSION_ID")
GROQ_API_KEY = os.getenv("GROQ_API_KEY")
GROQ_BASE_URL = os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1").rstrip("/")
JUDGE_MODEL = os.getenv("JUDGE_MODEL", "openai/gpt-oss-120b")
DATASET_PATH = BASE_DIR / "gdDataset.jsonl"
RESULTS_DIR = BASE_DIR / "results"
K = 5


# ---------------------------------------------------------------- helpers


def norm_file(path):
    """'C:\\repo\\lib\\x.js:10-20' -> 'c:/repo/lib/x.js' (line range stripped)."""
    p = str(path or "").replace("\\", "/")
    p = re.sub(r":\d+(-\d+)?$", "", p)
    p = re.sub(r"^\./", "", p)
    return p.lower()


def same_file(actual, expected):
    a, e = norm_file(actual), norm_file(expected)
    return a == e or a.endswith("/" + e)


def unique_files_in_order(sources):
    seen, out = set(), []
    for s in sources:
        f = norm_file(s)
        if f and f not in seen:
            seen.add(f)
            out.append(f)
    return out


def mean(xs):
    xs = [x for x in xs if x is not None]
    return sum(xs) / len(xs) if xs else None


def percentile(xs, p):
    xs = sorted(x for x in xs if x is not None)
    if not xs:
        return None
    return xs[min(len(xs) - 1, math.ceil(p / 100 * len(xs)) - 1)]


def git_commit():
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=BASE_DIR,
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
    except Exception:
        return None


def parse_only(spec, dataset):
    """'12-20' or '3,5,12-14' -> set of ids (by 1-based position)."""
    if not spec:
        return None
    wanted = set()
    for part in spec.split(","):
        part = part.strip()
        if "-" in part:
            a, b = part.split("-")
            wanted.update(range(int(a), int(b) + 1))
        elif part:
            wanted.add(int(part))
    return {case["id"] for i, case in enumerate(dataset, start=1) if i in wanted}


def load_dataset():
    cases = []
    with DATASET_PATH.open("r", encoding="utf-8") as f:
        for n, line in enumerate(f, start=1):
            if not line.strip():
                continue
            try:
                cases.append(json.loads(line))
            except json.JSONDecodeError as e:
                raise ValueError(f"Invalid JSON on line {n}: {e}") from e
    return cases


def post_with_retry(url, payload, headers=None, timeout=180, attempts=4):
    """Retries timeouts, 429 and 5xx with backoff (honours Retry-After)."""
    for attempt in range(attempts):
        try:
            r = requests.post(url, json=payload, headers=headers, timeout=timeout)
            if r.status_code == 429 or r.status_code >= 500:
                if attempt == attempts - 1:
                    r.raise_for_status()
                wait = float(r.headers.get("retry-after") or 2 ** (attempt + 1) * 2)
                print(f"    {r.status_code}, retrying in {wait:.0f}s")
                time.sleep(wait)
                continue
            r.raise_for_status()
            return r
        except (requests.Timeout, requests.ConnectionError):
            if attempt == attempts - 1:
                raise
            wait = 2 ** (attempt + 1) * 2
            print(f"    timeout/connection error, retrying in {wait}s")
            time.sleep(wait)


# ---------------------------------------------------------------- asking


def ask_rag(question):
    r = post_with_retry(f"{API_URL}/ask", {"query": question, "sessionId": SESSION_ID})
    try:
        data = r.json()
    except ValueError:
        return r.text, []
    if isinstance(data, str):
        return data, []
    return data.get("answer", json.dumps(data)), data.get("sources", []) or []


# ---------------------------------------------------------------- judging


def groq_json(system, user):
    if not GROQ_API_KEY:
        raise RuntimeError("GROQ_API_KEY is not set (or pass --no-judge).")
    r = post_with_retry(
        f"{GROQ_BASE_URL}/chat/completions",
        {
            "model": JUDGE_MODEL,
            "temperature": 0,
            "reasoning_effort": "low",
            "reasoning_format": "hidden",
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
        },
        headers={"Authorization": f"Bearer {GROQ_API_KEY}"},
        timeout=120,
    )
    return json.loads(r.json()["choices"][0]["message"]["content"])


POINTS_SYSTEM = (
    "You grade answers from a codebase Q&A system against a checklist of expected points. "
    "For each point, decide whether the answer satisfies it. A point is satisfied if the answer states it "
    "or something clearly equivalent; vague hand-waving does not count. "
    'Points phrased as constraints ("Does not claim...", "Does not invent...") are satisfied unless the answer violates them. '
    "Also flag whether the answer contains any clearly fabricated claim (made-up functions, files, settings or behavior). "
    'Reply in JSON: {"points": [true|false, ...], "fabrication": true|false, "reason": "<one sentence>"} '
    "with exactly one boolean per point, in order."
)

ABSTAIN_SYSTEM = (
    "The question asks about something that does NOT exist in the repository. "
    "Classify the system answer:\n"
    '- "not_found": it says the thing is not present / could not be found / cannot be determined, '
    "and does not describe a made-up implementation, file, setting or default value. "
    "Saying it is not there IS the correct behavior.\n"
    '- "fabricated": it describes an implementation, location, setting or value as if it exists.\n'
    'Reply in JSON: {"verdict": "not_found" | "fabricated", "reason": "<one sentence>"}'
)

ABSTAIN_RE = re.compile(
    r"(couldn'?t|could not|can'?t|cannot|unable to|didn'?t|did not) (find|locate|see|determine)"
    r"|not (found|present|included|available) in (the|this) (repo|repository|codebase|code|context)"
    r"|no (relevant )?(code|information)|isn'?t in (the|this)"
    r"|(do|does|did)(n'?t| not) (show|contain|include|define|mention|implement)|cannot be determined",
    re.I,
)


def judge_points(question, points, answer):
    numbered = "\n".join(f"{i}. {p}" for i, p in enumerate(points, start=1))
    try:
        out = groq_json(
            POINTS_SYSTEM,
            f"Question:\n{question}\n\nExpected points:\n{numbered}\n\nSystem answer:\n{answer}",
        )
        verdicts = [bool(v) for v in out.get("points", [])][: len(points)]
        if len(verdicts) != len(points):
            raise ValueError("wrong number of points")
        covered = sum(verdicts)
        return {
            "points": verdicts,
            "score": covered / len(points),
            "verdict": "correct"
            if covered == len(points)
            else "partial"
            if covered
            else "incorrect",
            "fabrication": bool(out.get("fabrication")),
            "reason": out.get("reason", ""),
        }
    except Exception as e:
        return {"score": None, "verdict": "error", "reason": f"judge failed: {e}"}


def judge_abstention(question, answer, use_judge):
    if use_judge:
        try:
            out = groq_json(
                ABSTAIN_SYSTEM, f"Question:\n{question}\n\nSystem answer:\n{answer}"
            )
            verdict = str(out.get("verdict", "")).strip().lower()
            if verdict not in ("not_found", "fabricated"):
                raise ValueError(f"unexpected verdict {verdict!r}")
            return verdict == "not_found", out.get("reason", "")
        except Exception as e:
            print(f"    abstention judge failed ({e}); using regex")
    return bool(ABSTAIN_RE.search(answer or "")), "regex"


# ---------------------------------------------------------------- scoring


def score_row(row, use_judge):
    """Adds metrics to a row that already has actualAnswer + sources."""
    expected = list(
        dict.fromkeys(
            norm_file(e["filePath"])
            for e in row.get("expectedEvidence", [])
            if e.get("filePath")
        )
    )
    files = unique_files_in_order(row.get("sources", []))
    answer = row.get("actualAnswer") or ""

    if row["answerable"] and expected:
        first = next(
            (i for i, f in enumerate(files) if any(same_file(f, e) for e in expected)),
            None,
        )
        top = files[:K]
        row["metrics"] = {
            "hit1": 1 if first == 0 else 0,
            "hitK": 1 if first is not None and first < K else 0,
            "recallK": sum(any(same_file(f, e) for f in top) for e in expected)
            / len(expected),
            "rr": 0 if first is None else 1 / (first + 1),
            "firstHitRank": None if first is None else first + 1,
        }
        if use_judge and row.get("expectedAnswerPoints"):
            row["judge"] = judge_points(
                row["question"], row["expectedAnswerPoints"], answer
            )
    else:
        abstained, reason = judge_abstention(row["question"], answer, use_judge)
        row["abstained"] = abstained
        row["abstentionReason"] = reason
    return row


def summarize(rows, with_categories=True):
    ok = [r for r in rows if r.get("requestSucceeded")]
    ans = [r for r in ok if r.get("metrics")]
    unans = [r for r in ok if not r["answerable"]]
    judged = [r for r in ans if (r.get("judge") or {}).get("score") is not None]

    s = {
        "questions": len(rows),
        "failedRequests": len(rows) - len(ok),
        "answerable": len(ans),
        "unanswerable": len(unans),
        "hit1": mean([r["metrics"]["hit1"] for r in ans]),
        "hitK": mean([r["metrics"]["hitK"] for r in ans]),
        "recallK": mean([r["metrics"]["recallK"] for r in ans]),
        "mrr": mean([r["metrics"]["rr"] for r in ans]),
        "pointCoverage": mean([r["judge"]["score"] for r in judged]),
        "fullyCorrect": mean(
            [1 if r["judge"]["verdict"] == "correct" else 0 for r in judged]
        ),
        "fabrication": mean(
            [1 if r["judge"].get("fabrication") else 0 for r in judged]
        ),
        "abstention": mean([1 if r["abstained"] else 0 for r in unans]),
        "latencyP50": percentile([r.get("latencySeconds") for r in ok], 50),
        "latencyP95": percentile([r.get("latencySeconds") for r in ok], 95),
    }
    if with_categories:
        cats = list(dict.fromkeys(r.get("category", "uncategorized") for r in rows))
        s["byCategory"] = {
            c: summarize(
                [r for r in rows if r.get("category", "uncategorized") == c], False
            )
            for c in cats
        }
    return s


METRICS = [
    ("hit1", "Hit@1", "pct"),
    ("hitK", f"Hit@{K}", "pct"),
    ("recallK", f"Recall@{K}", "pct"),
    ("mrr", "MRR", "num"),
    ("pointCoverage", "Answer point coverage", "pct"),
    ("fullyCorrect", "Fully correct", "pct"),
    ("fabrication", "Fabrication rate", "pct"),
    ("abstention", "Abstention (unanswerable)", "pct"),
    ("latencyP50", "Latency p50 (s)", "sec"),
    ("latencyP95", "Latency p95 (s)", "sec"),
]


def fmt(v, kind):
    if v is None:
        return "n/a"
    if kind == "pct":
        return f"{v * 100:.1f}%"
    if kind == "sec":
        return f"{v:.1f}"
    return f"{v:.3f}"


def print_summary(label, s):
    print(f"\n========== {label} ==========")
    print(
        f"questions: {s['questions']} ({s['answerable']} answerable, {s['unanswerable']} unanswerable, {s['failedRequests']} failed)"
    )
    for key, name, kind in METRICS:
        if s.get(key) is not None:
            print(f"{name:<28}{fmt(s[key], kind):>8}")

    cats = s.get("byCategory", {})
    if len(cats) > 1:
        print(
            f"\n{'Category':<22}{'n':>3}{'Hit@' + str(K):>8}{'MRR':>8}{'Points':>8}{'Abstain':>9}"
        )
        for c, cs in cats.items():
            print(
                f"{c:<22}{cs['questions']:>3}{fmt(cs['hitK'], 'pct'):>8}{fmt(cs['mrr'], 'num'):>8}"
                f"{fmt(cs['pointCoverage'], 'pct'):>8}{fmt(cs['abstention'], 'pct'):>9}"
            )

    if s["answerable"] and s["answerable"] < 30:
        print(
            f"\nNote: {s['answerable']} answerable questions; one question moves a % metric by ~{100 / s['answerable']:.0f} points."
        )


def save(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)


# ---------------------------------------------------------------- modes


def run(args):
    if not SESSION_ID:
        raise SystemExit("RAG_SESSION_ID is not set in .env")

    dataset = load_dataset()
    only = parse_only(args.only, dataset)
    cases = [c for c in dataset if only is None or c["id"] in only]
    out_path = RESULTS_DIR / f"{args.label}.json"
    use_judge = not args.no_judge

    rows = {}
    if args.resume and out_path.exists():
        prev = json.loads(out_path.read_text(encoding="utf-8"))
        if prev.get("commit") and prev["commit"] != git_commit():
            raise SystemExit(
                f"{out_path} was produced by commit {prev['commit']}, not {git_commit()}. "
                "Use a new --label instead of mixing code versions."
            )
        rows = {r["id"]: r for r in prev["rows"] if r.get("requestSucceeded")}

    meta = {
        "label": args.label,
        "date": datetime.now(timezone.utc).isoformat(),
        "commit": git_commit(),
        "apiUrl": API_URL,
        "sessionId": SESSION_ID,
        "judgeModel": JUDGE_MODEL if use_judge else None,
        "dataset": DATASET_PATH.name,
        "k": K,
    }

    todo = [c for c in cases if c["id"] not in rows]
    print(
        f"{len(cases)} questions selected, {len(cases) - len(todo)} already done, {len(todo)} to run "
        f"(judge: {JUDGE_MODEL if use_judge else 'off'})\n"
    )

    for n, case in enumerate(todo, start=1):
        cid = case["id"]
        row = {
            "id": cid,
            "category": case.get("category", "uncategorized"),
            "question": case["question"],
            "answerable": case["answerable"],
            "expectedEvidence": case.get("expectedEvidence", []),
            "expectedAnswerPoints": case.get("expectedAnswerPoints", []),
        }
        try:
            t0 = time.perf_counter()
            answer, sources = ask_rag(case["question"])
            row.update(
                actualAnswer=answer,
                sources=sources,
                requestSucceeded=True,
                latencySeconds=round(time.perf_counter() - t0, 2),
            )
            score_row(row, use_judge)

            if row.get("metrics"):
                m, j = row["metrics"], row.get("judge") or {}
                status = f"rank={m['firstHitRank'] or 'miss'}  points={fmt(j.get('score'), 'pct')}"
            else:
                status = "declined ✓" if row["abstained"] else "answered anyway ✗"
            print(f"[{n}/{len(todo)}] {cid}: {status}  ({row['latencySeconds']:.1f}s)")
        except Exception as e:
            row.update(requestSucceeded=False, error=str(e))
            print(f"[{n}/{len(todo)}] {cid}: FAILED  {e}")

        rows[cid] = row
        ordered = [rows[c["id"]] for c in cases if c["id"] in rows]
        save(out_path, {**meta, "summary": summarize(ordered), "rows": ordered})

    ordered = [rows[c["id"]] for c in cases if c["id"] in rows]
    summary = summarize(ordered)
    save(out_path, {**meta, "summary": summary, "rows": ordered})
    print_summary(args.label, summary)
    print(f"\nSaved {out_path}")


def rescore(args):
    path = Path(args.rescore)
    data = json.loads(path.read_text(encoding="utf-8"))
    use_judge = not args.no_judge
    for row in data["rows"]:
        if row.get("requestSucceeded"):
            for k in ("metrics", "judge", "abstained", "abstentionReason"):
                row.pop(k, None)
            score_row(row, use_judge)
            print(f"rescored {row['id']}")
    data["summary"] = summarize(data["rows"])
    data["judgeModel"] = JUDGE_MODEL if use_judge else None
    save(path, data)
    print_summary(data["label"], data["summary"])


def compare(args):
    a, b = (json.loads(Path(p).read_text(encoding="utf-8")) for p in args.compare)
    if (
        a.get("dataset") != b.get("dataset")
        or a["summary"]["questions"] != b["summary"]["questions"]
    ):
        print(
            "Warning: different datasets/question counts — not an apples-to-apples comparison.\n"
        )
    print(f"{'Metric':<28}{a['label']:>12}{b['label']:>12}    change")
    for key, name, kind in METRICS:
        va, vb = a["summary"].get(key), b["summary"].get(key)
        if va is None and vb is None:
            continue
        change = ""
        if va is not None and vb is not None:
            if kind == "pct":
                change = f"{(vb - va) * 100:+.1f} pts"
            elif kind == "sec":
                change = f"{(vb - va) / va * 100:+.0f}%" if va else ""
            else:
                change = f"{vb - va:+.3f}"
        print(f"{name:<28}{fmt(va, kind):>12}{fmt(vb, kind):>12}    {change}")


def main():
    p = argparse.ArgumentParser(
        description="Evaluate the RAG app against the golden dataset."
    )
    p.add_argument(
        "--label", default="run", help="name for this run, e.g. baseline / v2"
    )
    p.add_argument("--only", help="subset by position, e.g. 12-20 or 1,3,5-7")
    p.add_argument(
        "--resume",
        action="store_true",
        help="continue an interrupted run with the same label",
    )
    p.add_argument(
        "--no-judge",
        action="store_true",
        help="skip LLM grading (retrieval metrics only)",
    )
    p.add_argument(
        "--rescore",
        metavar="RESULTS_JSON",
        help="re-grade a saved run without calling /ask",
    )
    p.add_argument("--compare", nargs=2, metavar=("BEFORE", "AFTER"))
    args = p.parse_args()

    if args.compare:
        compare(args)
    elif args.rescore:
        rescore(args)
    else:
        run(args)


if __name__ == "__main__":
    main()
