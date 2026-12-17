declare module 'sql.js' {
  const initSqlJs: (config?: Record<string, unknown>) => Promise<any>;
  export default initSqlJs;
}

declare module '*.wasm?url' {
  const url: string;
  export default url;
}

declare module '*?raw' {
  const content: string;
  export default content;
}

interface ImportMetaEnv {
  readonly BASE_URL: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __STATIC_API__: boolean;
