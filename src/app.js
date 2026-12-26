const express = require("express");
const path = require("path");
const cors = require("cors");
const helmet = require("helmet");
const { getConfig } = require("./config/env");
const config = getConfig();
const pool = require("./config/db");
const fieldTrackingService = require("./services/field-tracking.service");
const dailyTaskReviewService = require("./services/daily-task-review.service");
const createApiRoutes = require("./routes");
const ApiResponse = require("./utils/ApiResponse");
const notFoundMiddleware = require("./middlewares/not-found.middleware");
const errorMiddleware = require("./middlewares/error.middleware");
const cookieParser = require("cookie-parser");
const createAuthMiddleware = require("./middlewares/auth.middleware");
const { auditContextMiddleware } = require("./services/audit-context");
const userModel = require("./models/user.model");

const app = express();
app.use(cookieParser());

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(
  cors({
    origin: (origin, callback) => {
      if (
        !origin ||
        config.corsOrigins.includes(origin.replace(/\/+$/, ""))
      ) {
        return callback(null, true);
      }

      return callback(new Error("Origin not allowed by CORS policy"));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "1mb" }));

app.use(express.urlencoded({ extended: false, limit: "1mb" }));

const authenticateApiRequest = createAuthMiddleware(config);
const routesWithOwnAuthentication = [
  "/auth",
  "/users",
  "/roles",
  "/permissions",
  "/dashboard",
  "/activity",
  "/admin/registrations",
];


// Public database health check
app.get("/api/health/db", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json(
      new ApiResponse("Database connection is healthy", {
        status: "ok",
      })
    );
  } catch (error) {
    res.status(500).json(
      new ApiResponse("Database connection failed", {
        status: "error",
      })
    );
  }
});

app.use("/api", auditContextMiddleware, (req, res, next) => {
  if (
    routesWithOwnAuthentication.some(
      (route) => req.path === route || req.path.startsWith(`${route}/`)
    )
  ) {
    return next();
  }
  return authenticateApiRequest(req, res, next);
});

app.use(
  "/uploads/field-tracking",
  (_req, res) => res.sendStatus(404)
);

app.use(
  "/uploads",
  express.static(path.join(__dirname, "../uploads"))
);


// app.use(
//   "/uploads",
//   express.static(path.join(process.cwd(), "uploads"))
// );

app.get("/", (req, res) => {
  res.json(new ApiResponse("Rockstar CRM API is running", {}));
});

// app.get("/api/health/db", async (req, res) => {
//   await pool.query("SELECT 1");
//   res.json(new ApiResponse("Database connection is healthy", { status: "ok" }));
// });

const employeesRoutes = require("./routes/employees.routes");
const driversRoutes = require("./routes/drivers.routes");

// After app is created:
// app.use("/uploads", express.static("uploads"));
app.use("/api/employees", employeesRoutes);
app.use("/api/drivers", driversRoutes);
app.use("/google-maps", require("./routes/google-maps.routes"));

app.use("/api", createApiRoutes(config));
app.use(notFoundMiddleware);
app.use(errorMiddleware);



async function start() {
  await pool.query("SELECT 1");
  const stopExpiryCleanup = await fieldTrackingService.startSessionExpiryJob();
  const stopHeartbeatMonitor = fieldTrackingService.startTrackingHeartbeatJob();
  await userModel.ensureRequiredPermissions();
  const stopDailyTaskReview =
  dailyTaskReviewService.startDailyTaskReviewJob();
  const server = app.listen(config.port, () => {
  });

  const shutdown = () => {
    stopExpiryCleanup();
    stopHeartbeatMonitor();
    server.close(async () => {
      stopDailyTaskReview();
      await pool.end();
      process.exitCode = 0;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return server;
}

if (require.main === module) {
  start().catch(async (error) => {
    console.error("Application startup failed: PostgreSQL connectivity check did not pass", {
      code: error.code || "unknown",
    });
    await pool.end();
    process.exitCode = 1;
  });
}

module.exports = app;