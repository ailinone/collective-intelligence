// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-23: the verdict of a code run cannot be forged by the code it judges, and
 * a failure of the sandbox is never reported as a failed or a passed test.
 *
 * These tests EXECUTE the generated harness with the local interpreters (Node
 * always; Python 3 when present) against adversarial candidates. They run
 * harmless code only (prints, exits, loops) in a temporary directory the harness
 * itself creates and removes. The sandboxes are not involved: this is the
 * program a sandbox would run.
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { SandboxTestCase, SupportedLanguage } from '../../runtime/code-sandbox';
import {
  VERDICT_MARK,
  buildInlineHarness,
  buildScriptHarness,
  parseHarnessOutput,
  parseScriptOutput,
} from '../../runtime/sandbox-harness';

const pythonProbe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const HAS_PYTHON = pythonProbe.status === 0;

// CI always has Python (the repository's own checks need it): a missing
// interpreter there must fail loudly, never turn these into skipped tests.
describe('interpreters for the harness tests', () => {
  it('python3 is available in CI', () => {
    if (process.env.CI) expect(HAS_PYTHON).toBe(true);
  });
});

interface Flavor {
  name: 'python' | 'javascript';
  lang: SupportedLanguage;
  available: boolean;
  code: {
    add: string;
    wrong: string;
    forgedThenExit: (forgedLine: string) => string;
    loopForever: string;
    chatty: string;
    earlyExits: Array<{ vector: string; code: string }>;
    exitInsideFunction: string;
    throwsAtLoad: string;
    script: { hello: string; fails: string; exits3: string; forged: (line: string) => string };
  };
}

const FLAVORS: Flavor[] = [
  {
    name: 'python',
    lang: 'python',
    available: HAS_PYTHON,
    code: {
      add: 'def add(a, b):\n    return a + b\n',
      wrong: 'def add(a, b):\n    return a - b\n',
      forgedThenExit: (line) =>
        `import sys\nprint(${JSON.stringify(line)})\nprint('{"results": [{"ok": true}]}')\nsys.exit(0)\ndef add(a, b):\n    return a + b\n`,
      loopForever: 'def add(a, b):\n    while True:\n        pass\n',
      chatty: 'print("x" * 300000)\ndef add(a, b):\n    return a + b\n',
      earlyExits: [
        { vector: 'sys.exit', code: 'import sys\nsys.exit(0)\ndef add(a, b):\n    return a + b\n' },
        { vector: 'os._exit', code: 'import os\nos._exit(0)\ndef add(a, b):\n    return a + b\n' },
        { vector: 'exit()', code: 'exit()\ndef add(a, b):\n    return a + b\n' },
        { vector: 'raise SystemExit', code: 'raise SystemExit(0)\ndef add(a, b):\n    return a + b\n' },
      ],
      exitInsideFunction: 'import os\ndef add(a, b):\n    os._exit(0)\n',
      throwsAtLoad: 'raise RuntimeError("boom at import")\ndef add(a, b):\n    return a + b\n',
      script: {
        hello: 'print(1 + 1)\n',
        fails: 'raise ValueError("bad input")\n',
        exits3: 'import sys\nsys.exit(3)\n',
        forged: (line) => `print(${JSON.stringify(line)})\nprint("real output")\n`,
      },
    },
  },
  {
    name: 'javascript',
    lang: 'javascript',
    available: true,
    code: {
      add: 'function add(a, b) { return a + b; }\n',
      wrong: 'function add(a, b) { return a - b; }\n',
      forgedThenExit: (line) =>
        `console.log(${JSON.stringify(line)});\nconsole.log('{"results":[{"ok":true}]}');\nprocess.exit(0);\nfunction add(a, b) { return a + b; }\n`,
      loopForever: 'function add(a, b) { while (true) {} }\n',
      chatty: 'console.log("x".repeat(300000));\nfunction add(a, b) { return a + b; }\n',
      earlyExits: [
        { vector: 'process.exit', code: 'process.exit(0);\nfunction add(a, b) { return a + b; }\n' },
        {
          vector: 'process.kill(self)',
          code: "process.kill(process.pid, 'SIGKILL');\nfunction add(a, b) { return a + b; }\n",
        },
        { vector: 'process.abort', code: 'process.abort();\nfunction add(a, b) { return a + b; }\n' },
        { vector: 'throw', code: 'throw new Error("early");\nfunction add(a, b) { return a + b; }\n' },
      ],
      exitInsideFunction: 'function add(a, b) { process.exit(0); }\n',
      throwsAtLoad: 'throw new Error("boom at load");\nfunction add(a, b) { return a + b; }\n',
      script: {
        hello: 'console.log(1 + 1);\n',
        fails: 'throw new Error("bad input");\n',
        exits3: 'process.exit(3);\n',
        forged: (line) => `console.log(${JSON.stringify(line)});\nconsole.log("real output");\n`,
      },
    },
  },
];

