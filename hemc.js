#!/usr/bin/env node
'use strict';
/**
 * HEMC v1.0 - a tiny interpreted language. Zero dependencies (Node.js >= 16).
 * Sections: errors, source helpers, expression parser, statement parser,
 * runtime, GUI server, CLI/REPL.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');

const VERSION = '1.0.0';
const MAX_DEPTH = 400;          // maximum run.* recursion depth
const MAX_CELLS = 1000000;      // maximum cells in one table

/* ───────────────────────── Errors ───────────────────────── */

class HemcError extends Error {
  constructor(msg, line, incomplete = false) {
    super(msg);
    this.line = line;
    this.incomplete = incomplete; // true = REPL should ask for more input
  }
}

/* ───────────────────────── Source helpers ───────────────────────── */

// Replace `// comments` with nothing (not inside "quotes" or [brackets]).
function stripComments(src) {
  return src.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => {
    let quote = false, depth = 0;
    const scan = line.replace(/\[\[\[/g, '   ');
    for (let i = 0; i < scan.length; i++) {
      const c = scan[i];
      if (c === '"' && scan[i - 1] !== '\\') quote = !quote;
      else if (!quote && c === '[') depth++;
      else if (!quote && c === ']') depth--;
      else if (!quote && depth <= 0 && c === '/' && scan[i + 1] === '/' && (i === 0 || /\s/.test(scan[i - 1]))) {
        return line.slice(0, i);
      }
    }
    return line;
  }).join('\n');
}

// Split at top level (outside quotes and any kind of bracket).
function splitTop(text, sep) {
  const parts = [];
  let depth = 0, quote = false, last = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' && text[i - 1] !== '\\') quote = !quote;
    if (quote) continue;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (depth === 0 && text.startsWith(sep, i)) {
      parts.push(text.slice(last, i));
      i += sep.length - 1;
      last = i + 1;
    }
  }
  parts.push(text.slice(last));
  return parts;
}

class Scanner {
  constructor(src, baseLine = 1) { this.src = src; this.pos = 0; this.baseLine = baseLine; }
  line(pos = this.pos) { return this.baseLine + this.src.slice(0, pos).split('\n').length - 1; }
  fail(msg) { throw new HemcError(msg, this.line(), this.pos >= this.src.length); }
  ws() { while (this.pos < this.src.length && /[\s;]/.test(this.src[this.pos])) this.pos++; }
  inline() { while (this.src[this.pos] === ' ' || this.src[this.pos] === '\t') this.pos++; }
  eof() { this.ws(); return this.pos >= this.src.length; }
  peek(s) { return this.src.startsWith(s, this.pos); }
  eat(s) { if (this.peek(s)) { this.pos += s.length; return true; } return false; }
  expect(s) { this.ws(); if (!this.eat(s)) this.fail(`Expected "${s}"`); }
  match(re) {
    re.lastIndex = this.pos;
    const m = re.exec(this.src);
    if (m) this.pos = re.lastIndex;
    return m;
  }
  // Read a balanced group such as [..], {..} or (..) and return its inner text.
  group(open, close, quotes = true) {
    this.expect(open);
    const start = this.pos;
    let depth = 1, quote = false;
    for (; this.pos < this.src.length; this.pos++) {
      const c = this.src[this.pos];
      if (quotes && c === '"' && this.src[this.pos - 1] !== '\\') quote = !quote;
      if (quote) continue;
      if (c === open) depth++;
      else if (c === close && --depth === 0) return this.src.slice(start, this.pos++);
    }
    return this.fail(`Missing "${close}"`);
  }
}

/* ───────────────────────── Expression parser ───────────────────────── */

const WORD = /[\p{L}_][\p{L}\p{N}_]*/yu;
// Words that start a statement and therefore never join a multi-word name.
const STARTERS = /^(prt|s|var|run|ret|next|fn|Doc|in)$/;

const BINARY = [ // lowest precedence first
  ['||'], ['&&'], ['|'], ['^'], ['&'],
  ['==', '!=', '><'], ['<=', '>=', '<', '>'],
  ['<<', '>>'], ['+', '-'], ['*', '/', '%'],
];

function peekOp(sc, ops) {
  for (const op of ops) {
    if (!sc.peek(op)) continue;
    const next = sc.src[sc.pos + op.length];
    if ((op === '|' && next === '|') || (op === '&' && next === '&')) continue;
    if ((op === '<' && next === '<') || (op === '>' && (next === '<' || next === '>'))) continue;
    if (op === '*' && next === '*') continue;
    return op;
  }
  return null;
}

function parseExpr(sc, level = 0) {
  if (level === BINARY.length) return parseUnary(sc);
  let left = parseExpr(sc, level + 1);
  for (;;) {
    const save = sc.pos;
    sc.ws();
    const op = peekOp(sc, BINARY[level]);
    if (!op) { sc.pos = save; return left; }
    sc.pos += op.length;
    left = { t: 'bin', op, a: left, b: parseExpr(sc, level + 1) };
  }
}

function parseUnary(sc) {
  sc.ws();
  if (sc.eat('-')) return { t: 'neg', a: parseUnary(sc) };
  let node = parsePostfix(sc);
  const save = sc.pos;
  sc.ws();
  if (sc.eat('**')) return { t: 'bin', op: '**', a: node, b: parseUnary(sc) };
  sc.pos = save;
  return node;
}

function parsePostfix(sc) {
  let node = parsePrimary(sc);
  while (sc.src[sc.pos] === '!' && sc.src[sc.pos + 1] !== '=') { sc.pos++; node = { t: 'fact', a: node }; }
  return node;
}

function parseList(sc, close) {
  const items = [];
  sc.ws();
  if (sc.eat(close)) return items;
  do { items.push(parseExpr(sc)); sc.ws(); } while (sc.eat(','));
  sc.expect(close);
  return items;
}

function parsePrimary(sc) {
  sc.ws();
  if (sc.eat('(') || sc.eat('{')) {
    const close = sc.src[sc.pos - 1] === '(' ? ')' : '}';
    const inner = parseExpr(sc);
    sc.expect(close);
    return inner;
  }
  if (sc.eat('[')) return { t: 'list', items: parseList(sc, ']') };
  const str = sc.match(/"((?:\\.|[^"\\])*)"/y);
  if (str) return { t: 'lit', v: str[1].replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c)) };
  const num = sc.match(/\d+(\.\d+)?/y);
  if (num) {
    // A leading zero ({01}) means "variable with ID 1".
    if (/^0\d+$/.test(num[0])) return { t: 'ref', name: num[0], id: num[0] };
    return { t: 'lit', v: Number(num[0]) };
  }
  if (sc.peek('run.')) { sc.pos += 4; return parseCall(sc); }
  // Builtins may also be written without "run.", e.g. abs(x)
  const fn = sc.match(/([a-z]+)\(/y);
  if (fn) {
    if (Object.prototype.hasOwnProperty.call(BUILTINS, fn[1])) return { t: 'call', name: fn[1], args: parseList(sc, ')') };
    sc.pos -= fn[0].length;
  }
  return parseRef(sc);
}

