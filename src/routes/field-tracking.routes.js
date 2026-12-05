const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { authorizePermission, authorizeAnyPermission } = require("../middlewares/auth.middleware");
const fieldTracking = require("../services/field-tracking.service");

const router = express.Router();
const uploadDir = path.join(process.cwd(), "uploads", "field-tracking-private");
fs.mkdirSync(uploadDir, { recursive: true });
const imageExtensions = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${imageExtensions[file.mimetype] || ".upload"}`),
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      const error = new Error("Only JPG, PNG, or WEBP shop/site photos are allowed.");
      error.statusCode = 415;
      return cb(error);
    }
    cb(null, true);
  },
});

function handlePhotoUpload(req, res, next) {
  upload.single("shop_photo")(req, res, (error) => {
    if (!error) return next();

    console.error("[Field Tracking photo upload] Multipart middleware failed:", error);
    const statusCode = error.code === "LIMIT_FILE_SIZE"
      ? 413
      : error.statusCode || (error instanceof multer.MulterError ? 400 : 500);
    const message = statusCode >= 500
      ? "The photo could not be saved. Please retry; backend logs contain diagnostic details."
      : error.message;
    return res.status(statusCode).json({ success: false, message });
  });
}

function send(res, data, message = "Success") {
  res.json({ success: true, message, data });
}

function handleError(res, error) {
  if (error.statusCode) {
    return res.status(error.statusCode).json({ success: false, message: error.message });
  }
  if (process.env.NODE_ENV === "production") {
    console.error("Field Tracking API failed", {
      method: res.req?.method,
      path: res.req?.originalUrl,
      code: error.code || "unknown",
    });
  } else {
    console.error("Field Tracking API error:", error.stack || error);
  }
  return res.status(500).json({ success: false, message: "An internal server error occurred." });
}

router.get("/status",
  authorizeAnyPermission(["live_tracking.view", "live_tracking.view_all", "live_tracking.start"]),
  async (req, res) => {
    try { send(res, await fieldTracking.getStatus(req), "Tracking status fetched."); }
    catch (error) { handleError(res, error); }
  });

router.post("/sessions/start",
  authorizePermission("live_tracking.start"),
  async (req, res) => {
    try { send(res, await fieldTracking.startSession(req), "Tracking started."); }
    catch (error) { handleError(res, error); }
  });

router.post("/sessions/:sessionId/stop",
  authorizePermission("live_tracking.stop"),
  async (req, res) => {
    try { send(res, await fieldTracking.stopSession(req, Number(req.params.sessionId)), "Tracking stopped."); }
    catch (error) { handleError(res, error); }
  });

router.post("/points",
  authorizePermission("live_tracking.start"),
  async (req, res) => {
  try { send(res, await fieldTracking.uploadPoints(req), "GPS points synchronized."); }
  catch (error) { handleError(res, error); }
});

router.get("/history",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view"]),
  async (req, res) => {
    try { send(res, await fieldTracking.getHistory(req), "Tracking history fetched."); }
    catch (error) { handleError(res, error); }
  });

router.get("/daily-map",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view", "live_tracking.view_all"]),
  async (req, res) => {
    try { send(res, await fieldTracking.getDailyMapData(req), "Daily tracking data fetched."); }
    catch (error) { handleError(res, error); }
  });

  router.get("/daily-map/matched-routes",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view", "live_tracking.view_all"]),
  async (req, res) => {
    try {
      send(
        res,
        await fieldTracking.getDailyMatchedRoutes(req),
        "Daily road-matched routes fetched."
      );
    } catch (error) {
      handleError(res, error);
    }
  });

router.get("/routes/:sessionId",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view", "live_tracking.view_all"]),
  async (req, res) => {
    try { send(res, await fieldTracking.getRoute(req, Number(req.params.sessionId)), "Route fetched."); }
    catch (error) { handleError(res, error); }
  });

router.get("/stops",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view", "live_tracking.view_all"]),
  async (req, res) => {
    try { send(res, await fieldTracking.getStops(req, Number(req.query.session_id)), "Stops fetched."); }
    catch (error) { handleError(res, error); }
  });

router.get("/admin/active-status",
  authorizePermission("live_tracking.view_all"),
  async (req, res) => {
    try {
      send(
        res,
        await fieldTracking.getAdminActiveStatus(),
        "Active tracking status fetched."
      );
    } catch (error) {
      handleError(res, error);
    }
  });

router.get("/admin/employees",
  authorizePermission("live_tracking.view_all"),
  async (_req, res) => {
    try { send(res, await fieldTracking.getAdminEmployees(), "Field Tracking employees fetched."); }
    catch (error) { handleError(res, error); }
  });

router.get("/admin/live",
  authorizePermission("live_tracking.view_all"),
  async (req, res) => {
    try { send(res, await fieldTracking.getAdminLive(req), "Live tracking fetched."); }
    catch (error) { handleError(res, error); }
  });

router.get("/admin/live-dashboard",
  authorizePermission("live_tracking.view_all"),
  async (req, res) => {
    try { send(res, await fieldTracking.getAdminLiveDashboard(req), "Live dashboard fetched."); }
    catch (error) { handleError(res, error); }
  });

  

router.get("/admin/history",
  authorizePermission("live_tracking.view_all"),
  async (req, res) => {
    try { send(res, await fieldTracking.getAdminHistory(req), "Tracking history fetched."); }
    catch (error) { handleError(res, error); }
  });

router.post("/leads/photo",
  authorizeAnyPermission(["live_tracking.leads.view", "live_tracking.start"]),
  handlePhotoUpload,
  async (req, res) => {
    try { send(res, await fieldTracking.uploadLeadPhoto(req, req.file), "Shop/site photo uploaded."); }
    catch (error) { handleError(res, error); }
  });

router.delete("/leads/photo/:uploadId",
  authorizeAnyPermission(["live_tracking.leads.view", "live_tracking.start"]),
  async (req, res) => {
    try { send(res, await fieldTracking.discardLeadPhoto(req, req.params.uploadId), "Photo upload discarded."); }
    catch (error) { handleError(res, error); }
  });

router.post("/leads",
  authorizeAnyPermission(["live_tracking.leads.view", "live_tracking.start"]),
  async (req, res) => {
    try { send(res, await fieldTracking.createLead(req), "Lead submitted."); }
    catch (error) { handleError(res, error); }
  });

router.get("/leads",
  authorizePermission("live_tracking.leads.view"),
  async (req, res) => {
    try { send(res, await fieldTracking.getLeads(req), "Leads fetched."); }
    catch (error) { handleError(res, error); }
  });

router.get("/leads/:leadId",
  authorizePermission("live_tracking.leads.view"),
  async (req, res) => {
    try { send(res, await fieldTracking.getLead(req, Number(req.params.leadId)), "Lead fetched."); }
    catch (error) { handleError(res, error); }
  });

router.get("/leads/:leadId/photo",
  authorizeAnyPermission(["live_tracking.leads.view", "live_tracking.start"]),
  async (req, res) => {
    try {
      const photo = await fieldTracking.getLeadPhoto(req, Number(req.params.leadId));
      res.type(photo.contentType);
      res.setHeader("Cache-Control", "private, no-store");
      res.sendFile(photo.filePath, (error) => {
        if (error && !res.headersSent) handleError(res, error);
      });
    } catch (error) { handleError(res, error); }
  });

router.patch("/leads/:leadId/status",
  authorizePermission("live_tracking.leads.view"),
  async (req, res) => {
    try { send(res, await fieldTracking.updateLeadStatus(req, Number(req.params.leadId)), "Lead status updated."); }
    catch (error) { handleError(res, error); }
  });

router.patch("/leads/:leadId",
  authorizePermission("live_tracking.leads.view"),
  async (req, res) => {
    try { send(res, await fieldTracking.updateLead(req, Number(req.params.leadId)), "Lead updated."); }
    catch (error) { handleError(res, error); }
  });

router.get("/reports/export.csv",
  authorizePermission("live_tracking.reports.export"),
  async (req, res) => {
    try {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="field-tracking-report.csv"');
      res.send(await fieldTracking.exportReport(req));
    } catch (error) { handleError(res, error); }
  });

module.exports = router;
