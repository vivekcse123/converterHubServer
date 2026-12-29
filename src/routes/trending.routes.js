"use strict";
const express = require("express");
const router = express.Router();
const { getTrendingConverters } = require("../controllers/admin.controller");
const { cacheResponse } = require("../middleware/cache.middleware");

// GET /api/converters/trending — public, no auth required.
//
// Identical for every caller and backed by a full aggregation over the last
// N days of ConversionHistory (~290 ms of server time measured against
// production). Trending counts are a popularity ranking, so a few minutes of
// staleness is invisible to users while removing the aggregation from the
// request path entirely. Keyed on the two query params that change the result.
router.get(
  "/trending",
  cacheResponse(300, (req) => `trending:limit=${req.query.limit || 10}:days=${req.query.days || 7}`),
  getTrendingConverters,
);

module.exports = router;
