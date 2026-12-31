"use strict";
/**
 * The Plan & Features page must be correct for all THREE entitlement states,
 * not two. Portfolio Only is the one that breaks naive isPro logic: it is not
 * Pro, but it does hold one capability.
 *
 * Also asserts the page never advertises a limit the server does not impose
 * (conversionsPerDay and maxFileSizeMb are dead in SUBSCRIPTION_PLANS).
 */
require("dotenv").config();
const fs=require("fs"), path=require("path"), mongoose=require("mongoose"),
      jwt=require("jsonwebtoken"), puppeteer=require("puppeteer");

const OUT = process.argv[2] || path.join(__dirname,"..",".ui-shots","dashboard");
const APP = process.env.APP_BASE || "http://localhost:4200";
let pass=0, fail=0, made=[], browser=null;
const check=(l,ok,d="")=>{console.log(`${ok?"PASS":"FAIL"}  ${l}${!ok&&d?"  — "+d:""}`);ok?pass++:fail++;};

async function cleanup(){
  if(browser){await browser.close().catch(()=>{});browser=null;}
  if(!made.length)return;
  const r=await require("../src/models/User").deleteMany({_id:{$in:made}});
  console.log(`\ncleanup: ${r.deletedCount} probe users removed`);
}
process.on("SIGINT",async()=>{await cleanup();process.exit(130);});
process.on("SIGTERM",async()=>{await cleanup();process.exit(143);});

(async()=>{
  fs.mkdirSync(OUT,{recursive:true});
  await mongoose.connect(process.env.MONGO_URI||process.env.MONGODB_URI);
  const User=require("../src/models/User");
  browser=await puppeteer.launch({headless:"new",args:["--no-sandbox"],protocolTimeout:120000});

  const future=new Date(Date.now()+200*864e5);
  const CASES=[
    { key:"free", plan:"free", status:"free",
      expectLabel:/Free/, expectIncluded:0, expectLocked:5 },
    { key:"portfolio_only", plan:"portfolio_yearly", status:"active",
      expectLabel:/Portfolio Only/, expectIncluded:1, expectLocked:4 },
    { key:"pro_yearly", plan:"yearly", status:"active",
      expectLabel:/Pro Yearly/, expectIncluded:5, expectLocked:0 },
  ];

  for(const c of CASES){
    const email=`plan-${c.key}-probe@apnaconverter.local`;
    await User.deleteMany({email});
    const u=await User.create({name:"Plan "+c.key,email,password:"Probe!2345",isVerified:true,
      subscription:{plan:c.plan,status:c.status,currentPeriodEnd:c.plan==="free"?null:future}});
    made.push(u._id);
    const tok=jwt.sign({id:String(u._id)},process.env.JWT_SECRET,{expiresIn:"20m"});

    const page=await browser.newPage();
    await page.setViewport({width:1440,height:1100});
    await page.evaluateOnNewDocument((t,uu)=>{
      localStorage.setItem("ch_access_token",t);
      localStorage.setItem("ch_user",JSON.stringify(uu));
    },tok,{_id:String(u._id),id:String(u._id),name:u.name,email,role:"user",
          subscription:{plan:c.plan,status:c.status},usage:{}});

    await page.goto(`${APP}/dashboard/plan`,{waitUntil:"domcontentloaded",timeout:60000});
    await new Promise(r=>setTimeout(r,4500));
    await page.screenshot({path:path.join(OUT,`plan-${c.key}.png`),fullPage:true});
    const t=await page.evaluate(()=>document.querySelector("main").innerText);

    console.log(`\n── ${c.key} (${c.plan}) ──`);
    check(`${c.key}: names the plan correctly`, c.expectLabel.test(t), t.slice(0,120).replace(/\n/g," "));

    const inc=/Included in your plan\s*\((\d+)\)/.exec(t);
    const lok=/Not in your plan\s*\((\d+)\)/.exec(t);
    const incN=inc?+inc[1]:0, lokN=lok?+lok[1]:0;
    check(`${c.key}: ${c.expectIncluded} capabilities included`, incN===c.expectIncluded, `got ${incN}`);
    check(`${c.key}: ${c.expectLocked} capabilities locked`, lokN===c.expectLocked, `got ${lokN}`);

    if(c.key==="portfolio_only"){
      check("portfolio_only: premium PORTFOLIO templates are included",
        /Included in your plan[\s\S]*?Premium portfolio templates/.test(t));
      check("portfolio_only: premium RESUME templates stay locked",
        /Not in your plan[\s\S]*?Premium resume templates/.test(t));
      check("portfolio_only: is not described as Pro",
        !/\bPro Monthly\b|\bPro Yearly\b/.test(t));
      check("portfolio_only: says it expires, never 'renews'",
        /Expires/.test(t) && !/Renews/.test(t));
      check("portfolio_only: keeps the free AI quota (3/day), not the Pro one",
        /AI requests today[\s\S]{0,40}\/\s*3\b/.test(t));
    }
    if(c.key==="pro_yearly"){
      check("pro: nothing is locked", /Everything is unlocked/.test(t));
      check("pro: no upgrade call to action", !/See plans/.test(t));
      check("pro: shows the Pro AI quota (50/day)", /AI requests today[\s\S]{0,40}\/\s*50\b/.test(t));
      check("pro: says renews, not expires", /Renews/.test(t));
    }
    if(c.key==="free"){
      check("free: offers an upgrade route", /See plans/.test(t));
      check("free: job tracker lock explains reads still work",
        /already saved/i.test(t));
      check("free: portfolio premium names the ₹149 standalone option",
        /Portfolio Only \(₹149\/yr\)/.test(t));
    }

    // Must never advertise a limit the server does not enforce.
    check(`${c.key}: claims no per-day conversion cap`,
      !/\d+\s*conversions? (a|per) day/i.test(t) || /not capped|no cap/i.test(t));
    check(`${c.key}: claims no per-plan file-size limit`,
      !/\b\d+\s*MB\b/.test(t), (t.match(/\b\d+\s*MB\b/)||[""])[0]);
    check(`${c.key}: invents no credit system`, !/credit/i.test(t) || /no credit system/i.test(t));
    check(`${c.key}: states portfolio publishing is free`,
      /Portfolio builder and publishing/.test(t));

    const over=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
    check(`${c.key}: no horizontal overflow`, over<=1, `${over}px`);
    await page.close();
  }

  console.log(`\n${pass} passed, ${fail} failed   (screenshots: ${OUT})`);
  await cleanup();
  await mongoose.disconnect();
  process.exit(fail?1:0);
})().catch(async e=>{console.error("ERR",e);await cleanup().catch(()=>{});process.exit(1);});