function parseCall(sc) {
  const name = sc.match(WORD);
  if (!name) sc.fail('Expected a function name after run.');
  sc.expect('[');
  return { t: 'call', name: name[0], args: parseList(sc, ']') };
}

// Read a name; names may contain single spaces, e.g. "fibonaci number".
function parseName(sc) {
  const first = sc.match(WORD);
  if (!first) return null;
  let name = first[0];
  for (;;) {
    const save = sc.pos;
    if (!sc.match(/[ \t]+/y)) break;
    const next = sc.match(WORD);
    if (!next || STARTERS.test(next[0])) { sc.pos = save; break; }
    name += ' ' + next[0];
  }
  return name;
}

function parseIndex(sc) {
  if (sc.peek('{')) {
    sc.pos++;
    const e = parseExpr(sc);
    sc.expect('}');
    return e;
  }
  const d = sc.match(/\d+/y);
  if (!d) sc.fail('Expected a column/row index');
  return { t: 'lit', v: Number(d[0]) };
}

// Parses: name | name.ID | usr.from | inp.01 | lst.01[.bX.lY] | B.bX.lY
function parseRef(sc) {
  if (sc.peek('s.')) sc.pos += 2;
  let name = parseName(sc);
  if (!name) sc.fail('Expected a value');
  if (name === 'lst') {
    const id = sc.match(/\.(\d+)/y);
    if (id) name = 'lst.' + Number(id[1]);
  }
  if (sc.match(/\.b(?=\d|\{)/y)) {
    const col = parseIndex(sc);
    if (!sc.eat('.l')) sc.fail('Expected ".l<row>" after the column');
    return { t: 'cell', table: name, col, row: parseIndex(sc) };
  }
  if (name === 'inp') {
    const id = sc.match(/\.(\w+)/y);
    return { t: 'ref', name: id ? 'inp.' + id[1] : 'inp' };
  }
  if (name === 'usr') {
    let part;
    while ((part = sc.match(/\.([A-Za-z]+)/y))) name += '.' + part[1];
    return { t: 'ref', name };
  }
  const id = sc.match(/\.(\d+)/y);
  return { t: 'ref', name, id: id ? id[1] : undefined };
}

// Parse a whole string as one expression.
function exprFrom(text, line) {
  const sc = new Scanner(text, line);
  const node = parseExpr(sc);
  if (!sc.eof()) sc.fail(`Unexpected "${sc.src.slice(sc.pos)}" in expression`);
  return node;
}

// "text {expr} more" -> array of strings and expression nodes.
function parseTemplate(text, line) {
  const sc = new Scanner(text, line);
  const parts = [];
  let buf = '';
  while (sc.pos < text.length) {
    if (text[sc.pos] === '{') {
      if (buf) parts.push(buf);
      buf = '';
      parts.push(exprFrom(sc.group('{', '}'), line));
    } else buf += text[sc.pos++];
  }
  if (buf) parts.push(buf);
  return parts;
}

/* ───────────────────────── Statement parser ───────────────────────── */

function parseProgram(src, baseLine = 1) {
  const sc = new Scanner(stripComments(src), baseLine);
  const body = [];
  while (!sc.eof()) body.push(parseStatement(sc));
  return body;
}

function parseBlock(sc) {
  sc.expect('{');
  const body = [];
  for (;;) {
    sc.ws();
    if (sc.eat('}')) return body;
    if (sc.pos >= sc.src.length) sc.fail('Missing "}"');
    body.push(parseStatement(sc));
  }
}

function parsePosition(sc) {
  const save = sc.pos;
  sc.ws();
  if (!sc.eat('l.x')) { sc.pos = save; return { x: null, y: null }; }
  const x = exprFrom(sc.group('(', ')'), sc.line());
  if (!sc.eat('y')) sc.fail('Expected y(...) after l.x(...)');
  return { x, y: exprFrom(sc.group('(', ')'), sc.line()) };
}

function parseStatement(sc) {
  sc.ws();
  const line = sc.line();
  const node = (t, extra) => ({ t, line, ...extra });

  if (sc.eat('...')) return node('break');
  if (sc.match(/next(?![\p{L}\p{N}_.])/yu)) return node('next');
  if (sc.eat('[[[')) return parseLoop(sc, line);
  if (sc.match(/HMC\.GUI\.imp/y)) return node('gui');

  if (sc.eat('var.')) {
    const id = sc.match(/\d+/y);
    if (!id) sc.fail('Expected a numeric ID after var.');
    const value = exprFrom(sc.group('{', '}'), line);
    let name = null, type = null;
    for (;;) {
      const save = sc.pos;
      sc.inline();
      if (!sc.peek('[') || sc.peek('[[[')) { sc.pos = save; break; }
      const note = sc.group('[', ']').trim();
      const hint = /^(number|numer|num|int|float|string|str|text)(\s+var\b.*)?$/i.exec(note);
      if (hint) type = /^(s|t)/i.test(hint[1]) ? 'string' : 'number';
      else name = note;
    }
    return node('var', { id: String(Number(id[0])), value, name, type });
  }

  if (sc.eat('prt.c')) return node('print', { tpl: parseTemplate(sc.group('[', ']', false), line) });

  if (sc.eat('fn.')) {
    const name = sc.match(WORD);
    if (!name) sc.fail('Expected a function name after fn.');
    const params = sc.group('[', ']').split(',').map((p) => p.trim()).filter(Boolean);
    return node('fn', { name: name[0], params, body: parseBlock(sc) });
  }
  if (sc.eat('ret.')) return node('ret', { value: exprFrom(sc.group('{', '}'), line) });
  if (sc.eat('run.')) return node('expr', { value: parseCall(sc) });

  if (sc.eat('$.mouse.evt')) {
    const m = /^\s*click\s*\[([^\]]*)\]\s*$/.exec(sc.group('(', ')'));
    if (!m) sc.fail('Expected $.mouse.evt(click[button])');
    return node('click', { button: m[1].trim(), body: parseBlock(sc) });
  }
  if (sc.eat('$c.usr')) {
    const word = sc.group('[', ']').trim();
    return node('input', { word, body: parseBlock(sc) });
  }
  if (sc.eat('$')) {
    if (sc.peek('[')) return node('if', { cond: parseCondition(sc.group('[', ']'), line), body: parseBlock(sc) });
    const ref = parseRef(sc);
    if (ref.t === 'cell') {
      const test = parseTest(sc.group('(', ')'), line);
      return node('if', { cond: [{ left: ref, ...test }], body: parseBlock(sc) });
    }
    const value = exprFrom(sc.group('[', ']'), line);
    return node('contains', { table: ref, value, body: parseBlock(sc) });
  }

  if (sc.eat('Doc.bg')) {
    const rgb = splitTop(sc.group('(', ')'), ',').map((p) => exprFrom(p, line));
    if (rgb.length !== 3) sc.fail('Doc.bg needs (r, g, b)');
    return node('bg', { rgb });
  }
  if (sc.eat('Doc.img')) {
    const src = exprFrom(sc.group('(', ')'), line);
    return node('widget', { kind: 'img', src, ...parsePosition(sc) });
  }
  if (sc.eat('.btn')) {
    const color = sc.group('(', ')').trim();
    let label = parseTemplate('', line);
    if (sc.peek('[') && !sc.peek('[[[')) label = parseTemplate(sc.group('[', ']', false), line);
    return node('widget', { kind: 'btn', color, label, ...parsePosition(sc) });
  }
  if (sc.peek('.inp.')) {
    sc.pos += 5;
    const id = sc.match(/\w+/y);
    if (!id) sc.fail('Expected an input ID, e.g. .inp.01(w)');
    const color = sc.peek('(') ? sc.group('(', ')').trim() : 'w';
    return node('widget', { kind: 'inp', name: 'inp.' + id[0], color, ...parsePosition(sc) });
  }
  const txt = sc.match(/\.(\w+)\.txt(?=\[)/y);
  if (txt) {
    const tpl = parseTemplate(sc.group('[', ']', false), line);
    return node('widget', { kind: 'txt', color: txt[1], label: tpl, ...parsePosition(sc) });
  }

  if (sc.peek('s.')) return parseSet(sc, line);
  if (sc.peek('{')) return node('show', { value: exprFrom(sc.group('{', '}'), line) });
  return sc.fail(`Unknown statement: "${sc.src.slice(sc.pos).split('\n')[0]}"`);
}

function parseSet(sc, line) {
  sc.pos += 2;
  const target = parseRef(sc);
  sc.inline();
  if (sc.peek('[')) return parseTableOp(sc, line, target);
  sc.expect('=');
  sc.ws();
  let slide = false;
  if (sc.peek('[')) { sc.group('[', ']'); slide = true; sc.ws(); }
  const value = exprFrom(sc.group('{', '}'), line);
  return { t: 'set', line, target, value, slide };
}

// s.T[ ... ] is either a swap (contains "...") or a table definition.
function parseTableOp(sc, line, target) {
  if (target.t !== 'ref') sc.fail('Expected a table name');
  const table = target.name === 'lst' && target.id ? 'lst.' + Number(target.id) : target.name;
  const inner = sc.group('[', ']');
  const sides = splitTop(inner, '...');
  if (sides.length === 2) {
    return { t: 'swap', line, table, a: parseSelector(sides[0], line), b: parseSelector(sides[1], line) };
  }
  const rows = parseRows(inner, line);
  let alias = null;
  const save = sc.pos;
  sc.inline();
  if (sc.peek('[') && !sc.peek('[[[')) alias = sc.group('[', ']').trim();
  else sc.pos = save;
  return { t: 'table', line, table, rows, alias };
}

function parseSelector(text, line) {
  const sc = new Scanner(text.trim(), line);
  let out;
  if (sc.peek('{')) { // dynamic selector: a variable holding "b5.l7", "l2" or "b3"
    out = { dynamic: exprFrom(sc.group('{', '}'), line) };
  } else if (sc.eat('b')) {
    out = { col: parseIndex(sc) };
    if (sc.eat('.l')) out.row = parseIndex(sc);
  } else if (sc.eat('l')) {
    out = { row: parseIndex(sc) };
  } else sc.fail(`Bad swap operand "${text.trim()}"`);
  if (!sc.eof()) sc.fail(`Bad swap operand "${text.trim()}"`);
  return out;
}

function parseRows(inner, line) {
  // Find "lN." row markers at top level.
  const marks = [];
  let depth = 0, quote = false;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '"' && inner[i - 1] !== '\\') quote = !quote;
    if (quote) continue;
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (depth === 0 && c === 'l' && (i === 0 || /[\s,]/.test(inner[i - 1]))) {
      const m = /^l(\d+)\./.exec(inner.slice(i));
      if (m) { marks.push({ row: Number(m[1]), at: i, from: i + m[0].length }); i += m[0].length - 1; }
    }
  }
  if (!marks.length) throw new HemcError('A table needs rows such as [l1. a, b, c]', line);
  return marks.map((mark, k) => {
    const body = inner.slice(mark.from, k + 1 < marks.length ? marks[k + 1].at : inner.length);
    const cells = splitTop(body, ',').map((s) => s.trim()).filter(Boolean).map((item) => {
      const rep = /^(\d+)\s*(\{[\s\S]*\})$/.exec(item); // 128{0}
      if (rep) return { count: Number(rep[1]), value: exprFrom(rep[2], line) };
      // Bare words are literal strings; use {x} to insert a variable.
      if (/^[\p{L}_.][\p{L}\p{N}_.]*$/u.test(item)) return { count: 1, value: { t: 'lit', v: item } };
      return { count: 1, value: exprFrom(item, line) };
    });
    return { row: mark.row, cells };
  });
}

