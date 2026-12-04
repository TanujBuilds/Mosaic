import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ElicitRequestSchema,
  LATEST_PROTOCOL_VERSION as SDK_LATEST,
  SUPPORTED_PROTOCOL_VERSIONS as SDK_SUPPORTED,
} from '@modelcontextprotocol/sdk/types.js';
import {
  ErrorCode,
  LATEST_PROTOCOL_VERSION,
  MAX_BUFFER_BYTES,
  SUPPORTED_PROTOCOL_VERSIONS,
  elicitResult,
} from '../src/harness/mcp-protocol.mjs';

const protocol = new URL('../src/harness/mcp-protocol.mjs', import.meta.url).href;
const repo = fileURLToPath(new URL('..', import.meta.url));

// A small server on the in-house layer. Tools report aborts on stderr, because
// a cancelled call sends no reply.
const fixture = `
import {McpStdioServer, elicitResult} from ${JSON.stringify(protocol)};
const server = new McpStdioServer({name: 'protocol-fixture', version: '1.2.3'}, {
  capabilities: {tools: {}},
  instructions: 'Fixture instructions.',
  requestTimeoutMs: Number(process.env.FIXTURE_TIMEOUT_MS || 60000),
});
const text = value => ({content: [{type: 'text', text: JSON.stringify(value)}]});
const tools = [
  {name: 'echo', inputSchema: {type: 'object', properties: {}, additionalProperties: true}},
  {name: 'wait', inputSchema: {type: 'object', properties: {ms: {type: 'number'}}}},
  {name: 'ask', inputSchema: {type: 'object', properties: {timeout: {type: 'number'}}}},
  {name: 'fail', inputSchema: {type: 'object'}},
];
server.setRequestHandler('tools/list', async () => ({tools}));
server.setRequestHandler('tools/call', async ({params}, extra) => {
  const args = params.arguments ?? {};
  // A cancellation in the same chunk as the call can abort before the handler starts.
  const onAbort = callback => extra.signal.aborted ? callback() : extra.signal.addEventListener('abort', callback);
  onAbort(() => console.error('aborted ' + params.name + ' ' + extra.signal.reason));
  if (params.name === 'echo')
    return text({args, client: server.getClientVersion(), capabilities: server.getClientCapabilities()});
  if (params.name === 'wait')
    return new Promise(resolve => {
      if (args.ms !== undefined) setTimeout(() => resolve(text({waited: args.ms})), args.ms);
      onAbort(() => resolve(text({aborted: true})));
    });
  if (params.name === 'fail') throw Error('tool handler broke');
  try {
    const answer = await extra.sendRequest(
      {method: 'elicitation/create', params: {message: 'Proceed?', requestedSchema: {type: 'object', properties: {ok: {type: 'boolean'}}}}},
      elicitResult,
      {signal: extra.signal, ...(args.timeout ? {timeout: args.timeout} : {})},
    );
    return text({answer});
  } catch (error) {
    return {isError: true, ...text({code: error.code ?? null, message: error.message})};
  }
});
await server.connect();
`;

