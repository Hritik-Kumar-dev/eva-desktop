import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (!('id' in request)) return;
  let result = {};
  if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'eva-test', version: '1' } };
  if (request.method === 'tools/list') result = { tools: [{ name: 'echo', description: 'Echo a value', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }, annotations: { readOnlyHint: true } }] };
  if (request.method === 'tools/call') result = { content: [{ type: 'text', text: `echo:${request.params.arguments.value}:${Boolean(process.env.EVA_MCP_TEST_KEY)}` }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
});
