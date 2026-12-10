import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/server";

export const aerialResourceUri = "ui://faisabilis/aerial-v1.html";
const mimeType = "text/html;profile=mcp-app";
const bundle = readFileSync(new URL("../../dist/ui/aerial.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>IGN aerial photo</title>
  <style>
    :root { color-scheme: light dark; font: 12px/1.4 system-ui, sans-serif; }
    body { margin: 0; }
    figure { margin: 0; }
    img { display: block; width: 100%; height: auto; max-height: 420px; object-fit: contain; border-radius: 8px; }
    figcaption, p { margin: 6px 0 0; color: GrayText; }
  </style>
</head>
<body>
  <figure id="photo" hidden>
    <img id="aerial-image" width="900" height="700" alt="">
    <figcaption>IGN aerial photography</figcaption>
  </figure>
  <p id="photo-unavailable" hidden>Aerial photo unavailable.</p>
  <script type="module">${bundle}</script>
</body>
</html>`;

export function registerAerialPreview(server: McpServer, photoOrigin: string): void {
  server.registerResource("faisabilis-aerial-photo", aerialResourceUri, { mimeType }, async () => ({
    contents: [{
      uri: aerialResourceUri,
      mimeType,
      text: html,
      _meta: { ui: { csp: { resourceDomains: [photoOrigin], connectDomains: [] } } },
    }],
  }));
}
