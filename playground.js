/* ============================================================================
   NEXA Playground — a small JavaScript interpreter for a subset of NEXA.
   Runs entirely in the browser. No dependencies, no build step.

   This is a DEMO interpreter, not the real NEXA compiler. It implements the
   core of the language (values, bindings, actions, overloading, arrays,
   structs, if/while/repeat, print/len/assert) so visitors can try NEXA
   instantly. It does NOT support import or UI programs (app {...}) — those
   need the real native compiler: https://github.com/NEXA-New-Language/nexa

   Grammar followed: ~/workspace/nexa-grammar/docs/grammar_ja.md (v1.6).
   Precedence: or=1, and=2, ==/!= =3, less/greater=4, plus/minus=5, mul/div/mod=6.
   Behaviour matched to the real compiler where it is observable:
   whole-valued floats print with a decimal point (4.0, since v1.2),
   integer division truncates toward zero, division by zero yields 0.

   Values: Int is a plain JS number; Float is a boxed {__nexa_float, v}
   so overload dispatch can tell 1.5 apart from 1. Structs are objects
   {__nexa_struct, fields} (reference semantics, like the real compiler).
   Arrays are JS arrays (reference semantics).

   A step limit stops infinite loops instead of freezing the tab.
   ========================================================================== */
'use strict';

var STEP_LIMIT = 50000000;   // counted steps (statement=1, call=1, loop iteration=10)
var TIME_LIMIT_MS = 30000;   // wall-clock safety net

function NexaError(message, line) {
  this.name = 'NexaError';
  this.message = message;
  this.line = line || null;
}
NexaError.prototype = Object.create(Error.prototype);
NexaError.prototype.constructor = NexaError;

function ReturnSignal(value) { this.value = value; }

/* ------------------------------------------------------------------ */
/* Lexer                                                               */
/* ------------------------------------------------------------------ */

var KEYWORDS = {};
['let', 'var', 'const', 'action', 'struct', 'import', 'if', 'else',
 'while', 'repeat', 'return', 'app', 'state', 'and', 'or', 'not',
 'true', 'false'].forEach(function (w) { KEYWORDS[w] = true; });
var BUILTIN_NAMES = { print: true, assert: true, len: true };

// A newline right after one of these tokens does not end a statement:
// it is inside brackets/braces, where the construct continues.
// A newline after an operator or '=' DOES end the statement (the real
// compiler treats a newline as the end of a statement).
var CONTINUATION = {};
['(', '[', '{', ',', ':'].forEach(
  function (t) { CONTINUATION[t] = true; });

function lex(src) {
  if (src.charCodeAt(0) === 0xFEFF) src = src.slice(1);
  var tokens = [];
  var i = 0, line = 1;
  var n = src.length;
  var prev = null; // type of the last emitted token

  function push(type, value) {
    tokens.push({ type: type, value: value, line: line });
    prev = type;
  }
  function skipBlank() {
    while (i < n) {
      if (src[i] === '\n') { line++; i++; continue; }
      if (src[i] === ' ' || src[i] === '\t' || src[i] === '\r') { i++; continue; }
      break;
    }
  }

  while (i < n) {
    var c = src[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '\n') {
      var nlLine = line; // the newline belongs to the line it ends
      line++;
      i++;
      if (prev !== null && CONTINUATION[prev]) {
        skipBlank(); // newline after a continuation token: ignore it
        continue;
      }
      tokens.push({ type: 'newline', value: '\n', line: nlLine });
      prev = 'newline';
      skipBlank(); // collapse following blank lines into this one newline
      continue;
    }
    // // comment: skip to end of line (the newline itself still counts)
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    // string literal
    if (c === '"') {
      var startLine = line;
      i++;
      var s = '';
      var closed = false;
      while (i < n) {
        var ch = src[i];
        if (ch === '"') { i++; closed = true; break; }
        if (ch === '\n') throw new NexaError('unterminated string literal', startLine);
        if (ch === '\\') {
          var e = src[i + 1];
          if (e === 'n') { s += '\n'; i += 2; }
          else if (e === 't') { s += '\t'; i += 2; }
          else if (e === 'r') { s += '\r'; i += 2; }
          else if (e === '\\') { s += '\\'; i += 2; }
          else if (e === '"') { s += '"'; i += 2; }
          else throw new NexaError("invalid escape sequence '\\" + (e === undefined ? '' : e) +
            "' — only \\n \\t \\r \\\\ \\\" are allowed", line);
          continue;
        }
        s += ch;
        i++;
      }
      if (!closed) throw new NexaError('unterminated string literal', startLine);
      push('string', s);
      continue;
    }
    // number literal
    if (c >= '0' && c <= '9') {
      var j = i;
      while (j < n && src[j] >= '0' && src[j] <= '9') j++;
      var isFloat = false;
      if (src[j] === '.' && j + 1 < n && src[j + 1] >= '0' && src[j + 1] <= '9') {
        isFloat = true;
        j++;
        while (j < n && src[j] >= '0' && src[j] <= '9') j++;
      }
      var text = src.slice(i, j);
      i = j;
      if (isFloat) push('float', parseFloat(text));
      else push('int', parseInt(text, 10));
      continue;
    }
    // identifier or keyword
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_') {
      var k = i;
      while (k < n && ((src[k] >= 'a' && src[k] <= 'z') || (src[k] >= 'A' && src[k] <= 'Z') ||
        (src[k] >= '0' && src[k] <= '9') || src[k] === '_')) k++;
      var word = src.slice(i, k);
      i = k;
      if (KEYWORDS[word]) push(word, word);
      else if (BUILTIN_NAMES[word]) push(word, word); // print/assert/len: own token types
      else push('ident', word);
      continue;
    }
    // two-character operators
    var two = src.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' ||
        two === '&&' || two === '||') {
      push(two === '&&' ? 'and' : two === '||' ? 'or' : two, two);
      i += 2;
      continue;
    }
    if (c === '!') { push('not', '!'); i++; continue; }
    if ('+-*/%<>=(){}[],.:'.indexOf(c) >= 0) { push(c, c); i++; continue; }
    if (c === ';') {
      throw new NexaError('semicolons are not allowed in NEXA — one statement per line', line);
    }
    throw new NexaError("unexpected character '" + c + "'", line);
  }
  tokens.push({ type: 'eof', value: null, line: line });
  return tokens;
}

