
const pool = require("../config/db");

const SUPER_ADMIN_USER_ID = 489;
const SUPER_ADMIN_EMAIL = "tech@asbspl.com";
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
        second: "2-digit",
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

function isReviewTime() {
    const p = getISTParts();
    const now = new Date();

    const day = new Intl.DateTimeFormat("en-US", {
        timeZone: TIME_ZONE,
        weekday: "short",
    }).format(now);

    return day !== "Sun" && Number(p.hour) >= RUN_HOUR;
}

function getNextRunDelay() {
    const now = new Date();
    const p = getISTParts(now);

    // 9:00 AM IST = 03:30 AM UTC
    let target = Date.UTC(
        Number(p.year),
        Number(p.month) - 1,
        Number(p.day),
        3, 30, 0, 0
    );

    if (target <= now.getTime()) {
        target += 24 * 60 * 60 * 1000;
    }

    return Math.max(1000, target - now.getTime());
}

async function createDailyReviewTask() {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // Verify the configured account is still the actual Super Admin.
        const adminResult = await client.query(
            `
            SELECT u.id
            FROM public.users u
            JOIN public.user_roles ur ON ur.user_id = u.id
            JOIN public.roles r ON r.id = ur.role_id
            WHERE u.id = $1
              AND LOWER(u.email) = LOWER($2)
              AND u.is_deleted = FALSE
              AND r.code = 'SUPER_ADMIN'
              AND r.is_active = TRUE
            LIMIT 1
            `,
            [SUPER_ADMIN_USER_ID, SUPER_ADMIN_EMAIL]
        );

        if (adminResult.rowCount !== 1) {
            throw new Error(
                "Configured Super Admin account could not be verified."
            );
        }

        const reviewDate = getISTDate();

        // One run record per calendar date.
        await client.query(
            `
            INSERT INTO public.task_daily_review_runs
                (review_date, user_id, status)
            VALUES ($1::date, $2, 'processing')
            ON CONFLICT (review_date) DO NOTHING
            `,
            [reviewDate, SUPER_ADMIN_USER_ID]
        );

        const runResult = await client.query(
            `
            SELECT user_id, task_id, status
            FROM public.task_daily_review_runs
            WHERE review_date = $1::date
            FOR UPDATE
            `,
            [reviewDate]
        );

        const run = runResult.rows[0];

        if (!run || Number(run.user_id) !== SUPER_ADMIN_USER_ID) {
            throw new Error(
                "Daily review run belongs to a different user."
            );
        }

        // Already created for this date. Do not create duplicates.
        if (run.status === "completed" && run.task_id !== null) {
            await client.query("COMMIT");

            console.log(
                `[Daily Review] Task already exists for ${reviewDate}`
            );

            return;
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
        due_date
    )
    VALUES ($1, $2, 'High', 'To Do', 'private', $3, $4::date)
    RETURNING id
    `,
    [
        "Daily Employee Work Review",
        "Daily review of employee task completion, actual work progress, pending tasks, overdue tasks and work quality.",
        SUPER_ADMIN_USER_ID,
        reviewDate,
    ]
);

        const taskId = taskResult.rows[0].id;

        // Insert checklist using the actual task_subtasks schema.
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
            [taskId, SUPER_ADMIN_USER_ID, CHECKLIST]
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
                'Daily Employee Work Review task automatically created.'
            )
            `,
            [taskId, SUPER_ADMIN_USER_ID]
        );

        await client.query(
            `
            UPDATE public.task_daily_review_runs
            SET task_id = $1,
                status = 'completed',
                locked_until = NULL,
                updated_at = NOW()
            WHERE review_date = $2::date
            `,
            [taskId, reviewDate]
        );

        await client.query("COMMIT");

        console.log(
            `[Daily Review] Created task ${taskId} for ${reviewDate}`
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

    function scheduleNext() {
        if (stopped) return;

        clearTimeout(timer);

        const delay = getNextRunDelay();

        timer = setTimeout(async () => {
            await execute();
        }, delay);
    }

    async function execute() {
        if (stopped) return;

        if (!isReviewTime()) {
            scheduleNext();
            return;
        }

        try {
            await createDailyReviewTask();
            scheduleNext();
        } catch (error) {
            console.error(
                "[Daily Review] Task creation failed:",
                error.message
            );

            // Retry after one minute. Database prevents duplicates.
            if (!stopped) {
                timer = setTimeout(execute, 60 * 1000);
            }
        }
    }

    // If the backend starts after 9 AM, create today's task immediately.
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
