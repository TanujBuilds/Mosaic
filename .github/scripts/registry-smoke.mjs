// A scripted host connection for installer CI. Exercise the shipped stdio
// bridge without signing in to an external coding app or requesting inference.
// It speaks newline-delimited JSON-RPC itself: since R46 installed versions ship
// no MCP SDK, and this job has no development node_modules.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';

const bridge = spawn(path.join(os.homedir(), '.local/bin/mosaic'), ['mcp'], {
  env: {HOME: os.homedir(), PATH: '/usr/bin:/bin'},
  stdio: ['pipe', 'pipe', 'inherit'],
});
const exited = once(bridge, 'exit');
const waiting = new Map();
createInterface({input: bridge.stdout}).on('line', line => {
  const message = JSON.parse(line);
  if ('id' in message) waiting.get(message.id)?.(message);
});
let nextId = 0;
const send = message => bridge.stdin.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n');
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(method + ' timed out')), 60000);
    waiting.set(id, reply => {
      clearTimeout(timer);
      waiting.delete(id);
      if (reply.error) reject(Error(method + ': ' + reply.error.message));
      else resolve(reply.result);
    });
    send({id, method, params});
  });
}
try {
  const ready = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: {name: 'installer-smoke', version: '1.0'},
  });
  assert.equal(ready.serverInfo?.name, 'mosaic-beta');
  send({method: 'notifications/initialized'});
  const {tools} = await request('tools/list', {});
  assert.ok(tools.some(tool => tool.name === 'registry_list'));
  const reply = await request('tools/call', {name: 'registry_list', arguments: {}});
  assert.ok(!reply.isError && reply.content?.length, 'registry_list must return a successful tool result');
} finally {
  // Close like the SDK client: end stdin, then SIGTERM and SIGKILL if the bridge lingers.
  bridge.stdin.end();
  const timers = [
    setTimeout(() => bridge.kill('SIGTERM'), 2000),
    setTimeout(() => bridge.kill('SIGKILL'), 4000),
  ];
  await exited;
  timers.forEach(clearTimeout);
}
