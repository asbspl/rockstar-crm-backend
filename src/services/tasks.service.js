
const TaskModel = require("../models/task.model");
const pool = require("../config/db");

const fs = require("fs/promises");
const path = require("path");

// ============================================================
// TASK SERVICE
// Rockstar CRM - Task Management
// ============================================================

const PRIORITIES = ["Low", "Medium", "High", "Urgent"];

const STATUSES = [
    "To Do",
    "In Progress",
    "Completed",
    "Cancelled",
    "On Hold",
];

const VISIBILITIES = ["team", "private"];

const RELATED_TYPES = ["customer", "site", "lead"];

const REVIEW_STATUSES = ["approved", "sent_back"];

const REMINDER_TYPES = [
    "1_day_before",
    "1_hour_before",
    "30_minutes_before",
    "at_due_time",
];

class TaskService {

    // ========================================================
    // COMMON HELPERS
    // ========================================================

    static normalizeVisibility(value) {
    if (value === undefined || value === null) {
        return value;
    }

    const normalized = String(value).trim().toLowerCase();

    if (!VISIBILITIES.includes(normalized)) {
        throw new Error("Invalid task visibility.");
    }

    return normalized;
}

    static getUserId(actor) {
        const userId = actor?.userId || actor?.user?.id;

        if (!userId) {
            throw new Error("Authenticated user not found.");
        }

        return Number(userId);
    }

static async getEmployeeId(actor) {
    // 1. First use existing employee mapping
    const employeeId =
        actor?.employeeId ||
        actor?.employee_id ||
        actor?.user?.employee_id ||
        actor?.user?.employeeId;

    if (employeeId) {
        const parsedId = Number(employeeId);

        if (Number.isInteger(parsedId) && parsedId > 0) {
            return parsedId;
        }
    }

    // 2. If mapping is missing, resolve using authenticated email
    const email = String(
        actor?.email || actor?.user?.email || ""
    ).trim();

    if (!email) {
        throw new Error(
            "Employee mapping is missing and authenticated email is unavailable."
        );
    }

    // 3. Read-only lookup. No database records are modified.
    const result = await pool.query(
        `SELECT id
         FROM public.employees
         WHERE LOWER(TRIM(email)) = LOWER(TRIM($1))
           AND LOWER(TRIM(status)) = 'active'
         ORDER BY id
         LIMIT 2`,
        [email]
    );

    if (result.rows.length === 0) {
        throw new Error(
            "No active employee found for your login email."
        );
    }

    if (result.rows.length > 1) {
        throw new Error(
            "Multiple active employees found for your login email. Please contact administrator."
        );
    }

    return Number(result.rows[0].id);
}

    static getPermissions(actor) {
        return Array.isArray(actor?.permissions)
            ? actor.permissions
            : [];
    }

    static getRoles(actor) {
        return (actor?.roles || []).map((role) => {
            return typeof role === "string"
                ? role.toUpperCase()
                : String(role?.name || role?.role_name || "").toUpperCase();
        });
    }

    static hasPermission(actor, permission) {
        return this.getPermissions(actor).includes(permission);
    }

    static isAdmin(actor) {
        const roles = this.getRoles(actor);

        return (
            roles.includes("SUPER_ADMIN") ||
            roles.includes("ADMIN")
        );
    }


static isSuperAdmin(actor) {
    return this.getRoles(actor).includes("SUPER_ADMIN");
}


    static isManager(actor) {
        const roles = this.getRoles(actor);

        return (
            this.isAdmin(actor) ||
            roles.includes("MANAGER")
        );
    }

    static requirePermission(actor, permission) {
        if (
            !this.isAdmin(actor) &&
            !this.hasPermission(actor, permission)
        ) {
            throw new Error("You do not have permission to perform this action.");
        }
    }

    static requireAnyPermission(actor, permissions) {
        if (
            !this.isAdmin(actor) &&
            !permissions.some((permission) =>
                this.hasPermission(actor, permission)
            )
        ) {
            throw new Error("You do not have permission to perform this action.");
        }
    }

    static validateId(id, fieldName = "ID") {
        const value = Number(id);

        if (!Number.isSafeInteger(value) || value <= 0) {
            throw new Error(`Invalid ${fieldName}.`);
        }

        return value;
    }

    static validateDateRange(startDate, dueDate) {
        if (!startDate || !dueDate) {
            return;
        }

        const start = new Date(startDate);
        const due = new Date(dueDate);

        if (
            Number.isNaN(start.getTime()) ||
            Number.isNaN(due.getTime())
        ) {
            throw new Error("Invalid task date.");
        }

        if (due < start) {
            throw new Error("Due date cannot be earlier than start date.");
        }
    }

