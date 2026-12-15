/**
 * Field Tracking database model / database gateway.
 *
 * This preserves the existing PostgreSQL pool contract used by the
 * Field Tracking service (query/connect/end/...) while centralizing its
 * database dependency behind src/models.
 *
 * IMPORTANT:
 * The legacy service contains the existing SQL statements and business
 * rules. They are deliberately preserved unchanged in this compatibility
 * refactor to avoid changing GPS, sessions, stops, leads or reports.
 */
"use strict";

const pool = require("../config/db");

module.exports = pool;
