type RequestOptions = { method?: string; headers?: Record<string, string>; body?: string };
type Reply = Pick<Response, 'status' | 'ok' | 'json' | 'text'>;
type Trace = (phase: string) => void;
import https = require('node:https');
import inspector = require('node:inspector');

import { setTimeout as pause } from 'node:timers/promises';

const DEFAULT_TIMEOUT_MS = 15000;

import { setMaxListeners } from 'node:events';

function isCancellation(error: unknown) {
  return (
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
  );
}

// Keep the host's HTTPS agent, proxy settings and TLS verification intact.
function requestHttps(
  url: string,
  { method, headers, body, signal }: RequestOptions & { signal: AbortSignal },
  trace: Trace
) {
  return new Promise<Reply>((resolve, reject) => {
    const request = https.request(url, { method, headers, signal }, (response) => {
      const status = response.statusCode ?? 0;
      trace(`HTTP ${status}`);
      response.on('error', reject);
      if (status < 200 || status >= 300) {
        response.resume();
        reject(Object.assign(new Error(`HTTP ${status}`), { status }));
        return;
      }
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: true, status, json: async () => JSON.parse(text), text: async () => text });
      });
    });
    request.once('error', reject);
    request.once('socket', (socket) => {
      trace(socket.connecting ? 'socket' : 'connected socket');
      if (!socket.connecting) return;
      socket.once('lookup', (error) => trace(error ? 'DNS failed' : 'DNS'));
      socket.once('connect', () => trace('TCP'));
      socket.once('secureConnect', () => trace('TLS'));
    });
    request.end(body);
  });
}

class NetworkClient {
  controller: AbortController;
  log?: Trace;
  timeoutMs: number;
  constructor({
    timeoutMs = DEFAULT_TIMEOUT_MS,
    log
  }: { timeoutMs?: number; log?: (line: string) => void } = {}) {
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.controller = new AbortController();
    // One listener per active request; batch lookups can legitimately exceed ten.
    setMaxListeners(0, this.controller.signal);
  }

  cancel() {
    const error = new Error('Request cancelled');
    error.name = 'AbortError';
    this.controller.abort(error);
  }

  throwIfCancelled() {
    if (this.controller.signal.aborted) throw this.controller.signal.reason;
  }

  async request<T>(
    url: string,
    options: RequestOptions,
    consume: (response: Reply) => T | Promise<T>
  ): Promise<T> {
    const { hostname, pathname } = new URL(url);
    const method = options.method || 'GET';
    const lookup =
      (hostname === 'registry.npmjs.org' &&
        (method === 'GET' ||
          (method === 'POST' && pathname === '/-/npm/v1/security/advisories/bulk'))) ||
      (hostname === 'api.osv.dev' &&
        (method === 'GET' || (method === 'POST' && pathname === '/v1/querybatch')));
    const retry = lookup && this.timeoutMs >= 1000;
    const deadline = Date.now() + this.timeoutMs;
    let fallback = false;
    for (let attempt = 1; ; attempt++) {
      this.throwIfCancelled();
      const start = Date.now();
      const limit =
        retry && attempt === 1 ? Math.floor(this.timeoutMs * 0.6) : Math.max(1, deadline - start);
      const label = `${method} ${hostname} #${attempt} ${fallback ? 'https' : 'fetch'}`;
      const trace = (phase: string) => this.log?.(`${label} ${phase} ${Date.now() - start}ms`);
      try {
        const result = await this.attempt(url, options, consume, limit, fallback, trace);
        this.log?.(`${label} OK ${Date.now() - start}ms`);
        return result;
      } catch (error) {
        if (!error || typeof error !== 'object') throw error;
        const cause = 'cause' in error ? error.cause : undefined;
        const code = String(
          (cause && typeof cause === 'object' && 'code' in cause && cause.code) ||
            ('code' in error && error.code) ||
            ('name' in error ? error.name : 'Error')
        );
        const status = 'status' in error && typeof error.status === 'number' ? error.status : 0;
        const transient =
          [
            'TimeoutError',
            'ETIMEDOUT',
            'ECONNRESET',
            'EAI_AGAIN',
            'UND_ERR_CONNECT_TIMEOUT',
            'UND_ERR_SOCKET'
          ].includes(code) || [408, 500, 502, 503, 504].includes(status);
        const again =
          retry &&
          attempt === 1 &&
          transient &&
          deadline - Date.now() > 250 &&
          !this.controller.signal.aborted;
        this.log?.(`${label} ${status || code} ${Date.now() - start}ms${again ? ' retry' : ''}`);
        if (!again) throw error;
        // HTTP errors already reached the server. Switch only for transport failures.
        fallback = !status && new URL(url).protocol === 'https:';
        this.log?.(`inspector=${Boolean(inspector.url())} next=${fallback ? 'https' : 'fetch'}`);
        await pause(200, undefined, { signal: this.controller.signal });
      }
    }
  }

  async attempt<T>(
    url: string,
    options: RequestOptions,
    consume: (response: Reply) => T | Promise<T>,
    limit: number,
    fallback: boolean,
    trace: Trace
  ): Promise<T> {
    this.throwIfCancelled();
    const controller = new AbortController();
    const parentSignal = this.controller.signal;
    const cancel = () => controller.abort(parentSignal.reason);
    parentSignal.addEventListener('abort', cancel, { once: true });
    let rejectAbort: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const onAbort = () => rejectAbort(controller.signal.reason);
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      const error = new Error(`Request timed out after ${limit / 1000} seconds`);
      error.name = 'TimeoutError';
      controller.abort(error);
    }, limit);
    try {
      // Cover both response headers and body reading, even if a mock ignores abort.
      const operation = (async () => {
        const init = { ...options, signal: controller.signal };
        const response = fallback ? await requestHttps(url, init, trace) : await fetch(url, init);
        if (controller.signal.aborted) throw controller.signal.reason;
        return consume(response);
      })();
      const value = await Promise.race([operation, aborted]);
      this.throwIfCancelled();
      return value;
    } catch (error) {
      // Release the underlying transport when reading or HTTP validation fails.
      controller.abort(error);
      throw error;
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', cancel);
      controller.signal.removeEventListener('abort', onAbort);
    }
  }

  json(url: string, options: RequestOptions = {}) {
    return this.request(url, options, (response) => {
      if (!response.ok)
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      return response.json();
    });
  }

  text(url: string, options: RequestOptions = {}) {
    return this.request(url, options, (response) => {
      if (!response.ok)
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      return response.text();
    });
  }
}

export { isCancellation, NetworkClient };
