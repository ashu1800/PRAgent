/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" swaps the Tauri IPC bridge for in-browser fixtures (src/mocks). */
  readonly VITE_MOCK_IPC?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