    static validateTaskData(data, isUpdate = false) {
        if (!isUpdate || Object.prototype.hasOwnProperty.call(data, "title")) {
            if (
                typeof data.title !== "string" ||
                !data.title.trim()
            ) {
                throw new Error("Task title is required.");
            }

            if (data.title.trim().length > 250) {
                throw new Error("Task title cannot exceed 250 characters.");
            }
        }

        if (
            data.priority !== undefined &&
            !PRIORITIES.includes(data.priority)
        ) {
            throw new Error("Invalid task priority.");
        }

        if (
            data.status !== undefined &&
            !STATUSES.includes(data.status)
        ) {
            throw new Error("Invalid task status.");
        }

    if (data.visibility !== undefined) {
    data.visibility = this.normalizeVisibility(data.visibility);
}

        if (
            data.related_type !== undefined &&
            data.related_type !== null &&
            !RELATED_TYPES.includes(data.related_type)
        ) {
            throw new Error("Invalid CRM related type.");
        }

        if (
            data.related_id !== undefined &&
            data.related_id !== null
        ) {
            this.validateId(data.related_id, "Related record ID");
        }

        if (
            data.related_type &&
            !data.related_id
        ) {
            throw new Error("Related record ID is required.");
        }

        if (
            data.related_id &&
            !data.related_type
        ) {
            throw new Error("Related record type is required.");
        }

        this.validateDateRange(
            data.start_date,
            data.due_date
        );

        if (
            data.assignee_ids !== undefined &&
            !Array.isArray(data.assignee_ids)
        ) {
            throw new Error("Assignee IDs must be an array.");
        }

        if (
            data.subtasks !== undefined &&
            !Array.isArray(data.subtasks)
        ) {
            throw new Error("Subtasks must be an array.");
        }

        if (Array.isArray(data.subtasks)) {
            for (const subtask of data.subtasks) {
                if (
                    typeof subtask.title !== "string" ||
                    !subtask.title.trim()
                ) {
                    throw new Error("Every subtask must have a title.");
                }
            }
        }
    }

    // ========================================================
    // TASK ACCESS CONTROL
    // ========================================================

static async canViewTask(task, actor) {
    if (!task) {
        return false;
    }

    const userId = this.getUserId(actor);
    const roles = this.getRoles(actor);

    const isSuperAdmin = roles.includes("SUPER_ADMIN");
    const isAdmin = roles.includes("ADMIN");

    const employeeId = Number(
        actor?.employeeId ||
        actor?.employee_id ||
        actor?.user?.employee_id ||
        actor?.user?.employeeId ||
        0
    );

    const visibility = String(task.visibility || "").toLowerCase();

    // Creator can always view own task.
    if (Number(task.created_by) === userId) {
        return true;
    }

    // =========================================
    // PRIVATE TASK ACCESS
    // =========================================
    if (visibility === "private") {
        const creatorRolesResult = await pool.query(
            `
            SELECT DISTINCT r.code
            FROM public.user_roles ur
            JOIN public.roles r
                ON r.id = ur.role_id
            WHERE ur.user_id = $1
              AND r.is_active = TRUE
            `,
            [task.created_by]
        );

        const creatorRoles = creatorRolesResult.rows.map(
            (row) => String(row.code).toUpperCase()
        );

        const creatorIsSuperAdmin =
            creatorRoles.includes("SUPER_ADMIN");

        const creatorIsAdmin =
            creatorRoles.includes("ADMIN") ||
            creatorIsSuperAdmin;

        if (isSuperAdmin) {
            return !creatorIsSuperAdmin;
        }

        if (isAdmin) {
            return !creatorIsAdmin;
        }

        // Employee can view only own Private task.
        return false;
    }

    // =========================================
    // TEAM TASK ACCESS
    // =========================================
    if (visibility === "team") {

        // Admin and Super Admin can view all Team tasks.
        if (isAdmin || isSuperAdmin) {
            return true;
        }

        // Preserve Manager's existing Team-task access.
        if (this.isManager(actor)) {
            return true;
        }

        // Employee can view only assigned Team tasks.
        if (employeeId) {
            const assignees = await TaskModel.getAssignees(task.id);

            return assignees.some(
                (item) => Number(item.employee_id) === employeeId
            );
        }
    }

    return false;
}

    static async requireTaskAccess(taskId, actor) {
        const id = this.validateId(taskId, "Task ID");

        const task = await TaskModel.getTaskById(id);

        if (!task) {
            throw new Error("Task not found.");
        }

        const allowed = await this.canViewTask(task, actor);

        if (!allowed) {
            throw new Error("You are not authorized to access this task.");
        }

        return task;
    }

    static async requireTaskEditAccess(task, actor) {
        const userId = this.getUserId(actor);

        if (this.isAdmin(actor)) {
            return true;
        }

        const employeeId = Number(
            actor?.employeeId ||
            actor?.employee_id ||
            actor?.user?.employee_id ||
            actor?.user?.employeeId ||
            0
        );

        if (
            this.hasPermission(actor, "tasks.update") &&
            this.isManager(actor) &&
            task.visibility === "team"
        ) {
            return true;
        }

        if (
            this.hasPermission(actor, "tasks.update") &&
            Number(task.created_by) === userId
        ) {
            return true;
        }

        if (employeeId) {
            const assignees = await TaskModel.getAssignees(task.id);

            const assigned = assignees.some(
                (item) => Number(item.employee_id) === employeeId
            );

            if (
                assigned &&
                this.hasPermission(actor, "tasks.update_assigned")
            ) {
                return true;
            }
        }

        throw new Error("You are not authorized to edit this task.");
    }

