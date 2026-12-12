// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Source text of the programs a sandbox runs (R1-23). Kept apart from the
 * builder so the Python and Node texts read as the programs they are.
 *
 * Shape (the same for both languages):
 *
 *   PARENT  the harness. Trusted, holds the verdict nonce and the expected
 *           values. Writes the candidate to a file, runs it in a CHILD process
 *           with a wall clock, and prints ONE line on its own stdout:
 *               __SANDBOX_VERDICT__<nonce> <json>
 *   CHILD   the candidate's process. Gets the arguments of each test, never the
 *           expected values, and only reports what its function returned.
 *
 * Why this closes the early-exit and forgery vectors that the previous
 * single-process harness had:
 *   - sys.exit / os._exit / exit() / raise SystemExit / process.exit /
 *     process.kill end only the CHILD. The parent still runs and reports that
 *     no results arrived, which is a failure of the candidate;
 *   - printing a verdict-shaped JSON line is useless: the child's stdout and
 *     stderr go to files that the parent reads as data, and a verdict is
 *     accepted only on a line that starts with the per-run nonce, which exists
 *     only in the parent's memory (never in argv, env or a file);
 *   - the parent compares `received` with `expected`, so the child cannot
 *     claim a pass without producing the right values.
 *
 * Residual (documented, not solved here): code that introspects the parent
 * process memory could still find the nonce. A real isolation boundary between
 * the candidate and the judge is the dedicated executor service (R2-01).
 *
 * Placeholders (`@@NAME@@`) are replaced by the builder. Code and tests travel
 * base64-encoded, so nothing a candidate writes can end a heredoc or a string
 * literal around it.
 */

export const PYTHON_PARENT = String.raw`
import base64, json, os, shutil, signal, subprocess, sys, tempfile

MARK = "__SANDBOX_VERDICT__"
NONCE = "@@NONCE@@"
MODE = "@@MODE@@"
FN = "@@FN@@"
TIMEOUT_S = @@TIMEOUT_S@@
CAP = @@CAP@@
CODE = base64.b64decode("@@CODE_B64@@").decode("utf-8")
TESTS = json.loads(base64.b64decode("@@TESTS_B64@@").decode("utf-8"))
RUNNER = base64.b64decode("@@RUNNER_B64@@").decode("utf-8")


def read_capped(path):
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            data = f.read(CAP)
        return data.decode("utf-8", "replace"), size > CAP
    except OSError:
        return "", False


def bounded(value):
    try:
        text = json.dumps(value)
    except Exception:
        return None
    if len(text) > 2000:
        return text[:2000] + "...[truncated]"
    return value


def main():
    work = tempfile.mkdtemp(prefix="sbx-")
    verdict = {"mode": MODE}
    try:
        cand = os.path.join(work, "candidate.py")
        runner = os.path.join(work, "runner.py")
        calls = os.path.join(work, "calls.json")
        out = os.path.join(work, "out.json")
        stdout_path = os.path.join(work, "stdout.txt")
        stderr_path = os.path.join(work, "stderr.txt")
        with open(cand, "w", encoding="utf-8") as f:
            f.write(CODE)
        with open(runner, "w", encoding="utf-8") as f:
            f.write(RUNNER)
        with open(calls, "w", encoding="utf-8") as f:
            json.dump({"fn": FN, "calls": [t["args"] for t in TESTS]}, f)
        command = [sys.executable, cand] if MODE == "script" else [sys.executable, runner, cand, calls, out]
        timed_out = False
        returncode = None
        with open(stdout_path, "wb") as fo, open(stderr_path, "wb") as fe:
            proc = subprocess.Popen(
                command, stdin=subprocess.DEVNULL, stdout=fo, stderr=fe, cwd=work, start_new_session=True
            )
            try:
                returncode = proc.wait(timeout=TIMEOUT_S)
            except subprocess.TimeoutExpired:
                timed_out = True
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except Exception:
                    proc.kill()
                try:
                    proc.wait(5)
                except Exception:
                    pass
        stdout, cut_out = read_capped(stdout_path)
        stderr, cut_err = read_capped(stderr_path)
        verdict["exitCode"] = returncode
        verdict["stdout"] = stdout
        verdict["stderr"] = stderr
        verdict["truncated"] = bool(cut_out or cut_err)
        if timed_out:
            verdict["status"] = "timeout"
        elif MODE == "script":
            verdict["status"] = "completed"
        else:
            data = None
            try:
                with open(out, encoding="utf-8") as f:
                    data = json.load(f)
            except Exception:
                data = None
            if isinstance(data, dict) and isinstance(data.get("load_error"), str):
                verdict["status"] = "load_error"
                verdict["error"] = data["load_error"]
            elif isinstance(data, dict) and isinstance(data.get("results"), list) and len(data["results"]) == len(TESTS):
                results = []
                for test, got in zip(TESTS, data["results"]):
                    if isinstance(got, dict) and got.get("ok") is True and got.get("value") == test["expected"]:
                        results.append({"ok": True})
                    elif isinstance(got, dict) and got.get("ok") is True:
                        results.append({"ok": False, "received": bounded(got.get("value"))})
                    else:
                        err = got.get("error") if isinstance(got, dict) else None
                        results.append({"ok": False, "error": str(err)[:300] if err is not None else "no result"})
                verdict["status"] = "completed"
                verdict["results"] = results
            else:
                verdict["status"] = "no_results"
    finally:
        shutil.rmtree(work, ignore_errors=True)
    sys.stdout.write("\n" + MARK + NONCE + " " + json.dumps(verdict) + "\n")
    sys.stdout.flush()


main()
`;

