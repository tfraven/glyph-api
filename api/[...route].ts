import type { IncomingMessage, ServerResponse } from "node:http";
import { handleRequest } from "../dist/server.js";

export default function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return handleRequest(req, res);
}
