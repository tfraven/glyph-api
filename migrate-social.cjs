const fs = require("node:fs");
const ts = require("C:/Users/sajid/Documents/glyph/functions/node_modules/typescript");

const sourcePath = "C:/Users/sajid/Documents/glyph/functions/src/social.ts";
const targetPath = "C:/Users/sajid/Documents/glyph-web/api/src/social.ts";
const source = fs.readFileSync(sourcePath, "utf8");
const sourceFile = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const edits = [];

for (const statement of sourceFile.statements) {
  if (!ts.isVariableStatement(statement) || statement.declarationList.declarations.length !== 1) continue;
  const declaration = statement.declarationList.declarations[0];
  if (!ts.isIdentifier(declaration.name) || !declaration.initializer || !ts.isCallExpression(declaration.initializer)) continue;
  const call = declaration.initializer;
  const callName = ts.isIdentifier(call.expression) ? call.expression.text : "";
  let callback;
  if (callName === "onCall") callback = call.arguments[0];
  else if (callName === "onSchedule") callback = call.arguments[1];
  else continue;
  if (!callback || !ts.isArrowFunction(callback) || !ts.isBlock(callback.body)) {
    throw new Error(`Expected a block callback for ${declaration.name.text}`);
  }
  const requestParams = callName === "onCall" ? "request: ApiRequest" : "";
  const replacement = `export async function ${declaration.name.text}(${requestParams}) ${callback.body.getText(sourceFile)}`;
  edits.push({ start: statement.getStart(sourceFile), end: statement.getEnd(), replacement });
}

let output = source;
for (const edit of edits.sort((a, b) => b.start - a.start)) {
  output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
}
output = output
  .replace('import { HttpsError, onCall } from "firebase-functions/v2/https";', 'import { ApiError as HttpsError, type ApiRequest } from "./errors.js";')
  .replace('import { onSchedule } from "firebase-functions/v2/scheduler";\n', "");
if (output.includes("onCall(") || output.includes("onSchedule(")) throw new Error("Firebase function wrappers remain in generated source.");
fs.writeFileSync(targetPath, output);
console.log(`Migrated ${edits.length} handlers to ${targetPath}`);
