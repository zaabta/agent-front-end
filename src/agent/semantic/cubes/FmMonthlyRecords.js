cube('FmMonthlyRecords', {
  sql: `
    SELECT f.id, f.personnel_id, f.year, f.month, f.company_name,
      f.department_name, f.division_name, f.master_department_name,
      f.master_division_name, f.tcentral_personnel_type, f.occupation_group,
      f.attendance_days, f.normal_working_days, f.normal_fm_ratio,
      f.fm_record_count, f.total_fm_hours, f.fm_limit_hours, f.excess_fm_hours,
      f.limit_status, f.needs_review,
      p.is_active AS currently_active,
      CASE
        WHEN lower(coalesce(nullif(trim(p.personnel_type), ''), '')) LIKE '%beyaz%' THEN f.normal_working_days * 9.0
        WHEN lower(coalesce(nullif(trim(p.personnel_type), ''), '')) LIKE '%mav%' THEN f.normal_working_days * 7.5
        WHEN lower(coalesce(nullif(trim(f.tcentral_personnel_type), ''), '')) LIKE '%beyaz%' THEN f.normal_working_days * 9.0
        WHEN lower(coalesce(nullif(trim(f.tcentral_personnel_type), ''), '')) LIKE '%mav%' THEN f.normal_working_days * 7.5
        ELSE NULL
      END AS normal_working_hours,
      make_date(f.year, f.month, 1) AS period_date
    FROM public.fm_monthly_records f
    LEFT JOIN public.personnel p ON p.id = f.personnel_id
  `,
  measures: {
    recordCount: { type: 'count', title: 'Fazla mesai kayıt sayısı' },
    totalFmHours: { sql: 'total_fm_hours', type: 'sum', title: 'Fazla mesai saati', description: 'Stored monthly overtime hours.', meta: { unit: 'hours', precision: 2, labels: { tr: 'Fazla mesai saati', en: 'Overtime hours', ar: 'ساعات العمل الإضافي' } } },
    normalWorkingHours: { sql: 'normal_working_hours', type: 'sum', title: 'Normal çalışma saati', description: 'Atomic rule: 9 hours per normal day for white-collar, 7.5 for blue-collar; unknown types remain null.', meta: { unit: 'hours', precision: 2, labels: { tr: 'Normal çalışma saati', en: 'Normal working hours', ar: 'ساعات العمل العادية' } } },
    normalHoursUnknownRecords: { type: 'count', title: 'Normal saati bilinmeyen kayıt', filters: [{ sql: `${CUBE}.normal_working_hours IS NULL` }], description: 'Rows whose source does not establish normal working hours.' },
    unknownLimitRecords: { type: 'count', title: 'Limiti bilinmeyen kayıt', filters: [{ sql: `${CUBE}.limit_status = 'unknownLimit'` }], description: 'Records with no verified monthly limit.' },
    limitExceededRecords: { type: 'count', title: 'Limit aşımı olan kayıt', filters: [{ sql: `${CUBE}.limit_status = 'limitExceeded'` }] },
    monthlyRiskRecords: { type: 'count', title: 'Aylık limit riski olan kayıt', filters: [{ sql: `${CUBE}.limit_status = 'riskMonthly'` }], description: 'Stored Atomic 90%-to-100% monthly risk classification.' },
    withinLimitRecords: { type: 'count', title: 'Limit içindeki kayıt', filters: [{ sql: `${CUBE}.limit_status = 'withinLimit'` }] },
    excessFmHours: { sql: 'excess_fm_hours', type: 'sum', title: 'Limit üstü fazla mesai saati', description: 'Sum of stored excess for rows with known monthly limits; unknown-limit rows are null and excluded.', meta: { unit: 'hours', precision: 2, labels: { tr: 'Limit üstü fazla mesai saati', en: 'Excess overtime hours', ar: 'ساعات العمل الإضافي فوق الحد' } } },
    knownLimitHours: { sql: 'fm_limit_hours', type: 'sum', title: 'Bilinen mesai limiti (saat)', description: 'Stored monthly limit; configured values are provisional and unknown limits remain null.', meta: { unit: 'hours', precision: 2, labels: { tr: 'Bilinen mesai limiti', en: 'Known overtime limit', ar: 'حد العمل الإضافي المعروف' } } },
    activePersonnel: { sql: 'personnel_id', type: 'countDistinct', title: 'Aktif personel sayısı', filters: [{ sql: `${CUBE}.currently_active = true` }], description: 'Personnel currently marked active, not historical activity at the month.' },
    overtimeToNormalHoursPct: { sql: `CASE WHEN ${CUBE.normalHoursUnknownRecords} > 0 THEN NULL ELSE 100.0 * ${CUBE.totalFmHours} / NULLIF(${CUBE.normalWorkingHours}, 0) END`, type: 'number', title: 'Fazla mesainin normal saate oranı (%)', description: 'Atomic department-summary rule: total overtime / total normal hours × 100; null when any source normal-hours value is unknown.', meta: { unit: 'percent', precision: 2, labels: { tr: 'Fazla mesainin normal saate oranı', en: 'Overtime as a share of normal hours', ar: 'نسبة العمل الإضافي إلى ساعات العمل العادية' } } },
  },
  dimensions: {
    id: { sql: 'id', type: 'string', primaryKey: true, shown: false },
    period: { sql: 'period_date', type: 'time', title: 'Dönem', meta: { labels: { tr: 'Dönem', en: 'Period', ar: 'الفترة' } } },
    currentlyActive: { sql: 'currently_active', type: 'boolean' },
    normalFmRatio: { sql: 'normal_fm_ratio', type: 'number', description: 'Stored Atomic personnel-month overtime / normal working hours × 100; do not average across people.' },
    company: { sql: 'company_name', type: 'string' },
    department: { sql: 'coalesce(master_department_name, department_name)', type: 'string', title: 'Departman', meta: { labels: { tr: 'Departman', en: 'Department', ar: 'القسم' } } },
    division: { sql: 'coalesce(master_division_name, division_name)', type: 'string' },
    occupationGroup: { sql: 'occupation_group', type: 'string' },
    limitStatus: { sql: 'limit_status', type: 'string' },
    hasKnownLimit: { sql: 'fm_limit_hours IS NOT NULL', type: 'boolean' },
    needsReview: { sql: 'needs_review', type: 'boolean', description: 'Stored Atomic review flag; it does not mean the record is pending processing.' },
  },
  segments: {
    limitExceeded: { sql: `${CUBE}.limit_status = 'limitExceeded'` },
    monthlyRisk: { sql: `${CUBE}.limit_status = 'riskMonthly'` },
    withinMonthlyLimit: { sql: `${CUBE}.limit_status = 'withinLimit'` },
    unknownLimit: { sql: `${CUBE}.limit_status = 'unknownLimit'` },
  },
});
