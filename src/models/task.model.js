
const pool = require("../config/db");

const {
    emitTaskNotification,
} = require("../services/task-notification-socket");

// ============================================================
// TASK ASSIGNMENT NOTIFICATION HELPER
// Employee ID -> Login User ID mapping
// ============================================================


async function createAssignmentNotifications(client, taskId) {
    const result = await client.query(
        `
        INSERT INTO public.task_notifications (
            user_id,
            task_id,
            notification_type,
            title,
            message,
            dedupe_key
        )
        SELECT
            recipient.id,
            t.id,
            'task_assigned',
            'New task assigned',
            FORMAT(
                '%s assigned you "%s" on %s.',
                COALESCE(assigner.full_name, 'An administrator'),
                t.title,
                TO_CHAR(
                    ta.assigned_at,
                    'DD Mon YYYY, HH12:MI AM'
                )
            ),
            'task_assigned:' || ta.id::TEXT || ':' ||
                EXTRACT(EPOCH FROM ta.assigned_at)::TEXT
        FROM public.task_assignees ta
        INNER JOIN public.tasks t
            ON t.id = ta.task_id
        INNER JOIN public.employees e
            ON e.id = ta.employee_id
        LEFT JOIN public.users assigner
            ON assigner.id = ta.assigned_by
        JOIN LATERAL (
            SELECT u.id
            FROM public.users u
            WHERE u.status = 'active'
              AND u.account_status = 'approved'
              AND u.is_deleted = FALSE
              AND (
                    u.employee_id = e.id
                    OR (
                        u.employee_id IS NULL
                        AND LOWER(BTRIM(u.email)) =
                            LOWER(BTRIM(e.email))
                        AND (
                            SELECT COUNT(*)
                            FROM public.employees matched
                            WHERE LOWER(BTRIM(matched.email)) =
                                  LOWER(BTRIM(e.email))
                        ) = 1
                    )
              )
            ORDER BY
                CASE
                    WHEN u.employee_id = e.id THEN 0
                    ELSE 1
                END,
                u.id
            LIMIT 1
        ) recipient ON TRUE
        WHERE ta.task_id = $1
          AND ta.is_active = TRUE
        ON CONFLICT (dedupe_key)
        WHERE dedupe_key IS NOT NULL
        DO NOTHING
        RETURNING *
        `,
        [taskId]
    );

    // Store only newly inserted notifications.
    // They will be emitted after transaction COMMIT.
    if (result.rows.length > 0) {
        if (!client.pendingTaskNotifications) {
            client.pendingTaskNotifications = [];
        }

        client.pendingTaskNotifications.push(...result.rows);
    }
}



// ============================================================
// TASK MODEL
// Rockstar CRM - Task Management
// ============================================================