export const PYTHON_RUNNER = String.raw`
import asyncio, inspect, json, os, sys

cand, calls, out = sys.argv[1], sys.argv[2], sys.argv[3]
with open(calls, encoding="utf-8") as f:
    spec = json.load(f)


def emit(obj):
    with open(out, "w", encoding="utf-8") as f:
        json.dump(obj, f)


namespace = {"__name__": "__candidate__"}
try:
    with open(cand, encoding="utf-8") as f:
        source = f.read()
    exec(compile(source, "candidate.py", "exec"), namespace)
    fn = namespace.get(spec["fn"])
    if not callable(fn):
        raise NameError("function '%s' is not defined" % spec["fn"])
except BaseException as e:
    emit({"load_error": "%s: %s" % (type(e).__name__, str(e)[:300])})
    os._exit(0)

results = []
for args in spec["calls"]:
    try:
        value = fn(*args)
        if inspect.iscoroutine(value):
            value = asyncio.run(value)
        json.dumps(value)
        results.append({"ok": True, "value": value})
    except BaseException as e:
        results.append({"ok": False, "error": "%s: %s" % (type(e).__name__, str(e)[:300])})
emit({"results": results})
`;

export const NODE_PARENT = String.raw`
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');

const MARK = '__SANDBOX_VERDICT__';
const NONCE = '@@NONCE@@';
const MODE = '@@MODE@@';
const FN = '@@FN@@';
const TIMEOUT_MS = @@TIMEOUT_MS@@;
const CAP = @@CAP@@;
const decode = (s) => Buffer.from(s, 'base64').toString('utf8');
const CODE = decode('@@CODE_B64@@');
const TESTS = JSON.parse(decode('@@TESTS_B64@@'));
const RUNNER = decode('@@RUNNER_B64@@');

function readCapped(file) {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(size, CAP));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return { text: buf.toString('utf8'), truncated: size > CAP };
  } catch (e) {
    return { text: '', truncated: false };
  }
}

function bounded(value) {
  let text;
  try { text = JSON.stringify(value); } catch (e) { return null; }
  if (text === undefined) return null;
  return text.length > 2000 ? text.slice(0, 2000) + '...[truncated]' : value;
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));
const verdict = { mode: MODE };
try {
  const cand = path.join(work, 'candidate.js');
  const runner = path.join(work, 'runner.js');
  const calls = path.join(work, 'calls.json');
  const out = path.join(work, 'out.json');
  const stdoutPath = path.join(work, 'stdout.txt');
  const stderrPath = path.join(work, 'stderr.txt');
  fs.writeFileSync(cand, CODE);
  fs.writeFileSync(runner, RUNNER);
  fs.writeFileSync(calls, JSON.stringify({ fn: FN, calls: TESTS.map((t) => t.args) }));
  const fo = fs.openSync(stdoutPath, 'w');
  const fe = fs.openSync(stderrPath, 'w');
  const args = MODE === 'script' ? [cand] : [runner, cand, calls, out];
  const res = cp.spawnSync(process.execPath, args, {
    stdio: ['ignore', fo, fe],
    cwd: work,
    timeout: TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  fs.closeSync(fo);
  fs.closeSync(fe);
  const so = readCapped(stdoutPath);
  const se = readCapped(stderrPath);
  const timedOut = !!(res.error && res.error.code === 'ETIMEDOUT');
  verdict.exitCode = typeof res.status === 'number' ? res.status : null;
  verdict.stdout = so.text;
  verdict.stderr = se.text;
  verdict.truncated = so.truncated || se.truncated;
  if (timedOut) {
    verdict.status = 'timeout';
  } else if (MODE === 'script') {
    verdict.status = 'completed';
  } else {
    let data = null;
    try { data = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (e) { data = null; }
    if (data && typeof data.load_error === 'string') {
      verdict.status = 'load_error';
      verdict.error = data.load_error;
    } else if (data && Array.isArray(data.results) && data.results.length === TESTS.length) {
      verdict.status = 'completed';
      verdict.results = data.results.map((got, i) => {
        if (got && got.ok === true && util.isDeepStrictEqual(got.value, TESTS[i].expected)) return { ok: true };
        if (got && got.ok === true) return { ok: false, received: bounded(got.value) };
        return { ok: false, error: String(got && got.error !== undefined ? got.error : 'no result').slice(0, 300) };
      });
    } else {
      verdict.status = 'no_results';
    }
  }
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
process.stdout.write('\n' + MARK + NONCE + ' ' + JSON.stringify(verdict) + '\n');
`;

