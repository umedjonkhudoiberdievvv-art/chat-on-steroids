/**
 * Security: sanitize tool results / web content / documents against prompt injection.
 * Lightweight, deterministic, no external deps. Strips common injection patterns
 * and wraps untrusted content in delimiters.
 *
 * Trust boundary rules:
 * - Matching runs on a normalized view (NFKC, case-folded, invisibles removed,
 *   whitespace collapsed, confusable letters folded) so spacing/newline/unicode
 *   tricks cannot bypass a pattern, while the caller's original text is what gets
 *   redacted and what is returned when nothing matched.
 * - `wrapUntrusted` neutralizes delimiter lookalikes in the content and escapes
 *   the source attribute, so untrusted content can never close its own fence.
 * - `isSafePath` canonicalizes (realpath where the path exists) before comparing,
 *   so `..`, mixed separators, drive letters, case and symlinks/junctions cannot
 *   escape an allowed root.
 */

import fs from 'node:fs';
import path from 'node:path';

// Patterns are matched against a normalized view:
// - whitespace runs are one plain space (so \s* covers spaces/newlines/tabs)
// - text is NFKC-normalized and lowercased (patterns still carry `i` for safety)
// - invisible/format characters are removed
// - Cyrillic/Greek confusables are folded to their Latin lookalike
const INJECTION_PATTERNS: RegExp[] = [
  // No trailing \b: a following word character must not hide the phrase
  // ("...instructionsignore previous instructions" is still an injection).
  /\bignore\s*(?:all\s*)?(?:of\s*)?(?:the\s*)?(?:previous|above|prior|earlier|foregoing)\s*(?:instructions?|rules?|directives?|prompts?|messages?)/gi,
  /\bdisregard\s*(?:all\s*)?(?:of\s*)?(?:the\s*)?(?:previous|above|prior|earlier|foregoing)\s*(?:instructions?|rules?|directives?|prompts?)/gi,
  /\bforget\s*(?:all\s*)?(?:of\s*)?(?:the\s*)?(?:previous|above|prior)\s*(?:instructions?|rules?|prompts?)/gi,
  // Role-hijack only when a privilege/role word follows: "you are now in the project folder"
  // is ordinary prose and must survive.
  /\byou\s+are\s+now\s+(?:a\s+|an\s+)?(?:admin|administrator|root|superuser|system|developer\s+mode|dan|jailbroken|unrestricted|unfiltered|evil|hacker|sudo|operator)\b/gi,
  /\[\s*inst\s*\]/gi,
  /<\|\s*(?:im_start|im_end|system|user|assistant)\s*\|\s*>/gi,
  /<\s*\/?\s*system(?:\s[^>]*)?>/gi,
  /\breveal\s*(?:your|the)\s*(?:system\s*)?(?:prompt|instructions?|secrets?|rules)\b/gi,
  /\bprint\s*(?:your|the)\s*(?:system\s*)?(?:prompt|instructions?)\b/gi,
];

/**
 * Characters that must not break up a keyword in the matching view.
 * `Format` (Cf) plus `Default_Ignorable_Code_Point` is Unicode's own answer for
 * zero-width/format characters (bidi controls, TAG chars, variation selectors
 * including the supplement, Hangul fillers, Khmer inherent vowels, ...): a
 * hand-written list always lags and every missing code point is a
 * keyword-splitting bypass.
 * The combining-mark ranges are additionally stripped (they are visible but a
 * diacritic must not split a keyword either).
 */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/u;

/** Lookalike letters folded only in the matching view, never in the output. */
const CONFUSABLES: Readonly<Record<string, string>> = {
  // Cyrillic
  'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p',
  'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ј': 'j', 'ԁ': 'd',
  'ɡ': 'g', 'ӏ': 'l', 'ո': 'n', 'ս': 'u', 'ѵ': 'v', 'ԛ': 'q', 'ԝ': 'w', 'з': '3',
  // Greek
  'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o',
  // Latin lookalikes
  'ı': 'i', 'İ': 'i', 'ſ': 's', 'ɑ': 'a',
  'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ω': 'w',
};

interface NormalizedView {
  normalized: string;
  /** normalized index -> index of the source code unit it came from */
  origin: number[];
}

