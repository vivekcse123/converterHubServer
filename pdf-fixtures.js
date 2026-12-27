"use strict";
/**
 * Resume fixtures for the PDF export regression harness (`pdf-regression.js`).
 * Three content profiles exercise the pagination paths that matter:
 *   short — fits comfortably on one page
 *   long  — spills across 3+ pages (interior-page margins, break atoms)
 *   photo — same as short but carries a photo for sidebar/photo templates
 */

const PHOTO =
  // 1x1 transparent PNG scaled by CSS — enough to prove the <img> renders.
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const LOREM =
  "Led cross-functional delivery of a high-traffic platform migration, cutting p95 latency " +
  "by 38% and halving infrastructure spend while keeping a 99.98% uptime SLA through the cutover.";

function exp(i, bullets) {
  return {
    id: `exp-${i}`,
    company: `Northwind Technologies ${i}`,
    role: `Senior Platform Engineer ${i}`,
    location: "Bengaluru, India",
    startDate: `Jan 20${10 + i}`,
    endDate: i === 1 ? "Present" : `Dec 20${11 + i}`,
    current: i === 1,
    bullets,
  };
}

function makeResume(templateId, profile = "short", design = {}) {
  const long = profile === "long";
  const bullets = long
    ? [LOREM, LOREM, LOREM, LOREM]
    : ["Shipped the billing rewrite that now processes ₹40Cr/yr.", "Mentored 6 engineers across two squads."];

  return {
    id: "fixture-" + profile,
    name: "Fixture " + profile,
    templateId,
    personal: {
      fullName: "Aparna Raghunathan-Venkateswaran",
      jobTitle: "Senior Platform Engineer & Reliability Lead",
      email: "aparna.raghunathan@example.com",
      phone: "+91 98765 43210",
      location: "Bengaluru, Karnataka, India",
      linkedin: "linkedin.com/in/aparna-raghunathan",
      portfolio: "aparna.dev",
      github: "github.com/aparna-rv",
      photoUrl: profile === "photo" ? PHOTO : "",
    },
    summary: long ? LOREM + " " + LOREM : "Platform engineer with 9 years building payment and identity systems at scale.",
    experience: long ? [exp(1, bullets), exp(2, bullets), exp(3, bullets), exp(4, bullets), exp(5, bullets)] : [exp(1, bullets), exp(2, bullets)],
    education: [
      { id: "edu-1", institution: "Indian Institute of Technology, Madras", degree: "B.Tech", field: "Computer Science & Engineering",
        startDate: "Jul 2012", endDate: "May 2016", current: false, gpa: "8.9/10",
        description: long ? "Thesis on distributed consensus under partial synchrony; teaching assistant for Operating Systems." : "" },
    ],
    projects: long
      ? [
          { id: "p1", name: "Ledger-Core", link: "github.com/aparna-rv/ledger-core", techStack: "Rust, Postgres, Kafka", bullets: [LOREM, LOREM] },
          { id: "p2", name: "Edge Router", link: "github.com/aparna-rv/edge", techStack: "Go, Envoy, eBPF", bullets: [LOREM] },
        ]
      : [{ id: "p1", name: "Ledger-Core", link: "github.com/aparna-rv/ledger-core", techStack: "Rust, Postgres, Kafka", bullets: ["Double-entry ledger handling 12k TPS."] }],
    skills: [
      { id: "s1", category: "Languages", items: ["TypeScript", "Go", "Rust", "Python", "SQL"] },
      { id: "s2", category: "Infrastructure", items: ["Kubernetes", "Terraform", "AWS", "Kafka", "Postgres"] },
      { id: "s3", category: "Practices", items: ["SRE", "Incident Command", "Design Review"] },
    ],
    certifications: [
      { id: "c1", name: "AWS Certified Solutions Architect – Professional", issuer: "Amazon Web Services", date: "2023", link: "" },
      { id: "c2", name: "Certified Kubernetes Administrator", issuer: "CNCF", date: "2022", link: "" },
    ],
    achievements: long
      ? ["Cut cloud spend by ₹3.2Cr/yr via right-sizing programme.", "Patent pending on adaptive rate limiting.", "Speaker, KubeCon India 2024."]
      : ["Cut cloud spend by ₹3.2Cr/yr via right-sizing programme."],
    languages: [
      { id: "l1", name: "English", proficiency: "Native" },
      { id: "l2", name: "Tamil", proficiency: "Native" },
      { id: "l3", name: "Hindi", proficiency: "Conversational" },
    ],
    interests: ["Long-distance cycling", "Carnatic percussion", "Open-source infrastructure"],
    customSections: [],
    sectionOrder: ["summary", "experience", "education", "projects", "skills", "certifications", "achievements", "languages", "interests"],
    sectionVisibility: {},
    design: {
      accentColor: "#1e293b", fontFamily: "inter", fontSize: "medium", baseFontPt: 10.5,
      lineHeight: "standard", paperSize: "a4", showPhoto: true, ...design,
    },
    updatedAt: Date.now(),
  };
}

module.exports = { makeResume };
