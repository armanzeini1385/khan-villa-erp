const urlShim = {
  fileURLToPath(input: string | URL): string {
    const s = String(input);
    try {
      return decodeURIComponent(new URL(s).pathname);
    } catch {
      return s;
    }
  },
};

export default urlShim;
export const fileURLToPath = urlShim.fileURLToPath;
