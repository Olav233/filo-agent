import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import process from "node:process";
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
const host = process.env.TAURI_DEV_HOST;

// What pdf.js reads while drawing: character maps, stand-in fonts and image decoders. They are
// served and shipped from its package under pdfjs/.
const PDF_FOLDERS = ["cmaps", "standard_fonts", "wasm"];
const pdfPackage = join(import.meta.dirname, "node_modules/pdfjs-dist");
const pdfFiles = {
  name: "pdfjs-files",
  configureServer(server) {
    server.middlewares.use("/pdfjs", (request, response, next) => {
      const [, folder, name] = new URL(request.url, "http://localhost").pathname.split("/");
      if (!PDF_FOLDERS.includes(folder) || !name) return next();
      response.setHeader("Content-Type", extname(name) === ".js" ? "text/javascript" : "application/octet-stream");
      createReadStream(join(pdfPackage, folder, basename(name))).on("error", () => { response.statusCode = 404; response.end(); }).pipe(response);
    });
  },
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "pdfjs/LICENSE", source: readFileSync(join(pdfPackage, "LICENSE")) });
    for (const folder of PDF_FOLDERS) for (const name of readdirSync(join(pdfPackage, folder))) {
      if (name.endsWith(".wasm") || name.startsWith("quickjs")) continue; // unused, see src/lib/pdf.js
      this.emitFile({ type: "asset", fileName: `pdfjs/${folder}/${name}`, source: readFileSync(join(pdfPackage, folder, name)) });
    }
  },
};

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [vue(), pdfFiles],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