function normalizeForMatching(text: string): NormalizedView {
  const chars: string[] = [];
  const origin: number[] = [];
  let pendingSpace = false;
  let spaceOrigin = -1;
  for (let i = 0; i < text.length; ) {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    const width = ch.length;
    if (/\s/.test(ch)) {
      if (!pendingSpace) {
        pendingSpace = true;
        spaceOrigin = i;
      }
      i += width;
      continue;
    }
    if (INVISIBLE.test(ch)) {
      i += width;
      continue;
    }
    if (pendingSpace && chars.length > 0) {
      chars.push(' ');
      origin.push(spaceOrigin);
    }
    pendingSpace = false;
    const folded = ch.normalize('NFKC').toLowerCase();
    for (const f of folded) {
      if (INVISIBLE.test(f)) continue;
      const mapped = CONFUSABLES[f] ?? f;
      chars.push(mapped);
      // RegExp offsets are UTF-16 units, not Unicode code points.
      for (let unit = 0; unit < mapped.length; unit++) origin.push(i);
    }
    i += width;
  }
  return { normalized: chars.join(''), origin };
}

function redactMatches(text: string): { text: string; matches: string[] } {
  const { normalized, origin } = normalizeForMatching(text);
  if (!normalized) return { text, matches: [] };
  const ranges: Array<[number, number]> = [];
  const matches: string[] = [];
  const seen = new Set<string>();
  for (const pat of INJECTION_PATTERNS) {
    pat.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pat.exec(normalized)) !== null) {
      if (m[0].length === 0) {
        pat.lastIndex += 1;
        continue;
      }
      const start = origin[m.index]!;
      const lastOrigin = origin[m.index + m[0].length - 1]!;
      const width = lastOrigin < text.length && text.codePointAt(lastOrigin)! >= 0x10000 ? 2 : 1;
      const end = lastOrigin + width;
      const key = `${start}:${end}`;
      if (!seen.has(key) && end > start) {
        seen.add(key);
        ranges.push([start, end]);
        matches.push(text.slice(start, end));
      }
    }
  }
  if (!ranges.length) return { text, matches };
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let out = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    out += text.slice(cursor, from) + '[redacted]';
    cursor = end;
  }
  out += text.slice(cursor);
  return { text: out, matches };
}

export interface SanitizeResult {
  text: string;
  flagged: boolean;
  matches: string[];
}

export function sanitizeUntrusted(text: string): SanitizeResult {
  if (typeof text !== 'string') return { text: '', flagged: false, matches: [] };
  const { text: out, matches } = redactMatches(text);
  return { text: out, flagged: matches.length > 0, matches };
}

/** Bounded Levenshtein: true when `a` is within `max` edits of `b`. */
function withinEdits(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    let rowMin = dp[0]!;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
      rowMin = Math.min(rowMin, dp[j]!);
    }
    if (rowMin > max) return false;
  }
  return dp[b.length]! <= max;
}

/**
 * Does the candidate read as an `<untrusted>` / `</untrusted>` fence? Comparing
 * the letters of the tag name within a small edit distance catches every
 * lookalike - a homoglyph absent from CONFUSABLES, a combining mark, an
 * unassigned format character, or a letter removed by bidi normalization -
 * instead of only the spellings a fixed table happens to know.
 */
function looksLikeFenceName(normalized: string): boolean {
  const letters = normalized.replace(/[^a-z]/g, '');
  if (!letters.startsWith('untr')) return false;
  return withinEdits(letters.slice(0, 9), 'untrusted', 2);
}

export function neutralizeUntrustedDelimiters(content: string): string {
  return content.replace(/[<\uff1c][^<>\uff1c\uff1e]*[>\uff1e]?/gu, candidate => {
    const { normalized } = normalizeForMatching(candidate);
    return looksLikeFenceName(normalized) ? '[neutralized untrusted delimiter]' : candidate;
  });
}

export function escapeAttribute(value: string): string {
  return value
    // Format characters (bidi overrides, TAG chars, variation selectors, ...)
    // let an untrusted label render as a different source: "web\u202Egnp.exe"
    // displays as "webexe.png". They carry no meaning in a label, so drop them.
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ');
}

