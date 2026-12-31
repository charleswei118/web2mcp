import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { buildRegistry, validateConnector } from "../src/registry.js";
import { buildRequest } from "../src/executor.js";
import { handleRpc } from "../src/mcp.js";
import { render, pick, project, OMIT } from "../src/template.js";

const rpc = (body, env = {}, headers = {}) =>
  worker.fetch(
    new Request("https://gw.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env,
  );

test("templates keep types, drop missing optionals, read secrets", () => {
  assert.equal(render("{n}", { n: 3 }), 3);
  assert.equal(render("{n}", {}), OMIT);
  assert.deepEqual(render({ a: "{x}", b: "k={x}" }, { x: "1" }), { a: "1", b: "k=1" });
  assert.equal(render("Bearer ${TOKEN}", {}, { TOKEN: "t" }), "Bearer t");
  assert.throws(() => render("${NOPE}", {}, {}), /Missing secret/);
  assert.deepEqual(render({ h: "Bearer ${?NOPE}", k: 1 }, {}, {}), { k: 1 });
  assert.equal(render("Bearer ${?T}", {}, { T: "x" }), "Bearer x");
});

test("pick / project", () => {
  const d = { a: { items: [{ x: 1, y: { z: 2 } }, { x: 3, y: { z: 4 } }] } };
  assert.deepEqual(pick(d, "a.items.*.x"), [1, 3]);
  assert.deepEqual(project(d.a.items, ["x", "zz=y.z"]), [{ x: 1, zz: 2 }, { x: 3, zz: 4 }]);
});

test("all built-in connectors are valid", () => {
  const reg = buildRegistry({});
  for (const c of reg.connectors) assert.deepEqual(validateConnector(c), [], c.name);
  assert.ok(reg.tools.size >= 10);
});

test("ENABLED_CONNECTORS and CONNECTORS_JSON", () => {
  const extra = { name: "demo", description: "d", baseUrl: "https://example.com", tools: [{ name: "x", description: "x", path: "/x" }] };
  const reg = buildRegistry({ ENABLED_CONNECTORS: "demo,wikipedia", CONNECTORS_JSON: JSON.stringify([extra]) });
  assert.deepEqual([...reg.tools.keys()].sort(), ["demo_x", "wikipedia_search", "wikipedia_summary"]);
});

test("buildRequest encodes path args, applies defaults and validation", () => {
  const { tools } = buildRegistry({});
  const s = tools.get("wikipedia_summary");
  assert.equal(buildRequest(s.connector, s.tool, { title: "C++ (language)" }).url,
    "https://en.wikipedia.org/api/rest_v1/page/summary/C%2B%2B%20(language)");
  const h = tools.get("hackernews_search");
  const r = buildRequest(h.connector, h.tool, { query: "mcp" });
  assert.match(r.url, /hitsPerPage=10/);
  assert.throws(() => buildRequest(h.connector, h.tool, {}), /Missing required/);
  assert.throws(() => buildRequest(h.connector, h.tool, { query: "a", limit: 99 }), /<= 30/);
  assert.throws(() => buildRequest(h.connector, h.tool, { query: "a", bogus: 1 }), /Unknown argument/);
  const rd = tools.get("reader_read");
  assert.throws(() => buildRequest(rd.connector, rd.tool, { url: "file:///etc/passwd" }), /must match/);
});

test("MCP initialize, tools/list, notifications", async () => {
  const init = await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json();
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "web2mcp");
  const n = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(n.status, 202);
  const list = await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes("weather_forecast"));
  assert.equal(list.result.tools[0].inputSchema.type, "object");
  const bad = await (await rpc({ jsonrpc: "2.0", id: 3, method: "nope" })).json();
  assert.equal(bad.error.code, -32601);
});

test("tools/call with mocked upstream shapes the output", async () => {
  const reg = buildRegistry({});
  const fakeFetch = async (url) => {
    assert.match(url, /hn\.algolia\.com/);
    return new Response(JSON.stringify({ hits: [{ title: "T", url: "u", points: 5, num_comments: 1, objectID: "9", junk: "x" }] }), {
      headers: { "content-type": "application/json" },
    });
  };
  const res = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hackernews_front_page", arguments: {} } }, reg, {}, fakeFetch);
  assert.equal(res.result.isError, false);
  assert.deepEqual(JSON.parse(res.result.content[0].text), [{ title: "T", url: "u", points: 5, num_comments: 1, id: "9" }]);
  const err = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hackernews_search", arguments: {} } }, reg, {}, fakeFetch);
  assert.equal(err.result.isError, true);
});

test("holidays_list builds the Nager.Date URL and keeps date, name, localName", async () => {
  const reg = buildRegistry({});
  const h = reg.tools.get("holidays_list");
  assert.equal(buildRequest(h.connector, h.tool, { year: 2026, country: "TR" }).url,
    "https://date.nager.at/api/v3/PublicHolidays/2026/TR");
  assert.throws(() => buildRequest(h.connector, h.tool, { year: 2026, country: "tr" }), /must match/);
  const fakeFetch = async () =>
    new Response(JSON.stringify([{ date: "2026-01-01", localName: "Yılbaşı", name: "New Year's Day", countryCode: "TR", types: ["Public"] }]), {
      headers: { "content-type": "application/json" },
    });
  const res = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "holidays_list", arguments: { year: 2026, country: "TR" } } }, reg, {}, fakeFetch);
  assert.equal(res.result.isError, false);
  assert.deepEqual(JSON.parse(res.result.content[0].text), [{ date: "2026-01-01", name: "New Year's Day", localName: "Yılbaşı" }]);
});

