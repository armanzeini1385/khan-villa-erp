// Runs the real Node API server (server/index.mjs) inside the browser for the static GitHub Pages build.
import initSqlJs from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { Buf, bytesOf } from './buffer';

const DB_KEY = 'kv-pages-db-v2';
const COOKIE_KEY = 'kv-pages-cookie-v1';

function u8ToBase64(u8: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk) as unknown as number[]);
  }
  return btoa(bin);
}

function base64ToU8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function loadSavedDb(): Uint8Array | null {
  try {
    const raw = localStorage.getItem(DB_KEY);
    return raw ? base64ToU8(raw) : null;
  } catch {
    return null;
  }
}

function persistDb(force = false): void {
  const sqlDb = (globalThis as any).__KV_SQLDB;
  if (!sqlDb) return;
  if (!force && !(globalThis as any).__KV_DIRTY) return;
  try {
    const bytes: Uint8Array = sqlDb.db.export();
    localStorage.setItem(DB_KEY, u8ToBase64(bytes));
    (globalThis as any).__KV_DIRTY = false;
  } catch (error) {
    console.warn('[khan-villa] could not persist demo database to localStorage', error);
  }
}

function readCookies(): Record<string, string> {
  try {
    const raw = localStorage.getItem(COOKIE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function cookieHeader(): string {
  const jar = readCookies();
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function applySetCookie(header: string): void {
  const first = header.split(';')[0];
  const eq = first.indexOf('=');
  if (eq < 0) return;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) return;
  const jar = readCookies();
  if (!value || /max-age=0/i.test(header)) delete jar[name];
  else jar[name] = value;
  try {
    localStorage.setItem(COOKIE_KEY, JSON.stringify(jar));
  } catch {
    /* ignore */
  }
}

function makeResponse(status: number, headers: Array<[string, string]>, body: Uint8Array): Response {
  const h = new Headers();
  for (const [k, v] of headers) {
    if (k.toLowerCase() === 'set-cookie') h.append(k, v);
    else h.set(k, v);
  }
  return new Response(body.length ? (body as unknown as BodyInit) : null, { status, headers: h });
}

function errorPayload(serverMod: any, error: any): { status: number; payload: Record<string, unknown> } {
  if (serverMod.HttpError && error instanceof serverMod.HttpError) {
    return { status: error.status, payload: { error: error.message, ...(error.extra || {}) } };
  }
  if (error && typeof error === 'object' && typeof error.status === 'number' && 'message' in error && error.name === 'HttpError') {
    return { status: error.status, payload: { error: error.message, ...(error.extra || {}) } };
  }
  console.error('[api-error]', error);
  return { status: 500, payload: { error: 'خطای داخلی سرور نمایشی' } };
}

function callApi(serverMod: any, method: string, url: URL, bodyText: string): Promise<Response> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (resp: Response) => {
      if (settled) return;
      settled = true;
      resolve(resp);
    };
    const listeners: Record<string, Array<(arg?: any) => void>> = {};
    const req: any = {
      method,
      url: url.pathname + url.search,
      headers: {
        host: location.host,
        cookie: cookieHeader(),
        ...(bodyText ? { 'content-type': 'application/json' } : {}),
      },
      on(event: string, cb: (arg?: any) => void) {
        (listeners[event] ||= []).push(cb);
        return req;
      },
      destroy() {},
    };

    let status = 200;
    const headers: Array<[string, string]> = [];
    let ended = false;
    const pushHeader = (k: string, v: unknown) => {
      if (Array.isArray(v)) v.forEach((x) => headers.push([k, String(x)]));
      else if (v !== undefined && v !== null) headers.push([k, String(v)]);
    };
    const res: any = {
      headersSent: false,
      statusCode: 200,
      writeHead(code: number, hdrs?: any) {
        status = code;
        res.statusCode = code;
        res.headersSent = true;
        if (hdrs && typeof hdrs === 'object') {
          for (const k of Object.keys(hdrs)) pushHeader(k, hdrs[k]);
        }
        return res;
      },
      setHeader(k: string, v: unknown) {
        pushHeader(k, v);
      },
      getHeader(k: string) {
        const found = headers.find(([hk]) => hk.toLowerCase() === k.toLowerCase());
        return found?.[1];
      },
      end(body?: unknown) {
        if (ended) return;
        ended = true;
        for (const [k, v] of headers) {
          if (k.toLowerCase() === 'set-cookie') applySetCookie(v);
        }
        finish(makeResponse(status, headers, bytesOf(body)));
      },
    };

    const fail = (error: unknown) => {
      if (res.headersSent) {
        finish(makeResponse(status, headers, new Uint8Array(0)));
        return;
      }
      const { status: errStatus, payload } = errorPayload(serverMod, error);
      res.writeHead(errStatus, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };

    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(serverMod.handleApi(req, res, url));
    } catch (error) {
      fail(error);
      return;
    }
    pending.then(
      () => undefined,
      (error) => fail(error),
    );

    queueMicrotask(() => {
      try {
        if (bodyText) {
          const data = new TextEncoder().encode(bodyText);
          for (const cb of listeners.data || []) cb(data);
        }
        for (const cb of listeners.end || []) cb();
      } catch (error) {
        fail(error);
      }
    });
  });
}

function installFetch(serverMod: any): void {
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: any, init?: any): Promise<Response> => {
    let urlStr = '';
    if (typeof input === 'string') urlStr = input;
    else if (input instanceof URL) urlStr = input.href;
    else if (input && typeof input.url === 'string') urlStr = input.url;
    let url: URL;
    try {
      url = new URL(urlStr, location.href);
    } catch {
      return originalFetch(input, init);
    }
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
      return originalFetch(input, init);
    }
    const method = String(init?.method || 'GET').toUpperCase();
    let bodyText = '';
    if (init?.body != null) {
      bodyText = typeof init.body === 'string' ? init.body : String(init.body);
    }
    let response: Response;
    try {
      response = await callApi(serverMod, method, url, bodyText);
    } finally {
      persistDb();
    }
    return response;
  };
}

export async function initStaticApi(): Promise<void> {
  const g = globalThis as any;
  if (!g.process) g.process = { env: {}, argv: [], platform: 'browser', version: '' };
  g.Buffer = Buf;
  g.__KV_LOAD_SAVED = loadSavedDb;
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  g.__SQLJS = SQL;
  // @ts-ignore -- plain ESM server module bundled by Vite
  const serverMod: any = await import('../../server/index.mjs');
  g.__KV_SERVER = serverMod;
  installFetch(serverMod);
  persistDb(true);
  window.addEventListener('pagehide', () => persistDb());
}
