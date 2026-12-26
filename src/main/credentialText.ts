/** Names of fields that hold a credential, also at the end of a longer name such as `client_secret`. */
export const CREDENTIAL_NAMES = String.raw`api[_-]?key|(?:access|refresh|id|o?auth|session)[_-]?token|password|passwd|secret(?:[_-]?access)?(?:[_-]?key)?|private[_-]?key|authorization|(?:set[_-]?)?cookie`;

/** For text that is not JSON as a whole: `name: value`, or cut-off JSON at any level of escaping. */
export function credentialPatterns(names: string): RegExp[] {
  const quote = String.raw`\\*["']`, separator = String.raw`\s*(?:${quote}\s*)?[:=]\s*`;
  return [
    // Quoted: up to a quote with no more backslashes than the opening one. A quote after an unquoted name may end the text instead.
    String.raw`(?:${names})\s*(?:(${quote})\s*[:=]\s*(?=\1)|(?:${quote}\s*)?[:=]\s*(?=${quote}(?![\s,;)}\]"'\\])))(\\*)(["'])(?<secret>[^"'\r\n]*(?:(?:(?!\3)["']|(?<=\\\2)\3)[^"'\r\n]*)*)`,
    String.raw`(?:${names})${separator}(?<secret>(?:(?:Basic|Bearer|Token|ApiKey)\s+)?[^\s,"'\\]+)`,
    // These hold quotes and commas themselves, so they run to the end of the line.
    String.raw`authorization${separator}(?<secret>Digest\s[^\r\n]+)`,
    String.raw`cookie${separator}(?<secret>[^\s:=;,"'\\]+=[^\r\n]*)`,
  ].map((source) => new RegExp(source, 'dgi'));
}

export interface Rule { pattern: RegExp; label: string; accept?: (match: string) => boolean }

/** Hides whatever any rule matches (its `secret` group, or the whole match). All rules read the original text, so another rule can only hide more. */
export function redactMarked(text: string, rules: Rule[]): string {
  const marks = rules.flatMap(({ pattern, label, accept }) => Array.from(text.matchAll(pattern), (match) => {
    const secret = match.indices!.groups?.secret;
    let [start, end] = secret ?? match.indices![0]!;
    // They escape the closing quote.
    if (secret) while (end > start && text[end - 1] === '\\') end--;
    return { start, end: accept && !accept(match[0]) ? start : end, label };
  })).filter(({ start, end }) => end > start).sort((a, b) => a.start - b.start);
  let out = '', rest = 0;
  for (const { start, end, label } of marks) {
    if (!out || start > rest) out += text.slice(rest, start) + label;
    rest = Math.max(rest, end);
  }
  return out + text.slice(rest);
}

/** Parses JSON, redacting each number by the digits it was written with: parsing rounds long ones. */
export function parseJson(text: string, redact: (digits: string) => string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    const digits = typeof value === 'number' ? context?.source ?? String(value) : '', clean = digits && redact(digits);
    return clean === digits ? value : clean;
  });
}
