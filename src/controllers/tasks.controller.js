
const TaskService = require("../services/tasks.service");

// ============================================================
// TASK CONTROLLER
// Rockstar CRM - Task Management
// ============================================================

const TaskController = {

        handle: (...args) => TaskController._handle(...args),

    async _handle(res, callback, successMessage = "Success", statusCode = 200) {
        try {
            const data = await callback();

            return res.status(statusCode).json({
                success: true,
                message: successMessage,
                data,
            });
        } catch (error) {
            console.error("Task Controller Error:", error);

            const message = error.message || "Something went wrong.";

            const status = message.includes("not found")
                ? 404
                : message.includes("not authorized") ||
                  message.includes("permission")
                    ? 403
                    : 400;

            return res.status(status).json({
                success: false,
                message,
            });
        }
    },

    // ========================================================
    // COMMON RESPONSE HANDLERS
    // ========================================================

async handle(res, callback, successMessage = "Success", statusCode = 200) {
    try {
        const data = await callback();

        return res.status(statusCode).json({
            success: true,
            message: successMessage,
            data,
        });
    } catch (error) {
        console.error("Task Controller Error:", error);

        const message = error.message || "Something went wrong.";

        const status = message.includes("not found")
            ? 404
            : message.includes("not authorized") ||
              message.includes("permission")
                ? 403
                : 400;

        return res.status(status).json({
            success: false,
            message,
        });
    }
},

    getActor(req) {
        if (!req.auth) {
            throw new Error("Authentication required.");
        }

        return {
            ...req.auth,
            userId: req.auth.userId || req.auth.user?.id,
            user: req.auth.user,
            roles: req.auth.roles || [],
            permissions: req.auth.permissions || [],
            employeeId:
                req.auth.employeeId ||
                req.auth.user?.employee_id ||
                req.auth.user?.employeeId,
        };
    },

    getPagination(req) {
        return {
            limit: Math.min(
                Math.max(Number(req.query.limit) || 50, 1),
                200
            ),
            offset: Math.max(
                Number(req.query.offset) || 0,
                0
            ),
        };
    },

    getTaskFilters(req) {
        return {
            ...TaskController.getPagination(req),
            status: req.query.status || undefined,
            priority: req.query.priority || undefined,
            visibility: req.query.visibility || undefined,
            listId: req.query.list_id || undefined,
            employeeId: req.query.employee_id || undefined,
            relatedType: req.query.related_type || undefined,
            relatedId: req.query.related_id || undefined,
            search: req.query.search || undefined,
            startDate: req.query.start_date || undefined,
            endDate: req.query.end_date || undefined,
            overdue: req.query.overdue || undefined,
        };
    },

    // ========================================================
    // 1. CREATE TASK
    // POST /api/tasks
    // ========================================================

    createTask(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.createTask(
                req.body,
                TaskController.getActor(req)
            ),
            "Task created successfully.",
            201
        );
    },

    // ========================================================
    // 2. GET MY TASKS
    // GET /api/tasks/my
    // ========================================================

    getMyTasks(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getMyTasks(
                TaskController.getTaskFilters(req),
                TaskController.getActor(req)
            ),
            "My tasks fetched successfully."
        );
    },

    // ========================================================
    // 3. GET TEAM TASKS
    // GET /api/tasks/team
    // ========================================================

    getTeamTasks(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getTeamTasks(
                TaskController.getTaskFilters(req),
                TaskController.getActor(req)
            ),
            "Team tasks fetched successfully."
        );
    },

    // ========================================================
    // 4. GET TASK BY ID
    // GET /api/tasks/:taskId
    // ========================================================

    getEmployeeOptions(req, res) {
    return TaskController.handle(
        res,
        () => TaskService.getEmployeeOptions(
            TaskController.getActor(req)
        ),
        "Employee options fetched successfully."
    );
},

    getTaskById(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getTaskById(
                req.params.taskId,
                TaskController.getActor(req)
            ),
            "Task details fetched successfully."
        );
    },

    // ========================================================
    // 5. UPDATE TASK
    // PUT /api/tasks/:taskId
    // ========================================================

    updateTask(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.updateTask(
                req.params.taskId,
                req.body,
                TaskController.getActor(req)
            ),
            "Task updated successfully."
        );
    },

    // ========================================================
    // 6. DELETE TASK
    // DELETE /api/tasks/:taskId
    // ========================================================

    deleteTask(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.deleteTask(
                req.params.taskId,
                TaskController.getActor(req)
            ),
            "Task deleted successfully."
        );
    },

    // ========================================================
    // 7. UPDATE TASK STATUS
    // PATCH /api/tasks/:taskId/status
    // ========================================================

    updateStatus(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.updateStatus(
                req.params.taskId,
                req.body.status,
                req.body.remarks ?? req.body.completion_remarks,
                TaskController.getActor(req)
            ),
            "Task status updated successfully."
        );
    },

    // ========================================================
    // 8. ASSIGN EMPLOYEES
    // POST /api/tasks/:taskId/assign
    // ========================================================

    assignEmployees(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.assignEmployees(
                req.params.taskId,
                req.body.employee_ids,
                TaskController.getActor(req)
            ),
            "Employees assigned successfully."
        );
    },

    // ========================================================
    // 9. REMOVE ASSIGNEE
    // DELETE /api/tasks/:taskId/assignees/:employeeId
    // ========================================================

    removeAssignee(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.removeAssignee(
                req.params.taskId,
                req.params.employeeId,
                TaskController.getActor(req)
            ),
            "Employee removed successfully."
        );
    },

    // ========================================================
    // 10. CREATE SUBTASK
    // POST /api/tasks/:taskId/subtasks
    // ========================================================

    createSubtask(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.createSubtask(
                req.params.taskId,
                req.body,
                TaskController.getActor(req)
            ),
            "Subtask created successfully.",
            201
        );
    },

    // ========================================================
    // 11. TOGGLE SUBTASK
    // PATCH /api/tasks/subtasks/:subtaskId
    // ========================================================

    toggleSubtask(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.toggleSubtask(
                req.params.subtaskId,
                req.body.is_completed,
                TaskController.getActor(req)
            ),
            "Subtask updated successfully."
        );
    },

    // ========================================================
    // 12. CREATE LIST
    // POST /api/tasks/lists
    // ========================================================

        // ========================================================
    // UPDATE SUBTASK
    // PUT /api/tasks/:taskId/subtasks/:subtaskId
    // ========================================================

    updateSubtask(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.updateSubtask(
                req.params.subtaskId,
                req.body,
                TaskController.getActor(req)
            ),
            "Subtask updated successfully."
        );
    },

    // ========================================================
    // DELETE SUBTASK
    // DELETE /api/tasks/:taskId/subtasks/:subtaskId
    // ========================================================

    deleteSubtask(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.deleteSubtask(
                req.params.subtaskId,
                TaskController.getActor(req)
            ),
            "Subtask deleted successfully."
        );
    },

    createList(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.createList(
                req.body,
                TaskController.getActor(req)
            ),
            "Task list created successfully.",
            201
        );
    },

    // ========================================================
    // 13. GET LISTS
    // GET /api/tasks/lists
    // ========================================================

    getLists(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getLists(
                TaskController.getActor(req)
            ),
            "Task lists fetched successfully."
        );
    },

    // ========================================================
    // 14. UPDATE LIST
    // PUT /api/tasks/lists/:listId
    // ========================================================

    updateList(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.updateList(
                req.params.listId,
                req.body,
                TaskController.getActor(req)
            ),
            "Task list updated successfully."
        );
    },

    // ========================================================
    // 15. DELETE LIST
    // DELETE /api/tasks/lists/:listId
    // ========================================================

    deleteList(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.deleteList(
                req.params.listId,
                TaskController.getActor(req)
            ),
            "Task list deleted successfully."
        );
    },

    // ========================================================
    // 16. ADD COMMENT
    // POST /api/tasks/:taskId/comments
    // ========================================================

    addComment(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.addComment(
                req.params.taskId,
                req.body.comment,
                TaskController.getActor(req)
            ),
            "Comment added successfully.",
            201
        );
    },

    // ========================================================
    // 17. GET COMMENTS
    // GET /api/tasks/:taskId/comments
    // ========================================================

    getComments(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getComments(
                req.params.taskId,
                TaskController.getActor(req)
            ),
            "Comments fetched successfully."
        );
    },

    // ========================================================
    // 18. UPDATE COMMENT
    // PUT /api/tasks/comments/:commentId
    // ========================================================

    updateComment(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.updateComment(
                req.params.commentId,
                req.body.comment,
                TaskController.getActor(req)
            ),
            "Comment updated successfully."
        );
    },

    // ========================================================
    // 19. DELETE COMMENT
    // DELETE /api/tasks/comments/:commentId
    // ========================================================

    deleteComment(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.deleteComment(
                req.params.commentId,
                TaskController.getActor(req)
            ),
            "Comment deleted successfully."
        );
    },

    // ========================================================
    // 20. ADD ATTACHMENT
    // POST /api/tasks/:taskId/attachments
    // ========================================================


    async addAttachment(req, res) {
        try {
            if (!req.file) {
                throw new Error("Please select a file to upload.");
            }

            const result = await TaskService.addAttachment(
                {
                    task_id: req.params.taskId,
                    original_file_name: req.file.originalname,
                    stored_file_name: req.file.filename,
                    file_path: `/uploads/tasks/${req.file.filename}`,
                    mime_type: req.file.mimetype,
                    file_size: req.file.size,
                },
                TaskController.getActor(req)
            );

            return res.status(201).json({
                success: true,
                message: "Attachment uploaded successfully.",
                data: result,
            });
        } catch (error) {
            if (req.file?.path) {
                const fs = require("fs/promises");
                await fs.unlink(req.file.path).catch(() => {});
            }

            console.error("Task Attachment Upload Error:", error);

            const message = error.message || "Something went wrong.";
            const status = message.includes("not found")
                ? 404
                : message.includes("not authorized") ||
                  message.includes("permission")
                    ? 403
                    : 400;

            return res.status(status).json({
                success: false,
                message,
            });
        }
    },


    // ========================================================
    // 21. GET ATTACHMENTS
    // GET /api/tasks/:taskId/attachments
    // ========================================================

    getAttachments(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getAttachments(
                req.params.taskId,
                TaskController.getActor(req)
            ),
            "Attachments fetched successfully."
        );
    },

    // ========================================================
    // 22. DELETE ATTACHMENT
    // DELETE /api/tasks/attachments/:attachmentId
    // ========================================================

    deleteAttachment(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.deleteAttachment(
                req.params.attachmentId,
                TaskController.getActor(req)
            ),
            "Attachment deleted successfully."
        );
    },

    // ========================================================
    // 23. GET NOTIFICATIONS
    // GET /api/tasks/notifications
    // ========================================================

    getNotifications(req, res) {
        const unreadOnly = req.query.unread_only === "true";

        return TaskController.handle(
            res,
            () => TaskService.getNotifications(
                TaskController.getActor(req),
                unreadOnly
            ),
            "Notifications fetched successfully."
        );
    },

    // ========================================================
    // 24. MARK NOTIFICATION READ
    // PATCH /api/tasks/notifications/:notificationId/read
    // ========================================================

    markNotificationRead(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.markNotificationRead(
                req.params.notificationId,
                TaskController.getActor(req)
            ),
            "Notification marked as read."
        );
    },

    // ========================================================
    // 25. MARK ALL NOTIFICATIONS READ
    // PATCH /api/tasks/notifications/read-all
    // ========================================================

    markAllNotificationsRead(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.markAllNotificationsRead(
                TaskController.getActor(req)
            ),
            "All notifications marked as read."
        );
    },

    // ========================================================
    // 26. GET ACTIVITY HISTORY
    // GET /api/tasks/:taskId/activity
    // ========================================================

    getActivity(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getActivity(
                req.params.taskId,
                TaskController.getActor(req)
            ),
            "Task activity fetched successfully."
        );
    },

    // ========================================================
    // 27. SUBMIT TASK FOR REVIEW
    // POST /api/tasks/:taskId/submit-review
    // ========================================================

    submitForReview(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.submitForReview(
                req.params.taskId,
                req.body.remarks,
                TaskController.getActor(req)
            ),
            "Task submitted for review successfully.",
            201
        );
    },

    // ========================================================
    // 28. REVIEW TASK
    // PATCH /api/tasks/reviews/:reviewId
    // ========================================================

    reviewTask(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.reviewTask(
                {
                    review_id: req.params.reviewId,
                    status: req.body.status,
                    review_remarks: req.body.review_remarks,
                },
                TaskController.getActor(req)
            ),
            "Task review updated successfully."
        );
    },

    // ========================================================
    // 29. CREATE RECURRING RULE
    // POST /api/tasks/recurring
    // ========================================================

    createRecurringRule(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.createRecurringRule(
                req.body,
                TaskController.getActor(req)
            ),
            "Recurring task rule created successfully.",
            201
        );
    },

    // ========================================================
    // 30. GET RECURRING RULES
    // GET /api/tasks/recurring
    // ========================================================

    getRecurringRules(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getRecurringRules(
                TaskController.getActor(req)
            ),
            "Recurring rules fetched successfully."
        );
    },

    // ========================================================
    // 31. GET CALENDAR TASKS
    // GET /api/tasks/calendar
    // ========================================================

    getCalendarTasks(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getCalendarTasks(
                req.query.start_date,
                req.query.end_date,
                TaskController.getActor(req)
            ),
            "Calendar tasks fetched successfully."
        );
    },

    // ========================================================
    // 32. GET DASHBOARD SUMMARY
    // GET /api/tasks/dashboard
    // ========================================================

    getDashboardSummary(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getDashboardSummary(
                TaskController.getActor(req)
            ),
            "Task dashboard fetched successfully."
        );
    },

    // ========================================================
    // 33. EMPLOYEE-WISE REPORT
    // GET /api/tasks/reports/employees
    // ========================================================

    getEmployeeReport(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getEmployeeReport(
                TaskController.getActor(req)
            ),
            "Employee task report fetched successfully."
        );
    },

    // ========================================================
    // 34. PRIORITY-WISE REPORT
    // GET /api/tasks/reports/priorities
    // ========================================================

    getPriorityReport(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getPriorityReport(
                TaskController.getActor(req)
            ),
            "Priority task report fetched successfully."
        );
    },

    getTaskReportData(req, res) {
        return TaskController.handle(
            res,
            () => TaskService.getTaskReportData(
                TaskController.getTaskFilters(req),
                TaskController.getActor(req)
            ),
            "Task report data fetched successfully."
        );
    },

};

module.exports = TaskController;
