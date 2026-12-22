import { defineConfig } from "vite";
import { workerBridge } from "./workerBridge";

export default defineConfig({
  plugins: [workerBridge()],
  server: {
    watch: {
      // Tauri watches Rust sources. Cargo locks generated binaries on Windows.
      ignored: ["**/src-tauri/**"],
    },
  },
});
