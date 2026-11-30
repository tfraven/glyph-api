import { handleRequest } from "../dist/router.js";

export default function handler(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  const route = url.searchParams.get("__glyph_route");

  if (route !== null) {
    const segments = route.split("/");
    const safeRoute = segments.length > 0
      && segments.every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment) && segment !== "." && segment !== "..");

    if (safeRoute) {
      url.pathname = "/api/" + route;
      url.searchParams.delete("__glyph_route");
      req.url = url.pathname + url.search;
    }
  }

  return handleRequest(req, res);
}
