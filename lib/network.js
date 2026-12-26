const { setTimeout: pause } = require('node:timers/promises');
const DEFAULT_TIMEOUT_MS = 15000;
const { setMaxListeners } = require('node:events');

function isCancellation(error) {
  return error?.name === 'AbortError';
}

class NetworkClient {
  constructor({ timeoutMs = DEFAULT_TIMEOUT_MS, log } = {}) {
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

  async request(url, options, consume) {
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
    for (let attempt = 1; ; attempt++) {
      this.throwIfCancelled();
      const start = Date.now();
      const limit =
        retry && attempt === 1 ? Math.floor(this.timeoutMs * 0.6) : Math.max(1, deadline - start);
      const label = `${method} ${hostname} #${attempt}`;
      try {
        const result = await this.attempt(url, options, consume, limit);
        this.log?.(`${label} OK ${Date.now() - start}ms`);
        return result;
      } catch (error) {
        const code = error.cause?.code || error.name;
        const transient =
          [
            'TimeoutError',
            'ETIMEDOUT',
            'ECONNRESET',
            'EAI_AGAIN',
            'UND_ERR_CONNECT_TIMEOUT',
            'UND_ERR_SOCKET'
          ].includes(code) || [408, 500, 502, 503, 504].includes(error.status);
        const again =
          retry &&
          attempt === 1 &&
          transient &&
          deadline - Date.now() > 250 &&
          !this.controller.signal.aborted;
        this.log?.(
          `${label} ${error.status || code} ${Date.now() - start}ms${again ? ' retry' : ''}`
        );
        if (!again) throw error;
        await pause(200, undefined, { signal: this.controller.signal });
      }
    }
  }

  async attempt(url, options, consume, limit) {
    this.throwIfCancelled();
    const controller = new AbortController();
    const parentSignal = this.controller.signal;
    const cancel = () => controller.abort(parentSignal.reason);
    parentSignal.addEventListener('abort', cancel, { once: true });
    let rejectAbort;
    const aborted = new Promise((_, reject) => {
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
        const response = await fetch(url, { ...options, signal: controller.signal });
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

  json(url, options = {}) {
    return this.request(url, options, (response) => {
      if (!response.ok)
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      return response.json();
    });
  }

  text(url, options = {}) {
    return this.request(url, options, (response) => {
      if (!response.ok)
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      return response.text();
    });
  }
}

module.exports = { NetworkClient, isCancellation };
