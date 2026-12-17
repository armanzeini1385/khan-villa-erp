// Minimal Buffer for the in-browser API runtime (only the surface server/*.mjs uses).

function toHex(u8: Uint8Array): string {
  let out = '';
  for (let i = 0; i < u8.length; i++) out += u8[i].toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.length % 2 ? hex.slice(0, -1) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class Buf {
  u8: Uint8Array;
  constructor(u8: Uint8Array) {
    this.u8 = u8;
  }
  get length(): number {
    return this.u8.length;
  }
  toString(enc: string = 'utf8'): string {
    if (enc === 'hex') return toHex(this.u8);
    if (enc === 'base64') return btoa(String.fromCharCode(...this.u8));
    return decoder.decode(this.u8);
  }
  static from(input: unknown, enc?: string): Buf {
    if (input instanceof Buf) return input;
    if (typeof input === 'string') return new Buf(enc === 'hex' ? fromHex(input) : encoder.encode(input));
    if (input instanceof Uint8Array) return new Buf(input);
    if (input instanceof ArrayBuffer) return new Buf(new Uint8Array(input));
    if (ArrayBuffer.isView(input)) return new Buf(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
    if (Array.isArray(input)) return new Buf(Uint8Array.from(input));
    throw new TypeError('Unsupported Buffer input');
  }
  static concat(list: Array<Buf | Uint8Array>, total?: number): Buf {
    const parts = list.map((p) => (p instanceof Buf ? p.u8 : p));
    const len = total ?? parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(len);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return new Buf(out.subarray(0, off));
  }
  static isBuffer(x: unknown): boolean {
    return x instanceof Buf || x instanceof Uint8Array;
  }
  static byteLength(x: Buf | string): number {
    return typeof x === 'string' ? encoder.encode(x).length : x.u8.length;
  }
}

export function bytesOf(x: unknown): Uint8Array {
  if (x instanceof Buf) return x.u8;
  if (x instanceof Uint8Array) return x;
  if (typeof x === 'string') return encoder.encode(x);
  if (x == null) return new Uint8Array(0);
  return new Uint8Array(0);
}
