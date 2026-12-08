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
    ["/", 1], ["/courses", 1], ["/course/python-full-stack", 3], ["/training", 1], ["/training/category/corporate", 1], ["/blog", 1],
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

  it("gives a keyword published under two topics two different titles", async () => {
    const { readFile } = await import("node:fs/promises");
    const read = async (name) => JSON.parse(await readFile(new URL(`../data/${name}`, import.meta.url), "utf8"));
    const [topicPages, aiPages] = await Promise.all(["seo-topic-keyword-pages.json", "seo-ai-pages.json"].map(read));
    const pairs = topicPages.flatMap((page) => aiPages.filter((ai) => ai.slug === page.slug).map((ai) => [page, ai]));
    assert.ok(pairs.length >= 12, `${pairs.length} pairs`);
    for (const [page, ai] of pairs) {
      const [a, b] = (await Promise.all([
        api.get(`/course-training/${page.family}/${page.slug}`), api.get(`/course-training/${ai.family}/ai/${ai.slug}`),
      ])).map((res) => String(res.body));
      for (const tag of [/<title>([^<]*)/, /<meta name="description" content="([^"]*)/]) assert.notEqual(a.match(tag)[1], b.match(tag)[1], page.slug);
      assert.ok(a.match(/<title>([^<]*)/)[1].length <= 70, a.match(/<title>([^<]*)/)[1]);
    }
  });

  it("keeps a blog post's title apart from a course page with the same name", async () => {
    const token = (await api.post("/api/admin/login", { body: { username: env.adminUser, password: env.adminPassword } })).body.token;
    for (const [title, landing] of [
      ["Agentic AI Course in Kerala", "/ai-courses/agentic-ai-course-kerala"],
      ["Agentic AI Course with Internship Guide", "/ai-guides/agentic-ai-course-with-internship"],
      ["Generative AI Course in Kerala", "/ai-courses/generative-ai-course-kerala"],
      ["Best Generative AI Course in Kerala", "/course-training/generative/ai/best-generative-ai-course-in-kerala"],
      ["Data Science Course in Kerala", "/course-training/data-science-ai"],
      ...["trivandrum", "kozhikode", "ernakulam"].map((town) => [`Best Logistics Institute in ${town[0].toUpperCase()}${town.slice(1)}`, `/course-training/Diploma-in-Logistics-and-Supply-Chain-Management/best-logistics-institute-in-${town}`]),
      ["Where Can I Learn Agentic AI in Kerala", "/course-training/agentic/ai/where-can-i-learn-agentic-ai-in-kerala"],
      ["Warehouse Management Course in Kerala", "/course-training/Diploma-in-warehouse-Management/warehouse-management-course-in-kerala"],
    ]) {
      const metaTitle = `${title} | ASB Training Hub`;
      const made = await api.post("/api/admin/blogs", { token, body: { title, metaTitle, excerpt: "Test", content: "<p>Test post</p>", category: "AI", published: true } });
      assert.ok(made.status < 300, JSON.stringify(made.body));
      const { slug } = made.body.blog;
      const html = String((await api.get(`/blog/${slug}`)).body);
      const expected = /^Where/.test(title) ? `${title}? A Short Guide | ASB` : `${title}: What to Know | ASB`;
      assert.equal(html.match(/<title>([^<]*)/)[1], expected);
      assert.notEqual(String((await api.get(landing)).body).match(/<title>([^<]*)/)[1], expected);
      assert.equal(embedded(html)[`/api/blogs/${slug}`].metaTitle, expected);
      assert.equal((await api.get(`/api/blogs/${slug}`)).body.metaTitle, expected);
      const stored = (await api.get("/api/blogs")).body.find((post) => post.slug === slug);
      assert.equal(stored.metaTitle, metaTitle, "the saved post must not change");
    }
    assert.doesNotMatch(String((await api.get("/blog/python-vs-java")).body).match(/<title>([^<]*)/)[1], /What to Know/);
  });

  it("gives training categories real text and links to them", async () => {
    const ids = ["corporate", "workshop", "certification"];
    const listing = String((await api.get("/training")).body);
    assert.doesNotMatch(listing, /href="\/training\/category\/(bootcamp|online)"/);
    for (const id of ids) {
      assert.ok(listing.includes(`href="/training/category/${id}"`), id);
      const main = String((await api.get(`/training/category/${id}`)).body).match(/<main[\s\S]*?<\/main>/)[0];
      const words = main.replace(/<[^>]+>/g, " ").split(/\s+/).filter(Boolean).length;
      assert.ok(words >= 250, `${id}: ${words} words`);
      for (const other of ids.filter((x) => x !== id)) assert.ok(main.includes(`href="/training/category/${other}"`), `${id} -> ${other}`);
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