/* ------------------------------------------------------------------ */
/* Parser (recursive descent, newline-aware statements)                */
/* ------------------------------------------------------------------ */

function parseProgram(tokens) {
  var pos = 0;

  function peek(k) { return tokens[Math.min(pos + (k || 0), tokens.length - 1)]; }
  function next() { return tokens[pos++]; }
  function at(type) { return peek().type === type; }
  function eat(type) { if (at(type)) { pos++; return true; } return false; }
  function describe(t) {
    if (t.type === 'eof') return 'end of file';
    if (t.type === 'newline') return 'end of line';
    return "'" + t.value + "'";
  }
  function expect(type, what) {
    if (at(type)) return next();
    var t = peek();
    throw new NexaError('expected ' + (what || ("'" + type + "'")) + ' but found ' + describe(t), t.line);
  }
  function skipNewlines() { while (at('newline')) pos++; }

  function expectEndOfStatement() {
    if (at('newline')) { skipNewlines(); return; }
    if (at('}') || at('eof')) return;
    throw new NexaError('expected end of line — one statement per line', peek().line);
  }

  function parseBlock() {
    expect('{', "'{'");
    skipNewlines();
    var stmts = [];
    while (!at('}') && !at('eof')) {
      stmts.push(parseStatement());
      expectEndOfStatement();
    }
    expect('}', "'}'");
    return stmts;
  }

  function parseStatement() {
    var t = peek();
    switch (t.type) {
      case 'let': case 'var': case 'const': return parseDecl();
      case 'action': return parseActionDecl();
      case 'struct': return parseStructDecl();
      case 'import': return parseImport();
      case 'app': return parseApp();
      case 'if': return parseIf();
      case 'while': return parseWhile();
      case 'repeat': return parseRepeat();
      case 'return': return parseReturn();
      default: return parseExprOrAssign();
    }
  }

  function parseDecl() {
    var kind = next(); // let / var / const
    var name = expect('ident', 'a variable name');
    expect('=', "'='");
    var init = parseExpr();
    return { type: 'Decl', kind: kind.type, name: name.value, init: init, line: kind.line };
  }

  function parseActionDecl() {
    var t = next(); // 'action'
    var name = expect('ident', 'an action name');
    expect('(', "'('");
    skipNewlines();
    var params = [];
    if (!at(')')) {
      for (;;) {
        params.push(expect('ident', 'a parameter name').value);
        if (eat(',')) { skipNewlines(); continue; }
        break;
      }
    }
    skipNewlines();
    expect(')', "')'");
    var body = parseBlock();
    return { type: 'ActionDecl', name: name.value, params: params, body: body, line: t.line };
  }

  function parseStructDecl() {
    var t = next(); // 'struct'
    var name = expect('ident', 'a struct name');
    expect('{', "'{'");
    skipNewlines();
    var fields = [];
    if (!at('}')) {
      for (;;) {
        var fname = expect('ident', 'a field name').value;
        expect(':', "':'");
        skipNewlines();
        var typeTok = expect('ident', 'a field type (Int, Float, String, Bool, or a struct name)');
        fields.push({ name: fname, type: typeTok.value });
        if (eat(',')) { skipNewlines(); if (at('}')) break; continue; }
        if (at('newline')) { skipNewlines(); if (at('}')) break; continue; }
        break;
      }
    }
    skipNewlines();
    expect('}', "'}'");
    return { type: 'StructDecl', name: name.value, fields: fields, line: t.line };
  }

  function parseImport() {
    var t = next(); // 'import'
    var path;
    if (at('string')) path = next().value;
    else if (at('ident')) path = next().value;
    else throw new NexaError("expected a file path (\"file.nexa\") or a package name after 'import'", t.line);
    return { type: 'Import', path: path, line: t.line };
  }

  function parseApp() {
    var t = next(); // 'app'
    expect('(', "'('");
    var name = expect('string', 'an app name in quotes').value;
    expect(')', "')'");
    expect('{', "'{'");
    // Skip the whole UI block (balanced braces; strings are single tokens).
    var depth = 1;
    while (depth > 0) {
      var tk = next();
      if (tk.type === 'eof') throw new NexaError('unterminated app block', t.line);
      if (tk.type === '{') depth++;
      else if (tk.type === '}') depth--;
    }
    return { type: 'App', name: name, line: t.line };
  }

  function parseIf() {
    var t = next(); // 'if'
    var cond = parseExpr();
    var then = parseBlock();
    var els = null;
    var save = pos;
    skipNewlines();
    if (at('else')) {
      next();
      skipNewlines();
      if (at('if')) els = parseIf();
      else els = parseBlock();
    } else {
      pos = save;
    }
    return { type: 'If', cond: cond, then: then, els: els, line: t.line };
  }

  function parseWhile() {
    var t = next(); // 'while'
    var cond = parseExpr();
    var body = parseBlock();
    return { type: 'While', cond: cond, body: body, line: t.line };
  }

  function parseRepeat() {
    var t = next(); // 'repeat'
    var count = parseExpr();
    var body = parseBlock();
    return { type: 'Repeat', count: count, body: body, line: t.line };
  }

  function parseReturn() {
    var t = next(); // 'return'
    if (at('newline') || at('}') || at('eof')) {
      return { type: 'Return', value: null, line: t.line };
    }
    return { type: 'Return', value: parseExpr(), line: t.line };
  }

  function parseExprOrAssign() {
    var start = peek();
    var expr = parseExpr();
    if (at('=')) {
      next();
      if (expr.type !== 'Var' && expr.type !== 'Index' && expr.type !== 'Field') {
        throw new NexaError('invalid assignment target', start.line);
      }
      var value = parseExpr();
      return { type: 'Assign', target: expr, value: value, line: start.line };
    }
    return { type: 'ExprStmt', expr: expr, line: start.line };
  }

  /* ---- expressions: or(1) > and(2) > eq(3) > cmp(4) > add(5) > mul(6) ---- */

  function parseExpr() { return parseOr(); }

  function parseOr() {
    var left = parseAnd();
    while (at('or')) {
      var op = next();
      var right = parseAnd();
      left = { type: 'Binary', op: 'or', left: left, right: right, line: op.line };
    }
    return left;
  }

  function parseAnd() {
    var left = parseEquality();
    while (at('and')) {
      var op = next();
      var right = parseEquality();
      left = { type: 'Binary', op: 'and', left: left, right: right, line: op.line };
    }
    return left;
  }

  function parseEquality() {
    var left = parseComparison();
    while (at('==') || at('!=')) {
      var op = next();
      var right = parseComparison();
      left = { type: 'Binary', op: op.type, left: left, right: right, line: op.line };
    }
    return left;
  }

  function parseComparison() {
    var left = parseAdditive();
    while (at('<') || at('<=') || at('>') || at('>=')) {
      var op = next();
      var right = parseAdditive();
      left = { type: 'Binary', op: op.type, left: left, right: right, line: op.line };
    }
    return left;
  }

  function parseAdditive() {
    var left = parseMultiplicative();
    while (at('+') || at('-')) {
      var op = next();
      var right = parseMultiplicative();
      left = { type: 'Binary', op: op.type, left: left, right: right, line: op.line };
    }
    return left;
  }

  function parseMultiplicative() {
    var left = parseUnary();
    while (at('*') || at('/') || at('%')) {
      var op = next();
      var right = parseUnary();
      left = { type: 'Binary', op: op.type, left: left, right: right, line: op.line };
    }
    return left;
  }

  function parseUnary() {
    var t = peek();
    if (t.type === '-' || t.type === 'not') {
      next();
      var expr = parseUnary();
      return { type: 'Unary', op: t.type === '-' ? '-' : 'not', expr: expr, line: t.line };
    }
    return parsePostfix();
  }

  function parsePostfix() {
    var expr = parsePrimary();
    for (;;) {
      if (at('.')) {
        next();
        var f = expect('ident', 'a field name');
        expr = { type: 'Field', obj: expr, field: f.value, line: f.line };
        continue;
      }
      if (at('[')) {
        var open = next();
        var index = parseExpr();
        expect(']', "']'");
        expr = { type: 'Index', obj: expr, index: index, line: open.line };
        continue;
      }
      break;
    }
    return expr;
  }

  function parsePrimary() {
    var t = peek();
    if (t.type === 'int') { next(); return { type: 'IntLit', value: t.value, line: t.line }; }
    if (t.type === 'float') { next(); return { type: 'FloatLit', value: t.value, line: t.line }; }
    if (t.type === 'string') { next(); return { type: 'StrLit', value: t.value, line: t.line }; }
    if (t.type === 'true') { next(); return { type: 'BoolLit', value: true, line: t.line }; }
    if (t.type === 'false') { next(); return { type: 'BoolLit', value: false, line: t.line }; }
    if (t.type === '(') {
      next();
      skipNewlines();
      var e = parseExpr();
      skipNewlines();
      expect(')', "')'");
      return e;
    }
    if (t.type === '[') {
      next();
      skipNewlines();
      if (at(']')) throw new NexaError('empty array literal is not allowed — an array needs at least one element', t.line);
      var elems = [];
      for (;;) {
        elems.push(parseExpr());
        if (eat(',')) { skipNewlines(); if (at(']')) break; continue; }
        break;
      }
      skipNewlines();
      expect(']', "']'");
      return { type: 'ArrayLit', elems: elems, line: t.line };
    }
    if (t.type === 'print' || t.type === 'len' || t.type === 'assert') {
      next();
      if (!at('(')) throw new NexaError("'" + t.type + "' is a builtin function — use it as " + t.type + "(...)", t.line);
      return parseCallRest(t.type, t.line);
    }
    if (t.type === 'ident') {
      next();
      if (at('(')) return parseCallRest(t.value, t.line);
      if (at('{')) {
        // Struct literal? Only if the next tokens are `field:` or `}`.
        // Otherwise the identifier is a plain variable and the `{`
        // belongs to the enclosing construct (e.g. the `{` of a
        // while/if block after a condition ending in a variable).
        var afterBrace = peek(1);
        var afterThat = peek(2);
        if (afterBrace.type === '}' || (afterBrace.type === 'ident' && afterThat.type === ':')) {
          return parseStructLiteral(t.value, t.line);
        }
        return { type: 'Var', name: t.value, line: t.line };
      }
      return { type: 'Var', name: t.value, line: t.line };
    }
    throw new NexaError('unexpected ' + describe(t) + ' — expected an expression', t.line);
  }

  function parseCallRest(name, line) {
    expect('(', "'('");
    skipNewlines();
    var args = [];
    if (!at(')')) {
      for (;;) {
        args.push(parseExpr());
        if (eat(',')) { skipNewlines(); continue; }
        break;
      }
    }
    skipNewlines();
    expect(')', "')'");
    return { type: 'Call', name: name, args: args, line: line };
  }

  function parseStructLiteral(name, line) {
    expect('{', "'{'");
    skipNewlines();
    var fields = [];
    var seen = {};
    if (!at('}')) {
      for (;;) {
        var fname = expect('ident', 'a field name').value;
        if (seen[fname]) throw new NexaError("struct literal gives field '" + fname + "' twice", line);
        seen[fname] = true;
        expect(':', "':'");
        skipNewlines();
        var value = parseExpr();
        fields.push({ name: fname, value: value });
        if (eat(',')) { skipNewlines(); if (at('}')) break; continue; }
        if (at('newline')) { skipNewlines(); if (at('}')) break; continue; }
        break;
      }
    }
    skipNewlines();
    expect('}', "'}'");
    return { type: 'StructLit', name: name, fields: fields, line: line };
  }

  skipNewlines();
  var body = [];
  while (!at('eof')) {
    body.push(parseStatement());
    expectEndOfStatement();
  }
  return { type: 'Program', body: body };
}

