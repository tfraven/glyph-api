const fs = require("node:fs");
const path = require("node:path");

const source = path.resolve("assets");
const target = path.resolve("dist", "assets");
fs.mkdirSync(target, { recursive: true });
for (const file of ["glyph-answers.bin", "glyph-guesses.bin", "glyph-eligible-answers.txt", "glyph-eligible-guesses.txt"]) {
  fs.copyFileSync(path.join(source, file), path.join(target, file));
}
