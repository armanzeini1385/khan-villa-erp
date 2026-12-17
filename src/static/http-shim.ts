const httpShim = {
  createServer(): { listen: (...args: any[]) => unknown; close: () => void } {
    const server = {
      listen(...args: any[]) {
        const cb = args.find((a) => typeof a === 'function');
        if (cb) cb();
        return server;
      },
      close() {},
    };
    return server;
  },
  STATUS_CODES: {} as Record<number, string>,
};

export default httpShim;
