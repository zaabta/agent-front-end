cube('DailyReports', {
  sql: `
    SELECT r.id, r.report_date, r.status, r.actual_quantity, r.actual_manday,
      r.manhour, r.overtime_manhour, r.total_manhour, r.unit, r.type_code,
      r.kks, r.name_of_work, r.tp_activity, r.tp_detail, r.company,
      r.crew_region, r.worker_type, r.shift, d.name AS department
    FROM report_assistant.reports r
    LEFT JOIN public.daily_reports dr ON dr.id::text = r.id
    LEFT JOIN public.departments d ON d.id = dr.department_id
  `,
  measures: {
    reportCount: { type: 'count', title: 'Günlük rapor sayısı', description: 'Count of daily-report rows at the source report grain.', meta: { unit: 'reports', labels: { tr: 'Günlük rapor sayısı', en: 'Daily report count', ar: 'عدد التقارير اليومية' } } },
    metraj: { sql: 'actual_quantity', type: 'sum', title: 'Metraj', description: 'Stored reported quantity; filter or group by unit before totaling.', meta: { unit: 'unit-dependent quantity', labels: { tr: 'Metraj', en: 'Measured quantity', ar: 'الكمية المقاسة' } } },
    adamGun: { sql: 'actual_manday', type: 'sum', title: 'Adam-gün', description: 'Stored actual man-days.', meta: { unit: 'person-days', labels: { tr: 'Adam-gün', en: 'Man-days', ar: 'أيام العمل للفرد' } } },
    adamSaat: { sql: 'manhour', type: 'sum', title: 'Adam-saat', description: 'Alias of the stored manhour field, identical to DailyReports.manhour. Do not add both measures.', meta: { unit: 'hours', labels: { tr: 'Adam-saat', en: 'Man-hours', ar: 'ساعات العمل للفرد' } } },
    manhour: { sql: 'manhour', type: 'sum', title: 'Man-saat', description: 'Stored manhour field, distinct from total_manhour.', meta: { unit: 'hours', labels: { tr: 'Normal adam-saat', en: 'Stored man-hours', ar: 'ساعات العمل المسجلة' } } },
    overtimeManhour: { sql: 'overtime_manhour', type: 'sum', title: 'Fazla mesai saati', description: 'Stored overtime man-hours.', meta: { unit: 'hours', labels: { tr: 'Fazla mesai saati', en: 'Overtime hours', ar: 'ساعات العمل الإضافي' } } },
    totalManhour: { sql: 'total_manhour', type: 'sum', title: 'Toplam man-saat', description: 'Stored total man-hours; use this for totals instead of recalculating.', meta: { unit: 'hours', labels: { tr: 'Toplam adam-saat', en: 'Total man-hours', ar: 'إجمالي ساعات العمل' } } },
  },
  dimensions: {
    id: { sql: 'id', type: 'string', primaryKey: true, shown: false },
    reportDate: { sql: 'report_date', type: 'time', title: 'Rapor tarihi', meta: { labels: { tr: 'Rapor tarihi', en: 'Report date', ar: 'تاريخ التقرير' } } },
    status: { sql: 'status', type: 'string' },
    unit: { sql: 'unit', type: 'string', description: 'WBS measurement unit; quantities in different units cannot be combined.' },
    typeCode: { sql: 'type_code', type: 'string' },
    kks: { sql: 'kks', type: 'string' },
    work: { sql: 'name_of_work', type: 'string' },
    activity: { sql: 'tp_activity', type: 'string' },
    activityDetail: { sql: 'tp_detail', type: 'string' },
    company: { sql: 'company', type: 'string' },
    department: { sql: 'department', type: 'string', title: 'Departman', meta: { labels: { tr: 'Departman', en: 'Department', ar: 'القسم' } } },
    crewRegion: { sql: 'crew_region', type: 'string' },
    workerType: { sql: 'worker_type', type: 'string' },
    shift: { sql: 'shift', type: 'string' },
  },
});
