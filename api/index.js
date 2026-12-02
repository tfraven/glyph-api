import { handleRequest } from "../dist/router.js";

export function rewriteVercelUrl(rawUrl) {
  const original = rawUrl || "/";
  const url = new URL(original, "http://localhost");
  const routes = url.searchParams.getAll("__glyph_route");

  if (routes.length === 1) {
    const route = routes[0];
    const normalizedRoute = route.replace(/^\/+|\/+$/g, "");
    const segments = normalizedRoute === "" ? [] : normalizedRoute.split("/");
    const safeRoute = segments.length > 0
      && segments.every((segment) => /^[A-Za-z0-9_.:@~-]+$/.test(segment) && segment !== "." && segment !== "..");

    if (safeRoute) {
      url.pathname = "/api/" + segments.map((segment) => encodeURIComponent(segment)).join("/");
      const rawQuery = original.split("?", 2)[1]?.split("#", 1)[0] ?? "";
      const preserved = rawQuery.split("&").filter((parameter) => {
        const rawName = parameter.split("=", 1)[0] ?? "";
        try { return decodeURIComponent(rawName.replace(/\+/g, " ")) !== "__glyph_route"; }
        catch { return true; }
      }).join("&");
      return url.pathname + (preserved ? `?${preserved}` : "");
    }
  }

  return original;
}

export default function handler(req, res) {
  req.url = rewriteVercelUrl(req.url);
  return handleRequest(req, res);
}