const TaskModel = {

    // ========================================================
    // DATABASE TRANSACTION HELPER
    // ========================================================


async transaction(callback) {
    const client = await pool.connect();

    client.pendingTaskNotifications = [];

    try {
        await client.query("BEGIN");

        const result = await callback(client);

        await client.query("COMMIT");

        // Emit notifications only after successful COMMIT.
        for (const notification of client.pendingTaskNotifications) {
            try {
                emitTaskNotification(notification);
            } catch (socketError) {
                console.error(
                    "Task notification socket emit failed:",
                    socketError.message
                );
            }
        }

        return result;
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            console.error(
                "Task transaction rollback failed:",
                rollbackError.message
            );
        }

        throw error;
    } finally {
        client.release();
    }
},

    // ========================================================
    // 1. CREATE TASK
    // ========================================================

    async createTask(data, userId) {
        return this.transaction(async (client) => {
            const {
                title,
                description,
                priority = "Medium",
                status = "To Do",
                visibility = "team",
                list_id = null,
                start_date = null,
                due_date = null,
                related_type = null,
                related_id = null,
                require_subtasks_completion = false,
                require_completion_remarks = false,
                assignee_ids = [],
                subtasks = [],
                recurring_rule_id = null,
            } = data;

            const taskResult = await client.query(
                `
                INSERT INTO public.tasks (
                    title,
                    description,
                    priority,
                    status,
                    visibility,
                    created_by,
                    list_id,
                    start_date,
                    due_date,
                    related_type,
                    related_id,
                    require_subtasks_completion,
                    require_completion_remarks,
                    recurring_rule_id
                )
                VALUES (
                    $1, $2, $3, $4, $5, $6, $7,
                    $8, $9, $10, $11, $12, $13, $14
                )
                RETURNING *
                `,
                [
                    title,
                    description || null,
                    priority,
                    status,
                    visibility,
                    userId,
                    list_id,
                    start_date,
                    due_date,
                    related_type,
                    related_id,
                    require_subtasks_completion,
                    require_completion_remarks,
                    recurring_rule_id,
                ]
            );

            const task = taskResult.rows[0];

            // Assign employees
            for (const employeeId of [...new Set(assignee_ids)]) {
                await client.query(
                    `
                    INSERT INTO public.task_assignees (
                        task_id,
                        employee_id,
                        assigned_by
                    )
                    VALUES ($1, $2, $3)
                    ON CONFLICT (task_id, employee_id)
                    DO UPDATE SET
                        is_active = TRUE,
                        assigned_by = EXCLUDED.assigned_by,
                        assigned_at = NOW()
                    `,
                    [task.id, employeeId, userId]
                );
            }
            await createAssignmentNotifications(client, task.id);

            // Create subtasks
            // Create subtasks
            for (let index = 0; index < subtasks.length; index++) {
                const subtask = subtasks[index];

                await client.query(
                    `
                    INSERT INTO public.task_subtasks (
                        task_id,
                        title,
                        description,
                        sort_order,
                        is_required,
                        priority,
                        created_by
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, $7)
                    `,
                    [
                        task.id,
                        subtask.title,
                        subtask.description || null,
                        index,
                        subtask.is_required !== false,
                        subtask.priority || "Medium",
                        userId,
                    ]
                );
            }

            // Activity history
            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, $3, $4)
                `,
                [
                    task.id,
                    userId,
                    "created",
                    "Task created",
                ]
            );

            return task;
        });
    },

    // ========================================================
    // 2. GET TASK BY ID
    // ========================================================

    async getTaskById(taskId) {
        const result = await pool.query(
            `
            SELECT
                t.*,

creator.id AS creator_user_id,
creator.full_name AS creator_name,

                COALESCE(
                    (
                        SELECT JSON_AGG(
                            JSON_BUILD_OBJECT(
                                'id', ta.id,
                                'employee_id', ta.employee_id,
                                'assigned_by', ta.assigned_by,
                                'assigned_at', ta.assigned_at,
                                'is_active', ta.is_active
                            )
                        )
                        FROM public.task_assignees ta
                        WHERE ta.task_id = t.id
                          AND ta.is_active = TRUE
                    ),
                    '[]'::JSON
                ) AS assignees,

                COALESCE(
                    (
                        SELECT JSON_AGG(
                            JSON_BUILD_OBJECT(
                                'id', ts.id,
                                'title', ts.title,
                                'description', ts.description,
                                'sort_order', ts.sort_order,
                                    'is_completed', ts.is_completed,
                                'is_required', ts.is_required,
                                'status', ts.status,
                                'priority', ts.priority,
                                'completed_by', ts.completed_by,
                                'completed_at', ts.completed_at
                            )
                            ORDER BY ts.sort_order
                        )
                        FROM public.task_subtasks ts
                        WHERE ts.task_id = t.id
                    ),
                    '[]'::JSON
                ) AS subtasks

            FROM public.tasks t

            LEFT JOIN public.users creator
                ON creator.id = t.created_by

            WHERE t.id = $1
              AND t.is_deleted = FALSE

            LIMIT 1
            `,
            [taskId]
        );
return result.rows[0] || null;
    },

    // ========================================================
    // 3. GET TASK LIST
    // ========================================================



    async getTasks(filters = {}) {
        const {
            userId,
            employeeId,
            listType,
            isAdmin = false,
            isSuperAdmin = false,
            reportScope = null,
            visibility,
            status,
            priority,
            listId,
            relatedType,
            relatedId,
            search,
            startDate,
endDate,
endDateExclusive,
overdue,
            limit = 50,
            offset = 0,
        } = filters;

        const conditions = ["t.is_deleted = FALSE"];
        const values = [];

        const addCondition = (condition, ...params) => {
            let index = 0;

            const sql = condition.replace(/\?/g, () => {
                if (index >= params.length) {
                    throw new Error("SQL parameter mismatch in task filter.");
                }

                values.push(params[index++]);
                return `$${values.length}`;
            });

            if (index !== params.length) {
                throw new Error("SQL parameter mismatch in task filter.");
            }

            conditions.push(sql);
        };

        // =========================================
        // MY TASKS
        // Only tasks created by logged-in user
        // =========================================
        if (listType === "my") {
            addCondition(
                `
            t.created_by = ?
            AND LOWER(t.visibility) = 'private'
            AND (
                NOT EXISTS (
                    SELECT 1
                    FROM public.task_assignees ta
                    WHERE ta.task_id = t.id
                      AND ta.is_active = TRUE
                )
                OR (
                    ? = TRUE
                    AND EXISTS (
                        SELECT 1
                        FROM public.task_assignees ta
                        WHERE ta.task_id = t.id
                          AND ta.employee_id = ?
                          AND ta.is_active = TRUE
                    )
                )
            )
            `,
                userId,
                filters.allowOwnPrivateAssignment === true,
                employeeId || null
            );
        }
        // =========================================
        // SUPER ADMIN TEAM TASKS
        // All Team tasks + visible Private tasks
        // =========================================
        else if (listType === "team" && isSuperAdmin) {
            addCondition(
                `
            (
                LOWER(t.visibility) = 'team'

                OR

(
    LOWER(t.visibility) = 'private'
    AND NOT EXISTS (
        SELECT 1
        FROM public.user_roles ur
        JOIN public.roles r
            ON r.id = ur.role_id
        WHERE ur.user_id = t.created_by
          AND r.is_active = TRUE
          AND r.code = 'SUPER_ADMIN'
    )
)
            )
            `,

            );
        }

        // =========================================
        // ADMIN TEAM TASKS
        // All Team tasks + Employee-created Private
        // =========================================

        else if (listType === "team" && isAdmin) {
            addCondition(
                `
            (
                LOWER(t.visibility) = 'team'

                OR

                (
                    LOWER(t.visibility) = 'private'
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.user_roles ur
                        JOIN public.roles r
                            ON r.id = ur.role_id
                        WHERE ur.user_id = t.created_by
                          AND r.is_active = TRUE
                          AND r.code IN ('ADMIN', 'SUPER_ADMIN')
                    )
                )
            )
            `
            );
        }

        // =========================================
        // EMPLOYEE TEAM TASKS
        // Only Team tasks assigned to employee
        // =========================================

        // =========================================
        // EMPLOYEE TEAM TASKS
        // =========================================
        else if (listType === "team" && employeeId) {
            addCondition(
                `
            LOWER(t.visibility) = 'team'
            AND EXISTS (
                SELECT 1
                FROM public.task_assignees ta
                WHERE ta.task_id = t.id
                  AND ta.employee_id = ?
                  AND ta.is_active = TRUE
            )
            `,
                employeeId
            );
        }
        // =========================================
// REPORTS - ADMIN VISIBILITY
// Exclude SUPER_ADMIN's own private tasks.
// Assigned employees' tasks remain visible.
// =========================================

if (reportScope === "admin") {
    addCondition(
        `
        (
            t.created_by = ?

            OR

            (
                NOT EXISTS (
                    SELECT 1
                    FROM public.user_roles ur
                    INNER JOIN public.roles r
                        ON r.id = ur.role_id
                    WHERE ur.user_id = t.created_by
                      AND r.is_active = TRUE
                      AND r.code IN ('ADMIN', 'SUPER_ADMIN')
                )
            )

            OR

            (
                ?::BIGINT IS NOT NULL
                AND EXISTS (
                    SELECT 1
                    FROM public.task_assignees ta
                    WHERE ta.task_id = t.id
                      AND ta.employee_id = ?
                      AND ta.is_active = TRUE
                )
            )
        )
        `,
        userId,
        employeeId || null,
        employeeId || null
    );
}

if (
    employeeId &&
    (reportScope === "admin" || reportScope === "all")
) {
    addCondition(
        `
        (
            EXISTS (
                SELECT 1
                FROM public.task_assignees ta
                WHERE ta.task_id = t.id
                  AND ta.employee_id = ?
                  AND ta.is_active = TRUE
            )

            OR

            (
                LOWER(COALESCE(t.visibility, 'team')) = 'private'
                AND EXISTS (
                    SELECT 1
                    FROM public.users report_creator
                    WHERE report_creator.id = t.created_by
                      AND report_creator.employee_id = ?
                )
            )
        )
        `,
        employeeId,
        employeeId
    );
}

       // =========================================
// REPORTS - EMPLOYEE VISIBILITY
// Only employee's assigned tasks + own Private tasks
// =========================================

if (reportScope === "employee") {
    if (!employeeId) {
        throw new Error("Employee ID is required for employee reports.");
    }

    addCondition(
        `
        (
            EXISTS (
                SELECT 1
                FROM public.task_assignees ta
                WHERE ta.task_id = t.id
                  AND ta.employee_id = ?
                  AND ta.is_active = TRUE
            )

            OR (
                LOWER(COALESCE(t.visibility, 'team')) = 'private'
                AND EXISTS (
                    SELECT 1
                    FROM public.users report_creator
                    WHERE report_creator.id = t.created_by
                      AND report_creator.employee_id = ?
                )
            )
        )
        `,
        employeeId,
        employeeId
    );
}

        if (status) {
            addCondition("t.status = ?", status);
        }

        if (priority) {
            addCondition("t.priority = ?", priority);
        }

        if (!listType && visibility) {
            addCondition("t.visibility = ?", visibility);
        }

        if (listId) {
            addCondition("t.list_id = ?", listId);
        }

        if (relatedType) {
            addCondition("t.related_type = ?", relatedType);
        }

        if (relatedId) {
            addCondition("t.related_id = ?", relatedId);
        }

        if (search) {
            addCondition(
                "(t.title ILIKE ? OR t.description ILIKE ?)",
                `%${search}%`,
                `%${search}%`
            );
        }

        if (startDate) {
            addCondition("t.due_date >= ?", startDate);
        }

if (endDateExclusive) {
    addCondition("t.due_date < ?", endDateExclusive);
} else if (endDate) {
    addCondition("t.due_date <= ?", endDate);
}

        if (overdue === true || overdue === "true") {
            conditions.push(`
            (
                t.due_date < NOW()
                AND t.status NOT IN ('Completed', 'Cancelled')
            )
        `);
        }

      const maxLimit = reportScope ? 10000 : 200;

values.push(
    Math.min(
        Math.max(Number(limit) || 50, 1),
        maxLimit
    )
);
        const limitParam = `$${values.length}`;

        values.push(Math.max(Number(offset) || 0, 0));
        const offsetParam = `$${values.length}`;

        const query = `
        SELECT
            t.*,

creator.id AS creator_user_id,
creator.full_name AS creator_name,
creator.employee_id AS creator_employee_id,

COALESCE(
    (
        SELECT r.code
        FROM public.user_roles ur
        INNER JOIN public.roles r
            ON r.id = ur.role_id
        WHERE ur.user_id = creator.id
          AND r.is_active = TRUE
        ORDER BY
            CASE r.code
                WHEN 'SUPER_ADMIN' THEN 1
                WHEN 'ADMIN' THEN 2
                ELSE 3
            END
        LIMIT 1
    ),
    'EMPLOYEE'
) AS creator_role,

EXISTS (
    SELECT 1
    FROM public.user_roles ur
    INNER JOIN public.roles r
        ON r.id = ur.role_id
    WHERE ur.user_id = t.created_by
      AND r.is_active = TRUE
      AND r.code = 'SUPER_ADMIN'
) AS creator_is_super_admin,

            COALESCE(
                (
                    SELECT JSON_AGG(
                        JSON_BUILD_OBJECT(
                        'is_super_admin',
EXISTS (
    SELECT 1
    FROM public.users au
    INNER JOIN public.user_roles ur
        ON ur.user_id = au.id
    INNER JOIN public.roles r
        ON r.id = ur.role_id
    WHERE au.employee_id = ta.employee_id
      AND r.is_active = TRUE
      AND r.code = 'SUPER_ADMIN'
),
                            'id', ta.id,
                            'task_id', ta.task_id,
                            'employee_id', ta.employee_id,
                            'employee_name', e.employee_name,
                            'employee_code', e.employee_code,
                            'assigned_by', ta.assigned_by,
                            'assigned_by_name', assigner.full_name,
                            'assigned_at', ta.assigned_at,
                            'is_active', ta.is_active
                        )
                        ORDER BY ta.assigned_at ASC
                    )
                    FROM public.task_assignees ta

                    LEFT JOIN public.employees e
                        ON e.id = ta.employee_id

                    LEFT JOIN public.users assigner
                        ON assigner.id = ta.assigned_by

                    WHERE ta.task_id = t.id
                      AND ta.is_active = TRUE
                ),
                '[]'::JSON
            ) AS assignees,

                      (
                SELECT COUNT(*)::INTEGER
                FROM public.task_subtasks ts
                WHERE ts.task_id = t.id
            ) AS total_subtasks,

            (
                SELECT COUNT(*)::INTEGER
                FROM public.task_subtasks ts
                WHERE ts.task_id = t.id
                  AND ts.is_completed = TRUE
            ) AS completed_subtasks

        FROM public.tasks t

        LEFT JOIN public.users creator
            ON creator.id = t.created_by

        WHERE ${conditions.join(" AND ")}

        ORDER BY
            CASE t.priority
                WHEN 'Urgent' THEN 1
                WHEN 'High' THEN 2
                WHEN 'Medium' THEN 3
                WHEN 'Low' THEN 4
            END,
            t.due_date ASC NULLS LAST,
            t.created_at DESC

        LIMIT ${limitParam}
        OFFSET ${offsetParam}
    `;

        const result = await pool.query(query, values);

        return result.rows;
    },


    // ========================================================
    // 4. UPDATE TASK
    // ========================================================


    async updateTask(taskId, data, userId) {
        const allowedFields = [
            "title",
            "description",
            "priority",
            "status",
            "visibility",
            "list_id",
            "start_date",
            "due_date",
            "related_type",
            "related_id",
            "require_subtasks_completion",
            "require_completion_remarks",
            "completion_remarks",
            "review_status",
            "reviewed_by",
            "reviewed_at",
            "review_remarks",
        ];

        const hasAssigneeUpdate =
            Object.prototype.hasOwnProperty.call(data, "assignee_ids");

        return this.transaction(async (client) => {
            const existing = await client.query(
                `
            SELECT *
            FROM public.tasks
            WHERE id = $1
              AND is_deleted = FALSE
            FOR UPDATE
            `,
                [taskId]
            );

            if (!existing.rows.length) {
                return null;
            }

            const oldTask = existing.rows[0];

            const fields = [];
            const values = [];

            for (const field of allowedFields) {
                if (Object.prototype.hasOwnProperty.call(data, field)) {
                    values.push(data[field]);

                    fields.push(
                        `${field} = $${values.length}`
                    );
                }
            }

            let newTask = oldTask;

            // Update main task fields when supplied.
            if (fields.length > 0) {
                if (data.status === "Completed") {
                    values.push(new Date());
                    fields.push(`completed_at = $${values.length}`);
                } else if (
                    data.status &&
                    data.status !== "Completed"
                ) {
                    fields.push("completed_at = NULL");
                }

                values.push(taskId);

                const updated = await client.query(
                    `
                UPDATE public.tasks
                SET ${fields.join(", ")}
                WHERE id = $${values.length}
                RETURNING *
                `,
                    values
                );

                newTask = updated.rows[0];

                // Record changed task fields.
                for (const field of allowedFields) {
                    if (
                        Object.prototype.hasOwnProperty.call(data, field) &&
                        oldTask[field] !== data[field]
                    ) {
                        await client.query(
                            `
                        INSERT INTO public.task_activity_logs (
                            task_id,
                            user_id,
                            action,
                            field_name,
                            old_value,
                            new_value
                        )
                        VALUES ($1, $2, 'updated', $3, $4, $5)
                        `,
                            [
                                taskId,
                                userId,
                                field,
                                oldTask[field] == null
                                    ? null
                                    : String(oldTask[field]),
                                data[field] == null
                                    ? null
                                    : String(data[field]),
                            ]
                        );
                    }
                }
            }

            // Synchronize active assignees.
            if (hasAssigneeUpdate) {
                const requestedIds = [
                    ...new Set(data.assignee_ids.map(Number))
                ];

                const currentResult = await client.query(
                    `
                SELECT employee_id
                FROM public.task_assignees
                WHERE task_id = $1
                  AND is_active = TRUE
                FOR UPDATE
                `,
                    [taskId]
                );

                const currentIds = currentResult.rows.map(
                    (row) => Number(row.employee_id)
                );

                const requestedSet = new Set(requestedIds);
                const currentSet = new Set(currentIds);

                const removedIds = currentIds.filter(
                    (id) => !requestedSet.has(id)
                );

                const addedIds = requestedIds.filter(
                    (id) => !currentSet.has(id)
                );

                // Deactivate removed employees; preserve history.
                if (removedIds.length > 0) {
                    await client.query(
                        `
                    UPDATE public.task_assignees
                    SET is_active = FALSE
                    WHERE task_id = $1
                      AND employee_id = ANY($2::bigint[])
                      AND is_active = TRUE
                    `,
                        [taskId, removedIds]
                    );
                }

                // Add new employees or reactivate previous assignments.
                for (const employeeId of addedIds) {
                    await client.query(
                        `
                    INSERT INTO public.task_assignees (
                        task_id,
                        employee_id,
                        assigned_by
                    )
                    VALUES ($1, $2, $3)
                    ON CONFLICT (task_id, employee_id)
                    DO UPDATE SET
                        is_active = TRUE,
                        assigned_by = EXCLUDED.assigned_by,
                        assigned_at = NOW()
                    `,
                        [taskId, employeeId, userId]
                    );
                }

                // Notify newly assigned employees using their actual login User IDs.
if (addedIds.length > 0) {
    await createAssignmentNotifications(client, taskId);
}

                // Record assignment activity only when something changed.
                if (addedIds.length > 0 || removedIds.length > 0) {
                    const descriptions = [];

                    if (addedIds.length > 0) {
                        descriptions.push(
                            `Added employees: ${addedIds.join(", ")}`
                        );
                    }

                    if (removedIds.length > 0) {
                        descriptions.push(
                            `Removed employees: ${removedIds.join(", ")}`
                        );
                    }

                    await client.query(
                        `
                    INSERT INTO public.task_activity_logs (
                        task_id,
                        user_id,
                        action,
                        description
                    )
                    VALUES ($1, $2, 'reassigned', $3)
                    `,
                        [
                            taskId,
                            userId,
                            descriptions.join("; ")
                        ]
                    );
                }
            }

            return newTask;
        });
    },


    // ========================================================
    // 5. DELETE TASK - SOFT DELETE
    // ========================================================

    async deleteTask(taskId, userId) {
        return this.transaction(async (client) => {
            const result = await client.query(
                `
                UPDATE public.tasks
                SET
                    is_deleted = TRUE,
                    deleted_at = NOW()
                WHERE id = $1
                  AND is_deleted = FALSE
                RETURNING *
                `,
                [taskId]
            );

            if (!result.rows.length) {
                return null;
            }
        

            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, 'deleted', 'Task deleted')
                `,
                [taskId, userId]
            );

            return result.rows[0];
        });
    },

    // ========================================================
    // 6. ASSIGN EMPLOYEES
    // ========================================================

    async assignEmployees(taskId, employeeIds, userId) {
        return this.transaction(async (client) => {
            const task = await client.query(
                `
                SELECT id
                FROM public.tasks
                WHERE id = $1
                  AND is_deleted = FALSE
                FOR UPDATE
                `,
                [taskId]
            );

            if (!task.rows.length) {
                return null;
            }

            const uniqueIds = [...new Set(employeeIds)];

            for (const employeeId of uniqueIds) {
                const assignment = await client.query(
                    `
                    INSERT INTO public.task_assignees (
                        task_id,
                        employee_id,
                        assigned_by
                    )
                    VALUES ($1, $2, $3)
                    ON CONFLICT (task_id, employee_id)
                    DO UPDATE SET
                        is_active = TRUE,
                        assigned_by = EXCLUDED.assigned_by,
                        assigned_at = NOW()
                    RETURNING *
                    `,
                    [taskId, employeeId, userId]
                );
            }

            // Notify all active assignees. Duplicate notifications are prevented.
await createAssignmentNotifications(client, taskId);

            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, 'assigned', 'Employees assigned to task')
                `,
                [taskId, userId]
            );

            const result = await client.query(
                `
                SELECT *
                FROM public.task_assignees
                WHERE task_id = $1
                  AND is_active = TRUE
                `,
                [taskId]
            );

            return result.rows;
        });
    },

    // ========================================================
    // 7. REMOVE EMPLOYEE ASSIGNMENT
    // ========================================================

    async removeAssignee(taskId, employeeId, userId) {
        return this.transaction(async (client) => {
            const result = await client.query(
                `
                UPDATE public.task_assignees
                SET is_active = FALSE
                WHERE task_id = $1
                  AND employee_id = $2
                  AND is_active = TRUE
                RETURNING *
                `,
                [taskId, employeeId]
            );

            if (!result.rows.length) {
                return null;
            }

            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, 'reassigned', 'Employee removed from task')
                `,
                [taskId, userId]
            );

            return result.rows[0];
        });
    },

    // ========================================================
    // 8. GET TASK ASSIGNEES
    // ========================================================

    async getAssignees(taskId) {
        const result = await pool.query(
            `
        SELECT
            ta.*,
            e.employee_name,
            e.employee_code
        FROM public.task_assignees ta
        LEFT JOIN public.employees e
            ON e.id = ta.employee_id
        WHERE ta.task_id = $1
          AND ta.is_active = TRUE
        ORDER BY ta.assigned_at ASC
        `,
            [taskId]
        );

        return result.rows;
    },

        // ========================================================
    // GET LOGIN USER IDS FOR TASK ASSIGNEES
    // ========================================================

    async getTaskReminderRecipients(taskId) {
        const result = await pool.query(
            `
            SELECT DISTINCT
                recipient.id AS user_id

            FROM public.task_assignees ta

            INNER JOIN public.employees e
                ON e.id = ta.employee_id

            JOIN LATERAL (
                SELECT u.id
                FROM public.users u
                WHERE u.status = 'active'
                  AND u.account_status = 'approved'
                  AND u.is_deleted = FALSE
                  AND (
                        u.employee_id = e.id

                        OR (
                            u.employee_id IS NULL
                            AND LOWER(BTRIM(u.email)) =
                                LOWER(BTRIM(e.email))
                            AND (
                                SELECT COUNT(*)
                                FROM public.employees matched
                                WHERE LOWER(BTRIM(matched.email)) =
                                      LOWER(BTRIM(e.email))
                            ) = 1
                        )
                  )
                ORDER BY
                    CASE
                        WHEN u.employee_id = e.id THEN 0
                        ELSE 1
                    END,
                    u.id
                LIMIT 1
            ) recipient ON TRUE

            WHERE ta.task_id = $1
              AND ta.is_active = TRUE

            ORDER BY recipient.id
            `,
            [taskId]
        );

        return result.rows.map((row) => Number(row.user_id));
    },

