
const pool = require("../config/db");

const TIME_ZONE = "Asia/Kolkata";
const RUN_HOUR = 9;

const CHECKLIST = [
    "Check each employee's completed task count",
    "Verify completed tasks are actually completed",
    "Review completed work quality and accuracy",
    "Check all In Progress tasks",
    "Verify actual progress on In Progress tasks",
    "Identify pending tasks",
    "Identify overdue tasks",
    "Check deadline performance",
    "Identify employees with low work progress",
    "Add review remarks and follow-up instructions",
];

function getISTParts(date = new Date()) {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: TIME_ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        weekday: "short",
        hourCycle: "h23",
    }).formatToParts(date);

    return Object.fromEntries(
        parts
            .filter((part) => part.type !== "literal")
            .map((part) => [part.type, part.value])
    );
}

function getISTDate() {
    const p = getISTParts();
    return `${p.year}-${p.month}-${p.day}`;
}

function isSunday(date = new Date()) {
    return getISTParts(date).weekday === "Sun";
}

function isReviewTime() {
    const p = getISTParts();

    return (
        p.weekday !== "Sun" &&
        Number(p.hour) >= RUN_HOUR
    );
}

function getNextRunDelay() {
    const now = new Date();
    const p = getISTParts(now);

    // 9:00 AM IST = 03:30 AM UTC
    let target = Date.UTC(
        Number(p.year),
        Number(p.month) - 1,
        Number(p.day),
        3,
        30,
        0,
        0
    );

    if (target <= now.getTime()) {
        target += 24 * 60 * 60 * 1000;
    }

    return Math.max(1000, target - now.getTime());
}

function getDueDateIST(reviewDate) {
    return `${reviewDate}T19:30:00+05:30`;
}

async function createDailyReviewTasks() {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const reviewDate = getISTDate();

        if (isSunday()) {
            await client.query("COMMIT");
            console.log(`[Daily Review] Sunday skipped: ${reviewDate}`);
            return;
        }

        // Fetch current eligible users and their latest active roles.
        // If a user has both roles, treat that user as Super Admin.
// Fetch users who effectively have Daily Employee Task Checking permission.
const usersResult = await client.query(`
    SELECT u.id
    FROM public.users u
    JOIN public.permissions p
      ON p.key = 'tasks.daily_review.receive'
     AND p.is_active = TRUE
    JOIN public.permission_modules m
      ON m.id = p.module_id
     AND m.is_active = TRUE
    WHERE u.status = 'active'
      AND u.account_status = 'approved'
      AND u.is_deleted = FALSE
      AND NOT EXISTS (
          SELECT 1
          FROM public.user_permissions denied
          WHERE denied.user_id = u.id
            AND denied.permission_id = p.id
            AND denied.effect = 'deny'
      )
      AND (
          EXISTS (
              SELECT 1
              FROM public.user_roles ur
              JOIN public.roles r
                ON r.id = ur.role_id
               AND r.is_active = TRUE
              JOIN public.role_permissions rp
                ON rp.role_id = r.id
               AND rp.permission_id = p.id
              WHERE ur.user_id = u.id
          )
          OR EXISTS (
              SELECT 1
              FROM public.user_permissions granted
              WHERE granted.user_id = u.id
                AND granted.permission_id = p.id
                AND granted.effect = 'grant'
          )
      )
    ORDER BY u.id
`);

const users = usersResult.rows;
        const dueDate = getDueDateIST(reviewDate);

        for (const user of users) {
            const userId = Number(user.id);

            // Unique per date + user.
            await client.query(
                `
                INSERT INTO public.task_daily_review_runs (
                    review_date,
                    user_id,
                    status
                )
                VALUES ($1::date, $2, 'processing')
                ON CONFLICT (review_date, user_id) DO NOTHING
                `,
                [reviewDate, userId]
            );

            const runResult = await client.query(
                `
                SELECT id, task_id, status
                FROM public.task_daily_review_runs
                WHERE review_date = $1::date
                  AND user_id = $2
                FOR UPDATE
                `,
                [reviewDate, userId]
            );

            const run = runResult.rows[0];

            if (
                run &&
                run.status === "completed" &&
                run.task_id !== null
            ) {
                console.log(
                    `[Daily Review] Already created for user ${userId}`
                );
                continue;
            }

            const taskResult = await client.query(
                `
                INSERT INTO public.tasks (
                    title,
                    description,
                    priority,
                    status,
                    visibility,
                    created_by,
                    due_date,
                    require_subtasks_completion
                )
                VALUES (
                    $1,
                    $2,
                    'High',
                    'To Do',
                    'private',
                    $3,
                    $4::timestamptz,
                    TRUE
                )
                RETURNING id
                `,
                [
                    "Daily Employee Task Checking",
                    "Daily review of employee task completion, actual work progress, pending tasks, overdue tasks and work quality.",
                    userId,
                    dueDate,
                ]
            );

            const taskId = taskResult.rows[0].id;

            await client.query(
                `
                INSERT INTO public.task_subtasks (
                    task_id,
                    title,
                    sort_order,
                    is_completed,
                    is_required,
                    created_by
                )
                SELECT
                    $1,
                    item,
                    position::INTEGER,
                    FALSE,
                    TRUE,
                    $2
                FROM unnest($3::text[])
                    WITH ORDINALITY AS checklist(item, position)
                `,
                [taskId, userId, CHECKLIST]
            );

            await client.query(
                `
                INSERT INTO public.task_activity_logs (
                    task_id,
                    user_id,
                    action,
                    description
                )
                VALUES (
                    $1,
                    $2,
                    'created',
                    'Daily Employee Task Checking automatically created.'
                )
                `,
                [taskId, userId]
            );

            await client.query(
                `
                UPDATE public.task_daily_review_runs
                SET task_id = $1,
                    status = 'completed',
                    locked_until = NULL,
                    updated_at = NOW()
                WHERE review_date = $2::date
                  AND user_id = $3
                `,
                [taskId, reviewDate, userId]
            );

            console.log(
                `[Daily Review] Created task ${taskId} for user ${userId}`
            );
        }

        await client.query("COMMIT");

        console.log(
            `[Daily Review] Daily creation finished for ${reviewDate}. Users: ${users.length}`
        );
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

function startDailyTaskReviewJob() {
    let stopped = false;
    let timer = null;
    let isExecuting = false;

    function scheduleNext() {
        if (stopped) return;

        clearTimeout(timer);

        timer = setTimeout(() => {
            execute();
        }, getNextRunDelay());
    }

    async function execute() {
        if (stopped || isExecuting) return;

        if (isSunday()) {
            console.log("[Daily Review] Sunday skipped.");
            scheduleNext();
            return;
        }

        if (!isReviewTime()) {
            scheduleNext();
            return;
        }

        isExecuting = true;
        let failed = false;

        try {
            await createDailyReviewTasks();
        } catch (error) {
            failed = true;

            console.error(
                "[Daily Review] Task creation failed:",
                error.message
            );
        } finally {
            isExecuting = false;
        }

        if (stopped) return;

        if (failed) {
            // Retry after one minute. Unique constraint prevents duplicates.
            timer = setTimeout(() => {
                execute();
            }, 60 * 1000);
        } else {
            scheduleNext();
        }
    }

    // Backend started after 9 AM? Create today's tasks immediately.
    if (isReviewTime()) {
        execute();
    } else {
        scheduleNext();
    }

    return function stopDailyTaskReviewJob() {
        stopped = true;
        clearTimeout(timer);
    };
}

module.exports = {
    startDailyTaskReviewJob,
};