export const NODE_RUNNER = String.raw`
const fs = require('fs');
const [candPath, callsPath, outPath] = process.argv.slice(2);
const spec = JSON.parse(fs.readFileSync(callsPath, 'utf8'));
const source = fs.readFileSync(candPath, 'utf8');

function emit(obj) {
  fs.writeFileSync(outPath, JSON.stringify(obj));
}

(async () => {
  let fn;
  try {
    const mod = { exports: {} };
    const factory = new Function(
      'require', 'module', 'exports',
      source + '\n;return (typeof ' + spec.fn + ' === "function") ? ' + spec.fn + ' : undefined;'
    );
    fn = factory(require, mod, mod.exports);
    if (typeof fn !== 'function') throw new ReferenceError('function ' + spec.fn + ' is not defined');
  } catch (e) {
    emit({ load_error: String(e && e.message ? e.message : e).slice(0, 300) });
    process.exit(0);
  }
  const results = [];
  for (const args of spec.calls) {
    try {
      let value = fn(...args);
      if (value && typeof value.then === 'function') value = await value;
      const text = JSON.stringify(value);
      if (text === undefined) {
        results.push({ ok: false, error: 'returned ' + typeof value });
        continue;
      }
      results.push({ ok: true, value: JSON.parse(text) });
    } catch (e) {
      results.push({ ok: false, error: String(e && e.message ? e.message : e).slice(0, 300) });
    }
  }
  emit({ results });
})();
`;