// "(10)", "(><10)", "(>=0)" -> { op, right }
function parseTest(text, line) {
  const m = /^\s*(><|!=|>=|<=|==|>|<|=)?([\s\S]+)$/.exec(text);
  if (!m) throw new HemcError(`Bad condition (${text})`, line);
  return { op: !m[1] || m[1] === '=' ? '==' : m[1], right: exprFrom(m[2], line) };
}

// score(>10) & y(<5)   - or any boolean expression such as x >= 1
function parseCondition(text, line) {
  return splitTop(text, '&').map((s) => s.trim()).filter(Boolean).map((part) => {
    const m = /^(.+?)\(([\s\S]*)\)$/.exec(part);
    if (m && /^(s\.)?[\p{L}_\d][\p{L}\p{N}_. {}]*$/u.test(m[1].trim()) && !BUILTINS[m[1].trim()] && !m[1].startsWith('run.')) {
      return { left: exprFrom(m[1], line), ...parseTest(m[2], line) };
    }
    return { left: exprFrom(part, line), op: null };
  });
}

function parseLoop(sc, line) {
  const node = { t: 'loop', line, kind: 'forever', delay: 0, body: [] };
  sc.inline();
  let m;
  if ((m = sc.match(/(\d+(\.\d+)?|\.\d+)[ \t]*(\.\})?/y))) {
    node.delay = Number(m[1]);
  } else if ((m = sc.match(/([\p{L}_][\p{L}\p{N}_]*)[ \t]*\{(?=[^}\n]*\.\.)/yu))) {
    node.kind = 'range';
    node.name = m[1];
    const inner = sc.src.slice(sc.pos, sc.src.indexOf('}', sc.pos));
    const depthSafe = /^([^\n]*?)\.\.([^\n]*)$/.exec(inner);
    if (!depthSafe) sc.fail('Expected a range such as i{1..8}');
    node.from = exprFrom(depthSafe[1], line);
    node.to = exprFrom(depthSafe[2], line);
    sc.pos += inner.length + 1;
  } else if ((m = sc.match(/([\p{L}_][\p{L}\p{N}_]*)[ \t]+in[ \t]+/yu))) {
    node.kind = 'each';
    node.name = m[1];
    node.list = parseExpr(sc);
  }
  sc.ws();
  sc.eat('{'); // an opening brace is optional
  for (;;) {
    sc.ws();
    if (sc.eat('}')) break;
    if (sc.pos >= sc.src.length) sc.fail('Loop is missing its closing "}"');
    node.body.push(parseStatement(sc));
  }
  // Counter rule:  }= 1, 2, ... : s.name = 1, 2, ...
  const save = sc.pos;
  sc.inline();
  if (sc.eat('=')) {
    const rule = sc.match(/[ \t]*(-?\d+)([ \t]*,[ \t]*(-?\d+))?([ \t]*,[ \t]*\.\.\.)?[ \t]*:[ \t]*/y);
    if (!rule || !sc.eat('s.')) sc.fail('Expected: }= 1, 2, ... : s.name = 1, 2, ...');
    const target = parseRef(sc);
    if (!sc.match(/[ \t]*=[^\n]*/y)) sc.fail('Expected "= 1, 2, ..." after the counter name');
    const start = Number(rule[1]);
    node.counter = { target, start, step: rule[3] !== undefined ? Number(rule[3]) - start : 1 };
  } else sc.pos = save;
  return node;
}