    // ========================================================
    // 1. CREATE TASK
    // ========================================================
static async getEmployeeOptions(actor) {
    this.requirePermission(actor, "tasks.reports.read");

    if (
        !this.isSuperAdmin(actor) &&
        !this.getRoles(actor).includes("ADMIN")
    ) {
        throw new Error("You are not authorized to view employee reports.");
    }

    return TaskModel.getEmployeeOptions();
}


static async createTask(data, actor) {
    this.requirePermission(actor, "tasks.create");

    this.validateTaskData(data);

    const userId = this.getUserId(actor);

    const visibility = String(
        data.visibility || "team"
    ).trim().toLowerCase();

    let assigneeIds = [
        ...new Set(
            (data.assignee_ids || []).map((id) =>
                this.validateId(id, "Employee ID")
            )
        ),
    ];

    // Employee-created PRIVATE task:
    // Automatically assign it to its creator.
    if (visibility === "private" && !this.isAdmin(actor)) {

        if (assigneeIds.length > 0) {
            throw new Error(
                "Private tasks cannot be manually assigned. They are automatically assigned to their creator."
            );
        }

        const employeeId = await this.getEmployeeId(actor);

        assigneeIds = [employeeId];
    }

    // Explicit assignment requires permission.
    else if (assigneeIds.length > 0) {
        this.requirePermission(actor, "tasks.assign");
    }

    const payload = {
        ...data,
        title: data.title.trim(),
        visibility,
        assignee_ids: assigneeIds,
        subtasks: data.subtasks || [],
    };

    const task = await TaskModel.createTask(
        payload,
        userId
    );

// Generate reminders for assigned employees.
if (task.due_date || task.start_date) {
    const reminderUsers =
        await TaskModel.getTaskReminderRecipients(task.id);

    await this.createTaskReminders(
        task.id,
        reminderUsers,
        task.start_date,
        task.due_date
    );
}

    return task;
}


    // ========================================================
    // 2. GET TASK DETAILS
    // ========================================================

    static async getTaskById(taskId, actor) {
        this.requireAnyPermission(actor, ["tasks.read", "tasks.team.read"]);

        const task = await this.requireTaskAccess(taskId, actor);

        const [
            assignees,
            subtasks,
            comments,
            attachments,
            activity,
            reviews,
        ] = await Promise.all([
            TaskModel.getAssignees(task.id),
            TaskModel.getSubtasks(task.id),
            TaskModel.getComments(task.id),
            TaskModel.getAttachments(task.id),
            TaskModel.getActivity(task.id),
            TaskModel.getReviews(task.id),
        ]);

        return {
            ...task,
            assignees,
            subtasks,
            comments,
            attachments,
            activity,
            reviews,
        };
    }

    // ========================================================
    // 3. MY TASKS
    // ========================================================

static async getMyTasks(filters, actor) {
    this.requirePermission(actor, "tasks.read");

    const userId = this.getUserId(actor);
    const isAdmin = this.isAdmin(actor);

    let employeeId = null;

    // Employee-created Private task is automatically assigned
    // to the creator, so allow that assignment in My Tasks.
    if (!isAdmin) {
        employeeId = await this.getEmployeeId(actor);
    }

    return TaskModel.getTasks({
        ...filters,
        userId,
        employeeId,
        allowOwnPrivateAssignment: !isAdmin,
        listType: "my",
        isAdmin,
        isSuperAdmin: this.isSuperAdmin(actor),
    });
}
    // ========================================================
    // 4. TEAM TASKS
    // ========================================================

static async getTeamTasks(filters, actor) {
    this.requirePermission(actor, "tasks.team.read");

    const userId = this.getUserId(actor);

    const isAdmin = this.isAdmin(actor);
    const isSuperAdmin = this.isSuperAdmin(actor);

    let employeeId = null;

    // Non-admin users need employee mapping for assigned Team tasks.
    if (!isAdmin) {
        employeeId = await this.getEmployeeId(actor);
    }

    return TaskModel.getTasks({
        ...filters,
        userId,
        employeeId,
        listType: "team",
        isAdmin,
        isSuperAdmin,
    });
}

    // ========================================================
    // 5. UPDATE TASK
    // ========================================================


static async updateTask(taskId, data, actor) {
    this.requireAnyPermission(actor, [
        "tasks.update",
        "tasks.update_assigned"
    ]);

    const task = await this.requireTaskAccess(taskId, actor);

    await this.requireTaskEditAccess(task, actor);

    if (data.status === "Completed") {
        await this.validateCompletion(
            task,
            data.completion_remarks
        );
    }

    this.validateTaskData(data, true);

    const userId = this.getUserId(actor);

    // Handle assignee changes only when assignee_ids is supplied.
    if (
        Object.prototype.hasOwnProperty.call(data, "assignee_ids")
    ) {
        const requestedIds = [
            ...new Set(
                data.assignee_ids.map((id) =>
                    this.validateId(id, "Employee ID")
                )
            ),
        ];

        const resultingVisibility = this.normalizeVisibility(
            data.visibility !== undefined
                ? data.visibility
                : task.visibility
        );

        const currentAssignees = await TaskModel.getAssignees(task.id);

        const currentIds = currentAssignees
            .map((item) => Number(item.employee_id))
            .sort((a, b) => a - b);

        const sortedRequestedIds = [...requestedIds].sort(
            (a, b) => a - b
        );

        if (resultingVisibility === "private") {
            const unchanged =
                currentIds.length === sortedRequestedIds.length &&
                currentIds.every(
                    (id, index) => id === sortedRequestedIds[index]
                );

            if (!unchanged) {
                throw new Error(
                    "Private tasks cannot be manually assigned."
                );
            }

            // Preserve existing Private task assignment rules.
            delete data.assignee_ids;
        } else {
            this.requirePermission(actor, "tasks.assign");
            data.assignee_ids = requestedIds;
        }
    }

const updated = await TaskModel.updateTask(
    task.id,
    data,
    userId
);

// Check whether reminder-related settings changed.
const reminderSettingsChanged =
    Object.prototype.hasOwnProperty.call(data, "start_date") ||
    Object.prototype.hasOwnProperty.call(data, "due_date") ||
    Object.prototype.hasOwnProperty.call(data, "assignee_ids");

if (reminderSettingsChanged) {

    // Reset old pending date reminders.
    await TaskModel.resetTaskDateReminders(task.id);

    // Get assigned employees' login user IDs.
    const reminderUsers =
        await TaskModel.getTaskReminderRecipients(task.id);

    // Create reminders with updated dates.
    await this.createTaskReminders(
        task.id,
        reminderUsers,
        updated.start_date,
        updated.due_date
    );
}

return updated;
}

