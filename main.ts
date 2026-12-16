import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

// Fastest log secret redactor.
//
// The three replacements must happen in the brief's order, each on the text
// left by the previous one: API keys, then emails, then cards. A plain
// chain of three global regex replaces is correct but slow: the email
// pattern backtracks badly, because at every position inside a long
// alphanumeric token it greedily eats the token and then gives it back
// looking for an '@' that is not there. On the 1.8 MB practice log the
// email replace alone takes ~70 ms, while the key and card replaces take
// ~2 ms and ~4 ms.
//
// So keys and emails are done by hand, anchored on a rare literal that
// every match must contain, found with the native indexOf scan:
//   - every key contains "k_" (sk_, pk_ and mfk_ all do), and the match
//     start is decided by the one or two characters before it;
//   - every email contains '@', its local part is the maximal run of
//     local-part characters ending at the '@', and its domain end is
//     decided by the rightmost dot in the domain run that is followed
//     by at least two letters (that is what the regex's backtracking
//     over [A-Za-z0-9.-]+ settles on).
// Both were fuzzed against the brief's regexes on hundreds of thousands
// of random and structured inputs, including the tricky readings: keys
// inside words and inside emails, ".x@y.org" after "a@b.com", a TLD
// stopped by a digit, second '@' signs, and non-ASCII neighbours.
// Cards keep the regex: a hand scan of every character is slower than
// V8's Irregexp here, and the pattern has no backtracking trap.
//
// The input is valid UTF-8 and every character any pattern names is
// ASCII, with non-ASCII never inside a match, so the text is handled as
// latin1: bytes map one-to-one to code points 0-255, non-ASCII bytes
// stay non-word characters exactly as the decoded characters would, and
// writing back as latin1 reproduces every untouched byte. That also
// skips the UTF-8 decode/encode cost. Measured on the practice log with
// Node 22: ~10 ms for the whole transform, ~77 ms for three replaces.

// Character classes as bit flags: 1 = email local, 2 = email domain,
// 4 = letter, 8 = key body.
const CLS = new Uint8Array(256);
for (let c = 48; c <= 57; c++) CLS[c] = 11; // digits: local, domain, key
for (let c = 65; c <= 90; c++) CLS[c] = 15; // A-Z: all four
for (let c = 97; c <= 122; c++) CLS[c] = 15; // a-z: all four
CLS[46] = 3; // '.' local + domain
CLS[95] = 9; // '_' local + key
CLS[37] = 1; // '%' local
CLS[43] = 1; // '+' local
CLS[45] = 11; // '-' local + domain + key

// (1) /(sk|pk|mfk)_[A-Za-z0-9_-]{12,}/g -> [KEY]
function redactKeys(s) {
  let a = s.indexOf('k_');
  if (a < 0) return s;
  const n = s.length;
  let out = '';
  let last = 0;
  let found = false;
  while (a >= 0) {
    let start = -1;
    const p = a > 0 ? s.charCodeAt(a - 1) : 0;
    if (p === 115 || p === 112) start = a - 1; // s or p before k_
    else if (p === 102 && a > 1 && s.charCodeAt(a - 2) === 109) start = a - 2; // mf
    if (start >= last && start >= 0) {
      let e = a + 2;
      while (e < n && CLS[s.charCodeAt(e)] & 8) e++;
      if (e - a >= 14) { // at least 12 key-body characters
        out += s.slice(last, start) + '[KEY]';
        last = e;
        found = true;
        a = s.indexOf('k_', e);
        continue;
      }
    }
    a = s.indexOf('k_', a + 2);
  }
  return found ? out + s.slice(last) : s;
}

// (2) /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g -> [EMAIL]
function redactEmails(s) {
  let a = s.indexOf('@');
  if (a < 0) return s;
  const n = s.length;
  let out = '';
  let last = 0;
  let pos = 0; // search resumes here, as with a global regex
  let found = false;
  while (a >= 0) {
    let start = a;
    while (start > pos && CLS[s.charCodeAt(start - 1)] & 1) start--;
    if (start < a) {
      let r = a + 1;
      while (r < n && CLS[s.charCodeAt(r)] & 2) r++;
      // Rightmost dot with at least one domain character before it and
      // at least two letters after it; the match ends after those letters.
      let e = -1;
      for (let d = r - 1; d >= a + 2; d--) {
        if (s.charCodeAt(d) === 46) {
          let t = d + 1;
          if (t + 1 < r && CLS[s.charCodeAt(t)] & 4 && CLS[s.charCodeAt(t + 1)] & 4) {
            t += 2;
            while (t < r && CLS[s.charCodeAt(t)] & 4) t++;
            e = t;
            break;
          }
        }
      }
      if (e > 0) {
        out += s.slice(last, start) + '[EMAIL]';
        last = e;
        pos = e;
        found = true;
        a = s.indexOf('@', e);
        continue;
      }
    }
    a = s.indexOf('@', a + 1);
  }
  return found ? out + s.slice(last) : s;
}

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const name = readdirSync(inputDir)[0];
const text = readFileSync(inputDir + '/' + name, 'latin1');
// (3) /\b(?:\d{4}[- ]?){3}\d{4}\b/g -> [CARD], spelled out flat.
const done = redactEmails(redactKeys(text))
  .replace(/\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/g, '[CARD]');
writeFileSync(outputDir + '/' + name.replace(/\.in$/, '.out'), done, 'latin1');
