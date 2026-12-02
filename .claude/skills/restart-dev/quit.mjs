// Asks the running dev app to quit through its own quit path (window.api.quit), over the debugging port the link sets.
const DEBUG_PORT = 9333;
const REPLY_TIMEOUT_MS = 3000;

const targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json()).catch(() => null);
const page = targets?.find((t) => t.type === 'page' && new URL(t.url).pathname.endsWith('/index.html'));
if (!page) {
  console.error(`No main window on debugging port ${DEBUG_PORT}; restart-dev.ps1 force-stops the app after its grace period.`);
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'window.api.quit(), "quit sent"' } }));
const reply = await new Promise((resolve) => {
  ws.onmessage = (e) => resolve(JSON.parse(e.data));
  setTimeout(() => resolve(null), REPLY_TIMEOUT_MS);
});
ws.close();
const value = reply?.result?.result?.value;
console.log(value ?? `No reply: ${JSON.stringify(reply?.result ?? reply)}`);
process.exit(value ? 0 : 1);
