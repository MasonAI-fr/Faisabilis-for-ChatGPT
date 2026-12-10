import { App } from "@modelcontextprotocol/ext-apps";
import type { CheckPlot } from "../shared/contracts.js";

const figure = document.querySelector<HTMLElement>("#photo");
const photo = document.querySelector<HTMLImageElement>("#aerial-image");
const unavailable = document.querySelector<HTMLElement>("#photo-unavailable");

if (figure && photo && unavailable) {
  const app = new App({ name: "Faisabilis aerial photo", version: "1.0.0" });

  photo.addEventListener("error", () => {
    figure.hidden = true;
    unavailable.hidden = false;
  });
  app.ontoolresult = ({ isError, structuredContent }) => {
    const plot = (structuredContent as Partial<CheckPlot> | undefined)?.plot;
    const source = plot?.aerial_url;
    if (isError || !source) {
      figure.hidden = true;
      unavailable.hidden = Boolean(isError);
      return;
    }
    photo.alt = `IGN aerial photo of the plot in ${plot.commune}`;
    photo.src = source;
    figure.hidden = false;
    unavailable.hidden = true;
  };
  await app.connect();
}
