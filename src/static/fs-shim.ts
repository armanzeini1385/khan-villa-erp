import schemaSql from '../../server/schema.sql?raw';

const fsShim = {
  readFileSync(p: unknown): string {
    if (String(p).endsWith('schema.sql')) return schemaSql;
    throw new Error(`fs.readFileSync is not available in browser runtime: ${String(p)}`);
  },
  existsSync(): boolean {
    return false;
  },
  mkdirSync(): void {},
  statSync(): { isFile: () => boolean; isDirectory: () => boolean } {
    return { isFile: () => false, isDirectory: () => false };
  },
  readdirSync(): string[] {
    return [];
  },
  writeFileSync(): void {},
};

export default fsShim;
export const readFileSync = fsShim.readFileSync;
export const existsSync = fsShim.existsSync;
export const mkdirSync = fsShim.mkdirSync;
