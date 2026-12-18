#!/usr/bin/env bun
// Discover a site's search endpoint the way browsers do (OpenSearch description
// metadata first, HTML search forms as a fallback) and add it as a custom bang.
//
// Usage: bun run bin/add-bang.ts <site-url> [--trigger <bang>] [--replace]
//        [--dry-run] [--json] [--no-publish]

import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const customFile = process.env.CUSTOM_FILE ?? join(root, "custom-bangs.json");

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 ununduck/add-bang";

type InputInfo = {
  type: string;
  name: string;
  id: string;
  placeholder: string;
};

type FormInfo = {
  action: string;
  method: string;
  role: string;
  id: string;
  class: string;
  inputs: InputInfo[];
};

type LinkInfo = {
  rel: string;
  type: string;
  href: string;
  title: string;
};

type Found = { url: string; source: "opensearch" | "form"; name?: string };

function parseArgs(argv: string[]) {
  const opts = {
    site: "",
    trigger: "",
    replace: false,
    dryRun: false,
    json: false,
    publish: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--replace") opts.replace = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--no-publish") opts.publish = false;
    else if (arg === "--trigger") opts.trigger = argv[++i] ?? "";
    else if (arg.startsWith("--trigger=")) opts.trigger = arg.slice("--trigger=".length);
    else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    else if (!opts.site) opts.site = arg;
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (!opts.site) throw new Error("usage: bun run bin/add-bang.ts <site-url> [options]");
  if (opts.trigger && !/^[^\s!]+$/.test(opts.trigger)) {
    throw new Error(`invalid trigger: ${opts.trigger}`);
  }
  return opts;
}

async function fetchText(url: string, accept: string, timeoutMs = 15_000) {
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { url: res.url || url, text: await res.text() };
}

function decodeEntities(value: string) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : "";
  });
}

