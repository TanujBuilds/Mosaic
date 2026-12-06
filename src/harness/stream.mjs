// @ts-check
import http from 'node:http';
import https from 'node:https';
import {StringDecoder} from 'node:string_decoder';
import {validModelId, connectionCategory, readProviderErrorCode} from '../adapters/deepseek-http.mjs';
import {responseRetryHint} from '../adapters/retry-after.mjs';

// SSE framing repeats metadata per delta; bound the wire separately from model output.
const MAX_WIRE = 8 * 1024 * 1024,
  MAX_RESPONSE = 512 * 1024,
  MAX_CAPTURE = 128 * 1024;
function failure(message, outcome = 'unknown', status, category = 'protocol') {
  const e = /** @type {any} */ (new Error(message));
  e.requestOutcome = outcome;
  e.requestOperation = 'inference';
  if (status !== undefined) e.httpStatus = status;
  if (['address', 'tls', 'connection', 'timeout', 'cancelled', 'protocol'].includes(category))
    e.diagnosticCategory = category;
  return e;
}
export function validCompletionMetadata({model, usage, finishReason}) {
  return (
    (model === undefined || validModelId(model)) &&
    (usage == null || (typeof usage === 'object' && !Array.isArray(usage))) &&
    (finishReason == null || validModelId(finishReason))
  );
}
// Keep a possible secret prefix across chunks, without delaying unrelated output.
function redactLiteralStream(secret, write) {
  let pending = '';
  const deliver = value => {
    if (value) {
      try {
        Promise.resolve(write(value)).catch(() => {});
      } catch {}
    }
  };
  return {
    push(chunk) {
      pending += chunk;
      let out = '',
        at;
      while ((at = pending.indexOf(secret)) >= 0) {
        out += pending.slice(0, at) + '[redacted]';
        pending = pending.slice(at + secret.length);
      }
      let tail = Math.min(pending.length, secret.length - 1);
      while (tail && !pending.endsWith(secret.slice(0, tail))) tail--;
      out += pending.slice(0, pending.length - tail);
      pending = pending.slice(pending.length - tail);
      deliver(out);
    },
    finish() {
      deliver(pending);
      pending = '';
    },
  };
}

export function redactStream(secret, write) {
  const literal = redactLiteralStream(secret, write);
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped === secret) return literal;
  // Match the durable result's order for echoes embedded in JSON strings.
  const encoded = redactLiteralStream(escaped, literal.push);
  return {
    push: encoded.push,
    finish() {
      encoded.finish();
      literal.finish();
    },
  };
}