/* ------------------------------------------------------------------ */
/* Interpreter (tree-walking)                                          */
/* ------------------------------------------------------------------ */

var VOID = { __nexa_void: true };

function isFloat(v) { return v !== null && typeof v === 'object' && v.__nexa_float === true; }
function flt(n) { return { __nexa_float: true, v: n }; }
function isStruct(v) { return v !== null && typeof v === 'object' && typeof v.__nexa_struct === 'string'; }

function argType(v) {
  if (typeof v === 'number') return 'int';
  if (isFloat(v)) return 'float';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'bool';
  if (Array.isArray(v)) return 'array';
  if (isStruct(v)) return 'struct';
  if (v === VOID) return 'void';
  return 'unknown';
}

/* Scopes: plain null-prototype objects, chained by parent. */
function makeEnv(parent) { return { parent: parent || null, vars: Object.create(null) }; }
function envDefine(env, name, value, mutable) { env.vars[name] = { value: value, mutable: mutable }; }
function envLookup(env, name, line) {
  var e = env;
  while (e) {
    if (name in e.vars) return e.vars[name].value;
    e = e.parent;
  }
  throw new NexaError("undefined variable '" + name + "'", line);
}
function envAssign(env, name, value, line) {
  var e = env;
  while (e) {
    if (name in e.vars) {
      var b = e.vars[name];
      if (!b.mutable) throw new NexaError("cannot assign to immutable variable '" + name + "' (use var, not let)", line);
      b.value = value;
      return;
    }
    e = e.parent;
  }
  throw new NexaError("undefined variable '" + name + "'", line);
}

