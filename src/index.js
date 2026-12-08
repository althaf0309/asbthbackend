import dotenv from "dotenv";
import express from "express";
import helmet from "helmet";
import rateLimit, { MemoryStore } from "express-rate-limit";
import cookieParser from "cookie-parser";
import sanitizeHtmlLib from "sanitize-html";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { aiCourseLongHtml, logisticsLongHtml } from "./longContent.js";
import { PYTHON_HERO, PYTHON_LABEL, PYTHON_PRIMARY_SLUG, PYTHON_SEGMENT, pythonDescription, pythonPageHeroImage, pythonPagePath, pythonPageSections, pythonSkills } from "./pythonContent.js";
import { relatedPages } from "./relatedPages.js";
import { aiCourseForTopic, answersHtml, answersJsonLd, courseAnswers, courseFacts, topicAnswers, topicFacts, courseSeo, guidePageSeo, keywordAnswers, keywordCoursePageSeo, keywordSeo, locationCourseName, locationCourseSeo, topicPageDescription, topicPageTitle } from "./answers.js";
import { describeDevice, formatLocation, isBotUserAgent, lookupLocation } from "./geo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

// Resolve .env against the backend directory, not process.cwd(). Under pm2 the
// working directory is whatever the process was started from, so a cwd-relative
// lookup silently finds nothing and the app dies on the credential check below.
dotenv.config({ path: path.join(rootDir, ".env"), quiet: true });
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, "data");
const uploadDir = path.join(dataDir, "uploads");
const submissionsFile = path.join(dataDir, "submissions.json");
const analyticsFile = path.join(dataDir, "analytics.json");
const blogsFile = path.join(dataDir, "blogs.json");
const coursesFile = path.join(dataDir, "courses.json");
// Committed seed. courses.json (the live, editable store) is gitignored and
// created from this on first run, mirroring how blogs are seeded.
//
// Resolved against the source tree, not DATA_DIR: the seed ships with the code,
// whereas DATA_DIR is the writable location and may be a fresh temp directory
// (as it is under test).
const coursesSeedFile = path.join(rootDir, "data", "courses.seed.json");
const trainingFile = path.join(dataDir, "training.json");
const trainingSeedFile = path.join(rootDir, "data", "training.seed.json");

const app = express();
const PORT = Number(process.env.PORT || 5000);

// Credentials come from the environment only. There is deliberately no fallback:
// a shipped default is a published default.
const ADMIN_USER = process.env.ADMIN_USER;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

if (!ADMIN_USER || !ADMIN_PASSWORD) {
  throw new Error(
    [
      "ADMIN_USER and ADMIN_PASSWORD must be set - refusing to start with default credentials.",
      "Create backend/.env from .env.example (it is loaded automatically), or export them",
      "in the process environment. See DEPLOY.md.",
    ].join("\n"),
  );
}
if (ADMIN_PASSWORD.length < 12) {
  throw new Error("ADMIN_PASSWORD must be at least 12 characters.");
}

// .env.example is committed, so its placeholders are public. An interrupted
// edit that leaves them in place must not boot.
const PLACEHOLDERS = new Set([
  "change-me",
  "change-me-at-least-12-chars",
  "admin",
  "admin123",
  "password",
  "changeme",
]);

if (PLACEHOLDERS.has(ADMIN_USER.toLowerCase()) || PLACEHOLDERS.has(ADMIN_PASSWORD.toLowerCase())) {
  throw new Error(
    [
      "ADMIN_USER / ADMIN_PASSWORD still hold the placeholder values from .env.example.",
      "These are public in the repository. Edit backend/.env and set real credentials.",
    ].join("\n"),
  );
}

const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 8 * 60 * 60 * 1000);
const SESSION_COOKIE = "asb_admin_session";
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// Behind nginx; without this every submission records the loopback address and
// the rate limiters would bucket the whole internet into one key.
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // GTM/GA are loaded by index.html and inject inline config.
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://www.googletagmanager.com",
          "https://challenges.cloudflare.com",
          // Microsoft Clarity: the tag loader and the recorder script it pulls in.
          "https://www.clarity.ms",
          "https://scripts.clarity.ms",
          // Google Ads tag (AW-11392456126) delivered through Tag Manager.
          "https://googleads.g.doubleclick.net",
          "https://www.googleadservices.com",
        ],
        // Fonts are self-hosted now, so no third-party font origins are needed.
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'", "data:"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: [
          "'self'",
          "https://www.google-analytics.com",
          // GA4 also sends hits to regional collectors such as region1.
          "https://*.google-analytics.com",
          "https://*.analytics.google.com",
          "https://www.googletagmanager.com",
          "https://api.web3forms.com",
          "https://challenges.cloudflare.com",
          // Microsoft Clarity uploads recordings to *.clarity.ms and c.bing.com.
          "https://*.clarity.ms",
          "https://c.bing.com",
          // Google Ads conversion and remarketing hits.
          "https://www.google.com",
          "https://ad.doubleclick.net",
          "https://googleads.g.doubleclick.net",
          "https://www.googleadservices.com",
        ],
        frameSrc: [
          "https://www.googletagmanager.com",
          "https://td.doubleclick.net",
          "https://www.google.com",
          "https://challenges.cloudflare.com",
        ],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
        upgradeInsecureRequests: IS_PRODUCTION ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    // nginx sends Strict-Transport-Security for every response, static files
    // included; sending it here too produced a duplicate header.
    hsts: false,
  }),
);

app.use(cookieParser());

// Authenticated responses contain private submissions and unpublished content.
// Explicitly prevent browsers, reverse proxies and shared caches from retaining them.
app.use("/api/admin", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  next();
});

/* ------------------------------------------------------------------ *
 * Rate limiting
 * ------------------------------------------------------------------ */

const limiterOptions = {
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Please slow down and try again shortly." },
};

// Limits are env-tunable so a test run or a load test can raise them without
// editing code. The defaults are the production values.
const limitFrom = (name, fallback) => Number(process.env[name] || fallback);

// Stores are held explicitly so every bucket can be cleared in one call.
const limiterStores = [];

const makeLimiter = (options) => {
  const store = new MemoryStore();
  limiterStores.push(store);
  return rateLimit({ ...limiterOptions, ...options, store });
};

const loginLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: limitFrom("RATE_LIMIT_LOGIN", 10),
  skipSuccessfulRequests: true,
  message: { error: "Too many login attempts. Please try again in 15 minutes." },
});

const submissionLimiter = makeLimiter({
  windowMs: 10 * 60 * 1000,
  limit: limitFrom("RATE_LIMIT_SUBMISSION", 15),
  message: { error: "Too many submissions from this network. Please try again later." },
});

// Public reads (blog, course and training records) are what search engines hit
// when they render pages, often from a few shared IPs. At 120/min they were
// answered 429, the page treated the record as missing and Google indexed it
// as "noindex". Reads get their own, looser bucket; writes and admin keep the
// strict one.
const isPublicRead = (req) =>
  (req.method === "GET" || req.method === "HEAD") && !req.path.startsWith("/admin");

const apiLimiter = makeLimiter({
  windowMs: 60 * 1000,
  limit: limitFrom("RATE_LIMIT_API", 120),
  skip: isPublicRead,
});

const publicReadLimiter = makeLimiter({
  windowMs: 60 * 1000,
  limit: limitFrom("RATE_LIMIT_API_READ", 1200),
  skip: (req) => !isPublicRead(req),
});

app.use("/api/", publicReadLimiter, apiLimiter);

// robots.txt lets crawlers fetch the public read APIs so they can render pages;
// this keeps the raw JSON itself out of search results.
app.use("/api/", (_req, res, next) => {
  res.setHeader("X-Robots-Tag", "noindex");
  next();
});

/** Clears every limiter bucket. Used by tests; harmless in production. */
const resetRateLimits = () => {
  for (const store of limiterStores) store.resetAll?.();
};

/* ------------------------------------------------------------------ *
 * Body parsing
 *
 * A small default for everything; the large parser is mounted only on the two
 * authenticated routes that carry a base64 image.
 * ------------------------------------------------------------------ */

const smallJson = express.json({ limit: "100kb" });
const uploadJson = express.json({ limit: "15mb" });

app.use((req, res, next) => {
  const isContentWrite =
    (req.path.startsWith("/api/admin/blogs") ||
      req.path.startsWith("/api/admin/courses") ||
      req.path.startsWith("/api/admin/training")) &&
    (req.method === "POST" || req.method === "PUT");
  // Check the cookie/header before spending memory parsing a 15 MB body. The
  // route performs the same authorization check again after parsing.
  if (isContentWrite) {
    return requireAdmin(req, res, () => uploadJson(req, res, next));
  }
  return smallJson(req, res, next);
});

// body-parser throws for malformed JSON and oversized payloads; both are client
// errors, not 500s.
app.use((error, _req, res, next) => {
  if (error?.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body is too large." });
  }
  if (error instanceof SyntaxError && "body" in error) {
    return res.status(400).json({ error: "Malformed JSON in request body." });
  }
  return next(error);
});

app.use(
  "/uploads",
  express.static(uploadDir, {
    dotfiles: "deny",
    index: false,
    setHeaders: (res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=604800, immutable");
    },
  }),
);

const emptyStore = {
  inquiries: [],
  applications: [],
  newsletters: [],
};

/** Writes JSON through a sibling temp file so readers never observe half a write. */
const writeJsonAtomic = async (filePath, value) => {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    // Windows refuses to replace a file another request has open for reading
    // (EPERM/EBUSY/EACCES); the lock clears within milliseconds, so retry
    // briefly instead of losing the write. POSIX rename never hits this.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tempPath, filePath);
        break;
      } catch (error) {
        if (attempt >= 8 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
      }
    }
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
};

/**
 * Serialises read-modify-write cycles against a JSON file.
 *
 * Every mutation runs inside a queued critical section, so two concurrent
 * submissions can no longer read the same snapshot and have the second write
 * silently discard the first.
 */
