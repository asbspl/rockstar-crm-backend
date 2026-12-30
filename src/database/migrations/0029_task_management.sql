
-- ============================================================
-- 0029_task_management.sql
-- Rockstar CRM - Task Management Module
-- ============================================================

BEGIN;

-- ============================================================
-- 1. TASK LISTS
-- Personal and Team task lists
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_lists (
    id BIGSERIAL PRIMARY KEY,

    name VARCHAR(150) NOT NULL,

    description TEXT,

    visibility VARCHAR(20) NOT NULL DEFAULT 'private'
        CHECK (visibility IN ('private', 'team')),

    owner_user_id BIGINT NOT NULL,

    created_by BIGINT NOT NULL,

    updated_by BIGINT,

    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_task_lists_owner
    ON public.task_lists(owner_user_id);

CREATE INDEX IF NOT EXISTS idx_task_lists_visibility
    ON public.task_lists(visibility);


-- ============================================================
-- 2. TASKS
-- Main task records
-- ============================================================

CREATE TABLE IF NOT EXISTS public.tasks (
    id BIGSERIAL PRIMARY KEY,

    title VARCHAR(250) NOT NULL,

    description TEXT,

    priority VARCHAR(20) NOT NULL DEFAULT 'Medium'
        CHECK (
            priority IN ('Low', 'Medium', 'High', 'Urgent')
        ),

    status VARCHAR(30) NOT NULL DEFAULT 'To Do'
        CHECK (
            status IN (
                'To Do',
                'In Progress',
                'Completed',
                'Cancelled',
                'On Hold'
            )
        ),

    visibility VARCHAR(20) NOT NULL DEFAULT 'team'
        CHECK (
            visibility IN ('team', 'private')
        ),

    created_by BIGINT NOT NULL,

    list_id BIGINT,

    start_date TIMESTAMPTZ,

    due_date TIMESTAMPTZ,

    completed_at TIMESTAMPTZ,

    -- CRM linking
    -- related_type: customer / site / lead
    related_type VARCHAR(30)
        CHECK (
            related_type IS NULL
            OR related_type IN ('customer', 'site', 'lead')
        ),

    related_id BIGINT,

    -- Completion workflow
    require_subtasks_completion BOOLEAN NOT NULL DEFAULT FALSE,

    require_completion_remarks BOOLEAN NOT NULL DEFAULT FALSE,

    completion_remarks TEXT,

    review_status VARCHAR(30) NOT NULL DEFAULT 'not_required'
        CHECK (
            review_status IN (
                'not_required',
                'pending',
                'approved',
                'sent_back'
            )
        ),

    reviewed_by BIGINT,

    reviewed_at TIMESTAMPTZ,

    review_remarks TEXT,

    -- Recurring task reference
    recurring_rule_id BIGINT,

    parent_task_id BIGINT,

    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,

    deleted_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_tasks_list
        FOREIGN KEY (list_id)
        REFERENCES public.task_lists(id)
        ON DELETE SET NULL,

    CONSTRAINT fk_tasks_parent
        FOREIGN KEY (parent_task_id)
        REFERENCES public.tasks(id)
        ON DELETE SET NULL,

    CONSTRAINT chk_tasks_dates
        CHECK (
            start_date IS NULL
            OR due_date IS NULL
            OR due_date >= start_date
        ),

    CONSTRAINT chk_tasks_related
        CHECK (
            (related_type IS NULL AND related_id IS NULL)
            OR
            (related_type IS NOT NULL AND related_id IS NOT NULL)
        )
);

CREATE INDEX IF NOT EXISTS idx_tasks_created_by
    ON public.tasks(created_by);

CREATE INDEX IF NOT EXISTS idx_tasks_status
    ON public.tasks(status);

CREATE INDEX IF NOT EXISTS idx_tasks_priority
    ON public.tasks(priority);

CREATE INDEX IF NOT EXISTS idx_tasks_due_date
    ON public.tasks(due_date);

CREATE INDEX IF NOT EXISTS idx_tasks_list_id
    ON public.tasks(list_id);

CREATE INDEX IF NOT EXISTS idx_tasks_related
    ON public.tasks(related_type, related_id);

CREATE INDEX IF NOT EXISTS idx_tasks_parent
    ON public.tasks(parent_task_id);

CREATE INDEX IF NOT EXISTS idx_tasks_active
    ON public.tasks(is_deleted, status);


-- ============================================================
-- 3. TASK ASSIGNEES
-- One task can be assigned to multiple employees
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_assignees (
    id BIGSERIAL PRIMARY KEY,

    task_id BIGINT NOT NULL,

    employee_id BIGINT NOT NULL,

    assigned_by BIGINT NOT NULL,

    assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    accepted_at TIMESTAMPTZ,

    completed_at TIMESTAMPTZ,

    remarks TEXT,

    is_active BOOLEAN NOT NULL DEFAULT TRUE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_task_assignees_task
        FOREIGN KEY (task_id)
        REFERENCES public.tasks(id)
        ON DELETE CASCADE,

    CONSTRAINT uq_task_employee
        UNIQUE (task_id, employee_id)
);

CREATE INDEX IF NOT EXISTS idx_task_assignees_employee
    ON public.task_assignees(employee_id);

CREATE INDEX IF NOT EXISTS idx_task_assignees_task
    ON public.task_assignees(task_id);


-- ============================================================
-- 4. TASK SUBTASKS / CHECKLIST
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_subtasks (
    id BIGSERIAL PRIMARY KEY,

    task_id BIGINT NOT NULL,

    title VARCHAR(250) NOT NULL,

    description TEXT,

    sort_order INTEGER NOT NULL DEFAULT 0,

    is_completed BOOLEAN NOT NULL DEFAULT FALSE,

    is_required BOOLEAN NOT NULL DEFAULT TRUE,

    completed_by BIGINT,

    completed_at TIMESTAMPTZ,

    created_by BIGINT NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_task_subtasks_task
        FOREIGN KEY (task_id)
        REFERENCES public.tasks(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_subtasks_task
    ON public.task_subtasks(task_id, sort_order);


-- ============================================================
-- 5. RECURRING TASK RULES
-- Daily / Weekly / Monthly
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_recurring_rules (
    id BIGSERIAL PRIMARY KEY,

    frequency VARCHAR(20) NOT NULL
        CHECK (
            frequency IN ('daily', 'weekly', 'monthly')
        ),

    interval_value INTEGER NOT NULL DEFAULT 1
        CHECK (interval_value > 0),

    start_date DATE NOT NULL,

    end_date DATE,

    -- Weekly: selected weekdays, e.g. [1,3,5]
    weekdays INTEGER[],

    -- Monthly: selected day, 1-31
    day_of_month INTEGER,

    next_run_at TIMESTAMPTZ,

    last_run_at TIMESTAMPTZ,

    is_active BOOLEAN NOT NULL DEFAULT TRUE,

    created_by BIGINT NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_recurring_end_date
        CHECK (
            end_date IS NULL OR end_date >= start_date
        ),

    CONSTRAINT chk_recurring_day
        CHECK (
            day_of_month IS NULL
            OR day_of_month BETWEEN 1 AND 31
        )
);

ALTER TABLE public.tasks
    DROP CONSTRAINT IF EXISTS fk_tasks_recurring_rule;

ALTER TABLE public.tasks
    ADD CONSTRAINT fk_tasks_recurring_rule
    FOREIGN KEY (recurring_rule_id)
    REFERENCES public.task_recurring_rules(id)
    ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_task_recurring_next_run
    ON public.task_recurring_rules(next_run_at)
    WHERE is_active = TRUE;


-- ============================================================
-- 6. TASK REMINDERS
-- 1 day / 1 hour / 30 minutes / due time
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_reminders (
    id BIGSERIAL PRIMARY KEY,

    task_id BIGINT NOT NULL,

    user_id BIGINT NOT NULL,


reminder_type VARCHAR(30) NOT NULL
    CHECK (
        reminder_type IN (
            '1_day_before',
            '1_hour_before',
            '30_minutes_before',
            'at_due_time',
            'task_start_today',
            'task_due_today'
        )
    ),


    scheduled_at TIMESTAMPTZ NOT NULL,

    sent_at TIMESTAMPTZ,

    is_sent BOOLEAN NOT NULL DEFAULT FALSE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_task_reminders_task
        FOREIGN KEY (task_id)
        REFERENCES public.tasks(id)
        ON DELETE CASCADE,

    CONSTRAINT uq_task_reminder
        UNIQUE (task_id, user_id, reminder_type)
);

CREATE INDEX IF NOT EXISTS idx_task_reminders_pending
    ON public.task_reminders(scheduled_at)
    WHERE is_sent = FALSE;


-- ============================================================
-- 7. TASK COMMENTS
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_comments (
    id BIGSERIAL PRIMARY KEY,

    task_id BIGINT NOT NULL,

    user_id BIGINT NOT NULL,

    comment TEXT NOT NULL,

    is_edited BOOLEAN NOT NULL DEFAULT FALSE,

    edited_at TIMESTAMPTZ,

    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_task_comments_task
        FOREIGN KEY (task_id)
        REFERENCES public.tasks(id)
        ON DELETE CASCADE,

    CONSTRAINT chk_task_comment_not_empty
        CHECK (LENGTH(TRIM(comment)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_task_comments_task
    ON public.task_comments(task_id, created_at);


-- ============================================================
-- 8. TASK ATTACHMENTS
-- Files are stored on disk / configured storage.
-- Only metadata is stored in this table.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_attachments (
    id BIGSERIAL PRIMARY KEY,

    task_id BIGINT NOT NULL,

    comment_id BIGINT,

    uploaded_by BIGINT NOT NULL,

    original_file_name VARCHAR(500) NOT NULL,

    stored_file_name VARCHAR(500) NOT NULL,

    file_path TEXT NOT NULL,

    mime_type VARCHAR(150),

    file_size BIGINT NOT NULL DEFAULT 0
        CHECK (file_size >= 0),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_task_attachments_task
        FOREIGN KEY (task_id)
        REFERENCES public.tasks(id)
        ON DELETE CASCADE,

    CONSTRAINT fk_task_attachments_comment
        FOREIGN KEY (comment_id)
        REFERENCES public.task_comments(id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_task_attachments_task
    ON public.task_attachments(task_id);


-- ============================================================
-- 9. TASK NOTIFICATIONS
-- In-app notifications
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_notifications (
    id BIGSERIAL PRIMARY KEY,

    user_id BIGINT NOT NULL,

    task_id BIGINT,


notification_type VARCHAR(40) NOT NULL
    CHECK (
        notification_type IN (
            'task_assigned',
            'task_due_soon',
            'task_overdue',
            'task_reassigned',
            'new_comment',
            'task_completed',
            'review_requested',
            'task_sent_back',
            'task_updated',
            'task_starting_today',
            'task_due_tomorrow',
            'task_due_today'
        )
    ),


    title VARCHAR(250) NOT NULL,

    message TEXT,
    dedupe_key VARCHAR(200),

    is_read BOOLEAN NOT NULL DEFAULT FALSE,

    read_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_task_notifications_task
        FOREIGN KEY (task_id)
        REFERENCES public.tasks(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_notifications_user
    ON public.task_notifications(user_id, is_read, created_at DESC);


-- Prevent duplicate task notifications.
CREATE UNIQUE INDEX IF NOT EXISTS uq_task_notifications_dedupe_key
    ON public.task_notifications(dedupe_key)
    WHERE dedupe_key IS NOT NULL;



-- ============================================================
-- 10. TASK ACTIVITY HISTORY
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_activity_logs (
    id BIGSERIAL PRIMARY KEY,

    task_id BIGINT NOT NULL,

    user_id BIGINT NOT NULL,

    action VARCHAR(80) NOT NULL,

    field_name VARCHAR(100),

    old_value TEXT,

    new_value TEXT,

    description TEXT,

    metadata JSONB NOT NULL DEFAULT '{}'::JSONB,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_task_activity_task
        FOREIGN KEY (task_id)
        REFERENCES public.tasks(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_activity_task
    ON public.task_activity_logs(task_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_task_activity_user
    ON public.task_activity_logs(user_id);


-- ============================================================
-- 11. TASK COMPLETION / REVIEW HISTORY
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_reviews (
    id BIGSERIAL PRIMARY KEY,

    task_id BIGINT NOT NULL,

    submitted_by BIGINT NOT NULL,

    reviewed_by BIGINT,

    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (
            status IN ('pending', 'approved', 'sent_back')
        ),

    submission_remarks TEXT,

    review_remarks TEXT,

    submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    reviewed_at TIMESTAMPTZ,

    CONSTRAINT fk_task_reviews_task
        FOREIGN KEY (task_id)
        REFERENCES public.tasks(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_reviews_task
    ON public.task_reviews(task_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_task_reviews_pending
    ON public.task_reviews(status)
    WHERE status = 'pending';


-- ============================================================
-- 12. TASK LIST MEMBERS
-- For shared/team lists
-- ============================================================

CREATE TABLE IF NOT EXISTS public.task_list_members (
    id BIGSERIAL PRIMARY KEY,

    list_id BIGINT NOT NULL,

    user_id BIGINT NOT NULL,

    added_by BIGINT NOT NULL,

    access_level VARCHAR(20) NOT NULL DEFAULT 'view'
        CHECK (
            access_level IN ('view', 'edit', 'admin')
        ),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fk_task_list_members_list
        FOREIGN KEY (list_id)
        REFERENCES public.task_lists(id)
        ON DELETE CASCADE,

    CONSTRAINT uq_task_list_member
        UNIQUE (list_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_task_list_members_user
    ON public.task_list_members(user_id);


-- ============================================================
-- 13. UPDATE TIMESTAMP TRIGGER FUNCTION
-- ============================================================

CREATE OR REPLACE FUNCTION public.update_task_management_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;


-- ============================================================
-- 14. UPDATED_AT TRIGGERS
-- ============================================================

DROP TRIGGER IF EXISTS trg_task_lists_updated_at
    ON public.task_lists;

CREATE TRIGGER trg_task_lists_updated_at
BEFORE UPDATE ON public.task_lists
FOR EACH ROW
EXECUTE FUNCTION public.update_task_management_updated_at();


DROP TRIGGER IF EXISTS trg_tasks_updated_at
    ON public.tasks;

CREATE TRIGGER trg_tasks_updated_at
BEFORE UPDATE ON public.tasks
FOR EACH ROW
EXECUTE FUNCTION public.update_task_management_updated_at();


DROP TRIGGER IF EXISTS trg_task_assignees_updated_at
    ON public.task_assignees;

CREATE TRIGGER trg_task_assignees_updated_at
BEFORE UPDATE ON public.task_assignees
FOR EACH ROW
EXECUTE FUNCTION public.update_task_management_updated_at();


DROP TRIGGER IF EXISTS trg_task_subtasks_updated_at
    ON public.task_subtasks;

CREATE TRIGGER trg_task_subtasks_updated_at
BEFORE UPDATE ON public.task_subtasks
FOR EACH ROW
EXECUTE FUNCTION public.update_task_management_updated_at();


DROP TRIGGER IF EXISTS trg_task_recurring_rules_updated_at
    ON public.task_recurring_rules;

CREATE TRIGGER trg_task_recurring_rules_updated_at
BEFORE UPDATE ON public.task_recurring_rules
FOR EACH ROW
EXECUTE FUNCTION public.update_task_management_updated_at();


DROP TRIGGER IF EXISTS trg_task_comments_updated_at
    ON public.task_comments;

CREATE TRIGGER trg_task_comments_updated_at
BEFORE UPDATE ON public.task_comments
FOR EACH ROW
EXECUTE FUNCTION public.update_task_management_updated_at();


CREATE TABLE IF NOT EXISTS public.task_daily_review_runs (
    id BIGSERIAL PRIMARY KEY,
    review_date DATE NOT NULL,
    user_id BIGINT NOT NULL REFERENCES public.users(id),
    task_id BIGINT REFERENCES public.tasks(id) ON DELETE SET NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
    locked_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_task_daily_review_date_user
        UNIQUE (review_date, user_id)
);

CREATE INDEX IF NOT EXISTS idx_task_daily_review_user_date
ON public.task_daily_review_runs(user_id, review_date);



COMMIT;

-- ============================================================
-- END OF 0029 TASK MANAGEMENT MIGRATION
-- ============================================================
