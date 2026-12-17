function normalize(p: string): string {
  const abs = p.startsWith('/');
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else if (!abs) parts.push('..');
    } else parts.push(seg);
  }
  return (abs ? '/' : '') + parts.join('/') || (abs ? '/' : '.');
}

const pathShim = {
  sep: '/',
  delimiter: ':',
  normalize,
  resolve(...segs: string[]): string {
    let out = '';
    for (let i = segs.length - 1; i >= 0; i--) {
      const s = String(segs[i] || '');
      if (!s) continue;
      out = out ? `${s}/${out}` : s;
      if (s.startsWith('/')) break;
    }
    if (!out.startsWith('/')) out = `/${out}`;
    return normalize(out);
  },
  join(...segs: string[]): string {
    return normalize(segs.filter((s) => s !== '' && s != null).join('/')) || '.';
  },
  dirname(p: string): string {
    const s = String(p).replace(/\/+$/, '');
    const idx = s.lastIndexOf('/');
    if (idx < 0) return '.';
    if (idx === 0) return '/';
    return s.slice(0, idx);
  },
  basename(p: string, ext?: string): string {
    const s = String(p).replace(/\/+$/, '');
    const base = s.slice(s.lastIndexOf('/') + 1);
    if (ext && base.endsWith(ext)) return base.slice(0, -ext.length);
    return base;
  },
  extname(p: string): string {
    const base = pathShim.basename(p);
    const idx = base.lastIndexOf('.');
    return idx > 0 ? base.slice(idx) : '';
  },
};

export default pathShim;