// No retry or probe is performed here: one reservation permits exactly one POST.
export function streamCompletion(
  url,
  body,
  {signal, timeoutMs, onContent, model, authHeaders = {}, label = 'DeepSeek'},
) {
  const timeout = AbortSignal.timeout(timeoutMs),
    combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return new Promise((resolve, reject) => {
    let settled = false,
      observedStatus,
      pendingHttpResponse;
    const fail = e => {
      if (settled) return;
      settled = true;
      if (observedStatus !== undefined && e.httpStatus === undefined) e.httpStatus = observedStatus;
      reject(e);
      request.destroy();
    };
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'POST',
        headers: {'content-type': 'application/json', accept: 'text/event-stream', ...authHeaders},
        signal: combined,
      },
      response => {
        observedStatus = response.statusCode;
        if (response.statusCode < 200 || response.statusCode >= 300) {
          pendingHttpResponse = response;
          const error = failure(
            `${label} stream returned HTTP ${response.statusCode}`,
            response.statusCode >= 500 ? 'unknown' : 'not_dispatched',
            response.statusCode,
          );
          const retryHint = responseRetryHint(response);
          if (retryHint) error.retryHint = retryHint;
          readProviderErrorCode(response, combined).then(providerErrorCode => {
            if (providerErrorCode) error.providerErrorCode = providerErrorCode;
            fail(error);
          });
          return;
        }
        if (!/^text\/event-stream(?:;|$)/i.test(response.headers['content-type'] ?? '')) {
          fail(
            failure(
              label + ' streaming response is not SSE; completed-output mode must be explicitly selected',
            ),
          );
          return;
        }
        const decoder = new StringDecoder('utf8');
        let pending = '',
          wireBytes = 0,
          captured = 0,
          content = '',
          actualModel = null,
          usage = null,
          finishReason = null,
          done = false;
        const event = raw => {
          const data = raw
            .split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).replace(/^ /, ''))
            .join('\n');
          if (!data) return;
          if (done) throw failure(label + ' stream contains data after terminal marker');
          if (data === '[DONE]') {
            done = true;
            return;
          }
          let item;
          try {
            item = JSON.parse(data);
          } catch {
            throw failure('Malformed ' + label + ' SSE JSON');
          }
          if (
            !item ||
            typeof item !== 'object' ||
            Array.isArray(item) ||
            (item.choices != null && !Array.isArray(item.choices))
          )
            throw failure(label + ' stream returned invalid event');
          if (item.error) throw failure(label + ' stream reported an error');
          const choice = item.choices?.[0];
          const reason = choice?.finish_reason;
          if (!validCompletionMetadata({model: item.model, usage: item.usage, finishReason: reason}))
            throw failure(label + ' stream returned invalid completion metadata');
          if (item.model !== undefined) {
            if (actualModel !== null && actualModel !== item.model)
              throw failure(label + ' stream model identity changed');
            actualModel = item.model;
          }
          if (item.usage !== undefined) usage = item.usage;
          if (reason != null) {
            if (finishReason !== null && finishReason !== reason)
              throw failure(label + ' stream finish reason changed');
            finishReason = reason;
          }
          const visible = choice?.delta?.content;
          if (visible !== undefined && visible !== null) {
            if (typeof visible !== 'string') throw failure('Invalid ' + label + ' visible content');
            if (Buffer.byteLength(content) + Buffer.byteLength(visible) > MAX_RESPONSE)
              throw failure(label + ' content exceeds512KiB bound');
            content += visible;
            if (captured < MAX_CAPTURE && onContent) {
              const bytes = Buffer.from(visible),
                take = Math.min(bytes.length, MAX_CAPTURE - captured);
              const chunk = new TextDecoder().decode(bytes.subarray(0, take), {stream: true});
              captured += take;
              // Presentation sinks cannot hold inference ownership or the durable result hostage.
              try {
                Promise.resolve(onContent(chunk)).catch(() => {});
              } catch {}
            }
          }
        };
        const consume = text => {
          pending += text;
          let match;
          while ((match = /\r?\n\r?\n/.exec(pending))) {
            const raw = pending.slice(0, match.index);
            pending = pending.slice(match.index + match[0].length);
            event(raw);
          }
        };
        response.on('data', chunk => {
          if (settled) return;
          wireBytes += chunk.length;
          if (wireBytes > MAX_WIRE) {
            fail(failure(label + ' SSE wire response exceeds 8 MiB bound'));
            return;
          }
          try {
            consume(decoder.write(chunk));
          } catch (e) {
            fail(e);
          }
        });
        response.on('end', () => {
          if (settled) return;
          try {
            consume(decoder.end());
            if (pending.trim() || !done || finishReason === null)
              throw failure('Incomplete ' + label + ' stream: terminal marker and finish reason required');
            const result = {content, model: actualModel ?? model, usage, finishReason};
            if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE)
              throw failure(label + ' provider result exceeds512KiB bound');
            settled = true;
            resolve(result);
          } catch (e) {
            fail(e);
          }
        });
        response.on('aborted', () =>
          fail(failure(label + ' stream disconnected', 'unknown', undefined, 'connection')),
        );
        response.on('error', () =>
          fail(failure(label + ' stream connection closed', 'unknown', undefined, 'connection')),
        );
      },
    );
    request.on('error', e => {
      // A request abort while collecting optional metadata must retain the HTTP
      // status/outcome already observed rather than replace it with transport error.
      if (pendingHttpResponse) {
        pendingHttpResponse.destroy();
        return;
      }
      const message = signal?.aborted
        ? label + ' call interrupted'
        : timeout.aborted
          ? `${label} call timed out after ${timeoutMs} ms`
          : `${label} stream connection failed: ${/** @type {any} */ (e).code ?? 'connection error'}`;
      fail(
        failure(
          message,
          'unknown',
          undefined,
          signal?.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : connectionCategory(e),
        ),
      );
    });
    request.end(body);
  });
}
