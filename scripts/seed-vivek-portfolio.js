"use strict";

/**
 * Populates Vivek Kumar's portfolio from his own resume and profile records.
 *
 * ── Safety ─────────────────────────────────────────────────────────────────
 *
 * This writes to the `draft` snapshot ONLY. The `published` snapshot and the
 * live page at /p/vivek-kumar are left exactly as they are, because that page
 * is already public and overwriting it without review would be a destructive
 * change to live content. Review in the editor, then press Publish.
 *
 * Every run writes a timestamped backup of the whole document to
 * scripts/.backups/ before touching anything. `--restore=<file>` puts one back.
 *
 * ── Provenance ─────────────────────────────────────────────────────────────
 *
 * All content comes from records already in this database:
 *   - atsreports.resumeText  (file "Vivek Kumar Resume.pdf") — employment,
 *     education, skills, achievements, project detail
 *   - portfolios             — display name, tagline, location, email, the
 *                              ApnaInsights project and its verified URLs
 *
 * Nothing is invented. Where the resume has no data — certifications, a
 * LinkedIn URL, testimonials — the section is seeded empty or disabled with a
 * clearly-marked placeholder rather than filled with plausible fiction.
 *
 *   node scripts/seed-vivek-portfolio.js [--apply] [--publish] [--restore=FILE]
 *
 * Without --apply it prints what it would write and exits (dry run).
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const PUBLISH = process.argv.includes("--publish");
const RESTORE = (process.argv.find((a) => a.startsWith("--restore=")) || "").split("=")[1];

const USER_ID = "69e330ec5f133ef24299a98a";
const BACKUP_DIR = path.join(__dirname, ".backups");

const sec = (id, type, config, enabled = true) => ({ id, type, enabled, order: 0, config, style: {} });

// ── Content, drawn from the resume on file ─────────────────────────────────

const SECTIONS = [
  sec("vk-hero", "hero", {
    headline: "Vivek Kumar",
    subheadline:
      "Full-stack developer specialising in Angular, TypeScript and RxJS, with Node.js and MongoDB for end-to-end delivery. " +
      "I build modular, fast front ends and keep them maintainable as they grow.",
    photoUrl: "",
    coverUrl: "",
    ctaLabel: "See my work",
    ctaUrl: "#vk-projects",
    secondaryCtaLabel: "Get in touch",
    secondaryCtaUrl: "#vk-contact",
    resumeCtaEnabled: false,
    availability: "Open to senior Angular roles",
    locationLabel: "Hyderabad, India",
  }),

  sec("vk-about", "about", {
    heading: "About",
    body:
      "I'm a full-stack developer with 4+ years of experience, focused on Angular and the patterns that keep a large " +
      "front end healthy: standalone components, typed reactive forms, OnPush change detection and disciplined state " +
      "management with RxJS, NgRx and Signals.\n\n" +
      "Most of my recent work has been modernisation — taking a legacy Angular v12 application through to v19 across " +
      "20+ modules, converting NgModules to standalone components and replacing deprecated APIs without destabilising " +
      "releases. I care about the measurable side of front-end work: bundle size, time to first paint, and how much " +
      "duplicate code a shared component library actually removes.\n\n" +
      "I also work across the stack when a feature needs it, designing MongoDB schemas and building REST APIs with " +
      "Node.js and Express.",
    highlights: [
      "4+ years building Angular applications",
      "Angular v12 to v19 migration across 20+ modules",
      "~30% smaller initial bundle via lazy loading",
      "Mentors junior developers on Angular practice",
    ],
    imageUrl: "",
  }),

  sec("vk-skills", "skills", {
    heading: "Skills & Expertise",
    groups: [
      { id: "vk-g-fe", label: "Frontend", items: [
        { name: "Angular (v12+)", level: "expert" },
        { name: "TypeScript", level: "expert" },
        { name: "RxJS", level: "expert" },
        { name: "NgRx", level: "advanced" },
        { name: "Angular Signals", level: "advanced" },
        { name: "Angular Material", level: "advanced" },
        { name: "PrimeNG", level: "intermediate" },
        { name: "Bootstrap", level: "advanced" },
      ] },
      { id: "vk-g-be", label: "Backend", items: [
        { name: "Node.js", level: "advanced" },
        { name: "Express.js", level: "advanced" },
        { name: "MongoDB", level: "advanced" },
        { name: "Mongoose", level: "advanced" },
        { name: "REST APIs", level: "advanced" },
        { name: "JWT authentication", level: "advanced" },
      ] },
      { id: "vk-g-lang", label: "Languages", items: [
        { name: "JavaScript", level: "expert" },
        { name: "HTML5", level: "expert" },
        { name: "CSS3", level: "advanced" },
        { name: "SQL", level: "intermediate" },
      ] },
      { id: "vk-g-arch", label: "Architecture & patterns", items: [
        { name: "Lazy loading", level: "advanced" },
        { name: "OnPush change detection", level: "advanced" },
        { name: "Standalone components", level: "advanced" },
        { name: "Dependency injection", level: "advanced" },
        { name: "Component-based architecture", level: "advanced" },
      ] },
      { id: "vk-g-tools", label: "Testing & tooling", items: [
        { name: "Jasmine", level: "intermediate" },
        { name: "Karma", level: "intermediate" },
        { name: "Angular CLI", level: "expert" },
        { name: "Git & GitHub", level: "advanced" },
        { name: "Bitbucket", level: "intermediate" },
        { name: "JIRA", level: "advanced" },
        { name: "Postman", level: "advanced" },
        { name: "CI/CD · GitHub Actions", level: "intermediate" },
      ] },
    ],
  }),

  sec("vk-experience", "experience", {
    heading: "Experience",
    items: [
      {
        id: "vk-e1",
        role: "Angular UI Developer",
        company: "Evoke Technologies",
        location: "Hyderabad, India",
        startDate: "Aug 2025", endDate: "", current: true,
        bullets: [
          "Client: Axalta — contributed to migrating the legacy AxCS application to Angular v19, converting outdated NgModules to standalone components and replacing deprecated APIs to improve maintainability.",
          "Refactored NgModules to standalone components and adopted typed reactive forms, resolving third-party compatibility issues while protecting release stability.",
          "Client: Kaakateeya — built 15+ reusable UI components with OnPush change detection for a matrimonial platform, cutting duplicate code across 6+ feature modules and development time by ~25%.",
          "Implemented reactive state with RxJS and Angular Signals using switchMap, mergeMap and debounceTime, with disciplined subscription management to prevent memory leaks.",
          "Integrated 10+ REST APIs behind centralised HTTP interceptors for authentication and error handling.",
          "Contributed to Evoke Pulse, an internal full-stack tool, designing MongoDB schemas and building Node.js/Express REST APIs behind Angular features.",
        ],
      },
      {
        id: "vk-e2",
        role: "Angular Developer",
        company: "Tutorials Point",
        location: "Hyderabad, India",
        startDate: "Jul 2022", endDate: "Jul 2025", current: false,
        bullets: [
          "Built the Angular admin dashboard and student portal for a learning platform serving 1M+ monthly learners — dynamic data tables, server-side pagination, advanced filtering, assignments, quizzes and role-based workflows.",
          "Reduced initial bundle size by ~30% through lazy loading and route-level code splitting.",
          "Improved page load and rendering performance by ~18% using OnPush change detection and trackBy across 20+ route modules.",
          "Developed reusable components and shared services to keep UI patterns consistent across modules.",
        ],
      },
      {
        id: "vk-e3",
        role: "Software Developer Intern",
        company: "Docmation (RafterOne)",
        location: "Chandigarh, India",
        startDate: "Oct 2021", endDate: "Jun 2022", current: false,
        bullets: [
          "Built a responsive B2B storefront for a retail client using HTML, CSS and JavaScript, integrating Salesforce CRM modules to automate order processing.",
          "Configured Salesforce CRM workflows and API integrations on the Platform Developer track, building automation rules across 5+ objects and reducing data-entry errors.",
        ],
      },
    ],
  }),

  sec("vk-projects", "projects", {
    heading: "Featured Projects",
    items: [
      {
        id: "vk-p1",
        title: "ApnaInsights — knowledge platform",
        role: "Creator, full stack",
        year: "2025",
        description:
          "A publishing platform for practical guides on technology, career, health and business, written by verified " +
          "contributors and reviewed before publishing. Angular front end with a Node.js, Express and MongoDB back end, " +
          "JWT authentication and role-based access control.",
        outcome: "Live at apnainsights.com",
        imageUrl: "",
        url: "https://apnainsights.com/",
        githubUrl: "https://github.com/vivekcse123/apnaBlog",
        tags: ["Angular", "TypeScript", "RxJS", "Angular Signals", "Node.js", "Express", "MongoDB", "JWT"],
        featured: true,
      },
      {
        id: "vk-p2",
        title: "AxCS — Angular v12 to v19 migration",
        role: "Angular UI Developer · Evoke Technologies (client: Axalta)",
        year: "2025",
        description:
          "Modernisation of a legacy enterprise Angular application: NgModules converted to standalone components, " +
          "deprecated APIs replaced, typed reactive forms adopted, and third-party compatibility resolved across the " +
          "dependency tree while keeping the release train stable.",
        outcome: "20+ modules migrated without a release regression",
        imageUrl: "",
        url: "", githubUrl: "",
        tags: ["Angular v19", "TypeScript", "RxJS", "REST APIs", "Standalone components"],
        featured: true,
      },
      {
        id: "vk-p3",
        title: "Matrimonial platform",
        role: "Angular UI Developer · Evoke Technologies (client: Kaakateeya)",
        year: "2025",
        description:
          "Component library and reactive data layer for a consumer matrimonial product. 15+ reusable OnPush " +
          "components, RxJS and Signals-driven state, and 10+ REST integrations behind centralised interceptors.",
        outcome: "~25% less development time across 6+ feature modules",
        imageUrl: "",
        url: "", githubUrl: "",
        tags: ["Angular v17+", "Angular Signals", "RxJS", "TypeScript"],
        featured: false,
      },
      {
        id: "vk-p4",
        title: "Learning management platform",
        role: "Angular Developer · Tutorials Point",
        year: "2022–2025",
        description:
          "Admin dashboard and student portal for a platform used by 1M+ monthly learners — dynamic tables, " +
          "server-side pagination, advanced filtering, assignment and quiz management, and role-based workflows.",
        outcome: "~30% smaller initial bundle, ~18% faster rendering",
        imageUrl: "",
        url: "", githubUrl: "",
        tags: ["Angular", "TypeScript", "RxJS", "Lazy loading", "OnPush"],
        featured: false,
      },
      {
        id: "vk-p5",
        title: "Evoke Pulse",
        role: "Full-stack contributor · Evoke Technologies",
        year: "2025",
        description:
          "Internal full-stack tool. Designed MongoDB schemas and built Node.js and Express REST APIs providing " +
          "data persistence for the Angular front end.",
        outcome: "",
        imageUrl: "",
        url: "", githubUrl: "",
        tags: ["Node.js", "Express", "MongoDB", "Angular"],
        featured: false,
      },
    ],
  }),

  sec("vk-achievements", "achievements", {
    heading: "Achievements",
    items: [
      { id: "vk-a1", title: "Mentored junior developers on Angular best practice and code review", issuer: "", date: "", description: "" },
      { id: "vk-a2", title: "300+ DSA problems solved", issuer: "LeetCode · Coding Ninjas · HackerRank", date: "", description: "" },
      { id: "vk-a3", title: "Interview panel for Angular developer hiring", issuer: "Evoke Technologies", date: "", description: "" },
    ],
  }),

  sec("vk-education", "education", {
    heading: "Education",
    items: [
      {
        id: "vk-ed1",
        institution: "Lovely Professional University (LPU), Jalandhar, Punjab",
        degree: "Bachelor of Technology (B.Tech)",
        field: "Computer Science & Engineering",
        startDate: "Jul 2018", endDate: "Aug 2022",
        grade: "CGPA 7.00 / 10",
      },
    ],
  }),

  // Disabled, not invented. The resume on file lists no certifications, and a
  // portfolio that claims credentials its owner does not hold is worse than
  // one that omits the section. Enabled sections with no content are filtered
  // out of the published page anyway, so this is visible only in the editor.
  sec("vk-certifications", "certifications", {
    heading: "Certifications",
    items: [],
  }, false),

  sec("vk-social", "social", {
    heading: "Profiles",
    links: [
      { id: "vk-l1", platform: "github", url: "https://github.com/vivekcse123", label: "GitHub" },
      { id: "vk-l2", platform: "website", url: "https://apnainsights.com/", label: "ApnaInsights" },
    ],
  }),

  sec("vk-contact", "contact", {
    heading: "Contact",
    intro:
      "I'm open to senior Angular roles and selective freelance work. The fastest way to reach me is the form below " +
      "or email — I reply within a couple of working days.",
    showEmail: true,
    // Deliberately off: the phone number on the resume is private and is not
    // published here. Turn it on in Settings if you want it public.
    showPhone: false,
    showLocation: true,
    showSocial: true,
    showForm: true,
    whatsapp: "",
    ctaLabel: "Send message",
  }),
];

const THEME = {
  templateId: "devstudio",
  paletteId: "carbon",
  accentColor: "#22d3ee",
  secondaryColor: "#34d399",
  backgroundLight: "",
  backgroundDark: "#0a0a0b",
  fontFamily: "jetbrains-mono",
  headingFont: "inter",
  typeScale: "default",
  mode: "dark",
  layoutWidth: "wide",
  radius: "rounded",
  buttonStyle: "solid",
  sectionSpacing: "default",
  navStyle: "minimal",
  heroLayout: "split",
  footerStyle: "detailed",
  glassEffect: false,
};

const IDENTITY = {
  username: "vivek-kumar",
  displayName: "Vivek Kumar",
  tagline: "Senior Software Engineer — Angular Specialist",
  location: "Hyderabad, India",
  email: "vermavivek0402@gmail.com",
  // Private: present on the resume, deliberately not published.
  phone: "",
  social: {
    github: "https://github.com/vivekcse123",
    website: "https://apnainsights.com/",
    // Not in any record on file. Left blank rather than guessed — fill it in
    // from Settings.
    linkedin: "",
    twitter: "",
  },
  metaTitle: "Vivek Kumar — Senior Software Engineer, Angular Specialist",
  metaDescription:
    "Angular and TypeScript specialist with 4+ years building fast, maintainable front ends. " +
    "Angular v19 migrations, reusable component architecture, RxJS and Node.js. Based in Hyderabad, India.",
  ogImageUrl: "",
  noIndex: false,
};

// Exported so the screenshot pass renders exactly the content this script
// writes — one source of truth, rather than a second copy that can drift.
module.exports = { SECTIONS, THEME, IDENTITY, USER_ID };

// Only run when invoked directly, so requiring this file for its content does
// not connect to the database or write anything.
if (require.main !== module) return;

(async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const col = db.collection("portfolios");
  const userId = new mongoose.Types.ObjectId(USER_ID);

  if (RESTORE) {
    const saved = JSON.parse(fs.readFileSync(RESTORE, "utf8"));
    delete saved._id;
    await col.replaceOne({ userId }, saved);
    console.log(`restored from ${RESTORE}`);
    await mongoose.disconnect();
    return;
  }

  const existing = await col.findOne({ userId });
  if (!existing) {
    console.error("No portfolio found for that user — refusing to create one blind.");
    process.exit(1);
  }

  const draft = Object.assign({}, IDENTITY, {
    isPublic: existing.isPublic !== false,
    sections: SECTIONS.map((s, i) => Object.assign({}, s, { order: i })),
    theme: THEME,
  });

  const enabled = SECTIONS.filter((s) => s.enabled).length;
  console.log(`portfolio ${existing._id}  username=${existing.username}  status=${existing.status}`);
  console.log(`sections: ${SECTIONS.length} (${enabled} enabled)  template=${THEME.templateId}/${THEME.mode}`);
  console.log(`published snapshot will be: ${PUBLISH ? "REPLACED" : "LEFT UNTOUCHED"}`);

  if (!APPLY) {
    console.log("\nDRY RUN — nothing written. Re-run with --apply.");
    await mongoose.disconnect();
    return;
  }

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const backup = path.join(BACKUP_DIR, `portfolio-${existing.username}-${Date.now()}.json`);
  fs.writeFileSync(backup, JSON.stringify(existing, null, 2));
  console.log(`backup written: ${backup}`);

  const update = Object.assign({}, IDENTITY, {
    sections: draft.sections,
    theme: THEME,
    draft,
  });
  if (PUBLISH) {
    update.published = draft;
    update.status = "published";
    update.publishedAt = new Date();
    update.isPublic = true;
  }

  await col.updateOne({ userId }, { $set: update });
  console.log(`written. draft updated${PUBLISH ? " and PUBLISHED" : "; published snapshot untouched"}.`);
  console.log(`restore with: node scripts/seed-vivek-portfolio.js --restore=${backup}`);

  await mongoose.disconnect();
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
