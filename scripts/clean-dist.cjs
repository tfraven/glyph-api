const fs = require("node:fs");
const path = require("node:path");

fs.rmSync(path.resolve("dist"), { recursive: true, force: true });