function formatValue(v, line) {
  if (v === VOID) throw new NexaError('a void value cannot be used here', line);
  if (typeof v === 'number') return String(v);
  if (isFloat(v)) { var s = String(v.v); return (s.indexOf('.') < 0 && s.indexOf('e') < 0 && s.indexOf('E') < 0) ? s + '.0' : s; } // whole floats print with a decimal point (4.0), like the real compiler since v1.2
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) throw new NexaError('cannot print a whole array — print its elements instead', line);
  if (isStruct(v)) throw new NexaError('cannot print a whole struct — print its fields instead', line);
  throw new NexaError('cannot print this value', line);
}

/* --- overload type inference -------------------------------------- */
/* The real compiler infers each overload's parameter types from the
   body (e.g. `a + 0` pins a to Int, `a + 0.0` pins a to Float,
   `a.x` pins a to a struct with field x). We do the same, lightly. */
function literalType(node) {
  switch (node.type) {
    case 'IntLit': return 'int';
    case 'FloatLit': return 'float';
    case 'StrLit': return 'string';
    case 'BoolLit': return 'bool';
    case 'ArrayLit': return 'array';
    case 'StructLit': return 'struct';
    default: return null;
  }
}

function inferParamTypes(overload) {
  var types = overload.params.map(function () { return 'unknown'; });
  var fieldSets = overload.params.map(function () { return {}; });

  function noteVar(name, type) {
    var idx = overload.params.indexOf(name);
    if (idx < 0) return;
    if (types[idx] === 'unknown') types[idx] = type;
  }
  function noteField(name, field) {
    var idx = overload.params.indexOf(name);
    if (idx < 0) return;
    if (types[idx] === 'unknown') types[idx] = { fields: fieldSets[idx] };
    if (typeof types[idx] === 'object') types[idx].fields[field] = true;
  }
  function walkExpr(e) {
    if (!e) return;
    switch (e.type) {
      case 'Binary': {
        if (e.left.type === 'Var') { var lt = literalType(e.right); if (lt) noteVar(e.left.name, lt); }
        if (e.right.type === 'Var') { var rt = literalType(e.left); if (rt) noteVar(e.right.name, rt); }
        walkExpr(e.left); walkExpr(e.right);
        break;
      }
      case 'Field':
        if (e.obj.type === 'Var') noteField(e.obj.name, e.field);
        walkExpr(e.obj);
        break;
      case 'Index':
        if (e.obj.type === 'Var') noteVar(e.obj.name, 'array');
        walkExpr(e.obj); walkExpr(e.index);
        break;
      case 'Unary': walkExpr(e.expr); break;
      case 'Call': e.args.forEach(walkExpr); break;
      case 'ArrayLit': e.elems.forEach(walkExpr); break;
      case 'StructLit': e.fields.forEach(function (f) { walkExpr(f.value); }); break;
      default: break;
    }
  }
  function walkStmt(s) {
    switch (s.type) {
      case 'Decl': walkExpr(s.init); break;
      case 'Assign': walkExpr(s.target); walkExpr(s.value); break;
      case 'ExprStmt': walkExpr(s.expr); break;
      case 'If':
        walkExpr(s.cond); s.then.forEach(walkStmt);
        if (s.els) { if (s.els.type === 'If') walkStmt(s.els); else s.els.forEach(walkStmt); }
        break;
      case 'While': walkExpr(s.cond); s.body.forEach(walkStmt); break;
      case 'Repeat': walkExpr(s.count); s.body.forEach(walkStmt); break;
      case 'Return': if (s.value) walkExpr(s.value); break;
      default: break;
    }
  }
  overload.body.forEach(walkStmt);
  return types;
}

function typeKey(t) {
  if (typeof t === 'object') {
    return 'struct{' + Object.keys(t.fields).sort().join(',') + '}';
  }
  return t;
}