test("datamuse_words maps meaning and limit, keeps word and score", async () => {
  const reg = buildRegistry({});
  const d = reg.tools.get("datamuse_words");
  assert.equal(buildRequest(d.connector, d.tool, { meaning: "ringing in the ears", limit: 5 }).url,
    "https://api.datamuse.com/words?ml=ringing+in+the+ears&max=5");
  assert.throws(() => buildRequest(d.connector, d.tool, {}), /Missing required/);
  const fakeFetch = async () =>
    new Response(JSON.stringify([{ word: "tinnitus", score: 10141200, tags: ["syn", "n"] }]), {
      headers: { "content-type": "application/json" },
    });
  const res = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "datamuse_words", arguments: { meaning: "ringing in the ears" } } }, reg, {}, fakeFetch);
  assert.equal(res.result.isError, false);
  assert.deepEqual(JSON.parse(res.result.content[0].text), [{ word: "tinnitus", score: 10141200 }]);
});

test("wikidata_search builds the wbsearchentities URL and keeps id, label, description", async () => {
  const reg = buildRegistry({});
  const w = reg.tools.get("wikidata_search");
  const url = new URL(buildRequest(w.connector, w.tool, { query: "Ada Lovelace" }).url);
  assert.equal(url.origin + url.pathname, "https://www.wikidata.org/w/api.php");
  assert.equal(url.searchParams.get("action"), "wbsearchentities");
  assert.equal(url.searchParams.get("search"), "Ada Lovelace");
  assert.equal(url.searchParams.get("language"), "en");
  assert.equal(url.searchParams.get("limit"), "5");
  assert.throws(() => buildRequest(w.connector, w.tool, { query: "x", language: "EN" }), /must match/);
  const fakeFetch = async () =>
    new Response(JSON.stringify({ search: [{ id: "Q7259", label: "Ada Lovelace", description: "English mathematician", concepturi: "x" }] }), {
      headers: { "content-type": "application/json" },
    });
  const res = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wikidata_search", arguments: { query: "Ada Lovelace" } } }, reg, {}, fakeFetch);
  assert.equal(res.result.isError, false);
  assert.deepEqual(JSON.parse(res.result.content[0].text), [{ id: "Q7259", label: "Ada Lovelace", description: "English mathematician" }]);
});

test("AUTH_TOKEN protects /mcp", async () => {
  const env = { AUTH_TOKEN: "s3cret" };
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, env)).status, 401);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, env, { authorization: "Bearer s3cret" })).status, 200);
});

test("Crossref search builds a bounded works query and returns selected metadata", async () => {
  const reg = buildRegistry({});
  const s = reg.tools.get("crossref_search");
  const req = buildRequest(s.connector, s.tool, { query: "Model Context Protocol" });
  const url = new URL(req.url);
  assert.equal(url.origin, "https://api.crossref.org");
  assert.equal(url.pathname, "/works");
  assert.equal(url.searchParams.get("query"), "Model Context Protocol");
  assert.equal(url.searchParams.get("rows"), "5");
  assert.equal(url.searchParams.get("select"), "DOI,title,author,issued,URL");
  assert.throws(() => buildRequest(s.connector, s.tool, {}), /Missing required/);
  assert.throws(() => buildRequest(s.connector, s.tool, { query: "x", limit: 21 }), /<= 20/);

  const fakeFetch = async () => new Response(JSON.stringify({ message: { items: [{
    DOI: "10.1234/example",
    title: ["A Test Paper"],
    author: [{ family: "Doe", given: "Jane" }],
    issued: { "date-parts": [[2024, 2, 3]] },
    URL: "https://doi.org/10.1234/example",
    abstract: "not selected",
  }] } }), { headers: { "content-type": "application/json" } });
  const result = await handleRpc({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "crossref_search", arguments: { query: "example", limit: 1 } },
  }, reg, {}, fakeFetch);
  assert.equal(result.result.isError, false);
  assert.deepEqual(JSON.parse(result.result.content[0].text), [{
    doi: "10.1234/example",
    title: ["A Test Paper"],
    authors: [{ family: "Doe", given: "Jane" }],
    year: 2024,
    url: "https://doi.org/10.1234/example",
  }]);
});

test("PyPI package reads the info endpoint and returns compact package metadata", async () => {
  const reg = buildRegistry({});
  const s = reg.tools.get("pypi_package");
  const req = buildRequest(s.connector, s.tool, { name: "my package" });
  assert.equal(req.url, "https://pypi.org/pypi/my%20package/json");
  assert.throws(() => buildRequest(s.connector, s.tool, {}), /Missing required/);

  const fakeFetch = async () => new Response(JSON.stringify({ info: {
    name: "sample-package",
    version: "1.2.3",
    summary: "A sample package",
    license: "MIT",
    home_page: "https://example.org",
    requires_python: ">=3.9",
    description: "large field should be omitted",
  }, urls: [{ filename: "sample.whl" }] }), { headers: { "content-type": "application/json" } });
  const result = await handleRpc({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "pypi_package", arguments: { name: "sample-package" } },
  }, reg, {}, fakeFetch);
  assert.equal(result.result.isError, false);
  assert.deepEqual(JSON.parse(result.result.content[0].text), {
    name: "sample-package",
    version: "1.2.3",
    summary: "A sample package",
    license: "MIT",
    home_page: "https://example.org",
    requires_python: ">=3.9",
  });
});