function parseAttributes(raw: string) {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  for (const m of raw.matchAll(re)) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

// Turn an OpenSearch URL template into a bang URL: keep {searchTerms} as {{{s}}},
// drop optional parameters (`{name?}`), and blank out any other placeholders.
function openSearchTemplate(template: string): string | null {
  if (!/\{searchTerms\}/i.test(template)) return null;
  const qIndex = template.indexOf("?");
  const base = qIndex < 0 ? template.split("#")[0] : template.slice(0, qIndex);
  const query = qIndex < 0 ? "" : template.slice(qIndex + 1).split("#")[0];
  const params = query
    .split("&")
    .filter((part) => part && !/\{[^{}]*\?\}/.test(part))
    .map((part) =>
      part
        .replace(/\{searchTerms\}/gi, "\u0000")
        .replace(/\{[^{}]*\}/g, "")
        .replace("\u0000", "{{{s}}}")
        .replace(/^([^=]*)=$/, ""),
    )
    .filter((part) => !part.endsWith("="));
  return base + (params.length ? `?${params.join("&")}` : "");
}

function parseOpenSearch(xml: string): { template: string; name?: string } | null {
  const nameMatch = xml.match(/<ShortName[^>]*>([\s\S]*?)<\/ShortName>/i);
  const name = nameMatch ? decodeEntities(nameMatch[1].replace(/<[^>]*>/g, "").trim()) : undefined;
  const candidates: { template: string; rank: number }[] = [];
  for (const match of xml.matchAll(/<Url\b([^>]*?)\/?>/gi)) {
    const attrs = parseAttributes(match[1]);
    if ((attrs.method ?? "get").toLowerCase() !== "get") continue;
    if (attrs.type && attrs.type.toLowerCase() !== "text/html") continue;
    const template = openSearchTemplate(attrs.template ?? "");
    if (!template) continue;
    let rank = 0;
    if (attrs.type?.toLowerCase() === "text/html") rank += 2;
    if (attrs.rel?.toLowerCase() === "results") rank += 2;
    else if (!attrs.rel) rank += 1;
    candidates.push({ template, rank });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.rank - a.rank);
  return { template: candidates[0].template, name };
}

async function scanHtml(html: string, pageUrl: string) {
  const links: LinkInfo[] = [];
  const forms: FormInfo[] = [];
  let baseHref: string | null = null;
  let currentForm: FormInfo | null = null;

  const rewriter = new HTMLRewriter()
    .on("base", {
      element(el) {
        if (baseHref === null) baseHref = el.getAttribute("href");
      },
    })
    .on("link", {
      element(el) {
        links.push({
          rel: el.getAttribute("rel") ?? "",
          type: el.getAttribute("type") ?? "",
          href: el.getAttribute("href") ?? "",
          title: el.getAttribute("title") ?? "",
        });
      },
    })
    .on("form", {
      element(el) {
        const form: FormInfo = {
          action: el.getAttribute("action") ?? "",
          method: (el.getAttribute("method") ?? "get").trim().toLowerCase(),
          role: el.getAttribute("role") ?? "",
          id: el.getAttribute("id") ?? "",
          class: el.getAttribute("class") ?? "",
          inputs: [],
        };
        forms.push(form);
        currentForm = form;
      },
    })
    .on("input", {
      element(el) {
        if (!currentForm) return;
        currentForm.inputs.push({
          type: (el.getAttribute("type") ?? "text").trim().toLowerCase(),
          name: el.getAttribute("name") ?? "",
          id: el.getAttribute("id") ?? "",
          placeholder: el.getAttribute("placeholder") ?? "",
        });
      },
    });

  await rewriter.transform(new Response(html)).text();
  let base = pageUrl;
  if (baseHref) {
    try {
      base = new URL(baseHref, pageUrl).href;
    } catch {
      base = pageUrl;
    }
  }
  return { base, links, forms };
}

async function discoverOpenSearch(base: string, links: LinkInfo[]): Promise<Found | null> {
  const descriptions = links.filter((link) => {
    const rel = link.rel.toLowerCase().split(/\s+/);
    if (!rel.includes("search")) return false;
    if (!link.href) return false;
    return (
      link.type.toLowerCase().includes("opensearchdescription") ||
      /opensearch/i.test(link.href) ||
      link.type.toLowerCase().includes("application/xml") ||
      link.type.toLowerCase().includes("text/xml")
    );
  });
  for (const link of descriptions) {
    let href: string;
    try {
      href = new URL(link.href, base).href;
    } catch {
      continue;
    }
    try {
      const { text } = await fetchText(href, "application/opensearchdescription+xml, application/xml, text/xml");
      const parsed = parseOpenSearch(text);
      if (parsed) {
        return {
          url: parsed.template,
          source: "opensearch",
          name: parsed.name || link.title || undefined,
        };
      }
    } catch {
      // Try the next description link, then fall back to forms.
    }
  }
  return null;
}

function buildFormUrl(base: string, form: FormInfo, input: InputInfo): string | null {
  const action = form.action.trim();
  if (/^(javascript|mailto|tel|data):/i.test(action)) return null;
  if (!input.name) return null;
  let url: URL;
  try {
    url = new URL(action || base, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const pairs = [...url.searchParams.entries()].filter(([key]) => key !== input.name);
  pairs.push([input.name, "{{{s}}}"]);
  const query = pairs
    .map(([key, value]) =>
      `${encodeURIComponent(key)}=${value === "{{{s}}}" ? value : encodeURIComponent(value)}`,
    )
    .join("&");
  return `${url.origin}${url.pathname}?${query}`;
}

const TEXT_TYPES: Record<string, true> = { "": true, text: true, search: true };

function scoreCandidate(form: FormInfo, input: InputInfo) {
  if (form.method !== "get") return -1;
  if (!Object.hasOwn(TEXT_TYPES, input.type)) return -1;
  if (!input.name) return -1;
  if (form.inputs.some((field) => field.type === "password" || field.type === "file")) return -1;

  const name = input.name.toLowerCase();
  const hints = `${input.name} ${input.id} ${input.placeholder}`.toLowerCase();
  const formHints = `${form.action} ${form.id} ${form.class}`.toLowerCase();
  let score = 0;

  if (input.type === "search") score += 4;
  if (/^(q|s|query|search|search_query|searchquery|search_term|searchterm|term|terms|keyword|keywords|k|text|word|wd|qs)$/.test(name)) {
    score += 3;
  } else if (/(search|query|find|keyword|term)/.test(hints)) {
    score += 2;
  }
  if (/(search|find|look up|what are you looking)/.test(input.placeholder.toLowerCase())) score += 2;
  if (form.role === "search") score += 3;
  if (/(search|find|query|results)/.test(formHints)) score += 2;
  if (form.inputs.filter((field) => Object.hasOwn(TEXT_TYPES, field.type)).length === 1) score += 1;
  if (/(email|mail|login|signin|sign-in|password|subscribe|newsletter)/.test(`${formHints} ${hints}`)) {
    score -= 4;
  }
  return score;
}

function discoverForm(base: string, forms: FormInfo[]): Found | null {
  let best: { score: number; url: string } | null = null;
  let bestName: string | undefined;
  for (const form of forms) {
    for (const input of form.inputs) {
      const score = scoreCandidate(form, input);
      if (score < 3) continue;
      const url = buildFormUrl(base, form, input);
      if (!url) continue;
      if (!best || score > best.score) {
        best = { score, url };
        bestName = input.placeholder || input.name;
      }
    }
  }
  return best ? { url: best.url, source: "form", name: bestName } : null;
}

function defaultTrigger(hostname: string) {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  const labels = host.split(".");
  const skip = new Set(["www", "m", "mobile", "search", "en"]);
  let label = labels[0] ?? host;
  if (skip.has(label) && labels.length > 1) label = labels[1] ?? label;
  const trigger = label.replace(/[^a-z0-9]/g, "");
  return trigger || "site";
}

async function readCustomBangs() {
  const file = Bun.file(customFile);
  if (!(await file.exists())) return [] as Record<string, unknown>[];
  const parsed = await file.json();
  if (!Array.isArray(parsed)) throw new Error(`${customFile} is not a JSON array`);
  return parsed as Record<string, unknown>[];
}

function triggersOf(entry: Record<string, unknown>) {
  const list: string[] = [];
  if (typeof entry.t === "string") list.push(entry.t.toLowerCase());
  if (Array.isArray(entry.ts)) {
    for (const alias of entry.ts) if (typeof alias === "string") list.push(alias.toLowerCase());
  }
  return list;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let siteUrl: URL;
  try {
    siteUrl = new URL(opts.site.includes("://") ? opts.site : `https://${opts.site}`);
  } catch {
    throw new Error(`invalid site URL: ${opts.site}`);
  }
  if (siteUrl.protocol !== "http:" && siteUrl.protocol !== "https:") {
    throw new Error(`unsupported URL scheme: ${siteUrl.protocol}`);
  }

  const page = await fetchText(siteUrl.href, "text/html,application/xhtml+xml");
  const { base, links, forms } = await scanHtml(page.text, page.url);
  const found = (await discoverOpenSearch(base, links)) ?? discoverForm(base, forms);
  if (!found) {
    throw new Error(
      "no search engine found: the page has no OpenSearch description link and no recognizable GET search form",
    );
  }

  const siteHost = new URL(page.url).hostname;
  const trigger = (opts.trigger || defaultTrigger(siteHost)).toLowerCase();
  const entry = { t: trigger, u: found.url, d: siteHost.toLowerCase().replace(/^www\./, "") };

  const bangs = await readCustomBangs();
  const conflict = bangs.findIndex((bang) => triggersOf(bang).includes(trigger));
  if (conflict >= 0 && !opts.replace) {
    throw new Error(
      `bang !${trigger} already exists in ${customFile} (use --trigger <other> or --replace)`,
    );
  }
  if (conflict >= 0) bangs[conflict] = entry;
  else bangs.push(entry);

  if (!opts.dryRun) {
    await Bun.write(customFile, `${JSON.stringify(bangs, null, 2)}\n`);
  }

  if (opts.json) {
    console.log(JSON.stringify({ ...entry, source: found.source, name: found.name, written: !opts.dryRun }, null, 2));
  } else {
    const via = found.source === "opensearch" ? "OpenSearch metadata" : "HTML search form";
    console.log(`found search endpoint via ${via}: ${found.url}${found.name ? ` (${found.name})` : ""}`);
    console.log(`${opts.dryRun ? "would add" : "added"} bang !${trigger} -> ${found.url} in ${customFile}`);
  }

  if (opts.dryRun || !opts.publish) return;
  const publish = Bun.spawnSync(["sh", join(root, "bin/update-bangs.sh")], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (publish.exitCode !== 0) {
    console.error("custom-bangs.json was updated, but publishing failed (see above); rerun bin/update-bangs.sh");
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`add-bang: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