async getEmployeeOptions() {
    const result = await pool.query(`
        SELECT
            id,
            employee_name,
            employee_code
        FROM public.employees
        WHERE LOWER(TRIM(COALESCE(status, ''))) = 'active'
        ORDER BY employee_name ASC, id ASC
    `);

    return result.rows;
},

    // ========================================================
    // 9. CREATE SUBTASK
    // ========================================================

    async createSubtask(taskId, data, userId) {
        const allowedPriorities = ["Urgent", "High", "Medium", "Low"];
        const priority = data.priority || "Medium";

        if (!allowedPriorities.includes(priority)) {
            throw new Error("Invalid subtask priority.");
        }

        const result = await pool.query(
            `
            INSERT INTO public.task_subtasks (
                task_id,
                title,
                description,
                sort_order,
                is_required,
                priority,
                created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *
            `,
            [
                taskId,
                data.title,
                data.description || null,
                data.sort_order ?? 0,
                data.is_required ?? true,
                priority,
                userId,
            ]
        );

        return result.rows[0];
    },

    // ========================================================
    // 10. GET SUBTASKS
    // ========================================================

    async getSubtasks(taskId) {
        const result = await pool.query(
            `
            SELECT *
            FROM public.task_subtasks
            WHERE task_id = $1
            ORDER BY sort_order ASC, id ASC
            `,
            [taskId]
        );

        return result.rows;
    },

    async getSubtaskById(subtaskId) {
        const result = await pool.query(
            `
        SELECT *
        FROM public.task_subtasks
        WHERE id = $1
        LIMIT 1
        `,
            [subtaskId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 11. UPDATE SUBTASK
    // ========================================================

    async updateSubtask(subtaskId, data, userId) {
        if (
            Object.prototype.hasOwnProperty.call(data, "priority") &&
            !["Urgent", "High", "Medium", "Low"].includes(data.priority)
        ) {
            throw new Error("Invalid subtask priority.");
        }

        return this.transaction(async (client) => {
            const allowedFields = [
                "title",
                "description",
                "sort_order",
                "is_required",
                "priority",
                "status",
                "is_completed",
                "completed_by",
                "completed_at"
            ];

            const fields = [];
            const values = [];

            for (const field of allowedFields) {
                if (Object.prototype.hasOwnProperty.call(data, field)) {
                    values.push(data[field]);
                    fields.push(`${field} = $${values.length}`);
                }
            }

            if (!fields.length) {
                return null;
            }

            values.push(subtaskId);

            const result = await client.query(
                `
            UPDATE public.task_subtasks
            SET ${fields.join(", ")}
            WHERE id = $${values.length}
            RETURNING *
            `,
                values
            );

            if (!result.rows.length) {
                return null;
            }

            const subtask = result.rows[0];

            if (data.status !== undefined) {
                const progressResult = await client.query(
                    `
                SELECT
                    COUNT(*)::INTEGER AS total,
                    COUNT(*) FILTER (
                        WHERE status = 'Completed'
                    )::INTEGER AS completed
                FROM public.task_subtasks
                WHERE task_id = $1
                `,
                    [subtask.task_id]
                );

                const total = progressResult.rows[0].total;
                const completed = progressResult.rows[0].completed;

                if (total > 0) {
                    const parentStatus =
                        total === completed
                            ? "Completed"
                            : "In Progress";

                    await client.query(
                        `
    UPDATE public.tasks
    SET
        status = $1,
        completed_at = CASE
            WHEN $2::BOOLEAN THEN NOW()
            ELSE NULL
        END,
        updated_at = NOW()
    WHERE id = $3
      AND is_deleted = FALSE
    `,
                        [
                            parentStatus,
                            parentStatus === "Completed",
                            subtask.task_id
                        ]
                    );
                }

                await client.query(
                    `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, 'subtask_updated', $3)
                `,
                    [
                        subtask.task_id,
                        userId,
                        `Subtask status changed to ${data.status}`
                    ]
                );
            }

            return subtask;
        });
    },

    // ========================================================
    // 12. COMPLETE / UNCOMPLETE SUBTASK
    // ========================================================

    async toggleSubtask(subtaskId, isCompleted, userId) {
        return this.transaction(async (client) => {
            const result = await client.query(
                `
                UPDATE public.task_subtasks
                SET
                    is_completed = $1,
                    status = CASE
                        WHEN $1 = TRUE THEN 'Completed'
                        ELSE 'In Progress'
                    END,
                    completed_by = CASE
                        WHEN $1 = TRUE THEN $2
                        ELSE NULL
                    END,
                    completed_at = CASE
                        WHEN $1 = TRUE THEN NOW()
                        ELSE NULL
                    END
                WHERE id = $3
                RETURNING *
                `,
                [isCompleted, userId, subtaskId]
            );

            if (!result.rows.length) {
                return null;
            }

            const subtask = result.rows[0];

            // Sync parent task status based on ALL subtasks
            const progressResult = await client.query(
                `
                SELECT
                    COUNT(*)::INTEGER AS total,
                    COUNT(*) FILTER (
                        WHERE status = 'Completed'
                    )::INTEGER AS completed
                FROM public.task_subtasks
                WHERE task_id = $1
                `,
                [subtask.task_id]
            );

            const total = progressResult.rows[0].total;
            const completed = progressResult.rows[0].completed;

            if (total > 0) {
                const parentStatus =
                    total === completed ? "Completed" : "In Progress";

                await client.query(
                    `
    UPDATE public.tasks
    SET
        status = $1,
        completed_at = CASE
            WHEN $3::BOOLEAN = TRUE THEN NOW()
            ELSE NULL
        END,
        updated_at = NOW()
    WHERE id = $2
      AND is_deleted = FALSE
    `,
                    [
                        parentStatus,
                        subtask.task_id,
                        parentStatus === "Completed"
                    ]
                );
            }

            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, 'subtask_updated', $3)
                `,
                [
                    subtask.task_id,
                    userId,
                    isCompleted
                        ? "Subtask completed"
                        : "Subtask reopened",
                ]
            );

            return subtask;
        });
    },

    // ========================================================
    // 13. DELETE SUBTASK
    // ========================================================

    async deleteSubtask(subtaskId) {
        const result = await pool.query(
            `
            DELETE FROM public.task_subtasks
            WHERE id = $1
            RETURNING *
            `,
            [subtaskId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 14. TASK LISTS
    // ========================================================

    async createList(data, userId) {
        const result = await pool.query(
            `
            INSERT INTO public.task_lists (
                name,
                description,
                visibility,
                owner_user_id,
                created_by
            )
            VALUES ($1, $2, $3, $4, $4)
            RETURNING *
            `,
            [
                data.name,
                data.description || null,
                data.visibility || "private",
                userId,
            ]
        );

        return result.rows[0];
    },

    async getLists(userId) {
        const result = await pool.query(
            `
            SELECT DISTINCT tl.*
            FROM public.task_lists tl

            LEFT JOIN public.task_list_members tlm
                ON tlm.list_id = tl.id

            WHERE tl.is_deleted = FALSE
              AND (
                  tl.owner_user_id = $1
                  OR (
                      tl.visibility = 'team'
                      AND tlm.user_id = $1
                  )
              )

            ORDER BY tl.created_at DESC
            `,
            [userId]
        );

        return result.rows;
    },

    async updateList(listId, data, userId) {
        const result = await pool.query(
            `
            UPDATE public.task_lists
            SET
                name = COALESCE($1, name),
                description = COALESCE($2, description),
                visibility = COALESCE($3, visibility),
                updated_by = $4
            WHERE id = $5
              AND owner_user_id = $4
              AND is_deleted = FALSE
            RETURNING *
            `,
            [
                data.name ?? null,
                data.description ?? null,
                data.visibility ?? null,
                userId,
                listId,
            ]
        );

        return result.rows[0] || null;
    },

    async deleteList(listId, userId) {
        const result = await pool.query(
            `
            UPDATE public.task_lists
            SET
                is_deleted = TRUE,
                updated_by = $1
            WHERE id = $2
              AND owner_user_id = $1
              AND is_deleted = FALSE
            RETURNING *
            `,
            [userId, listId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 15. ADD LIST MEMBER
    // ========================================================

    async addListMember(listId, userId, addedBy, accessLevel = "view") {
        const result = await pool.query(
            `
            INSERT INTO public.task_list_members (
                list_id,
                user_id,
                added_by,
                access_level
            )
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (list_id, user_id)
            DO UPDATE SET access_level = EXCLUDED.access_level
            RETURNING *
            `,
            [listId, userId, addedBy, accessLevel]
        );

        return result.rows[0];
    },

    // ========================================================
    // 16. ADD COMMENT
    // ========================================================

    async addComment(taskId, userId, comment) {
        return this.transaction(async (client) => {
            const result = await client.query(
                `
                INSERT INTO public.task_comments (
                    task_id,
                    user_id,
                    comment
                )
                VALUES ($1, $2, $3)
                RETURNING *
                `,
                [taskId, userId, comment]
            );

            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, 'comment_added', 'New comment added')
                `,
                [taskId, userId]
            );

            return result.rows[0];
        });
    },

    // ========================================================
    // 17. GET COMMENTS
    // ========================================================

    async getComments(taskId) {
        const result = await pool.query(
            `
            SELECT *
            FROM public.task_comments
            WHERE task_id = $1
              AND is_deleted = FALSE
            ORDER BY created_at ASC
            `,
            [taskId]
        );

        return result.rows;
    },

    // ========================================================
    // 18. UPDATE COMMENT
    // ========================================================

    async updateComment(commentId, userId, comment) {
        const result = await pool.query(
            `
            UPDATE public.task_comments
            SET
                comment = $1,
                is_edited = TRUE,
                edited_at = NOW()
            WHERE id = $2
              AND user_id = $3
              AND is_deleted = FALSE
            RETURNING *
            `,
            [comment, commentId, userId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 19. DELETE COMMENT - SOFT DELETE
    // ========================================================

    async deleteComment(commentId, userId) {
        const result = await pool.query(
            `
            UPDATE public.task_comments
            SET is_deleted = TRUE
            WHERE id = $1
              AND user_id = $2
              AND is_deleted = FALSE
            RETURNING *
            `,
            [commentId, userId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 20. ADD ATTACHMENT
    // ========================================================

    async addAttachment(data) {
        const result = await pool.query(
            `
            INSERT INTO public.task_attachments (
                task_id,
                comment_id,
                uploaded_by,
                original_file_name,
                stored_file_name,
                file_path,
                mime_type,
                file_size
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING *
            `,
            [
                data.task_id,
                data.comment_id || null,
                data.uploaded_by,
                data.original_file_name,
                data.stored_file_name,
                data.file_path,
                data.mime_type || null,
                data.file_size || 0,
            ]
        );

        return result.rows[0];
    },

    // ========================================================
    // 21. GET ATTACHMENTS
    // ========================================================

    async getAttachments(taskId) {
        const result = await pool.query(
            `
            SELECT *
            FROM public.task_attachments
            WHERE task_id = $1
            ORDER BY created_at DESC
            `,
            [taskId]
        );

        return result.rows;
    },

    async getAttachmentById(attachmentId) {
        const result = await pool.query(
            `SELECT * FROM public.task_attachments WHERE id = $1`,
            [attachmentId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 22. DELETE ATTACHMENT
    // ========================================================

    async deleteAttachment(attachmentId) {
        const result = await pool.query(
            `
            DELETE FROM public.task_attachments
            WHERE id = $1
            RETURNING *
            `,
            [attachmentId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 23. CREATE NOTIFICATION
    // ========================================================


    async createNotification(data) {
        const result = await pool.query(
            `
            INSERT INTO public.task_notifications (
                user_id,
                task_id,
                notification_type,
                title,
                message,
                dedupe_key
            )
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (dedupe_key)
            WHERE dedupe_key IS NOT NULL
            DO NOTHING
            RETURNING *
            `,
            [
                data.user_id,
                data.task_id || null,
                data.notification_type,
                data.title,
                data.message || null,
                data.dedupe_key || null,
            ]
        );

        const notification = result.rows[0] || null;

if (notification) {
    try {
        emitTaskNotification(notification);
    } catch (socketError) {
        console.error(
            "Task notification socket emit failed:",
            socketError.message
        );
    }
}
return notification;
    },

    // ========================================================
    // 24. GET USER NOTIFICATIONS
    // ========================================================

    async getNotifications(userId, unreadOnly = false) {
        const result = await pool.query(
            `
            SELECT *
            FROM public.task_notifications
            WHERE user_id = $1
              AND ($2::BOOLEAN = FALSE OR is_read = FALSE)
            ORDER BY created_at DESC
            LIMIT 100
            `,
            [userId, unreadOnly]
        );

        return result.rows;
    },

    // ========================================================
    // 25. MARK NOTIFICATION READ
    // ========================================================

    async markNotificationRead(notificationId, userId) {
        const result = await pool.query(
            `
            UPDATE public.task_notifications
            SET
                is_read = TRUE,
                read_at = NOW()
            WHERE id = $1
              AND user_id = $2
            RETURNING *
            `,
            [notificationId, userId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 26. MARK ALL NOTIFICATIONS READ
    // ========================================================

    async markAllNotificationsRead(userId) {
        const result = await pool.query(
            `
            UPDATE public.task_notifications
            SET
                is_read = TRUE,
                read_at = NOW()
            WHERE user_id = $1
              AND is_read = FALSE
            RETURNING id
            `,
            [userId]
        );

        return result.rowCount;
    },

    // ========================================================
    // 27. CREATE REMINDER
    // ========================================================

    async createReminder(data) {
        const result = await pool.query(
            `
            INSERT INTO public.task_reminders (
                task_id,
                user_id,
                reminder_type,
                scheduled_at
            )
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (task_id, user_id, reminder_type)
            DO UPDATE SET
                scheduled_at = EXCLUDED.scheduled_at,
                is_sent = FALSE,
                sent_at = NULL
            RETURNING *
            `,
            [
                data.task_id,
                data.user_id,
                data.reminder_type,
                data.scheduled_at,
            ]
        );

        return result.rows[0];
    },

        // ========================================================
    // RESET DATE-BASED TASK REMINDERS
    // ========================================================

    async resetTaskDateReminders(taskId) {
        const result = await pool.query(
            `
            UPDATE public.task_reminders
            SET
                is_sent = TRUE,
                sent_at = COALESCE(sent_at, NOW())
            WHERE task_id = $1
              AND reminder_type IN (
                  'task_start_today',
                  '1_day_before',
                  'task_due_today'
              )
              AND is_sent = FALSE
            `,
            [taskId]
        );

        return result.rowCount;
    },

    // ========================================================
    // 28. GET PENDING REMINDERS
    // ========================================================

    async getPendingReminders() {
        const result = await pool.query(
            `
            SELECT
                tr.*,
                t.title,
                t.status,
                t.due_date

            FROM public.task_reminders tr

            INNER JOIN public.tasks t
                ON t.id = tr.task_id

            WHERE tr.is_sent = FALSE
              AND tr.scheduled_at <= NOW()
              AND t.is_deleted = FALSE
              AND t.status NOT IN ('Completed', 'Cancelled')

            ORDER BY tr.scheduled_at ASC
            LIMIT 200
            `
        );

        return result.rows;
    },

     
    // ========================================================
    // PROCESS DUE TASK REMINDERS
    // ========================================================

    async processDueReminders() {
        return this.transaction(async (client) => {
            const result = await client.query(
                `
                SELECT
                    tr.id AS reminder_id,
                    tr.user_id,
                    tr.task_id,
                    tr.reminder_type,
                    t.title,
                    t.status,
                    t.is_deleted

                FROM public.task_reminders tr

                INNER JOIN public.tasks t
                    ON t.id = tr.task_id

                WHERE tr.is_sent = FALSE
                  AND tr.scheduled_at <= NOW()
                  AND tr.reminder_type IN (
                      'task_start_today',
                      '1_day_before',
                      'task_due_today'
                  )

                ORDER BY tr.scheduled_at ASC

                LIMIT 200

                FOR UPDATE OF tr SKIP LOCKED
                `
            );

            let processed = 0;

            for (const reminder of result.rows) {
                let notificationType;
                let notificationTitle;
                let notificationMessage;

                if (
                    reminder.reminder_type === 'task_start_today'
                ) {
                    notificationType = 'task_starting_today';
                    notificationTitle = 'Task Starting Today';
                    notificationMessage =
                        `Your task "${reminder.title}" is starting today.`;
                } else if (
                    reminder.reminder_type === '1_day_before'
                ) {
                    notificationType = 'task_due_tomorrow';
                    notificationTitle = 'Task Due Tomorrow';
                    notificationMessage =
                        `Your task "${reminder.title}" is due tomorrow.`;
                } else if (
                    reminder.reminder_type === 'task_due_today'
                ) {
                    notificationType = 'task_due_today';
                    notificationTitle = 'Task Due Today';
                    notificationMessage =
                        `Your task "${reminder.title}" is due today.`;
                }

                // Completed, cancelled or deleted tasks should not
                // generate date-based notifications.
                               // Completed, cancelled or deleted tasks should not
                // generate date-based notifications.
                if (
                    !reminder.is_deleted &&
                    !["Completed", "Cancelled"].includes(reminder.status)
                ) {
                    const notificationResult = await client.query(
                        `
                        INSERT INTO public.task_notifications (
                            user_id,
                            task_id,
                            notification_type,
                            title,
                            message,
                            dedupe_key
                        )
                        VALUES ($1, $2, $3, $4, $5, $6)
                        ON CONFLICT (dedupe_key)
                        WHERE dedupe_key IS NOT NULL
                        DO NOTHING
                        RETURNING *
                        `,
                        [
                            reminder.user_id,
                            reminder.task_id,
                            notificationType,
                            notificationTitle,
                            notificationMessage,
                            `task_reminder:${reminder.reminder_id}`
                        ]
                    );

                    if (notificationResult.rows.length > 0) {
                        client.pendingTaskNotifications.push(
                            ...notificationResult.rows
                        );
                    }
                }

                // Mark reminder processed even if task was completed/cancelled.
                await client.query(
                    `
                    UPDATE public.task_reminders
                    SET
                        is_sent = TRUE,
                        sent_at = NOW()
                    WHERE id = $1
                    `,
                    [reminder.reminder_id]
                );

                processed++;
            }

            return processed;
        });
    },


    // ========================================================
    // 29. MARK REMINDER SENT
    // ========================================================

    async markReminderSent(reminderId) {
        const result = await pool.query(
            `
            UPDATE public.task_reminders
            SET
                is_sent = TRUE,
                sent_at = NOW()
            WHERE id = $1
            RETURNING *
            `,
            [reminderId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 30. TASK ACTIVITY HISTORY
    // ========================================================

    async getActivity(taskId) {
        const result = await pool.query(
            `
            SELECT *
            FROM public.task_activity_logs
            WHERE task_id = $1
            ORDER BY created_at DESC
            `,
            [taskId]
        );

        return result.rows;
    },

    // ========================================================
    // 31. CREATE TASK REVIEW
    // ========================================================

    async createReview(data) {
        return this.transaction(async (client) => {
            const result = await client.query(
                `
                INSERT INTO public.task_reviews (
                    task_id,
                    submitted_by,
                    status,
                    submission_remarks
                )
                VALUES ($1, $2, 'pending', $3)
                RETURNING *
                `,
                [
                    data.task_id,
                    data.submitted_by,
                    data.submission_remarks || null,
                ]
            );

            await client.query(
                `
                UPDATE public.tasks
                SET review_status = 'pending'
                WHERE id = $1
                `,
                [data.task_id]
            );

            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, 'review_requested', 'Task submitted for review')
                `,
                [data.task_id, data.submitted_by]
            );

            return result.rows[0];
        });
    },

    // ========================================================
    // 32. REVIEW TASK
    // ========================================================



    async reviewTask(data) {
        return this.transaction(async (client) => {
            const result = await client.query(
                `
                UPDATE public.task_reviews
                SET
                    status = $1,
                    reviewed_by = $2,
                    review_remarks = $3,
                    reviewed_at = NOW()
                WHERE id = $4
                  AND status = 'pending'
                RETURNING *
                `,
                [
                    data.status,
                    data.reviewed_by,
                    data.review_remarks || null,
                    data.review_id,
                ]
            );

            if (!result.rows.length) {
                return null;
            }

            const review = result.rows[0];

            // Approval deny करण्यापूर्वी all subtasks Completed आहेत का ते check करा.
            if (data.status === "approved") {
                const progressResult = await client.query(
                    `
                    SELECT
                        COUNT(*)::INTEGER AS total,
                        COUNT(*) FILTER (
                            WHERE status = 'Completed'
                        )::INTEGER AS completed
                    FROM public.task_subtasks
                    WHERE task_id = $1
                    `,
                    [review.task_id]
                );

                const total = Number(progressResult.rows[0].total);
                const completed = Number(progressResult.rows[0].completed);

                if (total !== completed) {
                    throw new Error(
                        `Task cannot be approved. Complete all subtasks first (${completed}/${total} completed).`
                    );
                }
            }

            await client.query(
                `
                UPDATE public.tasks
                SET
                    review_status = $1,
                    reviewed_by = $2,
                    reviewed_at = NOW(),
                    review_remarks = $3,
                    status = CASE
                        WHEN $1 = 'approved' THEN 'Completed'
                        WHEN $1 = 'sent_back' THEN 'In Progress'
                        ELSE status
                    END
                WHERE id = $4
                `,
                [
                    data.status,
                    data.reviewed_by,
                    data.review_remarks || null,
                    review.task_id,
                ]
            );

            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES ($1, $2, $3, $4)
                `,
                [
                    review.task_id,
                    data.reviewed_by,
                    data.status === "approved"
                        ? "review_approved"
                        : "task_sent_back",
                    data.review_remarks || "Task review updated",
                ]
            );

            return review;
        });
    },


    // ========================================================
    // 33. GET TASK REVIEWS
    // ========================================================

    async getReviews(taskId) {
        const result = await pool.query(
            `
            SELECT *
            FROM public.task_reviews
            WHERE task_id = $1
            ORDER BY submitted_at DESC
            `,
            [taskId]
        );

        return result.rows;
    },

    // ========================================================
    // 34. CREATE RECURRING RULE
    // ========================================================

    async createRecurringRule(data, userId) {
        const result = await pool.query(
            `
            INSERT INTO public.task_recurring_rules (
                frequency,
                interval_value,
                start_date,
                end_date,
                weekdays,
                day_of_month,
                next_run_at,
                created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING *
            `,
            [
                data.frequency,
                data.interval_value || 1,
                data.start_date,
                data.end_date || null,
                data.weekdays || null,
                data.day_of_month || null,
                data.next_run_at || null,
                userId,
            ]
        );

        return result.rows[0];
    },

    // ========================================================
    // 35. GET RECURRING RULES READY TO RUN
    // ========================================================

    async getRecurringRules() {
        const result = await pool.query(
            `
            SELECT *
            FROM public.task_recurring_rules
            WHERE is_active = TRUE
              AND next_run_at <= NOW()
              AND (
                  end_date IS NULL
                  OR end_date >= CURRENT_DATE
              )
            ORDER BY next_run_at ASC
            LIMIT 100
            `
        );

        return result.rows;
    },

    // ========================================================
    // 36. UPDATE RECURRING RULE RUN TIME
    // ========================================================

    async updateRecurringRun(ruleId, nextRunAt) {
        const result = await pool.query(
            `
            UPDATE public.task_recurring_rules
            SET
                last_run_at = NOW(),
                next_run_at = $1
            WHERE id = $2
            RETURNING *
            `,
            [nextRunAt, ruleId]
        );

        return result.rows[0] || null;
    },

    // ========================================================
    // 37. DASHBOARD SUMMARY
    // ========================================================
async getDashboardSummary(filters = {}) {
    const values = [];

    let where = "WHERE is_deleted = FALSE";

    if (filters.userId) {
        values.push(filters.userId);

        where += `
            AND (
                created_by = $1
                OR EXISTS (
                    SELECT 1
                    FROM public.task_assignees ta
                    WHERE ta.task_id = tasks.id
                      AND ta.employee_id = $1
                      AND ta.is_active = TRUE
                )
            )
        `;
    }

    // ADMIN dashboard:
    // Exclude SUPER_ADMIN's own private unassigned tasks.
    if (filters.excludeSuperAdmin === true) {
        where += `
            AND (
                LOWER(COALESCE(visibility, 'team')) <> 'private'

                OR NOT EXISTS (
                    SELECT 1
                    FROM public.user_roles ur
                    INNER JOIN public.roles r
                        ON r.id = ur.role_id
                    WHERE ur.user_id = tasks.created_by
                      AND r.is_active = TRUE
                      AND r.code = 'SUPER_ADMIN'
                )

                OR EXISTS (
                    SELECT 1
                    FROM public.task_assignees ta
                    WHERE ta.task_id = tasks.id
                      AND ta.is_active = TRUE
                )
            )
        `;
    }

    const result = await pool.query(
        `
        SELECT
            COUNT(*)::INTEGER AS total_tasks,

            COUNT(*) FILTER (
                WHERE status = 'To Do'
            )::INTEGER AS pending_tasks,

            COUNT(*) FILTER (
                WHERE status = 'In Progress'
            )::INTEGER AS in_progress_tasks,

            COUNT(*) FILTER (
                WHERE status = 'Completed'
            )::INTEGER AS completed_tasks,

            COUNT(*) FILTER (
                WHERE status = 'Cancelled'
            )::INTEGER AS cancelled_tasks,

            COUNT(*) FILTER (
                WHERE status = 'On Hold'
            )::INTEGER AS on_hold_tasks,

            COUNT(*) FILTER (
                WHERE due_date < NOW()
                  AND status NOT IN ('Completed', 'Cancelled')
            )::INTEGER AS overdue_tasks

        FROM public.tasks
        ${where}
        `,
        values
    );

    return result.rows[0];
},

    // ========================================================
    // 38. EMPLOYEE-WISE TASK REPORT
    // ========================================================
async getEmployeeTaskReport(employeeId = null, reportScope = null) {
    const values = [];

    let where = `
        WHERE t.is_deleted = FALSE
    `;

    if (reportScope === "all_except_super_admin") {
        where += `
            AND (
                LOWER(COALESCE(t.visibility, 'team')) <> 'private'

                OR NOT EXISTS (
                    SELECT 1
                    FROM public.user_roles ur
                    INNER JOIN public.roles r
                        ON r.id = ur.role_id
                    WHERE ur.user_id = t.created_by
                      AND r.is_active = TRUE
                      AND r.code = 'SUPER_ADMIN'
                )

                OR EXISTS (
                    SELECT 1
                    FROM public.task_assignees ta
                    WHERE ta.task_id = t.id
                      AND ta.is_active = TRUE
                )
            )
        `;
    }

    if (employeeId) {
        values.push(employeeId);
        where += `
            AND (
                EXISTS (
                    SELECT 1
                    FROM public.task_assignees ta
                    WHERE ta.task_id = t.id
                      AND ta.employee_id = $${values.length}
                      AND ta.is_active = TRUE
                )

                OR (
                    LOWER(t.visibility) = 'private'
                    AND creator.employee_id = $${values.length}
                )
            )
        `;
    }

    const result = await pool.query(
        `
        SELECT
            report_employee.employee_id,

            e.employee_name,

            COUNT(DISTINCT report_employee.task_id)::INTEGER
                AS total_tasks,

            COUNT(DISTINCT report_employee.task_id) FILTER (
                WHERE t.status = 'Completed'
            )::INTEGER AS completed_tasks,

            COUNT(DISTINCT report_employee.task_id) FILTER (
                WHERE t.status = 'In Progress'
            )::INTEGER AS in_progress_tasks,

            COUNT(DISTINCT report_employee.task_id) FILTER (
                WHERE t.status = 'To Do'
            )::INTEGER AS pending_tasks,

            COUNT(DISTINCT report_employee.task_id) FILTER (
                WHERE t.due_date < NOW()
                  AND t.status NOT IN ('Completed', 'Cancelled')
            )::INTEGER AS overdue_tasks

        FROM (
            SELECT
                ta.task_id,
                ta.employee_id
            FROM public.task_assignees ta
            WHERE ta.is_active = TRUE

            UNION

            SELECT
                t2.id AS task_id,
                creator2.employee_id
            FROM public.tasks t2
            INNER JOIN public.users creator2
                ON creator2.id = t2.created_by
            WHERE creator2.employee_id IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.task_assignees ta2
                  WHERE ta2.task_id = t2.id
                    AND ta2.is_active = TRUE
              )
        ) report_employee

        INNER JOIN public.tasks t
            ON t.id = report_employee.task_id

        INNER JOIN public.employees e
            ON e.id = report_employee.employee_id

        LEFT JOIN public.users creator
            ON creator.id = t.created_by

        ${where}


        GROUP BY
            report_employee.employee_id,
            e.employee_name

        ORDER BY total_tasks DESC
        `,
        values
    );

    return result.rows;
},
    // ========================================================
    // 39. PRIORITY-WISE REPORT
    // ========================================================
async getPriorityReport(reportScope = null, employeeId = null) {
    const values = [];

    let where = `
        WHERE t.is_deleted = FALSE
    `;

    if (reportScope === "all_except_super_admin") {
        where += `
            AND (
                LOWER(COALESCE(t.visibility, 'team')) <> 'private'

                OR NOT EXISTS (
                    SELECT 1
                    FROM public.user_roles ur
                    INNER JOIN public.roles r
                        ON r.id = ur.role_id
                    WHERE ur.user_id = t.created_by
                      AND r.is_active = TRUE
                      AND r.code = 'SUPER_ADMIN'
                )

                OR EXISTS (
                    SELECT 1
                    FROM public.task_assignees ta
                    WHERE ta.task_id = t.id
                      AND ta.is_active = TRUE
                )
            )
        `;
    }

    if (employeeId) {
        values.push(employeeId);

        where += `
            AND (
                EXISTS (
                    SELECT 1
                    FROM public.task_assignees ta
                    WHERE ta.task_id = t.id
                      AND ta.employee_id = $${values.length}
                      AND ta.is_active = TRUE
                )

                OR (
                    LOWER(t.visibility) = 'private'
                    AND creator.employee_id = $${values.length}
                )
            )
        `;
    }

    if (reportScope === "all_except_super_admin") {
    where += `
        AND NOT EXISTS (
            SELECT 1
            FROM public.users u
            INNER JOIN public.user_roles ur
                ON ur.user_id = u.id
            INNER JOIN public.roles r
                ON r.id = ur.role_id
            WHERE u.employee_id = report_employee.employee_id
              AND r.is_active = TRUE
              AND r.code = 'SUPER_ADMIN'
        )
    `;
}

    const result = await pool.query(
        
        `
        SELECT
            t.priority,
            COUNT(DISTINCT t.id)::INTEGER AS total_tasks

        FROM public.tasks t

        LEFT JOIN public.users creator
            ON creator.id = t.created_by

        ${where}

        GROUP BY t.priority

        ORDER BY
            CASE t.priority
                WHEN 'Urgent' THEN 1
                WHEN 'High' THEN 2
                WHEN 'Medium' THEN 3
                WHEN 'Low' THEN 4
            END
        `,
        values
    );

    return result.rows;
},
    // ========================================================
    // 40. DATE-WISE CALENDAR TASKS
    // ========================================================

    async getCalendarTasks(startDate, endDate, userId) {
        const result = await pool.query(
            `
            SELECT t.*
            FROM public.tasks t

            WHERE t.is_deleted = FALSE
              AND t.due_date >= $1
              AND t.due_date < $2
              AND (
                  t.created_by = $3
                  OR EXISTS (
                      SELECT 1
                      FROM public.task_assignees ta
                      WHERE ta.task_id = t.id
                        AND ta.employee_id = $3
                        AND ta.is_active = TRUE
                  )
              )

            ORDER BY t.due_date ASC
            `,
            [startDate, endDate, userId]
        );

        return result.rows;
    },

};

module.exports = TaskModel;
