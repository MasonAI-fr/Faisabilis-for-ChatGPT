import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const licenseFile = "licenses.md";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: false,
  plugins: [viteSingleFile(), {
    name: "inline-study-licenses",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const html = bundle["app.html"];
        const license = bundle[licenseFile];
        if (html?.type !== "asset" || license?.type !== "asset" || typeof license.source !== "string") {
          this.error("Expected an HTML bundle and its dependency licenses.");
        }
        html.source += `\n<!--\n${license.source.replaceAll("-->", "--&gt;")}\n-->\n`;
        delete bundle[licenseFile];
      },
    },
  }],
  build: {
    outDir: "../../dist/app",
    emptyOutDir: true,
    license: { fileName: licenseFile },
    rollupOptions: { input: fileURLToPath(new URL("app.html", import.meta.url)) },
  },
});