const createFileLock = () => {
  let tail = Promise.resolve();
  return (work) => {
    const run = tail.then(work, work);
    // Keep the chain alive even when `work` rejects.
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
};

const storeLock = createFileLock();
const blogLock = createFileLock();
const courseLock = createFileLock();
const trainingLock = createFileLock();
const analyticsLock = createFileLock();

const readAnalytics = async () => {
  try { return JSON.parse(await readFile(analyticsFile, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
};
/**
 * Analytics rows carry visitor IP addresses and submitted email addresses, so
 * they are personal data and must not accumulate forever. Two independent
 * caps apply on every write: an age limit, and the existing row ceiling that
 * bounds the file even under a traffic spike inside the retention window.
 */
const ANALYTICS_MAX_EVENTS = 20000;
const ANALYTICS_RETENTION_DAYS = Math.max(
  1,
  Number(process.env.ANALYTICS_RETENTION_DAYS) || 90,
);

const recordAnalytics = (event, isDuplicate) => analyticsLock(async () => {
  const events = await readAnalytics();
  if (isDuplicate?.(events, event)) return { duplicate: true };
  events.push(event);

  const cutoff = Date.now() - ANALYTICS_RETENTION_DAYS * 86400 * 1000;
  // Keep rows with no/unparseable timestamp rather than silently dropping them.
  let kept = events.filter((item) => {
    const at = Date.parse(item?.createdAt);
    return Number.isNaN(at) || at >= cutoff;
  });

  if (kept.length > ANALYTICS_MAX_EVENTS) {
    kept = kept.slice(kept.length - ANALYTICS_MAX_EVENTS);
  }

  await writeJsonAtomic(analyticsFile, kept);
  return { duplicate: false };
});

const readStore = async () => {
  try {
    const raw = await readFile(submissionsFile, "utf8");
    return { ...emptyStore, ...JSON.parse(raw) };
  } catch (error) {
    if (error.code === "ENOENT") return { ...emptyStore, inquiries: [], applications: [], newsletters: [] };
    throw error;
  }
};

const writeStore = async (store) => {
  await writeJsonAtomic(submissionsFile, store);
};

/** Reads the store, applies `mutate`, and writes it back atomically. */
const updateStore = (mutate) =>
  storeLock(async () => {
    const store = await readStore();
    const result = await mutate(store);
    await writeStore(store);
    return result;
  });

const seedBlogs = [
  {
    slug: "why-sap-career-2024",
    title: "Why a ERP Career Is Still One of the Best Choices in 2024",
    excerpt: "ERP continues to dominate enterprise software with S/4HANA migrations driving massive demand for skilled consultants across India.",
    category: "Career",
    author: "ASB Team",
    readTime: "5 min",
    metaTitle: "Why a ERP Career Is Still One of the Best Choices in 2024 | ASB Training Hub",
    metaDescription: "Explore why ERP and ERP careers remain strong choices for students and working professionals in 2024.",
    keywords: "ERP career, ERP training, ERP courses, ASB Training Hub",
    imageUrl: "/blog/why-sap-career-2024.webp",
    imageAlt: "ERP career training",
    content: "<p>ERP remains one of the strongest career paths for students and working professionals who want enterprise technology roles. Businesses still need skilled consultants for finance, procurement, sales, production, HR, and analytics workflows.</p><p>At ASB Training Hub, our ERP courses focus on practical configuration, business process understanding, and interview preparation.</p>",
    createdAt: "2024-03-15T00:00:00.000Z",
    updatedAt: "2024-03-15T00:00:00.000Z",
    published: true,
  },
  {
    slug: "python-vs-java",
    title: "Python vs Java: Which Should You Learn First?",
    excerpt: "A detailed comparison of Python and Java to help you choose the right programming language for your career goals.",
    category: "Programming",
    author: "ASB Team",
    readTime: "7 min",
    metaTitle: "Python vs Java: Which Should You Learn First? | ASB Training Hub",
    metaDescription: "Compare Python and Java for beginners and choose the right programming language for your career goals.",
    keywords: "Python course, Java course, programming training, coding courses",
    imageUrl: "/blog/python-vs-java.webp",
    imageAlt: "Python and Java programming",
    content: "<p>Python is beginner-friendly and popular in AI, data science, automation, and backend development. Java is widely used in enterprise applications, Android ecosystems, and large-scale backend systems.</p><p>Your first language should match your goal. Choose Python for fast entry into AI and scripting. Choose Java for enterprise software and strongly typed backend work.</p>",
    createdAt: "2024-03-10T00:00:00.000Z",
    updatedAt: "2024-03-10T00:00:00.000Z",
    published: true,
  },
  {
    slug: "ai-jobs-kerala",
    title: "Top AI Job Opportunities in Kerala's Tech Industry",
    excerpt: "Explore the growing AI job market in Kerala's tech hubs including Technopark, Infopark, and startup ecosystem.",
    category: "AI",
    author: "ASB Team",
    readTime: "6 min",
    metaTitle: "Top AI Job Opportunities in Kerala's Tech Industry | ASB Training Hub",
    metaDescription: "Learn about AI job opportunities across Kerala's growing technology ecosystem.",
    keywords: "AI jobs Kerala, AI training Trivandrum, machine learning jobs",
    imageUrl: "/blog/ai-jobs-kerala.webp",
    imageAlt: "AI career opportunities",
    content: "<p>Kerala's technology ecosystem is seeing strong interest in AI, machine learning, automation, and data analytics. Students who can build real projects, explain model choices, and deploy applications have a clear advantage over candidates who only hold a certificate.</p><h2>Where the AI roles are</h2><p>Technopark in Trivandrum and Infopark in Kochi host the largest concentration of AI-adjacent hiring in the state, spanning product companies, IT services firms, and a growing startup layer. Typical entry titles include data analyst, machine learning engineer, AI application developer, and automation engineer. Services companies also recruit for data annotation, model evaluation, and MLOps support roles that are realistic first jobs for a fresher.</p><h2>What employers actually screen for</h2><p>Interview panels in Kerala consistently ask for three things: working Python, a clear explanation of one end-to-end project you built, and evidence that you understand where a model fails. Candidates who can describe how they cleaned their data, why they chose a particular algorithm, and what the error analysis showed are preferred over candidates who can only name frameworks.</p><h2>How to prepare</h2><p>Build two or three projects that solve a problem you can describe in a sentence, deploy at least one so it has a live URL, and keep the code on GitHub with a readable README. Add fundamentals in statistics and SQL, because analytics interviews test both. At ASB Training Hub, our AI and machine learning tracks are structured around exactly this portfolio-first approach, with internship placements that put students on real datasets before they graduate.</p>",
    createdAt: "2024-03-05T00:00:00.000Z",
    updatedAt: "2024-03-05T00:00:00.000Z",
    published: true,
  },
  {
    slug: "internship-tips",
    title: "10 Tips to Make the Most of Your Internship",
    excerpt: "Practical advice on how to maximize your learning, build connections, and convert your internship into a full-time offer.",
    category: "Career",
    author: "ASB Team",
    readTime: "4 min",
    metaTitle: "10 Tips to Make the Most of Your Internship | ASB Training Hub",
    metaDescription: "Practical internship tips for students who want to learn faster and improve placement chances.",
    keywords: "internship tips, career training, student internship",
    imageUrl: "/blog/internship-tips.webp",
    imageAlt: "Internship preparation",
    content: "<p>A good internship is about consistency, not brilliance. The interns who convert into full-time offers are rarely the most technically advanced ones. They are the ones who show up prepared, finish what they start, and make their manager's job easier.</p><h2>In your first week</h2><p>Learn the tools before you need them, read whatever documentation exists, and write down every acronym you hear. Ask your manager what a successful internship looks like to them, and write that answer down too. It becomes the standard you measure yourself against.</p><h2>Through the internship</h2><p>Keep a running log of what you shipped, what broke, and what you learned. Ask for feedback every two weeks rather than waiting for a final review. When you are stuck, timebox it: try for an hour, then ask, and explain what you already tried. Volunteer for the unglamorous tasks nobody has claimed, because that is usually where trust is earned.</p><h2>Building the portfolio</h2><p>Document your contributions as you go, with before-and-after detail and any numbers you are allowed to share. Screenshots, short write-ups, and a clear statement of what you personally did will carry more weight in your next interview than the company name on your resume.</p><h2>Before you leave</h2><p>Ask directly about full-time openings, request a written recommendation while your work is fresh in everyone's memory, and stay in touch with the people you worked closely with. ASB Training Hub internship programs include structured mentoring and review checkpoints built around this progression.</p>",
    createdAt: "2024-02-28T00:00:00.000Z",
    updatedAt: "2024-02-28T00:00:00.000Z",
    published: true,
  },
  {
    slug: "erp-implementation",
    title: "Understanding ERP Implementation: A Beginner's Guide",
    excerpt: "Learn the fundamentals of ERP implementation, key phases, and why ERP is the preferred choice for enterprises.",
    category: "ERP",
    author: "ASB Team",
    readTime: "8 min",
    metaTitle: "Understanding ERP Implementation: A Beginner's Guide | ASB Training Hub",
    metaDescription: "A beginner-friendly guide to ERP implementation phases, roles, and consultant skills.",
    keywords: "ERP implementation, ERP training, ERP implementation",
    imageUrl: "/blog/erp-implementation.webp",
    imageAlt: "ERP implementation guide",
    content: "<p>ERP implementation connects business requirements with system configuration. A consultant must understand process mapping, master data, testing, user training, and go-live support. The technology is rarely the hard part; aligning a business on how it wants to work is.</p><h2>The standard phases</h2><p>Most implementations follow a recognisable sequence: preparation and scoping, business blueprint, realisation and configuration, final preparation and testing, then go-live and hypercare support. Each phase has its own deliverables, and skipping documentation in an early phase reliably causes rework in a later one.</p><h2>Where projects go wrong</h2><p>The two most common failure points are master data and change management. Dirty or incomplete master data will surface during testing and delay go-live. Insufficient user training means a technically correct system that nobody uses correctly, which looks identical to a failed implementation from the business side.</p><h2>What a consultant is expected to do</h2><p>A functional consultant maps existing business processes, configures the system to support them, writes the functional specifications that developers build against, prepares test scripts, runs user acceptance testing, and supports users through the first weeks after go-live. Strong communication matters as much as configuration knowledge.</p><h2>Getting started</h2><p>Learn one module deeply before broadening out, understand the underlying business process rather than just the transaction codes, and get hands-on with a sandbox system. ASB Training Hub ERP courses are built around configuration practice and process understanding, with project work that mirrors a real implementation cycle.</p>",
    createdAt: "2024-02-20T00:00:00.000Z",
    updatedAt: "2024-02-20T00:00:00.000Z",
    published: true,
  },
  {
    slug: "generative-ai-future",
    title: "How Generative AI Is Reshaping Every Industry",
    excerpt: "From healthcare to finance, GenAI is transforming how businesses operate. Learn what skills you need to stay ahead.",
    category: "AI",
    author: "ASB Team",
    readTime: "6 min",
    metaTitle: "How Generative AI Is Reshaping Every Industry | ASB Training Hub",
    metaDescription: "Understand how generative AI is changing business workflows and what skills learners need.",
    keywords: "generative AI, GenAI training, AI courses",
    imageUrl: "/blog/generative-ai-future.webp",
    imageAlt: "Generative AI future",
    content: "<p>Generative AI is changing how teams create content, automate support, analyse documents, and build software. The best learners combine prompt skills with real application development, because prompting alone is not a job.</p><h2>Where it is actually being used</h2><p>In customer support, generative models draft replies that a human reviews before sending. In finance and legal work, they summarise long documents and extract structured fields. In software teams, they accelerate boilerplate, tests, and documentation. In marketing, they produce first drafts at volume. The pattern is consistent: the model produces a draft, a person owns the outcome.</p><h2>The skills that transfer</h2><p>Understanding how to structure a prompt matters, but the durable skills are retrieval-augmented generation, evaluating output quality systematically, handling failure modes like hallucination, and wiring a model into an existing application through its API. Knowing when not to use a generative model is equally valuable.</p><h2>What to build</h2><p>Build something that touches real data: a document question-answering tool over your own files, a support assistant grounded in a real knowledge base, or a workflow that classifies and routes incoming requests. These demonstrate the full loop from data to deployed application.</p><h2>How ASB approaches it</h2><p>Our generative AI and agentic AI tracks focus on application development rather than theory, so students finish with deployed projects, an understanding of evaluation, and the vocabulary to discuss trade-offs in an interview.</p>",
    createdAt: "2024-02-15T00:00:00.000Z",
    updatedAt: "2024-02-15T00:00:00.000Z",
    published: true,
  },
];

const readBlogs = async () => {
  try {
    const raw = await readFile(blogsFile, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === "ENOENT") {
      await writeBlogs(seedBlogs);
      return seedBlogs;
    }
    throw error;
  }
};

const writeBlogs = async (blogs) => {
  await writeJsonAtomic(blogsFile, blogs);
};

const text = (value, max = 500) => {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
};

const email = (value) => {
  const cleaned = text(value, 254);
  if (!cleaned) return "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned) ? cleaned : "";
};

/**
 * Accepts the shapes people actually type - `+91 87147 73304`, `087147-73304`,
 * `(0471) 2345678` - and rejects anything that is not a plausible phone number.
 */
const phone = (value) => {
  const cleaned = text(value, 30);
  if (!cleaned) return "";
  if (!/^\+?[\d\s()-]+$/.test(cleaned)) return "";
  const digits = cleaned.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 ? cleaned : "";
};

const createId = () => `${Date.now().toString(36)}-${randomBytes(6).toString("base64url")}`;

const slugify = (value) =>
  text(value, 120)
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || createId();

/**
 * Allowlist sanitiser for blog body HTML.
 *
 * A denylist cannot be made correct by adding rules - anything not named here
 * is dropped, including every tag that can execute, navigate, or frame.
 */
const BLOG_HTML_POLICY = {
  allowedTags: [
    "p", "br", "hr",
    "h2", "h3", "h4", "h5", "h6",
    "strong", "b", "em", "i", "u", "s", "sup", "sub", "mark",
    "ul", "ol", "li",
    "blockquote", "pre", "code",
    "a", "img", "figure", "figcaption",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
    "span", "div",
  ],
  allowedAttributes: {
    a: ["href", "title"],
    img: ["src", "alt", "title", "width", "height", "loading"],
    th: ["colspan", "rowspan", "scope"],
    td: ["colspan", "rowspan"],
    "*": ["class"],
  },
  // Only these URL schemes survive; `javascript:` and `data:` in an href do not.
  allowedSchemes: ["http", "https", "mailto", "tel"],
  allowedSchemesByTag: { img: ["http", "https", "data"] },
  allowProtocolRelative: false,
  // Anything with a body that could execute is removed content-and-all.
  nonTextTags: ["style", "script", "textarea", "option", "noscript"],
  transformTags: {
    a: (tagName, attribs) => {
      const href = attribs.href || "";
      const isExternal = /^https?:\/\//i.test(href);
      return {
        tagName: "a",
        attribs: isExternal
          ? { ...attribs, target: "_blank", rel: "noopener noreferrer nofollow" }
          : attribs,
      };
    },
    img: (tagName, attribs) => ({
      tagName: "img",
      attribs: { ...attribs, loading: "lazy" },
    }),
  },
};

const sanitizeHtml = (value) => sanitizeHtmlLib(text(value, 20000), BLOG_HTML_POLICY);

const saveImage = async (imageData, slug) => {
  const data = text(imageData, 14000000);
  if (!data) return "";

  const match = data.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([a-zA-Z0-9+/=]+)$/);
  if (!match) throw new Error("Invalid image upload. Use PNG, JPG, WEBP, or GIF.");

  const ext = match[1] === "jpeg" ? "jpg" : match[1];
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > 10 * 1024 * 1024) {
    throw new Error("Blog image must be smaller than 10 MB.");
  }

  await mkdir(uploadDir, { recursive: true });
  const fileName = `${slug}-${createId()}.${ext}`;
  await writeFile(path.join(uploadDir, fileName), buffer);
  return `/uploads/${fileName}`;
};

/* ------------------------------------------------------------------ *
 * Sessions
 *
 * Each login mints a random token with a server-side expiry. Nothing is a
 * shared secret, and revoking a session is a delete rather than a redeploy.
 * ------------------------------------------------------------------ */

const sessions = new Map();

const pruneSessions = () => {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(token);
  }
};

const createSession = (username) => {
  pruneSessions();
  const token = randomBytes(32).toString("base64url");
  sessions.set(token, { username, expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
};

const resolveSession = (token) => {
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return session;
};

/** Constant-time string comparison that does not leak length through timing. */
const safeEqual = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    // Still burn a comparison so the failure cost does not depend on length.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
};

const sessionCookieOptions = () => ({
  httpOnly: true,
  secure: IS_PRODUCTION,
  sameSite: "strict",
  path: "/",
  maxAge: SESSION_TTL_MS,
});

/** Reads the session token from the HttpOnly cookie, falling back to Bearer. */
const readToken = (req) => {
  const cookieToken = req.cookies?.[SESSION_COOKIE];
  if (cookieToken) return cookieToken;
  const auth = req.get("authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : "";
};

const requireAdmin = (req, res, next) => {
  const session = resolveSession(readToken(req));
  if (!session) {
    return res.status(401).json({ error: "Admin authentication required." });
  }
  req.adminUser = session.username;
  next();
};

const submissionMeta = (req, verification = "screened") => ({
  id: createId(),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  status: "new",
  note: "",
  verification,
  ip: req.ip,
  userAgent: req.get("user-agent") || "",
});

/* ------------------------------------------------------------------ *
 * Public-form abuse screening
 *
 * The honeypot and timing checks stop basic form fillers; the conservative
 * pattern score catches the dotted-Gmail/random-token campaign seen in the
 * admin inbox. Turnstile is enforced server-side whenever its secret is set.
 * Rejected bots receive a normal success response so they do not adapt their
 * payload and retry. Nothing rejected is stored or forwarded by email.
 * ------------------------------------------------------------------ */

const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || "";
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const canonicalEmail = (value) => {
  const cleaned = email(value).toLowerCase();
  if (!cleaned) return "";
  const [local, domain] = cleaned.split("@");
  if (domain === "gmail.com" || domain === "googlemail.com") {
    return `${local.split("+")[0].replace(/\./g, "")}@gmail.com`;
  }
  return `${local.split("+")[0]}@${domain}`;
};

const hasSuspiciousEmailShape = (value) => {
  const cleaned = email(value).toLowerCase();
  if (!cleaned) return false;
  const [local, domain] = cleaned.split("@");
  const pieces = local.split(".");
  return (
    (domain === "gmail.com" || domain === "googlemail.com") &&
    pieces.length >= 5 &&
    pieces.filter((piece) => piece.length <= 2).length >= 3
  );
};

const looksMachineGenerated = (value) => {
  const cleaned = text(value, 1000);
  if (cleaned.length < 14 || cleaned.length > 80 || /\s/.test(cleaned)) return false;
  const letters = cleaned.replace(/[^a-z]/gi, "");
  const caseTransitions = (cleaned.match(/[a-z][A-Z]|[A-Z][a-z]/g) || []).length;
  return (
    letters.length / cleaned.length > 0.8 &&
    /[a-z]/.test(cleaned) &&
    /[A-Z]/.test(cleaned) &&
    caseTransitions >= 4 &&
    new Set(letters.toLowerCase()).size >= 10 &&
    !/[.!?,]/.test(cleaned)
  );
};

const hasSuspiciousNameShape = (value) => {
  const words = text(value, 120).toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  const letters = words.join("").replace(/[^a-z]/g, "");
  if (letters.length < 8) return false;
  const vowelRatio = (letters.match(/[aeiou]/g) || []).length / letters.length;
  return vowelRatio < 0.22 || words.some((word) => /[^aeiou\W]{5,}/i.test(word));
};

const verifyTurnstile = async (req) => {
  if (!TURNSTILE_SECRET_KEY) return { ok: true, verification: "screened" };
  const responseToken = text(req.body?.turnstileToken, 3000);
  if (!responseToken) return { ok: false, reason: "missing-turnstile" };

  try {
    const body = new URLSearchParams({
      secret: TURNSTILE_SECRET_KEY,
      response: responseToken,
      remoteip: req.ip,
    });
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(5000),
    });
    const result = await response.json().catch(() => ({}));
    return result.success
      ? { ok: true, verification: "turnstile" }
      : { ok: false, reason: "invalid-turnstile" };
  } catch (error) {
    console.warn("Turnstile verification unavailable:", error.message);
    // Fail closed. A challenge outage should not reopen the spam path.
    return { ok: false, reason: "turnstile-unavailable" };
  }
};

const screenSubmission = async (req, fields) => {
  if (text(req.body?.website, 200)) return { ok: false, reason: "honeypot" };

  let score = 0;
  const startedAt = Number(req.body?.formStartedAt);
  if (Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < 1500) score += 3;
  if (hasSuspiciousEmailShape(fields.email)) score += 2;
  if (looksMachineGenerated(fields.message)) score += 2;
  if (hasSuspiciousNameShape(fields.name)) score += 1;
  if (score >= 2) return { ok: false, reason: "automated-pattern" };

  return verifyTurnstile(req);
};

const silentlyRejectSubmission = (req, res, reason) => {
  console.warn(`Public form rejected (${reason}) from ${req.ip}`);
  return res.status(201).json({ ok: true });
};

// Turnstile failures are not proof of a bot: the visitor may not have finished
// the check, an extension may block it, or Cloudflare may be unreachable. Until
// 2026-10 these were silently discarded and real enquiries were lost while the
// visitor saw a thank-you message. Only the honeypot and the automated-pattern
// score (which no person trips) are still dropped; everything else is stored
// for the admin as "unverified" and is not emailed, so bots still never receive
// the notification key.
const HELD_SCREENING_REASONS = new Set(["missing-turnstile", "invalid-turnstile", "turnstile-unavailable"]);

const rejectOrHoldSubmission = async (req, res, type, fields, screening) => {
  if (!HELD_SCREENING_REASONS.has(screening.reason)) return silentlyRejectSubmission(req, res, screening.reason);
  console.warn(`Public form held as unverified (${screening.reason}) from ${req.ip}`);
  const submission = { ...submissionMeta(req, "unverified"), ...fields, screeningReason: screening.reason };
  const stored = await storeIfNew(type, submission);
  return res.status(201).json({ ok: true, id: stored.id });
};

/* ------------------------------------------------------------------ *
 * Inbox notification
 *
 * Web3Forms' free plan rejects server-side requests with HTTP 403. The backend
 * therefore returns a browser delivery instruction only after a submission has
 * passed validation, rate limits, spam screening and Turnstile. Rejected bots
 * never receive the public Web3Forms access key.
 * ------------------------------------------------------------------ */

const WEB3FORMS_KEY = process.env.WEB3FORMS_ACCESS_KEY || "";
const WEB3FORMS_ENDPOINT = "https://api.web3forms.com/submit";

if (!WEB3FORMS_KEY) {
  console.warn(
    "WEB3FORMS_ACCESS_KEY is not set. Forms will be stored in admin, but email notifications are disabled.",
  );
}

if (!TURNSTILE_SECRET_KEY) {
  console.warn(
    "TURNSTILE_SECRET_KEY is not set. Public forms use local spam screening without Cloudflare verification.",
  );
}

const inboxNotification = (formType, submission) => {
  if (!WEB3FORMS_KEY) return undefined;
  const { id, ip, userAgent, status, note, createdAt, updatedAt, ...fields } = submission;
  return {
    endpoint: WEB3FORMS_ENDPOINT,
    payload: {
        access_key: WEB3FORMS_KEY,
        from_name: "ASB Training Hub Website",
        subject: `New ${formType} - ASB Training Hub`,
        form_type: formType,
        reference_id: id,
        ...fields,
    },
  };
};

const getSubmissionList = (store, type) => {
  if (type === "inquiry") return store.inquiries;
  if (type === "application") return store.applications;
  if (type === "newsletter") return store.newsletters;
  return null;
};

const flattenSubmissions = (store) => [
  ...store.inquiries.map((item) => ({ ...item, type: "inquiry" })),
  ...store.applications.map((item) => ({ ...item, type: "application" })),
  ...store.newsletters.map((item) => ({ ...item, type: "newsletter" })),
].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

const storeIfNew = async (type, submission) =>
  updateStore((store) => {
    const target = getSubmissionList(store, type);
    const submittedAt = new Date(submission.createdAt).getTime();
    const identity = canonicalEmail(submission.email) || phone(submission.phone);
    const content = `${submission.course || ""}|${submission.message || ""}`.toLowerCase();
    const duplicate = target.find((item) => {
      const itemIdentity = canonicalEmail(item.email) || phone(item.phone);
      const itemContent = `${item.course || ""}|${item.message || ""}`.toLowerCase();
      const age = submittedAt - new Date(item.createdAt).getTime();
      return identity && itemIdentity === identity && itemContent === content && age < 24 * 60 * 60 * 1000;
    });
    if (duplicate) return { duplicate: true, id: duplicate.id };
    target.unshift(submission);
    return { duplicate: false, id: submission.id };
  });

/* ------------------------------------------------------------------ *
 * Courses
 *
 * Same shape as the static catalogue they replaced, so the public pages
 * render identically - plus an editable HTML body, two images and SEO
 * fields the admin controls.
 * ------------------------------------------------------------------ */

const COURSE_CATEGORIES = ["erp", "programming", "ai", "management", "internship"];

// Training programmes are a second catalogue of the same shape - short courses,
// workshops and corporate sessions - kept separate from the main course list so
// each has its own URLs, admin screen and sitemap entries.
const TRAINING_CATEGORIES = ["corporate", "workshop", "certification", "bootcamp", "online"];

// Declared here; the collections themselves are built once createCollection is
// defined, further down.
let coursesCollection;
let trainingCollection;

const readCourses = async () => coursesCollection.read();
const readTraining = async () => trainingCollection.read();

/** Trims a list field to clean, non-empty strings. */
const list = (value, maxItems = 40, maxLen = 300) => {
  if (!Array.isArray(value)) return [];
  return value.map((v) => text(v, maxLen)).filter(Boolean).slice(0, maxItems);
};

/** Question/answer pairs, both required. */
const faqList = (value) => {
  if (!Array.isArray(value)) return [];
  return value
    .map((f) => ({ q: text(f?.q, 300), a: text(f?.a, 1500) }))
    .filter((f) => f.q && f.a)
    .slice(0, 30);
};

const SITE_URL = "https://www.asbtraininghub.com";
const LOCATION_PAGES = [
  { slug: "trivandrum", name: "Trivandrum", title: "AI Courses in Trivandrum", delivery: "Classroom, hybrid and live online", description: "Join practical Generative AI, Agentic AI, programming, ERP and career courses at ASB Training Hub near Technopark in Trivandrum.", keywords: "Generative AI Course in Trivandrum, AI Course in Trivandrum, Agentic AI Course in Trivandrum, Best AI Institute in Trivandrum" },
  { slug: "kazhakootam-technopark", name: "Kazhakootam & Technopark", title: "AI Courses near Technopark, Kazhakootam", delivery: "Classroom near Technopark, hybrid and live online", description: "Explore AI, Agentic AI, Generative AI, programming and ERP training near Technopark Phase 1 in Kazhakootam, Trivandrum.", keywords: "AI Course in Kazhakootam, AI Training near Technopark, Generative AI Course near Technopark, Agentic AI Training Kazhakootam" },
  { slug: "kochi-ernakulam", name: "Kochi & Ernakulam", title: "AI Courses in Kochi and Ernakulam", delivery: "Live online", description: "Live online Generative AI and Agentic AI training for learners in Kochi and Ernakulam, with practical projects and career support.", keywords: "Generative AI Course in Kochi, AI Course in Kochi, AI Classes in Kochi, Agentic AI Course in Kochi, AI Course in Ernakulam" },
  { slug: "kozhikode-calicut", name: "Kozhikode & Calicut", title: "AI Courses in Kozhikode and Calicut", delivery: "Live online", description: "Join live online Generative AI, Agentic AI and job-oriented AI courses from Kozhikode and Calicut.", keywords: "Generative AI Course in Kozhikode, AI Course in Calicut, Agentic AI Course in Kozhikode" },
  { slug: "thrissur", name: "Thrissur", title: "AI Courses in Thrissur", delivery: "Live online", description: "Practical live online Generative AI and Agentic AI courses for students and professionals in Thrissur.", keywords: "AI Course in Thrissur, Agentic AI Course in Thrissur, Generative AI Training Thrissur" },
  { slug: "kollam", name: "Kollam", title: "AI Courses in Kollam", delivery: "Live online", description: "Learn Generative AI, Agentic AI and AI automation through live online courses for learners in Kollam.", keywords: "AI Course in Kollam, Agentic AI Course in Kollam, Generative AI Training Kollam" },
  { slug: "kottayam", name: "Kottayam", title: "AI Courses in Kottayam", delivery: "Live online", description: "Instructor-led online AI, Generative AI and Agentic AI training for students and working professionals in Kottayam.", keywords: "AI Course in Kottayam, Agentic AI Course in Kottayam, Generative AI Training Kottayam" },
  { slug: "kannur", name: "Kannur", title: "AI Courses in Kannur", delivery: "Live online", description: "Join practical live online Generative AI, Agentic AI and AI automation training from Kannur.", keywords: "AI Course in Kannur, Agentic AI Course in Kannur, Generative AI Training Kannur" },
  { slug: "alappuzha", name: "Alappuzha", title: "Agentic AI Courses in Alappuzha", delivery: "Live online", description: "Live online Agentic AI and Generative AI programmes with practical projects for learners in Alappuzha.", keywords: "Agentic AI Course in Alappuzha, AI Course in Alappuzha, Generative AI Training Alappuzha" },
  { slug: "palakkad", name: "Palakkad", title: "Agentic AI Courses in Palakkad", delivery: "Live online", description: "Study Agentic AI, Generative AI and AI automation through instructor-led online training from Palakkad.", keywords: "Agentic AI Course in Palakkad, AI Course in Palakkad, Generative AI Training Palakkad" },
  { slug: "malappuram", name: "Malappuram", title: "Agentic AI Courses in Malappuram", delivery: "Live online", description: "Career-focused online Agentic AI and Generative AI courses for students and professionals in Malappuram.", keywords: "Agentic AI Course in Malappuram, AI Course in Malappuram, Generative AI Training Malappuram" },
];
const LOCATION_TOPICS = [
  { slug: "generative-ai-course", name: "Generative AI Course", shortName: "Generative AI", category: "ai", summary: "Learn prompt engineering, large language models, RAG, AI application development and responsible use through guided practical projects.", outcomes: ["Prompt engineering for real tasks", "LLM and RAG application fundamentals", "Generative AI workflow projects", "Portfolio and career preparation"] },
  { slug: "agentic-ai-course", name: "Agentic AI Course", shortName: "Agentic AI", category: "ai", summary: "Build AI agents, tool-using workflows and multi-agent systems with practical automation projects and instructor guidance.", outcomes: ["AI agent architecture and planning", "Tool use and workflow automation", "Multi-agent application projects", "Deployment and career preparation"] },
  { slug: "ai-course", name: "Artificial Intelligence Course", shortName: "AI", category: "ai", summary: "Develop practical foundations in artificial intelligence, Python, machine learning, automation and applied AI projects.", outcomes: ["Python and AI foundations", "Machine learning concepts", "Applied AI and automation projects", "Certification and career guidance"] },
  { slug: "erp-sap-courses", name: "ERP Courses", shortName: "ERP", category: "erp", summary: "Build practical ERP skills across finance, materials, sales, production, HR, quality and technical modules through process-based training.", outcomes: ["Business process and ERP foundations", "Module-focused practical exercises", "Configuration and implementation concepts", "ERP career preparation"] },
  { slug: "programming-courses", name: "Programming Courses", shortName: "Programming", category: "programming", summary: "Learn programming through guided coding practice, application development and portfolio projects across popular languages and full-stack paths.", outcomes: ["Programming and problem-solving foundations", "Frontend and backend development", "Database and application projects", "Developer career preparation"] },
  { slug: "management-courses", name: "Management Courses", shortName: "Management", category: "management", summary: "Develop industry-focused skills in logistics, supply chain, warehouse, HR, finance, hospitality and IT management.", outcomes: ["Industry process fundamentals", "Operational and management tools", "Case studies and practical assignments", "Professional career preparation"] },
  { slug: "internship-programs", name: "Internship Programs", shortName: "Internship", category: "internship", summary: "Combine structured technical training with practical assignments, project experience and internship-oriented career preparation.", outcomes: ["Job-oriented technical training", "Guided practical projects", "Portfolio and interview preparation", "Internship and career support"] },
];
const locationDistrictPath = (location) => `/locations/kerala/${location.slug}`;
const locationTopicPath = (location, topic) => `${locationDistrictPath(location)}/${topic.slug}`;
const localizedCoursePath = (location, course) => `${locationDistrictPath(location)}/course/${course.slug}`;
// Exported from asb-ascend/src/data/aiLandingPages.ts so the server renders the
// same description, modules, projects and FAQs as the React page.
const AI_LANDING_PAGES = JSON.parse(await readFile(path.join(rootDir, "data", "ai-landing-pages.json"), "utf8"));
const AI_GUIDES = JSON.parse(await readFile(path.join(rootDir, "data", "ai-guides.json"), "utf8"));
const KEYWORD_COURSES = AI_GUIDES.filter((guide) => guide.kind === "keyword");
const SEO_AI_PAGES = JSON.parse(await readFile(path.join(rootDir, "data", "seo-ai-pages.json"), "utf8"));
// Copy of asb-ascend/src/data/aiCourseTopics.json. The backend must not read the
// frontend folder: it has another name on the server and startup would fail.
const AI_COURSE_TOPICS = JSON.parse(await readFile(path.join(rootDir, "data", "ai-course-topics.json"), "utf8"));
const SEO_TOPIC_KEYWORD_PAGES = JSON.parse(await readFile(path.join(rootDir, "data", "seo-topic-keyword-pages.json"), "utf8"));
const SEO_LOGISTICS_PAGES = JSON.parse(await readFile(path.join(rootDir, "data", "seo-logistics-pages.json"), "utf8"));
const SEO_PYTHON_PAGES = JSON.parse(await readFile(path.join(rootDir, "data", "seo-python-pages.json"), "utf8"));
const LOGISTICS_FAMILIES = {
  logistics: {
    label: "Logistics and Supply Chain Management",
    segment: "Diploma-in-Logistics-and-Supply-Chain-Management",
    primarySlug: "diploma-in-logistics-and-supply-chain-management",
    defaultImage: "/images/logistics-supply-chain-course-hero.webp",
    intro: "Learn how purchasing, inventory, transport, warehousing and customer service connect across a modern supply chain.",
  },
  warehouse: {
    label: "Warehouse and Inventory Management",
    segment: "Diploma-in-warehouse-Management",
    primarySlug: "diploma-in-warehouse-management",
    defaultImage: "/images/warehouse-inventory-course-hero.webp",
    intro: "Build practical knowledge of receiving, storage, stock accuracy, fulfilment, safety and warehouse operations.",
  },
};
const logisticsFamilyFromSegment = (segment = "") => {
  const normalized = segment.toLowerCase();
  return Object.entries(LOGISTICS_FAMILIES)
    .find(([family, details]) => normalized === family || normalized === details.segment.toLowerCase())?.[0];
};
const logisticsFamilyPath = (family) => `/course-training/${LOGISTICS_FAMILIES[family].segment}`;
const logisticsPagePath = (page) => page.slug === LOGISTICS_FAMILIES[page.family].primarySlug
  ? logisticsFamilyPath(page.family)
  : `${logisticsFamilyPath(page.family)}/${page.slug}`;
const logisticsPageImage = (page) => {
  const career = new Set(["career", "placement", "internship", "after-school", "graduate"]);
  const guidance = new Set(["fees", "admission", "question", "duration", "online", "near-me"]);
  if (page.family === "logistics") {
    if (career.has(page.intent)) return "/images/logistics-career-placement-hero.webp";
    if (guidance.has(page.intent)) return "/images/logistics-admission-fees-hero.webp";
  } else {
    if (career.has(page.intent)) return "/images/warehouse-career-placement-hero.webp";
    if (guidance.has(page.intent) || page.intent === "certification") return "/images/warehouse-inventory-analytics-hero.webp";
  }
  return LOGISTICS_FAMILIES[page.family].defaultImage;
};

// Last date the generated SEO page content changed. Google trusts lastmod only
// when it is accurate, so bump this whenever these templates or data change.
const GENERATED_CONTENT_UPDATED = "2026-12-07";

const staticSitemapRoutes = [
  { loc: "/", priority: "1.0", changefreq: "weekly" },
  { loc: "/about", priority: "0.8", changefreq: "monthly" },
  { loc: "/courses", priority: "0.95", changefreq: "weekly" },
  { loc: "/locations/kerala", priority: "0.9", changefreq: "monthly" },
  { loc: "/ai-courses", priority: "0.9", changefreq: "monthly" },
  ...AI_LANDING_PAGES.map((page)=>({loc:`/ai-courses/${page.slug}`,priority:"0.8",changefreq:"monthly"})),
  { loc: "/ai-guides", priority: "0.8", changefreq: "monthly" },
  ...AI_GUIDES.map((guide)=>({loc:`/ai-guides/${guide.slug}`,priority:"0.65",changefreq:"monthly"})),
  ...["agentic","generative"].map((family)=>({loc:`/course-training/${family}/ai`,priority:"0.9",changefreq:"weekly"})),
  ...SEO_AI_PAGES.map((page)=>({loc:`/course-training/${page.family}/ai/${page.slug}`,priority:page.question?"0.65":"0.75",changefreq:"monthly"})),
  ...AI_COURSE_TOPICS.map((topic)=>({loc:`/course-training/${topic.slug}`,priority:"0.9",changefreq:"monthly"})),
  ...SEO_TOPIC_KEYWORD_PAGES.map((page)=>({loc:`/course-training/${page.family}/${page.slug}`,priority:page.question?"0.65":"0.75",changefreq:"monthly"})),
  ...SEO_LOGISTICS_PAGES.map((page)=>({loc:logisticsPagePath(page),priority:page.slug===LOGISTICS_FAMILIES[page.family].primarySlug?"0.9":page.question?"0.65":"0.75",changefreq:page.slug===LOGISTICS_FAMILIES[page.family].primarySlug?"weekly":"monthly"})),
  ...SEO_PYTHON_PAGES.map((page)=>({loc:pythonPagePath(page),priority:page.slug===PYTHON_PRIMARY_SLUG?"0.9":page.question?"0.65":"0.75",changefreq:page.slug===PYTHON_PRIMARY_SLUG?"weekly":"monthly"})),
  { loc: "/course-training/logistics", priority: "0.85", changefreq: "monthly" },
  { loc: "/course-training/warehouse", priority: "0.85", changefreq: "monthly" },
  { loc: "/keyword-courses", priority: "0.85", changefreq: "monthly" },
  ...KEYWORD_COURSES.map((course)=>({loc:`/keyword-courses/${course.slug}`,priority:"0.7",changefreq:"monthly"})),
  { loc: "/reviews", priority: "0.7", changefreq: "monthly" },
  { loc: "/faq", priority: "0.8", changefreq: "monthly" },
  { loc: "/blog", priority: "0.8", changefreq: "weekly" },
  { loc: "/contact", priority: "0.85", changefreq: "monthly" },
  { loc: "/apply", priority: "0.9", changefreq: "monthly" },
  { loc: "/terms-and-conditions", priority: "0.5", changefreq: "yearly" },
  ...["erp", "programming", "ai", "management", "internship"].map((c) => ({
    loc: `/courses/${c}`, priority: "0.9", changefreq: "weekly",
  })),
  { loc: "/training", priority: "0.9", changefreq: "weekly" },
  ...LOCATION_PAGES.flatMap((location) => [
    { loc: locationDistrictPath(location), priority: "0.85", changefreq: "monthly" },
    ...LOCATION_TOPICS.map((topic) => ({ loc: locationTopicPath(location, topic), priority: "0.8", changefreq: "monthly" })),
  ]),
].map((route) => ({ lastmod: GENERATED_CONTENT_UPDATED, ...route }));

const escapeXml = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const escapeHtml = (value) =>
  String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const stripHtml = (value) =>
  String(value || "")
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const truncateText = (value, max = 160) => {
  const cleaned = stripHtml(value);
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
};

const absoluteAssetUrl = (value) => {
  if (!value) return `${SITE_URL}/site-logo.png`;
  if (/^https?:\/\//i.test(value)) return value;
  return `${SITE_URL}${value.startsWith("/") ? value : `/${value}`}`;
};

/** BreadcrumbList so answer engines can place a page inside the site. */
const breadcrumbList = (trail) => ({
  "@context": "https://schema.org",
  "@type": "BreadcrumbList",
  itemListElement: trail.map((crumb, index) => ({
    "@type": "ListItem",
    position: index + 1,
    name: crumb.name,
    item: `${SITE_URL}${crumb.path}`,
  })),
});

const readFrontendIndex = async () => {
  const candidates = [
    // Lets the end-to-end suite render pages from its own test build.
    ...(process.env.FRONTEND_INDEX ? [path.resolve(process.env.FRONTEND_INDEX)] : []),
    path.resolve(rootDir, "../frontend/dist/index.html"),
    path.resolve(rootDir, "../asb-ascend/dist/index.html"),
    path.resolve(rootDir, "../../frontend/dist/index.html"),
    path.resolve(rootDir, "../../asb-ascend/dist/index.html"),
  ];

  for (const filePath of candidates) {
    try {
      return await readFile(filePath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`Unable to read frontend index from ${filePath}:`, error.message);
      }
    }
  }

  throw new Error("Frontend index.html not found. Run the frontend build before enabling SEO fallback routes.");
};

const upsertHeadTag = (html, pattern, replacement) => {
  if (pattern.test(html)) return html.replace(pattern, replacement);
  return html.replace("</head>", `    ${replacement}\n  </head>`);
};

const renderSeoHtml = async ({
  title,
  description,
  keywords,
  canonicalPath,
  image = "/site-logo.png",
  type = "website",
  jsonLd,
  visibleHtml = "",
  noindex = false,
}) => {
  const canonical = `${SITE_URL}${canonicalPath}`;
  const imageUrl = absoluteAssetUrl(image);
  const safeTitle = escapeHtml(title);
  const safeDescription = escapeHtml(description);
  void keywords;
  const safeCanonical = escapeHtml(canonical);
  const safeImage = escapeHtml(imageUrl);

  let html = await readFrontendIndex();

  html = upsertHeadTag(html, /<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`);
  html = upsertHeadTag(html, /<meta\s+name=["']description["'][^>]*>/i, `<meta name="description" content="${safeDescription}">`);
  // Search engines ignore meta keywords and the tag publishes target terms to
  // competitors, so it is stripped; `keywords` is still accepted from callers.
  html = html.replace(/\s*<meta\s+name=["']keywords["'][^>]*>/gi, "");
  html = upsertHeadTag(
    html,
    /<meta\s+name=["']robots["'][^>]*>/i,
    `<meta name="robots" content="${noindex ? "noindex, nofollow" : "index, follow"}">`,
  );
  html = upsertHeadTag(html, /<link\s+rel=["']canonical["'][^>]*>/i, `<link rel="canonical" href="${safeCanonical}" />`);
  html = upsertHeadTag(html, /<meta\s+property=["']og:title["'][^>]*>/i, `<meta property="og:title" content="${safeTitle}">`);
  html = upsertHeadTag(html, /<meta\s+property=["']og:description["'][^>]*>/i, `<meta property="og:description" content="${safeDescription}">`);
  html = upsertHeadTag(html, /<meta\s+property=["']og:type["'][^>]*>/i, `<meta property="og:type" content="${escapeHtml(type)}" />`);
  html = upsertHeadTag(html, /<meta\s+property=["']og:url["'][^>]*>/i, `<meta property="og:url" content="${safeCanonical}" />`);
  html = upsertHeadTag(html, /<meta\s+property=["']og:image["'][^>]*>/i, `<meta property="og:image" content="${safeImage}">`);
  html = upsertHeadTag(html, /<meta\s+name=["']twitter:title["'][^>]*>/i, `<meta name="twitter:title" content="${safeTitle}">`);
  html = upsertHeadTag(html, /<meta\s+name=["']twitter:description["'][^>]*>/i, `<meta name="twitter:description" content="${safeDescription}">`);
  html = upsertHeadTag(html, /<meta\s+name=["']twitter:image["'][^>]*>/i, `<meta name="twitter:image" content="${safeImage}">`);

  // Accepts one block or several, so a page can ship an entity plus breadcrumbs.
  for (const block of [].concat(jsonLd || [])) {
    html = html.replace(
      "</head>",
      () => `    <script type="application/ld+json" data-server-json-ld="true">${JSON.stringify(block).replace(/</g, "\\u003c")}</script>\n  </head>`
    );
  }

  // React replaces this shell when JavaScript loads. Until then, crawlers and
  // visitors still receive the page's real heading, text and crawlable links.
  if (visibleHtml) {
    html = html.replace(
      /<div\s+id=["']root["']\s*>\s*<\/div>/i,
      () => `<div id="root">${visibleHtml}</div>`,
    );
  }

  // The API responses this page's React code asks for. Embedding them means the
  // page never depends on a second request: Googlebot was refused /api/ and saw
  // "not found" pages where the course should be.
  const data = noindex ? {} : await pageData(canonicalPath);
  if (Object.keys(data).length) {
    html = html.replace(
      "</body>",
      () => `<script type="application/json" id="asb-page-data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>\n</body>`,
    );
  }

  return html;
};

