// Serves ../www on 127.0.0.1. nginx proxies to it; nothing else touches the files.
const port = Number(process.env.PORT ?? 1338);
const root = new URL("../www/", import.meta.url).pathname;

function opensearch(req: Request) {
  const host = req.headers.get("host") ?? `127.0.0.1:${port}`;
  // Host goes into the XML template, so only allow hostname/IP characters.
  if (!/^[A-Za-z0-9._\-:\[\]]+$/.test(host)) return new Response("bad request", { status: 400 });
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const scheme = forwarded === "https" ? "https" : "http";
  const template = `${scheme}://${host}/?q={searchTerms}`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>ununduck</ShortName>
  <Description>Kagi bangs, resolved on this device. Searches with no bang go to your chosen engine.</Description>
  <InputEncoding>UTF-8</InputEncoding>
  <Url type="text/html" method="get" template="${template}"/>
</OpenSearchDescription>
`;
  return new Response(xml, {
    headers: {
      "content-type": "application/opensearchdescription+xml; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    let rel: string;
    try {
      rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
    } catch {
      return new Response("bad request", { status: 400 });
    }

    if (pathname === "/opensearch.xml") return opensearch(req);

    const path = new URL(rel, `file://${root}`).pathname;
    // Refuse anything that resolves outside www/.
    if (!path.startsWith(root)) return new Response("not found", { status: 404 });

    const file = Bun.file(path);
    if (!(await file.exists())) return new Response("not found", { status: 404 });

    // Revalidate every time: sw.js/resolve.js must pick up new builds, and bangs.json is
    // refreshed weekly. The ETag lets clients (and the landing page's HEAD check) tell
    // whether anything changed without downloading the file.
    const etag = `"${file.lastModified.toString(36)}-${file.size.toString(36)}"`;
    const headers = { "cache-control": "no-cache", etag };
    if (req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(file, { headers });
  },
});

console.log(`ununduck serving ${root} on 127.0.0.1:${port}`);
