"use strict";
/**
 * Two things the happy-path E2E cannot show:
 *   1. what a BRAND NEW account sees (every section must be an honest empty
 *      state, never a placeholder or demo series);
 *   2. that the new pages are legible in dark mode.
 *
 * theme.service reads localStorage before prefers-color-scheme, so the theme
 * is seeded explicitly — otherwise one browser profile measures light twice.
 */
require("dotenv").config();
const fs=require("fs"), path=require("path"), mongoose=require("mongoose"),
      jwt=require("jsonwebtoken"), puppeteer=require("puppeteer");

const OUT = process.argv[2] || path.join(__dirname,"..",".ui-shots","dashboard");
const APP = process.env.APP_BASE || "http://localhost:4200";
let pass=0, fail=0, probeId=null, browser=null;
const check=(l,ok,d="")=>{console.log(`${ok?"PASS":"FAIL"}  ${l}${!ok&&d?"  — "+d:""}`);ok?pass++:fail++;};

async function cleanup(){
  if(browser){await browser.close().catch(()=>{});browser=null;}
  if(!probeId)return;
  const r=await require("../src/models/User").deleteOne({_id:probeId});
  console.log(`\ncleanup: user=${r.deletedCount}`);
}
process.on("SIGINT",async()=>{await cleanup();process.exit(130);});
process.on("SIGTERM",async()=>{await cleanup();process.exit(143);});

(async()=>{
  fs.mkdirSync(OUT,{recursive:true});
  await mongoose.connect(process.env.MONGO_URI||process.env.MONGODB_URI);
  const User=require("../src/models/User");
  const EMAIL="dash-empty-probe@apnaconverter.local";
  await User.deleteMany({email:EMAIL});
  // Deliberately NO history, NO downloads, NO portfolio, NO messages.
  const u=await User.create({name:"Fresh Account",email:EMAIL,password:"Probe!2345",isVerified:true});
  probeId=u._id;
  const tok=jwt.sign({id:String(u._id)},process.env.JWT_SECRET,{expiresIn:"20m"});
  const su={_id:String(u._id),id:String(u._id),name:u.name,email:EMAIL,role:"user",
            subscription:{plan:"free",status:"inactive"},usage:{}};

  browser=await puppeteer.launch({headless:"new",args:["--no-sandbox"],protocolTimeout:120000});

  for(const theme of ["light","dark"]){
    const page=await browser.newPage();
    await page.setViewport({width:1440,height:1000});
    await page.evaluateOnNewDocument((t,uu,th)=>{
      localStorage.setItem("ch_access_token",t);
      localStorage.setItem("ch_user",JSON.stringify(uu));
      localStorage.setItem("rb_resumes_v1","[]");      // genuinely no resumes
      localStorage.setItem("ch_theme",th);
      localStorage.setItem("theme",th);
    },tok,su,theme);

    for(const [route,name] of [["/dashboard","overview"],["/dashboard/documents","documents"],
                               ["/dashboard/inbox","inbox"],["/dashboard/analytics","analytics"],
                               ["/dashboard/resumes","resumes"]]){
      await page.goto(`${APP}${route}`,{waitUntil:"domcontentloaded",timeout:60000});
      await new Promise(r=>setTimeout(r,4500));   // stats/messages must land before asserting
      await page.screenshot({path:path.join(OUT,`empty-${theme}-${name}.png`),fullPage:true});

      if(theme==="light"){
        const t=await page.evaluate(()=>document.body.innerText);
        if(name==="documents") check("fresh account: Documents shows an empty state",/No documents yet/i.test(t));
        if(name==="inbox")     check("fresh account: Inbox shows an empty state",/No enquiries yet/i.test(t));
        if(name==="analytics") check("fresh account: Analytics refuses to draw a demo chart",/No activity to chart/i.test(t));
        // ResumeStoreService auto-creates one starter resume for a signed-in
        // user (the builder needs an active document), so this page correctly
        // shows that single card rather than an empty state. Assert what is
        // actually true: a usable list, and no invented extras.
        if(name==="resumes")   check("fresh account: Resumes shows the starter resume, not fake ones",
                                     /New resume/i.test(t) && !/Senior Engineer|Design Lead/i.test(t));
        if(name==="overview"){
          check("fresh account: overview shows real zeros, not placeholders",/\b0\b/.test(t));
          check("fresh account: overview invents no credits",!/credit/i.test(t));
        }
        // No section may claim data it does not have.
        check(`fresh account: ${name} contains no sample/demo wording`,
          !/lorem|sample data|demo data|example\.com/i.test(t));
      }
    }

    if(theme==="dark"){
      // Contrast sanity: body text must not be dark-on-dark.
      const lum=await page.evaluate(()=>{
        const px=s=>{const m=s.match(/\d+/g);return m?(0.2126*+m[0]+0.7152*+m[1]+0.0722*+m[2])/255:null;};
        const b=getComputedStyle(document.body);
        const el=document.querySelector("main h1")||document.querySelector("main");
        return {bg:px(b.backgroundColor),fg:px(getComputedStyle(el).color)};
      });
      check("dark mode: background is actually dark",lum.bg!==null&&lum.bg<0.35,JSON.stringify(lum));
      check("dark mode: heading text contrasts against it",
        lum.fg!==null&&Math.abs(lum.fg-lum.bg)>0.35,JSON.stringify(lum));
    }
    await page.close();
  }

  console.log(`\n${pass} passed, ${fail} failed   (screenshots: ${OUT})`);
  await cleanup();
  await mongoose.disconnect();
  process.exit(fail?1:0);
})().catch(async e=>{console.error("ERR",e);await cleanup().catch(()=>{});process.exit(1);});