function start(env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', fixture], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {...process.env, ...env},
  });
  const lines = [],
    waiters = [];
  let out = '',
    err = '';
  child.stdout.on('data', chunk => {
    out += chunk;
    let index;
    while ((index = out.indexOf('\n')) !== -1) {
      const line = out.slice(0, index);
      out = out.slice(index + 1);
      lines.push(JSON.parse(line));
      for (const waiter of [...waiters]) waiter();
    }
  });
  child.stderr.on('data', chunk => {
    err += chunk;
    for (const waiter of [...waiters]) waiter();
  });
  const until = (check, label) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Timed out waiting for ' + label)), 10000);
      const waiter = () => {
        const found = check();
        if (found === undefined) return;
        clearTimeout(timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        resolve(found);
      };
      waiters.push(waiter);
      waiter();
    });
  const server = {
    child,
    lines,
    stderr: () => err,
    write: raw => child.stdin.write(raw),
    send: message =>
      child.stdin.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n'),
    // Takes the first unread line that matches, so tests see replies once.
    next: (match, label = 'a message') =>
      until(() => {
        const at = lines.findIndex(match);
        return at === -1 ? undefined : lines.splice(at, 1)[0];
      }, label),
    reply: id => server.next(m => m.id === id && ('result' in m || 'error' in m), 'reply ' + id),
    stderrMatch: pattern => until(() => (pattern.test(err) ? err : undefined), String(pattern)),
    async request(id, method, params) {
      server.send({jsonrpc: '2.0', id, method, ...(params && {params})});
      return server.reply(id);
    },
    async initialize(capabilities = {}, protocolVersion = LATEST_PROTOCOL_VERSION) {
      const reply = await server.request(0, 'initialize', {
        protocolVersion,
        capabilities,
        clientInfo: {name: 'raw-client', version: '9'},
      });
      server.send({jsonrpc: '2.0', method: 'notifications/initialized'});
      return reply;
    },
  };
  return server;
}

function stop(t, server) {
  t.after(() => {
    if (server.child.exitCode === null) server.child.kill();
  });
}

test('protocol constants follow the pinned SDK', () => {
  assert.equal(LATEST_PROTOCOL_VERSION, SDK_LATEST);
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, SDK_SUPPORTED);
});

test('initialize negotiates the version like the SDK and records the client', async t => {
  const server = start();
  stop(t, server);
  for (const [id, requested, expected] of [
    [1, LATEST_PROTOCOL_VERSION, LATEST_PROTOCOL_VERSION],
    [2, '2024-11-05', '2024-11-05'],
    [3, '2024-10-07', '2024-10-07'],
    [4, '1999-01-01', LATEST_PROTOCOL_VERSION],
  ]) {
    const reply = await server.request(id, 'initialize', {
      protocolVersion: requested,
      capabilities: {elicitation: {}, roots: {listChanged: true}, vendorOnly: {}},
      clientInfo: {name: 'raw-client', version: '9', extra: 'dropped'},
    });
    assert.deepEqual(reply, {
      result: {
        protocolVersion: expected,
        capabilities: {tools: {}},
        serverInfo: {name: 'protocol-fixture', version: '1.2.3'},
        instructions: 'Fixture instructions.',
      },
      jsonrpc: '2.0',
      id,
    });
  }
  const echo = await server.request(5, 'tools/call', {name: 'echo', arguments: {a: 1}});
  assert.deepEqual(JSON.parse(echo.result.content[0].text), {
    args: {a: 1},
    client: {name: 'raw-client', version: '9'},
    // An empty elicitation object means form support; unknown keys are dropped.
    capabilities: {elicitation: {form: {}}, roots: {listChanged: true}},
  });
});

test('ping, tools/list and tool errors use the SDK envelopes', async t => {
  const server = start();
  stop(t, server);
  // The SDK does not require initialize first, so neither does this layer.
  assert.deepEqual(await server.request(1, 'ping'), {result: {}, jsonrpc: '2.0', id: 1});
  assert.deepEqual(await server.request('p', 'ping', {}), {result: {}, jsonrpc: '2.0', id: 'p'});
  await server.initialize();
  const list = await server.request(2, 'tools/list');
  assert.deepEqual(
    list.result.tools.map(tool => tool.name),
    ['echo', 'wait', 'ask', 'fail'],
  );
  assert.deepEqual(await server.request(3, 'tools/call', {name: 'fail', arguments: {}}), {
    jsonrpc: '2.0',
    id: 3,
    error: {code: ErrorCode.InternalError, message: 'tool handler broke'},
  });
});