function resolveOverload(overloads, args, line) {
  var best = null, bestScore = -1, tie = false;
  for (var o = 0; o < overloads.length; o++) {
    var ov = overloads[o];
    if (ov.params.length !== args.length) continue;
    var score = 0, ok = true;
    for (var i = 0; i < args.length; i++) {
      var inf = ov.paramTypes[i];
      var at = argType(args[i]);
      if (inf === 'unknown') { score += 1; continue; }
      if (typeof inf === 'object') { // struct with known fields
        if (isStruct(args[i])) {
          var allThere = true;
          for (var f in inf.fields) {
            if (!(f in args[i].fields)) { allThere = false; break; }
          }
          if (allThere) { score += 2; continue; }
        }
        ok = false; break;
      }
      if (inf === at) { score += 2; continue; }
      ok = false; break;
    }
    if (!ok) continue;
    if (score > bestScore) { best = ov; bestScore = score; tie = false; }
    else if (score === bestScore) { tie = true; }
  }
  if (!best) throw new NexaError('no matching overload for this call (argument types do not match any definition)', line);
  if (tie) throw new NexaError('ambiguous call — more than one overload matches these arguments', line);
  return best;
}

/* --- interpreter state -------------------------------------------- */

function createState() {
  return {
    output: [],
    structs: {},   // name -> { fields: [{name, type}] }
    actions: {},   // name -> [overload]
    steps: 0,
    sinceCheck: 0,
    startTime: Date.now()
  };
}

function step(st, n) {
  st.steps += n;
  if (st.steps > STEP_LIMIT) {
    throw new NexaError('program took too long (step limit reached — possible infinite loop)', null);
  }
  if (++st.sinceCheck >= 100000) {
    st.sinceCheck = 0;
    if (Date.now() - st.startTime > TIME_LIMIT_MS) {
      throw new NexaError('program took too long (30 second limit — possible infinite loop)', null);
    }
  }
}

function registerStruct(st, decl) {
  if (st.structs[decl.name]) {
    throw new NexaError("struct '" + decl.name + "' is already defined", decl.line);
  }
  st.structs[decl.name] = { fields: decl.fields };
}

function registerAction(st, decl, closureEnv) {
  var ov = {
    name: decl.name,
    params: decl.params,
    body: decl.body,
    closureEnv: closureEnv,
    line: decl.line
  };
  ov.paramTypes = inferParamTypes(ov);
  var list = st.actions[decl.name] || (st.actions[decl.name] = []);
  for (var i = 0; i < list.length; i++) {
    var other = list[i];
    if (other.params.length !== ov.params.length) continue;
    var same = true;
    for (var j = 0; j < ov.params.length; j++) {
      if (typeKey(other.paramTypes[j]) !== typeKey(ov.paramTypes[j])) { same = false; break; }
    }
    if (same) throw new NexaError("duplicate overload of action '" + decl.name + "' with the same parameter types", decl.line);
  }
  list.push(ov);
}

function checkFieldType(fieldDef, value, line) {
  var t = fieldDef.type;
  if (t === 'Int' && typeof value !== 'number') throw new NexaError("field '" + fieldDef.name + "' must be an Int", line);
  if (t === 'Float' && !isFloat(value)) throw new NexaError("field '" + fieldDef.name + "' must be a Float", line);
  if (t === 'String' && typeof value !== 'string') throw new NexaError("field '" + fieldDef.name + "' must be a String", line);
  if (t === 'Bool' && typeof value !== 'boolean') throw new NexaError("field '" + fieldDef.name + "' must be a Bool", line);
  if (t !== 'Int' && t !== 'Float' && t !== 'String' && t !== 'Bool') {
    if (!isStruct(value) || value.__nexa_struct !== t) {
      throw new NexaError("field '" + fieldDef.name + "' must be a '" + t + "'", line);
    }
  }
}

/* --- statements ---------------------------------------------------- */

function execStatements(stmts, env, st) {
  for (var i = 0; i < stmts.length; i++) execStatement(stmts[i], env, st);
}

function execBlock(stmts, env, st) {
  var child = makeEnv(env);
  execStatements(stmts, child, st);
}

function execStatement(node, env, st) {
  step(st, 1);
  switch (node.type) {
    case 'Decl': {
      var v = evalExpr(node.init, env, st);
      if (v === VOID) throw new NexaError('cannot bind a void value to a variable', node.line);
      envDefine(env, node.name, v, node.kind === 'var');
      return;
    }
    case 'Assign': return execAssign(node, env, st);
    case 'ExprStmt': evalExpr(node.expr, env, st); return;
    case 'If': {
      var c = evalExpr(node.cond, env, st);
      if (typeof c !== 'boolean') throw new NexaError('if condition must be a Bool', node.line);
      if (c) execBlock(node.then, env, st);
      else if (node.els) {
        if (node.els.type === 'If') execStatement(node.els, env, st);
        else execBlock(node.els, env, st);
      }
      return;
    }
    case 'While': {
      for (;;) {
        step(st, 10);
        var w = evalExpr(node.cond, env, st);
        if (typeof w !== 'boolean') throw new NexaError('while condition must be a Bool', node.line);
        if (!w) break;
        execBlock(node.body, env, st);
      }
      return;
    }
    case 'Repeat': {
      var count = evalExpr(node.count, env, st);
      if (typeof count !== 'number' || count % 1 !== 0) {
        throw new NexaError('repeat count must be an integer', node.line);
      }
      for (var i = 0; i < count; i++) {
        step(st, 10);
        execBlock(node.body, env, st);
      }
      return;
    }
    case 'Return': {
      var val = VOID;
      if (node.value) {
        val = evalExpr(node.value, env, st);
        if (val === VOID) throw new NexaError('cannot return a void value', node.line);
      }
      throw new ReturnSignal(val);
    }
    case 'StructDecl': registerStruct(st, node); return;
    case 'ActionDecl': registerAction(st, node, env); return;
    default:
      throw new NexaError('unsupported statement: ' + node.type, node.line);
  }
}

