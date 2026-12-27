#!/usr/bin/env node
/**
 * docx-check.js — download the real .docx export and report every font it
 * declares, so a font inconsistency is visible as data rather than a vibe.
 *
 * A .docx is a zip; fonts are declared in three places that can disagree:
 *   word/styles.xml   docDefaults + named styles
 *   word/document.xml per-run <w:rFonts> overrides
 *   word/fontTable.xml the declared font set
 *
 *   PDF_EMAIL=... PDF_PASSWORD=... node scripts/docx-check.js [templateId ...]
 */
const fs   = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const API = process.env.API_BASE || 'http://localhost:3000/api';
const OUT = path.join(__dirname, '..', '.ui-shots', 'docx');
const TEMPLATES = process.argv.slice(2).length ? process.argv.slice(2)
  : ['fresher', 'minimal', 'traditional', 'creative'];

/** Mirrors the shape resume.controller.js's generateDocx consumes. */
const SAMPLE = {
  name: 'Sample Resume',
  personal: {
    fullName: 'Aditi Sharma', jobTitle: 'Software Engineer',
    email: 'aditi.sharma@email.com', phone: '+91 98765 43210',
    location: 'Bengaluru, India', linkedin: 'linkedin.com/in/aditisharma',
    website: 'aditisharma.dev', github: 'github.com/aditisharma',
  },
  summary: 'Software Engineer with 4+ years building scalable web applications using Angular, Node.js and cloud infrastructure.',
  experience: [{
    role: 'Software Engineer', company: 'TechNova Solutions', location: 'Bengaluru, India',
    startDate: 'Jun 2022', endDate: '', current: true,
    bullets: ['Led the migration of a legacy AngularJS app to Angular 17.',
              'Optimized REST API response times by 60%.'],
  }],
  education: [{ degree: 'B.Tech', field: 'Computer Science & Engineering',
                institution: 'National Institute of Technology, Surat',
                startDate: 'Aug 2016', endDate: 'May 2020', description: 'GPA: 8.7/10' }],
  projects: [{ title: 'TaskFlow', techStack: 'Angular, Node.js, MongoDB',
               bullets: ['Real-time task management used by 1,200+ users.'] }],
  skills: [{ category: 'Languages', items: ['JavaScript', 'TypeScript', 'Java'] }],
  certifications: [{ name: 'AWS Certified Developer - Associate', issuer: 'Amazon Web Services', date: 'Mar 2023' }],
  achievements: ['Winner, Smart India Hackathon 2019'],
  languages: [{ name: 'English', level: 'Fluent' }, { name: 'Hindi', level: 'Native' }],
  interests: ['Open source contribution', 'Photography'],
};

async function waitForApi(ms = 120000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if ((await fetch(API.replace(/\/api$/, '') + '/ping')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 2000));
  }
  console.log('API unreachable'); process.exit(2);
}

async function login() {
  await waitForApi();
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.PDF_EMAIL, password: process.env.PDF_PASSWORD }),
  });
  const b = await res.json();
  if (!b?.success) { console.log(`login failed: ${b?.message}`); process.exit(2); }
  return b.accessToken || b.token || b.data?.accessToken;
}

/** Unzip one member to stdout without adding a dependency. */
const member = (zip, name) => {
  try { return execSync(`unzip -p ${JSON.stringify(zip)} ${JSON.stringify(name)}`, { encoding: 'utf8' }); }
  catch { return ''; }
};

const fontsIn = (xml) => {
  const out = new Map();
  for (const m of xml.matchAll(/w:(ascii|hAnsi|cs|eastAsia)="([^"]+)"/g)) {
    out.set(m[2], (out.get(m[2]) || 0) + 1);
  }
  return out;
};

(async () => {
  const token = await login();
  fs.mkdirSync(OUT, { recursive: true });
  let failures = 0;

  for (const tpl of TEMPLATES) {
    try {
      const res = await fetch(`${API}/resume/docx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ resume: SAMPLE, templateId: tpl }),
      });
      if (!res.ok) {
        const t = await res.text();
        console.log(`FAIL ${tpl}: HTTP ${res.status} ${t.slice(0, 160)}`); failures++; continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const file = path.join(OUT, `${tpl}.docx`);
      fs.writeFileSync(file, buf);

      const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
      const styles = member(file, 'word/styles.xml');
      const doc    = member(file, 'word/document.xml');
      const table  = member(file, 'word/fontTable.xml');

      const sFonts = fontsIn(styles), dFonts = fontsIn(doc);
      const declared = [...new Set([...table.matchAll(/w:name="([^"]+)"/g)].map(m => m[1]))];
      const all = new Set([...sFonts.keys(), ...dFonts.keys()]);
      const defaultFont = (styles.match(/<w:docDefaults>[\s\S]*?w:ascii="([^"]+)"/) || [])[1] || '(none)';

      const consistent = all.size <= 1;
      if (!isZip || !consistent) failures++;
      console.log(`${isZip && consistent ? 'PASS' : 'FAIL'} ${tpl}: zip=${isZip} ` +
        `docDefault=${defaultFont} distinctFonts=${all.size} [${[...all].join(', ') || 'none'}] ` +
        `styleRuns=${[...sFonts.values()].reduce((a, b) => a + b, 0)} ` +
        `bodyRuns=${[...dFonts.values()].reduce((a, b) => a + b, 0)} ` +
        `fontTable=[${declared.join(', ')}] ${(buf.length / 1024).toFixed(0)}KB`);
    } catch (e) {
      console.log(`FAIL ${tpl}: ${e.message.slice(0, 160)}`); failures++;
    }
  }
  console.log(failures ? `\n${failures} failing` : '\nall passing');
  process.exit(failures ? 1 : 0);
})();