test('standard JSON-RPC error codes', async t => {
  const server = start();
  stop(t, server);
  await server.initialize();
  const expectError = async (raw, id, code) => {
    server.send(raw);
    const reply = await server.next(m => 'error' in m && m.id === id, 'error ' + code);
    assert.equal(reply.error.code, code, raw);
    assert.equal('id' in reply, id !== undefined);
    return reply;
  };
  await expectError('{"jsonrpc":"2.0","id":1,"method":', undefined, ErrorCode.ParseError);
  await expectError('not json', undefined, ErrorCode.ParseError);
  await expectError('[{"jsonrpc":"2.0","id":2,"method":"ping"}]', undefined, ErrorCode.InvalidRequest);
  await expectError('{"jsonrpc":"1.0","id":3,"method":"ping"}', 3, ErrorCode.InvalidRequest);
  await expectError('{"jsonrpc":"2.0","id":4,"method":"ping","extra":true}', 4, ErrorCode.InvalidRequest);
  await expectError('{"jsonrpc":"2.0","id":5,"method":"ping","params":[1]}', 5, ErrorCode.InvalidRequest);
  await expectError('{"jsonrpc":"2.0","id":1.5,"method":"ping"}', undefined, ErrorCode.InvalidRequest);
  await expectError('{"jsonrpc":"2.0","id":null,"method":"ping"}', undefined, ErrorCode.InvalidRequest);
  const missing = await expectError('{"jsonrpc":"2.0","id":6,"method":"resources/list"}', 6, -32601);
  assert.equal(missing.error.message, 'Method not found');
  for (const [id, params] of [
    [7, undefined],
    [8, {}],
    [9, {name: 'echo', arguments: [1]}],
    [10, {name: 7}],
  ])
    await expectError(
      JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', ...(params && {params})}),
      id,
      ErrorCode.InvalidParams,
    );
  await expectError(
    '{"jsonrpc":"2.0","id":11,"method":"initialize","params":{"protocolVersion":1}}',
    11,
    ErrorCode.InvalidParams,
  );
  await expectError(
    '{"jsonrpc":"2.0","id":12,"method":"tools/list","params":{"cursor":5}}',
    12,
    ErrorCode.InvalidParams,
  );
  await expectError(
    '{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"echo","task":{}}}',
    13,
    ErrorCode.InternalError,
  );
  // Unknown notifications, stray responses and blank lines get no reply.
  server.send('{"jsonrpc":"2.0","method":"notifications/unknown","params":{"x":1}}');
  server.send('{"jsonrpc":"2.0","id":99,"result":{}}');
  server.send('{"jsonrpc":"2.0","id":98,"error":{"code":1}}');
  server.send('');
  server.send('   ');
  assert.deepEqual(await server.request(14, 'ping'), {result: {}, jsonrpc: '2.0', id: 14});
  assert.equal(server.lines.length, 0);
});

test('messages without an id never get a reply', async t => {
  const server = start();
  stop(t, server);
  await server.initialize();
  for (const raw of [
    '{"jsonrpc":"2.0","method":"ping","params":[1]}',
    '{"jsonrpc":"2.0","method":"tools/call","params":{"name":7}}',
    '{"jsonrpc":"2.0","method":"nope","extra":true}',
    '{"jsonrpc":"1.0","method":"ping"}',
    '{"jsonrpc":"2.0","error":{"code":-32600,"message":"bad"}}',
    '{"jsonrpc":"2.0","error":{"code":"x"}}',
    '{"jsonrpc":"2.0","result":{}}',
  ])
    server.send(raw);
  assert.deepEqual(await server.request(1, 'ping'), {result: {}, jsonrpc: '2.0', id: 1});
  assert.equal(server.lines.length, 0);
});

test('a line over the limit closes the connection without answering, even with its newline', async t => {
  const server = start();
  stop(t, server);
  await server.initialize();
  const big = Buffer.alloc(MAX_BUFFER_BYTES + 1, 'a');
  server.write(Buffer.concat([big, Buffer.from('\n{"jsonrpc":"2.0","id":5,"method":"ping"}\n')]));
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(server.lines.length, 0);
  // A line of exactly the limit is still read.
  const ok = start();
  stop(t, ok);
  await ok.initialize();
  const prefix = '{"jsonrpc":"2.0","method":"notifications/x","params":{"pad":"';
  const suffix = '"}}';
  ok.write(prefix + 'a'.repeat(MAX_BUFFER_BYTES - prefix.length - suffix.length) + suffix + '\n');
  assert.deepEqual(await ok.request(2, 'ping'), {result: {}, jsonrpc: '2.0', id: 2});
});

