const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { authorizePermission, authorizeAnyPermission } = require("../middlewares/auth.middleware");
const controller = require("../controllers/field-tracking.controller");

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
    return cb(null, true);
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

router.get("/status",
  authorizeAnyPermission(["live_tracking.view", "live_tracking.view_all", "live_tracking.start"]),
  controller.getStatus
);

router.post("/sessions/start",
  authorizePermission("live_tracking.start"),
  controller.startSession
);

router.post("/sessions/:sessionId/stop",
  authorizePermission("live_tracking.stop"),
  controller.stopSession
);

router.post("/points",
  authorizePermission("live_tracking.start"),
  controller.uploadPoints
);

router.post("/heartbeat",
  authorizePermission("live_tracking.start"),
  controller.uploadHeartbeat
);

router.post("/events",
  authorizePermission("live_tracking.start"),
  controller.uploadTrackingEvents
);

router.get("/alerts",
  authorizePermission("live_tracking.view_all"),
  controller.getTrackingAlerts
);

router.get("/history",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view"]),
  controller.getHistory
);

router.get("/daily-map",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view", "live_tracking.view_all"]),
  controller.getDailyMapData
);

router.get("/daily-map/matched-routes",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view", "live_tracking.view_all"]),
  controller.getDailyMatchedRoutes
);

router.get("/routes/:sessionId",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view", "live_tracking.view_all"]),
  controller.getRoute
);

router.get("/stops",
  authorizeAnyPermission(["live_tracking.history", "live_tracking.view", "live_tracking.view_all"]),
  controller.getStops
);

router.get("/admin/active-status",
  authorizePermission("live_tracking.view_all"),
  controller.getAdminActiveStatus
);

router.get("/admin/employees",
  authorizePermission("live_tracking.view_all"),
  controller.getAdminEmployees
);

router.get("/admin/live",
  authorizePermission("live_tracking.view_all"),
  controller.getAdminLive
);

router.get("/admin/live-dashboard",
  authorizePermission("live_tracking.view_all"),
  controller.getAdminLiveDashboard
);

router.get("/admin/history",
  authorizePermission("live_tracking.view_all"),
  controller.getAdminHistory
);

router.post("/leads/photo",
  authorizeAnyPermission(["live_tracking.leads.view", "live_tracking.start"]),
  handlePhotoUpload,
  controller.uploadLeadPhoto
);

router.delete("/leads/photo/:uploadId",
  authorizeAnyPermission(["live_tracking.leads.view", "live_tracking.start"]),
  controller.discardLeadPhoto
);

router.post("/leads",
  authorizeAnyPermission(["live_tracking.leads.view", "live_tracking.start"]),
  controller.createLead
);

router.get("/leads",
  authorizePermission("live_tracking.leads.view"),
  controller.getLeads
);

router.get("/leads/:leadId",
  authorizePermission("live_tracking.leads.view"),
  controller.getLead
);

router.get("/leads/:leadId/photo",
  authorizeAnyPermission(["live_tracking.leads.view", "live_tracking.start"]),
  controller.getLeadPhoto
);

router.patch("/leads/:leadId/status",
  authorizePermission("live_tracking.leads.view"),
  controller.updateLeadStatus
);

router.patch("/leads/:leadId",
  authorizePermission("live_tracking.leads.view"),
  controller.updateLead
);

router.get("/reports/export.csv",
  authorizePermission("live_tracking.reports.export"),
  controller.exportReport
);

module.exports = router;