// The menu and footer links React draws, so crawlers that do not run JavaScript
// (most AI assistants) can also reach every section from every page.
const SITE_LINKS = [
  ["/", "Home"], ["/about", "About"], ["/courses", "All courses"], ["/courses/erp", "ERP courses"],
  ["/courses/programming", "Programming courses"], ["/courses/ai", "AI courses"], ["/courses/management", "Management courses"],
  ["/courses/internship", "Internship programs"], ["/ai-courses", "AI courses in Kerala"],
  ["/course-training/python-full-stack", "Python full stack course in Kerala"],
  ...AI_COURSE_TOPICS.map((topic) => [`/course-training/${topic.slug}`, topic.title]),
  ["/course-training/Diploma-in-Logistics-and-Supply-Chain-Management", "Diploma in Logistics and Supply Chain Management"],
  ["/course-training/Diploma-in-warehouse-Management", "Diploma in Warehouse Management"],
  ["/training", "Training programmes"], ["/locations/kerala", "Course locations in Kerala"], ["/reviews", "Student reviews"],
  ["/faq", "FAQ"], ["/blog", "Blog"], ["/apply", "Apply"], ["/contact", "Contact"], ["/terms-and-conditions", "Terms and conditions"],
];
const SITE_NAV = `<nav aria-label="Site"><ul>${SITE_LINKS.map(([href, label]) => `<li><a href="${href}">${label}</a></li>`).join("")}</ul></nav>`;

const pageShell = ({ heading, intro, body = "", links = [] }) => `
<main data-server-rendered="true" style="max-width:72rem;margin:0 auto;padding:8rem 1.5rem 4rem;font-family:system-ui,sans-serif">
  <h1>${escapeHtml(heading)}</h1>
  ${intro ? `<p>${escapeHtml(intro)}</p>` : ""}
  ${body}
  ${links.length ? `<nav aria-label="Related pages"><ul>${links.map((link) => `<li><a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></li>`).join("")}</ul></nav>` : ""}
</main>${SITE_NAV}`;

const catalogueShell = ({ heading, intro, items, prefix, after = "", links = [] }) =>
  pageShell({
    heading,
    intro,
    links,
    body: `<section aria-label="${escapeHtml(heading)}"><ul>${items
      .map(
        (item) => `<li><article><h2><a href="${prefix}/${escapeHtml(item.slug)}">${escapeHtml(item.title)}</a></h2><p>${escapeHtml(item.description || item.excerpt || item.overview || "")}</p>${item.duration ? `<p>${escapeHtml(item.duration)} · ${escapeHtml(item.mode || "")}</p>` : ""}</article></li>`,
      )
      .join("")}</ul></section>${after}`,
  });

const detailShell = ({ heading, intro, content = "", sections = [], faqs = [], links = [] }) =>
  pageShell({
    heading,
    intro,
    links,
    body: [
      content,
      ...sections
        .filter((section) => section.items?.length)
        .map(
          (section) => `<section><h2>${escapeHtml(section.title)}</h2><ul>${section.items
            .map((item) => `<li>${escapeHtml(item)}</li>`)
            .join("")}</ul></section>`,
        ),
      faqs.length
        ? `<section><h2>Frequently asked questions</h2>${faqs
            .map((faq) => `<h3>${escapeHtml(faq.q)}</h3><p>${escapeHtml(faq.a)}</p>`)
            .join("")}</section>`
        : "",
    ].join(""),
  });

/** Catalogue URLs for the sitemap, straight from the live stores. */
const readCourseSitemapRoutes = async () => {
  const entry = (prefix, priority) => (c) => ({
    loc: `${prefix}/${c.slug}`,
    priority,
    changefreq: "monthly",
    lastmod: (c.updatedAt || c.createdAt || '').slice(0, 10) || undefined,
  });

  const published = (items) => items.filter((c) => c.published !== false && c.slug);

  const publishedCourses = published(await readCourses());
  const courses = publishedCourses.map(entry("/course", "0.85"));
  const localizedCourses = LOCATION_PAGES.flatMap((location) => publishedCourses.map((course) => ({
    loc: localizedCoursePath(location, course),
    priority: "0.75",
    changefreq: "monthly",
    lastmod: (course.updatedAt || course.createdAt || '').slice(0, 10) || undefined,
  })));
  const publishedTraining = published(await readTraining());
  const training = publishedTraining.map(entry("/training", "0.8"));
  const trainingCategories = [...new Set(publishedTraining.map((item) => item.category))]
    .filter((category) => TRAINING_CATEGORIES.includes(category))
    .map((category) => ({
      loc: `/training/category/${category}`,
      priority: "0.8",
      changefreq: "weekly",
      // A category page changes when its own text or any programme in it changes.
      lastmod: publishedTraining
        .filter((item) => item.category === category)
        .map((item) => (item.updatedAt || item.createdAt || "").slice(0, 10))
        .concat(TRAINING_CATEGORY_CONTENT[category] ? TRAINING_CONTENT_UPDATED : [])
        .sort()
        .pop() || undefined,
    }));

  return [...courses, ...localizedCourses, ...trainingCategories, ...training];
};

app.get("/sitemap.xml", async (_req, res, next) => {
  try {
    const blogs = await readBlogs();
    const courseRoutes = await readCourseSitemapRoutes();
    const blogRoutes = blogs
      .filter((b) => b.published !== false && b.slug)
      .map((b) => ({
        loc: `/blog/${b.slug}`,
        priority: "0.65",
        changefreq: "monthly",
        lastmod: (b.updatedAt || b.createdAt || '').slice(0, 10) || undefined,
      }));

    const allRoutes = [...staticSitemapRoutes, ...courseRoutes, ...blogRoutes];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${allRoutes
  .map(
    ({ loc, priority, changefreq, lastmod }) =>
      `  <url>\n    <loc>${escapeXml(`${SITE_URL}${loc}`)}</loc>${lastmod ? `\n    <lastmod>${escapeXml(lastmod)}</lastmod>` : ""}\n    <changefreq>${escapeXml(changefreq)}</changefreq>\n    <priority>${escapeXml(priority)}</priority>\n  </url>`
  )
  .join("\n")}
</urlset>`;

    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(xml);
  } catch (error) {
    next(error);
  }
});

app.get("/llms.txt", async (_req, res, next) => {
  try {
    const published = (items) => items.filter((item) => item.published !== false && item.slug);
    const courses = published(await readCourses());
    const training = published(await readTraining());
    const blogs = published(await readBlogs());
    const courseSections = COURSE_CATEGORIES.map((category) => {
      const items = courses.filter((item) => item.category === category);
      if (!items.length) return "";
      const label = items[0].categoryLabel || category;
      return `### ${label}\n\n${items.map((item) => `- ${item.title} — ${item.duration}, ${item.mode}: ${SITE_URL}/course/${item.slug}`).join("\n")}`;
    }).filter(Boolean).join("\n\n");
    const trainingSections = TRAINING_CATEGORIES.map((category) => {
      const items = training.filter((item) => item.category === category);
      if (!items.length) return "";
      const label = items[0].categoryLabel || category;
      return `### ${label}\n\n${items.map((item) => `- ${item.title} — ${item.duration}, ${item.mode}: ${SITE_URL}/training/${item.slug}`).join("\n")}`;
    }).filter(Boolean).join("\n\n");
    const recentPosts = blogs
      .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")))
      .slice(0, 20)
      .map((item) => `- ${item.title}: ${SITE_URL}/blog/${item.slug}`)
      .join("\n");

    const body = `# ASB Training Hub

ASB Training Hub is a career training institute near Technopark in Kazhakootam, Trivandrum, Kerala. It offers practical ERP, programming, AI, management, internship and professional training with career support.

## Verified contact details

- Website: ${SITE_URL}/
- Address: 105-2, The Atomic, Near Technopark Phase 1, Kazhakootam, Trivandrum, Kerala 695581
- Phone and WhatsApp: +91 87147 73304
- Email: info@asbtraininghub.com
- Hours: Monday to Saturday, 9:00 AM to 6:00 PM
- Sitemap: ${SITE_URL}/sitemap.xml
- Article feed: ${SITE_URL}/feed.xml

## Coverage

- Classroom training runs at the campus near Technopark in Kazhakootam, Trivandrum.
- Learners in other Kerala districts attend through live-online batches. District pages on this site describe online access, not local branches.
- Fees are given on request by phone, WhatsApp or the enquiry form. Do not quote a fee for ASB Training Hub.
- Placement support covers resume guidance, interview preparation and eligible job referrals. Placement is not guaranteed.

## Courses (${courses.length})

${courseSections}

## Training programmes (${training.length})

${trainingSections}

## Python full stack course guides (${SEO_PYTHON_PAGES.length})

- Python Full Stack course: ${SITE_URL}/course/python-full-stack
- Python course, fees, internship, career and Kerala location guides: ${SITE_URL}/course-training/${PYTHON_SEGMENT}
- Learners outside Trivandrum join the Python course through live-online batches; there are no branches in other towns.

## AI specialization course guides (${AI_COURSE_TOPICS.length})

${AI_COURSE_TOPICS.map((topic) => `- ${topic.title}: ${SITE_URL}/course-training/${topic.slug}`).join("\n")}

## Individual topic keyword pages (${SEO_TOPIC_KEYWORD_PAGES.length})

Keyword phrases map to distinct answer pages at: ${SITE_URL}/course-training/{topic}/{keyword-slug}. These pages cover course, institute, pricing, duration, eligibility, modality, project, career and Kerala location intent.

## Course locations (${LOCATION_PAGES.length})

${LOCATION_PAGES.map((location) => `- ${location.title} — ${location.delivery}: ${SITE_URL}${locationDistrictPath(location)}\n${LOCATION_TOPICS.map((topic) => `  - ${topic.name}: ${SITE_URL}${locationTopicPath(location, topic)}`).join("\n")}`).join("\n")}

## Recent articles

${recentPosts || "No published articles."}

Use canonical URLs from the sitemap. Do not index or quote private administration pages under /admin/.
`;
    res.type("text/plain");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(body);
  } catch (error) {
    next(error);
  }
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "asb-backend" });
});

const ANALYTICS_EVENT_TYPES = new Set(["page_view", "engagement", "form_submit", "direct_contact", "click"]);
// A second identical click inside this window is a double-tap or a bubbling
// duplicate, not a second decision by the visitor.
const CLICK_DUPLICATE_WINDOW_MS = 2000;
const CONTACT_CHANNELS = new Set(["whatsapp", "phone", "email"]);

const isDuplicateClick = (events, event) => {
  if (event.eventType !== "click") return false;
  const since = Date.parse(event.createdAt) - CLICK_DUPLICATE_WINDOW_MS;
  for (let i = events.length - 1, scanned = 0; i >= 0 && scanned < 300; i -= 1, scanned += 1) {
    const prior = events[i];
    if (Date.parse(prior.createdAt) < since) break;
    if (
      prior.eventType === "click" &&
      prior.sessionId === event.sessionId &&
      prior.path === event.path &&
      prior.target === event.target &&
      prior.label === event.label
    ) return true;
  }
  return false;
};

