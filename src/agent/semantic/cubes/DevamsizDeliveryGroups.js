cube('DevamsizDeliveryGroups', {
  sql: `
    SELECT d.id AS delivery_id, d.run_id, r.work_date, r.schedule_slot,
      d.delivery_kind, d.state, d.attempt_count, d.started_at, d.finished_at,
      d.smtp_accepted_at, d.error_code,
      COALESCE(group_snapshot.group_id, recipient.id::text) AS recipient_group_id,
      COALESCE(group_snapshot.group_name, recipient.name) AS recipient_group,
      d.id::text || ':' || COALESCE(group_snapshot.group_id, recipient.id::text, '') AS delivery_group_key,
      CASE WHEN jsonb_typeof(d.group_ids) = 'array' AND jsonb_array_length(d.group_ids) > 0 THEN jsonb_array_length(d.group_ids)
        WHEN recipient.id IS NOT NULL THEN 1 ELSE 0 END AS snapshot_group_count
    FROM public.attendance_devamsiz_deliveries d
    JOIN public.attendance_devamsiz_runs r ON r.id = d.run_id
    LEFT JOIN public.attendance_notification_recipients recipient ON recipient.id = d.recipient_id
    LEFT JOIN LATERAL (
      SELECT ids.value AS group_id, names.value AS group_name
      FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(d.group_ids) = 'array' THEN d.group_ids ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS ids(value, ordinal)
      LEFT JOIN jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(d.group_names) = 'array' THEN d.group_names ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS names(value, ordinal) ON names.ordinal = ids.ordinal
    ) group_snapshot ON TRUE
  `,
  measures: {
    deliveryCount: { sql: 'delivery_id', type: 'countDistinct', description: 'Distinct persisted email delivery records. Group snapshots may associate one delivery with multiple groups.' },
    acceptedDeliveryCount: { sql: 'delivery_id', type: 'countDistinct', filters: [{ sql: `${CUBE}.state = 'SMTP_ACCEPTED'` }], description: 'Distinct deliveries Atomic recorded as accepted by SMTP.' },
    unknownDeliveryCount: { sql: 'delivery_id', type: 'countDistinct', filters: [{ sql: `${CUBE}.state = 'UNKNOWN'` }] },
    skippedDeliveryCount: { sql: 'delivery_id', type: 'countDistinct', filters: [{ sql: `${CUBE}.state = 'SKIPPED'` }] },
    groupSnapshotCount: { sql: 'snapshot_group_count', type: 'max', description: 'Number of groups recorded in the delivery snapshot; not a count of people or absence events.' },
  },
  dimensions: {
    deliveryGroupKey: { sql: 'delivery_group_key', type: 'string', primaryKey: true, shown: false },
    workDate: { sql: 'work_date', type: 'time' },
    scheduleSlot: { sql: 'schedule_slot', type: 'string' },
    deliveryKind: { sql: 'delivery_kind', type: 'string', description: 'MANAGER_REPORT or EMPLOYEE_ABSENCE as stored by Atomic.' },
    deliveryState: { sql: 'state', type: 'string' },
    recipientGroup: { sql: 'recipient_group', type: 'string', description: 'Group name from the delivery-time snapshot, falling back to the verified configured recipient relation for older deliveries.' },
    errorCode: { sql: 'error_code', type: 'string' },
    smtpAcceptedAt: { sql: 'smtp_accepted_at', type: 'time' },
  },
});
