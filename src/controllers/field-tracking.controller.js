const fieldTracking = require("../services/field-tracking.service");

function send(res, data, message = "Success") {
  return res.json({ success: true, message, data });
}

function handleError(res, error) {
  if (error && error.statusCode) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
    });
  }

  if (process.env.NODE_ENV === "production") {
    console.error("Field Tracking API failed", {
      method: res.req?.method,
      path: res.req?.originalUrl,
      code: error?.code || "unknown",
    });
  } else {
    console.error("Field Tracking API error:", error?.stack || error);
  }

  if (res.headersSent) return undefined;
  return res.status(500).json({
    success: false,
    message: "An internal server error occurred.",
  });
}

function action(method, message = "Success", args = (req) => [req]) {
  return async (req, res) => {
    try {
      const result = await fieldTracking[method](...args(req, res));
      return send(res, result, message);
    } catch (error) {
      return handleError(res, error);
    }
  };
}

const getStatus = action("getStatus", "Tracking status fetched.");
const startSession = action("startSession", "Tracking started.");
const stopSession = action("stopSession", "Tracking stopped.", (req) => [req, Number(req.params.sessionId)]);
const uploadPoints = action("uploadPoints", "GPS points synchronized.");
const uploadHeartbeat = action("uploadHeartbeat", "Tracking heartbeat synchronized.");
const uploadTrackingEvents = action("uploadTrackingEvents", "Tracking events synchronized.");
const getTrackingAlerts = action("getTrackingAlerts", "Tracking alerts fetched.");
const getHistory = action("getHistory", "Tracking history fetched.");
const getDailyMapData = action("getDailyMapData", "Daily tracking data fetched.");
const getDailyMatchedRoutes = action("getDailyMatchedRoutes", "Daily road-matched routes fetched.");
const getRoute = action("getRoute", "Route fetched.", (req) => [req, Number(req.params.sessionId)]);
const getStops = action("getStops", "Stops fetched.", (req) => [req, Number(req.query.session_id)]);
const getAdminActiveStatus = action("getAdminActiveStatus", "Active tracking status fetched.", () => []);
const getAdminEmployees = action("getAdminEmployees", "Field Tracking employees fetched.", () => []);
const getAdminLive = action("getAdminLive", "Live tracking fetched.");
const getAdminLiveDashboard = action("getAdminLiveDashboard", "Live dashboard fetched.");
const getAdminHistory = action("getAdminHistory", "Tracking history fetched.");
const uploadLeadPhoto = action("uploadLeadPhoto", "Shop/site photo uploaded.", (req) => [req, req.file]);
const discardLeadPhoto = action("discardLeadPhoto", "Photo upload discarded.", (req) => [req, req.params.uploadId]);
const createLead = action("createLead", "Lead submitted.");
const getLeads = action("getLeads", "Leads fetched.");
const getLead = action("getLead", "Lead fetched.", (req) => [req, Number(req.params.leadId)]);
const updateLeadStatus = action("updateLeadStatus", "Lead status updated.", (req) => [req, Number(req.params.leadId)]);
const updateLead = action("updateLead", "Lead updated.", (req) => [req, Number(req.params.leadId)]);

async function getLeadPhoto(req, res) {
  try {
    const photo = await fieldTracking.getLeadPhoto(req, Number(req.params.leadId));
    res.type(photo.contentType);
    res.setHeader("Cache-Control", "private, no-store");
    return res.sendFile(photo.filePath, (error) => {
      if (error && !res.headersSent) handleError(res, error);
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function exportReport(req, res) {
  try {
    const csv = await fieldTracking.exportReport(req);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="field-tracking-report.csv"');
    return res.send(csv);
  } catch (error) {
    return handleError(res, error);
  }
}

module.exports = {
  handleError,
  getStatus,
  startSession,
  stopSession,
  uploadPoints,
  uploadHeartbeat,
  uploadTrackingEvents,
  getTrackingAlerts,
  getHistory,
  getDailyMapData,
  getDailyMatchedRoutes,
  getRoute,
  getStops,
  getAdminActiveStatus,
  getAdminEmployees,
  getAdminLive,
  getAdminLiveDashboard,
  getAdminHistory,
  uploadLeadPhoto,
  discardLeadPhoto,
  createLead,
  getLeads,
  getLead,
  getLeadPhoto,
  updateLeadStatus,
  updateLead,
  exportReport,
};
