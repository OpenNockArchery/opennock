import { createServer, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

export type GatewayFault = 'offline' | 'hold' | 'drop-after-commit-once' | 'drop-after-commit-then-hold' | 'login-html' | 'busy';

export interface GatewayRequest {
  path: string;
  method: string;
  fault?: GatewayFault;
  injectedResponseStatus?: number;
  startedAtMs: number;
  injectedResponseAtMs?: number;
  /** Exact request bytes are retained in memory only; body is their UTF-8 representation. */
  body: string;
  bodyBytes: Buffer;
  upstreamStatus?: number;
  /** Exact upstream wire bytes, before any diagnostic decompression. */
  upstreamBodyBytes?: Buffer;
  /** Decoded UTF-8 diagnostic text; absent if upstreamDecodeError is set. */
  upstreamBody?: string;
  upstreamDecodeError?: string;
  dropped?: boolean;
  completion: 'pending' | 'held' | 'responded' | 'dropped' | 'aborted' | 'failed';
}

export interface FaultGateway {
  origin: string;
  /** Scope a fault to one method when background reads share the same pathname. */
  setFault(path: string, fault: GatewayFault | null, method?: string, beforeDrop?:()=>void): void;
  setJsonPage(path: string, transform: ((body: Record<string, unknown>, url: URL) => Record<string, unknown>) | null): void;
  /** Lose one matching response after the local Worker has completed it. */
  dropNextMatching(match:(request:GatewayRequest)=>boolean):void;
  /** Keep one matching reply until the returned function is called, after the local Worker has completed it. */
  holdNextReply(match:(request:GatewayRequest)=>boolean):()=>void;
  requests(path: string): GatewayRequest[];
  close(): Promise<void>;
}

interface Rule { kind: GatewayFault; beforeDrop?:()=>void }
interface Exchange {
  record: GatewayRequest;
  response: ServerResponse;
  heldRule?: Rule;
  upstream?: ClientRequest;
  upstreamResponse?: IncomingMessage;
}

const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function forwardedHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const excluded = new Set(hopByHop);
  for (const token of String(headers.connection ?? '').split(',')) excluded.add(token.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !excluded.has(name.toLowerCase())));
}

function diagnosticBody(bytes: Buffer, contentEncoding: string | undefined): string {
  let decoded = bytes;
  // Encodings are applied left to right, so decode a stacked response in reverse.
  for (const encoding of (contentEncoding ?? '').split(',').map(value => value.trim().toLowerCase()).reverse()) {
    if (!encoding || encoding === 'identity') continue;
    if (encoding === 'gzip' || encoding === 'x-gzip') decoded = gunzipSync(decoded);
    else if (encoding === 'deflate') decoded = inflateSync(decoded);
    else if (encoding === 'br') decoded = brotliDecompressSync(decoded);
    else throw new Error(`Unsupported content encoding: ${encoding}`);
  }
  return decoded.toString('utf8');
}

/**
 * Test-only loopback proxy. Faults operate below browser routing, including real
 * service-worker fetches. There are deliberately no HTTP control endpoints.
 * The gateway adapts only its own Origin and Host to the real local Worker;
 * unrelated Origins are preserved so its normal origin checks still reject them.
 */
