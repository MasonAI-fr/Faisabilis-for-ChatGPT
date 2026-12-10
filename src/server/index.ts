import { readConfig } from "./config.js";
import { createFaisabilisServer } from "./http.js";

const config = readConfig();
const { http, store } = createFaisabilisServer(config);

http.once("close", () => store.close());
http.listen(config.port, "127.0.0.1", () => {
  console.log(`Faisabilis is listening on 127.0.0.1:${config.port}.`);
});