    // ========================================================
    // 6. DELETE TASK
    // ========================================================

    static async deleteTask(taskId, actor) {
        this.requirePermission(actor, "tasks.delete");

        const task = await this.requireTaskAccess(taskId, actor);

        const userId = this.getUserId(actor);

        if (
            !this.isAdmin(actor) &&
            !this.isManager(actor) &&
            Number(task.created_by) !== userId
        ) {
            throw new Error("You are not authorized to delete this task.");
        }

        return TaskModel.deleteTask(task.id, userId);
    }

    // ========================================================
    // 7. ASSIGN EMPLOYEES
    // ========================================================

    static async assignEmployees(taskId, employeeIds, actor) {
        this.requirePermission(actor, "tasks.assign");

        const task = await this.requireTaskAccess(taskId, actor);

        if (!Array.isArray(employeeIds) || !employeeIds.length) {
            throw new Error("Select at least one employee.");
        }

        const ids = [
            ...new Set(
                employeeIds.map((id) =>
                    this.validateId(id, "Employee ID")
                )
            ),
        ];

        const result = await TaskModel.assignEmployees(
            task.id,
            ids,
            this.getUserId(actor)
        );

        return result;
    }

    // ========================================================
    // 8. REMOVE ASSIGNEE
    // ========================================================

    static async removeAssignee(taskId, employeeId, actor) {
        this.requirePermission(actor, "tasks.assign");

        const task = await this.requireTaskAccess(taskId, actor);

        return TaskModel.removeAssignee(
            task.id,
            this.validateId(employeeId, "Employee ID"),
            this.getUserId(actor)
        );
    }

    // ========================================================
    // 9. UPDATE TASK STATUS
    // ========================================================

    static async updateStatus(taskId, status, remarks, actor) {
        this.requireAnyPermission(actor, ["tasks.update", "tasks.update_assigned"]);

        const task = await this.requireTaskAccess(taskId, actor);

        if (!STATUSES.includes(status)) {
            throw new Error("Invalid task status.");
        }

        await this.requireTaskEditAccess(task, actor);

        if (status === "Completed") {
            await this.validateCompletion(task, remarks);
        }

        return TaskModel.updateTask(
            task.id,
            {
                status,
                ...(remarks !== undefined
                    ? { completion_remarks: remarks }
                    : {}),
            },
            this.getUserId(actor)
        );
    }

    // ========================================================
    // 10. COMPLETION VALIDATION
    // ========================================================

     static async validateCompletion(task, remarks) {
        // Every subtask must be Completed before parent task completion
        const subtasks = await TaskModel.getSubtasks(task.id);

        const incompleteSubtasks = subtasks.filter(
            (subtask) => subtask.status !== "Completed"
        );

        if (incompleteSubtasks.length > 0) {
            throw new Error(
                `Cannot complete this task. Complete all subtasks first. ${incompleteSubtasks.length} subtask(s) are still incomplete.`
            );
        }

        // Preserve existing completion remarks validation
        if (
            task.require_completion_remarks &&
            !(remarks || task.completion_remarks || "").trim()
        ) {
            throw new Error("Completion remarks are required.");
        }
    }

    // ========================================================
    // 11. SUBTASK OPERATIONS
    // ========================================================

