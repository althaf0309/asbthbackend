/**
 * Gives each rebuilt post its own search description and introduction.
 *
 *   node scripts/update-blog-descriptions.mjs          show what would change
 *   node scripts/update-blog-descriptions.mjs --write  back up blogs.json, then change it
 *
 * Blog posts live in data/blogs.json on the server, not in git. A field is only
 * replaced while it still holds the shared template text ("... training at ASB
 * Training Hub, Kochi - practical syllabus ..."), so running this twice, or
 * after someone has edited a post in the admin, keeps their text.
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

const isTemplate = (value) => / training at ASB Training Hub, [A-Za-z]+ - practical syllabus/.test(value || "");

const descriptions = JSON.parse(await readFile(path.join(scriptDir, "blog-descriptions.json"), "utf8"));
const blogs = JSON.parse(await readFile(blogsFile, "utf8"));
let changed = 0;
for (const post of blogs) {
  const fields = ["metaDescription", "excerpt"].filter((field) => isTemplate(post[field]));
  if (!fields.length) continue;
  const description = descriptions[post.slug];
  if (!description) { console.log(`no new text for ${post.slug}`); continue; }
  for (const field of fields) post[field] = description;
  post.updatedAt = new Date().toISOString();
  changed += 1;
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