app.post("/api/analytics/events", async (req, res, next) => {
  try {
    const eventType = text(req.body?.eventType, 30);
    if (!ANALYTICS_EVENT_TYPES.has(eventType)) return res.status(400).json({ error: "Invalid analytics event." });
    const userAgent = text(req.get("user-agent"), 500);
    // Crawlers and monitoring tools run the page's JavaScript too; they are not visitors.
    if (isBotUserAgent(userAgent)) return res.status(202).json({ ok: true, ignored: "bot" });
    const geo = await lookupLocation(req.ip);
    const result = await recordAnalytics({
      id: `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
      eventType, sessionId: text(req.body?.sessionId, 80), visitorId: text(req.body?.visitorId, 80),
      path: text(req.body?.path, 500) || "/",
      title: text(req.body?.title, 200), referrer: text(req.body?.referrer, 500),
      searchTerm: text(req.body?.searchTerm, 300), landingKeyword: text(req.body?.landingKeyword, 300),
      campaign: text(req.body?.campaign, 200), source: text(req.body?.source, 100),
      durationSeconds: Math.max(0, Math.min(86400, Number(req.body?.durationSeconds) || 0)),
      scrollDepth: Math.max(0, Math.min(100, Number(req.body?.scrollDepth) || 0)),
      formType: text(req.body?.formType, 30), email: text(req.body?.email, 254).toLowerCase(),
      channel: text(req.body?.channel, 30), placement: text(req.body?.placement, 80),
      label: text(req.body?.label, 120), target: text(req.body?.target, 300),
      ip: req.ip, userAgent, ...describeDevice(userAgent),
      country: geo.country || text(req.get("cf-ipcountry"), 10),
      countryCode: geo.countryCode,
      region: geo.region || text(req.get("cf-region"), 100),
      city: geo.city || text(req.get("cf-ipcity"), 100),
      createdAt: new Date().toISOString(),
    }, isDuplicateClick);
    res.status(202).json({ ok: true, duplicate: result.duplicate });
  } catch (error) { next(error); }
});

/** Older rows were stored before IP location and click tracking existed; fill them in. */
const enrichAnalyticsEvents = async (events) => {
  const locations = new Map();
  for (const event of events) {
    if (!event.city && !event.country && event.ip && !locations.has(event.ip)) {
      locations.set(event.ip, await lookupLocation(event.ip));
    }
  }
  return events.map((event) => {
    const geo = !event.city && !event.country && event.ip ? locations.get(event.ip) : null;
    const device = event.device ? {} : describeDevice(event.userAgent);
    const enriched = { ...event, ...device, ...(geo ? { city: geo.city, region: geo.region, country: geo.country, countryCode: geo.countryCode } : {}) };
    // Before generic click tracking, the WhatsApp button sent a "direct_contact" event.
    if (event.eventType === "direct_contact") {
      return { ...enriched, eventType: "click", channel: event.channel || "whatsapp", label: event.label || "WhatsApp button", target: event.target || "WhatsApp" };
    }
    return enriched;
  }).filter((event) => !isBotUserAgent(event.userAgent));
};

app.get("/api/admin/analytics", requireAdmin, async (req, res, next) => {
  try {
    const now = new Date();
    const parseDay = (value, end = false) => {
      if (!value) return null;
      const parsed = new Date(`${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    };
    const from = parseDay(text(req.query.from, 10)) || new Date(now.getTime() - 29 * 86400000);
    const to = parseDay(text(req.query.to, 10), true) || now;
    if (from > to) return res.status(400).json({ error: "Invalid analytics date range." });
    const events = await enrichAnalyticsEvents((await readAnalytics()).filter((event) => {
      const created = new Date(event.createdAt);
      return created >= from && created <= to;
    }));

    const visitorOf = (event) => event.visitorId || event.sessionId || event.ip || "unknown";
    const locationOf = (event) => formatLocation(event);
    const sessions = new Set(events.map((event) => event.sessionId).filter(Boolean));
    const visitors = new Set(events.map(visitorOf));
    const views = events.filter((event) => event.eventType === "page_view");
    const submissions = events.filter((event) => event.eventType === "form_submit");
    const clicks = events.filter((event) => event.eventType === "click");
    const contactClicks = clicks.filter((event) => CONTACT_CHANNELS.has(event.channel));
    const engagement = events.filter((event) => event.eventType === "engagement");
    const average = (key) => Math.round(engagement.reduce((sum, e) => sum + (e[key] || 0), 0) / Math.max(1, engagement.length));
    const group = (items, key) => Object.entries(items.reduce((acc, item) => { const value = (typeof key === "function" ? key(item) : item[key]) || "Unknown"; acc[value] = (acc[value] || 0) + 1; return acc; }, {})).sort((a, b) => b[1] - a[1]);

    // Totals plus distinct visitors, so repeat clicks by one person are visible
    // but do not inflate how many people acted.
    const tally = (items, keyOf) => {
      const rows = new Map();
      for (const item of items) {
        const key = keyOf(item);
        const row = rows.get(key) || { key, total: 0, visitors: new Set(), last: "" };
        row.total += 1;
        row.visitors.add(visitorOf(item));
        if (item.createdAt > row.last) row.last = item.createdAt;
        rows.set(key, row);
      }
      return [...rows.values()]
        .map(({ visitors: v, ...row }) => ({ ...row, unique: v.size, repeats: row.total - v.size }))
        .sort((a, b) => b.total - a.total);
    };

    const channels = tally(clicks, (e) => e.channel || "other").map(({ key, ...row }) => ({ channel: key, ...row }));
    const topClicks = tally(clicks, (e) => JSON.stringify([e.channel || "other", e.label || "", e.target || ""]))
      .slice(0, 40)
      .map(({ key, ...row }) => { const [channel, label, target] = JSON.parse(key); return { channel, label, target, ...row }; });

    const locationRows = new Map();
    for (const event of events) {
      const location = locationOf(event);
      const row = locationRows.get(location) || { location, visitors: new Set(), pageViews: 0, contactClicks: 0, formSubmissions: 0 };
      row.visitors.add(visitorOf(event));
      if (event.eventType === "page_view") row.pageViews += 1;
      if (event.eventType === "click" && CONTACT_CHANNELS.has(event.channel)) row.contactClicks += 1;
      if (event.eventType === "form_submit") row.formSubmissions += 1;
      locationRows.set(location, row);
    }
    const locations = [...locationRows.values()]
      .map(({ visitors: v, ...row }) => ({ ...row, visitors: v.size }))
      .sort((a, b) => b.visitors - a.visitors || b.pageViews - a.pageViews)
      .slice(0, 50);

    // Every click in time order, numbered per visitor and target so the admin
    // can tell a first click from the same person tapping again.
    const seen = new Map();
    const clickLog = [...clicks]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((e) => {
        const key = `${visitorOf(e)}|${e.channel}|${e.target}`;
        const repeat = (seen.get(key) || 0) + 1;
        seen.set(key, repeat);
        return {
          id: e.id, createdAt: e.createdAt, path: e.path, title: e.title, label: e.label, target: e.target,
          channel: e.channel || "other", placement: e.placement, location: locationOf(e),
          device: e.device, os: e.os, browser: e.browser, visitor: visitorOf(e).slice(0, 8), repeat, ip: e.ip,
        };
      })
      .reverse()
      .slice(0, 500);

    res.json({
      range: { from: from.toISOString(), to: to.toISOString() },
      summary: {
        pageViews: views.length,
        sessions: sessions.size,
        visitors: visitors.size,
        formSubmissions: submissions.length,
        clicks: clicks.length,
        uniqueClickers: new Set(clicks.map(visitorOf)).size,
        contactClicks: contactClicks.length,
        contactVisitors: new Set(contactClicks.map(visitorOf)).size,
        directContacts: contactClicks.length,
        averageScrollDepth: average("scrollDepth"),
        averageDurationSeconds: average("durationSeconds"),
      },
      channels,
      topClicks,
      locations,
      clickLog,
      devices: group(views, "device"),
      topPages: group(views, "path").slice(0, 25),
      keywords: group(views.map((e) => ({ ...e, keyword: e.searchTerm || e.landingKeyword })), "keyword").slice(0, 50),
      sources: group(views, "source").slice(0, 25),
      submissions: submissions.slice(-100).reverse(),
      recentEvents: events.slice(-250).reverse(),
    });
  } catch (error) { next(error); }
});

const STATIC_FAQS = [
  ["What is ASB Training Hub?", "ASB Training Hub is a professional training institute near Technopark in Kazhakootam, Trivandrum."],
  ["Where is ASB Training Hub located?", "105-2, The Atomic, Near Technopark Phase 1, Kazhakootam, Trivandrum, Kerala 695581."],
  ["Do you offer online classes?", "Yes. Live online and classroom options are available, depending on the programme."],
  ["Do you provide placement support?", "Students receive career support such as resume guidance, interview preparation and eligible job referrals. Placement is not guaranteed."],
  ["How do I apply?", "Use the application page, call +91 87147 73304, or visit the campus during office hours."],
  ["What are the office hours?", "Monday to Saturday, 9:00 AM to 6:00 PM."],
].map(([q, a]) => ({ q, a }));

const ORGANIZATION_SCHEMA = {
  "@context": "https://schema.org",
  "@type": "EducationalOrganization",
  "@id": `${SITE_URL}/#organization`,
  name: "ASB Training Hub",
  url: `${SITE_URL}/`,
  logo: `${SITE_URL}/site-logo.png`,
  telephone: "+918714773304",
  email: "info@asbtraininghub.com",
  address: {
    "@type": "PostalAddress",
    streetAddress: "105-2, The Atomic, Near Technopark Phase 1, Kazhakootam",
    addressLocality: "Trivandrum",
    addressRegion: "Kerala",
    postalCode: "695581",
    addressCountry: "IN",
  },
  sameAs: [
    "https://www.facebook.com/share/1CsFkSP9E2/",
    "https://www.instagram.com/asbtraininghub",
    "https://www.linkedin.com/company/asb-training-hub/",
    "https://www.youtube.com/@ASBTrainingHub",
    "https://x.com/Asbtraininghub",
  ],
};


// Text shown by the React homepage and About page (Index.tsx, About.tsx). The
// server sends the same content so crawlers that do not run JavaScript, and
// visitors on a slow connection, see the real page instead of an empty shell.
const HOME_CATEGORIES = [
  { id: "erp", label: "ERP Modules", description: "Enterprise Resource Planning — finance, supply chain, HR, manufacturing and beyond" },
  { id: "programming", label: "Programming Languages", description: "Master modern programming languages and full-stack development" },
  { id: "ai", label: "AI Trainings", description: "Artificial Intelligence, Machine Learning, Deep Learning & Generative AI" },
  { id: "management", label: "Management Courses", description: "Professional diploma programs in logistics, HR, finance & IT management" },
  { id: "internship", label: "Internship Programs", description: "Industry-ready training programs with guaranteed internship experience" },
];
const HOME_WHY_CHOOSE = [
  ["Industry-Expert Trainers", "Learn from professionals with 10+ years of real-world experience in top companies."],
  ["Placement Support", "Dedicated placement cell with 200+ hiring partners and career counseling."],
  ["Practical Learning", "Hands-on projects, live case studies, and real-world simulations — not just theory."],
  ["Recognized Certifications", "Industry-recognized certificates that add weight to your resume."],
  ["Career Growth Focus", "Structured career roadmaps, mock interviews, and resume building workshops."],
  ["Flexible Learning", "Online and offline modes with weekend batches for working professionals."],
];
const HOME_FAQS = [
  { q: "What makes ASB Training Hub different from other institutes?", a: "We focus on practical, job-oriented training with industry-expert trainers, real projects, internship support, and dedicated placement assistance. Our curriculum is constantly updated to match industry demands." },
  { q: "Do you offer online classes?", a: "Yes! We offer both online and offline modes. Our online classes are live and interactive with the same quality as in-person sessions." },
  { q: "Is there any placement guarantee?", a: "We provide dedicated placement support including resume building, mock interviews, and connections with 200+ hiring partners. While we don't guarantee placement, our track record speaks for itself." },
  { q: "Can working professionals join?", a: "Absolutely! We have weekend and evening batches designed specifically for working professionals looking to upskill." },
];
const ABOUT_TIMELINE = [
  ["2018", "Founded", "ASB Training Hub established in Trivandrum with a vision for career-focused education."],
  ["2019", "ERP Programs Launched", "Introduced comprehensive ERP training programs with industry-certified trainers."],
  ["2020", "Online Platform", "Expanded to online learning, reaching students across Kerala and beyond."],
  ["2021", "AI & Programming", "Added cutting-edge AI, Machine Learning, and full-stack programming courses."],
  ["2022", "Internship Programs", "Launched internship partnerships with 100+ companies for hands-on experience."],
  ["2023", "5000+ Alumni", "Crossed 5000 trained students with 85%+ placement rate."],
  ["2024", "Expansion", "Expanded course catalog to 50+ programs including Agentic AI and GenAI."],
];

const htmlSection = (heading, inner) => `<section><h2>${escapeHtml(heading)}</h2>${inner}</section>`;
const htmlParagraphs = (...paragraphs) => paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("");
const htmlLinkList = (links) => `<ul>${links.map((l) => `<li><a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a>${l.note ? ` — ${escapeHtml(l.note)}` : ""}</li>`).join("")}</ul>`;

const renderHomeBody = async () => {
  const courses = (await readCourses()).filter((c) => c.published !== false);
  const categories = HOME_CATEGORIES.map((category) => {
    const items = courses.filter((c) => c.category === category.id);
    return `<section><h3><a href="/courses/${category.id}">${escapeHtml(category.label)}</a></h3><p>${escapeHtml(category.description)}</p>${items.length ? htmlLinkList(items.map((c) => ({ href: `/course/${c.slug}`, label: c.title, note: [c.duration, c.mode].filter(Boolean).join(", ") }))) : ""}</section>`;
  }).join("");
  return [
    htmlSection("Featured Course Categories", `<p>Choose from 50+ industry-focused courses designed to launch or accelerate your career.</p>${categories}`),
    htmlSection("Why Choose ASB Training Hub?", `<ul>${HOME_WHY_CHOOSE.map(([t, d]) => `<li><strong>${escapeHtml(t)}</strong>: ${escapeHtml(d)}</li>`).join("")}</ul>`),
    htmlSection("Internship + Placement Support", htmlParagraphs("Get hands-on industry experience with our internship programs. We partner with 200+ companies to ensure your career takes off.")),
    htmlSection("Specialised learning paths", htmlLinkList([
      { href: `/course-training/${PYTHON_SEGMENT}`, label: "Python full stack development course in Kerala" },
      { href: "/ai-courses", label: "AI courses in Kerala", note: "Generative AI, Agentic AI, LLM, RAG and MCP learning paths" },
      { href: logisticsFamilyPath("logistics"), label: "Diploma in Logistics and Supply Chain Management" },
      { href: logisticsFamilyPath("warehouse"), label: "Diploma in Warehouse Management" },
      { href: "/training", label: "Corporate training, workshops and bootcamps" },
      { href: "/locations/kerala", label: "Course locations across Kerala" },
      { href: "/blog", label: "Career guides and course articles" },
    ])),
    htmlSection("Frequently Asked Questions", HOME_FAQS.map((f) => `<h3>${escapeHtml(f.q)}</h3><p>${escapeHtml(f.a)}</p>`).join("")),
    htmlSection("Ready to Transform Your Career?", htmlParagraphs("Fill out the inquiry form and our team will get back to you within 24 hours. Or simply WhatsApp us for instant support.")),
  ].join("");
};

const ABOUT_BODY = [
  htmlSection("From a Vision to Kerala's Leading Training Hub", htmlParagraphs(
    "ASB Training Hub was founded with a simple belief — quality education should be practical, industry-relevant, and career-focused. Located near Technopark in Kazhakootam, we bring together top industry professionals as trainers, cutting-edge curriculum, and a supportive learning environment.",
    "Our programs span ERP, Programming, AI, Management, and Internship tracks — all designed with one goal: making our students job-ready from day one.",
  )),
  htmlSection("Our Mission", htmlParagraphs("To provide world-class, practical training that transforms students into industry-ready professionals through expert mentorship, hands-on projects, and guaranteed career support.")),
  htmlSection("Our Vision", htmlParagraphs("To become India's most trusted career training institute, known for producing skilled professionals who drive innovation across industries globally.")),
  htmlSection("The ASB Training Hub Story", `<ol>${ABOUT_TIMELINE.map(([year, title, desc]) => `<li><strong>${year} — ${escapeHtml(title)}</strong>: ${escapeHtml(desc)}</li>`).join("")}</ol>`),
  htmlSection("Join ASB Training Hub Today", htmlParagraphs("Take the first step toward a rewarding career. Talk to our advisors or apply now.")),
].join("");

const STATIC_PAGES = {
  "/": {
    title: "ASB Training Hub | ERP, AI & Programming Courses in Trivandrum",
    description: "Job-oriented ERP, AI, programming, management and internship courses near Technopark, Trivandrum, with practical training and placement support.",
    heading: "Transform Your Career with Industry-Focused Training",
    intro: "Best Training Institute in Trivandrum, Kerala. Build practical skills through instructor-led ERP, programming, AI, management and internship programmes.",
    body: renderHomeBody,
    links: [
      { href: "/courses", label: "Browse all courses" },
      { href: "/training", label: "Explore training programmes" },
      { href: "/apply", label: "Apply for admission" },
      { href: "/contact", label: "Contact ASB Training Hub" },
    ],
    jsonLd: [ORGANIZATION_SCHEMA, {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: HOME_FAQS.map((faq) => ({ "@type": "Question", name: faq.q, acceptedAnswer: { "@type": "Answer", text: faq.a } })),
    }],
  },
  "/about": {
    title: "About ASB Training Hub | Career Training Institute in Trivandrum",
    description: "Learn about ASB Training Hub, a career-focused institute near Technopark offering practical ERP, programming, AI, management and internship programmes.",
    heading: "Empowering Careers Through Practical Training",
    intro: "We are Trivandrum's premier training institute, dedicated to bridging the gap between education and industry through expert-led, job-oriented programs.",
    body: ABOUT_BODY,
  },
  "/locations/kerala": {
    title: "AI Course Locations in Kerala | ASB Training Hub",
    description: "Find Generative AI, Agentic AI and job-oriented technology training for Trivandrum, Kochi, Kozhikode, Thrissur and other Kerala locations.",
    heading: "AI course locations in Kerala",
    intro: "Classroom training near Technopark in Trivandrum and instructor-led online programmes for learners across Kerala.",
    links: LOCATION_PAGES.map((location) => ({ href: locationDistrictPath(location), label: location.title })),
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "ItemList",
      name: "ASB Training Hub course locations",
      numberOfItems: LOCATION_PAGES.length,
      itemListElement: LOCATION_PAGES.map((location, index) => ({
        "@type": "ListItem", position: index + 1, name: location.title,
        url: `${SITE_URL}${locationDistrictPath(location)}`,
      })),
    },
  },
  "/reviews": {
    title: "Student Reviews | ASB Training Hub Success Stories",
    description: "Read ASB Training Hub learner experiences across ERP, programming, AI, data science, HR, logistics and management programmes.",
    heading: "Student success stories",
    intro: "Learners share their experiences with practical projects, mentoring and career preparation at ASB Training Hub.",
  },
  "/faq": {
    title: "FAQ | ASB Training Hub Courses, Admission, Fees & Placement",
    description: "Answers about ASB Training Hub courses, admissions, learning modes, placement support, internships, certificates, fees and office hours.",
    heading: "Frequently asked questions",
    intro: "Answers to common questions about studying at ASB Training Hub.",
    body: `<section>${STATIC_FAQS.map((faq) => `<h2>${escapeHtml(faq.q)}</h2><p>${escapeHtml(faq.a)}</p>`).join("")}</section>`,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: STATIC_FAQS.map((faq) => ({
        "@type": "Question",
        name: faq.q,
        acceptedAnswer: { "@type": "Answer", text: faq.a },
      })),
    },
  },
  "/contact": {
    title: "Contact ASB Training Hub | Training Institute Near Technopark",
    description: "Contact ASB Training Hub in Kazhakootam, Trivandrum for course admissions, counselling, demo classes and training enquiries.",
    heading: "Contact ASB Training Hub",
    intro: "Call +91 87147 73304, email info@asbtraininghub.com, or visit near Technopark Phase 1 in Kazhakootam, Trivandrum.",
    body: [
      htmlSection("Visit the campus", htmlParagraphs("ASB Training Hub, 105-2, The Atomic, Near Technopark Phase 1, Kazhakootam, Trivandrum, Kerala 695581. Open Monday to Saturday, 9:00 AM to 6:00 PM.")),
      htmlSection("Call, WhatsApp or email", htmlParagraphs("Phone and WhatsApp: +91 87147 73304. Email: info@asbtraininghub.com. Ask about the syllabus, current fee, eligibility, batch timings and the next start date for any course.")),
      htmlSection("Learning from outside Trivandrum", htmlParagraphs("Learners in other Kerala districts join through live-online batches. Tell the admissions team where you live and your preferred timing, and they will confirm which courses have an online batch.")),
    ].join(""),
  },
  "/apply": {
    title: "Apply Now | ASB Training Hub Course Admission",
    description: "Apply for ASB Training Hub courses in ERP, AI, programming, management and internships, and request admission counselling.",
    heading: "Apply for admission",
    intro: "Choose a programme and submit your contact details. The admissions team will contact genuine enquiries after spam verification.",
  },
  "/terms-and-conditions": {
    title: "Terms and Conditions | ASB Training Hub",
    description: "Read ASB Training Hub terms covering enrolment, fees, placement support, course material, attendance, refunds and liability.",
    heading: "Terms and conditions",
    intro: "Review the terms that apply when enrolling in an ASB Training Hub programme.",
  },
  "/gallery": {
    title: "Gallery | ASB Training Hub",
    description: "Photos from ASB Training Hub classrooms, campus activities and events in Trivandrum.",
    heading: "Life at ASB Training Hub",
    intro: "A view of the campus, classrooms, certifications and events.",
    noindex: true,
  },
};