export async function createFaultGateway(upstreamOrigin: string): Promise<FaultGateway> {
  const upstream = new URL(upstreamOrigin);
  if (!['http:', 'https:'].includes(upstream.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(upstream.hostname)
    || upstream.username || upstream.password || upstream.pathname !== '/' || upstream.search || upstream.hash) {
    throw new Error('The mobile fault gateway requires a loopback upstream origin');
  }
  const rules = new Map<string, Rule>();
  let dropMatch:((request:GatewayRequest)=>boolean)|undefined;
  let holdMatch:{match:(request:GatewayRequest)=>boolean;released:Promise<void>}|undefined;
  const jsonPages = new Map<string, (body: Record<string, unknown>, url: URL) => Record<string, unknown>>();
  const records: GatewayRequest[] = [];
  const active = new Set<Exchange>();
  const sockets = new Set<Socket>();
  let origin = '';
  let closing: Promise<void> | undefined;

  function ruleFor(path: string, method: string): Rule | undefined {
    // A full offline barrier cannot accidentally leave an exact-path exception.
    if (rules.get('*')?.kind === 'offline') return rules.get('*');
    return rules.get(`${method.toUpperCase()} ${path}`) ?? rules.get(path) ?? rules.get('*');
  }

  function drop(exchange: Exchange): void {
    exchange.record.dropped = true;
    exchange.record.completion = 'dropped';
    exchange.upstreamResponse?.destroy();
    exchange.upstream?.destroy();
    exchange.response.destroy();
    active.delete(exchange);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const record: GatewayRequest = { path, method: request.method ?? 'GET', startedAtMs:Date.now(), body: '', bodyBytes: Buffer.alloc(0), completion: 'pending' };
    records.push(record);
    const selected = ruleFor(path, record.method);
    record.fault = selected?.kind;
    const exchange: Exchange = { record, response, ...(selected?.kind === 'hold' ? { heldRule: selected } : {}) };
    active.add(exchange);
    const dropAfterCommit = selected?.kind === 'drop-after-commit-once' || selected?.kind === 'drop-after-commit-then-hold';
    const consumed: [string, Rule | undefined][] = [];
    if (dropAfterCommit) {
      // Consume at arrival, before concurrent requests can select the same rule.
      for (const [key, rule] of rules) if (rule === selected) {
        const next: Rule | undefined = selected.kind === 'drop-after-commit-then-hold' ? {kind:'hold'} : undefined;
        if (next) rules.set(key, next); else rules.delete(key);
        consumed.push([key, next]);
      }
    }
    response.on('close', () => {
      if (!response.writableFinished && !record.dropped) {
        record.completion = 'aborted';
        exchange.upstreamResponse?.destroy();
        exchange.upstream?.destroy();
      }
      active.delete(exchange);
    });
    response.on('finish', () => active.delete(exchange));

    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      record.bodyBytes = Buffer.concat(chunks);
      record.body = record.bodyBytes.toString('utf8');
      if (response.destroyed) return;
      if (selected?.kind === 'offline' || ruleFor(path, record.method)?.kind === 'offline') { drop(exchange); return; }
      if (selected?.kind === 'hold') {
        record.completion = 'held';
        // Clearing/replacing the rule closes this socket, never sends this body.
        return;
      }
      if (selected?.kind === 'busy') {
        response.writeHead(503, { 'content-type':'application/json', 'cache-control':'no-store', 'retry-after':'8' });
        record.injectedResponseStatus=503;record.injectedResponseAtMs=Date.now();record.completion='responded';
        response.end(JSON.stringify({error:'Synthetic server busy; saved device work will retry shortly.'}));
        return;
      }
      if (selected?.kind === 'login-html') {
        // A captive/authentication page may return 200 for an asset URL.
        response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        response.end('<!doctype html><title>Synthetic sign-in page</title><p>Sign in</p>');
        record.injectedResponseStatus = 200;
        record.completion = 'responded';
        return;
      }

      const headers = forwardedHeaders(request.headers);
      headers.host = upstream.host;
      if (headers.origin === origin) headers.origin = upstream.origin;
      const target = new URL(upstream.origin);
      // Keep the browser's exact encoded path/query instead of reserializing it.
      const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest;
      await new Promise<void>((resolve, reject) => {
        const forwarded = send(target, { method: record.method, path: request.url, headers }, incoming => {
          exchange.upstreamResponse = incoming;
          const body: Buffer[] = [];
          incoming.on('data', chunk => body.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          incoming.on('error', reject);
          incoming.on('end', () => {
            const bytes = Buffer.concat(body);
            record.upstreamStatus = incoming.statusCode ?? 502;
            record.upstreamBodyBytes = bytes;
            try {
              record.upstreamBody = record.method === 'HEAD' || [204, 304].includes(record.upstreamStatus)
                ? '' : diagnosticBody(bytes, incoming.headers['content-encoding']);
            } catch (error) {
              // Capturing diagnostics must never turn a valid proxy exchange into
              // a failure or alter the bytes/headers delivered to the browser.
              record.upstreamDecodeError = error instanceof Error ? error.message : 'Response diagnostic decoding failed';
            }
            if (response.destroyed) { resolve(); return; }
            if (dropAfterCommit) {
              // A 503 is the Worker asking for a later retry: nothing was saved
              // yet, so deliver it and lose the reply to the attempt that is.
              if (record.upstreamStatus === 503) for (const [key, next] of consumed) { if (rules.get(key) === next) rules.set(key, selected!); }
              else { selected?.beforeDrop?.(); drop(exchange); resolve(); return; }
            }
            if(dropMatch?.(record)){dropMatch=undefined;drop(exchange);resolve();return;}
            const outgoing = forwardedHeaders(incoming.headers);
            // Keep any local absolute redirect inside the gateway; foreign redirects
            // remain foreign and the application still decides whether to follow.
            if (typeof outgoing.location === 'string' && outgoing.location.startsWith(`${upstream.origin}/`)) {
              outgoing.location = `${origin}${outgoing.location.slice(upstream.origin.length)}`;
            }
            // Node preserves Set-Cookie as an array. Raw bytes preserve compression,
            // Content-Length and every original response body/status without fetch decoding.
            let delivered = bytes;
            const transform = jsonPages.get(path);
            if (transform && record.method === 'GET' && record.upstreamStatus === 200) {
              try {
                const body = JSON.parse(record.upstreamBody ?? '');
                delivered = Buffer.from(JSON.stringify(transform(body, new URL(request.url ?? '/', origin))));
                delete outgoing['content-encoding'];delete outgoing['content-length'];delete outgoing.etag;
                outgoing['content-type']='application/json';outgoing['cache-control']='no-store';
                record.injectedResponseStatus=200;
              } catch (error) { reject(error); return; }
            }
            const status = record.upstreamStatus, reply = () => {
              if (!response.destroyed) { response.writeHead(status, outgoing); response.end(delivered); record.completion = 'responded'; }
              resolve();
            };
            if (holdMatch?.match(record)) { const {released} = holdMatch; holdMatch = undefined; void released.then(reply); }
            else reply();
          });
        });
        exchange.upstream = forwarded;
        forwarded.on('error', reject);
        forwarded.end(record.bodyBytes);
      });
    } catch {
      if (response.destroyed || record.dropped || record.completion === 'aborted') return;
      record.completion = 'failed';
      response.writeHead(502, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      response.end('Local test upstream unavailable');
    }
  }

  const server = createServer((request, response) => { void handle(request, response); });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Local test gateway did not bind a TCP port');
  origin = `http://localhost:${address.port}`;

  return {
    origin,
    setJsonPage(path, transform) {
      if (!path.startsWith('/api/') || path.includes('?') || path.includes('#')) throw new Error('Synthetic page paths must be exact API pathnames');
      if (transform) jsonPages.set(path,transform);else jsonPages.delete(path);
    },
    setFault(path, fault, method, beforeDrop) {
      if (path !== '*' && (!path.startsWith('/') || path.includes('?') || path.includes('#'))) throw new Error('Fault paths must be URL pathnames or *');
      const normalizedMethod = method?.trim().toUpperCase();
      if (normalizedMethod && !/^[A-Z]+$/.test(normalizedMethod)) throw new Error('Fault methods must be HTTP method names');
      const key = normalizedMethod ? `${normalizedMethod} ${path}` : path;
      const previous = rules.get(key);
      if (fault === null) rules.delete(key);
      else rules.set(key, { kind: fault, beforeDrop });
      for (const exchange of active) {
        if ((previous && exchange.heldRule === previous) || ruleFor(exchange.record.path, exchange.record.method)?.kind === 'offline') drop(exchange);
      }
    },
    dropNextMatching(match){dropMatch=match;},
    holdNextReply(match){let release=()=>{};holdMatch={match,released:new Promise<void>(resolve=>{release=resolve;})};return release;},
    requests(path) { return records.filter(record => path === '*' || record.path === path); },
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        for (const exchange of active) drop(exchange);
        for (const socket of sockets) socket.destroy();
        server.close(error => error ? reject(error) : resolve());
      });
      return closing;
    },
  };
}