/* ───────────────────────── Runtime ───────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));

function format(v) {
  if (Array.isArray(v)) return v.map(format).join(', ');
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(parseFloat(v.toFixed(10)));
  return String(v);
}

const truthy = (v) => (Array.isArray(v) ? v.length > 0 : Boolean(v));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

const BUILTINS = {
  rand: (a, b) => Math.floor(Math.random() * (b - a + 1)) + a,
  abs: (a) => Math.abs(a),
  floor: (a) => Math.floor(a),
  len: (a) => a.length,
  push: (list, v) => { list.push(v); return list; },
  at: (list, i) => { if (i < 1 || i > list.length) throw new HemcError(`at(): index ${i} is out of range`); return list[i - 1]; },
  has: (list, v) => (list.includes(v) ? 1 : 0),
  num,
  str: (v) => format(v),
  lower: (v) => format(v).toLowerCase(),
  upper: (v) => format(v).toUpperCase(),
};

class Scope {
  constructor(parent = null) { this.parent = parent; this.names = new Map(); this.ids = new Map(); }
  find(name, id) {
    for (let s = this; s; s = s.parent) {
      const box = s.names.get(name) || (id !== undefined && s.ids.get(String(Number(id))));
      if (box) return box;
    }
    return null;
  }
  declare(name, id, value) {
    const box = { value };
    if (name) this.names.set(name, box);
    if (id !== undefined) this.ids.set(String(Number(id)), box);
    return box;
  }
}

class Runtime {
  constructor(io, baseDir = process.cwd()) {
    this.io = io;
    this.baseDir = baseDir;
    this.globals = new Scope();
    this.tables = new Map();
    this.funcs = new Map();
    this.depth = 0;
    this.steps = 0;
    this.aborted = false;
    this.gui = null;
  }

  async run(program) {
    this.aborted = false;
    // Hoist functions so they can be called before their definition.
    for (const st of program) if (st.t === 'fn') this.funcs.set(st.name, st);
    const signal = await this.block(program, this.globals);
    if (signal && signal.type !== 'ret') this.io.print(`Warning: "${signal.type === 'break' ? '...' : 'next'}" used outside a loop`);
  }

  async block(body, scope) {
    for (const st of body) {
      if (this.aborted) throw new HemcError('Interrupted');
      let signal;
      try {
        signal = await this.exec(st, scope);
      } catch (e) {
        if (e instanceof HemcError && e.line === undefined) e.line = st.line;
        throw e;
      }
      if (signal) return signal;
    }
    return null;
  }

  async exec(st, scope) {
    switch (st.t) {
      case 'var': {
        let v = await this.eval(st.value, scope);
        if (st.type === 'number') v = num(v);
        if (st.type === 'string') v = format(v);
        scope.declare(st.name, st.id, v);
        return null;
      }
      case 'set': await this.assign(st, scope); return null;
      case 'print': this.io.print(await this.render(st.tpl, scope)); return null;
      case 'show': this.io.print(format(await this.eval(st.value, scope))); return null;
      case 'expr': await this.eval(st.value, scope); return null;
      case 'break': return { type: 'break' };
      case 'next': return { type: 'next' };
      case 'ret': return { type: 'ret', value: await this.eval(st.value, scope) };
      case 'fn': this.funcs.set(st.name, st); return null;
      case 'table': await this.defineTable(st, scope); return null;
      case 'swap': await this.swap(st, scope); return null;
      case 'loop': return this.loop(st, scope);
      case 'if': {
        for (const c of st.cond) if (!(await this.test(c, scope))) return null;
        return this.block(st.body, scope);
      }
      case 'contains': {
        const t = this.table(st.table.name);
        // A bare word that is not a variable is a literal: $lst.01[e]
        const bare = st.value.t === 'ref' && !scope.find(st.value.name, st.value.id) && !this.tables.has(st.value.name);
        const v = bare ? st.value.name : await this.eval(st.value, scope);
        return t.some((row) => row.some((cell) => cell === v || format(cell) === format(v))) ? this.block(st.body, scope) : null;
      }
      case 'input': return this.input(st, scope);
      case 'gui': this.startGui(); await this.gui.ready; return null;
      case 'bg': {
        const rgb = [];
        for (const e of st.rgb) rgb.push(Math.max(0, Math.min(255, num(await this.eval(e, scope)))));
        this.startGui().bg = `rgb(${rgb.join(',')})`;
        return null;
      }
      case 'widget': await this.widget(st, scope); return null;
      case 'click': this.startGui().handlers.set(st, st); return null;
      default: throw new HemcError(`Unsupported statement ${st.t}`);
    }
  }

  /* ── values ── */

  async eval(n, scope) {
    switch (n.t) {
      case 'lit': return n.v;
      case 'ref': {
        const box = scope.find(n.name, n.id);
        if (box) return box.value;
        if (this.tables.has(n.name)) return this.tables.get(n.name).flat();
        throw new HemcError(`Undefined variable "${n.name}"`);
      }
      case 'cell': {
        const [t, r, c] = await this.cell(n, scope);
        return t[r][c];
      }
      case 'list': {
        const out = [];
        for (const item of n.items) out.push(await this.eval(item, scope));
        return out;
      }
      case 'neg': return -(await this.eval(n.a, scope));
      case 'fact': {
        const v = await this.eval(n.a, scope);
        if (!Number.isInteger(v) || v < 0 || v > 170) throw new HemcError('Factorial needs an integer from 0 to 170');
        let r = 1;
        for (let i = 2; i <= v; i++) r *= i;
        return r;
      }
      case 'bin': return this.binary(n, scope);
      case 'call': return this.call(n, scope);
      default: throw new HemcError('Bad expression');
    }
  }

  async binary(n, scope) {
    const a = await this.eval(n.a, scope);
    if (n.op === '&&') return truthy(a) && truthy(await this.eval(n.b, scope)) ? 1 : 0;
    if (n.op === '||') return truthy(a) || truthy(await this.eval(n.b, scope)) ? 1 : 0;
    const b = await this.eval(n.b, scope);
    switch (n.op) {
      case '+': return typeof a === 'string' || typeof b === 'string' ? format(a) + format(b) : a + b;
      case '-': return a - b;
      case '*': return a * b;
      case '/': if (b === 0) throw new HemcError('Division by zero'); return a / b;
      case '%': if (b === 0) throw new HemcError('Division by zero'); return a % b;
      case '**': return a ** b;
      case '&': return a & b;
      case '|': return a | b;
      case '^': return a ^ b;
      case '<<': return a << b;
      case '>>': return a >> b;
      default: return this.compare(a, n.op, b) ? 1 : 0;
    }
  }

  compare(a, op, b) {
    if (typeof a !== typeof b) {
      const x = Number(a), y = Number(b);
      if (!Number.isNaN(x) && !Number.isNaN(y)) { a = x; b = y; }
    }
    switch (op) {
      case '==': return a === b;
      case '!=': case '><': return a !== b;
      case '>': return a > b;
      case '<': return a < b;
      case '>=': return a >= b;
      case '<=': return a <= b;
      default: throw new HemcError(`Unknown comparison ${op}`);
    }
  }

  async test(c, scope) {
    const left = await this.eval(c.left, scope);
    return c.op ? this.compare(left, c.op, await this.eval(c.right, scope)) : truthy(left);
  }

  async call(n, scope) {
    const args = [];
    for (const a of n.args) args.push(await this.eval(a, scope));
    const fn = this.funcs.get(n.name);
    if (!fn) {
      if (Object.prototype.hasOwnProperty.call(BUILTINS, n.name)) return BUILTINS[n.name](...args);
      throw new HemcError(`Undefined function "${n.name}"`);
    }
    if (args.length !== fn.params.length) throw new HemcError(`${n.name}[] expects ${fn.params.length} argument(s), got ${args.length}`);
    if (this.depth >= MAX_DEPTH) throw new HemcError(`Recursion limit of ${MAX_DEPTH} reached in ${n.name}[]`);
    const local = new Scope(this.globals);
    fn.params.forEach((p, i) => local.declare(p, undefined, args[i]));
    this.depth++;
    try {
      const signal = await this.block(fn.body, local);
      return signal && signal.type === 'ret' ? signal.value : 0;
    } finally {
      this.depth--;
    }
  }

  async render(tpl, scope) {
    let out = '';
    for (const part of tpl) out += typeof part === 'string' ? part : format(await this.eval(part, scope));
    return out;
  }

  /* ── assignment ── */

  store(target, value, scope) {
    let box = scope.find(target.name, target.id);
    if (!box) box = scope.declare(target.name, target.id, value);
    box.value = value;
  }

  // Loop variables belong to the current scope, never to an outer one.
  local(name, value, scope) {
    const box = scope.names.get(name);
    if (box) box.value = value;
    else scope.declare(name, undefined, value);
  }

  async assign(st, scope) {
    const { target } = st;
    if (target.t === 'cell') {
      const value = await this.eval(st.value, scope);
      const [t, r, c] = await this.cell(target, scope);
      t[r][c] = value;
      return;
    }
    // Sliding window:  s.B = [0]{A + B}   =>  A := old B,  B := A + B
    if (st.slide && st.value.t === 'bin' && st.value.op === '+') {
      const other = [st.value.a, st.value.b].find((e) => e.t === 'ref' && e.name !== target.name);
      if (other) {
        const sum = await this.eval(st.value, scope);
        const old = await this.eval(target, scope);
        this.store(other, old, scope);
        this.store(target, sum, scope);
        return;
      }
    }
    this.store(target, await this.eval(st.value, scope), scope);
  }

  /* ── tables ── */

  table(name) {
    const t = this.tables.get(name);
    if (!t) throw new HemcError(`Undefined table "${name}"`);
    return t;
  }

  at(t, col, row) {
    const r = Math.floor(row) - 1, c = Math.floor(col) - 1;
    if (!(r >= 0 && r < t.length && c >= 0 && c < t[r].length)) throw new HemcError(`Cell b${col}.l${row} is outside the table`);
    return [t, r, c];
  }

  async cell(n, scope) {
    return this.at(this.table(n.table), await this.eval(n.col, scope), await this.eval(n.row, scope));
  }

  async defineTable(st, scope) {
    const t = [];
    let total = 0;
    for (const { row, cells } of st.rows) {
      if (row < 1 || row > 100000) throw new HemcError('Row number must be from 1 to 100000');
      const out = [];
      for (const { count, value } of cells) {
        total += count;
        if (total > MAX_CELLS) throw new HemcError('Table is too large');
        const v = await this.eval(value, scope);
        for (let i = 0; i < count; i++) out.push(v);
      }
      while (t.length < row) t.push([]);
      t[row - 1] = out;
    }
    this.tables.set(st.table, t);
    if (st.alias) this.tables.set(st.alias, t);
  }

  async selector(sel, scope) {
    if (sel.dynamic) {
      const text = format(await this.eval(sel.dynamic, scope)).trim();
      const m = /^(?:b(\d+))?\.?(?:l(\d+))?$/.exec(text);
      if (!m || (!m[1] && !m[2])) throw new HemcError(`Bad coordinate "${text}"`);
      return { col: m[1] && Number(m[1]), row: m[2] && Number(m[2]) };
    }
    return {
      col: sel.col && Math.floor(await this.eval(sel.col, scope)),
      row: sel.row && Math.floor(await this.eval(sel.row, scope)),
    };
  }

  async swap(st, scope) {
    const t = this.table(st.table);
    const a = await this.selector(st.a, scope);
    const b = await this.selector(st.b, scope);
    const has = (v) => v !== undefined;
    if (has(a.col) && has(a.row) && has(b.col) && has(b.row)) { // two cells
      const [, r1, c1] = this.at(t, a.col, a.row);
      const [, r2, c2] = this.at(t, b.col, b.row);
      [t[r1][c1], t[r2][c2]] = [t[r2][c2], t[r1][c1]];
    } else if (has(a.row) && has(b.row) && !has(a.col) && !has(b.col)) { // two rows
      this.at(t, 1, a.row); this.at(t, 1, b.row);
      // Swap contents in place so that aliases keep seeing the same rows.
      [t[a.row - 1], t[b.row - 1]] = [t[b.row - 1], t[a.row - 1]];
    } else if (has(a.col) && has(b.col) && !has(a.row) && !has(b.row)) { // two columns
      t.forEach((_, i) => { this.at(t, a.col, i + 1); this.at(t, b.col, i + 1); });
      for (const row of t) [row[a.col - 1], row[b.col - 1]] = [row[b.col - 1], row[a.col - 1]];
    } else throw new HemcError('Swap needs two cells, two rows or two columns');
  }

  /* ── loops and input ── */

  async loop(st, scope) {
    let items = null, i = 0, step = 1, end = 0;
    if (st.kind === 'range') {
      i = num(await this.eval(st.from, scope));
      end = num(await this.eval(st.to, scope));
      step = i <= end ? 1 : -1;
    } else if (st.kind === 'each') {
      const v = await this.eval(st.list, scope);
      if (!Array.isArray(v) && typeof v !== 'string') throw new HemcError('"in" needs a list, table or string');
      items = Array.from(v);
    }
    for (let n = 0; ; n++) {
      if (this.aborted) throw new HemcError('Interrupted');
      if (st.kind === 'range') {
        if (step > 0 ? i > end : i < end) break;
        this.local(st.name, i, scope);
        i += step;
      } else if (st.kind === 'each') {
        if (n >= items.length) break;
        this.local(st.name, items[n], scope);
      }
      if (st.counter) this.store(st.counter.target, st.counter.start + n * st.counter.step, scope);
      const signal = await this.block(st.body, scope);
      if (signal && signal.type === 'break') break;
      if (signal && signal.type === 'ret') return signal;
      if (st.delay) await sleep(st.delay * 1000);
      else if (++this.steps % 200 === 0) await tick(); // keep Ctrl+C and the GUI responsive
    }
    return null;
  }

  async input(st, scope) {
    const capture = st.word === 'move' || st.word === 'input';
    for (;;) {
      this.io.print(capture ? `(enter ${st.word})` : `(type "${st.word}" to continue)`);
      const line = await this.io.readLine();
      if (line === null) throw new HemcError('Input closed');
      const text = line.trim();
      if (!capture && text !== st.word) continue;
      const [from = '', to = ''] = text.split('->').map((s) => s.trim());
      const set = (name, value) => this.store({ name }, value, this.globals);
      set('usr.input', text);
      for (const [key, coord] of [['from', from], ['to', to]]) {
        const m = /^b(\d+)\.l(\d+)$/.exec(coord);
        set(`usr.${key}`, coord);
        set(`usr.${key}.b`, m ? Number(m[1]) : 0);
        set(`usr.${key}.l`, m ? Number(m[2]) : 0);
      }
      return this.block(st.body, scope);
    }
  }

  /* ── GUI ── */

  startGui() {
    if (!this.gui) this.gui = new Gui(this);
    return this.gui;
  }

  async widget(st, scope) {
    const gui = this.startGui();
    const w = { kind: st.kind, color: st.color, label: st.label, name: st.name, x: 0, y: 0 };
    if (st.x) w.x = num(await this.eval(st.x, scope));
    if (st.y) w.y = num(await this.eval(st.y, scope));
    if (st.kind === 'img') w.src = format(await this.eval(st.src, scope));
    if (st.kind === 'inp' && !this.globals.find(st.name)) this.globals.declare(st.name, undefined, '');
    gui.widgets.set(st, w); // keyed by statement: loops do not duplicate widgets
  }

  close() { if (this.gui) { this.gui.close(); this.gui = null; } }
}

