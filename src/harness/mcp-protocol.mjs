// @ts-check
// A small stdio MCP server: newline-delimited JSON-RPC 2.0 on stdin/stdout.
// It replaces the server half of @modelcontextprotocol/sdk 1.32.2 for what
// Mosaic uses: initialize, ping, tools/list, tools/call, client cancellation
// and server-to-client requests such as elicitation/create. Wire details
// (version negotiation, envelope key order, accepted message shapes, request
// ids from 0, the 60-second request timeout and its cancellation notice)
// follow that SDK release. Differences are listed in docs/ARCHITECTURE.md.

export const LATEST_PROTOCOL_VERSION = '2025-11-25';
export const SUPPORTED_PROTOCOL_VERSIONS = [
  LATEST_PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
];
export const DEFAULT_REQUEST_TIMEOUT_MSEC = 60000;
export const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
export const ErrorCode = Object.freeze({
  ConnectionClosed: -32000,
  RequestTimeout: -32001,
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  UrlElicitationRequired: -32042,
});

// Same message format as the SDK's McpError, which callers surface to users.
export class McpError extends Error {
  constructor(code, message, data) {
    super(`MCP error ${code}: ${message}`);
    this.code = code;
    this.data = data;
    this.name = 'McpError';
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' || Number.isSafeInteger(value);
const onlyKeys = (message, allowed) => Object.keys(message).every(key => allowed.includes(key));
const rpcError = (code, message) => Object.assign(new Error(message), {code});
const invalidParams = message => rpcError(ErrorCode.InvalidParams, 'Invalid params: ' + message);

function validParams(params) {
  if (params === undefined) return true;
  if (!isObject(params)) return false;
  const meta = params._meta;
  if (meta === undefined) return true;
  const related = meta?.['io.modelcontextprotocol/related-task'];
  return (
    isObject(meta) &&
    (meta.progressToken === undefined || isId(meta.progressToken)) &&
    (related === undefined || (isObject(related) && typeof related.taskId === 'string'))
  );
}

// The SDK's JSONRPCMessageSchema: strict envelopes, tried in this order.
function classify(message) {
  if (!isObject(message) || message.jsonrpc !== '2.0') return null;
  if (typeof message.method === 'string' && validParams(message.params)) {
    if (isId(message.id) && onlyKeys(message, ['jsonrpc', 'id', 'method', 'params'])) return 'request';
    if (!('id' in message) && onlyKeys(message, ['jsonrpc', 'method', 'params'])) return 'notification';
  }
  if (isId(message.id) && isObject(message.result) && onlyKeys(message, ['jsonrpc', 'id', 'result']))
    return 'result';
  const error = message.error;
  if (
    (!('id' in message) || isId(message.id)) &&
    isObject(error) &&
    Number.isSafeInteger(error.code) &&
    typeof error.message === 'string' &&
    onlyKeys(message, ['jsonrpc', 'id', 'error'])
  )
    return 'error';
  return null;
}

const capabilityKeys = ['experimental', 'sampling', 'elicitation', 'roots', 'tasks', 'extensions'];
const clientInfoKeys = ['name', 'title', 'icons', 'version', 'websiteUrl', 'description'];
const pick = (value, keys) =>
  Object.fromEntries(keys.filter(k => value[k] !== undefined).map(k => [k, value[k]]));

// Per-method params checks, matching the SDK request schemas Mosaic relies on.
const validators = {
  initialize(params) {
    if (!isObject(params)) throw invalidParams('initialize requires params');
    if (typeof params.protocolVersion !== 'string') throw invalidParams('protocolVersion must be a string');
    const {capabilities, clientInfo} = params;
    if (!isObject(capabilities) || capabilityKeys.some(k => k in capabilities && !isObject(capabilities[k])))
      throw invalidParams('capabilities must be an object of objects');
    if (
      !isObject(clientInfo) ||
      typeof clientInfo.name !== 'string' ||
      typeof clientInfo.version !== 'string'
    )
      throw invalidParams('clientInfo needs a string name and version');
  },
  'tools/list'(params) {
    if (params?.cursor !== undefined && typeof params.cursor !== 'string')
      throw invalidParams('cursor must be a string');
  },
  'tools/call'(params) {
    // The server declares no task support, so task-augmented calls are refused.
    if (isObject(params?.task))
      throw rpcError(
        ErrorCode.InternalError,
        'Server does not support task creation (required for tools/call)',
      );
    if (!isObject(params)) throw invalidParams('tools/call requires params');
    if (typeof params.name !== 'string') throw invalidParams('name must be a string');
    if (params.arguments !== undefined && !isObject(params.arguments))
      throw invalidParams('arguments must be an object');
  },
};

// tools/call results are checked and key-ordered like the SDK's CallToolResultSchema.
function toolResult(result) {
  const content = result?.content ?? [];
  if (
    !isObject(result) ||
    !Array.isArray(content) ||
    !content.every(
      i => isObject(i) && typeof i.type === 'string' && (i.type !== 'text' || typeof i.text === 'string'),
    ) ||
    (result.isError !== undefined && typeof result.isError !== 'boolean') ||
    (result.structuredContent !== undefined && !isObject(result.structuredContent))
  )
    throw rpcError(ErrorCode.InvalidParams, 'Invalid tools/call result');
  const {_meta, structuredContent, isError, ...rest} = result;
  return {
    ...(_meta !== undefined && {_meta}),
    content,
    ...(structuredContent !== undefined && {structuredContent}),
    ...(isError !== undefined && {isError}),
    ...rest,
  };
}

// Validates an elicitation/create answer (the SDK's ElicitResultSchema).
export function elicitResult(value) {
  if (!isObject(value) || !['accept', 'decline', 'cancel'].includes(value.action))
    throw Error('Invalid elicitation result: action must be accept, decline or cancel');
  const {content, ...rest} = value;
  if (content === undefined || content === null) return rest;
  const field = v =>
    ['string', 'number', 'boolean'].includes(typeof v) ||
    (Array.isArray(v) && v.every(s => typeof s === 'string'));
  if (!isObject(content) || !Object.values(content).every(field))
    throw Error(
      'Invalid elicitation result: content values must be strings, numbers, booleans or string lists',
    );
  return {...rest, content};
}

export class McpStdioServer {
  #info;
  #options;
  #handlers = new Map();
  #inflight = new Map(); // client request id -> AbortController
  #pending = new Map(); // our request id -> settle(responseOrError)
  #nextId = 0;
  #chunks = []; // the unterminated end of the input: no newline seen yet
  #chunksLength = 0;
  #drain; // one shared promise while the output is backpressured
  #input;
  #output;
  #inputEnded = false;
  #closed = false;
  #client = {};
  /** @type {((error: Error) => void) | undefined} Like the SDK's Protocol.onerror. */
  onerror;
  /** @type {(() => void) | undefined} Like the SDK's Protocol.onclose. */
  onclose;

  /**
   * @param {{name: string, version: string}} serverInfo
   * @param {{capabilities?: object, instructions?: string, requestTimeoutMs?: number}} [options]
   */
  constructor(serverInfo, {capabilities = {}, instructions, requestTimeoutMs} = {}) {
    this.#info = serverInfo;
    this.#options = {capabilities, instructions, timeout: requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MSEC};
    this.setRequestHandler('ping', () => ({}));
    this.setRequestHandler('initialize', ({params}) => {
      const capabilities = pick(params.capabilities, capabilityKeys);
      // Older clients advertise form elicitation with an empty object.
      if (capabilities.elicitation && !Object.keys(capabilities.elicitation).length)
        capabilities.elicitation = {form: {}};
      this.#client = {capabilities, version: pick(params.clientInfo, clientInfoKeys)};
      const {protocolVersion} = params;
      return {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)
          ? protocolVersion
          : LATEST_PROTOCOL_VERSION,
        capabilities: this.#options.capabilities,
        serverInfo: this.#info,
        ...(this.#options.instructions && {instructions: this.#options.instructions}),
      };
    });
  }

  // Both stay undefined until the client sends initialize.
  getClientCapabilities() {
    return this.#client.capabilities;
  }
  getClientVersion() {
    return this.#client.version;
  }

  // handler(request, extra) with extra = {signal, requestId, _meta, sendRequest}.
  setRequestHandler(method, handler) {
    this.#handlers.set(method, handler);
  }

  async connect({input = process.stdin, output = process.stdout} = {}) {
    if (this.#input) throw Error('Already connected');
    this.#input = input;
    this.#output = output;
    input.on('data', this.#onData);
    input.on('error', this.#onError);
    input.on('end', this.#onEnd);
    output.on('error', this.#onOutputError);
  }

  // Stops reading, aborts in-flight handlers and fails waiting requests.
  async close() {
    if (this.#closed || !this.#input) return;
    this.#closed = true;
    this.#input.off('data', this.#onData);
    this.#input.off('error', this.#onError);
    this.#input.off('end', this.#onEnd);
    if (!this.#input.listenerCount('data')) this.#input.pause();
    this.#chunks = [];
    this.#chunksLength = 0;
    for (const controller of this.#inflight.values()) controller.abort();
    this.#inflight.clear();
    this.#failPending();
    this.onclose?.();
  }

  // Server-to-client request; mirrors the SDK's Protocol.request options
  // ({signal, timeout}) and errors. resultSchema is an optional parse function.
  request(message, resultSchema, options = {}) {
    return new Promise((resolve, reject) => {
      if (!this.#input || this.#closed) return reject(Error('Not connected'));
      if (this.#inputEnded) return reject(new McpError(ErrorCode.ConnectionClosed, 'Connection closed'));
      options.signal?.throwIfAborted();
      const id = this.#nextId++,
        timeout = options.timeout ?? this.#options.timeout;
      let timer;
      const settle = () => {
        clearTimeout(timer);
        this.#pending.delete(id);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const cancel = reason => {
        settle();
        this.#send({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: {requestId: id, reason: String(reason)},
        }).catch(this.#onError);
        reject(reason instanceof McpError ? reason : new McpError(ErrorCode.RequestTimeout, String(reason)));
      };
      const onAbort = () => cancel(options.signal.reason);
      this.#pending.set(id, response => {
        settle();
        if (response instanceof Error) return reject(response);
        try {
          resolve(resultSchema ? resultSchema(response.result) : response.result);
        } catch (error) {
          reject(error);
        }
      });
      options.signal?.addEventListener('abort', onAbort, {once: true});
      timer = setTimeout(
        () => cancel(new McpError(ErrorCode.RequestTimeout, 'Request timed out', {timeout})),
        timeout,
      );
      this.#send({...message, jsonrpc: '2.0', id}).catch(error => {
        settle();
        reject(error);
      });
    });
  }

  async notification(message) {
    await this.#send({...message, jsonrpc: '2.0'});
  }

  #send(message) {
    return new Promise((resolve, reject) => {
      if (this.#closed) return reject(Error('Not connected'));
      if (this.#output.write(JSON.stringify(message) + '\n')) return resolve(undefined);
      // Every writer waiting on a full output shares one 'drain' listener.
      this.#drain ??= new Promise(done => {
        const finish = () => {
          this.#output.off('drain', finish);
          this.#output.off('close', finish);
          this.#drain = undefined;
          done(undefined);
        };
        this.#output.once('drain', finish);
        this.#output.once('close', finish);
      });
      this.#drain.then(resolve);
    });
  }

  #failPending() {
    const pending = [...this.#pending.values()];
    for (const settle of pending) settle(new McpError(ErrorCode.ConnectionClosed, 'Connection closed'));
  }

  #onError = error => this.onerror?.(error);
  #onOutputError = error => {
    this.onerror?.(error);
    this.close();
  };
  // A client that closes its end can never answer; replies to calls still
  // running are written if stdout stays open, as with the SDK.
  #onEnd = () => {
    this.#inputEnded = true;
    this.#failPending();
  };

  // Lines are framed on newlines. Only the unterminated end is kept, and a
  // line longer than MAX_BUFFER_BYTES closes the connection before it is stored.
  #onData = chunk => {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    while (!this.#closed && chunk.length) {
      const index = chunk.indexOf(10),
        end = index === -1 ? chunk.length : index;
      if (this.#chunksLength + end > MAX_BUFFER_BYTES) {
        this.onerror?.(Error(`ReadBuffer exceeded maximum size of ${MAX_BUFFER_BYTES} bytes`));
        return this.close();
      }
      if (index === -1) {
        this.#chunks.push(chunk);
        this.#chunksLength += chunk.length;
        return;
      }
      const line = Buffer.concat([...this.#chunks, chunk.subarray(0, index)])
        .toString('utf8')
        .replace(/\r$/, '');
      this.#chunks = [];
      this.#chunksLength = 0;
      chunk = chunk.subarray(index + 1);
      this.#onLine(line);
    }
  };

  #onLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return this.#reply(undefined, rpcError(ErrorCode.ParseError, 'Parse error'));
    }
    const kind = classify(message);
    if (kind === 'request') return this.#onRequest(message);
    if (kind === 'notification') return this.#onNotification(message);
    if (kind) return this.#onResponse(message);
    // Never answer something shaped like a response, to avoid reply loops, nor
    // an object with no id: that is a notification, and notifications get no reply.
    if (isObject(message) ? 'id' in message && !('result' in message || 'error' in message) : true)
      this.#reply(
        isId(message?.id) ? message.id : undefined,
        rpcError(ErrorCode.InvalidRequest, 'Invalid Request'),
      );
  }

  #reply(id, error, result) {
    const message = error
      ? {
          jsonrpc: '2.0',
          ...(id !== undefined && {id}),
          error: {
            code: Number.isSafeInteger(error?.code) ? error.code : ErrorCode.InternalError,
            message: error?.message ?? 'Internal error',
            ...(error?.data !== undefined && {data: error.data}),
          },
        }
      : {result, jsonrpc: '2.0', id};
    return this.#send(message).catch(this.#onError);
  }

