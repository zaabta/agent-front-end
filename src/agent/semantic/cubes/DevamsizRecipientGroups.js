cube('DevamsizRecipientGroups', {
  sql: `
    SELECT recipient.id, recipient.name, recipient.company, recipient.department,
      recipient.is_active,
      count(assignment.id) AS assignment_count,
      count(assignment.id) FILTER (
        WHERE assignment.valid_to IS NULL AND assignment.valid_from <= CURRENT_TIMESTAMP
      ) AS active_member_count
    FROM public.attendance_notification_recipients recipient
    LEFT JOIN public.attendance_recipient_assignments assignment
      ON assignment.recipient_id = recipient.id
    GROUP BY recipient.id, recipient.name, recipient.company, recipient.department, recipient.is_active
  `,
  measures: {
    recipientGroupCount: { type: 'count', description: 'Configured notification groups, one row per recipient configuration.' },
    activeRecipientGroups: { type: 'count', filters: [{ sql: `${CUBE}.is_active = true` }] },
    assignmentHistoryCount: { sql: 'assignment_count', type: 'sum', description: 'Historical personnel-to-group assignments; this is not a current employee count.' },
    activeMemberCount: { sql: 'active_member_count', type: 'sum', description: 'Current assignments with valid_from reached and valid_to unset, matching Atomic’s current-group assignment logic.' },
  },
  dimensions: {
    id: { sql: 'id', type: 'string', primaryKey: true, shown: false },
    name: { sql: 'name', type: 'string' },
    company: { sql: 'company', type: 'string' },
    department: { sql: 'department', type: 'string' },
    isActive: { sql: 'is_active', type: 'boolean' },
  },
});
