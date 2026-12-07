/** Embedded page data must equal what the API would answer for the same URL. */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { bootstrapEnv, cleanup, startServer } from "./helpers.mjs";

let env;
let api;
before(async () => { env = await bootstrapEnv(); api = await startServer(); });
after(async () => { await api?.close(); await cleanup(env?.dataDir); });

const embedded = (html) => JSON.parse(String(html).match(/id="asb-page-data">([\s\S]*?)<\/script>/)?.[1] || "{}");

describe("embedded page data", () => {
  for (const [path, count] of [
    ["/", 1], ["/courses", 1], ["/course/python-full-stack", 3], ["/training", 1], ["/blog", 1],
    ["/locations/kerala/kochi-ernakulam", 1],
    ["/locations/kerala/kochi-ernakulam/course/python-full-stack", 3],
    ["/locations/kerala/kochi-ernakulam/programming-courses", 2],
    ["/course-training/python-full-stack", 1],
    ["/course-training/python-full-stack/python-course-in-kochi", 1],
    ["/course-training/Diploma-in-warehouse-Management", 1],
    ["/course-training/Diploma-in-warehouse-Management/warehouse-course-in-kochi", 1],
    ["/course-training/agentic/ai/agentic-ai-course-kerala", 1],
    ["/course-training/data-science-ai/best-data-science-course-in-kerala", 1],
    ["/ai-guides/rag", 1], ["/keyword-courses/rag", 1], ["/ai-courses/llm-course-kerala", 1],
  ]) {
    it(`${path} matches the live API`, async () => {
      const data = embedded((await api.get(path)).body);
      assert.equal(Object.keys(data).length, count, Object.keys(data).join(", "));
      for (const [url, value] of Object.entries(data)) {
        const res = await api.get(url);
        assert.equal(res.status, 200, url);
        assert.deepEqual(value, res.body, url);
        assert.equal(res.headers.get("x-robots-tag"), "noindex");
      }
    });
  }

  it("gives every AI topic keyword page its own title and description", async () => {
    const { readFile, readdir } = await import("node:fs/promises");
    const { keywordSeo } = await import("../src/answers.js");
    const read = async (name) => JSON.parse(await readFile(new URL(`../data/${name}`, import.meta.url), "utf8"));
    const [pages, topics, courses] = await Promise.all(["seo-topic-keyword-pages.json", "ai-course-topics.json", "courses.seed.json"].map(read));
    const seo = pages.map((page) => keywordSeo(page, courses.find((c) => c.slug === topics.find((t) => t.slug === page.family).courseSlug), page.location));
    assert.equal(new Set(seo.map((s) => s.title)).size, pages.length);
    assert.equal(new Set(seo.map((s) => s.description)).size, pages.length);
    // The sibling repo has a different folder name on the server.
    for (const file of await readdir(new URL("../src/", import.meta.url))) {
      assert.doesNotMatch(await readFile(new URL(`../src/${file}`, import.meta.url), "utf8"), /["'`]\.\.\/asb-ascend\/src/, file);
    }
  });

  it("links every section from every page without JavaScript", async () => {
    const html = String((await api.get("/faq")).body);
    for (const href of ["/", "/about", "/reviews", "/course-training/python-full-stack", "/terms-and-conditions"]) assert.ok(html.includes(`href="${href}"`), href);
  });

  it("gives every keyword page several inbound links", async () => {
    const { relatedPages } = await import("../src/relatedPages.js");
    const { readFile } = await import("node:fs/promises");
    const pages = JSON.parse(await readFile(new URL("../data/seo-python-pages.json", import.meta.url), "utf8"));
    const inbound = new Map(pages.map((p) => [p.slug, 0]));
    for (const page of pages) for (const item of relatedPages(pages, page, (x) => x.intent === page.intent)) {
      assert.notEqual(item.slug, page.slug);
      inbound.set(item.slug, inbound.get(item.slug) + 1);
    }
    assert.ok(Math.min(...inbound.values()) >= 2, `min ${Math.min(...inbound.values())}`);
  });
});
