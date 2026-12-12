import fs from 'node:fs';

const log = process.argv[2];
const mode = process.argv[3] ?? '';
let buffer = Buffer.alloc(0);
const documents = new Map();
const record = (message) => { if (log) fs.appendFileSync(log, JSON.stringify(message) + '\n'); };
record({ event: 'start', pid: process.pid, cwd: process.cwd() });
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  const frame = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  // Every response exercises split headers and split bodies in the real stdio client.
  process.stdout.write(frame.subarray(0, 9));
  process.stdout.write(frame.subarray(9, 27));
  process.stdout.write(frame.subarray(27));
}
const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } };
function receive(m) {
  record(m);
  const reply = (result) => send({ id: m.id, result });
  if (m.method === 'initialize') {
    if (mode === 'hang-init') return;
    return reply({ capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true, referencesProvider: true, documentSymbolProvider: true, workspaceSymbolProvider: true } });
  }
  if (m.method === 'shutdown') { if (mode !== 'hang-close') reply(null); return; }
  if (m.method === 'exit') process.exit(0);
  if (m.method === 'textDocument/didOpen' || m.method === 'textDocument/didChange') {
    const doc = m.params.textDocument;
    const text = doc.text ?? m.params.contentChanges[0].text;
    documents.set(doc.uri, text);
    if (doc.uri.endsWith('silent.ts')) return;
    send({ method: 'textDocument/publishDiagnostics', params: { uri: doc.uri, version: doc.version - 1, diagnostics: [{ range, message: 'stale diagnostic', severity: 1 }] } });
    setTimeout(() => send({ method: 'textDocument/publishDiagnostics', params: { uri: doc.uri, version: doc.version, diagnostics: text.includes('bad') ? [{ range, message: 'bad symbol', severity: 1 }] : [] } }), 15);
    return;
  }
  const uri = m.params?.textDocument?.uri ?? documents.keys().next().value;
  if (m.method === 'textDocument/definition') return reply([
    { targetUri: uri, targetSelectionRange: range, targetRange: range },
    { uri: 'file:///outside-the-workspace/private.ts', range },
  ]);
  if (m.method === 'textDocument/references') return reply([{ uri, range }]);
  if (m.method === 'textDocument/hover') {
    if (mode === 'timeout') return;
    if (mode === 'crash') process.exit(2);
    if (mode === 'request-edit') send({ id: 'server-edit', method: 'workspace/applyEdit', params: { edit: { changes: { [uri]: [{ range, newText: 'MUTATED' }] } } } });
    return reply({ contents: { kind: 'plaintext', value: `position ${m.params.position.line}:${m.params.position.character}\n${documents.get(uri)}` }, range });
  }
  if (m.method === 'textDocument/documentSymbol') return reply([{ name: 'value', range, selectionRange: range, kind: 13, children: [{ name: 'child', range, kind: 13 }] }]);
  if (m.method === 'workspace/symbol') return reply([{ name: m.params.query || 'value', kind: 13, location: { uri: uri ?? new URL('file://' + process.cwd() + '/a.ts').href, range } }]);
}
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const end = buffer.indexOf('\r\n\r\n');
    if (end < 0) return;
    const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const body = buffer.subarray(end + 4, end + 4 + length);
    buffer = buffer.subarray(end + 4 + length);
    receive(JSON.parse(body.toString()));
  }
});
