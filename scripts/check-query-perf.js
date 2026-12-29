"use strict";

/**
 * Read-only query performance probe.
 *
 * Reports, for each hot query path, the winning plan stage, whether an index
 * served it, how many documents were examined versus returned, and the
 * measured execution time. Purely diagnostic — it writes nothing.
 *
 *   node scripts/check-query-perf.js
 */

require("dotenv").config();
const mongoose = require("mongoose");

const ConversionHistory = require("../src/models/ConversionHistory");
const User = require("../src/models/User");

const line = (s = "") => console.log(s);

/** Pulls the interesting bits out of an explain() tree. */
const summarise = (explain) => {
  const exec = explain.executionStats || {};
  const stages = [];
  let node = exec.executionStages || explain.stages?.[0]?.$cursor?.executionStats?.executionStages;
  while (node) {
    stages.push(node.stage);
    node = node.inputStage || node.inputStages?.[0];
  }
  return {
    stages: stages.join(" <- ") || "(n/a)",
    returned: exec.nReturned,
    examined: exec.totalDocsExamined,
    keysExamined: exec.totalKeysExamined,
    ms: exec.executionTimeMillis,
  };
};

const report = (label, s) => {
  const scan = s.stages.includes("COLLSCAN") ? "  ** COLLSCAN **" : "";
  line(`  ${label}`);
  line(`    plan      : ${s.stages}${scan}`);
  line(`    returned  : ${s.returned}   docs examined: ${s.examined}   keys examined: ${s.keysExamined}`);
  line(`    exec time : ${s.ms} ms`);
  line();
};

const timeIt = async (fn, runs = 5) => {
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t = process.hrtime.bigint();
    await fn();
    times.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  times.sort((a, b) => a - b);
  return { median: +times[Math.floor(runs / 2)].toFixed(1), min: +times[0].toFixed(1), max: +times[runs - 1].toFixed(1) };
};

(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  line(`connected: ${mongoose.connection.name}`);
  line();

  const counts = {
    conversions: await ConversionHistory.estimatedDocumentCount(),
    users: await User.estimatedDocumentCount(),
  };
  line(`collection sizes: conversions=${counts.conversions}  users=${counts.users}`);
  line();

  line("── /api/converters/trending aggregation ──────────────────────────────");
  const since = new Date(Date.now() - 7 * 86_400_000);
  const pipeline = [
    { $match: { createdAt: { $gte: since }, status: "completed" } },
    { $group: { _id: "$tool", count: { $sum: 1 }, lastUsed: { $max: "$createdAt" } } },
    { $sort: { count: -1 } },
    { $limit: 10 },
  ];
  const aggExplain = await ConversionHistory.collection
    .aggregate(pipeline, { explain: true })
    .toArray()
    .catch((e) => ({ error: e.message }));
  const cursorStats =
    aggExplain?.[0]?.$cursor || aggExplain?.stages?.[0]?.$cursor || aggExplain?.[0] || {};
  const idxName = JSON.stringify(cursorStats?.queryPlanner?.winningPlan?.inputStage?.indexName
    || cursorStats?.queryPlanner?.winningPlan?.queryPlan?.inputStage?.indexName || "(see plan)");
  line(`  index used: ${idxName}`);
  line(`  timing: ${JSON.stringify(await timeIt(() => ConversionHistory.aggregate(pipeline)))}`);
  line();

  line("── dashboard: GET /api/history (user's recent conversions) ───────────");
  const sampleUser = await ConversionHistory.findOne({ user: { $ne: null } }).select("user").lean();
  if (sampleUser?.user) {
    const q = { user: sampleUser.user };
    const ex = await ConversionHistory.find(q).sort({ createdAt: -1 }).limit(20).explain("executionStats");
    report("find({user}).sort({createdAt:-1}).limit(20)", summarise(ex));
    const exCount = await ConversionHistory.countDocuments(q).explain?.("executionStats").catch(() => null);
    if (exCount) report("countDocuments({user})", summarise(exCount));
    line(`  timing find : ${JSON.stringify(await timeIt(() => ConversionHistory.find(q).sort({ createdAt: -1 }).limit(20).lean()))}`);
    line(`  timing count: ${JSON.stringify(await timeIt(() => ConversionHistory.countDocuments(q)))}`);
  } else {
    line("  (no conversion documents to sample)");
  }
  line();

  line("── auth: User.findById (every authenticated request) ─────────────────");
  const sampleUserDoc = await User.findOne().select("_id").lean();
  if (sampleUserDoc) {
    const ex = await User.find({ _id: sampleUserDoc._id }).explain("executionStats");
    report("findById", summarise(ex));
    line(`  timing: ${JSON.stringify(await timeIt(() => User.findById(sampleUserDoc._id).select("-password -refreshTokens").lean()))}`);
  }
  line();

  line("── declared indexes ──────────────────────────────────────────────────");
  for (const [name, model] of Object.entries({ ConversionHistory, User })) {
    const idx = await model.collection.indexes();
    line(`  ${name}: ${idx.map((i) => i.name).join(", ")}`);
  }

  await mongoose.disconnect();
})().catch((err) => {
  console.error("FAILED:", err.message);
  process.exit(1);
});
