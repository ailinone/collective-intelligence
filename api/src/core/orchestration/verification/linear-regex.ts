// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Linear-time regular expressions for caller-supplied patterns (R0-09,
 * OP038-F01).
 *
 * `ailin_constraints.answer_check` of kind `regex` carries a pattern and flags
 * written by whoever calls the API, and the checker runs once per voter and per
 * candidate. Evaluated by the JS engine that is a backtracking matcher: a
 * pattern such as `(a+)+$` takes exponential time on a crafted answer, and
 * `vm.runInNewContext(..., { timeout })` only interrupts it after the thread
 * has already been stuck for the whole timeout (measured: 7 calls, 5.2 s of
 * event loop, for every tenant on the pod).
 *
 * This module matches in O(input x program) time whatever the pattern is: a
 * Pike-style simulation of the NFA that tracks the SET of live states instead
 * of trying alternatives one after the other. No input makes it backtrack.
 * Three more bounds keep a hostile pattern from costing memory or CPU anyway:
 *
 *   - the pattern is at most `MAX_PATTERN_CHARS` long,
 *   - the compiled program has at most `MAX_PROGRAM_STATES` states (counted
 *     repetition `{n,m}` is expanded, so `(a{1000}){1000}` is refused),
 *   - one match spends at most `MAX_STEPS` state transitions; a match that
 *     would need more is answered `false` (the checker withholds
 *     verification, it never passes).
 *
 * Supported: literals, `.`, classes (`[...]`, `\d \w \s` and their negations,
 * `\p{...}` with the `u` flag), groups (capturing, `(?:...)`, `(?<name>...)`),
 * alternation, `* + ? {n} {n,} {n,m}` (lazy forms behave as greedy: only
 * "does it match" is asked), anchors `^ $`, `\b \B`, and the flags `i m s u g
 * y d`. Not supported, and therefore refused (the spec becomes "unverifiable",
 * never "matches"): backreferences, lookahead, lookbehind and the `v` flag, the
 * constructs a linear matcher cannot honor.
 *
 * Character classes are tested with a one-character native `RegExp`, which has
 * no repetition and so cannot backtrack; this keeps `i`, `u` and `\p{...}`
 * semantics identical to the platform's.
 */

export const MAX_PATTERN_CHARS = 512;
export const MAX_PROGRAM_STATES = 4000;
export const MAX_STEPS = 4_000_000;

export interface LinearRegex {
  /** True when the pattern matches somewhere in `input` (`RegExp#test` without `lastIndex` state). */
  test(input: string): boolean;
}

type CharTest = (code: number) => boolean;

type Inst =
  | { op: 'char'; test: CharTest }
  | { op: 'split'; a: number; b: number }
  | { op: 'jmp'; to: number }
  | { op: 'assert'; kind: 'bol' | 'eol' | 'wordb' | 'nwordb' }
  | { op: 'match' };

class Unsupported extends Error {}

interface Flags {
  i: boolean;
  m: boolean;
  s: boolean;
  u: boolean;
  y: boolean;
}

// ─── Syntax tree ─────────────────────────────────────────────────────────────

type Node =
  | { t: 'empty' }
  | { t: 'char'; test: CharTest }
  | { t: 'assert'; kind: 'bol' | 'eol' | 'wordb' | 'nwordb' }
  | { t: 'cat'; items: Node[] }
  | { t: 'alt'; items: Node[] }
  | { t: 'rep'; node: Node; min: number; max: number };