test('writers blocked by a full output share one drain listener', async () => {
  const {EventEmitter} = await import('node:events');
  const {McpStdioServer} = await import('../src/harness/mcp-protocol.mjs');
  const output = Object.assign(new EventEmitter(), {writes: 0, full: true});
  output.write = () => (output.writes++, !output.full);
  const server = new McpStdioServer({name: 'drain', version: '1'});
  await server.connect({input: Object.assign(new EventEmitter(), {pause() {}}), output});
  let settled = 0;
  const writers = [1, 2, 3].map(n =>
    server.notification({method: 'notifications/n' + n}).then(() => settled++),
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(output.writes, 3);
  assert.equal(output.listenerCount('drain'), 1);
  assert.equal(settled, 0);
  output.full = false;
  output.emit('drain');
  await Promise.all(writers);
  assert.equal(output.listenerCount('drain'), 0);
  assert.equal(output.listenerCount('close'), 0);
  await server.notification({method: 'notifications/after'});
  await server.close();
});

test('lines split across chunks, CRLF endings and multibyte text are framed correctly', async t => {
  const server = start();
  stop(t, server);
  await server.initialize();
  const message = Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {name: 'echo', arguments: {s: 'é✓🙂'}},
    }) + '\r\n',
  );
  const emoji = message.indexOf(Buffer.from('🙂'));
  server.write(message.subarray(0, emoji + 2));
  await new Promise(resolve => setTimeout(resolve, 50));
  server.write(
    Buffer.concat([message.subarray(emoji + 2), Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\n')]),
  );
  const echo = await server.reply(1);
  assert.equal(JSON.parse(echo.result.content[0].text).args.s, 'é✓🙂');
  assert.deepEqual(await server.reply(2), {result: {}, jsonrpc: '2.0', id: 2});
});

test('interleaved requests are answered as each finishes', async t => {
  const server = start();
  stop(t, server);
  await server.initialize();
  const order = [];
  const watch = id => server.reply(id).then(reply => (order.push(id), reply));
  server.send({
    jsonrpc: '2.0',
    id: 'slow',
    method: 'tools/call',
    params: {name: 'wait', arguments: {ms: 400}},
  });
  server.send({
    jsonrpc: '2.0',
    id: 'fast',
    method: 'tools/call',
    params: {name: 'wait', arguments: {ms: 20}},
  });
  server.send({jsonrpc: '2.0', id: 'ping', method: 'ping'});
  const [slow, fast] = await Promise.all([watch('slow'), watch('fast'), watch('ping')]);
  assert.deepEqual(order, ['ping', 'fast', 'slow']);
  assert.deepEqual(JSON.parse(slow.result.content[0].text), {waited: 400});
  assert.deepEqual(JSON.parse(fast.result.content[0].text), {waited: 20});
});

test('notifications/cancelled aborts the matching call through its AbortSignal', async t => {
  const server = start();
  stop(t, server);
  await server.initialize();
  server.send({jsonrpc: '2.0', id: 7, method: 'tools/call', params: {name: 'wait', arguments: {}}});
  server.send({jsonrpc: '2.0', id: 8, method: 'tools/call', params: {name: 'wait', arguments: {ms: 200}}});
  // A cancellation for another id, or with a bad shape, changes nothing.
  server.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 70}});
  server.send({jsonrpc: '2.0', method: 'notifications/cancelled'});
  server.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: {requestId: 7, reason: 'owner stopped'},
  });
  await server.stderrMatch(/aborted wait owner stopped/);
  assert.deepEqual(JSON.parse((await server.reply(8)).result.content[0].text), {waited: 200});
  await new Promise(resolve => setTimeout(resolve, 100));
  // The cancelled call is never answered, matching the SDK.
  assert.ok(!server.lines.some(m => m.id === 7));
});

