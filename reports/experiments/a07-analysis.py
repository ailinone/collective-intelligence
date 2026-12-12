#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""A07 analysis — the coordination dividend (pre-registered §8 of
A07-PREREGISTRATION.md, plus the pre-run amendments recorded in the run
report: A8≡A9 collapsed, causal ladder re-pointed, 4-config buckets).

FROZEN CONVENTIONS (declared before any A07 arm data existed; aligned
with the parallel prereg amendment PR #877 F1-F4, adopted here):
  - CONFIRMATORY task-level correctness (McNemar): AND-collapse — an
    arm passes a task only if ALL its reps pass (F3). This is stricter
    than majority and punishes variance, applied symmetrically to every
    arm (A0 with 3 reps AND-collapses over 3; collectives over 3).
    Sensitivity analyses (pre-declared): OR-collapse (any rep passes)
    and majority-of-reps with 1-1-tie→fail.
  - Offline ladder arms derived from A0's 3 reps per task:
      A3n  (self-consistency majority@3)  = modal extracted ANSWER across
                                            the 3 reps, checked by F08
                                            (majority-of-answer, not of
                                            pass — a tautology otherwise)
      A4v-approx (verifier-selection@3)   = any rep passes the F08 checker
                                            (FINAL-line strict semantics)
      A12  (oracle headroom, diagnostic)  = any rep passes under the
                                            PERMISSIVE full-text fallback
    A4v-approx under-estimates a runtime generate→check→repair loop (it
    cannot repair); A12 over-estimates any deployable selector.
  - Primary comparisons (Holm, 2): D1 = A8 − A0, D2 = A8 − A4v-approx,
    both AND-collapsed.
  - Tier-2 "coordination dividend" (F1): CD = A8 − per-task OR over the
    attribution controls {A2v, A3n, A4v-approx} (AND-collapsed each).
    A significant D1 with null CD is a verification/sampling/compute
    dividend, never a coordination claim (§9 re-keyed).
  - Power (F2): 40 tasks × 3 reps AND-collapsed → 40 paired binary obs;
    ~37% power at +10pp MDE, ~80% at ≈+17pp (detectable effect) —
    reported with every run; under +17pp effects are directional only.
  - Non-inferiority (F4): any 'equally good, cheaper' claim requires the
    one-sided 95% CI lower bound of the correctness delta > −5pp.
  - Bootstrap: 10k resamples, task-clustered (resample the 40 tasks with
    replacement, difference of mean task-level pass fractions — the
    continuous version — for the CI; McNemar uses the AND-collapsed
    binary version).
  - Intention to treat (prereg §8: "Errors/timeouts/provider failures count
    as incorrect (ITT); no rep is ever dropped"): a row that is [DEGRADED],
    contaminated or simply failing is a FAILED rep, and a planned rep with
    no row at all (--reps per task per arm, default 3) is a FAILED rep too.
    A task that an arm never attempted is listed, never silently dropped
    from the arm's own table; a paired comparison covers the tasks both arms
    attempted and says how many each side lacks.
  - Power is computed here, by the exact McNemar test, under the
    pre-registered assumptions (discordant fraction 0.30, p10:p01 = 2:1, i.e.
    +10pp). The hard-coded "~37% at 80 pairs" of the first version was wrong
    (CI4-F08): n=40 pairs give about 13%.
  - The calibration gate is the one of Amendment #8 (prereg §14): the easy
    anchors 117/120/123 pass at least 6 of 9 observations and the
    discriminative core (134,133,131,132,146,152,150) lands in [20%, 85%].
  - Provenance: the SHA-256 of the protocol, the answer specs (dataset), the
    checker, this script and every input file is printed and written to the
    --artifact file, so a run states exactly what it was computed from.

Usage (run from reports/experiments/):
  python3 a07-analysis.py \
      --singles  a07_singles_tails.csv \
      --consensus a07_consensus_tails.csv \
      [--critique a07_critique_tails.csv] \
      [--calibration a07_calibration_tails.csv] \
      --a0 <model_id> [--a0b <model_id>] \
      [--executions execs.csv] [--prices snapshot.json] \
      [--reps 3] [--artifact a07-analysis-result.json]

The tails CSVs come from the export-answer-tails workflow action; the
executions CSV from the SQL export (columns must include execution_mode,
strategy, model, task_index, repetition, cost_usd, total_tokens, success);
the price snapshot from snapshot-model-prices.ts output.
"""
import argparse
import csv
import gzip
import hashlib
import json
import math
import os
import platform
import random
import re
import sys
from collections import defaultdict

from c3_answer_specs import SPECS_A07, SPECS_ALL

# Same semantics as the frozen F08 checker — import its internals rather
# than duplicating the extraction rules a third time. The module filename
# has dashes (frozen artifact naming), so import it by path (run from
# reports/experiments/).
import importlib.util as _ilu
_spec = _ilu.spec_from_file_location('c3_objective_checker', __file__.replace('a07-analysis.py', 'c3-objective-checker.py'))
_coc = _ilu.module_from_spec(_spec)
_spec.loader.exec_module(_coc)
CONTAMINATION_MARKERS = _coc.CONTAMINATION_MARKERS
extract_final = _coc.extract_final
check = _coc.check

A07_TASKS = sorted(SPECS_A07.keys())


# ─── row scoring (mirrors c3_objective_checker.main) ────────────────────────

def score_row(r, universe=SPECS_A07):
    """→ 'pass' | 'fail' | 'degraded' | 'contaminated' (None: not a task of `universe`)."""
    t = int(r['task_index'])
    if t not in universe:
        return None
    text = (r.get('answer_tail') or '').strip()
    if text.startswith('[DEGRADED]'):
        return 'degraded'
    if any(m in text.lower() for m in CONTAMINATION_MARKERS):
        return 'contaminated'
    has_final = re.search(r'FINAL:', text, re.IGNORECASE) is not None
    ans = extract_final(text)
    return 'pass' if check(t, ans, text, has_final) else 'fail'


def score_row_permissive(r):
    """A12 oracle variant: pass if the regex/numeric spec matches ANYWHERE
    in the tail (negation-guarded), not just the FINAL line/token."""
    t = int(r['task_index'])
    if t not in SPECS_A07:
        return None
    kind, a, b = SPECS_A07[t]
    text = (r.get('answer_tail') or '').strip()
    if not text or text.startswith('[DEGRADED]'):
        return 'fail'
    if kind == 'regex':
        flags = re.IGNORECASE if b == 'i' else 0
        return 'pass' if _coc._match_not_negated(a, flags, text) else 'fail'
    # numeric/string: the strict extraction is already the generous reading
    return score_row(r)


def load_tails(path):
    rows = []
    with open(path, newline='') as handle:
        for r in csv.DictReader(handle):
            if r.get('phase') != 'frozen':
                continue
            if int(r['task_index']) not in SPECS_A07:
                continue  # calibration rows handled separately if given
            rows.append(r)
    return rows


# ─── arm aggregation ─────────────────────────────────────────────────────────

def rep_passes(rows, arm_key, arm_val, scorer=score_row, planned_reps=None):
    """{task_index: [bool per planned rep]} for rows where arm_key == arm_val.

    Intention to treat (prereg §8): every row of the arm is a rep; a row that
    is degraded, contaminated or failing is a False rep, never a dropped one.
    With `planned_reps`, a task that has fewer rows than planned is padded
    with False (a rep that never reported is a failure). A task with no row
    at all is not invented here: see unattempted().
    """
    per_task = defaultdict(list)
    for r in rows:
        if r.get(arm_key) != arm_val:
            continue
        s = scorer(r)
        if s is None:
            continue
        per_task[int(r['task_index'])].append(s == 'pass')
    if planned_reps:
        for reps in per_task.values():
            reps.extend([False] * (planned_reps - len(reps)))
    return per_task


def unattempted(per_task, tasks=None):
    """Tasks of the confirmatory set an arm has no row for (reported, never hidden)."""
    return sorted(set(tasks if tasks is not None else A07_TASKS) - set(per_task))


def task_level(per_task, convention='majority'):
    """→ {task: bool} under the frozen convention (see module docstring)."""
    out = {}
    for t, reps in per_task.items():
        frac = sum(reps) / len(reps) if reps else 0.0
        if convention == 'majority':
            out[t] = frac > 0.5  # ties (1-1 on 2 reps) → False, conservative
        elif convention == 'all':
            out[t] = all(reps)
        elif convention == 'any':
            out[t] = any(reps)
    return out


# ─── statistics ──────────────────────────────────────────────────────────────

def mcnemar_exact_p(b, c):
    """Two-sided exact binomial p for b vs c discordant pairs."""
    n = b + c
    if n == 0:
        return 1.0
    p_val = sum(math.comb(n, k) for k in range(0, min(b, c) + 1)) * (0.5 ** n) * 2
    return min(1.0, p_val)


def mcnemar_exact(x, y):
    """Exact McNemar on two paired binary vectors. Returns (b, c, p).
    b = tasks x pass & y fail; c = tasks x fail & y pass. p from the exact
    binomial test on b vs b+c (two-sided, 2*min-tail, includes the point)."""
    b = sum(1 for xi, yi in zip(x, y) if xi and not yi)
    c = sum(1 for xi, yi in zip(x, y) if not xi and yi)
    return b, c, mcnemar_exact_p(b, c)


PREREG_DISCORDANT = 0.30  # prereg §8: discordant fraction of the pairs
PREREG_RATIO = 2.0  # prereg §8: p10:p01 = 2:1 in favour of the collective (a true +10pp)


def mcnemar_power(n_pairs, discordant=PREREG_DISCORDANT, ratio=PREREG_RATIO, alpha=0.05):
    """Exact power of the two-sided exact McNemar test with n_pairs paired
    binary observations, a fraction `discordant` of them discordant, split
    p10:p01 = ratio:1. Enumerates the discordant count and the split, no
    simulation, no normal approximation."""
    q = ratio / (1.0 + ratio)  # P(a discordant pair favours x)
    total = 0.0
    for d in range(n_pairs + 1):
        weight = math.comb(n_pairs, d) * discordant ** d * (1.0 - discordant) ** (n_pairs - d)
        if weight < 1e-15:
            continue
        rejected = 0.0
        for b in range(d + 1):
            if mcnemar_exact_p(b, d - b) <= alpha:
                rejected += math.comb(d, b) * q ** b * (1.0 - q) ** (d - b)
        total += weight * rejected
    return total


def mcnemar_mde(n_pairs, target=0.80, discordant=PREREG_DISCORDANT, alpha=0.05):
    """Smallest true difference (absolute, in 1pp steps) the test detects with
    `target` power at this discordant fraction; None if no difference does."""
    for step in range(1, int(discordant * 100) + 1):
        delta = step / 100.0
        p10 = (discordant + delta) / 2.0
        p01 = discordant - p10
        if p01 <= 0:
            return None
        if mcnemar_power(n_pairs, discordant, p10 / p01, alpha) >= target:
            return delta
    return None


def holm(pvals):
    """Holm-Bonferroni: returns adjusted p-values in original order."""
    m = len(pvals)
    order = sorted(range(m), key=lambda i: pvals[i])
    adj = [0.0] * m
    prev = 0.0
    for rank, i in enumerate(order):
        val = (m - rank) * pvals[i]
        val = max(val, prev)  # monotonicity
        adj[i] = min(1.0, val)
        prev = adj[i]
    return adj


def bootstrap_ci_diff(per_task_x, per_task_y, iters=10000, seed=20261023):
    """95% CI of mean(frac_x) - mean(frac_y), task-clustered."""
    tasks = sorted(set(per_task_x) | set(per_task_y))
    if not tasks:
        raise ValueError('bootstrap_ci_diff: no tasks in either arm')
    diffs = []
    for t in tasks:
        fx = per_task_x.get(t, [])
        fy = per_task_y.get(t, [])
        diffs.append(
            (sum(fx) / len(fx) if fx else 0.0) - (sum(fy) / len(fy) if fy else 0.0)
        )
    rng = random.Random(seed)
    n = len(diffs)
    means = []
    for _ in range(iters):
        sample = [diffs[rng.randrange(n)] for _ in range(n)]
        means.append(sum(sample) / n)
    means.sort()
    lo = means[int(0.025 * iters)]
    hi = means[int(0.975 * iters) - 1]
    point = sum(diffs) / n
    return point, lo, hi


# ─── cost ────────────────────────────────────────────────────────────────────

def load_exec_costs(path, a0, a0b):
    """Sum cost_usd + tokens per arm key. Returns (agg, per_task_cost, models):
    agg = arm → cost/tokens/n/fail, per_task_cost for the paired report, and
    models = arm → set of model ids seen in `models_used` (None when the export
    has no such column, so the caller cannot claim the prices were checked)."""
    per_task_cost = defaultdict(lambda: defaultdict(float))
    agg = defaultdict(lambda: {'cost': 0.0, 'tokens': 0, 'n': 0, 'fail': 0})
    models = defaultdict(set)
    has_models_column = False
    with open(path, newline='') as handle:
        reader = csv.DictReader(handle)
        has_models_column = 'models_used' in (reader.fieldnames or [])
        for r in reader:
            mode = r.get('execution_mode')
            if mode == 'single-model':
                arm = 'A0' if r.get('model') == a0 else ('A0b' if r.get('model') == a0b else None)
            else:
                arm = {'consensus': 'A8', 'critique-repair': 'A2v'}.get(r.get('strategy'))
            if arm is None:
                continue
            cost = float(r.get('cost_usd') or 0)
            agg[arm]['cost'] += cost
            agg[arm]['tokens'] += int(r.get('total_tokens') or 0)
            agg[arm]['n'] += 1
            if r.get('success') not in ('true', 'True', '1', 't'):
                agg[arm]['fail'] += 1
            per_task_cost[arm][int(r['task_index'])] += cost
            for model in re.split(r'[|,;]', r.get('models_used') or ''):
                if model.strip():
                    models[arm].add(model.strip())
            if mode == 'single-model' and r.get('model'):
                models[arm].add(r['model'])
    return agg, per_task_cost, (models if has_models_column else None)


def price_flags(path):
    """zero_price flags from the snapshot JSON (model_id → bool).
    Accepts plain or gzip (snapshot artifacts are committed .gz — ~2MB vs
    ~40MB raw for the 100k-row catalog)."""
    opener = gzip.open if str(path).endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8") as fh:
        data = json.load(fh)
    flags = {}
    def walk(node):
        if isinstance(node, dict):
            if node.get('zero_price'):
                mid = node.get('model_id') or node.get('id')
                if mid:
                    flags[mid] = True
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)
    walk(data)
    return flags


# ─── calibration gate (Amendment #8) ─────────────────────────────────────────

CAL_ANCHORS = (117, 120, 123)
CAL_CORE = (134, 133, 131, 132, 146, 152, 150)
CAL_UNIVERSE = {t: SPECS_ALL[t] for t in CAL_ANCHORS + CAL_CORE}


def calibration_gate(rows, a0, reps=3):
    """Amendment #8 (prereg §14). HEALTH: the easy anchors pass >= 6/9
    observations; DISCRIMINATION: the core's pass rate is in [0.20, 0.85].
    ITT: a degraded, contaminated or missing observation is a failure, so the
    denominators are the planned ones (3 anchors x reps, 7 core tasks x reps)."""
    per = defaultdict(list)
    for r in rows:
        if r.get('phase') != 'frozen' or r.get('model') != a0:
            continue
        s = score_row(r, CAL_UNIVERSE)
        if s is not None:
            per[int(r['task_index'])].append(s == 'pass')
    if not per:
        return {'verdict': 'NO_OBSERVATIONS'}
    anchor_n = len(CAL_ANCHORS) * reps
    core_n = len(CAL_CORE) * reps
    anchor_k = sum(sum(per[t][:reps]) for t in CAL_ANCHORS)
    core_k = sum(sum(per[t][:reps]) for t in CAL_CORE)
    rate = core_k / core_n
    health = anchor_k >= math.ceil(anchor_n * 6 / 9)
    if not health:
        verdict = 'FAIL_HEALTH'
    elif rate > 0.85:
        verdict = 'FAIL_CEILING'
    elif rate < 0.20:
        verdict = 'FAIL_FLOOR'
    else:
        verdict = 'PASS'
    return {'verdict': verdict, 'anchors': [anchor_k, anchor_n], 'core': [core_k, core_n], 'core_rate': rate}


# ─── provenance ──────────────────────────────────────────────────────────────

HERE = os.path.dirname(os.path.abspath(__file__))


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for block in iter(lambda: handle.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def provenance(inputs):
    """SHA-256 of what this result is computed from: the protocol, the dataset
    (answer specs), the checker, this script and every input file."""
    files = {
        'protocol': os.path.join(HERE, 'A07-PREREGISTRATION.md'),
        'dataset_specs': os.path.join(HERE, 'c3_answer_specs.py'),
        'checker': os.path.join(HERE, 'c3-objective-checker.py'),
        'script': os.path.abspath(__file__),
    }
    out = {name: sha256_file(path) for name, path in files.items() if os.path.exists(path)}
    out['inputs'] = {name: sha256_file(path) for name, path in sorted(inputs.items()) if path}
    out['python'] = platform.python_version()
    out['bootstrap_seed'] = 20261023
    return out


# ─── main ────────────────────────────────────────────────────────────────────

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--singles', required=True)
    ap.add_argument('--consensus', required=True)
    ap.add_argument('--critique')
    ap.add_argument('--calibration')
    ap.add_argument('--a0', required=True)
    ap.add_argument('--a0b')
    ap.add_argument('--executions')
    ap.add_argument('--prices')
    ap.add_argument('--reps', type=int, default=3,
                    help='planned repetitions per task per arm; a rep with no row counts as a failure (ITT)')
    ap.add_argument('--calibration-reps', type=int, default=3)
    ap.add_argument('--artifact', help='write the machine-readable result, provenance included, to this JSON file')
    args = ap.parse_args(argv)
    result = {'planned_reps': args.reps, 'arms': {}, 'hygiene': {}, 'comparisons': [], 'unattempted': {}}

    singles = load_tails(args.singles)
    consensus = load_tails(args.consensus)
    critique = load_tails(args.critique) if args.critique else []

    result['provenance'] = provenance({
        'singles': args.singles, 'consensus': args.consensus, 'critique': args.critique,
        'calibration': args.calibration, 'executions': args.executions, 'prices': args.prices,
    })
    print('== Provenance (SHA-256) ==')
    for name in ('protocol', 'dataset_specs', 'checker', 'script'):
        if name in result['provenance']:
            print(f"  {name:14s} {result['provenance'][name]}")
    for name, digest in result['provenance']['inputs'].items():
        print(f'  input {name:8s} {digest}')
    print(f"  intention to treat: degraded/contaminated/failed/missing reps count as FAILED; planned reps per task = {args.reps}\n")

    reps_n = args.reps
    a0_reps = rep_passes(singles, 'model', args.a0, planned_reps=reps_n)
    a0b_reps = rep_passes(singles, 'model', args.a0b, planned_reps=reps_n) if args.a0b else {}
    a8_reps = rep_passes(consensus, 'strategy', 'consensus', planned_reps=reps_n)
    a2v_reps = rep_passes(critique, 'strategy', 'critique-repair', planned_reps=reps_n) if critique else {}

    # offline ladder from A0's reps
    def extracted_answers(rows, model_id):
        """{task: [extracted answer string per planned rep]}; a degraded,
        contaminated or missing rep votes with the empty answer."""
        per = defaultdict(list)
        for r in rows:
            if r.get('model') != model_id:
                continue
            t = int(r['task_index'])
            if t not in SPECS_A07:
                continue
            text = (r.get('answer_tail') or '').strip()
            usable = score_row(r) in ('pass', 'fail')
            per[t].append((extract_final(text) or '') if usable else '')
        for answers in per.values():
            answers.extend([''] * (reps_n - len(answers)))
        return per

    a0_answers = extracted_answers(singles, args.a0)

    def a3n_majority_answer(task):
        """Self-consistency: modal extracted answer across the 3 reps,
        checked with the SAME F08 checker (first rep breaks ties — matches
        sampling order, documented convention)."""
        answers = a0_answers.get(task, [])
        if not answers:
            return False
        counts = defaultdict(int)
        for a in answers:
            counts[a] += 1
        best = max(counts.items(), key=lambda kv: kv[1])[0]
        kind, exp, tol = SPECS_A07[task]
        if kind == 'numeric_equals':
            n = _coc.to_number(best)
            return n is not None and abs(n - exp) <= tol
        if kind == 'string_equals':
            first = best.split()[0].strip('*`"\'.,()[]') if best.split() else ''
            return first.lower() == exp.lower()
        if kind == 'regex':
            flags = re.IGNORECASE if tol == 'i' else 0
            return bool(_coc._match_not_negated(exp, flags, best))
        return False

    a3n_reps = {t: [a3n_majority_answer(t)] for t in a0_reps}  # majority-of-ANSWER, not of pass
    a4v_reps = {t: [any(reps)] for t, reps in a0_reps.items()}  # any-pass strict
    permissive = rep_passes(singles, 'model', args.a0, scorer=score_row_permissive, planned_reps=reps_n)
    a12_reps = {t: [any(permissive.get(t, []))] for t in a0_reps}

    arms = {
        'A0 (best single)': a0_reps,
        'A0b (second family)': a0b_reps,
        'A3n majority@3 (offline)': a3n_reps,
        'A4v-approx verifier@3 (offline)': a4v_reps,
        'A12 oracle-permissive (offline)': a12_reps,
        'A8 consensus+verifier': a8_reps,
        'A2v critique-repair [A0,A0b]': a2v_reps,
    }

    print('== A07 — per-arm objective correctness (tasks 200-239, F08 checker) ==\n')
    print(f"{'arm':38s} {'tasks':>5s} {'reps':>5s} {'P(task)':>8s} {'all-pass':>9s} {'any-pass':>9s}")
    for name, reps in arms.items():
        if not reps:
            print(f'{name:38s}  (not run)')
            continue
        maj = task_level(reps, 'majority')
        allp = task_level(reps, 'all')
        anyp = task_level(reps, 'any')
        n_reps = sum(len(v) for v in reps.values())
        print(
            f'{name:38s} {len(reps):5d} {n_reps:5d} '
            f'{sum(maj.values())/len(maj):8.1%} {sum(allp.values())/len(allp):9.1%} '
            f'{sum(anyp.values())/len(anyp):9.1%}'
        )
        result['arms'][name] = {
            'tasks': len(reps), 'reps': n_reps,
            'p_task_majority': sum(maj.values()) / len(maj),
            'p_task_all': sum(allp.values()) / len(allp),
            'p_task_any': sum(anyp.values()) / len(anyp),
        }

    # arms that were run but did not attempt every task: say so, never hide it
    print('\n== Coverage (tasks of 200-239 an arm has no row for; a missing task is NOT scored for that arm) ==')
    for name, reps in [('A0', a0_reps), ('A0b', a0b_reps), ('A8', a8_reps), ('A2v', a2v_reps)]:
        if not reps:
            continue
        missing = unattempted(reps)
        result['unattempted'][name] = missing
        print(f'  {name}: attempted {len(reps)}/{len(A07_TASKS)}' + (f'; unattempted {missing}' if missing else ''))

    # hygiene counters (degraded/contaminated per arm)
    print('\n== Hygiene (degraded / contaminated rows are FAILED reps, counted in the arms above) ==')
    for label, rows, key, val in [
        ('A0', singles, 'model', args.a0),
        ('A8', consensus, 'strategy', 'consensus'),
        ('A2v', critique, 'strategy', 'critique-repair'),
    ]:
        arm_rows = [r for r in rows if r.get(key) == val]
        if not arm_rows:
            continue
        deg = sum(1 for r in arm_rows if score_row(r) == 'degraded')
        con = sum(1 for r in arm_rows if score_row(r) == 'contaminated')
        result['hygiene'][label] = {'rows': len(arm_rows), 'degraded': deg, 'contaminated': con}
        print(f'  {label}: rows={len(arm_rows)} degraded={deg} contaminated={con}')

    # ── primary comparisons (F3 AND-collapse; Holm over D1/D2) ────────────
    print('\n== Primary comparisons (AND-collapse, frozen §8 + amendments + F3) ==')
    comparisons = [('D1 = A8 − A0', a8_reps, a0_reps), ('D2 = A8 − A4v-approx', a8_reps, a4v_reps)]
    pvals = []
    n_pairs = None
    for name, x_reps, y_reps in comparisons:
        x = task_level(x_reps, 'all')
        y = task_level(y_reps, 'all')
        common = sorted(set(x) & set(y))
        if not common:
            print(f'  {name}: NO COMMON TASKS — arm data missing, comparison skipped')
            pvals.append(1.0)
            continue
        only_x, only_y = sorted(set(x) - set(y)), sorted(set(y) - set(x))
        b, c, p = mcnemar_exact([x[t] for t in common], [y[t] for t in common])
        point, lo, hi = bootstrap_ci_diff(x_reps, y_reps)
        pvals.append(p)
        n_pairs = len(common) if n_pairs is None else min(n_pairs, len(common))
        print(
            f'  {name}: tasks={len(common)} discordant b={b} (x pass, y fail) c={c} (x fail, y pass) '
            f'McNemar p={p:.4f}; Δ(frac)={point:+.1%} bootstrap95% CI [{lo:+.1%}, {hi:+.1%}]'
        )
        if only_x or only_y:
            print(f'    tasks only the first arm attempted: {only_x}; only the second: {only_y} (not paired)')
        result['comparisons'].append({
            'name': name, 'tasks': len(common), 'b': b, 'c': c, 'p': p,
            'delta': point, 'ci95': [lo, hi], 'not_paired': {'first_only': only_x, 'second_only': only_y},
        })
    adj = holm(pvals)
    for (name, _, _), a in zip(comparisons, adj):
        verdict = 'significant @ α=0.05 (Holm)' if a < 0.05 else 'NOT significant'
        print(f'  Holm-adjusted {name}: p={a:.4f} — {verdict}')
    for entry, a in zip(result['comparisons'], adj):
        entry['p_holm'] = a

    n_for_power = n_pairs if n_pairs else len(A07_TASKS)
    power_here = mcnemar_power(n_for_power)
    mde_here = mcnemar_mde(n_for_power)
    result['power'] = {
        'assumptions': {'discordant': PREREG_DISCORDANT, 'ratio_p10_p01': PREREG_RATIO, 'true_effect': 0.10},
        'n_pairs': n_for_power, 'power_at_plus_10pp': power_here, 'mde_at_80pct_power': mde_here,
        'reference': {str(n): mcnemar_power(n) for n in (40, 80, 160, 240)},
    }
    print(
        f'  POWER (exact McNemar, discordant {PREREG_DISCORDANT:.2f}, p10:p01 {PREREG_RATIO:.0f}:1 = +10pp true effect): '
        f'{n_for_power} paired tasks → {power_here:.0%} power; 80% power needs a true effect of '
        + (f'about +{mde_here:.0%}' if mde_here else 'more than any effect the assumptions allow')
        + f". Reference: n=80 → {mcnemar_power(80):.0%}, n=160 → {mcnemar_power(160):.0%}, n=240 → {mcnemar_power(240):.0%}. "
        'Under that power a null result is not evidence of no effect.'
    )

    # Tier-2 coordination dividend (F1): CD = A8 − OR(attribution controls)
    ctrl = [a2v_reps, a3n_reps, a4v_reps]
    if all(ctrl):
        a8_all = task_level(a8_reps, 'all')
        common = sorted(set(a8_all) & set(task_level(a0_reps, 'all')))
        or_task = {
            t: any(task_level(c, 'all').get(t, False) for c in ctrl if c) for t in common
        }
        b, c, p = mcnemar_exact(
            [a8_all[t] for t in common], [or_task[t] for t in common]
        )
        result['comparisons'].append({'name': 'CD = A8 − OR(A2v, A3n, A4v-approx)', 'tasks': len(common), 'b': b, 'c': c, 'p': p})
        print(
            f'\n== Tier-2 coordination dividend (F1) ==\n'
            f'  CD = A8 − OR(A2v, A3n, A4v-approx) [AND-collapsed]: b={b} c={c} p={p:.4f} '
            f'(claim-bearing: significant D1 with null CD ⇒ verification/sampling dividend, NOT coordination)\n'
            f'  NOTE: the controls are the implemented ladder, not the pre-registered A1-A4 (see Amendment #9 draft in A07-PREREGISTRATION.md).'
        )

    # secondary runtime comparisons (not part of the Holm family)
    print('\n== Secondary (directional, uncorrected) ==')
    for name, x_reps, y_reps in [
        ('A2v − A0', a2v_reps, a0_reps),
        ('A0b − A0', a0b_reps, a0_reps),
        ('A3n − A0', a3n_reps, a0_reps),
    ]:
        if not x_reps or not y_reps:
            continue
        x = task_level(x_reps, 'all')
        y = task_level(y_reps, 'all')
        common = sorted(set(x) & set(y))
        b, c, p = mcnemar_exact([x[t] for t in common], [y[t] for t in common])
        point, lo, hi = bootstrap_ci_diff(x_reps, y_reps)
        print(
            f'  {name}: b={b} c={c} p={p:.4f}; Δ(frac)={point:+.1%} CI [{lo:+.1%}, {hi:+.1%}]'
        )

    # per-class breakdown (exploratory)
    print('\n== Per-class breakdown (exploratory) ==')
    kinds = defaultdict(list)
    for t in A07_TASKS:
        kinds[SPECS_A07[t][0]].append(t)
    for kind, tasks in sorted(kinds.items()):
        line = f'  {kind} (n={len(tasks)}): '
        for name, reps in arms.items():
            if not reps:
                continue
            maj = task_level(reps, 'all')
            sub = [maj[t] for t in tasks if t in maj]
            if sub:
                line += f'{name.split(" ")[0]}={sum(sub)/len(sub):.0%} '
        print(line)

    # calibration gate (Amendment #8)
    if args.calibration:
        with open(args.calibration, newline='') as handle:
            gate = calibration_gate(list(csv.DictReader(handle)), args.a0, args.calibration_reps)
        result['calibration'] = gate
        print('\n== Calibration gate (Amendment #8: anchors >= 6/9 and discriminative core in [20%, 85%]) ==')
        if gate['verdict'] == 'NO_OBSERVATIONS':
            print('  NO CALIBRATION OBSERVATIONS — no frozen row of A0 on the calibration indices')
        else:
            print(
                f"  anchors {gate['anchors'][0]}/{gate['anchors'][1]}; core {gate['core'][0]}/{gate['core'][1]} = {gate['core_rate']:.1%} "
                f"→ {'GATE PASS' if gate['verdict'] == 'PASS' else 'GATE FAIL (' + gate['verdict'] + ') — investigate before dispatching further arms'}"
            )

    # costs
    if args.executions:
        agg, per_task_cost, models = load_exec_costs(args.executions, args.a0, args.a0b)
        zero = price_flags(args.prices) if args.prices else None
        print('\n== Cost accounting (whole-arm, from executions export) ==')
        for arm, a in sorted(agg.items()):
            n_correct_denom = sum(
                len(v) for k, v in {
                    'A0': a0_reps, 'A0b': a0b_reps, 'A8': a8_reps, 'A2v': a2v_reps
                }.get(arm, {}).items()
            )
            if zero is None:
                flag = ' [PRICES NOT CHECKED: no --prices snapshot]'
            elif models is None:
                flag = ' [PRICES UNVERIFIED: the export has no models_used column, the models each arm was served by are unknown]'
            else:
                served = sorted(models.get(arm, []))
                flag = ' [UNVERIFIED price rows: ' + ', '.join(m for m in served if zero.get(m)) + ']' if any(zero.get(m) for m in served) else ''
            per_correct = f"{a['cost'] / max(1, n_correct_denom):.4f} USD/exec-slot" if n_correct_denom else 'n/a'
            print(
                f"  {arm}: n={a['n']} fail={a['fail']} cost=${a['cost']:.2f} "
                f"tokens={a['tokens']:,} {per_correct}{flag}"
            )
        print(
            '  NOTE: USD-per-CORRECT uses pass counts from the arms table above '
            '(cost / task-level passes) — computed in the run report with verified prices only.'
        )

    if args.artifact:
        with open(args.artifact, 'w') as handle:
            json.dump(result, handle, indent=1, sort_keys=True)
            handle.write('\n')
        print(f'\nartifact written: {args.artifact}')
    return result


if __name__ == '__main__':
    main()