/* ───────────────────────── GUI server (HTTP + SSE) ───────────────────────── */

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>HEMC</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%;overflow:hidden;font-family:system-ui,sans-serif;background:#111}
#stage>*{position:absolute;transform:translate(-50%,-50%);white-space:pre}
button,input{font-size:18px;padding:8px 18px;border:2px solid #0004;border-radius:8px;color:#111}
button{cursor:pointer;min-width:60px}input{width:140px;text-align:center}.txt{font-size:22px}img{max-width:240px}</style>
</head><body><div id="stage"></div><script>
const TOKEN="__TOKEN__",stage=document.getElementById('stage'),els=new Map();
const COLORS={w:'#fff',r:'#e5484d',g:'#46a758',b:'#3e82f7',y:'#f5d90a',o:'#f76b15'};
function inputs(){const o={};stage.querySelectorAll('input').forEach(i=>o[i.name]=i.value);return o}
function send(id){fetch('/event',{method:'POST',headers:{'Content-Type':'application/json','X-HEMC-Token':TOKEN},
  body:JSON.stringify({id:id,inputs:inputs()})})}
const source=new EventSource('/stream');
source.onmessage=e=>{const s=JSON.parse(e.data);document.body.style.background=s.bg;
 for(const w of s.widgets){let el=els.get(w.id);
  if(!el){el=document.createElement({btn:'button',inp:'input',img:'img',txt:'div'}[w.kind]);els.set(w.id,el);
   if(w.kind==='btn')el.onclick=()=>send(w.id);
   if(w.kind==='inp'){el.name=w.name;el.autocomplete='off'}
   if(w.kind==='txt')el.className='txt';
   stage.appendChild(el)}
  el.style.left='calc(50% + '+w.x*4+'px)';el.style.top='calc(50% - '+w.y*4+'px)';
  const c=COLORS[w.color]||'#fff';
  if(w.kind==='btn'){el.textContent=w.text||' ';el.style.background=c}
  if(w.kind==='inp')el.style.background=c;
  if(w.kind==='txt'){el.textContent=w.text;el.style.color=c}
  if(w.kind==='img'&&el.getAttribute('src')!==w.src)el.src=w.src}};
<\/script></body></html>`;

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp' };

class Gui {
  constructor(rt) {
    this.rt = rt;
    this.bg = '#111';
    this.widgets = new Map();
    this.handlers = new Map();
    this.clients = new Set();
    this.token = crypto.randomBytes(16).toString('hex');
    this.queue = Promise.resolve();
    this.last = '';
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.ready = new Promise((resolve, reject) => {
      this.server.once('error', reject);
      // Loopback only; a free port is chosen unless HEMC_PORT is set.
      this.server.listen(Number(process.env.HEMC_PORT) || 0, '127.0.0.1', () => {
        this.host = `127.0.0.1:${this.server.address().port}`;
        const url = `http://${this.host}/`;
        rt.io.print(`[HEMC GUI] ${url}  (Ctrl+C to quit)`);
        if (!process.env.HEMC_NO_BROWSER) openBrowser(url);
        resolve();
      });
    });
    this.timer = setInterval(() => this.broadcast(), 100);
  }

  async snapshot() {
    const widgets = [];
    let id = 0;
    for (const w of this.widgets.values()) {
      const out = { id: id++, kind: w.kind, x: w.x, y: w.y, color: w.color, name: w.name };
      if (w.label) {
        try { out.text = await this.rt.render(w.label, this.rt.globals); } catch (e) { out.text = `<${e.message}>`; }
      }
      if (w.kind === 'img') out.src = /^(https?:|data:)/i.test(w.src) ? w.src : `/asset/${out.id}`;
      widgets.push(out);
    }
    return JSON.stringify({ bg: this.bg, widgets });
  }

  async broadcast(force) {
    if (!this.clients.size) return;
    const state = await this.snapshot();
    if (state === this.last && !force) return;
    this.last = state;
    for (const res of this.clients) res.write(`data: ${state}\n\n`);
  }

  handle(req, res) {
    // Reject foreign Host headers (DNS rebinding protection).
    if (req.headers.host !== this.host) { res.writeHead(403).end(); return; }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE.replace('__TOKEN__', this.token));
    } else if (req.method === 'GET' && req.url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      this.clients.add(res);
      req.on('close', () => this.clients.delete(res));
      this.broadcast(true);
    } else if (req.method === 'GET' && req.url.startsWith('/asset/')) {
      // Only files named by Doc.img can be served.
      const w = [...this.widgets.values()][Number(req.url.slice(7))];
      const file = w && w.kind === 'img' && path.resolve(this.rt.baseDir, w.src);
      const type = file && MIME[path.extname(file).toLowerCase()];
      if (!type || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': type });
      fs.createReadStream(file).pipe(res);
    } else if (req.method === 'POST' && req.url === '/event' && req.headers['x-hemc-token'] === this.token) {
      let body = '';
      req.on('data', (d) => { body += d; if (body.length > 10000) req.destroy(); });
      req.on('end', () => {
        let msg;
        try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
        res.writeHead(204).end();
        this.queue = this.queue.then(() => this.click(msg));
      });
    } else res.writeHead(404).end();
  }

  async click({ id, inputs = {} }) {
    const rt = this.rt;
    for (const w of this.widgets.values()) {
      if (w.kind === 'inp' && typeof inputs[w.name] === 'string') rt.store({ name: w.name }, inputs[w.name], rt.globals);
    }
    const button = [...this.widgets.values()][id];
    if (!button || button.kind !== 'btn') return;
    try {
      const label = await rt.render(button.label, rt.globals);
      for (const h of this.handlers.values()) {
        // click[btn] = any button; click[g] = by colour; click[Label] = by label
        if (h.button === 'btn' || h.button === button.color || h.button === label) await rt.block(h.body, rt.globals);
      }
    } catch (e) {
      rt.io.print(describe(e));
    }
    await this.broadcast();
  }

  close() {
    clearInterval(this.timer);
    for (const res of this.clients) res.end();
    this.server.close();
    if (this.server.closeAllConnections) this.server.closeAllConnections();
  }
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // no browser: the URL is already printed
  child.unref();
}