    static async createSubtask(taskId, data, actor) {
        this.requireAnyPermission(actor, [
            "tasks.update",
            "tasks.update_assigned"
        ]);

        const id = this.validateId(taskId, "Task ID");

        const task = await this.requireTaskAccess(id, actor);

        await this.requireTaskEditAccess(task, actor);

        if (
            typeof data.title !== "string" ||
            !data.title.trim()
        ) {
            throw new Error("Subtask title is required.");
        }

        const allowedPriorities = [
            "Urgent",
            "High",
            "Medium",
            "Low"
        ];

        const priority = data.priority || "Medium";

        if (!allowedPriorities.includes(priority)) {
            throw new Error("Invalid subtask priority.");
        }

        return TaskModel.createSubtask(
            task.id,
            {
                title: data.title.trim(),
                description: data.description || null,
                sort_order: data.sort_order ?? 0,
                is_required: data.is_required ?? true,
                priority,
            },
            this.getUserId(actor)
        );
    }

static async updateSubtask(subtaskId, data, actor) {
    this.requireAnyPermission(actor, [
        "tasks.update",
        "tasks.update_assigned"
    ]);

    const id = this.validateId(subtaskId, "Subtask ID");
    const subtask = await TaskModel.getSubtaskById(id);

    if (!subtask) {
        throw new Error("Subtask not found.");
    }

    const task = await this.requireTaskAccess(subtask.task_id, actor);
    await this.requireTaskEditAccess(task, actor);

    const allowedStatuses = [
        "To Do",
        "In Progress",
        "Completed",
        "Cancelled",
        "On Hold"
    ];

    const allowedPriorities = [
        "Urgent",
        "High",
        "Medium",
        "Low"
    ];

    if (
        data.status !== undefined &&
        !allowedStatuses.includes(data.status)
    ) {
        throw new Error("Invalid subtask status.");
    }

    if (
        data.priority !== undefined &&
        !allowedPriorities.includes(data.priority)
    ) {
        throw new Error("Invalid subtask priority.");
    }

    if (
        data.title !== undefined &&
        (typeof data.title !== "string" || !data.title.trim())
    ) {
        throw new Error("Subtask title is required.");
    }

    const updateData = {};

    if (data.title !== undefined) {
        updateData.title = data.title.trim();
    }

    if (data.description !== undefined) {
        updateData.description = data.description;
    }

    if (data.sort_order !== undefined) {
        updateData.sort_order = data.sort_order;
    }

    if (data.priority !== undefined) {
        updateData.priority = data.priority;
    }

    if (data.status !== undefined) {
        updateData.status = data.status;
        updateData.is_completed = data.status === "Completed";
        updateData.completed_by =
            data.status === "Completed"
                ? this.getUserId(actor)
                : null;
        updateData.completed_at =
            data.status === "Completed"
                ? new Date()
                : null;
    }

    if (Object.keys(updateData).length === 0) {
        throw new Error("No subtask fields provided for update.");
    }

    return TaskModel.updateSubtask(
        id,
        updateData,
        this.getUserId(actor)
    );
}

    static async deleteSubtask(subtaskId, actor) {
        this.requireAnyPermission(actor, [
            "tasks.update",
            "tasks.update_assigned"
        ]);

        const id = this.validateId(subtaskId, "Subtask ID");
        const subtask = await TaskModel.getSubtaskById(id);

        if (!subtask) {
            throw new Error("Subtask not found.");
        }

        const task = await this.requireTaskAccess(subtask.task_id, actor);
        await this.requireTaskEditAccess(task, actor);

        return TaskModel.deleteSubtask(id);
    }

    static async toggleSubtask(subtaskId, isCompleted, actor) {
        this.requireAnyPermission(actor, ["tasks.update", "tasks.update_assigned"]);

        const id = this.validateId(subtaskId, "Subtask ID");

        if (typeof isCompleted !== "boolean") {
            throw new Error("isCompleted must be true or false.");
        }

const subtask = await TaskModel.getSubtaskById(id);

if (!subtask) {
    throw new Error("Subtask not found.");
}

const task = await this.requireTaskAccess(
    subtask.task_id,
    actor
);

await this.requireTaskEditAccess(task, actor);

        return TaskModel.toggleSubtask(
            id,
            isCompleted,
            this.getUserId(actor)
        );
    }

    // ========================================================
    // 12. LIST MANAGEMENT
    // ========================================================

    static async createList(data, actor) {
        this.requirePermission(actor, "tasks.create");

        if (!data.name || !data.name.trim()) {
            throw new Error("List name is required.");
        }

if (data.visibility !== undefined && data.visibility !== null) {
    data.visibility = this.normalizeVisibility(data.visibility);
}

        return TaskModel.createList(
            data,
            this.getUserId(actor)
        );
    }

    static async getLists(actor) {
        this.requirePermission(actor, "tasks.lists.read");

        return TaskModel.getLists(
            this.getUserId(actor)
        );
    }

    static async updateList(listId, data, actor) {
        this.requirePermission(actor, "tasks.update");

        return TaskModel.updateList(
            this.validateId(listId, "List ID"),
            data,
            this.getUserId(actor)
        );
    }

    static async deleteList(listId, actor) {
        this.requirePermission(actor, "tasks.delete");

        return TaskModel.deleteList(
            this.validateId(listId, "List ID"),
            this.getUserId(actor)
        );
    }

    // ========================================================
    // 13. COMMENTS
    // ========================================================

    static async addComment(taskId, comment, actor) {
        this.requireAnyPermission(actor, ["tasks.update", "tasks.update_assigned"]);

        const task = await this.requireTaskAccess(taskId, actor);
        await this.requireTaskEditAccess(task, actor);

        if (
            typeof comment !== "string" ||
            !comment.trim()
        ) {
            throw new Error("Comment cannot be empty.");
        }

        const result = await TaskModel.addComment(
            task.id,
            this.getUserId(actor),
            comment.trim()
        );

        // Notify creator when someone else comments.
        if (Number(task.created_by) !== this.getUserId(actor)) {
            await TaskModel.createNotification({
                user_id: task.created_by,
                task_id: task.id,
                notification_type: "new_comment",
                title: "New task comment",
                message: `A new comment was added to task: ${task.title}`,
            });
        }

        return result;
    }