function execAssign(node, env, st) {
  var value = evalExpr(node.value, env, st);
  if (value === VOID) throw new NexaError('cannot assign a void value', node.line);
  var t = node.target;
  if (t.type === 'Var') { envAssign(env, t.name, value, node.line); return; }
  if (t.type === 'Index') {
    var arr = evalExpr(t.obj, env, st);
    var idx = evalExpr(t.index, env, st);
    if (!Array.isArray(arr)) throw new NexaError('index assignment needs an array', node.line);
    if (typeof idx !== 'number' || idx % 1 !== 0) throw new NexaError('array index must be an integer', node.line);
    if (idx < 0 || idx >= arr.length) throw new NexaError('index out of bounds', node.line);
    arr[idx] = value;
    return;
  }
  if (t.type === 'Field') {
    var obj = evalExpr(t.obj, env, st);
    if (!isStruct(obj)) throw new NexaError('field assignment needs a struct', node.line);
    if (!(t.field in obj.fields)) throw new NexaError("struct '" + obj.__nexa_struct + "' has no field '" + t.field + "'", node.line);
    obj.fields[t.field] = value;
    return;
  }
  throw new NexaError('invalid assignment target', node.line);
}

/* --- expressions --------------------------------------------------- */

function evalExpr(node, env, st) {
  switch (node.type) {
    case 'IntLit': return node.value;
    case 'FloatLit': return flt(node.value);
    case 'StrLit': return node.value;
    case 'BoolLit': return node.value;
    case 'Var': return envLookup(env, node.name, node.line);
    case 'ArrayLit': {
      var vals = [];
      for (var i = 0; i < node.elems.length; i++) vals.push(evalExpr(node.elems[i], env, st));
      return vals;
    }
    case 'StructLit': {
      var def = st.structs[node.name];
      var fields = {};
      for (var j = 0; j < node.fields.length; j++) {
        fields[node.fields[j].name] = evalExpr(node.fields[j].value, env, st);
      }
      if (def) {
        for (var d = 0; d < def.fields.length; d++) {
          var fd = def.fields[d];
          if (!(fd.name in fields)) throw new NexaError("struct '" + node.name + "' is missing field '" + fd.name + "'", node.line);
          checkFieldType(fd, fields[fd.name], node.line);
        }
        for (var k in fields) {
          var known = false;
          for (var d2 = 0; d2 < def.fields.length; d2++) {
            if (def.fields[d2].name === k) { known = true; break; }
          }
          if (!known) throw new NexaError("struct '" + node.name + "' has no field '" + k + "'", node.line);
        }
      }
      return { __nexa_struct: node.name, fields: fields };
    }
    case 'Call': return evalCall(node, env, st);
    case 'Field': {
      var obj = evalExpr(node.obj, env, st);
      if (!isStruct(obj)) throw new NexaError('field access needs a struct value', node.line);
      if (!(node.field in obj.fields)) throw new NexaError("struct '" + obj.__nexa_struct + "' has no field '" + node.field + "'", node.line);
      return obj.fields[node.field];
    }
    case 'Index': {
      var arr = evalExpr(node.obj, env, st);
      var idx = evalExpr(node.index, env, st);
      if (!Array.isArray(arr)) throw new NexaError('indexing needs an array value', node.line);
      if (typeof idx !== 'number' || idx % 1 !== 0) throw new NexaError('array index must be an integer', node.line);
      if (idx < 0 || idx >= arr.length) throw new NexaError('index out of bounds', node.line);
      return arr[idx];
    }
    case 'Unary': {
      var u = evalExpr(node.expr, env, st);
      if (node.op === '-') {
        if (typeof u === 'number') return -u;
        if (isFloat(u)) return flt(-u.v);
        throw new NexaError("cannot negate a non-number with '-'", node.line);
      }
      if (typeof u !== 'boolean') throw new NexaError("'not' needs a Bool", node.line);
      return !u;
    }
    case 'Binary': return evalBinary(node, env, st);
    default:
      throw new NexaError('unsupported expression: ' + node.type, node.line);
  }
}

function evalBinary(node, env, st) {
  var op = node.op;
  if (op === 'and') {
    var l = evalExpr(node.left, env, st);
    if (typeof l !== 'boolean') throw new NexaError("'and' needs Bool values", node.line);
    if (!l) return false; // short-circuit
    var r = evalExpr(node.right, env, st);
    if (typeof r !== 'boolean') throw new NexaError("'and' needs Bool values", node.line);
    return r;
  }
  if (op === 'or') {
    var lo = evalExpr(node.left, env, st);
    if (typeof lo !== 'boolean') throw new NexaError("'or' needs Bool values", node.line);
    if (lo) return true; // short-circuit
    var ro = evalExpr(node.right, env, st);
    if (typeof ro !== 'boolean') throw new NexaError("'or' needs Bool values", node.line);
    return ro;
  }
  var left = evalExpr(node.left, env, st);
  var right = evalExpr(node.right, env, st);
  if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
    return evalArith(op, left, right, node.line);
  }
  if (op === '==' || op === '!=') return evalEq(op, left, right, node.line);
  return evalCmp(op, left, right, node.line);
}

function evalArith(op, l, r, line) {
  if (op === '+') {
    if (typeof l === 'string' && typeof r === 'string') return l + r;
    if (typeof l === 'string' || typeof r === 'string') {
      throw new NexaError("cannot add a string to a non-string", line);
    }
  }
  var lf = isFloat(l), rf = isFloat(r);
  if (lf || rf) {
    if ((typeof l !== 'number' && !lf) || (typeof r !== 'number' && !rf)) {
      throw new NexaError('arithmetic needs numbers', line);
    }
    if (lf !== rf) throw new NexaError('cannot mix Int and Float in arithmetic', line);
    var a = l.v, b = r.v, res;
    if (op === '+') res = a + b;
    else if (op === '-') res = a - b;
    else if (op === '*') res = a * b;
    else if (op === '/') res = b === 0 ? 0 : a / b;
    else res = b === 0 ? 0 : a % b;
    return flt(res);
  }
  if (typeof l !== 'number' || typeof r !== 'number') {
    throw new NexaError('arithmetic needs numbers', line);
  }
  if (op === '+') return l + r;
  if (op === '-') return l - r;
  if (op === '*') return l * r;
  if (op === '/') return r === 0 ? 0 : Math.trunc(l / r);
  return r === 0 ? 0 : l % r;
}