/* ───────────────────────── CLI and REPL ───────────────────────── */

// One shared line reader for both the REPL and $c.usr.
function createIO() {
  let rl = null, closed = false, waiting = null;
  const lines = [];
  const io = {
    onInterrupt: () => process.exit(130),
    print: (text) => process.stdout.write(text + '\n'),
    readLine(prompt = '') {
      if (!rl) {
        rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
        rl.on('line', (l) => { if (waiting) { const w = waiting; waiting = null; w(l); } else lines.push(l); });
        rl.on('close', () => { closed = true; if (waiting) { const w = waiting; waiting = null; w(null); } });
        rl.on('SIGINT', () => io.onInterrupt());
      }
      if (!closed) { rl.setPrompt(prompt); rl.prompt(); }
      if (lines.length) return Promise.resolve(lines.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => { waiting = resolve; });
    },
    close() { if (rl) rl.close(); },
  };
  return io;
}

const describe = (e) => (e instanceof HemcError
  ? `HEMC error${e.line ? ` (line ${e.line})` : ''}: ${e.message}`
  : `Internal error: ${e.message}`);

async function runFile(rt, file) {
  const full = path.resolve(file);
  let src;
  try { src = fs.readFileSync(full, 'utf8'); } catch { throw new HemcError(`Cannot open file "${file}"`); }
  rt.baseDir = path.dirname(full);
  await rt.run(parseProgram(src));
}

