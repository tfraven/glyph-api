import { createServer } from "node:http";
import { handleRequest } from "./server.js";
const port = Number(process.env.PORT ?? 8080);
createServer((req, res) => { void handleRequest(req, res); }).listen(port, "0.0.0.0", () => {
    console.log(`Glyph API listening on ${port}`);
});
