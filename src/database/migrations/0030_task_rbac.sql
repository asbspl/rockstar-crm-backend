INSERT INTO public.permission_modules (key, name, description, is_active)
VALUES (
  'tasks',
  'Tasks',
  'Role-based access for task management.',
  TRUE
)
ON CONFLICT (key) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description,
    is_active = TRUE,
    updated_at = CURRENT_TIMESTAMP;

INSERT INTO public.permissions (key, name, description, module_id, is_active)
SELECT seed.key, seed.name, seed.description, modules.id, TRUE
FROM (
  VALUES
    ('tasks.read', 'Tasks Read', 'View tasks assigned to the current user.'),
    ('tasks.create', 'Tasks Create', 'Create tasks and task lists.'),
    ('tasks.update', 'Tasks Update', 'Update tasks and task lists.'),
    ('tasks.delete', 'Tasks Delete', 'Delete tasks, task lists, and task content.'),
    ('tasks.team.read', 'Team Tasks Read', 'View tasks across the managed team.'),
    ('tasks.lists.read', 'Task Lists Read', 'View task lists.'),
    ('tasks.notifications.read', 'Task Notifications Read', 'View and manage task notifications.'),
    ('tasks.reports.read', 'Task Reports Read', 'View task dashboards and reports.'),
    ('tasks.assign', 'Task Assign', 'Assign and remove employees from tasks.'),
    ('tasks.approve', 'Task Approve', 'Approve or return submitted tasks.'),
    ('tasks.update_assigned', 'Update Assigned Tasks', 'Update tasks assigned to the current user.'),
    ('tasks.manage_recurring', 'Manage Recurring Tasks', 'View and manage recurring task rules.'),
    ('tasks.manage_reminders', 'Manage Task Reminders', 'View and process task reminders.')
) AS seed(key, name, description)
JOIN public.permission_modules modules ON modules.key = 'tasks'
ON CONFLICT (key) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description,
    module_id = EXCLUDED.module_id,
    is_active = TRUE,
    updated_at = CURRENT_TIMESTAMP;