test('elicitation round trip uses ids from 0, matches responses and reports errors', async t => {
  const server = start();
  stop(t, server);
  await server.initialize({elicitation: {form: {}}});
  const ask = async (id, respond) => {
    server.send({jsonrpc: '2.0', id, method: 'tools/call', params: {name: 'ask', arguments: {}}});
    const outgoing = await server.next(m => m.method === 'elicitation/create', 'elicitation');
    assert.deepEqual(Object.keys(outgoing), ['method', 'params', 'jsonrpc', 'id']);
    assert.equal(outgoing.params.message, 'Proceed?');
    server.send(respond(outgoing.id));
    const reply = await server.reply(id);
    return {outgoing, reply, value: JSON.parse(reply.result.content[0].text)};
  };
  const accepted = await ask('a', id => ({
    jsonrpc: '2.0',
    id,
    result: {action: 'accept', content: {ok: true}},
  }));
  assert.equal(accepted.outgoing.id, 0);
  assert.deepEqual(accepted.value, {answer: {action: 'accept', content: {ok: true}}});
  const declined = await ask('b', id => ({
    jsonrpc: '2.0',
    id,
    result: {action: 'decline', content: null},
  }));
  assert.equal(declined.outgoing.id, 1);
  assert.deepEqual(declined.value, {answer: {action: 'decline'}});
  const refused = await ask('c', id => ({
    jsonrpc: '2.0',
    id,
    error: {code: -32601, message: 'Method not found'},
  }));
  assert.equal(refused.outgoing.id, 2);
  assert.equal(refused.reply.result.isError, true);
  assert.deepEqual(refused.value, {code: -32601, message: 'MCP error -32601: Method not found'});
  const invalid = await ask('d', id => ({jsonrpc: '2.0', id, result: {action: 'maybe'}}));
  assert.equal(invalid.reply.result.isError, true);
  assert.equal(invalid.value.code, null);
  assert.match(invalid.value.message, /Invalid elicitation result/);
});

test('an elicitation reply must carry the exact request id', async t => {
  const server = start();
  stop(t, server);
  await server.initialize({elicitation: {form: {}}});
  server.send({jsonrpc: '2.0', id: 'a', method: 'tools/call', params: {name: 'ask', arguments: {}}});
  const outgoing = await server.next(m => m.method === 'elicitation/create', 'elicitation');
  assert.equal(outgoing.id, 0);
  const answer = {action: 'accept', content: {ok: true}};
  for (const id of ['0', '00', ' 0', 0.5, true])
    server.send({jsonrpc: '2.0', id, result: answer});
  // None of them settles the request; the call stays unanswered.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(server.lines.length, 0);
  server.send({jsonrpc: '2.0', id: 0, result: answer});
  const reply = await server.reply('a');
  assert.deepEqual(JSON.parse(reply.result.content[0].text), {answer});
});

test('an unanswered elicitation times out with -32001 and a cancellation notice', async t => {
  const server = start();
  stop(t, server);
  await server.initialize({elicitation: {}});
  server.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {name: 'ask', arguments: {timeout: 150}},
  });
  const outgoing = await server.next(m => m.method === 'elicitation/create', 'elicitation');
  const notice = await server.next(m => m.method === 'notifications/cancelled', 'cancellation');
  assert.deepEqual(notice, {
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: {requestId: outgoing.id, reason: 'McpError: MCP error -32001: Request timed out'},
  });
  const reply = await server.reply(1);
  assert.deepEqual(JSON.parse(reply.result.content[0].text), {
    code: ErrorCode.RequestTimeout,
    message: 'MCP error -32001: Request timed out',
  });
  // A late answer is ignored.
  server.send({jsonrpc: '2.0', id: outgoing.id, result: {action: 'accept', content: {ok: true}}});
  assert.deepEqual(await server.request(2, 'ping'), {result: {}, jsonrpc: '2.0', id: 2});
});

