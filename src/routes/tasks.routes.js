
const express = require("express");
const router = express.Router();

const {
  authorizePermission,
  authorizeAnyPermission,
} = require("../middlewares/auth.middleware");

const TaskController = require("../controllers/tasks.controller");

const taskUpload = require("../middlewares/task-upload.middleware");

// ============================================================
// TASK MANAGEMENT ROUTES
// ============================================================

// ============================================================
// DASHBOARD
// ============================================================

router.get("/dashboard", TaskController.getDashboardSummary);

// ============================================================
// MY TASKS & TEAM TASKS
// ============================================================

router.get("/my", TaskController.getMyTasks);

router.get("/team", TaskController.getTeamTasks);

// ============================================================
// CALENDAR
// ============================================================

router.get("/calendar", TaskController.getCalendarTasks);

// ============================================================
// REPORTS
// ============================================================

router.get(
    "/reports/employees",
    TaskController.getEmployeeReport
);

router.get(
    "/reports/priorities",
    TaskController.getPriorityReport
);

router.get(
    "/reports/tasks",
    TaskController.getTaskReportData
);

// ============================================================
// MY LISTS
// ============================================================

router.post("/lists", TaskController.createList);

router.get("/lists", TaskController.getLists);

router.put("/lists/:listId", TaskController.updateList);

router.delete("/lists/:listId", TaskController.deleteList);

// ============================================================
// NOTIFICATIONS
// ============================================================

router.get(
    "/notifications",
    TaskController.getNotifications
);

router.patch(
    "/notifications/read-all",
    TaskController.markAllNotificationsRead
);

router.patch(
    "/notifications/:notificationId/read",
    TaskController.markNotificationRead
);

// ============================================================
// RECURRING TASKS
// ============================================================

router.post(
    "/recurring",
    TaskController.createRecurringRule
);

router.get(
    "/recurring",
    TaskController.getRecurringRules
);

// ============================================================
// TASK CRUD
// ============================================================

router.post("/", TaskController.createTask);

router.get(
    "/employee-options",
    TaskController.getEmployeeOptions
);

router.get("/:taskId", TaskController.getTaskById);

router.put("/:taskId", TaskController.updateTask);

router.delete("/:taskId", TaskController.deleteTask);

// ============================================================
// TASK STATUS
// ============================================================

router.patch(
    "/:taskId/status",
    TaskController.updateStatus
);

// ============================================================
// EMPLOYEE ASSIGNMENT
// ============================================================

router.post(
    "/:taskId/assign",
    TaskController.assignEmployees
);

router.delete(
    "/:taskId/assignees/:employeeId",
    TaskController.removeAssignee
);

// ============================================================
// SUBTASKS / CHECKLIST
// ============================================================

router.post(
    "/:taskId/subtasks",
    TaskController.createSubtask
);

router.put(
    "/:taskId/subtasks/:subtaskId",
    TaskController.updateSubtask
);

router.delete(
    "/:taskId/subtasks/:subtaskId",
    TaskController.deleteSubtask
);

router.patch(
    "/subtasks/:subtaskId",
    TaskController.toggleSubtask
);

// ============================================================
// COMMENTS
// ============================================================

router.post(
    "/:taskId/comments",
    TaskController.addComment
);

router.get(
    "/:taskId/comments",
    TaskController.getComments
);

router.put(
    "/comments/:commentId",
    TaskController.updateComment
);

router.delete(
    "/comments/:commentId",
    TaskController.deleteComment
);

// ============================================================
// ATTACHMENTS
// ============================================================

router.post(
    "/:taskId/attachments",
    taskUpload.single("file"),
    TaskController.addAttachment
);

router.get(
    "/:taskId/attachments",
    TaskController.getAttachments
);

router.delete(
    "/attachments/:attachmentId",
    TaskController.deleteAttachment
);
// ============================================================

router.get(
    "/:taskId/attachments",
    TaskController.getAttachments
);

router.delete(
    "/attachments/:attachmentId",
    TaskController.deleteAttachment
);

// ============================================================
// ACTIVITY HISTORY
// ============================================================

router.get(
    "/:taskId/activity",
    TaskController.getActivity
);

// ============================================================
// TASK REVIEW
// ============================================================

router.post(
    "/:taskId/submit-review",
    TaskController.submitForReview
);

router.patch(
    "/reviews/:reviewId",
    TaskController.reviewTask
);

module.exports = router;