function evalEq(op, l, r, line) {
  var eq;
  if (typeof l === 'number' && typeof r === 'number') eq = l === r;
  else if (isFloat(l) && isFloat(r)) eq = l.v === r.v;
  else if (typeof l === 'number' || typeof r === 'number' || isFloat(l) || isFloat(r)) {
    throw new NexaError('cannot compare Int and Float', line);
  }
  else if (typeof l === 'string' && typeof r === 'string') eq = l === r;
  else if (typeof l === 'boolean' && typeof r === 'boolean') eq = l === r;
  else if (Array.isArray(l) || Array.isArray(r) || isStruct(l) || isStruct(r)) {
    throw new NexaError('cannot compare whole arrays or structs — compare their elements or fields', line);
  }
  else throw new NexaError('cannot compare these values', line);
  return op === '==' ? eq : !eq;
}

function evalCmp(op, l, r, line) {
  var c;
  if (typeof l === 'number' && typeof r === 'number') c = l < r ? -1 : l > r ? 1 : 0;
  else if (isFloat(l) && isFloat(r)) c = l.v < r.v ? -1 : l.v > r.v ? 1 : 0;
  else if (typeof l === 'number' || typeof r === 'number' || isFloat(l) || isFloat(r)) {
    throw new NexaError('cannot compare Int and Float', line);
  }
  else if (typeof l === 'string' && typeof r === 'string') c = l < r ? -1 : l > r ? 1 : 0;
  else throw new NexaError('cannot order these values', line);
  if (op === '<') return c < 0;
  if (op === '<=') return c <= 0;
  if (op === '>') return c > 0;
  return c >= 0;
}

function evalCall(node, env, st) {
  var name = node.name;
  if (name === 'print') {
    var vals = [];
    for (var i = 0; i < node.args.length; i++) vals.push(evalExpr(node.args[i], env, st));
    if (vals.length === 0) { st.output.push(''); return VOID; }
    var parts = [];
    for (var j = 0; j < vals.length; j++) parts.push(formatValue(vals[j], node.line));
    st.output.push(parts.join(' '));
    return VOID;
  }
  if (name === 'len') {
    if (node.args.length !== 1) throw new NexaError('len() takes exactly 1 argument', node.line);
    var v = evalExpr(node.args[0], env, st);
    if (Array.isArray(v)) return v.length;
    if (typeof v === 'string') return v.length;
    throw new NexaError('len() needs an array or a string', node.line);
  }
  if (name === 'assert') {
    if (node.args.length !== 1) throw new NexaError('assert() takes exactly 1 argument', node.line);
    var a = evalExpr(node.args[0], env, st);
    if (typeof a !== 'boolean') throw new NexaError('assert() needs a Bool', node.line);
    if (!a) throw new NexaError('assertion failed', node.line);
    return VOID;
  }
  var overloads = st.actions[name];
  if (!overloads) throw new NexaError("undefined action '" + name + "'", node.line);
  var args = [];
  for (var k = 0; k < node.args.length; k++) args.push(evalExpr(node.args[k], env, st));
  var ov = resolveOverload(overloads, args, node.line);
  step(st, 1);
  var callEnv = makeEnv(ov.closureEnv);
  for (var p = 0; p < ov.params.length; p++) envDefine(callEnv, ov.params[p], args[p], false);
  try {
    execStatements(ov.body, callEnv, st);
  } catch (e) {
    if (e instanceof ReturnSignal) return e.value;
    throw e;
  }
  return VOID;
}

/* --- entry point --------------------------------------------------- */

function findSpecial(program) {
  var found = { importStmt: null, appStmt: null };
  function walkStmt(s) {
    if (s.type === 'Import' && !found.importStmt) found.importStmt = s;
    if (s.type === 'App' && !found.appStmt) found.appStmt = s;
    if (s.type === 'If') {
      s.then.forEach(walkStmt);
      if (s.els) { if (s.els.type === 'If') walkStmt(s.els); else s.els.forEach(walkStmt); }
    } else if (s.type === 'While' || s.type === 'Repeat') {
      s.body.forEach(walkStmt);
    }
  }
  program.body.forEach(walkStmt);
  return found;
}

function fmtError(e, kind) {
  if (e && e.line) return kind + ' on line ' + e.line + ': ' + e.message;
  return kind + ': ' + (e ? e.message : 'unknown error');
}

function runNexa(source) {
  var program;
  try {
    program = parseProgram(lex(source));
  } catch (e) {
    if (e instanceof NexaError) return { output: '', error: fmtError(e, 'Parse error') };
    return { output: '', error: 'Parse error: ' + e.message };
  }
  var found = findSpecial(program);
  if (found.importStmt) {
    return { output: '', error: 'import is not supported in the browser demo — the playground runs a single file. To use import, download the real NEXA compiler: https://github.com/NEXA-New-Language/nexa/releases/tag/v2.0.0' };
  }
  if (found.appStmt) {
    return { output: '', error: 'UI programs (app {...}) need the real NEXA compiler — the browser demo cannot open a window. Download NEXA v2.0.0 to run UI programs: https://github.com/NEXA-New-Language/nexa/releases/tag/v2.0.0' };
  }
  var st = createState();
  var globalEnv = makeEnv(null);
  try {
    var rest = [];
    for (var i = 0; i < program.body.length; i++) {
      var s = program.body[i];
      if (s.type === 'StructDecl') registerStruct(st, s);
      else if (s.type === 'ActionDecl') registerAction(st, s, globalEnv);
      else rest.push(s);
    }
    execStatements(rest, globalEnv, st);
  } catch (e) {
    var out = st.output.length ? st.output.join('\n') + '\n' : '';
    if (e instanceof ReturnSignal) return { output: out, error: 'Runtime error: return outside of an action' };
    if (e instanceof NexaError) return { output: out, error: fmtError(e, 'Runtime error') };
    return { output: out, error: 'Runtime error: ' + e.message };
  }
  return { output: st.output.length ? st.output.join('\n') + '\n' : '', error: null };
}

