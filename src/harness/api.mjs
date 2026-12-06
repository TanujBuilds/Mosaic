// @ts-check
import http from 'node:http';
import {readRequestBody as body} from './http-body.mjs';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import os from 'node:os';
import {OBSERVER_TOOLS} from './observer.mjs';
const secret = () => randomBytes(32).toString('hex');
const equal = (a, b) =>
  timingSafeEqual(
    createHash('sha256').update(String(a)).digest(),
    createHash('sha256').update(String(b)).digest(),
  );
const problem = (status, message) => Object.assign(Error(message), {status});

// Browser logins: at most MAX_SESSIONS live at once, expired ones are dropped,
// and after LOGIN_FAILURES wrong keys in LOGIN_WINDOW_MS the login form pauses.
export const MAX_SESSIONS = 20;
export const LOGIN_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60000;
const SESSION_MS = 8 * 3600000;

// Error text can carry local file paths (for example from a failed read). The
// operator sees the home folder as ~; viewers and unauthenticated callers see
// no local paths at all.
const HOME = os.homedir();
export function redactPaths(message, {full = false} = {}) {
  let text = String(message ?? '');
  if (HOME && HOME !== '/') text = text.split(HOME).join('~');
  if (full)
    text = text.replace(
      /(?:~|\/(?:Users|private|var|tmp|Volumes|home|opt|Library|System))(?:\/[^\s'"`,;)\]}]*)?/g,
      '[path]',
    );
  return text;
}

/**
 * @param {{dispatcher?: any, token?: string, viewerToken?: string, trustedOrigins?: string[], port?: number, host?: string, headless?: boolean}} [options]
 * @returns {Promise<any>}
 */
export async function startApi({
  dispatcher,
  token,
  viewerToken,
  trustedOrigins = [],
  port = 0,
  host = '127.0.0.1',
  headless = false,
} = {}) {
  if (host !== '127.0.0.1' || typeof token !== 'string' || token.length < 32)
    throw Error('Authenticated loopback configuration required');
  if (
    viewerToken !== undefined &&
    (typeof viewerToken !== 'string' || viewerToken.length < 32 || equal(viewerToken, token))
  )
    throw Error('Viewer key must be distinct from the operator key and at least32 characters');
  if (!Array.isArray(trustedOrigins) || trustedOrigins.length > 10)
    throw Error('Explicit private HTTPS origins required');
  const privateHosts = new Map();
  for (const value of trustedOrigins) {
    const u = new URL(value);
    if (
      u.protocol !== 'https:' ||
      !u.hostname.endsWith('.ts.net') ||
      u.username ||
      u.password ||
      u.origin !== value ||
      privateHosts.has(u.host)
    )
      throw Error('Explicit private HTTPS Tailscale origin required');
    privateHosts.set(u.host, u.origin);
  }
  const sessions = new Map();
  const failedLogins = [];
  const pruneSessions = now => {
    for (const [id, session] of sessions) if (session.expires < now) sessions.delete(id);
    // Map keeps insertion order, so the first entries are the oldest logins.
    for (const id of sessions.keys()) {
      if (sessions.size < MAX_SESSIONS) break;
      sessions.delete(id);
    }
  };
  let url;
  const requestOrigin = request => {
    const host = request.headers.host,
      forwarded = request.headers['x-forwarded-host'],
      proto = request.headers['x-forwarded-proto'];
    const count = name =>
      request.rawHeaders.filter((_, i) => i % 2 === 0 && request.rawHeaders[i].toLowerCase() === name).length;
    if (
      count('host') !== 1 ||
      count('x-forwarded-host') > 1 ||
      count('x-forwarded-proto') > 1 ||
      request.headers.forwarded ||
      forwarded?.includes(',') ||
      proto?.includes(',')
    )
      throw problem(403, 'Invalid proxy headers');
    let expected;
    if (forwarded) {
      if (
        (host !== new URL(url).host && host !== forwarded) ||
        proto !== 'https' ||
        !privateHosts.has(forwarded) ||
        !['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)
      )
        throw problem(403, 'Untrusted private proxy');
      expected = privateHosts.get(forwarded);
    } else if (host === new URL(url).host) {
      if (proto) throw problem(403, 'Unexpected proxy protocol');
      expected = url;
    } else {
      expected = privateHosts.get(host);
      if (!expected || (proto && proto !== 'https')) throw problem(403, 'Invalid Host');
    }
    if (request.headers.origin && request.headers.origin !== expected) throw problem(403, 'Invalid Origin');
    return expected;
  };

  const server = http.createServer(async (request, response) => {
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      response.writeHead(status, {'content-type': type});
      response.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
    };
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    response.setHeader('referrer-policy', 'no-referrer');
    let role = null;
    try {
      const expectedOrigin = requestOrigin(request);
      const pathname = new URL(request.url, url).pathname;
      if (pathname === '/api/health' && request.method === 'GET')
        return send(200, {status: 'ready', version: '0.1.0'});
      if (headless && pathname !== '/api/invoke' && pathname !== '/api/session')
        throw problem(404, 'Unknown route');
      const publicAssets = {
        '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
        '/style.css': ['style.css', 'text/css; charset=utf-8'],
        '/nunito.ttf': ['nunito.ttf', 'font/ttf'],
      };
      if (request.method === 'GET' && publicAssets[pathname]) {
        const [file, type] = publicAssets[pathname],
          data = await readFile(new URL('dashboard/' + file, import.meta.url));
        return send(200, data, type);
      }
      if (pathname === '/login' && request.method === 'GET')
        return send(
          200,
          '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect to Mosaic</title><link rel="stylesheet" href="/style.css"><script src="/login.js" defer></script><body><main class="login panel"><h1>Mosaic</h1><p class="muted">Connect to your local coordinator.</p><form method="post"><label>Connection key <input name="token" type="password" required autocomplete="off"></label><button class="primary">Connect</button></form><p role="alert"></p></main></body></html>',
          'text/html; charset=utf-8',
        );
      if (pathname === '/login' && request.method === 'POST') {
        if (request.headers.origin !== expectedOrigin)
          throw problem(403, 'Login requires same-origin submission');
        const now = Date.now();
        while (failedLogins.length && failedLogins[0] < now - LOGIN_WINDOW_MS) failedLogins.shift();
        if (failedLogins.length >= LOGIN_FAILURES) {
          const minutes = Math.ceil((failedLogins[0] + LOGIN_WINDOW_MS - now) / 60000);
          throw problem(
            429,
            `Too many wrong connection keys. Wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`,
          );
        }
        const supplied = new URLSearchParams(await body(request, 4096)).get('token'),
          loginRole = equal(supplied ?? '', token)
            ? 'operator'
            : viewerToken && equal(supplied ?? '', viewerToken)
              ? 'viewer'
              : null;
        if (!loginRole) {
          failedLogins.push(now);
          throw problem(401, 'Invalid connection key');
        }
        failedLogins.length = 0;
        pruneSessions(now);
        const id = secret();
        sessions.set(id, {role: loginRole, csrf: secret(), expires: now + SESSION_MS});
        response.setHeader(
          'set-cookie',
          `frontier_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${expectedOrigin.startsWith('https:') ? '; Secure' : ''}`,
        );
        response.writeHead(303, {location: '/'});
        response.end();
        return;
      }
      const suppliedBearer = request.headers.authorization?.startsWith('Bearer ')
          ? request.headers.authorization.slice(7)
          : null,
        bearerRole =
          suppliedBearer && equal(suppliedBearer, token)
            ? 'operator'
            : suppliedBearer && viewerToken && equal(suppliedBearer, viewerToken)
              ? 'viewer'
              : null,
        bearer = !!bearerRole,
        cookie = request.headers.cookie
          ?.split(';')
          .map(s => s.trim())
          .find(s => s.startsWith('frontier_session='))
          ?.slice(17),
        session = cookie ? sessions.get(cookie) : null;
      if (headless && !bearer) throw problem(401, 'Authentication required');
      if (!bearer && session && session.expires < Date.now()) sessions.delete(cookie);
      if (!bearer && (!session || session.expires < Date.now())) {
        if (pathname === '/' && request.method === 'GET') {
          response.writeHead(303, {location: '/login'});
          response.end();
          return;
        }
        throw problem(401, 'Authentication required');
      }
      role = bearerRole ?? session.role;
      if (pathname === '/' && request.method === 'GET') {
        response.writeHead(303, {location: '/observer'});
        response.end();
        return;
      }
      if (pathname === '/api/session' && request.method === 'GET')
        return send(200, {authenticated: true, role, csrf: session?.csrf ?? null});
      if (pathname.startsWith('/api/artifacts/') && request.method === 'GET') {
        const artifact = await dispatcher.artifacts.read(pathname.slice('/api/artifacts/'.length));
        return send(200, artifact.data, artifact.type);
      }
      if (pathname === '/api/invoke' && request.method === 'POST') {
        if (
          !bearer &&
          (request.headers.origin !== expectedOrigin ||
            !equal(request.headers['x-csrf-token'] ?? '', session.csrf))
        )
          throw problem(403, 'CSRF check failed');
        if (!request.headers['content-type']?.startsWith('application/json'))
          throw problem(415, 'JSON content type required');
        let packet;
        try {
          packet = JSON.parse(await body(request));
        } catch (error) {
          throw error.status ? error : problem(400, 'Invalid JSON');
        }
        if (
          !packet ||
          typeof packet !== 'object' ||
          Object.keys(packet).some(k => !['name', 'input'].includes(k)) ||
          typeof packet.name !== 'string'
        )
          throw problem(400, 'Malformed tool packet');
        if (role === 'viewer' && !OBSERVER_TOOLS.has(packet.name))
          throw problem(403, 'Viewer access cannot change or inspect operator state');
        if (role === 'viewer' && packet.name === 'tools_list')
          return send(
            200,
            dispatcher.tools().filter(t => OBSERVER_TOOLS.has(t.name)),
          );
        return send(200, await dispatcher.invoke(packet.name, packet.input ?? {}));
      }
      const assets = {
        '/observer': 'observer.html',
        '/observer.js': 'observer.js',
        '/observer.css': 'observer.css',
        '/style.css': 'style.css',
      };
      if (request.method === 'GET' && assets[pathname]) {
        const data = await readFile(new URL('dashboard/' + assets[pathname], import.meta.url), 'utf8');
        return send(
          200,
          data,
          pathname.endsWith('.js')
            ? 'text/javascript; charset=utf-8'
            : pathname.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : 'text/html; charset=utf-8',
        );
      }
      throw problem(404, 'Unknown route');
    } catch (error) {
      if (!response.headersSent)
        send(error.status ?? 400, {error: redactPaths(error.message, {full: role !== 'operator'})});
      else response.end();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 64;
  server.keepAliveTimeout = 1000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    /** @type {any} */ (server).listen(port, host, resolve);
  });
  url = `http://${host}:${/** @type {any} */ (server.address()).port}`;
  return {
    url,
    server,
    close: () =>
      new Promise((resolve, reject) => {
        server.close(e => (e ? reject(e) : /** @type {() => void} */ (resolve)()));
        server.closeIdleConnections();
      }),
  };
}
