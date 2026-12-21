/** `POST /oauth/callback` body fields, camel-cased. The proxy reads `code`, `state` and `error` from `redirectUrl`'s query. */
export interface OAuthCallbackInput {
  state: string;
  provider?: string;
  redirectUrl?: string;
  code?: string;
}

/** Anthropic's hosted callback page shows the code as `code#state`. */
const CODE_STATE_SEPARATOR = '#';
const URL_SCHEME = /^https?:\/\//i;
const PERCENT_ESCAPE = /%[0-9a-f]{2}/i;

const MISMATCH = 'That link or code belongs to a different sign-in. Paste the one from this sign-in.';
const NO_CODE = 'That has no sign-in code. Copy it after the browser finishes signing in.';

/** Reads what the user pasted after signing in elsewhere: the redirected URL, `code#state`, or a bare code. Throws on input the active session cannot use. */
export function parseOAuthCallbackInput(activeState: string, pasted: string): OAuthCallbackInput {
  const text = pasted.trim();
  if (!text) throw new Error('Paste the address your browser ended on, or the code it showed.');
  if (URL_SCHEME.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { throw new Error('That address is not a valid URL.'); }
    // A stale state can hide in a repeated parameter, the fragment, or after `#` in the code; the proxy would exchange it against this session.
    for (const state of [...url.searchParams.getAll('state'), ...new URLSearchParams(url.hash.slice(1)).getAll('state')]) checkState(activeState, state);
    const codes = url.searchParams.getAll('code');
    for (const code of codes) splitCode(activeState, code);
    if (!codes.length && !url.searchParams.get('error')) throw new Error(NO_CODE);
    return { state: activeState, redirectUrl: text };
  }
  return { state: activeState, code: splitCode(activeState, decodeOnce(text)) };
}

function checkState(activeState: string, state: string | null): void {
  const trimmed = state?.trim();
  if (trimmed && trimmed !== activeState) throw new Error(MISMATCH);
}

/** The code before an optional `#state`, after checking that state. */
function splitCode(activeState: string, raw: string): string {
  const separator = raw.indexOf(CODE_STATE_SEPARATOR);
  if (separator >= 0) checkState(activeState, raw.slice(separator + 1));
  const code = (separator < 0 ? raw : raw.slice(0, separator)).trim();
  if (!code) throw new Error(NO_CODE);
  return code;
}

/** A code copied out of an address bar keeps its escapes (`4%2Fab`). Decoded once; `+` stays literal. */
function decodeOnce(text: string): string {
  if (!PERCENT_ESCAPE.test(text)) return text;
  try { return decodeURIComponent(text); } catch { return text; }
}

/** JSON body for `POST /oauth/callback`, without empty fields. */
export function oauthCallbackBody(input: OAuthCallbackInput): Record<string, string> {
  const fields: [string, string | undefined][] = [['state', input.state], ['provider', input.provider], ['redirect_url', input.redirectUrl], ['code', input.code]];
  return Object.fromEntries(fields.filter((f): f is [string, string] => !!f[1]));
}