test('the default elicitation timeout applies when the caller sets none', async t => {
  const server = start({FIXTURE_TIMEOUT_MS: '120'});
  stop(t, server);
  await server.initialize({elicitation: {}});
  server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'ask', arguments: {}}});
  const reply = await server.reply(1);
  assert.equal(JSON.parse(reply.result.content[0].text).code, ErrorCode.RequestTimeout);
});

test('cancelling a call also cancels its open elicitation', async t => {
  const server = start();
  stop(t, server);
  await server.initialize({elicitation: {}});
  server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'ask', arguments: {}}});
  const outgoing = await server.next(m => m.method === 'elicitation/create', 'elicitation');
  server.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: {requestId: 1, reason: 'closed chat'},
  });
  const notice = await server.next(m => m.method === 'notifications/cancelled', 'cancellation');
  assert.deepEqual(notice.params, {requestId: outgoing.id, reason: 'closed chat'});
  await server.stderrMatch(/aborted ask closed chat/);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(!server.lines.some(m => m.id === 1));
});

test('when stdin ends, waiting requests fail, running calls still answer and the process exits', async t => {
  const server = start();
  stop(t, server);
  await server.initialize({elicitation: {}});
  server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'ask', arguments: {}}});
  server.send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'wait', arguments: {ms: 150}}});
  await server.next(m => m.method === 'elicitation/create', 'elicitation');
  const exited = once(server.child, 'exit');
  server.child.stdin.end();
  assert.deepEqual(JSON.parse((await server.reply(1)).result.content[0].text), {
    code: ErrorCode.ConnectionClosed,
    message: 'MCP error -32000: Connection closed',
  });
  assert.deepEqual(JSON.parse((await server.reply(2)).result.content[0].text), {waited: 150});
  assert.deepEqual(await exited, [0, null]);
  assert.equal(server.stderr(), '');
});

test('an unterminated line over 10 MiB closes the connection like the SDK', async t => {
  const server = start();
  stop(t, server);
  await server.initialize();
  // Like the SDK, the server stops reading; it stays up while the client holds the pipe.
  server.write(Buffer.alloc(MAX_BUFFER_BYTES + 1, 'a'));
  server.write('\n{"jsonrpc":"2.0","id":5,"method":"ping"}\n');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(server.lines.length, 0);
  assert.equal(server.child.exitCode, null);
});

test('elicitResult accepts what the SDK schema accepts', () => {
  assert.deepEqual(elicitResult({action: 'cancel'}), {action: 'cancel'});
  assert.deepEqual(elicitResult({action: 'accept', content: {a: 'x', b: 2, c: false, d: ['y']}, _meta: {}}), {
    action: 'accept',
    _meta: {},
    content: {a: 'x', b: 2, c: false, d: ['y']},
  });
  for (const bad of [
    null,
    {},
    {action: 'ok'},
    {action: 'accept', content: []},
    {action: 'accept', content: {a: {}}},
  ])
    assert.throws(() => elicitResult(bad), /Invalid elicitation result/);
});