const LINE_TERMINATORS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);
const isWordCode = (c: number): boolean =>
  (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;

const nativeClassCache = new Map<string, RegExp>();
const NATIVE_CLASS_CACHE_MAX = 1024;

/** A one-character test backed by a native regex source (no repetition inside, so no backtracking). */
function nativeClass(source: string, flags: Flags): CharTest {
  const reFlags = `${flags.i ? 'i' : ''}${flags.u ? 'u' : ''}s`;
  const cacheKey = `${reFlags}|${source}`;
  let re = nativeClassCache.get(cacheKey);
  if (!re) {
    re = new RegExp(`^(?:${source})$`, reFlags);
    if (nativeClassCache.size >= NATIVE_CLASS_CACHE_MAX) nativeClassCache.clear();
    nativeClassCache.set(cacheKey, re);
  }
  const classRe = re;
  const cache = new Map<number, boolean>();
  return (code) => {
    const hit = cache.get(code);
    if (hit !== undefined) return hit;
    const result = classRe.test(String.fromCodePoint(code));
    if (cache.size < 4096) cache.set(code, result);
    return result;
  };
}

function escapeForClass(code: number): string {
  return code <= 0xffff
    ? `\\u${code.toString(16).padStart(4, '0')}`
    : `\\u{${code.toString(16)}}`;
}

class Parser {
  private pos = 0;
  private states = 0;

  constructor(
    private readonly src: string,
    private readonly flags: Flags
  ) {}

  parse(): Node {
    const node = this.disjunction();
    if (this.pos < this.src.length) throw new Unsupported('unexpected )');
    return node;
  }

  private peek(): string | undefined {
    return this.src[this.pos];
  }

  private eat(ch: string): boolean {
    if (this.src[this.pos] === ch) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private disjunction(): Node {
    const alternatives: Node[] = [this.alternative()];
    while (this.eat('|')) alternatives.push(this.alternative());
    return alternatives.length === 1 ? alternatives[0] : { t: 'alt', items: alternatives };
  }

  private alternative(): Node {
    const items: Node[] = [];
    while (this.pos < this.src.length && this.peek() !== '|' && this.peek() !== ')') {
      items.push(this.term());
    }
    if (items.length === 0) return { t: 'empty' };
    return items.length === 1 ? items[0] : { t: 'cat', items };
  }

  private term(): Node {
    const ch = this.peek()!;
    if (ch === '^') {
      this.pos += 1;
      this.noQuantifier();
      return { t: 'assert', kind: 'bol' };
    }
    if (ch === '$') {
      this.pos += 1;
      this.noQuantifier();
      return { t: 'assert', kind: 'eol' };
    }
    if (ch === '\\' && (this.src[this.pos + 1] === 'b' || this.src[this.pos + 1] === 'B')) {
      const kind = this.src[this.pos + 1] === 'b' ? 'wordb' : 'nwordb';
      this.pos += 2;
      this.noQuantifier();
      return { t: 'assert', kind };
    }
    const atom = this.atom();
    return this.quantifier(atom);
  }

  private noQuantifier(): void {
    const next = this.peek();
    if (next === '*' || next === '+' || next === '?' || next === '{') {
      throw new Unsupported('quantifier on an assertion');
    }
  }

  private quantifier(atom: Node): Node {
    const ch = this.peek();
    let min: number;
    let max: number;
    if (ch === '*') {
      this.pos += 1;
      min = 0;
      max = Infinity;
    } else if (ch === '+') {
      this.pos += 1;
      min = 1;
      max = Infinity;
    } else if (ch === '?') {
      this.pos += 1;
      min = 0;
      max = 1;
    } else if (ch === '{') {
      const match = /^\{(\d+)(?:(,)(\d*))?\}/.exec(this.src.slice(this.pos));
      if (!match) {
        // A lone `{` is a literal in legacy mode; keep it simple and refuse.
        throw new Unsupported('bare brace');
      }
      min = Number(match[1]);
      max = match[2] === undefined ? min : match[3] === '' ? Infinity : Number(match[3]);
      if (max < min) throw new Unsupported('bad range');
      if (min > MAX_PROGRAM_STATES || (max !== Infinity && max > MAX_PROGRAM_STATES)) {
        throw new Unsupported('repetition too large');
      }
      this.pos += match[0].length;
    } else {
      return atom;
    }
    this.eat('?'); // lazy: same answer for "does it match"
    if (atom.t === 'assert') throw new Unsupported('quantifier on an assertion');
    return { t: 'rep', node: atom, min, max };
  }

  private atom(): Node {
    const ch = this.src[this.pos];
    if (ch === '(') return this.group();
    if (ch === '[') return this.charClass();
    if (ch === '.') {
      this.pos += 1;
      const dotAll = this.flags.s;
      return { t: 'char', test: (c) => dotAll || !LINE_TERMINATORS.has(c) };
    }
    if (ch === '\\') return this.escape();
    if (ch === '*' || ch === '+' || ch === '?') throw new Unsupported('nothing to repeat');
    if (ch === ')' || ch === '{' || ch === '}' || ch === ']') {
      // `{` `}` `]` are literals in legacy mode, errors with `u`; either way not worth supporting.
      throw new Unsupported('unescaped metacharacter');
    }
    return this.literalChar();
  }

  /** One pattern character: a code point with `u`, a code unit without it. */
  private readCode(): number {
    const code = this.flags.u ? this.src.codePointAt(this.pos)! : this.src.charCodeAt(this.pos);
    this.pos += code > 0xffff ? 2 : 1;
    return code;
  }

  private literalChar(): Node {
    return { t: 'char', test: this.literalTest(this.readCode()) };
  }

  private literalTest(code: number): CharTest {
    if (!this.flags.i) return (c) => c === code;
    return nativeClass(escapeForClass(code), this.flags);
  }

  private group(): Node {
    this.pos += 1; // (
    if (this.peek() === '?') {
      const rest = this.src.slice(this.pos);
      if (rest.startsWith('?:')) {
        this.pos += 2;
      } else if (/^\?<[A-Za-z_$][\w$]*>/.test(rest)) {
        this.pos += rest.indexOf('>') + 1;
      } else {
        throw new Unsupported('lookaround or modifier group');
      }
    }
    const inner = this.disjunction();
    if (!this.eat(')')) throw new Unsupported('unterminated group');
    return inner;
  }

  /** Escape outside a class: a char node. */
  private escape(): Node {
    const value = this.escapeValue(false);
    return { t: 'char', test: value.test };
  }

  /**
   * One escape sequence. `code` is set when it denotes exactly one character
   * (so it can bound a class range), absent for `\d`, `\w`, `\p{..}` and friends.
   */
  private escapeValue(inClass: boolean): { test: CharTest; code?: number } {
    this.pos += 1; // backslash
    const ch = this.src[this.pos];
    if (ch === undefined) throw new Unsupported('dangling backslash');
    this.pos += 1;
    const single = (code: number): { test: CharTest; code: number } => ({
      test: this.literalTest(code),
      code,
    });
    switch (ch) {
      case 'd':
      case 'D':
      case 'w':
      case 'W':
      case 's':
      case 'S':
        return { test: nativeClass(`\\${ch}`, this.flags) };
      case 'p':
      case 'P': {
        if (!this.flags.u) return single(ch.charCodeAt(0));
        const match = /^\{[^}]*\}/.exec(this.src.slice(this.pos));
        if (!match) throw new Unsupported('bad property escape');
        this.pos += match[0].length;
        return { test: nativeClass(`\\${ch}${match[0]}`, this.flags) };
      }
      case 'k':
        throw new Unsupported('named backreference');
      case 'n':
        return single(0x0a);
      case 'r':
        return single(0x0d);
      case 't':
        return single(0x09);
      case 'v':
        return single(0x0b);
      case 'f':
        return single(0x0c);
      case 'b':
        if (inClass) return single(0x08);
        throw new Unsupported('assertion in atom position');
      case '0':
        if (/^\d/.test(this.src.slice(this.pos, this.pos + 1))) throw new Unsupported('octal');
        return single(0);
      case 'x': {
        const hex = /^[0-9a-fA-F]{2}/.exec(this.src.slice(this.pos));
        if (!hex) throw new Unsupported('bad \\x escape');
        this.pos += 2;
        return single(parseInt(hex[0], 16));
      }
      case 'u': {
        const braced = this.flags.u ? /^\{([0-9a-fA-F]+)\}/.exec(this.src.slice(this.pos)) : null;
        if (braced) {
          this.pos += braced[0].length;
          const code = parseInt(braced[1], 16);
          if (code > 0x10ffff) throw new Unsupported('bad code point');
          return single(code);
        }
        const hex = /^[0-9a-fA-F]{4}/.exec(this.src.slice(this.pos));
        if (!hex) throw new Unsupported('bad \\u escape');
        this.pos += 4;
        return single(parseInt(hex[0], 16));
      }
      case 'c': {
        const letter = this.src[this.pos];
        if (letter === undefined || !/[A-Za-z]/.test(letter)) throw new Unsupported('bad \\c escape');
        this.pos += 1;
        return single(letter.charCodeAt(0) % 32);
      }
      default:
        if (/[1-9]/.test(ch)) throw new Unsupported('backreference');
        if (/[A-Za-z]/.test(ch) && this.flags.u) throw new Unsupported('unknown escape');
        return single(ch.codePointAt(0)!);
    }
  }

  private charClass(): Node {
    this.pos += 1; // [
    const negate = this.eat('^');
    const parts: CharTest[] = [];
    let count = 0;
    while (true) {
      const ch = this.src[this.pos];
      if (ch === undefined) throw new Unsupported('unterminated class');
      if (ch === ']') {
        if (count === 0) throw new Unsupported('empty class'); // `[]` / `[^]` corner cases
        this.pos += 1;
        break;
      }
      count += 1;
      const lo = this.classAtom();
      if (
        this.peek() === '-' &&
        this.src[this.pos + 1] !== undefined &&
        this.src[this.pos + 1] !== ']'
      ) {
        const save = this.pos;
        this.pos += 1;
        const hi = this.classAtom();
        if (lo.code !== undefined && hi.code !== undefined) {
          if (hi.code < lo.code) throw new Unsupported('bad class range');
          const loCode = lo.code;
          const hiCode = hi.code;
          parts.push(
            this.flags.i
              ? nativeClass(`[${escapeForClass(loCode)}-${escapeForClass(hiCode)}]`, this.flags)
              : (c) => c >= loCode && c <= hiCode
          );
          continue;
        }
        // `[\d-x]`: the dash is a literal.
        this.pos = save;
      }
      parts.push(lo.test);
    }
    const test: CharTest = (c) => {
      const inside = parts.some((part) => part(c));
      return negate ? !inside : inside;
    };
    return { t: 'char', test };
  }

  private classAtom(): { test: CharTest; code?: number } {
    if (this.src[this.pos] === '\\') return this.escapeValue(true);
    const code = this.readCode();
    return { test: this.literalTest(code), code };
  }
}

// ─── Compilation ─────────────────────────────────────────────────────────────

function emit(node: Node, program: Inst[]): void {
  if (program.length > MAX_PROGRAM_STATES) throw new Unsupported('program too large');
  switch (node.t) {
    case 'empty':
      return;
    case 'char':
      program.push({ op: 'char', test: node.test });
      return;
    case 'assert':
      program.push({ op: 'assert', kind: node.kind });
      return;
    case 'cat':
      for (const item of node.items) emit(item, program);
      return;
    case 'alt': {
      const jumps: number[] = [];
      for (let i = 0; i < node.items.length; i += 1) {
        if (i < node.items.length - 1) {
          const split = program.length;
          program.push({ op: 'split', a: split + 1, b: -1 });
          emit(node.items[i], program);
          jumps.push(program.length);
          program.push({ op: 'jmp', to: -1 });
          (program[split] as { op: 'split'; a: number; b: number }).b = program.length;
        } else {
          emit(node.items[i], program);
        }
      }
      for (const at of jumps) (program[at] as { op: 'jmp'; to: number }).to = program.length;
      return;
    }
    case 'rep': {
      for (let i = 0; i < node.min; i += 1) emit(node.node, program);
      if (node.max === Infinity) {
        const split = program.length;
        program.push({ op: 'split', a: split + 1, b: -1 });
        emit(node.node, program);
        program.push({ op: 'jmp', to: split });
        (program[split] as { op: 'split'; a: number; b: number }).b = program.length;
      } else {
        const optional = node.max - node.min;
        const splits: number[] = [];
        for (let i = 0; i < optional; i += 1) {
          const split = program.length;
          splits.push(split);
          program.push({ op: 'split', a: split + 1, b: -1 });
          emit(node.node, program);
        }
        for (const split of splits) (program[split] as { op: 'split'; a: number; b: number }).b = program.length;
      }
      return;
    }
  }
}

function parseFlags(flags: string | undefined): Flags {
  const raw = flags ?? '';
  const seen = new Set<string>();
  for (const ch of raw) {
    if (!'gimsuyd'.includes(ch) || seen.has(ch)) throw new Unsupported('unsupported flags');
    seen.add(ch);
  }
  return { i: seen.has('i'), m: seen.has('m'), s: seen.has('s'), u: seen.has('u'), y: seen.has('y') };
}

/**
 * Compile `pattern` for linear-time matching, or `null` when it is invalid, too
 * long, too large once expanded, or uses a construct a linear matcher cannot
 * honor (backreferences, lookaround).
 */
export function compileLinearRegex(pattern: string, flags?: string): LinearRegex | null {
  if (typeof pattern !== 'string' || pattern.length > MAX_PATTERN_CHARS) return null;
  try {
    // Syntax errors are the platform's to report (compiling never backtracks).
    new RegExp(pattern, flags);
    const parsedFlags = parseFlags(flags);
    const tree = new Parser(pattern, parsedFlags).parse();
    const program: Inst[] = [];
    emit(tree, program);
    program.push({ op: 'match' });
    if (program.length > MAX_PROGRAM_STATES) return null;
    return { test: (input) => run(program, parsedFlags, input) };
  } catch {
    return null;
  }
}

// ─── Execution (Pike VM, unanchored search) ──────────────────────────────────

function run(program: Inst[], flags: Flags, input: string): boolean {
  const units: number[] = [];
  if (flags.u) {
    for (const ch of input) units.push(ch.codePointAt(0)!);
  } else {
    for (let i = 0; i < input.length; i += 1) units.push(input.charCodeAt(i));
  }
  const n = units.length;
  const size = program.length;

  let current: number[] = [];
  let next: number[] = [];
  const mark = new Int32Array(size).fill(-1);
  let steps = 0;
  let exhausted = false;
  let matched = false;

  const wordAt = (pos: number): boolean => pos >= 0 && pos < n && isWordCode(units[pos]);

  const assertHolds = (kind: 'bol' | 'eol' | 'wordb' | 'nwordb', pos: number): boolean => {
    switch (kind) {
      case 'bol':
        return pos === 0 || (flags.m && LINE_TERMINATORS.has(units[pos - 1]));
      case 'eol':
        return pos === n || (flags.m && LINE_TERMINATORS.has(units[pos]));
      case 'wordb':
        return wordAt(pos - 1) !== wordAt(pos);
      case 'nwordb':
        return wordAt(pos - 1) === wordAt(pos);
    }
  };

  // Follow epsilon edges from `pc` at position `pos`; `generation` stamps visited states.
  const addThread = (list: number[], startPc: number, pos: number, generation: number): void => {
    const stack = [startPc];
    while (stack.length > 0) {
      const pc = stack.pop()!;
      if (mark[pc] === generation) continue;
      mark[pc] = generation;
      steps += 1;
      if (steps > MAX_STEPS) {
        exhausted = true;
        return;
      }
      const inst = program[pc];
      switch (inst.op) {
        case 'jmp':
          stack.push(inst.to);
          break;
        case 'split':
          // Push b first so a is explored first (order is irrelevant to the boolean answer).
          stack.push(inst.b, inst.a);
          break;
        case 'assert':
          if (assertHolds(inst.kind, pos)) stack.push(pc + 1);
          break;
        case 'match':
          matched = true;
          break;
        case 'char':
          list.push(pc);
          break;
      }
    }
  };

  for (let pos = 0; pos <= n; pos += 1) {
    const generation = pos;
    // Unanchored search: a new attempt may start at every position (only at 0 when sticky).
    if (!flags.y || pos === 0) addThread(current, 0, pos, generation);
    if (matched) return true;
    if (exhausted) return false;
    if (pos === n) break;

    const code = units[pos];
    next = [];
    // Threads that survive this character are stamped with the next generation.
    for (const pc of current) {
      steps += 1;
      if (steps > MAX_STEPS) return false;
      const inst = program[pc] as { op: 'char'; test: CharTest };
      if (inst.test(code)) addThread(next, pc + 1, pos + 1, pos + 1);
      if (matched) return true;
      if (exhausted) return false;
    }
    current = next;
    if (current.length === 0 && flags.y) return false;
  }
  return matched;
}