    static async getComments(taskId, actor) {
        this.requireAnyPermission(actor, ["tasks.read", "tasks.team.read"]);

        const task = await this.requireTaskAccess(taskId, actor);

        return TaskModel.getComments(task.id);
    }

    static async updateComment(commentId, comment, actor) {
        this.requirePermission(actor, "tasks.update");

        if (!comment || !comment.trim()) {
            throw new Error("Comment cannot be empty.");
        }

        return TaskModel.updateComment(
            this.validateId(commentId, "Comment ID"),
            this.getUserId(actor),
            comment.trim()
        );
    }

    static async deleteComment(commentId, actor) {
        this.requirePermission(actor, "tasks.delete");

        return TaskModel.deleteComment(
            this.validateId(commentId, "Comment ID"),
            this.getUserId(actor)
        );
    }

    static async addAttachment(data, actor) {
        this.requireAnyPermission(actor, [
            "tasks.update",
            "tasks.update_assigned"
        ]);

        const task = await this.requireTaskAccess(data.task_id, actor);
        await this.requireTaskEditAccess(task, actor);

        const existingAttachments = await TaskModel.getAttachments(task.id);

        if (existingAttachments.length >= 4) {
            throw new Error("Maximum 4 attachments are allowed per task.");
        }

        return TaskModel.addAttachment({
            ...data,
            task_id: task.id,
            uploaded_by: this.getUserId(actor),
        });
    }

    static async getAttachments(taskId, actor) {
        this.requireAnyPermission(actor, [
            "tasks.read",
            "tasks.team.read"
        ]);

        const task = await this.requireTaskAccess(taskId, actor);

        return TaskModel.getAttachments(task.id);
    }
    static async deleteAttachment(attachmentId, actor) {
        this.requireAnyPermission(actor, [
            "tasks.update",
            "tasks.update_assigned"
        ]);

        const id = this.validateId(attachmentId, "Attachment ID");

        const attachment = await TaskModel.getAttachmentById(id);

        if (!attachment) {
            throw new Error("Attachment not found.");
        }

        const task = await this.requireTaskAccess(
            attachment.task_id,
            actor
        );

        await this.requireTaskEditAccess(task, actor);

        // Delete only files inside backend/uploads/tasks
        const uploadDir = path.resolve(__dirname, "../../uploads/tasks");
        const filePath = path.resolve(
            uploadDir,
            path.basename(attachment.stored_file_name || "")
        );

        if (filePath.startsWith(uploadDir + path.sep)) {
            await fs.unlink(filePath).catch((error) => {
                if (error.code !== "ENOENT") {
                    throw error;
                }
            });
        }

        return TaskModel.deleteAttachment(id);
    }

    // ========================================================
    // 15. NOTIFICATIONS
    // ========================================================

    static async getNotifications(actor, unreadOnly = false) {
        this.requirePermission(actor, "tasks.notifications.read");

        return TaskModel.getNotifications(
            this.getUserId(actor),
            unreadOnly
        );
    }

    static async markNotificationRead(notificationId, actor) {
        this.requirePermission(actor, "tasks.notifications.read");

        return TaskModel.markNotificationRead(
            this.validateId(notificationId, "Notification ID"),
            this.getUserId(actor)
        );
    }

    static async markAllNotificationsRead(actor) {
        this.requirePermission(actor, "tasks.notifications.read");

        return TaskModel.markAllNotificationsRead(
            this.getUserId(actor)
        );
    }

    // ========================================================
    // 16. REMINDERS
    // ========================================================
    static async createTaskReminders(
        taskId,
        userIds,
        startDate,
        dueDate
    ) {
        const now = new Date();

        const reminderDefinitions = [];

        // Task starting today
        if (startDate) {
            const start = new Date(startDate);

            if (Number.isNaN(start.getTime())) {
                throw new Error("Invalid task start date.");
            }

            reminderDefinitions.push({
                type: "task_start_today",
                scheduledAt: start,
            });
        }

        // Task due tomorrow and due today
        if (dueDate) {
            const due = new Date(dueDate);

            if (Number.isNaN(due.getTime())) {
                throw new Error("Invalid task due date.");
            }

            reminderDefinitions.push({
                type: "1_day_before",
                scheduledAt: new Date(
                    due.getTime() - 24 * 60 * 60 * 1000
                ),
            });

            reminderDefinitions.push({
                type: "task_due_today",
                scheduledAt: due,
            });
        }

        const uniqueUserIds = [
            ...new Set(
                (userIds || [])
                    .map(Number)
                    .filter((id) => Number.isInteger(id) && id > 0)
            ),
        ];

        for (const userId of uniqueUserIds) {
            for (const reminder of reminderDefinitions) {
                if (reminder.scheduledAt <= now) {
                    continue;
                }

                await TaskModel.createReminder({
                    task_id: taskId,
                    user_id: userId,
                    reminder_type: reminder.type,
                    scheduled_at: reminder.scheduledAt,
                });
            }
        }
    }

    static async getPendingReminders(actor) {
        this.requirePermission(actor, "tasks.manage_reminders");

        return TaskModel.getPendingReminders();
    }

    static async markReminderSent(reminderId, actor) {
        this.requirePermission(actor, "tasks.manage_reminders");

        return TaskModel.markReminderSent(
            this.validateId(reminderId, "Reminder ID")
        );
    }

