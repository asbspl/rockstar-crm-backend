
const express = require("express");

const createAuthRoutes = require("./auth.routes");
const createDashboardRoutes = require("./dashboard.routes");
const createUserRoutes = require("./users.routes");
const createRolesRoutes = require("./roles.routes");
const createPermissionsRoutes = require("./permissions.routes");
const createAdminRegistrationRoutes = require("./admin-registration.routes");
const companiesRoutes = require("./companies.routes");
  const contractorRoutes = require("./contractors.routes");
const locationsRoutes = require("./locations.routes");
const clientsRoutes = require("./clients.routes");
const customersRoutes = require("./customers.routes");
const sitesRoutes = require("./sites.routes");
const productsRoutes = require("./products.routes");
const rateMatricesRoutes = require("./rate-matrices.routes");
const quotationRoutes = require("./quotations.routes");
const orderRoutes = require("./order.routes");
const createActivityRoutes = require("./activity.routes");
const fieldTrackingRoutes = require("./field-tracking.routes");
const tasksRoutes = require("./tasks.routes");


function createApiRoutes(config) {
  const router = express.Router();

  // Authentication and password reset
  router.use("/auth", createAuthRoutes(config));

  // User management
  router.use("/users", createUserRoutes(config));

  // Role management
  router.use("/roles", createRolesRoutes(config));

  // Permission management
  router.use("/permissions", createPermissionsRoutes(config));

  // Dashboard
  router.use("/dashboard", createDashboardRoutes(config));

  // Admin registration review
  router.use("/admin/registrations", createAdminRegistrationRoutes(config));

  router.use("/companies", companiesRoutes);

  router.use("/contractors", contractorRoutes);
  
router.use("/locations", locationsRoutes);

router.use("/clients", clientsRoutes);

router.use("/customers", customersRoutes);

router.use("/sites", sitesRoutes);

router.use("/products", productsRoutes);

router.use("/rate-matrix", rateMatricesRoutes);

router.use("/quotations", quotationRoutes);

router.use("/orders", orderRoutes);

router.use("/activity", createActivityRoutes(config));

router.use("/field-tracking", fieldTrackingRoutes);

router.use("/tasks", tasksRoutes);

  return router;
}

module.exports = createApiRoutes;