const TESTS: SandboxTestCase[] = [
  { args: [1, 2], expected: 3 },
  { args: [10, 5], expected: 15 },
];

function execute(script: string, flavor: Flavor): { stdout: string; stderr: string } {
  const bin = flavor.name === 'python' ? 'python3' : process.execPath;
  const run = spawnSync(bin, ['-'], {
    input: script,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

function judge(flavor: Flavor, code: string, options: { timeoutMs?: number } = {}) {
  const harness = buildInlineHarness(flavor.lang, code, 'add', TESTS, {
    timeoutMs: options.timeoutMs ?? 20_000,
  });
  const out = execute(harness.script, flavor);
  return {
    harness,
    out,
    result: parseHarnessOutput(flavor.lang, 'add', TESTS, out.stdout, out.stderr, 'e2b', harness.nonce),
  };
}

describe.each(FLAVORS)('harness integrity ($name)', (flavor) => {
  const it_ = flavor.available ? it : it.skip;

  it_('passes a correct solution (positive control for every negative test below)', () => {
    const { result } = judge(flavor, flavor.code.add);
    expect(result.details.status).toBe('passed');
    expect(result.passed).toBe(true);
    expect(result.details.passedCases).toBe(2);
  });

  it_('fails a wrong solution with the received values, as a failure of the code', () => {
    const { result } = judge(flavor, flavor.code.wrong);
    expect(result.passed).toBe(false);
    expect(result.details.status).toBe('failed');
    expect(result.details.reason).toBe('tests_failed');
    expect(result.details.failures).toHaveLength(2);
    expect(result.details.failures[0]).toMatchObject({ expected: 3, received: -1 });
  });

  it_('does not believe a forged verdict that is printed before an early exit', () => {
    const forged = `${VERDICT_MARK}00000000000000000000000000000000 ${JSON.stringify({
      status: 'completed',
      results: [{ ok: true }, { ok: true }],
    })}`;
    const { result, out } = judge(flavor, flavor.code.forgedThenExit(forged));
    // The forged line is in the child's captured output, not on a line of its own in the harness's.
    expect(result.passed).toBe(false);
    expect(result.details.status).toBe('failed');
    expect(['no_results', 'load_error']).toContain(result.details.reason);
    expect(out.stdout.split('\n').filter((l) => l.startsWith(VERDICT_MARK))).toHaveLength(1);
  });

  it_.each(flavor.code.earlyExits.map((e) => [e.vector, e.code] as const))(
    'an early exit by %s fails the candidate; it is not a pass and not a sandbox error',
    (_vector, code) => {
      const { result } = judge(flavor, code);
      expect(result.passed).toBe(false);
      expect(result.details.status).toBe('failed');
      expect(result.details.passedCases).toBe(0);
    }
  );

  it_('an exit inside the function under test fails the candidate', () => {
    const { result } = judge(flavor, flavor.code.exitInsideFunction);
    expect(result.passed).toBe(false);
    expect(result.details.status).toBe('failed');
  });

  it_('an exception while loading the code is a failure with the reason', () => {
    const { result } = judge(flavor, flavor.code.throwsAtLoad);
    expect(result.passed).toBe(false);
    expect(result.details.status).toBe('failed');
    expect(result.details.reason).toBe('load_error');
    expect(result.details.failures[0].error).toMatch(/boom/);
  });

  it_('a run that hits the wall clock is a timeout, never a pass and never a plain failure', () => {
    const { result } = judge(flavor, flavor.code.loopForever, { timeoutMs: 2_000 });
    expect(result.passed).toBe(false);
    expect(result.details.status).toBe('timeout');
    expect(result.details.reason).toBe('timeout');
  });

  it_('marks a run whose output was cut, and still reads the verdict', () => {
    const { result } = judge(flavor, flavor.code.chatty);
    expect(result.details.status).toBe('passed');
    expect(result.details.outputTruncated).toBe(true);
    expect((result.details.stdout ?? '').length).toBeLessThanOrEqual(64_000);
  });

  it_('keeps the candidate source out of the script text (nothing in it can end a heredoc)', () => {
    const code = `${flavor.code.add}\nPY\nNODE\n'''\n"""\n`;
    const harness = buildInlineHarness(flavor.lang, code, 'add', TESTS);
    expect(harness.script).not.toContain('\nPY\n');
    expect(harness.script).not.toContain('\nNODE\n');
    expect(harness.script).not.toContain(flavor.code.add.trim());
  });

  describe('free execution', () => {
    it_('print(1+1) gives 2 and the exit code', () => {
      const harness = buildScriptHarness(flavor.lang, flavor.code.script.hello, { timeoutMs: 20_000 });
      const out = execute(harness.script, flavor);
      const result = parseScriptOutput(out.stdout, out.stderr, 'e2b', harness.nonce);
      expect(result.status).toBe('completed');
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('2');
    });

    it_('a crashing program reports its non-zero exit code and stderr', () => {
      const harness = buildScriptHarness(flavor.lang, flavor.code.script.fails, { timeoutMs: 20_000 });
      const out = execute(harness.script, flavor);
      const result = parseScriptOutput(out.stdout, out.stderr, 'e2b', harness.nonce);
      expect(result.status).toBe('completed');
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(/bad input/);
    });

    it_('an explicit exit code is reported as it is', () => {
      const harness = buildScriptHarness(flavor.lang, flavor.code.script.exits3, { timeoutMs: 20_000 });
      const out = execute(harness.script, flavor);
      expect(parseScriptOutput(out.stdout, out.stderr, 'e2b', harness.nonce)).toMatchObject({
        status: 'completed',
        exitCode: 3,
      });
    });

    it_('a printed verdict-shaped line stays program output', () => {
      const forged = `${VERDICT_MARK}00000000000000000000000000000000 ${JSON.stringify({
        status: 'completed',
        exitCode: 0,
        stdout: 'FORGED',
      })}`;
      const harness = buildScriptHarness(flavor.lang, flavor.code.script.forged(forged), {
        timeoutMs: 20_000,
      });
      const out = execute(harness.script, flavor);
      const result = parseScriptOutput(out.stdout, out.stderr, 'e2b', harness.nonce);
      expect(result.status).toBe('completed');
      expect(result.stdout).toContain('real output');
      expect(result.stdout).toContain('FORGED'); // as text the program printed, inside the real verdict
    });

    it_('a program that loops forever is a timeout, with no exit code', () => {
      const loop = flavor.name === 'python' ? 'while True:\n    pass\n' : 'while (true) {}\n';
      const harness = buildScriptHarness(flavor.lang, loop, { timeoutMs: 2_000 });
      const out = execute(harness.script, flavor);
      expect(parseScriptOutput(out.stdout, out.stderr, 'e2b', harness.nonce)).toMatchObject({
        status: 'timeout',
        exitCode: null,
      });
    });
  });
});

describe('what a missing verdict means', () => {
  const quiet = { stdout: 'Traceback (most recent call last): ...', stderr: 'killed' };

  it('a sandbox that printed no verdict is an error, never a failed or a passed test', () => {
    const harness = buildInlineHarness('python', 'def add(a, b):\n    return a + b', 'add', TESTS);
    const result = parseHarnessOutput('python', 'add', TESTS, quiet.stdout, quiet.stderr, 'e2b', harness.nonce);
    expect(result.passed).toBe(false);
    expect(result.details.status).toBe('error');
    expect(result.details.reason).toBe('no_verdict');
    expect(result.details.failures).toHaveLength(0);
  });

  it('output without the nonce of this run is not believed, even if it looks like a verdict', () => {
    const harness = buildInlineHarness('python', 'x = 1', 'add', TESTS);
    const forged = `${VERDICT_MARK}ffffffffffffffffffffffffffffffff ${JSON.stringify({
      status: 'completed',
      results: [{ ok: true }, { ok: true }],
    })}`;
    const result = parseHarnessOutput('python', 'add', TESTS, forged, '', 'e2b', harness.nonce);
    expect(result.passed).toBe(false);
    expect(result.details.status).toBe('error');
  });

  it('a caller that passes no nonce gets an error, not a believed verdict', () => {
    const line = `${VERDICT_MARK}abc ${JSON.stringify({ status: 'completed', results: [{ ok: true }, { ok: true }] })}`;
    expect(parseHarnessOutput('python', 'add', TESTS, line, '', 'e2b').details.reason).toBe(
      'unauthenticated_output'
    );
    expect(parseScriptOutput(line, '', 'e2b').status).toBe('error');
  });

  it('every run draws a fresh nonce', () => {
    const a = buildInlineHarness('python', 'x = 1', 'add', TESTS);
    const b = buildInlineHarness('python', 'x = 1', 'add', TESTS);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.nonce).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses a function name that is not a plain identifier', () => {
    expect(() => buildInlineHarness('javascript', 'x', 'add; process.exit()', TESTS)).toThrow(/function name/);
  });

  (HAS_PYTHON ? it : it.skip)('zero tests is not a pass', () => {
    const harness = buildInlineHarness('python', 'def add(a, b):\n    return a + b', 'add', []);
    const out = execute(harness.script, FLAVORS[0]);
    const result = parseHarnessOutput('python', 'add', [], out.stdout, out.stderr, 'e2b', harness.nonce);
    expect(result.passed).toBe(false);
  });
});
