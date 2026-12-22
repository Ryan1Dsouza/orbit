import { defineConfig } from "vite";

export default defineConfig({
  server: {
    watch: {
      // Tauri watches Rust sources. Cargo locks generated binaries on Windows.
      ignored: ["**/src-tauri/**"],
    },
  },
});