    // ========================================================
    // 17. ACTIVITY HISTORY
    // ========================================================

    static async getActivity(taskId, actor) {
        this.requireAnyPermission(actor, ["tasks.read", "tasks.team.read"]);

        const task = await this.requireTaskAccess(taskId, actor);

        return TaskModel.getActivity(task.id);
    }

    // ========================================================
    // 18. TASK REVIEW
    // ========================================================

    static async submitForReview(taskId, remarks, actor) {
        this.requireAnyPermission(actor, ["tasks.update", "tasks.update_assigned"]);

        const task = await this.requireTaskAccess(taskId, actor);
        await this.requireTaskEditAccess(task, actor);

        await this.validateCompletion(task, remarks);

        const result = await TaskModel.createReview({
            task_id: task.id,
            submitted_by: this.getUserId(actor),
            submission_remarks: remarks || null,
        });

        return result;
    }

    static async reviewTask(data, actor) {
        this.requirePermission(actor, "tasks.approve");

        if (!REVIEW_STATUSES.includes(data.status)) {
            throw new Error("Invalid review status.");
        }

        return TaskModel.reviewTask({
            ...data,
            reviewed_by: this.getUserId(actor),
        });
    }

    // ========================================================
    // 19. CALENDAR
    // ========================================================


static async getCalendarTasks(startDate, endDate, actor) {
    this.requirePermission(actor, "tasks.read");

    if (!startDate || !endDate) {
        throw new Error("Calendar start and end dates are required.");
    }

    const start = new Date(startDate);
    const end = new Date(endDate);

    if (
        Number.isNaN(start.getTime()) ||
        Number.isNaN(end.getTime()) ||
        end < start
    ) {
        throw new Error("Invalid calendar date range.");
    }

    const userId = this.getUserId(actor);
    const isAdmin = this.isAdmin(actor);
    const isSuperAdmin = this.isSuperAdmin(actor);

    let employeeId = null;

    if (!isAdmin) {
        employeeId = await this.getEmployeeId(actor);
    }

    // Existing My Tasks / Team Tasks visibility rules reuse.
    // Date filter intentionally pass karat nahi.
    const fetchAllTasks = async (filters) => {
        const allTasks = [];
        let offset = 0;
        const limit = 200;

        while (true) {
            const batch = await TaskModel.getTasks({
                ...filters,
                limit,
                offset,
            });

            if (!Array.isArray(batch) || batch.length === 0) {
                break;
            }

            allTasks.push(...batch);

            offset += batch.length;

            if (batch.length < limit) {
                break;
            }
        }

        return allTasks;
    };

    const myTasks = await fetchAllTasks({
        userId,
        employeeId,
        allowOwnPrivateAssignment: !isAdmin,
        listType: "my",
        isAdmin,
        isSuperAdmin,
    });

    let teamTasks = [];

    if (this.hasPermission(actor, "tasks.team.read") || isAdmin) {
        teamTasks = await fetchAllTasks({
            userId,
            employeeId,
            listType: "team",
            isAdmin,
            isSuperAdmin,
        });
    }

    // Duplicate tasks remove.
    const uniqueTasks = new Map();

    [...myTasks, ...teamTasks].forEach((task) => {
        uniqueTasks.set(Number(task.id), task);
    });

    const calendarTasks = [];

    for (const task of uniqueTasks.values()) {
        // Completed parent task saglya employees sathi hide.
        if (
            task.status === "Completed" ||
            task.completed_at
        ) {
            continue;
        }

        if (!task.due_date) {
            continue;
        }

        const assignees = Array.isArray(task.assignees)
            ? task.assignees
            : [];

        let assignmentDate = null;

        if (employeeId) {
            // Employee la tyachya swatachya assignment date pasun task disel.
            const ownAssignment = assignees.find(
                (assignee) =>
                    Number(assignee.employee_id) === Number(employeeId) &&
                    assignee.is_active !== false
            );

            assignmentDate = ownAssignment?.assigned_at || null;
        } else {
            // Admin / Super Admin sathi earliest active assignment.
            const activeAssignments = assignees
                .filter((assignee) => assignee.is_active !== false)
                .map((assignee) => assignee.assigned_at)
                .filter(Boolean)
                .sort(
                    (a, b) => new Date(a).getTime() - new Date(b).getTime()
                );

            assignmentDate = activeAssignments[0] || null;
        }

        // Unassigned own Private tasks sathi fallback.
        assignmentDate =
            assignmentDate ||
            task.start_date ||
            task.created_at;

        if (!assignmentDate) {
            continue;
        }

        // Calendar frontend la assignment date provide kara.
        calendarTasks.push({
            ...task,
            calendar_assigned_at: assignmentDate,
        });
    }

    return calendarTasks.sort((a, b) => {
        return (
            new Date(a.due_date).getTime() -
            new Date(b.due_date).getTime()
        );
    });
}


    // ========================================================
    // 20. DASHBOARD
    // ========================================================
static async getDashboardSummary(actor) {
    this.requirePermission(actor, "tasks.reports.read");

    // SUPER_ADMIN: all reports data
    if (this.isSuperAdmin(actor)) {
        return TaskModel.getDashboardSummary();
    }

    // ADMIN: all employee + admin data,
    // excluding SUPER_ADMIN's own private unassigned tasks.
    if (this.getRoles(actor).includes("ADMIN")) {
        return TaskModel.getDashboardSummary({
            excludeSuperAdmin: true,
        });
    }

    // EMPLOYEE: own tasks only
    this.requirePermission(actor, "tasks.read");

    const employeeId = await this.getEmployeeId(actor);

    return TaskModel.getDashboardSummary({
        userId: employeeId,
    });
}

