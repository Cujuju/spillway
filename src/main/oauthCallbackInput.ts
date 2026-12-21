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

const MISMATCH = 'That link or code belongs to a different sign-in. Paste the one from this sign-in.';

/** Reads what the user pasted after signing in elsewhere: the redirected URL, `code#state`, or a bare code. Throws on input the active session cannot use. */
export function parseOAuthCallbackInput(activeState: string, pasted: string): OAuthCallbackInput {
  const text = pasted.trim();
  if (!text) throw new Error('Paste the address your browser ended on, or the code it showed.');
  if (URL_SCHEME.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { throw new Error('That address is not a valid URL.'); }
    const urlState = url.searchParams.get('state');
    if (urlState && urlState !== activeState) throw new Error(MISMATCH);
    if (!url.searchParams.get('code') && !url.searchParams.get('error')) throw new Error('That address has no sign-in code. Copy it after the browser finishes signing in.');
    return { state: activeState, redirectUrl: text };
  }
  const separator = text.indexOf(CODE_STATE_SEPARATOR);
  const code = (separator < 0 ? text : text.slice(0, separator)).trim();
  const codeState = separator < 0 ? '' : text.slice(separator + 1).trim();
  if (codeState && codeState !== activeState) throw new Error(MISMATCH);
  if (!code) throw new Error('That has no sign-in code.');
  return { state: activeState, code };
}

/** JSON body for `POST /oauth/callback`, without empty fields. */
export function oauthCallbackBody(input: OAuthCallbackInput): Record<string, string> {
  const fields: [string, string | undefined][] = [['state', input.state], ['provider', input.provider], ['redirect_url', input.redirectUrl], ['code', input.code]];
  return Object.fromEntries(fields.filter((f): f is [string, string] => !!f[1]));
}
