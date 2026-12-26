/** Names of fields that hold a credential, also at the end of a longer name such as `client_secret`. */
export const CREDENTIAL_NAMES = String.raw`api[_-]?key|(?:access|refresh|id|o?auth|session)[_-]?token|password|passwd|secret(?:[_-]?access)?(?:[_-]?key)?|private[_-]?key|authorization|(?:set[_-]?)?cookie`;

const OPENING = /\\*["']/y;
/** Digest and cookies run to the end of the line. An array or object is not a value. */
const PLAIN = /(?:Digest\s+[^\r\n]+|(?:(?:Basic|Bearer|Token|ApiKey)\s+)?(?![[{]\s*(?:["'\\[{\]}\d-]|$))(?:[^\s,"'\\]|\\+(?!["'\\]))+)/iy;
const COOKIES = /[^\s=;,"'\\]+=(?:[^\r\n"'\\]|\\+(?!["'\\]))*/y;

/** Where a quoted value ends. A quote inside it has more backslashes than the opening one, however deep the JSON is nested. */
function quotedEnd(text: string, start: number, opening: string): number {
  const quote = opening.at(-1)!;
  for (let at = text.indexOf(quote, start); at >= 0; at = text.indexOf(quote, at + 1)) {
    let slashes = 0;
    while (at - slashes > start && text[at - slashes - 1] === '\\') slashes++;
    // Fewer than the opening quote's: the string around the value ends here.
    if (slashes + 1 < opening.length) return at - slashes;
    if (((slashes + 1) / opening.length) % 2 === 1) return at + 1;
  }
  return text.length;
}

/** For text that is not JSON as a whole: `name: value`, or cut-off JSON at any level of escaping. */
export function credentialReplacer(names: string, replace: (name: string, quote: string) => string): (text: string) => string {
  const field = new RegExp(String.raw`(${names})\s*(?:\\*["']\s*)?[:=]\s*(?!(?:null|true|false)\b)`, 'gi');
  const match = (pattern: RegExp, text: string, at: number) => { pattern.lastIndex = at; return pattern.exec(text)?.[0]; };
  return (text) => {
    let out = '', rest = 0;
    field.lastIndex = 0;
    for (let found = field.exec(text); found; found = field.exec(text)) {
      const start = field.lastIndex, opening = match(OPENING, text, start);
      const end = opening ? quotedEnd(text, start + opening.length, opening)
        : start + ((/cookie$/i.test(found[1]!) && match(COOKIES, text, start)) || match(PLAIN, text, start) || '').length;
      if (end === start) continue;
      out += text.slice(rest, found.index) + replace(found[0], opening ?? '');
      rest = field.lastIndex = end;
    }
    return out + text.slice(rest);
  };
}
