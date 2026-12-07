/**
 * Replaces the six one-paragraph launch posts with full articles.
 *
 *   node scripts/expand-short-posts.mjs          show what would change
 *   node scripts/expand-short-posts.mjs --write  back up blogs.json, then change it
 *
 * Blog posts live in data/blogs.json on the server, not in git. A post is only
 * touched while it is still under 150 words, so running this twice, or after
 * someone has edited a post in the admin, changes nothing.
 */
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "..");
dotenv.config({ path: path.join(rootDir, ".env"), quiet: true });
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, "data");
const blogsFile = path.join(dataDir, "blogs.json");
const write = process.argv.includes("--write");

const SLUGS = ["python-vs-java", "internship-tips", "erp-implementation", "why-sap-career-2024", "ai-jobs-kerala", "generative-ai-future"];
const wordCount = (html = "") => html.replace(/<[^>]+>/g, " ").trim().split(/\s+/).filter(Boolean).length;
// A year in the title makes a still-valid article look out of date.
const dropYear = (value) => value?.replace(/ in 2024\b/g, "");

const blogs = JSON.parse(await readFile(blogsFile, "utf8"));
let changed = 0;
for (const slug of SLUGS) {
  const post = blogs.find((item) => item.slug === slug);
  if (!post) { console.log(`skip    ${slug}: not found`); continue; }
  const before = wordCount(post.content);
  if (before >= 150) { console.log(`skip    ${slug}: already ${before} words`); continue; }
  const content = (await readFile(path.join(scriptDir, "short-posts", `${slug}.html`), "utf8")).replace(/\r?\n/g, "").trim();
  const after = wordCount(content);
  Object.assign(post, { content, readTime: `${Math.max(1, Math.round(after / 200))} min`, updatedAt: new Date().toISOString() });
  for (const field of ["title", "metaTitle", "metaDescription"]) if (post[field]) post[field] = dropYear(post[field]);
  changed += 1;
  console.log(`${write ? "updated" : "would update"} ${slug}: ${before} -> ${after} words`);
}

if (write && changed) {
  const backupDir = path.join(rootDir, "data-backups");
  await mkdir(backupDir, { recursive: true });
  const backup = path.join(backupDir, `blogs-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await copyFile(blogsFile, backup);
  const temp = `${blogsFile}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(blogs, null, 2)}\n`, "utf8");
  await rename(temp, blogsFile);
  console.log(`Backup: ${backup}`);
}
console.log(write ? `${changed} posts updated.` : `${changed} posts would change. Run again with --write to apply.`);