    // ========================================================
    // 21. REPORTS
    // ========================================================
static async getEmployeeReport(actor) {
    this.requirePermission(actor, "tasks.reports.read");

    if (this.isSuperAdmin(actor)) {
        return TaskModel.getEmployeeTaskReport();
    }

    if (this.getRoles(actor).includes("ADMIN")) {
        return TaskModel.getEmployeeTaskReport();
    }

    const employeeId = await this.getEmployeeId(actor);

    return TaskModel.getEmployeeTaskReport(employeeId);
}
static async getPriorityReport(actor) {
    this.requirePermission(actor, "tasks.reports.read");

    if (this.isSuperAdmin(actor)) {
        return TaskModel.getPriorityReport();
    }

    if (this.getRoles(actor).includes("ADMIN")) {
        return TaskModel.getPriorityReport({
            excludeSuperAdmin: true,
        });
    }

    const employeeId = await this.getEmployeeId(actor);

    return TaskModel.getPriorityReport({
        employeeId,
    });
}
static async getTaskReportData(filters, actor) {
    this.requirePermission(actor, "tasks.reports.read");

    const selectedEmployeeId = filters.employeeId
        ? Number(filters.employeeId)
        : null;

    if (
        selectedEmployeeId !== null &&
        (!Number.isInteger(selectedEmployeeId) || selectedEmployeeId <= 0)
    ) {
        throw new Error("Invalid employee selected.");
    }

    // SUPER ADMIN: all reports
    if (this.isSuperAdmin(actor)) {
        return TaskModel.getTasks({
            ...filters,
            employeeId: selectedEmployeeId,
            reportScope: "all",
            limit: 10000,
            offset: 0,
        });
    }

    if (selectedEmployeeId !== null) {
    const employees = await TaskModel.getEmployeeOptions();

    const employeeExists = employees.some(
        (employee) => Number(employee.id) === selectedEmployeeId
    );

    if (!employeeExists) {
        throw new Error("Selected employee is not active or does not exist.");
    }
}

    // ADMIN: own report + employee reports.
    // Other ADMIN and SUPER_ADMIN-created tasks are excluded
    // unless they are assigned to the selected employee.
    if (this.getRoles(actor).includes("ADMIN")) {
        return TaskModel.getTasks({
            ...filters,
            userId: this.getUserId(actor),
            employeeId: selectedEmployeeId,
            reportScope: "admin",
            limit: 10000,
            offset: 0,
        });
    }

    // EMPLOYEE: existing behavior remains unchanged
    const employeeId = await this.getEmployeeId(actor);

    return TaskModel.getTasks({
        ...filters,
        employeeId,
        listType: "team",
        reportScope: "employee",
        limit: 10000,
        offset: 0,
    });
}
    // ========================================================
    // 22. RECURRING TASK RULES
    // ========================================================

    static async createRecurringRule(data, actor) {
        this.requirePermission(actor, "tasks.manage_recurring");

        const allowedFrequencies = [
            "daily",
            "weekly",
            "monthly",
        ];

        if (!allowedFrequencies.includes(data.frequency)) {
            throw new Error("Invalid recurring frequency.");
        }

        if (!data.start_date) {
            throw new Error("Recurring start date is required.");
        }

        if (
            data.interval_value !== undefined &&
            (
                !Number.isInteger(Number(data.interval_value)) ||
                Number(data.interval_value) < 1
            )
        ) {
            throw new Error("Recurring interval must be a positive integer.");
        }

        if (
            data.frequency === "weekly" &&
            data.weekdays !== undefined &&
            (
                !Array.isArray(data.weekdays) ||
                data.weekdays.some(
                    (day) =>
                        !Number.isInteger(day) ||
                        day < 0 ||
                        day > 6
                )
            )
        ) {
            throw new Error("Invalid recurring weekdays.");
        }

        if (
            data.frequency === "monthly" &&
            data.day_of_month !== undefined &&
            (
                !Number.isInteger(data.day_of_month) ||
                data.day_of_month < 1 ||
                data.day_of_month > 31
            )
        ) {
            throw new Error("Invalid monthly day.");
        }

        return TaskModel.createRecurringRule(
            data,
            this.getUserId(actor)
        );
    }

    // ========================================================
    // 23. RECURRING RULES READY TO RUN
    // ========================================================

    static async getRecurringRules(actor) {
        this.requirePermission(actor, "tasks.manage_recurring");

        return TaskModel.getRecurringRules();
    }

    static async updateRecurringRun(ruleId, nextRunAt, actor) {
        this.requirePermission(actor, "tasks.manage_recurring");

        const nextDate = new Date(nextRunAt);

        if (Number.isNaN(nextDate.getTime())) {
            throw new Error("Invalid next recurring date.");
        }

        return TaskModel.updateRecurringRun(
            this.validateId(ruleId, "Recurring rule ID"),
            nextDate
        );
    }
}

module.exports = TaskService;
