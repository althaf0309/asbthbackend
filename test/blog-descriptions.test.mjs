/** The one-off script that replaces the template blog descriptions. */
import { after, before, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(new URL("../scripts/update-blog-descriptions.mjs", import.meta.url));
const descriptions = JSON.parse(await readFile(new URL("../scripts/blog-descriptions.json", import.meta.url), "utf8"));
let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), "asb-blogs-")); });
after(() => rm(dir, { recursive: true, force: true }));

it("every blog description is unique, fits a search result and claims no branch", () => {
  const values = Object.values(descriptions);
  assert.equal(new Set(values).size, values.length);
  for (const [slug, text] of Object.entries(descriptions)) {
    assert.ok(text.length >= 110 && text.length <= 155, `${slug}: ${text.length}`);
    assert.doesNotMatch(text, /ASB Training Hub,? (in )?(?!Trivandrum)[A-Z]|guaranteed|₹|Rs\b/, slug);
  }
});

it("a preview writes nothing", async () => {
  const file = path.join(dir, "blogs.json");
  const old = "SAP / ERP training at ASB Training Hub, Kochi - practical syllabus, live online and offline batches.";
  const posts = JSON.stringify([
    { slug: "sap-course-in-kochi", metaDescription: old, excerpt: "Edited in the admin" },
    { slug: "python-vs-java", metaDescription: "Own text", excerpt: "Own text" },
  ]);
  await writeFile(file, posts);
  const { stdout } = await promisify(execFile)(process.execPath, [script], { env: { ...process.env, DATA_DIR: dir } });
  assert.match(stdout, /1 posts would change/);
  assert.equal(await readFile(file, "utf8"), posts);
});