async function repl(io) {
  let rt = new Runtime(io);
  let running = false, buffer = '';
  io.onInterrupt = () => {
    if (running) { rt.aborted = true; return; }
    process.exit(0);
  };
  io.print(`HEMC v${VERSION} - type code, a .HMC/.hemc file name, or "exit"`);
  for (;;) {
    const line = await io.readLine(buffer ? '. ' : '> ');
    if (line === null) break;
    const text = line.trim();
    if (!buffer && text === 'exit') break;
    if (!buffer && !text) continue;
    if (text === ':cancel') { buffer = ''; continue; }
    running = true;
    try {
      if (!buffer && /^[^[\]{}=]+\.(hmc|hemc)$/i.test(text)) {
        rt.close();
        rt = new Runtime(io); // each file starts with fresh memory
        await runFile(rt, text.replace(/^"|"$/g, ''));
      } else {
        buffer += line + '\n';
        const program = parseProgram(buffer);
        buffer = '';
        rt.baseDir = process.cwd();
        await rt.run(program);
      }
    } catch (e) {
      if (!(e instanceof HemcError && e.incomplete && buffer)) {
        buffer = '';
        io.print(describe(e));
      }
    }
    running = false;
  }
  rt.close();
  io.close();
}

async function main(argv) {
  const arg = argv[0];
  if (arg === '-v' || arg === '--version') return console.log(`HEMC ${VERSION}`);
  if (!arg || arg === '-h' || arg === '--help') {
    return console.log('Usage:\n  HEMC i              interactive mode\n  HEMC <file.HMC>     run a program\n  HEMC --version');
  }
  const io = createIO();
  if (arg === 'i') return repl(io);
  const rt = new Runtime(io);
  try {
    await runFile(rt, arg);
  } catch (e) {
    console.error(describe(e));
    process.exitCode = 1;
    rt.close();
  }
  io.close(); // an open GUI server keeps the process alive
  return undefined;
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { parseProgram, Runtime };
