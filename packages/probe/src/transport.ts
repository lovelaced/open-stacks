// A `fetch` for a run of many small requests, built on Node's own http and
// https clients so that connections stay open between requests.
//
// Node's built-in `fetch` closes the connection after every HEAD request. A
// check is almost nothing but HEAD requests, so with the built-in `fetch`
// each one pays for a new TLS handshake, which is several times the size of
// the request and its answer. Here a host is sent thousands of requests over
// a handful of connections.
//
// It also counts what each host cost: the bytes TCP carried in both
// directions, with TLS handshakes and encryption included. The IP and TCP
// headers of each packet are missing from the count, and so is whatever a
// canceled download had delivered to this machine but the program never read.
//
// It does only what a check needs: GET and HEAD without a request body. It
// does not follow redirects. The caller gets the 3xx answer and decides.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable, pipeline } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';

export interface WireStats {
  /** Connections opened to the host. */
  connections: number;
  /** Bytes sent and received on them, as TCP carried them. */
  bytes: number;
}

export interface TransportOptions {
  /** Most connections open to one host at a time. Default 8. */
  maxConnections?: number;
  /**
   * A connection nothing has used for this long is closed. Default 15 seconds:
   * long enough that the connections of a steady run are not opened over and
   * over, each time for the price of several requests.
   */
  idleMs?: number;
  /** Extra certificate authorities to trust, for tests against a local server. */
  ca?: string | Buffer;
}

export interface Transport {
  fetch: typeof fetch;
  /** What an origin has cost so far, or undefined when nothing was sent to it. */
  wire(origin: string): WireStats | undefined;
  /** Closes every connection. */
  close(): void;
}

interface Tally {
  connections: number;
  /** Bytes of connections that have closed. */
  closed: number;
  open: Set<net.Socket>;
}

/** Statuses that cannot carry a body. */
const NO_BODY = new Set([204, 205, 304]);

function originOf(secure: boolean, host: string, port: number): string {
  const name = net.isIPv6(host) ? `[${host}]` : host;
  return new URL(`${secure ? 'https' : 'http'}://${name}:${port}`).origin;
}

function canceled(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

export function createTransport(options: TransportOptions = {}): Transport {
  const tallies = new Map<string, Tally>();

  /** Opens the TCP connection for an agent and keeps count of it. */
  function connect(secure: boolean, target: net.NetConnectOpts): net.Socket {
    const { host, port } = target as { host?: string; port?: number | string };
    const origin = originOf(secure, host ?? 'localhost', Number(port ?? (secure ? 443 : 80)));
    let tally = tallies.get(origin);
    if (!tally) {
      tally = { connections: 0, closed: 0, open: new Set() };
      tallies.set(origin, tally);
    }
    const mine = tally;
    const socket = net.connect(target);
    mine.connections++;
    mine.open.add(socket);
    socket.once('close', () => {
      mine.open.delete(socket);
      mine.closed += socket.bytesRead + socket.bytesWritten;
    });
    return socket;
  }

  const shared = {
    keepAlive: true,
    maxSockets: options.maxConnections ?? 8,
    maxFreeSockets: options.maxConnections ?? 8,
    // On a connection that is waiting for its next request this closes it. A request in progress is left alone.
    timeout: options.idleMs ?? 15_000,
  };
  const plain = new http.Agent(shared);
  const secure = new https.Agent({ ...shared, ...(options.ca === undefined ? {} : { ca: options.ca }) });
  type Connect = (target: net.NetConnectOpts) => net.Socket;
  (plain as unknown as { createConnection: Connect }).createConnection = (target) => connect(false, target);
  // TLS runs over a socket opened here, so that the socket's own counters see every byte the connection carries.
  (secure as unknown as { createConnection: Connect }).createConnection = (target) =>
    tls.connect({ ...(target as tls.ConnectionOptions), socket: connect(true, target) });

  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError(`cannot fetch a ${url.protocol} address`);
      if (method !== 'GET' && method !== 'HEAD') throw new TypeError(`${method} requests are not supported`);
      if (init?.body !== undefined && init.body !== null) throw new TypeError('requests with a body are not supported');
      const signal = init?.signal ?? undefined;
      if (signal?.aborted) throw canceled(signal);

      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, name) => (headers[name] = value));
      // Router answers are JSON, which shrinks several times over.
      if (method === 'GET' && headers['accept-encoding'] === undefined) headers['accept-encoding'] = 'gzip, br';

      const isSecure = url.protocol === 'https:';
      const req = (isSecure ? https : http).request(url, { method, headers, agent: isSecure ? secure : plain });
      // The signal stops a request that is waiting or a body that is still
      // arriving. Callers also fire it to clean up after an answer they have
      // finished with, which must not cost a connection that can be used again.
      const onAbort = (): void => void req.destroy(canceled(signal!) as Error);
      const forget = (): void => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      req.once('error', (error) => {
        forget();
        reject(signal?.aborted ? canceled(signal) : new TypeError(`fetch failed (${error.message || (error as NodeJS.ErrnoException).code || 'connection failed'})`, { cause: error }));
      });
      req.once('response', (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599) {
          // `Response` cannot carry such a status, so this counts as no answer.
          forget();
          res.on('error', () => undefined);
          req.destroy();
          reject(new TypeError(`fetch failed (status ${status})`));
          return;
        }
        const answer = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
          try {
            answer.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
          } catch {
            // A header the server sent in a form `Headers` refuses. Nothing here reads such a header.
          }
        }
        const head: ResponseInit = { status, headers: answer };
        if (/^[\t\x20-\x7e]*$/.test(res.statusMessage ?? '')) head.statusText = res.statusMessage ?? '';

        if (method === 'HEAD' || NO_BODY.has(status)) {
          // Node gives up a connection after an answer that names no length, in
          // case a body of unknown length follows. The answer to HEAD never has
          // a body, so the connection can stay unless the server is closing it.
          const closing = /\bclose\b/i.test(res.headers.connection ?? '');
          if (method === 'HEAD' && res.httpVersion === '1.1' && !closing) req.shouldKeepAlive = true;
          // Nothing more is coming, so the connection goes back for the next request whatever the caller does now.
          forget();
          res.on('error', () => undefined);
          res.resume();
          resolve(new Response(null, head));
          return;
        }
        res.once('close', forget);
        const coding = (res.headers['content-encoding'] ?? '').trim().toLowerCase();
        const decoder = coding === 'gzip' ? zlib.createGunzip() : coding === 'br' ? zlib.createBrotliDecompress() : null;
        // Canceling the body ends the pipeline, which closes the connection: the rest of the body is never downloaded.
        const body: Readable = decoder ? pipeline(res, decoder, () => undefined) : res;
        resolve(new Response(Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>, head));
      });
      req.end();
    });

  return {
    fetch: (input, init) => fetchImpl(input, init),
    wire(origin) {
      const tally = tallies.get(origin);
      if (!tally) return undefined;
      let bytes = tally.closed;
      for (const socket of tally.open) bytes += socket.bytesRead + socket.bytesWritten;
      return { connections: tally.connections, bytes };
    },
    close() {
      plain.destroy();
      secure.destroy();
    },
  };
}