  #onRequest(request) {
    const handler = this.#handlers.get(request.method);
    if (!handler) return this.#reply(request.id, rpcError(ErrorCode.MethodNotFound, 'Method not found'));
    const controller = new AbortController();
    this.#inflight.set(request.id, controller);
    const extra = {
      signal: controller.signal,
      requestId: request.id,
      _meta: request.params?._meta,
      sendRequest: async (message, resultSchema, options) => {
        if (controller.signal.aborted)
          throw new McpError(ErrorCode.ConnectionClosed, 'Request was cancelled');
        return this.request(message, resultSchema, options);
      },
    };
    Promise.resolve()
      .then(() => validators[request.method]?.(request.params))
      .then(() => handler(request, extra))
      .then(result => (request.method === 'tools/call' ? toolResult(result) : result))
      .then(
        result => !controller.signal.aborted && this.#reply(request.id, undefined, result),
        error => !controller.signal.aborted && this.#reply(request.id, error ?? Error('Internal error')),
      )
      .finally(() => {
        if (this.#inflight.get(request.id) === controller) this.#inflight.delete(request.id);
      });
  }

  // notifications/cancelled aborts the matching handler; others are ignored.
  #onNotification({method, params}) {
    if (method !== 'notifications/cancelled' || !isObject(params)) return;
    if (!isId(params.requestId) || (params.reason !== undefined && typeof params.reason !== 'string')) return;
    this.#inflight.get(params.requestId)?.abort(params.reason);
  }

  #onResponse(response) {
    const settle = this.#pending.get(response.id);
    if (!settle) return this.onerror?.(Error('Received a response for an unknown message ID'));
    if (response.error)
      settle(new McpError(response.error.code, response.error.message, response.error.data));
    else settle(response);
  }
}
