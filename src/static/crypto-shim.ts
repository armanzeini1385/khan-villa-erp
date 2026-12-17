import { Buf } from './buffer';
import { sha256Bytes } from './sha256';

const enc = new TextEncoder();

function toBytes(x: unknown): Uint8Array {
  if (x instanceof Buf) return x.u8;
  if (x instanceof Uint8Array) return x;
  return enc.encode(String(x));
}

const SCRYPT_ROUNDS = 2048;

function derive(password: string, salt: string): Uint8Array {
  const pw = enc.encode(password);
  const sa = enc.encode(salt);
  const joined = new Uint8Array(sa.length + 1 + pw.length);
  joined.set(sa, 0);
  joined[sa.length] = 0;
  joined.set(pw, sa.length + 1);
  let block = joined;
  let out = sha256Bytes(block);
  for (let i = 1; i < SCRYPT_ROUNDS; i++) {
    const next = new Uint8Array(out.length + block.length);
    next.set(out, 0);
    next.set(block, out.length);
    out = sha256Bytes(next);
  }
  return out;
}

const cryptoShim = {
  randomBytes(n: number): Buf {
    const u8 = new Uint8Array(n);
    globalThis.crypto.getRandomValues(u8);
    return new Buf(u8);
  },
  createHash(_alg: string) {
    const parts: Uint8Array[] = [];
    const api = {
      update(data: unknown) {
        parts.push(toBytes(data));
        return api;
      },
      digest(encoding?: string) {
        const merged = Buf.concat(parts.map((p) => new Buf(p)));
        const hash = sha256Bytes(merged.u8);
        return encoding === 'hex' ? Buf.from(hash).toString('hex') : new Buf(hash);
      },
    };
    return api;
  },
  scryptSync(password: unknown, salt: unknown, keylen: number): Buf {
    const out = derive(String(password), String(salt));
    return new Buf(out.subarray(0, keylen));
  },
  timingSafeEqual(a: unknown, b: unknown): boolean {
    const x = toBytes(a);
    const y = toBytes(b);
    if (x.length !== y.length) return false;
    let diff = 0;
    for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
    return diff === 0;
  },
};

export default cryptoShim;
