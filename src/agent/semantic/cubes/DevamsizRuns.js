cube('DevamsizRuns', {
  sql: `
    SELECT r.id, r.work_date, r.schedule_slot, r.started_at, r.finished_at,
      r.duration_ms, r.state, r.fetched_count, r.devamsiz_count,
      r.email_recipient_count, r.email_sent_count, r.unrouted_count,
      r.identity_matched_count, r.unresolved_identity_count,
      r.unresolved_assignment_count, r.skipped_count, r.duplicate_count,
      r.email_status, r.error_code
    FROM public.attendance_devamsiz_runs r
  `,
  measures: {
    runCount: { type: 'count', description: 'Persisted Devamsızlık processing runs.' },
    sourceRecordsFetched: { sql: 'fetched_count', type: 'sum', description: 'TCentral source rows fetched by each run; this is run volume, not unique absent people.' },
    absenceRecordsPerCheck: { sql: 'devamsiz_count', type: 'sum', description: 'Atomic-filtered DEVAMSIZ records observed per run/check. Two daily checks can count the same person twice.' },
    completedRunCount: { type: 'count', filters: [{ sql: `${CUBE}.state = 'COMPLETED'` }] },
    failedRunCount: { type: 'count', filters: [{ sql: `${CUBE}.state = 'FAILED'` }] },
    recipientCount: { sql: 'email_recipient_count', type: 'sum' },
    acceptedEmailCount: { sql: 'email_sent_count', type: 'sum', description: 'Emails accepted by SMTP as persisted by Atomic; this does not prove mailbox delivery.' },
    unroutedRecords: { sql: 'unrouted_count', type: 'sum' },
    duplicateSourceRecords: { sql: 'duplicate_count', type: 'sum' },
  },
  dimensions: {
    id: { sql: 'id', type: 'string', primaryKey: true, shown: false },
    workDate: { sql: 'work_date', type: 'time' },
    scheduleSlot: { sql: 'schedule_slot', type: 'string' },
    state: { sql: 'state', type: 'string' },
    emailStatus: { sql: 'email_status', type: 'string' },
    durationMs: { sql: 'duration_ms', type: 'number' },
    startedAt: { sql: 'started_at', type: 'time' },
  },
});