app.get(Object.keys(STATIC_PAGES), async (req, res, next) => {
  try {
    // Express routes are case-insensitive and ignore a trailing slash, so
    // "/About" or "/about/" reach this handler without an exact key; looking
    // them up directly crashed with "reading 'heading'". Send them to the one
    // canonical URL instead.
    const canonicalKey = Object.keys(STATIC_PAGES).find((key) => key === (req.path.replace(/\/+$/, "") || "/").toLowerCase());
    if (!canonicalKey) return next();
    if (canonicalKey !== req.path) {
      const query = req.originalUrl.slice(req.path.length);
      return res.redirect(301, `${canonicalKey}${query}`);
    }
    const page = STATIC_PAGES[req.path];
    const visibleHtml = pageShell({
      heading: page.heading,
      intro: page.intro,
      body: typeof page.body === "function" ? await page.body() : page.body || "",
      links: page.links || [
        { href: "/courses", label: "Courses" },
        { href: "/training", label: "Training" },
        { href: "/contact", label: "Contact" },
      ],
    });
    const html = await renderSeoHtml({
      title: page.title,
      description: page.description,
      keywords: "ASB Training Hub, training institute Trivandrum, job-oriented courses Kerala",
      canonicalPath: req.path,
      visibleHtml,
      jsonLd: page.jsonLd || {
        "@context": "https://schema.org",
        "@type": "WebPage",
        name: page.heading,
        url: `${SITE_URL}${req.path}`,
        isPartOf: { "@type": "WebSite", name: "ASB Training Hub", url: `${SITE_URL}/` },
      },
      noindex: page.noindex,
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/locations", (_req, res) => res.redirect(301, "/locations/kerala"));
const AI_HUB_SEO = {
  title: "AI Courses in Kerala: Data Science & More | ASB",
  description: "Explore Data Science, Machine Learning, Deep Learning, Robotics, Generative AI and Agentic AI courses in Kerala, with practical projects and current batch guidance.",
};
app.get("/ai-courses", async (_req,res,next)=>{try{const html=await renderSeoHtml({title:AI_HUB_SEO.title,description:AI_HUB_SEO.description,keywords:"AI courses Kerala, Data Science, Machine Learning, Deep Learning, Robotics, Generative AI, Agentic AI",canonicalPath:"/ai-courses",image:"/images/ai-course-hub.webp",visibleHtml:pageShell({heading:"AI Courses and Career Paths in Kerala",intro:"Explore practical AI specializations and focused learning pathways.",body:`<section><h2>Data science, machine learning and robotics</h2><ul>${AI_COURSE_TOPICS.map((topic)=>`<li><a href="/course-training/${topic.slug}">${escapeHtml(topic.title)}</a><p>${escapeHtml(topic.description)}</p></li>`).join("")}</ul></section>`,links:AI_LANDING_PAGES.map((p)=>({href:`/ai-courses/${p.slug}`,label:p.title}))}),jsonLd:{"@context":"https://schema.org","@type":"ItemList",name:"AI courses in Kerala",numberOfItems:AI_COURSE_TOPICS.length+AI_LANDING_PAGES.length,itemListElement:[...AI_COURSE_TOPICS.map((p)=>({name:p.title,url:`${SITE_URL}/course-training/${p.slug}`})),...AI_LANDING_PAGES.map((p)=>({name:p.title,url:`${SITE_URL}/ai-courses/${p.slug}`}))].map((p,i)=>({"@type":"ListItem",position:i+1,...p}))}});res.type("html").send(html)}catch(e){next(e)}});
app.get("/ai-courses/:slug", async (req, res, next) => {
  try {
    const page = AI_LANDING_PAGES.find((p) => p.slug === req.params.slug);
    if (!page) return next();
    const topic = await topicPageAnswers(page.title, false);
    const path = `/ai-courses/${page.slug}`;
    const related = AI_LANDING_PAGES.filter((p) => p.slug !== page.slug).slice(0, 4);
    const html = await renderSeoHtml({
      title: `${page.title} | ASB Training Hub`,
      description: page.description,
      canonicalPath: path,
      image: "/images/ai-course-hub.webp",
      visibleHtml: detailShell({
        heading: page.title,
        intro: page.description,
        content: `<p>${escapeHtml(page.eyebrow)}</p><h2>A practical learning path</h2><p>${escapeHtml(page.intro)}</p>${topic ? answersHtml(topic.facts, topic.answers) : ""}`,
        sections: [
          { title: "What the programme covers", items: page.modules },
          { title: "Portfolio projects", items: page.projects },
          { title: "Who should join", items: page.audience },
        ],
        faqs: page.faqs,
        links: [
          ...related.map((p) => ({ href: `/ai-courses/${p.slug}`, label: p.title })),
          { href: "/ai-courses", label: "All AI learning paths" },
          { href: "/contact", label: "Request course details" },
        ],
      }),
      jsonLd: [
        breadcrumbList([{ name: "Home", path: "/" }, { name: "AI courses", path: "/ai-courses" }, { name: page.title, path }]),
        { "@context": "https://schema.org", "@type": "Course", name: page.title, description: page.description, url: `${SITE_URL}${path}`, teaches: page.modules, provider: { "@type": "EducationalOrganization", "@id": `${SITE_URL}/#organization`, name: "ASB Training Hub" }, hasCourseInstance: [{ "@type": "CourseInstance", courseMode: "blended" }] },
        ...answersJsonLd(`${SITE_URL}${path}`, topic?.answers || [], page.faqs),
      ],
    });
    res.type("html").send(html);
  } catch (e) {
    next(e);
  }
});
app.get("/ai-guides",async(_req,res,next)=>{try{const html=await renderSeoHtml({title:"AI Learning Guides and FAQs | ASB Training Hub",description:"Browse 162 AI keyword guides and direct answers covering Generative AI, Agentic AI, tools, careers and training.",keywords:"AI guides, AI FAQs, AI courses Kerala",canonicalPath:"/ai-guides",image:"/images/ai-course-hub.webp",visibleHtml:catalogueShell({heading:"AI Keywords, Guides and FAQs",intro:"Complete learning library covering AI course searches, technologies and frequently asked questions.",items:AI_GUIDES,prefix:"/ai-guides"}),jsonLd:{"@context":"https://schema.org","@type":"ItemList",name:"AI learning guides",numberOfItems:AI_GUIDES.length,itemListElement:AI_GUIDES.map((g,i)=>({"@type":"ListItem",position:i+1,name:g.title,url:`${SITE_URL}/ai-guides/${g.slug}`}))}});res.type("html").send(html)}catch(e){next(e)}});
app.get("/ai-guides/:slug",async(req,res,next)=>{try{const g=AI_GUIDES.find(x=>x.slug===req.params.slug);if(!g)return next();const topic=await topicPageAnswers(g.title,g.kind==="question");const path=`/ai-guides/${g.slug}`,question=g.kind==="question",answer=question?`${g.title.replace(/\?$/,"")} depends on the learner's starting point, goals and selected programme. Compare syllabus depth, practical projects, trainer support, delivery mode and transparent career support before enrolling.`:`${g.title} is best learned through foundations, guided practice and complete projects that demonstrate application, evaluation and career relevance.`;const html=await renderSeoHtml({title:guidePageSeo(g).title,description:guidePageSeo(g).description,keywords:`${g.title}, AI course Kerala, ASB Training Hub`,canonicalPath:path,image:"/images/ai-course-hub.webp",visibleHtml:detailShell({heading:g.title,intro:g.description,content:`<h2>${question?"Direct answer":`Understanding ${escapeHtml(g.title)}`}</h2><p>${escapeHtml(answer)}</p><h2>What to evaluate</h2><p>Review learning outcomes, prerequisites, practical exercises, trainer feedback, delivery mode and project quality. Build a complete project and document the problem, decisions, evaluation and result.</p>${topic?answersHtml(topic.facts,topic.answers):""}`,sections:[{title:"A practical learning approach",items:["Start with the required foundations","Practise with guided exercises","Build a complete portfolio project","Review results and improve"]}],links:[...relatedPages(AI_GUIDES,g,x=>x.parent===g.parent,6).map(x=>({href:`/ai-guides/${x.slug}`,label:x.title})),{href:"/ai-guides",label:"All AI guides and FAQs"},{href:`/ai-courses/${g.parent}`,label:"Related complete learning path"},{href:"/contact",label:"Request course guidance"}]}),jsonLd:[breadcrumbList([{name:"Home",path:"/"},{name:"AI guides",path:"/ai-guides"},{name:g.title,path}]),...(question?[]:[{"@context":"https://schema.org","@type":"TechArticle",headline:g.title,description:g.description,author:{"@type":"Organization",name:"ASB Training Hub"}}]),...answersJsonLd(`${SITE_URL}${path}`,topic?.answers||[],question?[{q:g.title,a:answer}]:[])]});res.type("html").send(html)}catch(e){next(e)}});
app.get("/keyword-courses",async(_req,res,next)=>{try{const html=await renderSeoHtml({title:"Complete AI Keyword Course Catalogue | ASB Training Hub",description:"Explore 126 separate course pages covering AI training, certification, tools, automation and career-focused learning.",keywords:"AI course catalogue Kerala, Generative AI courses, Agentic AI courses",canonicalPath:"/keyword-courses",image:"/images/ai-course-hub.webp",visibleHtml:catalogueShell({heading:"AI Keyword Course Catalogue",intro:"Separate course-format pages based on every non-question keyword in the complete AI list.",items:KEYWORD_COURSES,prefix:"/keyword-courses"}),jsonLd:{"@context":"https://schema.org","@type":"ItemList",name:"AI keyword course catalogue",numberOfItems:KEYWORD_COURSES.length,itemListElement:KEYWORD_COURSES.map((c,i)=>({"@type":"ListItem",position:i+1,name:c.title,url:`${SITE_URL}/keyword-courses/${c.slug}`}))}});res.type("html").send(html)}catch(e){next(e)}});
app.get("/keyword-courses/:slug",async(req,res,next)=>{try{const c=KEYWORD_COURSES.find(x=>x.slug===req.params.slug);if(!c)return next();const topic=await topicPageAnswers(c.title,false);const path=`/keyword-courses/${c.slug}`,modules=[`Foundations of ${c.title}`,`Practical tools and workflows for ${c.title}`,"Applied exercises and guided implementation","Project development, evaluation and presentation"];const html=await renderSeoHtml({title:keywordCoursePageSeo(c).title,description:keywordCoursePageSeo(c).description,keywords:`${c.title}, ${c.title} course Kerala, AI training`,canonicalPath:path,image:"/images/ai-course-hub.webp",visibleHtml:detailShell({heading:c.title,intro:c.description,content:`<h2>Course overview</h2><p>This focused course develops a practical understanding of ${escapeHtml(c.title)}. Learning progresses from foundations through guided exercises to an applied project, with feedback connecting the topic to realistic workflows and career goals.</p><h2>Practical projects</h2><p>Learners complete a guided workflow, an application prototype and a documented portfolio capstone.</p>${topic?answersHtml(topic.facts,topic.answers):""}`,sections:[{title:"Course modules",items:modules},{title:"Who can join",items:["Students and graduates","Developers and technology professionals","Working professionals and business teams","Career changers seeking practical AI skills"]}],links:[...relatedPages(KEYWORD_COURSES,c,x=>x.parent===c.parent,6).map(x=>({href:`/keyword-courses/${x.slug}`,label:x.title})),{href:"/keyword-courses",label:"All keyword course pages"},{href:`/ai-courses/${c.parent}`,label:"Related complete AI pathway"},{href:"/contact",label:"Request syllabus and fees"}]}),jsonLd:[breadcrumbList([{name:"Home",path:"/"},{name:"Keyword courses",path:"/keyword-courses"},{name:c.title,path}]),{"@context":"https://schema.org","@type":"Course",name:c.title,description:c.description,url:`${SITE_URL}${path}`,teaches:modules,provider:{"@type":"EducationalOrganization","@id":`${SITE_URL}/#organization`,name:"ASB Training Hub"},hasCourseInstance:[{"@type":"CourseInstance",courseMode:"blended"}]},...answersJsonLd(`${SITE_URL}${path}`,topic?.answers||[])]});res.type("html").send(html)}catch(e){next(e)}});

// Place names the React page recognises in a keyword title (SeoAiCourses.tsx).
const SEO_AI_PLACES = ["Thiruvananthapuram","Trivandrum","Kazhakootam","Kazhakkottam","Technopark","Kollam","Pathanamthitta","Alappuzha","Alleppey","Kottayam","Idukki","Kochi","Ernakulam","Kakkanad","Thrissur","Palakkad","Malappuram","Kozhikode","Calicut","Wayanad","Kannur","Kasaragod","Kerala"];
// Answers for a page about an AI topic, from the course that teaches it.
const topicPageAnswers = async (title, question) => {
  const course = aiCourseForTopic(title, await readCourses());
  if (!course) return null;
  const place = SEO_AI_PLACES.find((x) => title.toLowerCase().includes(x.toLowerCase())) || "";
  const page = { title, question, intent: "" };
  return { url: null, facts: courseFacts(course, place), answers: keywordAnswers(page, course, place) };
};

// The same facts and answers the server renders, for the React pages. Each
// resolver takes the path after /api/answers/<kind>/ and returns null when the
// page does not exist.
const publishedCourse = async (slug) => (await readCourses()).find((c) => c.slug === slug && c.published !== false);
const keywordPageAnswers = (page, course, place) => page && course
  ? { facts: courseFacts(course, place), answers: keywordAnswers(page, course, place), seo: keywordSeo(page, course, place) }
  : null;

const topicTwinTitle = (page, label) => {
  const base = page.title.replace(/\?$/, "");
  const short = base.replace(/^What (?:are|is) the /i, "").replace(/^./, (c) => c.toUpperCase());
  const options = [`${base} | ${label} | ASB`, `${base} | ${label}`, `${short} | ${label}`, `${short}: ${label}`];
  return options.find((title) => title.length <= 60) || options.at(-1);
};

// Titles of the generated course pages. Blog posts are written in the admin and
// several reuse one of these word for word.
let landingTitles = { courses: "", titles: new Set() };
const readLandingTitles = async () => {
  const courses = (await readCourses()).filter((c) => c.published !== false);
  const key = courses.map((c) => `${c.slug}:${c.updatedAt}:${c.duration}`).join("|");
  if (landingTitles.titles.size && landingTitles.courses === key) return landingTitles.titles;
  const bySlug = new Map(courses.map((c) => [c.slug, c]));
  const keywordTitle = (page, slug, place) => (bySlug.has(slug) ? keywordSeo(page, bySlug.get(slug), place).title : seoPageTitle(page.title));
  const topicCourse = new Map(AI_COURSE_TOPICS.map((t) => [t.slug, t.courseSlug]));
  const titles = new Set([
    ...AI_LANDING_PAGES.map((p) => `${p.title} | ASB Training Hub`),
    ...AI_GUIDES.map((g) => guidePageSeo(g).title),
    ...KEYWORD_COURSES.map((c) => keywordCoursePageSeo(c).title),
    ...AI_COURSE_TOPICS.map((t) => seoPageTitle(t.title)),
    ...SEO_TOPIC_KEYWORD_PAGES.map((p) => keywordTitle(p, topicCourse.get(p.family), p.location)),
    ...SEO_AI_PAGES.map((p) => keywordTitle(p, KEYWORD_COURSE_SLUGS[p.family], SEO_AI_PLACES.find((x) => p.title.toLowerCase().includes(x.toLowerCase())))),
    ...SEO_LOGISTICS_PAGES.map((p) => keywordTitle(p, KEYWORD_COURSE_SLUGS[p.family], p.location)),
    ...SEO_PYTHON_PAGES.map((p) => keywordTitle(p, KEYWORD_COURSE_SLUGS.python, p.location)),
  ].map((title) => title.toLowerCase()));
  landingTitles = { courses: key, titles };
  return titles;
};

/** The post as visitors get it: its search title never repeats a course page's. */
const publicBlog = async (blog) => {
  const title = blog.metaTitle || `${blog.title} | ASB Training Hub`;
  if (!(await readLandingTitles()).has(title.toLowerCase())) return blog;
  const base = title.replace(/\s*\|\s*ASB.*$/i, "").replace(/\?$/, "");
  const question = /^(what|where|which|who|how|why|is|can|does) /i.test(base);
  return { ...blog, metaTitle: `${base}${question ? "? A Short Guide" : ": What to Know"} | ASB` };
};

const ANSWER_RESOLVERS = {
  course: async (slug) => {
    const course = await publishedCourse(slug);
    return course ? { facts: courseFacts(course), answers: courseAnswers(course), seo: courseSeo(course) } : null;
  },
  keyword: async (segment, slug) => {
    const family = logisticsFamilyFromSegment(segment);
    const page = SEO_LOGISTICS_PAGES.find((item) => item.family === family && item.slug === slug);
    return page ? keywordPageAnswers(page, await keywordCourse(family), page.location) : null;
  },
  "ai-topic": async (family, slug) => {
    const page = SEO_TOPIC_KEYWORD_PAGES.find((item) => item.family === family && item.slug === slug);
    const topic = AI_COURSE_TOPICS.find((t) => t.slug === family);
    const result = page ? keywordPageAnswers(page, await publishedCourse(topic?.courseSlug), page.location) : null;
    // Some searches have a page here and under /course-training/<family>/ai.
    // Both stay; this one names its topic so the two titles differ.
    const twin = result && SEO_AI_PAGES.find((item) => item.slug === slug);
    if (!twin) return result;
    const twinTitle = (await resolveAnswers(`ai/${twin.family}/${slug}`))?.seo.title;
    return twinTitle === result.seo.title
      ? { ...result, seo: { ...result.seo, title: topicTwinTitle(page, topic.label) } }
      : result;
  },
  python: async (slug) => {
    const page = SEO_PYTHON_PAGES.find((item) => item.slug === slug);
    return page ? keywordPageAnswers(page, await keywordCourse("python"), page.location) : null;
  },
  ai: async (family, slug) => {
    const page = SEO_AI_PAGES.find((item) => item.family === family && item.slug === slug);
    const place = page && SEO_AI_PLACES.find((x) => page.title.toLowerCase().includes(x.toLowerCase()));
    return page ? keywordPageAnswers(page, await keywordCourse(family), place) : null;
  },
  location: async (district, slug) => {
    const location = LOCATION_PAGES.find((item) => item.slug === district);
    const course = location && (await publishedCourse(slug));
    if (!course) return null;
    const areaPage = { title: locationCourseName(course, location), intent: "course", question: false };
    return { facts: courseFacts(course, location.name), answers: keywordAnswers(areaPage, course, location.name), seo: locationCourseSeo(course, location) };
  },
  topic: async (kind, slug) => {
    const source = { guide: AI_GUIDES, "keyword-course": KEYWORD_COURSES, "ai-landing": AI_LANDING_PAGES }[kind];
    const record = source?.find((item) => item.slug === slug);
    const topic = record && (await topicPageAnswers(record.title, record.kind === "question"));
    return topic ? { facts: topic.facts, answers: topic.answers } : null;
  },
  "district-topic": async (district, topicSlug) => {
    const location = LOCATION_PAGES.find((item) => item.slug === district);
    const topic = LOCATION_TOPICS.find((item) => item.slug === topicSlug);
    if (!location || !topic) return null;
    const categoryCourses = (await readCourses()).filter((course) => course.published !== false && course.category === topic.category);
    const focused = topic.slug === "generative-ai-course" ? categoryCourses.filter((course) => /generative|gen\s*ai/i.test(course.title))
      : topic.slug === "agentic-ai-course" ? categoryCourses.filter((course) => /agentic|ai agent/i.test(course.title)) : categoryCourses;
    const listed = focused.length ? focused : categoryCourses;
    return { facts: topicFacts(topic, listed, location), answers: topicAnswers(topic, listed, location) };
  },
};
const resolveAnswers = async (answersPath) => {
  const [kind, ...args] = answersPath.split("/");
  if (!Object.hasOwn(ANSWER_RESOLVERS, kind) || args.length !== ANSWER_RESOLVERS[kind].length) return null;
  return ANSWER_RESOLVERS[kind](...args);
};

app.get(["/api/answers/:kind/:a", "/api/answers/:kind/:a/:b"], async (req, res, next) => {
  try {
    const { kind, a, b } = req.params;
    const data = await resolveAnswers([kind, a, b].filter(Boolean).join("/"));
    if (!data) return res.status(404).json({ error: "Page not found." });
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.json(data);
  } catch (error) { next(error); }
});

/**
 * API responses to embed in a page, keyed by the exact URL React requests
 * (src/lib/api.ts). A page missing here still works; it just fetches.
 */
const pageData = async (pagePath) => {
  const parts = pagePath.split("/").filter(Boolean);
  const [root, second, third, fourth, fifth] = parts;
  const data = {};
  const summaries = async (apiPath, category = "") => {
    const items = (await (apiPath === "courses" ? readCourses() : readTraining())).filter((c) => c.published !== false);
    data[`/api/${apiPath}?summary=1${category ? `&category=${category}` : ""}`] = items.filter((c) => !category || c.category === category).map(toSummary);
  };
  const answers = async (answersPath) => {
    const value = await resolveAnswers(answersPath);
    if (value) data[`/api/answers/${answersPath}`] = value;
  };

  if (!root || root === "courses" || root === "apply") await summaries("courses");
  else if (root === "course" && second) {
    const course = await publishedCourse(second);
    if (course) {
      data[`/api/courses/${second}`] = course;
      await summaries("courses", course.category);
      await answers(`course/${second}`);
    }
  } else if (root === "training") {
    const item = second && second !== "category" && (await readTraining()).find((t) => t.slug === second && t.published !== false);
    if (item) data[`/api/training/${second}`] = item;
    else await summaries("training");
  } else if (root === "blog") {
    const posts = (await readBlogs()).filter((post) => post.published !== false);
    if (!second) data["/api/blogs?summary=1"] = posts.map(toBlogSummary);
    else {
      const post = posts.find((item) => item.slug === second);
      if (post) data[`/api/blogs/${second}`] = await publicBlog(post);
    }
  } else if (root === "locations" && third) {
    if (!fourth) await summaries("courses");
    else if (fourth === "course") {
      const course = await publishedCourse(fifth);
      if (course) {
        data[`/api/courses/${fifth}`] = course;
        await summaries("courses", course.category);
      }
      await answers(`location/${third}/${fifth}`);
    } else {
      const topic = LOCATION_TOPICS.find((item) => item.slug === fourth);
      if (topic) await summaries("courses", topic.category);
      await answers(`district-topic/${third}/${fourth}`);
    }
  } else if (root === "ai-guides" && second) await answers(`topic/guide/${second}`);
  else if (root === "keyword-courses" && second) await answers(`topic/keyword-course/${second}`);
  else if (root === "ai-courses" && second) await answers(`topic/ai-landing/${second}`);
  else if (root === "course-training" && second) {
    if (third && AI_COURSE_TOPICS.some((topic) => topic.slug === second)) await answers(`ai-topic/${second}/${third}`);
    else if (second === PYTHON_SEGMENT) await answers(`python/${third || PYTHON_PRIMARY_SLUG}`);
    else if (third === "ai") { if (fourth) await answers(`ai/${second}/${fourth}`); }
    else {
      const family = logisticsFamilyFromSegment(second);
      if (family && second !== family) await answers(`keyword/${family}/${third || LOGISTICS_FAMILIES[family].primarySlug}`);
    }
  }
  return data;
};

// RSS gives crawlers that poll feeds a direct route to new articles.
app.get("/feed.xml", async (_req, res, next) => {
  try {
    const posts = (await readBlogs())
      .filter((post) => post.published !== false && post.slug)
      .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")))
      .slice(0, 50);
    const items = posts.map((post) => {
      const url = `${SITE_URL}/blog/${post.slug}`;
      return `    <item>\n      <title>${escapeXml(post.title)}</title>\n      <link>${escapeXml(url)}</link>\n      <guid>${escapeXml(url)}</guid>\n      <pubDate>${new Date(post.updatedAt || post.createdAt).toUTCString()}</pubDate>\n      <description>${escapeXml(post.metaDescription || post.excerpt || "")}</description>\n    </item>`;
    }).join("\n");
    res.type("application/rss+xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0">\n  <channel>\n    <title>ASB Training Hub</title>\n    <link>${SITE_URL}/blog</link>\n    <description>Career guides and course articles from ASB Training Hub, Trivandrum.</description>\n    <language>en-in</language>\n${items}\n  </channel>\n</rss>\n`);
  } catch (error) { next(error); }
});

app.get("/course-training/:family/ai",async(req,res,next)=>{try{const family=req.params.family;if(!["agentic","generative"].includes(family))return next();const label=family==="agentic"?"Agentic AI":"Generative AI",items=SEO_AI_PAGES.filter(p=>p.family===family),base=`/course-training/${family}/ai`;const html=await renderSeoHtml({title:`${label} Course and Training Pages | ASB Training Hub`,description:`Explore ${items.length} focused ${label} course, certification, career, location and FAQ pages.`,keywords:`${label} course Kerala, ${label} training Kerala`,canonicalPath:base,image:`/images/${family}-ai-course-hero.webp`,visibleHtml:catalogueShell({heading:`${label} Course and Training Guide`,intro:`Practical ${label} learning paths, local course guidance and direct answers.`,items:items.map(p=>({...p,description:`Course guidance for ${p.title}.`})),prefix:base}),jsonLd:{"@context":"https://schema.org","@type":"ItemList",name:`${label} course pages`,numberOfItems:items.length,itemListElement:items.map((p,i)=>({"@type":"ListItem",position:i+1,name:p.title,url:`${SITE_URL}${base}/${p.slug}`}))}});res.type("html").send(html)}catch(e){next(e)}});
app.get("/course-training/:family/ai/:slug",async(req,res,next)=>{try{const page=SEO_AI_PAGES.find(p=>p.family===req.params.family&&p.slug===req.params.slug);if(!page)return next();const course=await keywordCourse(page.family);const label=page.family==="agentic"?"Agentic AI":"Generative AI",aiPlace=SEO_AI_PLACES.find(x=>page.title.toLowerCase().includes(x.toLowerCase())),path=`/course-training/${page.family}/ai/${page.slug}`,description=`${page.title}: practical ${label} learning with guided projects, certification support and flexible course guidance from ASB Training Hub.`,skills=page.family==="agentic"?["AI agent architecture and orchestration","Tool use, memory and workflow design","Evaluation, safety and human oversight","Practical autonomous-agent project"]:["Prompt design and model fundamentals","Text, image and multimodal workflows","Retrieval, evaluation and responsible AI","Practical generative AI project"];const answers=course?keywordAnswers(page,course,aiPlace):[];const structured=page.question?null:{"@context":"https://schema.org","@type":"Course",name:page.title,description,url:`${SITE_URL}${path}`,teaches:skills,provider:{"@type":"EducationalOrganization",name:"ASB Training Hub"},hasCourseInstance:[{"@type":"CourseInstance",courseMode:"blended"}]};const seo=course?keywordSeo(page,course,aiPlace):{title:seoPageTitle(page.title),description};const html=await renderSeoHtml({title:seo.title,description:seo.description,keywords:`${page.title}, ${label} course Kerala, practical AI training`,canonicalPath:path,image:`/images/${page.family}-ai-course-hero.webp`,visibleHtml:detailShell({heading:page.title,intro:description,content:`${course?answersHtml(courseFacts(course,aiPlace),answers):""}<h2>${page.question?"Course guidance":"Practical course overview"}</h2><p>${escapeHtml(description)} The learning path combines concepts, supervised exercises, responsible implementation and portfolio-ready outcomes.</p>${aiCourseLongHtml({title:page.title,label,place:aiPlace})}`,sections:[{title:"Skills covered",items:skills},{title:"Learning format",items:["Instructor-led explanations","Guided practical labs","Project reviews and feedback","Career-focused portfolio support"]}],links:[...relatedPages(SEO_AI_PAGES.filter(p=>p.family===page.family),page,p=>!aiPlace||p.title.includes(aiPlace)).map(p=>({href:`/course-training/${p.family}/ai/${p.slug}`,label:p.title})),{href:`/course-training/${page.family}/ai`,label:`All ${label} pages`},{href:"/contact",label:"Request course details"}]}),jsonLd:[breadcrumbList([{name:"Home",path:"/"},{name:`${label} pages`,path:`/course-training/${page.family}/ai`},{name:page.title,path}]),...(structured?[structured]:[]),...(answers.length?answersJsonLd(`${SITE_URL}${path}`,answers):[])]});res.type("html").send(html)}catch(e){next(e)}});

const logisticsDescription = (page) => {
  const details = LOGISTICS_FAMILIES[page.family];
  return `${page.title}: practical ${details.label.toLowerCase()} guidance covering applied operations, projects, career preparation and current admission support${page.location ? ` for learners in ${page.location}` : ""}.`;
};

// Every keyword page needs crawlable links pointing at it, or Google only
// finds it through the sitemap and leaves it "Discovered - currently not
// indexed". Mirrors SeoLogisticsCourses.tsx: eight related pages (same town,
// otherwise same search intent), and the primary diploma page lists them all.
const logisticsPageLinks = (page) => {
  const details = LOGISTICS_FAMILIES[page.family];
  const family = SEO_LOGISTICS_PAGES.filter((item) => item.family === page.family && item.slug !== page.slug);
  const isPrimary = page.slug === details.primarySlug;
  const related = isPrimary
    ? family
    : relatedPages(SEO_LOGISTICS_PAGES.filter((item) => item.family === page.family), page, (item) => (page.location ? item.location === page.location : item.intent === page.intent));
  const primary = SEO_LOGISTICS_PAGES.find((item) => item.family === page.family && item.slug === details.primarySlug);
  return [
    ...related.map((item) => ({ href: logisticsPagePath(item), label: item.title })),
    ...(isPrimary || !primary ? [] : [{ href: logisticsPagePath(primary), label: primary.title }]),
    { href: `/course-training/${page.family}`, label: `${details.label} learning guides` },
    { href: "/courses/management", label: "Management courses" },
    { href: "/contact", label: "Request syllabus and fees" },
  ];
};

// Each keyword family is taught by one real course, whose record feeds its answers.
const KEYWORD_COURSE_SLUGS = {
  logistics: "logistics-supply-chain",
  warehouse: "warehouse-management",
  agentic: "agentic-ai",
  generative: "generative-ai",
  python: "python-full-stack",
};

const keywordCourse = async (family) =>
  (await readCourses()).find((c) => c.slug === KEYWORD_COURSE_SLUGS[family] && c.published !== false);

const seoPageTitle = (title) => {
  const full = `${title} | ASB Training Hub`;
  return full.length <= 60 ? full : `${title} | ASB`;
};

const renderLogisticsPage = async (page) => {
  const course = await keywordCourse(page.family);
  const answers = course ? keywordAnswers(page, course, page.location) : [];
  const details = LOGISTICS_FAMILIES[page.family];
  const canonicalPath = logisticsPagePath(page);
  const description = logisticsDescription(page);
  const image = logisticsPageImage(page);
  const topics = page.family === "warehouse"
    ? ["Receiving, put-away and location control", "Inventory accuracy and cycle counting", "Picking, packing, dispatch and returns", "Warehouse safety and operational reporting"]
    : ["Procurement and supply-chain flow", "Warehouse and inventory coordination", "Transport and distribution planning", "Operational records and performance measures"];
  const structured = page.question
    ? []
    : [{ "@context": "https://schema.org", "@type": "Course", name: page.title, description, url: `${SITE_URL}${canonicalPath}`, educationalCredentialAwarded: course?.certificate, provider: { "@type": "EducationalOrganization", "@id": `${SITE_URL}/#organization`, name: "ASB Training Hub" }, hasCourseInstance: [{ "@type": "CourseInstance", courseMode: "blended", courseWorkload: course?.duration }] }];

  return renderSeoHtml({
    title: course ? keywordSeo(page, course, page.location).title : seoPageTitle(page.title),
    description: course ? keywordSeo(page, course, page.location).description : description,
    keywords: `${page.title}, ${details.label} course Kerala, job oriented management training`,
    canonicalPath,
    image,
    visibleHtml: detailShell({
      heading: page.title,
      intro: description,
      content: `${course ? answersHtml(courseFacts(course, page.location), answers) : ""}<h2>${page.question ? "A clear, practical answer" : "Course overview"}</h2><p>${escapeHtml(`${details.intro} This guide addresses ${page.title} with realistic learning outcomes, operational examples and enrolment checks.`)}</p>${logisticsLongHtml(page)}`,
      sections: [
        { title: "Skills covered", items: topics },
        { title: "Learning format", items: ["Instructor-led operational concepts", "Guided exercises and case work", "Documented applied project", "Career and interview preparation"] },
      ],
      links: logisticsPageLinks(page),
    }),
    jsonLd: [
      breadcrumbList([{ name: "Home", path: "/" }, { name: details.label, path: logisticsFamilyPath(page.family) }, { name: page.title, path: canonicalPath }]),
      ...structured,
      ...(answers.length ? answersJsonLd(`${SITE_URL}${canonicalPath}`, answers) : []),
    ],
  });
};

const renderLogisticsHub = async (family) => {
  const details = LOGISTICS_FAMILIES[family];
  const canonicalPath = `/course-training/${family}`;
  const pages = SEO_LOGISTICS_PAGES.filter((item) => item.family === family);
  const warehouse = family === "warehouse";
  const title = warehouse
    ? "Warehouse Management and Inventory Learning Guides"
    : "Logistics and Supply Chain Learning Guides";
  const description = warehouse
    ? "Explore warehouse management, inventory, safety, systems, career and course-selection guides before choosing a formal training pathway."
    : "Explore logistics, supply chain, operations, career and course-selection guides before choosing a formal diploma training pathway.";
  const paragraphs = warehouse
    ? [
      "Follow the complete warehouse workflow from receiving and inspection through put-away, storage, replenishment, picking, packing, dispatch and returns.",
      "Compare inventory accuracy, cycle counting, location control, safety, systems and operational reporting with realistic workplace decisions.",
      "Use the focused guides to evaluate training quality, certification, career preparation, course fees and admission requirements before enrolling.",
    ]
    : [
      "Understand how procurement, inbound movement, storage, inventory, order fulfilment, transport and customer service connect across a supply chain.",
      "Compare learning options through practical exercises, process evidence, operational measures, career objectives and transparent course information.",
      "Use the focused guides to explore fees, admissions, online study, certification, internships, careers and location-specific logistics searches.",
    ];
  const links = pages.map((page) => `<li><a href="${escapeHtml(logisticsPagePath(page))}">${escapeHtml(page.title)}</a></li>`).join("");
  return renderSeoHtml({
    title: `${title} | ASB Training Hub`, description, keywords: `${details.label} guides, operations careers Kerala, course comparison`, canonicalPath,
    image: details.defaultImage,
    visibleHtml: pageShell({
      heading: title,
      intro: description,
      body: `${paragraphs.map((paragraph, index) => `<section><h2>${["Understand the subject", "Compare practical learning", "Choose the next step"][index]}</h2><p>${escapeHtml(paragraph)}</p></section>`).join("")}<section><h2>Focused learning guides</h2><ul>${links}</ul></section>`,
      links: [{ href: logisticsFamilyPath(family), label: `View the ${details.label} diploma pathway` }],
    }),
    jsonLd: [
      breadcrumbList([{ name: "Home", path: "/" }, { name: title, path: canonicalPath }]),
      { "@context": "https://schema.org", "@type": "CollectionPage", name: title, description, url: `${SITE_URL}${canonicalPath}`, mainEntity: { "@type": "ItemList", numberOfItems: pages.length } },
    ],
  });
};

// ---- Python keyword pages: /course-training/python-full-stack/<slug> ----------
// One page per searched keyword. Each links to eight related pages (same town,
// otherwise same intent) and the main page links to all of them, so none is an
// orphan that Google only finds in the sitemap.
const pythonPageLinks = (page) => {
  const others = SEO_PYTHON_PAGES.filter((item) => item.slug !== page.slug);
  const isPrimary = page.slug === PYTHON_PRIMARY_SLUG;
  const related = isPrimary ? others
    : relatedPages(SEO_PYTHON_PAGES, page, (item) => (page.location && page.location !== "Kerala" ? item.location === page.location : item.intent === page.intent));
  const primary = SEO_PYTHON_PAGES.find((item) => item.slug === PYTHON_PRIMARY_SLUG);
  return [
    ...related.map((item) => ({ href: pythonPagePath(item), label: item.title })),
    ...(isPrimary || !primary ? [] : [{ href: pythonPagePath(primary), label: primary.title }]),
    { href: "/course/python-full-stack", label: "Python Full Stack course details" },
    { href: "/courses/programming", label: "Programming courses" },
    { href: "/contact", label: "Request syllabus and fees" },
  ];
};

const renderPythonPage = async (page) => {
  const course = await keywordCourse("python");
  const answers = course ? keywordAnswers(page, course, page.location) : [];
  const seo = course ? keywordSeo(page, course, page.location) : { title: seoPageTitle(page.title), description: pythonDescription(page) };
  const canonicalPath = pythonPagePath(page);
  const description = pythonDescription(page);
  const long = pythonPageSections(page).map(({ heading, text }) => `<section><h2>${escapeHtml(heading)}</h2><p>${escapeHtml(text)}</p></section>`).join("");
  const figure = `<figure><img src="${pythonPageHeroImage(page)}" alt="${escapeHtml(`${page.title} illustration`)}" width="1600" height="900" loading="lazy"></figure>`;
  const structured = page.question ? [] : [{
    "@context": "https://schema.org", "@type": "Course", name: page.title, description, url: `${SITE_URL}${canonicalPath}`,
    teaches: pythonSkills(page), educationalCredentialAwarded: course?.certificate,
    provider: { "@type": "EducationalOrganization", "@id": `${SITE_URL}/#organization`, name: "ASB Training Hub" },
    hasCourseInstance: [{ "@type": "CourseInstance", courseMode: "blended", courseWorkload: course?.duration }],
  }];
  return renderSeoHtml({
    title: seo.title,
    description: seo.description,
    keywords: `${page.title}, Python full stack course Kerala, Django training`,
    canonicalPath,
    image: PYTHON_HERO,
    visibleHtml: detailShell({
      heading: page.title,
      intro: description,
      content: `${course ? answersHtml(courseFacts(course, page.location), answers) : ""}${figure}${long}`,
      sections: [
        { title: "Skills covered", items: pythonSkills(page) },
        { title: "Learning format", items: ["Instructor-led classes with live coding", "Guided exercises and code reviews", "Internship and capstone project", "Resume and interview preparation"] },
      ],
      links: pythonPageLinks(page),
    }),
    jsonLd: [
      breadcrumbList([{ name: "Home", path: "/" }, { name: PYTHON_LABEL, path: `/course-training/${PYTHON_SEGMENT}` }, ...(page.slug === PYTHON_PRIMARY_SLUG ? [] : [{ name: page.title, path: canonicalPath }])]),
      ...structured,
      ...(answers.length ? answersJsonLd(`${SITE_URL}${canonicalPath}`, answers) : []),
    ],
  });
};

app.get(`/course-training/${PYTHON_SEGMENT}`, async (_req, res, next) => {
  try {
    const page = SEO_PYTHON_PAGES.find((item) => item.slug === PYTHON_PRIMARY_SLUG);
    if (!page) return next();
    res.type("html").send(await renderPythonPage(page));
  } catch (error) { next(error); }
});

app.get(`/course-training/${PYTHON_SEGMENT}/:slug`, async (req, res, next) => {
  try {
    const page = SEO_PYTHON_PAGES.find((item) => item.slug === req.params.slug);
    if (!page) return next();
    if (page.slug === PYTHON_PRIMARY_SLUG) return res.redirect(301, pythonPagePath(page));
    res.type("html").send(await renderPythonPage(page));
  } catch (error) { next(error); }
});

// Keyword research landing pages for the four AI course topics. These have a
// shared canonical route and server-rendered copy so search crawlers and AI
// answer systems see the same useful course facts as React visitors.
app.get("/course-training/:topic", async (req, res, next) => {
  try {
    const topic = AI_COURSE_TOPICS.find((item) => item.slug === req.params.topic.toLowerCase());
    if (!topic) return next();
    const canonicalPath = `/course-training/${topic.slug}`;
    if (req.path !== canonicalPath) return res.redirect(301, canonicalPath);
    const image = `/generated/ai-topics/${topic.slug}.svg`;
    const faqs = topic.faqs.map((faq) => ({ q: faq.q, a: faq.a }));
    const keywordLinks = SEO_TOPIC_KEYWORD_PAGES.filter((page) => page.family === topic.slug).map((page) => ({
      href: `${canonicalPath}/${page.slug}`,
      label: page.title,
    }));
    const html = await renderSeoHtml({
      title: seoPageTitle(topic.title),
      description: topic.description,
      canonicalPath,
      image,
      visibleHtml: detailShell({
        heading: topic.title,
        intro: topic.intro,
        content: `<figure><img src="${image}" alt="${escapeHtml(`${topic.label} course illustration`)}" width="1600" height="900" fetchpriority="high"></figure><p>Published course information lists a 3–6 month duration and online and offline options. Confirm current fees, batch timing, prerequisites and delivery details with admissions.</p>`,
        sections: [
          { title: "Course topics", items: topic.modules },
          { title: "Example practical projects", items: topic.projects },
          { title: "Who may benefit", items: topic.audience },
        ],
        faqs,
        links: [
          { href: `/course/${topic.courseSlug}`, label: `View ${topic.label} course details` },
          ...LOCATION_PAGES.map((location) => ({
            href: `/locations/kerala/${location.slug}/course/${topic.courseSlug}`,
            label: `${topic.label} course information in ${location.name}`,
          })),
          { href: "/locations/kerala", label: "Explore course locations in Kerala" },
          { href: "/contact", label: "Request current syllabus and fees" },
          ...keywordLinks,
        ],
      }),
      jsonLd: [
        breadcrumbList([{ name: "Home", path: "/" }, { name: "AI courses", path: "/courses/ai" }, { name: topic.title, path: canonicalPath }]),
        {
          "@context": "https://schema.org", "@type": "Course", name: topic.label,
          description: topic.description, url: `${SITE_URL}${canonicalPath}`, teaches: topic.modules,
          areaServed: { "@type": "AdministrativeArea", name: "Kerala, India" },
          provider: { "@type": "EducationalOrganization", "@id": `${SITE_URL}/#organization`, name: "ASB Training Hub" },
          hasCourseInstance: [{ "@type": "CourseInstance", courseMode: "blended", courseWorkload: "3–6 months" }],
        },
        { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: faqs.map((faq) => ({ "@type": "Question", name: faq.q, acceptedAnswer: { "@type": "Answer", text: faq.a } })) },
      ],
    });
    res.type("html").send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/course-training/:topic/:slug", async (req, res, next) => {
  try {
    const family = req.params.topic.toLowerCase();
    const topic = AI_COURSE_TOPICS.find((item) => item.slug === family);
    if (!topic) return next();
    const page = SEO_TOPIC_KEYWORD_PAGES.find((item) => item.family === family && item.slug === req.params.slug.toLowerCase());
    if (!page) return next();
    const canonicalPath = `/course-training/${family}/${page.slug}`;
    if (req.path !== canonicalPath) return res.redirect(301, canonicalPath);
    const related = relatedPages(SEO_TOPIC_KEYWORD_PAGES.filter((item) => item.family === family), page, (item) => (page.location && page.location !== "Kerala" ? item.location === page.location : item.intent === page.intent));
    const guide = await resolveAnswers(`ai-topic/${family}/${page.slug}`);
    const html = await renderSeoHtml({
      title: guide?.seo.title || page.metaTitle,
      description: guide?.seo.description || page.metaDescription,
      canonicalPath,
      image: `/generated/ai-topics/${family}.svg`,
      visibleHtml: detailShell({
        heading: page.title,
        intro: page.description,
        content: `${guide ? answersHtml(guide.facts, guide.answers) : ""}<h2>About ${escapeHtml(topic.label)}</h2><p>${escapeHtml(topic.description)} The published course runs for 3–6 months and lists online and offline options. Contact admissions to confirm the current schedule, fees and prerequisites.</p>`,
        sections: [
          { title: "Course topics", items: topic.modules },
          { title: "Example practical projects", items: topic.projects },
          { title: "Who may benefit", items: topic.audience },
        ],
        faqs: topic.faqs.map((faq) => ({ q: faq.q, a: faq.a })),
        links: [
          { href: `/course-training/${family}`, label: `All ${topic.label} keyword pages` },
          { href: `/course/${topic.courseSlug}`, label: `Published ${topic.label} course details` },
          ...related.map((item) => ({ href: `/course-training/${family}/${item.slug}`, label: item.title })),
          ...(page.location ? [{ href: "/locations/kerala", label: `Explore course information for ${page.location}` }] : []),
          { href: "/contact", label: "Request current syllabus and fees" },
        ],
      }),
      jsonLd: [
        breadcrumbList([{ name: "Home", path: "/" }, { name: topic.title, path: `/course-training/${family}` }, { name: page.title, path: canonicalPath }]),
        {
          "@context": "https://schema.org", "@type": "Course", name: page.title,
          description: page.description, url: `${SITE_URL}${canonicalPath}`,
          areaServed: { "@type": "AdministrativeArea", name: page.location ? `${page.location}, Kerala, India` : "Kerala, India" },
          teaches: topic.modules,
          provider: { "@type": "EducationalOrganization", "@id": `${SITE_URL}/#organization`, name: "ASB Training Hub" },
          hasCourseInstance: [{ "@type": "CourseInstance", courseMode: "blended", courseWorkload: "3–6 months" }],
        },
        ...(guide ? answersJsonLd(`${SITE_URL}${canonicalPath}`, guide.answers) : []),
      ],
    });
    res.type("html").send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/course-training/:family", async (req, res, next) => {
  try {
    const family = logisticsFamilyFromSegment(req.params.family);
    if (!family) return next();
    const details = LOGISTICS_FAMILIES[family];
    const canonicalPath = logisticsFamilyPath(family);
    if (req.params.family.toLowerCase() === family) return res.type("html").send(await renderLogisticsHub(family));
    const page = SEO_LOGISTICS_PAGES.find((item) => item.family === family && item.slug === details.primarySlug);
    if (!page) return next();
    res.type("html").send(await renderLogisticsPage(page));
  } catch (error) {
    next(error);
  }
});

// Keyword pages that were renamed or moved to the other family. Keyed
// `family/slug`; mirrors movedLogisticsPages in the frontend's logisticsSeo.ts.
const MOVED_LOGISTICS_PAGES = {
  "warehouse/sap-warehouse-management-coursediploma-in-warehouse-management": { family: "warehouse", slug: "sap-warehouse-management-course" },
  "logistics/warehouse-executive-course": { family: "warehouse", slug: "warehouse-executive-course" },
  "logistics/inventory-executive-course": { family: "warehouse", slug: "inventory-executive-course" },
  "logistics/warehouse-jobs-in-kerala": { family: "warehouse", slug: "warehouse-jobs-in-kerala" },
  "logistics/inventory-executive-jobs": { family: "warehouse", slug: "inventory-executive-jobs" },
  "logistics/practical-warehouse-management-training-in-kerala": { family: "warehouse", slug: "practical-warehouse-management-training-in-kerala" },
  "warehouse/logistics-course-kerala": { family: "logistics", slug: "logistics-course-kerala" },
  "warehouse/logistics-diploma-kerala": { family: "logistics", slug: "logistics-diploma-kerala" },
  "warehouse/supply-chain-course-kerala": { family: "logistics", slug: "supply-chain-course-kerala" },
};

app.get("/course-training/:family/:slug", async (req, res, next) => {
  try {
    const family = logisticsFamilyFromSegment(req.params.family);
    if (!family) return next();
    const moved = MOVED_LOGISTICS_PAGES[`${family}/${req.params.slug}`];
    if (moved) return res.redirect(301, `${logisticsFamilyPath(moved.family)}/${moved.slug}`);
    const page = SEO_LOGISTICS_PAGES.find((item) => item.family === family && item.slug === req.params.slug);
    if (!page) return next();
    const canonicalPath = logisticsPagePath(page);
    const requestedFamily = req.params.family.toLowerCase();
    if (requestedFamily === family || page.slug === LOGISTICS_FAMILIES[family].primarySlug) {
      return res.redirect(301, canonicalPath);
    }
    res.type("html").send(await renderLogisticsPage(page));
  } catch (error) {
    next(error);
  }
});

app.get("/location/:slug", (req, res, next) => {
  const location = LOCATION_PAGES.find((item) => item.slug === req.params.slug);
  if (!location) return next();
  return res.redirect(301, locationDistrictPath(location));
});

app.get("/locations/kerala/:district", async (req, res, next) => {
  try {
    const location = LOCATION_PAGES.find((item) => item.slug === req.params.district);
    if (!location) return next();
    const canonicalPath = locationDistrictPath(location);
    const related = LOCATION_PAGES.filter((item) => item.slug !== location.slug).slice(0, 5);
    const availableCourses = (await readCourses()).filter((course) => course.published !== false && course.slug);
    const html = await renderSeoHtml({
      title: `${location.title} | ASB Training Hub`,
      description: location.description,
      keywords: location.keywords,
      canonicalPath,
      image: `/images/locations/${location.slug}.webp`,
      visibleHtml: pageShell({
        heading: location.title,
        intro: `${location.description} Available through ${location.delivery.toLowerCase()}.`,
        body: `<section><h2>Courses available for learners in ${escapeHtml(location.name)}</h2><p>Build practical skills through guided lessons, assignments and portfolio-ready projects in AI, programming, ERP, management and internship programmes.</p></section>`,
        links: [
          ...LOCATION_TOPICS.map((topic) => ({ href: locationTopicPath(location, topic), label: `${topic.name} in ${location.name}` })),
          ...availableCourses.map((course) => ({ href: localizedCoursePath(location, course), label: `${course.title} in ${location.name}` })),
          { href: "/courses/programming", label: "Programming courses" },
          { href: "/contact", label: "Request course counselling" },
          ...related.map((item) => ({ href: locationDistrictPath(item), label: `Courses in ${item.name}` })),
        ],
      }),
      jsonLd: [
        breadcrumbList([
          { name: "Home", path: "/" },
          { name: "Kerala locations", path: "/locations/kerala" },
          { name: location.name, path: canonicalPath },
        ]),
        {
          "@context": "https://schema.org",
          "@type": "CollectionPage",
          name: location.title,
          description: location.description,
          url: `${SITE_URL}${canonicalPath}`,
          about: location.keywords.split(", ").map((name) => ({ "@type": "Thing", name })),
          provider: { "@type": "EducationalOrganization", "@id": `${SITE_URL}/#organization`, name: "ASB Training Hub" },
        },
      ],
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/locations/kerala/:district/course/:slug", async (req, res, next) => {
  try {
    const location = LOCATION_PAGES.find((item) => item.slug === req.params.district);
    if (!location) return next();
    const course = (await readCourses()).find((item) => item.slug === req.params.slug && item.published !== false);
    if (!course) return next();
    const canonicalPath = localizedCoursePath(location, course);
    const local = location.slug === "trivandrum" || location.slug === "kazhakootam-technopark";
    const title = locationCourseName(course, location);
    const areaPage = { title, intent: "course", question: false };
    const seo = locationCourseSeo(course, location);
    const answers = keywordAnswers(areaPage, course, location.name);
    const description = `${course.title} for learners in ${location.name}. ${local ? "Classroom, hybrid and live online options" : "Live instructor-led online training"}, practical projects and career support.`;
    const topic = LOCATION_TOPICS.find((item) => item.category === course.category);
    const siblings = (await readCourses()).filter((item) => item.published !== false && item.category === course.category);
    const image = `/images/locations/${location.slug}.webp`;
    const html = await renderSeoHtml({
      title: seo.title, description: seo.description,
      keywords: `${course.title} course in ${location.name}, ${course.title} training ${location.name}, ${course.categoryLabel || course.category} courses ${location.name}`,
      canonicalPath, image,
      visibleHtml: detailShell({
        heading: title,
        intro: `${course.description || description} ${local ? "Ask about classroom, hybrid or live online batches near Technopark." : `Join live online from ${escapeHtml(location.name)} with instructor guidance and project reviews.`}`,
        content: `${answersHtml(courseFacts(course, location.name), answers)}<h2>Course overview</h2><p>${escapeHtml(course.overview || course.description)}</p><h2>Learning option for ${escapeHtml(location.name)}</h2><p>${local ? "Classroom, hybrid and live online learning options are available from our centre near Technopark Phase 1." : `Learners in ${escapeHtml(location.name)} attend scheduled live online sessions supported by assignments, feedback and doubt clearing.`}</p>`,
        sections: [
          { title: "What you will learn", items: course.learningOutcomes || [] },
          { title: "Syllabus", items: course.syllabus || [] },
          { title: "Tools and software", items: course.tools || [] },
          { title: "Career opportunities", items: course.careers || [] },
        ],
        links: [
          { href: locationDistrictPath(location), label: `All courses in ${location.name}` },
          ...(topic ? [{ href: locationTopicPath(location, topic), label: `${topic.name} in ${location.name}` }] : []),
          { href: `/course/${course.slug}`, label: "Main course overview" },
          ...relatedPages(siblings, course, () => true, 6).map((item) => ({ href: localizedCoursePath(location, item), label: `${item.title} in ${location.name}` })),
          { href: "/contact", label: "Request course details" },
        ],
      }),
      jsonLd: [
        breadcrumbList([{ name: "Home", path: "/" }, { name: "Kerala locations", path: "/locations/kerala" }, { name: location.name, path: locationDistrictPath(location) }, { name: course.title, path: canonicalPath }]),
        { "@context": "https://schema.org", "@type": "Course", name: title, description, url: `${SITE_URL}${canonicalPath}`, image: `${SITE_URL}${image}`, teaches: course.learningOutcomes || [], educationalCredentialAwarded: course.certificate, coursePrerequisites: course.prerequisites || [], provider: { "@type": "EducationalOrganization", "@id": `${SITE_URL}/#organization`, name: "ASB Training Hub" }, hasCourseInstance: [{ "@type": "CourseInstance", courseMode: local ? "blended" : "online", courseWorkload: course.duration }] },
        ...answersJsonLd(`${SITE_URL}${canonicalPath}`, answers, course.faqs || []),
      ],
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/locations/kerala/:district/:topic", async (req, res, next) => {
  try {
    const location = LOCATION_PAGES.find((item) => item.slug === req.params.district);
    const topic = LOCATION_TOPICS.find((item) => item.slug === req.params.topic);
    if (!location || !topic) return next();
    const canonicalPath = locationTopicPath(location, topic);
    const title = `${topic.name} in ${location.name}`;
    const description = topicPageDescription(topic, location);
    const localKeywords = location.keywords.split(", ").filter((keyword) => {
      const value = keyword.toLowerCase();
      if (topic.slug === "generative-ai-course") return value.includes("generative") || value.includes("gen ai");
      if (topic.slug === "agentic-ai-course") return value.includes("agentic");
      if (topic.slug === "ai-course") return value.includes("ai course") || value.includes("ai training") || value.includes("ai classes") || value.includes("ai institute");
      return value.includes(topic.shortName.toLowerCase());
    });
    const keywords = [...new Set([...localKeywords, `${topic.name} in ${location.name}`, `Best ${topic.name} in ${location.name}`, `${topic.shortName} Training in ${location.name}`, `${topic.shortName} Certification in ${location.name}`, `Online ${topic.name} in ${location.name}`, `${topic.name} with Placement Support in ${location.name}`])];
    const categoryCourses = (await readCourses()).filter((course) => course.published !== false && course.category === topic.category);
    const focusedCourses = topic.slug === "generative-ai-course"
      ? categoryCourses.filter((course) => /generative|gen\s*ai/i.test(course.title))
      : topic.slug === "agentic-ai-course"
        ? categoryCourses.filter((course) => /agentic|ai agent/i.test(course.title))
        : categoryCourses;
    const listedCourses = focusedCourses.length ? focusedCourses : categoryCourses;
    const html = await renderSeoHtml({
      title: topicPageTitle(topic, location), description, keywords: keywords.join(", "),
      canonicalPath, image: `/images/locations/${location.slug}.webp`,
      visibleHtml: detailShell({
        heading: title, intro: description,
        content: `${answersHtml(topicFacts(topic, listedCourses, location), topicAnswers(topic, listedCourses, location))}<h2>Practical ${escapeHtml(topic.shortName)} training for ${escapeHtml(location.name)}</h2><p>This programme combines trainer-led lessons, guided assignments and applied projects. Learners receive support to connect each concept with practical workflows and career goals.</p><h2>Learning from ${escapeHtml(location.name)}</h2><p>${location.slug === "trivandrum" || location.slug === "kazhakootam-technopark" ? "Choose classroom, hybrid or live online learning from our centre near Technopark Phase 1." : `Join live instructor-led online sessions from ${escapeHtml(location.name)}, with project reviews and doubt-clearing support.`}</p>`,
        sections: [{ title: "What you will learn", items: topic.outcomes }, { title: "Popular searches", items: keywords }],
        links: [
          { href: locationDistrictPath(location), label: `All courses in ${location.name}` },
          ...LOCATION_TOPICS.filter((item) => item.slug !== topic.slug).map((item) => ({ href: locationTopicPath(location, item), label: `${item.name} in ${location.name}` })),
          ...listedCourses.map((course) => ({ href: localizedCoursePath(location, course), label: course.title })),
          { href: "/contact", label: "Request course details" },
        ],
      }),
      jsonLd: [
        breadcrumbList([{ name: "Home", path: "/" }, { name: "Kerala locations", path: "/locations/kerala" }, { name: location.name, path: locationDistrictPath(location) }, { name: topic.name, path: canonicalPath }]),
        { "@context": "https://schema.org", "@type": "Course", name: title, description, url: `${SITE_URL}${canonicalPath}`, teaches: topic.outcomes, provider: { "@type": "EducationalOrganization", "@id": `${SITE_URL}/#organization`, name: "ASB Training Hub" }, hasCourseInstance: [{ "@type": "CourseInstance", courseMode: location.slug === "trivandrum" || location.slug === "kazhakootam-technopark" ? "blended" : "online" }] },
        ...answersJsonLd(`${SITE_URL}${canonicalPath}`, topicAnswers(topic, listedCourses, location)),
      ],
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/blog", async (_req, res, next) => {
  try {
    const blogs = (await readBlogs()).filter((blog) => blog.published !== false);
    const html = await renderSeoHtml({
      title: "Blog | ASB Training Hub",
      description: "Career insights, ERP, AI, programming, logistics, and internship resources from ASB Training Hub.",
      keywords: "ASB Training Hub blog, ERP training Kerala, ERP courses Kerala, AI training Kerala, logistics courses Kerala, career training blog",
      canonicalPath: "/blog",
      type: "website",
      visibleHtml: catalogueShell({
        heading: "Career Insights & Resources",
        intro: "Career insights, course guides and practical resources from ASB Training Hub.",
        items: blogs,
        prefix: "/blog",
      }),
      jsonLd: [
        breadcrumbList([
          { name: "Home", path: "/" },
          { name: "Blog", path: "/blog" },
        ]),
        {
        "@context": "https://schema.org",
        "@type": "Blog",
        name: "ASB Training Hub Blog",
        url: `${SITE_URL}/blog`,
        publisher: {
          "@type": "EducationalOrganization",
          name: "ASB Training Hub",
          url: SITE_URL,
        },
        blogPost: blogs.slice(0, 20).map((blog) => ({
          "@type": "BlogPosting",
          headline: blog.title,
          url: `${SITE_URL}/blog/${blog.slug}`,
          datePublished: blog.createdAt,
          dateModified: blog.updatedAt || blog.createdAt,
        })),
        },
      ],
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/blog/:slug", async (req, res, next) => {
  try {
    const blogs = await readBlogs();
    const blog = blogs.find((item) => item.slug === req.params.slug && item.published !== false);
    if (!blog) {
      const moved = blogs.find(
        (item) => item.published !== false && item.aliases?.includes(req.params.slug),
      );
      if (moved) return res.redirect(301, `/blog/${moved.slug}`);
    }
    if (!blog) return res.status(404).send("Blog not found.");

    const description = blog.metaDescription || blog.excerpt || truncateText(blog.content, 155);
    const image = blog.imageUrl || "/site-logo.png";
    const canonicalPath = `/blog/${blog.slug}`;
    const html = await renderSeoHtml({
      title: (await publicBlog(blog)).metaTitle || `${blog.title} | ASB Training Hub`,
      description,
      keywords: blog.keywords || `${blog.title}, ASB Training Hub, training courses Kerala`,
      canonicalPath,
      image,
      type: "article",
      visibleHtml: detailShell({
        heading: blog.title,
        intro: blog.excerpt,
        content: blog.content,
      }),
      jsonLd: [
        breadcrumbList([
          { name: "Home", path: "/" },
          { name: "Blog", path: "/blog" },
          { name: blog.title, path: canonicalPath },
        ]),
        {
        "@context": "https://schema.org",
        "@type": "BlogPosting",
        headline: blog.title,
        description,
        image: absoluteAssetUrl(image),
        author: {
          "@type": "Organization",
          name: blog.author || "ASB Training Hub",
        },
        publisher: {
          "@type": "EducationalOrganization",
          name: "ASB Training Hub",
          url: SITE_URL,
          logo: {
            "@type": "ImageObject",
            url: `${SITE_URL}/site-logo.png`,
          },
        },
        datePublished: blog.createdAt,
        dateModified: blog.updatedAt || blog.createdAt,
        mainEntityOfPage: `${SITE_URL}${canonicalPath}`,
        wordCount: stripHtml(blog.content).split(/\s+/).filter(Boolean).length,
        articleSection: blog.category,
        keywords: blog.keywords || undefined,
        },
      ],
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

/* ------------------------------------------------------------------ *
 * Courses - server-rendered SEO
 *
 * Crawlers that do not run JavaScript would otherwise see the homepage
 * canonical on every course URL. These routes inject per-page metadata and
 * schema.org markup into the built index.html, exactly as /blog does.
 * ------------------------------------------------------------------ */

const COURSE_CATEGORY_SEO = {
  erp: {
    title: "ERP Courses in Trivandrum | ASB Training Hub",
    description:
      "Practical ERP-style training in finance, materials, sales, production, HR, quality and ABAP, with internship and placement support.",
  },
  programming: {
    title: "Programming Courses in Trivandrum | ASB Training Hub",
    description:
      "Learn Python full stack, Java, JavaScript, C, C++, PHP and more with hands-on projects and placement support in Trivandrum, Kerala.",
  },
  ai: {
    title: "AI & Machine Learning Courses in Kerala | ASB Training Hub",
    description:
      "Job-ready AI training in machine learning, deep learning, generative AI, agentic AI, NLP and data science, with real project work.",
  },
  management: {
    title: "Management Courses in Trivandrum | ASB Training Hub",
    description:
      "Professional diploma courses in logistics, supply chain, warehouse, hospitality, finance, HR and IT management at ASB Training Hub.",
  },
  internship: {
    title: "Internship Programs in Trivandrum | ASB Training Hub",
    description:
      "Job-oriented training with internship placements in ERP, accounting, HR, Python full stack, AI, ML and data science.",
  },
};

app.get("/courses", async (_req, res, next) => {
  try {
    const courses = (await readCourses()).filter((c) => c.published !== false);
    const html = await renderSeoHtml({
      title: "Courses | ASB Training Hub ERP, AI, Programming & Management",
      description: `Browse ${courses.length}+ job-oriented courses at ASB Training Hub including ERP, programming, AI, management and internship programs in Trivandrum.`,
      keywords:
        "ASB Training Hub courses, courses in Trivandrum, ERP courses, ERP training, AI courses, programming courses, management courses, internship programs",
      canonicalPath: "/courses",
      visibleHtml: catalogueShell({
        heading: "All Courses",
        intro: "Browse job-oriented ERP, programming, AI, management and internship courses in Trivandrum.",
        items: courses,
        prefix: "/course",
      }),
      jsonLd: [
        breadcrumbList([
          { name: "Home", path: "/" },
          { name: "Courses", path: "/courses" },
        ]),
        {
          "@context": "https://schema.org",
          "@type": "ItemList",
          name: "ASB Training Hub course catalogue",
          numberOfItems: courses.length,
          itemListElement: courses.slice(0, 100).map((c, i) => ({
            "@type": "ListItem",
            position: i + 1,
            name: c.title,
            url: `${SITE_URL}/course/${c.slug}`,
          })),
        },
      ],
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/courses/:category", async (req, res, next) => {
  try {
    const { category } = req.params;
    if (!COURSE_CATEGORIES.includes(category)) return next();

    const courses = (await readCourses()).filter(
      (c) => c.published !== false && c.category === category,
    );
    const seo = COURSE_CATEGORY_SEO[category];

    const html = await renderSeoHtml({
      title: seo.title,
      description: seo.description,
      keywords: `${category} courses Trivandrum, ${category} training Kerala, ASB Training Hub`,
      canonicalPath: `/courses/${category}`,
      visibleHtml: catalogueShell({
        heading: courses[0]?.categoryLabel || seo.title,
        intro: seo.description,
        items: courses,
        prefix: "/course",
      }),
      jsonLd: [
        breadcrumbList([
          { name: "Home", path: "/" },
          { name: "Courses", path: "/courses" },
          { name: courses[0]?.categoryLabel || category, path: `/courses/${category}` },
        ]),
        {
          "@context": "https://schema.org",
          "@type": "ItemList",
          name: seo.title,
          numberOfItems: courses.length,
          itemListElement: courses.map((c, i) => ({
            "@type": "ListItem",
            position: i + 1,
            name: c.title,
            url: `${SITE_URL}/course/${c.slug}`,
          })),
        },
      ],
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/course/:slug", async (req, res, next) => {
  try {
    const course = (await readCourses()).find(
      (c) => c.slug === req.params.slug && c.published !== false,
    );
    if (!course) {
      const moved = (await readCourses()).find(
        (c) => c.published !== false && c.aliases?.includes(req.params.slug),
      );
      if (moved) return res.redirect(301, `/course/${moved.slug}`);
    }
    if (!course) return res.status(404).send("Course not found.");

    const seo = courseSeo(course);
    const description = seo.description;
    const canonicalPath = `/course/${course.slug}`;
    const image = course.imageUrl || "/site-logo.png";

    const jsonLd = [
      breadcrumbList([
        { name: "Home", path: "/" },
        { name: "Courses", path: "/courses" },
        { name: course.categoryLabel || course.category, path: `/courses/${course.category}` },
        { name: course.title, path: canonicalPath },
      ]),
      {
        "@context": "https://schema.org",
        "@type": "Course",
        name: course.title,
        description: course.overview || course.description,
        url: `${SITE_URL}${canonicalPath}`,
        image: absoluteAssetUrl(image),
        inLanguage: "en",
        educationalCredentialAwarded: course.certificate || undefined,
        teaches: course.learningOutcomes?.length ? course.learningOutcomes : undefined,
        coursePrerequisites: course.prerequisites?.length ? course.prerequisites : undefined,
        provider: {
          "@type": "EducationalOrganization",
          "@id": `${SITE_URL}/#organization`,
          name: "ASB Training Hub",
          url: SITE_URL,
        },
        // Google requires an instance with a mode and workload for course rich results.
        hasCourseInstance: [
          {
            "@type": "CourseInstance",
            courseMode: /online/i.test(course.mode || "") ? "blended" : "onsite",
            courseWorkload: course.duration,
            location: {
              "@type": "Place",
              name: "ASB Training Hub",
              address: {
                "@type": "PostalAddress",
                streetAddress: "105-2, The Atomic, Near Technopark Phase 1, Kazhakootam",
                addressLocality: "Trivandrum",
                addressRegion: "Kerala",
                postalCode: "695581",
                addressCountry: "IN",
              },
            },
          },
        ],
      },
    ];

    const answers = courseAnswers(course);
    jsonLd.push(...answersJsonLd(`${SITE_URL}${canonicalPath}`, answers, course.faqs || []));

    const html = await renderSeoHtml({
      title: seo.title,
      description,
      keywords: course.keywords || `${course.title}, ${course.categoryLabel}, ASB Training Hub`,
      canonicalPath,
      image,
      visibleHtml: detailShell({
        heading: course.title,
        intro: course.overview || course.description,
        content: `${answersHtml(courseFacts(course), answers)}${course.content || ""}`,
        sections: [
          { title: "Syllabus", items: course.syllabus },
          { title: "Learning outcomes", items: course.learningOutcomes },
          { title: "Tools", items: course.tools },
          { title: "Projects", items: course.projects },
          { title: "Career paths", items: course.careers },
          { title: "Who should join", items: course.whoShouldJoin },
          { title: "Prerequisites", items: course.prerequisites },
        ],
        faqs: course.faqs || [],
      }),
      jsonLd,
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

/* ------------------------------------------------------------------ *
 * Training - server-rendered SEO
 * ------------------------------------------------------------------ */

const TRAINING_CATEGORY_SEO = {
  corporate: {
    title: "Corporate Training in Kerala | ASB Training Hub",
    description:
      "In-house corporate training delivered on-site or online across Kerala, built around your team's own workflows and finishing with working tools.",
  },
  workshop: {
    title: "Weekend Workshops in Trivandrum | ASB Training Hub",
    description:
      "Short, hands-on weekend workshops in AI, ERP and programming. Build and deploy something real in two days.",
  },
  certification: {
    title: "Certification Tracks | ASB Training Hub",
    description:
      "Structured certification preparation for working professionals, with sandbox access, mock exams and evening or weekend batches.",
  },
  bootcamp: {
    title: "Intensive Bootcamps in Kerala | ASB Training Hub",
    description:
      "Full-time intensive bootcamps that take you from fundamentals to a deployed portfolio in weeks rather than months.",
  },
  online: {
    title: "Live Online Training | ASB Training Hub",
    description:
      "Live, instructor-led online training with the same trainers and project work as our classroom batches.",
  },
};

// Mirrored in the frontend's src/data/trainingCategories.json.
const TRAINING_CONTENT_UPDATED = "2026-12-08";
const TRAINING_CATEGORY_CONTENT = JSON.parse(
  await readFile(new URL("../data/training-categories.json", import.meta.url), "utf8"),
);

const trainingCategoryHtml = (category) =>
  (TRAINING_CATEGORY_CONTENT[category]?.sections || [])
    .map((section) => htmlSection(section.heading, [
      htmlParagraphs(...(section.paragraphs || [])),
      section.items ? `<ul>${section.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : "",
      ...(section.faqs || []).map((faq) => `<h3>${escapeHtml(faq.q)}</h3><p>${escapeHtml(faq.a)}</p>`),
    ].join("")))
    .join("");

/** Links to the categories that have a programme; an empty category is a 404. */
const trainingCategoryLinks = (programmes, except = "") =>
  TRAINING_CATEGORIES.filter((id) => id !== except).flatMap((id) => {
    const item = programmes.find((t) => t.published !== false && t.category === id);
    return item ? [{ href: `/training/category/${id}`, label: item.categoryLabel || id }] : [];
  });

app.get("/training", async (_req, res, next) => {
  try {
    const programmes = (await readTraining()).filter((t) => t.published !== false);
    const html = await renderSeoHtml({
      title: "Training Programmes | ASB Training Hub Kerala",
      description:
        "Corporate training, weekend workshops, certification tracks and bootcamps from ASB Training Hub, Trivandrum. On-site, online and hybrid delivery.",
      keywords:
        "corporate training Kerala, workshops Trivandrum, certification training, bootcamp Kerala, ASB Training Hub",
      canonicalPath: "/training",
      visibleHtml: catalogueShell({
        heading: "Training Programmes",
        intro: "Corporate training, workshops, certification tracks, bootcamps and live online training.",
        items: programmes,
        prefix: "/training",
        links: trainingCategoryLinks(programmes),
      }),
      jsonLd: [
        breadcrumbList([
          { name: "Home", path: "/" },
          { name: "Training", path: "/training" },
        ]),
        {
          "@context": "https://schema.org",
          "@type": "ItemList",
          name: "ASB Training Hub training programmes",
          numberOfItems: programmes.length,
          itemListElement: programmes.slice(0, 100).map((t, i) => ({
            "@type": "ListItem",
            position: i + 1,
            name: t.title,
            url: `${SITE_URL}/training/${t.slug}`,
          })),
        },
      ],
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

// Category pages sit under /training/category/:id so they cannot collide with a
// programme slug at /training/:slug.
app.get("/training/category/:category", async (req, res, next) => {
  try {
    const { category } = req.params;
    if (!TRAINING_CATEGORIES.includes(category)) return next();

    const allProgrammes = await readTraining();
    const programmes = allProgrammes.filter(
      (t) => t.published !== false && t.category === category,
    );
    const seo = TRAINING_CATEGORY_SEO[category];

    if (!programmes.length) {
      const html = await renderSeoHtml({
        title: `Training Category Not Available | ASB Training Hub`,
        description: "This training category does not currently have a published programme.",
        keywords: "",
        canonicalPath: `/training/category/${category}`,
        noindex: true,
        visibleHtml: pageShell({
          heading: "Training category not available",
          intro: "Browse the current training programmes or contact us about a custom batch.",
          links: [{ href: "/training", label: "Browse training programmes" }],
        }),
      });
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("X-Robots-Tag", "noindex, follow");
      return res.status(404).send(html);
    }

    const html = await renderSeoHtml({
      title: seo.title,
      description: seo.description,
      keywords: `${category} training Kerala, ${category} programme Trivandrum, ASB Training Hub`,
      canonicalPath: `/training/category/${category}`,
      visibleHtml: catalogueShell({
        heading: programmes[0]?.categoryLabel || seo.title,
        intro: seo.description,
        items: programmes,
        prefix: "/training",
        after: trainingCategoryHtml(category),
        links: [
          { href: "/training", label: "All training programmes" },
          ...trainingCategoryLinks(allProgrammes, category),
          { href: "/courses", label: "Browse full courses" },
          { href: "/contact", label: "Ask about dates and fees" },
        ],
      }),
      jsonLd: [
        breadcrumbList([
          { name: "Home", path: "/" },
          { name: "Training", path: "/training" },
          { name: programmes[0]?.categoryLabel || category, path: `/training/category/${category}` },
        ]),
        {
          "@context": "https://schema.org",
          "@type": "ItemList",
          name: seo.title,
          numberOfItems: programmes.length,
          itemListElement: programmes.map((t, i) => ({
            "@type": "ListItem",
            position: i + 1,
            name: t.title,
            url: `${SITE_URL}/training/${t.slug}`,
          })),
        },
      ],
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.get("/training/:slug", async (req, res, next) => {
  try {
    const programme = (await readTraining()).find(
      (t) => t.slug === req.params.slug && t.published !== false,
    );
    if (!programme) {
      const moved = (await readTraining()).find(
        (t) => t.published !== false && t.aliases?.includes(req.params.slug),
      );
      if (moved) return res.redirect(301, `/training/${moved.slug}`);
    }
    if (!programme) return res.status(404).send("Training programme not found.");

    const description =
      programme.metaDescription || truncateText(programme.description || programme.overview, 155);
    const canonicalPath = `/training/${programme.slug}`;
    const image = programme.imageUrl || "/site-logo.png";

    const jsonLd = [
      breadcrumbList([
        { name: "Home", path: "/" },
        { name: "Training", path: "/training" },
        {
          name: programme.categoryLabel || programme.category,
          path: `/training/category/${programme.category}`,
        },
        { name: programme.title, path: canonicalPath },
      ]),
      {
        "@context": "https://schema.org",
        "@type": "Course",
        name: programme.title,
        description: programme.overview || programme.description,
        url: `${SITE_URL}${canonicalPath}`,
        image: absoluteAssetUrl(image),
        inLanguage: "en",
        educationalCredentialAwarded: programme.certificate || undefined,
        teaches: programme.learningOutcomes?.length ? programme.learningOutcomes : undefined,
        coursePrerequisites: programme.prerequisites?.length ? programme.prerequisites : undefined,
        provider: {
          "@type": "EducationalOrganization",
          "@id": `${SITE_URL}/#organization`,
          name: "ASB Training Hub",
          url: SITE_URL,
        },
        hasCourseInstance: [
          {
            "@type": "CourseInstance",
            courseMode: /online/i.test(programme.mode || "") ? "blended" : "onsite",
            courseWorkload: programme.duration,
            location: {
              "@type": "Place",
              name: "ASB Training Hub",
              address: {
                "@type": "PostalAddress",
                streetAddress: "105-2, The Atomic, Near Technopark Phase 1, Kazhakootam",
                addressLocality: "Trivandrum",
                addressRegion: "Kerala",
                postalCode: "695581",
                addressCountry: "IN",
              },
            },
          },
        ],
      },
    ];

    if (programme.faqs?.length) {
      jsonLd.push({
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: programme.faqs.map((f) => ({
          "@type": "Question",
          name: f.q,
          acceptedAnswer: { "@type": "Answer", text: f.a },
        })),
      });
    }

    const html = await renderSeoHtml({
      title: programme.metaTitle || `${programme.title} | ASB Training Hub`,
      description,
      keywords:
        programme.keywords || `${programme.title}, ${programme.categoryLabel}, ASB Training Hub`,
      canonicalPath,
      image,
      visibleHtml: detailShell({
        heading: programme.title,
        intro: programme.overview || programme.description,
        content: programme.content || "",
        sections: [
          { title: "What it covers", items: programme.syllabus },
          { title: "Learning outcomes", items: programme.learningOutcomes },
          { title: "Tools", items: programme.tools },
          { title: "Projects", items: programme.projects },
          { title: "Who it is for", items: programme.whoShouldJoin },
          { title: "Prerequisites", items: programme.prerequisites },
        ],
        faqs: programme.faqs || [],
        links: [
          { href: "/training", label: "All training programmes" },
          ...trainingCategoryLinks(await readTraining()),
        ],
      }),
      jsonLd,
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/login", loginLimiter, (req, res) => {
  // Compare both fields unconditionally so a wrong username and a wrong
  // password cost the same, and reject non-string input outright.
  const userOk = safeEqual(req.body?.username, ADMIN_USER);
  const passOk = safeEqual(req.body?.password, ADMIN_PASSWORD);

  if (!userOk || !passOk) {
    return res.status(401).json({ error: "Invalid username or password." });
  }

  const token = createSession(ADMIN_USER);
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
  res.json({ ok: true, token, expiresIn: SESSION_TTL_MS });
});

app.post("/api/admin/logout", (req, res) => {
  const token = readToken(req);
  if (token) sessions.delete(token);
  res.clearCookie(SESSION_COOKIE, { ...sessionCookieOptions(), maxAge: undefined });
  res.json({ ok: true });
});

app.get("/api/admin/session", requireAdmin, (req, res) => {
  res.json({ ok: true, username: req.adminUser });
});

/** Card fields only: the listing has no use for every article's full text. */
const toBlogSummary = ({ content, aliases, ...card }) => card;

app.get("/api/blogs", async (req, res, next) => {
  try {
    const blogs = (await readBlogs()).filter((blog) => blog.published !== false);
    res.json(req.query.summary === "1" ? blogs.map(toBlogSummary) : blogs);
  } catch (error) {
    next(error);
  }
});

app.get("/api/blogs/:slug", async (req, res, next) => {
  try {
    const blogs = await readBlogs();
    const blog = blogs.find((item) => item.slug === req.params.slug && item.published !== false);
    if (!blog) {
      const moved = blogs.find(
        (item) => item.published !== false && item.aliases?.includes(req.params.slug),
      );
      if (moved) return res.redirect(301, `/api/blogs/${moved.slug}`);
    }
    if (!blog) return res.status(404).json({ error: "Blog not found." });
    res.json(await publicBlog(blog));
  } catch (error) {
    next(error);
  }
});

/** Shared pagination for the admin lists. `?page=` is 1-based. */
const paginate = (items, query) => {
  const perPage = Math.min(Math.max(Number(query.perPage) || 20, 1), 100);
  const total = items.length;
  const pages = Math.max(Math.ceil(total / perPage), 1);
  const page = Math.min(Math.max(Number(query.page) || 1, 1), pages);
  const start = (page - 1) * perPage;
  return { items: items.slice(start, start + perPage), page, perPage, total, pages };
};

app.get("/api/admin/blogs", requireAdmin, async (req, res, next) => {
  try {
    let blogs = await readBlogs();

    const search = text(req.query.search, 120).toLowerCase();
    if (search) {
      blogs = blogs.filter((b) =>
        [b.title, b.slug, b.category].some((f) => String(f || "").toLowerCase().includes(search)),
      );
    }

    // `?page=` opts into the paginated envelope; without it the response stays
    // a plain array so existing callers keep working.
    if (req.query.page || req.query.perPage || search) {
      return res.json(paginate(blogs, req.query));
    }
    res.json(blogs);
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/submissions", requireAdmin, async (_req, res, next) => {
  try {
    const store = await readStore();
    res.json(flattenSubmissions(store));
  } catch (error) {
    next(error);
  }
});

app.put("/api/admin/submissions/:type/:id", requireAdmin, async (req, res, next) => {
  try {
    const outcome = await updateStore((store) => {
      const list = getSubmissionList(store, req.params.type);
      if (!list) return { error: "type" };

      const index = list.findIndex((item) => item.id === req.params.id);
      if (index === -1) return { error: "missing" };

      const current = list[index];
      const updated = {
        ...current,
        status: text(req.body.status, 40) || current.status || "new",
        note: text(req.body.note, 1000),
        updatedAt: new Date().toISOString(),
      };

      list[index] = updated;
      return { updated };
    });

    if (outcome.error === "type") {
      return res.status(400).json({ error: "Invalid submission type." });
    }
    if (outcome.error === "missing") {
      return res.status(404).json({ error: "Submission not found." });
    }

    res.json({ ok: true, submission: { ...outcome.updated, type: req.params.type } });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/blogs", requireAdmin, async (req, res, next) => {
  try {
    const title = text(req.body.title, 180);
    const content = sanitizeHtml(req.body.content);

    if (!title || !content) {
      return res.status(400).json({ error: "Title and content are required." });
    }

    const blog = await blogLock(async () => {
    const blogs = await readBlogs();
    const baseSlug = slugify(req.body.slug || title);
    let slug = baseSlug;
    let suffix = 2;
    while (blogs.some((blog) => blog.slug === slug)) {
      slug = `${baseSlug}-${suffix}`;
      suffix += 1;
    }

    const now = new Date().toISOString();
    const imageUrl = await saveImage(req.body.imageData, slug);
    const created = {
      slug,
      title,
      excerpt: text(req.body.excerpt, 300),
      category: text(req.body.category, 80) || "Blog",
      author: text(req.body.author, 80) || "ASB Team",
      readTime: text(req.body.readTime, 40) || "5 min",
      metaTitle: text(req.body.metaTitle, 180) || title,
      metaDescription: text(req.body.metaDescription, 300) || text(req.body.excerpt, 300),
      keywords: text(req.body.keywords, 300),
      imageUrl,
      imageAlt: text(req.body.imageAlt, 160) || title,
      content,
      createdAt: now,
      updatedAt: now,
      published: req.body.published !== false,
    };

      blogs.unshift(created);
      await writeBlogs(blogs);
      return created;
    });

    res.status(201).json({ ok: true, blog });
  } catch (error) {
    next(error);
  }
});

app.put("/api/admin/blogs/:slug", requireAdmin, async (req, res, next) => {
  try {
    const title = text(req.body.title, 180);
    const content = sanitizeHtml(req.body.content);
    if (!title || !content) {
      return res.status(400).json({ error: "Title and content are required." });
    }

    const updated = await blogLock(async () => {
    const blogs = await readBlogs();
    const index = blogs.findIndex((blog) => blog.slug === req.params.slug);
    if (index === -1) return null;

    const current = blogs[index];
    const requestedSlug = slugify(req.body.slug || current.slug || title);
    let slug = requestedSlug;
    let suffix = 2;
    while (blogs.some((blog, blogIndex) => blogIndex !== index && blog.slug === slug)) {
      slug = `${requestedSlug}-${suffix}`;
      suffix += 1;
    }

    const nextImageUrl = req.body.removeImage
      ? ""
      : await saveImage(req.body.imageData, slug) || current.imageUrl || "";

    const next = {
      ...current,
      slug,
      aliases:
        slug !== current.slug
          ? [...new Set([...(current.aliases || []), current.slug])]
          : current.aliases || [],
      title,
      excerpt: text(req.body.excerpt, 300),
      category: text(req.body.category, 80) || "Blog",
      author: text(req.body.author, 80) || "ASB Team",
      readTime: text(req.body.readTime, 40) || "5 min",
      metaTitle: text(req.body.metaTitle, 180) || title,
      metaDescription: text(req.body.metaDescription, 300) || text(req.body.excerpt, 300),
      keywords: text(req.body.keywords, 300),
      imageUrl: nextImageUrl,
      imageAlt: text(req.body.imageAlt, 160) || title,
      content,
      updatedAt: new Date().toISOString(),
      published: req.body.published !== false,
    };

      blogs[index] = next;
      await writeBlogs(blogs);
      return next;
    });

    if (!updated) return res.status(404).json({ error: "Blog not found." });
    res.json({ ok: true, blog: updated });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/blogs/:slug", requireAdmin, async (req, res, next) => {
  try {
    const removed = await blogLock(async () => {
      const blogs = await readBlogs();
      const nextBlogs = blogs.filter((blog) => blog.slug !== req.params.slug);
      if (nextBlogs.length === blogs.length) return false;
      await writeBlogs(nextBlogs);
      return true;
    });

    if (!removed) return res.status(404).json({ error: "Blog not found." });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});
/* ------------------------------------------------------------------ *
 * Content collections
 *
 * Courses and training programmes are the same shape - a catalogue entry with
 * structured detail, an editable body, two images and SEO fields - so both are
 * served by one set of route handlers registered twice. Adding another
 * catalogue is a config object, not another 250 lines.
 * ------------------------------------------------------------------ */

/**
 * Builds a read/write pair over a JSON file, seeding from a committed seed on
 * first run. `seedFile` is optional: a collection with no seed starts empty.
 */
const createCollection = ({ file, seedFile, lock }) => {
  const write = async (items) => {
    await writeJsonAtomic(file, items);
  };

  const read = async () => {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (!seedFile) return [];
      try {
        const seed = JSON.parse(await readFile(seedFile, "utf8"));
        await write(seed);
        return seed;
      } catch (seedError) {
        if (seedError.code !== "ENOENT") throw seedError;
        return [];
      }
    }
  };

  return { read, write, lock };
};

coursesCollection = createCollection({
  file: coursesFile,
  seedFile: coursesSeedFile,
  lock: courseLock,
});

trainingCollection = createCollection({
  file: trainingFile,
  seedFile: trainingSeedFile,
  lock: trainingLock,
});

/**
 * Normalises a catalogue entry from a request body. `base` supplies fallbacks so
 * an edit that omits a field keeps the stored value rather than clearing it.
 */
const entryFromBody = (body, base = {}, { categories, defaultCategory }) => {
  const title = text(body.title, 180);
  const category = categories.includes(body.category)
    ? body.category
    : base.category || defaultCategory;
  const description = text(body.description, 400);

  return {
    title,
    category,
    categoryLabel: text(body.categoryLabel, 80) || base.categoryLabel || "",
    icon: text(body.icon, 60) || base.icon || "GraduationCap",

    description,
    overview: text(body.overview, 2000) || base.overview || "",
    duration: text(body.duration, 60) || base.duration || "3-6 Months",
    mode: text(body.mode, 80) || base.mode || "Online & Offline",
    internship: body.internship !== undefined ? Boolean(body.internship) : Boolean(base.internship),

    syllabus: body.syllabus !== undefined ? list(body.syllabus) : base.syllabus || [],
    tools: body.tools !== undefined ? list(body.tools) : base.tools || [],
    careers: body.careers !== undefined ? list(body.careers) : base.careers || [],
    whoShouldJoin: body.whoShouldJoin !== undefined ? list(body.whoShouldJoin) : base.whoShouldJoin || [],
    learningOutcomes:
      body.learningOutcomes !== undefined ? list(body.learningOutcomes) : base.learningOutcomes || [],
    prerequisites: body.prerequisites !== undefined ? list(body.prerequisites) : base.prerequisites || [],
    projects: body.projects !== undefined ? list(body.projects) : base.projects || [],
    certificate: text(body.certificate, 500) || base.certificate || "",
    faqs: body.faqs !== undefined ? faqList(body.faqs) : base.faqs || [],

    content: body.content !== undefined ? sanitizeHtml(body.content) : base.content || "",

    imageAlt: text(body.imageAlt, 160) || base.imageAlt || title,
    secondaryImageAlt: text(body.secondaryImageAlt, 160) || base.secondaryImageAlt || title,

    metaTitle: text(body.metaTitle, 180) || base.metaTitle || `${title} | ASB Training Hub`,
    metaDescription: text(body.metaDescription, 300) || base.metaDescription || description,
    keywords: text(body.keywords, 300) || base.keywords || "",

    published: body.published !== undefined ? body.published !== false : base.published !== false,
  };
};

/** Card fields only - a listing page has no use for syllabus or FAQ text. */
const toSummary = ({
  id, slug, title, category, categoryLabel, description,
  duration, mode, internship, icon, imageUrl, imageAlt,
}) => ({
  id, slug, title, category, categoryLabel, description,
  duration, mode, internship, icon, imageUrl, imageAlt,
});

/**
 * Registers the public and admin routes for one catalogue.
 *
 * @param apiPath   URL segment, e.g. "courses" -> /api/courses
 * @param collection  created by createCollection()
 * @param categories  allowed category ids
 */
const registerCollectionRoutes = ({
  apiPath,
  collection,
  categories,
  defaultCategory,
  // Named explicitly rather than derived, so an established URL is not silently
  // renamed by a refactor.
  categoriesPath = `${apiPath}-categories`,
}) => {
  const { read, write, lock } = collection;
  const inCategory = (query) => {
    const category = text(query.category, 40);
    return categories.includes(category) ? category : "";
  };

  /* ---- public ---- */

  app.get(`/api/${apiPath}`, async (req, res, next) => {
    try {
      let items = (await read()).filter((c) => c.published !== false);

      const category = inCategory(req.query);
      if (category) items = items.filter((c) => c.category === category);

      if (req.query.summary === "1") return res.json(items.map(toSummary));
      res.json(items);
    } catch (error) {
      next(error);
    }
  });

  app.get(`/api/${apiPath}/:slug`, async (req, res, next) => {
    try {
      const items = await read();
      const item = items.find((c) => c.slug === req.params.slug && c.published !== false);
      if (!item) {
        const moved = items.find(
          (c) => c.published !== false && c.aliases?.includes(req.params.slug),
        );
        if (moved) return res.redirect(301, `/api/${apiPath}/${moved.slug}`);
      }
      if (!item) return res.status(404).json({ error: "Not found." });
      res.json(item);
    } catch (error) {
      next(error);
    }
  });

  app.get(`/api/${categoriesPath}`, async (_req, res, next) => {
    try {
      const items = (await read()).filter((c) => c.published !== false);
      res.json(
        categories.map((id) => {
          const inIt = items.filter((c) => c.category === id);
          return { id, label: inIt[0]?.categoryLabel || id, count: inIt.length };
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  /* ---- admin ---- */

  app.get(`/api/admin/${apiPath}`, requireAdmin, async (req, res, next) => {
    try {
      let items = await read();

      const search = text(req.query.search, 120).toLowerCase();
      if (search) {
        items = items.filter((c) =>
          [c.title, c.slug, c.categoryLabel].some((f) =>
            String(f || "").toLowerCase().includes(search),
          ),
        );
      }

      const category = inCategory(req.query);
      if (category) items = items.filter((c) => c.category === category);

      res.json(paginate(items, req.query));
    } catch (error) {
      next(error);
    }
  });

  app.get(`/api/admin/${apiPath}/:slug`, requireAdmin, async (req, res, next) => {
    try {
      const item = (await read()).find((c) => c.slug === req.params.slug);
      if (!item) return res.status(404).json({ error: "Not found." });
      res.json(item);
    } catch (error) {
      next(error);
    }
  });

  app.post(`/api/admin/${apiPath}`, requireAdmin, async (req, res, next) => {
    try {
      const title = text(req.body.title, 180);
      const description = text(req.body.description, 400);
      if (!title || !description) {
        return res.status(400).json({ error: "Title and description are required." });
      }

      const created = await lock(async () => {
        const items = await read();

        const baseSlug = slugify(req.body.slug || title);
        let slug = baseSlug;
        let suffix = 2;
        while (items.some((c) => c.slug === slug)) {
          slug = `${baseSlug}-${suffix}`;
          suffix += 1;
        }

        const now = new Date().toISOString();
        const item = {
          id: text(req.body.id, 80) || slug,
          slug,
          ...entryFromBody(req.body, {}, { categories, defaultCategory }),
          imageUrl: await saveImage(req.body.imageData, slug),
          secondaryImageUrl: await saveImage(req.body.secondaryImageData, `${slug}-secondary`),
          createdAt: now,
          updatedAt: now,
        };

        items.unshift(item);
        await write(items);
        return item;
      });

      res.status(201).json({ ok: true, item: created, course: created, training: created });
    } catch (error) {
      if (/image/i.test(error.message)) return res.status(400).json({ error: error.message });
      next(error);
    }
  });

  app.put(`/api/admin/${apiPath}/:slug`, requireAdmin, async (req, res, next) => {
    try {
      const title = text(req.body.title, 180);
      const description = text(req.body.description, 400);
      if (!title || !description) {
        return res.status(400).json({ error: "Title and description are required." });
      }

      const updated = await lock(async () => {
        const items = await read();
        const index = items.findIndex((c) => c.slug === req.params.slug);
        if (index === -1) return null;

        const current = items[index];

        const requestedSlug = slugify(req.body.slug || current.slug || title);
        let slug = requestedSlug;
        let suffix = 2;
        while (items.some((c, i) => i !== index && c.slug === slug)) {
          slug = `${requestedSlug}-${suffix}`;
          suffix += 1;
        }

        const next = {
          ...current,
          slug,
          aliases:
            slug !== current.slug
              ? [...new Set([...(current.aliases || []), current.slug])]
              : current.aliases || [],
          ...entryFromBody(req.body, current, { categories, defaultCategory }),
          imageUrl: req.body.removeImage
            ? ""
            : (await saveImage(req.body.imageData, slug)) || current.imageUrl || "",
          secondaryImageUrl: req.body.removeSecondaryImage
            ? ""
            : (await saveImage(req.body.secondaryImageData, `${slug}-secondary`)) ||
              current.secondaryImageUrl ||
              "",
          updatedAt: new Date().toISOString(),
        };

        items[index] = next;
        await write(items);
        return next;
      });

      if (!updated) return res.status(404).json({ error: "Not found." });
      res.json({ ok: true, item: updated, course: updated, training: updated });
    } catch (error) {
      if (/image/i.test(error.message)) return res.status(400).json({ error: error.message });
      next(error);
    }
  });

  app.delete(`/api/admin/${apiPath}/:slug`, requireAdmin, async (req, res, next) => {
    try {
      const removed = await lock(async () => {
        const items = await read();
        const next = items.filter((c) => c.slug !== req.params.slug);
        if (next.length === items.length) return false;
        await write(next);
        return true;
      });

      if (!removed) return res.status(404).json({ error: "Not found." });
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });
};

registerCollectionRoutes({
  apiPath: "courses",
  collection: coursesCollection,
  categories: COURSE_CATEGORIES,
  defaultCategory: "erp",
  categoriesPath: "course-categories",
});

registerCollectionRoutes({
  apiPath: "training",
  collection: trainingCollection,
  categories: TRAINING_CATEGORIES,
  defaultCategory: "corporate",
});


app.post("/api/inquiries", submissionLimiter, async (req, res, next) => {
  try {
    const fields = {
      name: text(req.body.name, 120),
      email: email(req.body.email),
      phone: phone(req.body.phone),
      course: text(req.body.course, 120),
      message: text(req.body.message, 1000),
    };

    if (!fields.name) {
      return res.status(400).json({ error: "Name is required." });
    }

    if (!fields.phone) {
      return res.status(400).json({ error: "Please enter a valid phone number." });
    }

    if (req.body.email && !fields.email) {
      return res.status(400).json({ error: "Please enter a valid email." });
    }

    const screening = await screenSubmission(req, fields);
    if (!screening.ok) return rejectOrHoldSubmission(req, res, "inquiry", fields, screening);

    const inquiry = { ...submissionMeta(req, screening.verification), ...fields };
    const stored = await storeIfNew("inquiry", inquiry);
    if (stored.duplicate) return res.status(201).json({ ok: true, id: stored.id, duplicate: true });
    res.status(201).json({
      ok: true,
      id: inquiry.id,
      notification: inboxNotification("Course Inquiry", inquiry),
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/applications", submissionLimiter, async (req, res, next) => {
  try {
    const fields = {
      name: text(req.body.name, 120),
      email: email(req.body.email),
      phone: phone(req.body.phone),
      course: text(req.body.course, 120),
      qualification: text(req.body.qualification, 160),
      experience: text(req.body.experience, 160),
      preferredMode: text(req.body.preferredMode, 80),
      callbackTime: text(req.body.callbackTime, 120),
      message: text(req.body.message, 1000),
    };

    if (!fields.name || !fields.email || !fields.phone || !fields.course) {
      return res.status(400).json({ error: "Name, email, phone, and course are required." });
    }

    const screening = await screenSubmission(req, fields);
    if (!screening.ok) return rejectOrHoldSubmission(req, res, "application", fields, screening);

    const application = { ...submissionMeta(req, screening.verification), ...fields };
    const stored = await storeIfNew("application", application);
    if (stored.duplicate) return res.status(201).json({ ok: true, id: stored.id, duplicate: true });
    res.status(201).json({
      ok: true,
      id: application.id,
      notification: inboxNotification("Course Application", application),
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/newsletters", submissionLimiter, async (req, res, next) => {
  try {
    const fields = { email: email(req.body.email) };

    if (!fields.email) {
      return res.status(400).json({ error: "Please enter a valid email." });
    }

    const screening = await screenSubmission(req, fields);
    if (!screening.ok) return rejectOrHoldSubmission(req, res, "newsletter", fields, screening);

    const subscription = { ...submissionMeta(req, screening.verification), ...fields };
    const stored = await storeIfNew("newsletter", subscription);
    if (stored.duplicate) return res.status(201).json({ ok: true, id: stored.id, duplicate: true });
    res.status(201).json({
      ok: true,
      id: subscription.id,
      notification: inboxNotification("Newsletter Subscription", subscription),
    });
  } catch (error) {
    next(error);
  }
});

app.get(/^\/admin\/(blog|courses|training)$/, async (req, res, next) => {
  try {
    const section = req.params[0];
    const html = await renderSeoHtml({
      title: `${section[0].toUpperCase()}${section.slice(1)} Admin | ASB Training Hub`,
      description: "Private ASB Training Hub administration page.",
      keywords: "",
      canonicalPath: req.path,
      noindex: true,
      visibleHtml: pageShell({
        heading: "Administration",
        intro: "Sign in to manage ASB Training Hub content.",
      }),
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

// Return real status codes for unknown API and browser routes. A 200 SPA shell
// makes removed URLs look indexable and hides broken links from monitoring.
app.use(async (req, res, next) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: "Not found." });
  }
  if (!['GET', 'HEAD'].includes(req.method)) return next();
  try {
    const html = await renderSeoHtml({
      title: "Page Not Found | ASB Training Hub",
      description: "The requested ASB Training Hub page could not be found.",
      keywords: "",
      canonicalPath: req.path,
      noindex: true,
      visibleHtml: pageShell({
        heading: "Page not found",
        intro: "The page may have moved or no longer exists.",
        links: [{ href: "/", label: "Return to ASB Training Hub" }],
      }),
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.status(404).send(html);
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

export { app, resetRateLimits };

// Only bind a port when this file is the process entrypoint, so tests can
// import the app and drive it on an ephemeral port.
const isEntrypoint =
  (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) ||
  process.env.pm_id !== undefined;

if (isEntrypoint) {
  app.listen(PORT, "127.0.0.1", () => {
    console.log(`ASB backend running at http://localhost:${PORT}`);
  });
}