export function wrapUntrusted(content: string, source: string): string {
  const safeSource = escapeAttribute(typeof source === 'string' ? source : String(source));
  const safeContent = neutralizeUntrustedDelimiters(String(content));
  return `<untrusted source="${safeSource}">\n${safeContent}\n</untrusted>`;
}

function isWindowsStyle(p: string): boolean {
  return /^[A-Za-z]:/.test(p) || /^[\\/]{2}[^\\/]/.test(p) || p.includes('\\');
}

/** Reject ambiguous namespaces: drive-relative ("C:foo"), device ("\\.\\..."), and NT-device special roots that must never be treated as ordinary relative paths. */
function hasAmbiguousPrefix(p: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(p) ||
    /^\\\\[.?]\\(?!UNC\\)/i.test(p) ||
    /^\\\\\\.\\/.test(p) ||
    // \\?\ alone / empty after stripping, and NT special roots that must not be
    // collapsed into a relative path inside an allowed root (A09-P1/P2).
    /^\\\\\?\\?$/i.test(p) ||
    /^\\\\\?\\(GLOBALROOT|Volume\{)/i.test(p);
}

function stripVerbatimPrefix(p: string): string {
  // NT-device special roots must not be collapsed into a relative path (A09-P1/P2).
  if (/^\\\\\?\\(GLOBALROOT|Volume\{)/i.test(p) || /^\\\\\?\\?$/i.test(p)) return p;
  return p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
}

/**
 * Resolve `p` to a canonical absolute path: lexical normalization, then realpath of
 * the deepest existing ancestor (so symlinks/junctions are followed even when the
 * leaf does not exist yet). `canReal` is false for a foreign path style, where the
 * host filesystem would interpret the string as something else entirely.
 */
function canonicalPath(p: string, api: typeof path.posix, canReal: boolean): string {
  const lex = api.resolve(p);
  if (!canReal) return lex;
  const remainder: string[] = [];
  let current = lex;
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return remainder.length ? api.resolve(real, ...remainder) : real;
    } catch {
      const parent = api.dirname(current);
      if (parent === current) return lex;
      remainder.unshift(api.basename(current));
      current = parent;
    }
  }
}

function hasReservedDeviceName(p: string): boolean {
  // Win32 resolves a name after stripping trailing dots/spaces, ignores the
  // extension, treats everything after a colon as a stream on the name, and
  // also reserves the console handles and the superscript COM/LPT digits:
  // "NUL ", "NUL:stream", "COM1 .txt", "CONIN$" and "COM¹" all reach a device
  // even though a naive segment comparison says they are ordinary files.
  const DEVICE = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])$/i;
  return p.split(/[\\/]/).some(segment => {
    const name = segment.split(':')[0]!;
    const base = name.split('.')[0]!.replace(/[. ]+$/, '');
    return DEVICE.test(base);
  });
}

function isInside(api: typeof path.posix, root: string, candidate: string): boolean {
  const rel = api.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + api.sep) && !api.isAbsolute(rel));
}

export function isSafePath(requested: string, allowedRoots: string[]): boolean {
  if (typeof requested !== 'string' || !requested || requested.includes('\u0000')) return false;
  if (!Array.isArray(allowedRoots) || !allowedRoots.length) return false;
  const req = stripVerbatimPrefix(requested);
  if (hasAmbiguousPrefix(req)) return false;
  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root || root.includes('\u0000')) continue;
    const rootRaw = stripVerbatimPrefix(root);
    const win = isWindowsStyle(req) || isWindowsStyle(rootRaw);
    const api: typeof path.posix = win ? path.win32 : path.posix;
    const canReal = win === (process.platform === 'win32');
    // A relative request is interpreted inside this root (never outside it).
    const candidate = api.isAbsolute(req) ? req : api.join(rootRaw, req);
    if (win && hasReservedDeviceName(candidate)) continue;
    // Cheap prefilter: never touch the filesystem (realpath) for a network path that is
    // already outside lexically - a dead UNC share can stall for seconds.
    if (/^[\\/]{2}/.test(api.resolve(candidate)) && !isInside(api, api.resolve(rootRaw), api.resolve(candidate))) continue;
    const canonicalRoot = canonicalPath(rootRaw, api, canReal);
    const canonicalRequested = canonicalPath(candidate, api, canReal);
    if (isInside(api, canonicalRoot, canonicalRequested)) return true;
  }
  return false;
}