/* ------------------------------------------------------------------ */
/* Samples — the exact sources from ~/workspace/nexa-demo.             */
/* Combined inlines vec.nexa (the playground has no import).           */
/* ------------------------------------------------------------------ */

var SAMPLES = {
  hello: {
    label: 'Hello — first taste',
    code: 'print("Hello, NEXA!")\nprint(2 + 3)\nprint(10 - 4)\nprint(2 * 3)\nprint(7 + 8)\n'
  },
  fibonacci: {
    label: 'Fibonacci — recursion',
    code: 'action fib(n) {\n    if n < 2 {\n        return n\n    }\n    return fib(n - 1) + fib(n - 2)\n}\n\nprint(fib(10))\nprint(fib(25))\n'
  },
  arrays: {
    label: 'Arrays — sum & bubble sort',
    code: 'let scores = [85, 92, 78, 95, 88]\nvar total = 0\nvar i = 0\nwhile i < len(scores) {\n    total = total + scores[i]\n    i = i + 1\n}\nprint(total)\nprint(len(scores))\n\nvar nums = [5, 2, 8, 1, 9]\nvar a = 0\nwhile a < len(nums) {\n    var b = 0\n    while b < len(nums) - 1 - a {\n        if nums[b] > nums[b + 1] {\n            var tmp = nums[b]\n            nums[b] = nums[b + 1]\n            nums[b + 1] = tmp\n        }\n        b = b + 1\n    }\n    a = a + 1\n}\nprint(nums[0])\nprint(nums[1])\nprint(nums[2])\nprint(nums[3])\nprint(nums[4])\n'
  },
  structs: {
    label: 'Structs — points & distance',
    code: 'struct Point { x: Int, y: Int }\n\naction dist2(a, b) {\n    var dx = a.x - b.x\n    var dy = a.y - b.y\n    return dx * dx + dy * dy\n}\n\nvar p = Point { x: 0, y: 0 }\nvar v = Point { x: 3, y: 4 }\np.x = p.x + v.x\np.y = p.y + v.y\nprint(p.x)\nprint(p.y)\nprint(dist2(p, Point { x: 0, y: 0 }))\n'
  },
  combined: {
    label: 'Combined — overloading & structs',
    code: '// (vec.nexa is inlined below —\n// the playground has no import.)\n// A tiny vector-math library.\n// One action name, three overloads:\n// parameter types are pinned by\n// each body, so call sites resolve\n// to the most specific match.\n\nstruct Point { x: Int, y: Int }\n\naction add(a, b) {\n    return Point { x: a.x + b.x, y: a.y + b.y }\n}\n\naction add(a, b) {\n    var x = a + 0\n    var y = b + 0\n    return x + y\n}\n\naction add(a, b) {\n    var x = a + 0.0\n    var y = b + 0.0\n    return x + y\n}\n\nprint(add(2, 3))\nprint(add(1.5, 2.5))\nvar p = add(Point { x: 1, y: 2 }, Point { x: 10, y: 20 })\nprint(p.x)\nprint(p.y)\n'
  }
};

/* ------------------------------------------------------------------ */
/* Browser UI (only when a document exists)                            */
/* ------------------------------------------------------------------ */

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', function () {
    var editor = document.getElementById('editor');
    var output = document.getElementById('output');
    var runError = document.getElementById('run-error');
    var sampleSelect = document.getElementById('sample');
    var runBtn = document.getElementById('run');
    var runBottomBtn = document.getElementById('run-bottom');
    var clearBtn = document.getElementById('clear');
    var STORAGE_KEY = 'nexa-playground-code';
    if (!editor || !output || !runBtn) return;

    function showOutput(text, err) {
      output.textContent = text;
      if (err) {
        runError.textContent = err;
        runError.hidden = false;
      } else {
        runError.textContent = '';
        runError.hidden = true;
      }
    }

    function saveCode() {
      try { localStorage.setItem(STORAGE_KEY, editor.value); } catch (e) { /* storage unavailable */ }
    }

    function loadSample(key) {
      var s = SAMPLES[key];
      if (!s) return;
      editor.value = s.code;
      saveCode();
      showOutput('', null);
    }

    function run() {
      saveCode();
      showOutput('Running…', null);
      runBtn.disabled = true;
      if (runBottomBtn) runBottomBtn.disabled = true;
      // Let the browser paint "Running…" before the (possibly slow) run.
      setTimeout(function () {
        var res;
        try {
          res = runNexa(editor.value);
        } catch (e) {
          res = { output: '', error: 'Internal error: ' + e.message };
        }
        showOutput(res.output, res.error);
        runBtn.disabled = false;
        if (runBottomBtn) runBottomBtn.disabled = false;
      }, 30);
    }

    if (sampleSelect) {
      sampleSelect.addEventListener('change', function () { loadSample(sampleSelect.value); });
    }
    runBtn.addEventListener('click', run);
    if (runBottomBtn) runBottomBtn.addEventListener('click', run);
    editor.addEventListener('input', saveCode);
    if (clearBtn) clearBtn.addEventListener('click', function () { showOutput('', null); });
    editor.addEventListener('keydown', function (ev) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); run(); }
    });

    var saved = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) { /* storage unavailable */ }
    if (saved) {
      editor.value = saved;
    } else {
      loadSample(sampleSelect && sampleSelect.value ? sampleSelect.value : 'hello');
    }
  });
}

/* Node export (for verification): `node -e "require('./playground.js')"` */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { runNexa: runNexa, SAMPLES: SAMPLES };
}