test('the real SDK client works against the in-house server', async t => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--input-type=module', '-e', fixture],
    stderr: 'pipe',
  });
  let stderr = '';
  const client = new Client({name: 'sdk-conformance', version: '2.0.0'}, {capabilities: {elicitation: {}}});
  client.setRequestHandler(ElicitRequestSchema, ({params}) => {
    assert.equal(params.message, 'Proceed?');
    return {action: 'accept', content: {ok: true}};
  });
  t.after(() => client.close());
  await client.connect(transport);
  transport.stderr.on('data', chunk => (stderr += chunk));
  assert.deepEqual(client.getServerVersion(), {name: 'protocol-fixture', version: '1.2.3'});
  assert.deepEqual(client.getServerCapabilities(), {tools: {}});
  assert.equal(client.getInstructions(), 'Fixture instructions.');
  await client.ping();
  assert.deepEqual(
    (await client.listTools()).tools.map(tool => tool.name),
    ['echo', 'wait', 'ask', 'fail'],
  );
  const echo = JSON.parse((await client.callTool({name: 'echo', arguments: {x: 1}})).content[0].text);
  assert.deepEqual(echo.client, {name: 'sdk-conformance', version: '2.0.0'});
  assert.deepEqual(echo.capabilities, {elicitation: {form: {}}});
  const asked = JSON.parse((await client.callTool({name: 'ask', arguments: {}})).content[0].text);
  assert.deepEqual(asked, {answer: {action: 'accept', content: {ok: true}}});
  await assert.rejects(client.callTool({name: 'fail', arguments: {}}), /tool handler broke/);
  const stop = new AbortController();
  const waiting = client.callTool({name: 'wait', arguments: {}}, undefined, {signal: stop.signal});
  setTimeout(() => stop.abort('sdk client gave up'), 50);
  await assert.rejects(waiting, /sdk client gave up/);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.match(stderr, /aborted wait sdk client gave up/);
});

test('valid traffic is byte-identical to the SDK server it replaced', async () => {
  // The SDK is a development dependency; this runs Mosaic's registry tool on
  // the SDK's own Server and on the in-house layer and compares raw output.
  const reference = `
    import {Server} from '@modelcontextprotocol/sdk/server/index.js';
    import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
    import {CallToolRequestSchema, ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
    import {registryTool} from './src/harness/mcp.mjs';
    import {Registry} from './src/harness/contracts.mjs';
    const server = new Server({name: 'frontier-harness', version: '0.1.0'}, {capabilities: {tools: {}}});
    server.setRequestHandler(ListToolsRequestSchema, async () => ({tools: [registryTool]}));
    server.setRequestHandler(CallToolRequestSchema, async request =>
      request.params.name === 'registry_list'
        ? {content: [{type: 'text', text: JSON.stringify(new Registry().snapshot())}]}
        : {isError: true, content: [{type: 'text', text: JSON.stringify({error: 'Unknown harness tool'})}]});
    await server.connect(new StdioServerTransport());`;
  const transcript =
    [
      {
        id: 0,
        method: 'initialize',
        params: {protocolVersion: '2099-01-01', capabilities: {}, clientInfo: {name: 'x', version: '1'}},
      },
      {method: 'notifications/initialized'},
      {
        id: 1,
        method: 'initialize',
        params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'x', version: '1'}},
      },
      {id: 2, method: 'ping'},
      {id: 3, method: 'tools/list'},
      {id: 4, method: 'tools/call', params: {name: 'registry_list', arguments: {}}},
      {id: 5, method: 'tools/call', params: {name: 'registry_list'}},
      {id: 6, method: 'tools/call', params: {name: 'missing', arguments: {}}},
      {id: 7, method: 'prompts/list'},
      {method: 'notifications/cancelled', params: {requestId: 100}},
      {id: 'last', method: 'ping'},
    ]
      .map(message => JSON.stringify({jsonrpc: '2.0', ...message}))
      .join('\n') + '\n';
  const run = async args => {
    const child = spawn(process.execPath, args, {cwd: repo, stdio: ['pipe', 'pipe', 'inherit']});
    let out = '';
    child.stdout.on('data', chunk => (out += chunk));
    child.stdin.end(transcript);
    await once(child, 'exit');
    return out.trim().split('\n').sort();
  };
  const [sdk, ours] = await Promise.all([
    run(['--input-type=module', '-e', reference]),
    run([fileURLToPath(new URL('../src/harness/mcp.mjs', import.meta.url)), '--registry-only']),
  ]);
  assert.equal(sdk.length, 9);
  assert.deepEqual(ours, sdk);
});
