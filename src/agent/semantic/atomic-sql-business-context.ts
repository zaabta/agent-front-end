import type { SqlSchema } from './sql-query-validator.js';

export const ATOMIC_SQL_RELATIONS = [
  'report_assistant.reports', 'public.daily_reports', 'public.departments', 'public.fm_monthly_records',
  'public.personnel', 'public.attendance_devamsiz_deliveries', 'public.attendance_devamsiz_runs',
  'public.attendance_notification_recipients', 'public.attendance_recipient_assignments',
] as const;

// Columns mirror the existing Cube source models; identifiers remain join/count inputs only.
export const ATOMIC_SQL_SCHEMA: SqlSchema = {
  'report_assistant.reports': { columns: Object.fromEntries([
    ['id','text','PERSONAL',false], ['report_date','date','INTERNAL',true], ['status','text','INTERNAL',true],
    ['actual_quantity','numeric','AGGREGATE',true], ['actual_manday','numeric','AGGREGATE',true], ['manhour','numeric','AGGREGATE',true],
    ['overtime_manhour','numeric','AGGREGATE',true], ['total_manhour','numeric','AGGREGATE',true], ['unit','text','INTERNAL',true],
    ['type_code','text','INTERNAL',true], ['kks','text','INTERNAL',true], ['name_of_work','text','INTERNAL',true], ['tp_activity','text','INTERNAL',true],
    ['tp_detail','text','INTERNAL',true], ['company','text','INTERNAL',true], ['crew_region','text','INTERNAL',true], ['worker_type','text','INTERNAL',true], ['shift','text','INTERNAL',true],
  ].map(([name,type,classification,selectable]) => [name, { type, classification, selectable }])) },
  'public.daily_reports': { columns: Object.fromEntries([
    ['id','uuid','PERSONAL',false], ['department_id','uuid','PERSONAL',false],
  ].map(([name,type]) => [name, { type, classification: 'PERSONAL' as const, selectable: false }])) },
  'public.departments': { columns: { id: { type:'uuid',classification:'PERSONAL',selectable:false }, name: { type:'text',classification:'INTERNAL',selectable:true } } },
  'public.fm_monthly_records': { columns: Object.fromEntries([
    ['id','uuid','PERSONAL',false], ['personnel_id','uuid','PERSONAL',false], ['year','integer','INTERNAL',true], ['month','integer','INTERNAL',true],
    ['company_name','text','INTERNAL',true], ['department_name','text','INTERNAL',true], ['division_name','text','INTERNAL',true],
    ['master_department_name','text','INTERNAL',true], ['master_division_name','text','INTERNAL',true], ['tcentral_personnel_type','text','INTERNAL',true],
    ['occupation_group','text','INTERNAL',true], ['attendance_days','numeric','AGGREGATE',true], ['normal_working_days','numeric','AGGREGATE',true],
    ['normal_fm_ratio','numeric','AGGREGATE',true], ['fm_record_count','integer','AGGREGATE',true], ['total_fm_hours','numeric','AGGREGATE',true],
    ['fm_limit_hours','numeric','AGGREGATE',true], ['excess_fm_hours','numeric','AGGREGATE',true], ['limit_status','text','INTERNAL',true], ['needs_review','boolean','INTERNAL',true],
  ].map(([name,type,classification,selectable]) => [name, { type, classification, selectable }])) },
  'public.personnel': { columns: { id: { type:'uuid',classification:'PERSONAL',selectable:false }, personnel_type: { type:'text',classification:'INTERNAL',selectable:true }, is_active: { type:'boolean',classification:'INTERNAL',selectable:true } } },
  'public.attendance_devamsiz_runs': { columns: Object.fromEntries([
    ['id','uuid','PERSONAL',false], ['work_date','date','INTERNAL',true], ['schedule_slot','text','INTERNAL',true], ['started_at','timestamptz','INTERNAL',true], ['finished_at','timestamptz','INTERNAL',true],
    ...['duration_ms','fetched_count','devamsiz_count','email_recipient_count','email_sent_count','unrouted_count','identity_matched_count','unresolved_identity_count','unresolved_assignment_count','skipped_count','duplicate_count'].map((n)=>[n,'integer','AGGREGATE',true]),
    ...['state','email_status','error_code'].map((n)=>[n,'text','INTERNAL',true]),
  ].map(([name,type,classification,selectable]) => [name,{type,classification,selectable}])) },
  'public.attendance_devamsiz_deliveries': { columns: Object.fromEntries([
    ['id','uuid','PERSONAL',false], ['run_id','uuid','PERSONAL',false], ['recipient_id','uuid','PERSONAL',false],
    ...['delivery_kind','state','error_code'].map((n)=>[n,'text','INTERNAL',true]),
    ...['attempt_count'].map((n)=>[n,'integer','AGGREGATE',true]),
    ...['started_at','finished_at','smtp_accepted_at'].map((n)=>[n,'timestamptz','INTERNAL',true]),
  ].map(([name,type,classification,selectable=true]) => [name,{type,classification,selectable}])) },
  'public.attendance_notification_recipients': { columns: Object.fromEntries([
    ['id','uuid','PERSONAL',false], ['name','text','INTERNAL',true], ['company','text','INTERNAL',true], ['department','text','INTERNAL',true], ['is_active','boolean','INTERNAL',true],
  ].map(([name,type,classification,selectable]) => [name,{type,classification,selectable}])) },
  'public.attendance_recipient_assignments': { columns: Object.fromEntries([
    ['id','uuid','PERSONAL',false], ['recipient_id','uuid','PERSONAL',false], ['valid_from','timestamptz','INTERNAL',true], ['valid_to','timestamptz','INTERNAL',true],
  ].map(([name,type,classification,selectable]) => [name,{type,classification,selectable}])) },
};

// Business-owned units for the model's query review and generation context.
export const ATOMIC_METRIC_UNITS: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(['manhour', 'overtime_manhour', 'total_manhour'].map(name => [`report_assistant.reports.${name}`, 'person_hour'])),
  'report_assistant.reports.actual_manday': 'person_day',
  ...Object.fromEntries(['total_fm_hours', 'excess_fm_hours', 'fm_limit_hours'].map(name => [`public.fm_monthly_records.${name}`, 'person_hour'])),
  ...Object.fromEntries(['attendance_days', 'normal_working_days'].map(name => [`public.fm_monthly_records.${name}`, 'person_day'])),
});

export const ATOMIC_SQL_BUSINESS_CONTEXT = `
Daily reports: report_assistant.reports is the authoritative report grain. daily_reports and departments may enrich it only through live verified relationships. The report view is the fact source (left side); join its text id to daily_reports.id cast to text only when the capability declares castToTextOrigin, then join daily_reports.department_id to departments.id. Do not assume uniqueness of the view or reverse this join. IDs remain protected. Use stored actual_quantity only grouped/filtered by one unit; never combine units. Use stored actual_manday (Adam-Gün, person-days), manhour (normal working hours), overtime_manhour (overtime hours), and total_manhour (Adam-Saat, total person-hours); total_manhour is not reconstructed. These metrics are not interchangeable, including for trends, rankings and percentage changes. Preserve the metric explicitly requested in the current question over historical context.
Fazla Mesai: fm_monthly_records contains processed Atomic monthly data. Use stored total_fm_hours, excess_fm_hours, fm_limit_hours and limit_status; Atomic marks an exceeded monthly limit as 'limitExceeded', risk as 'riskMonthly', within limit as 'withinLimit', and unknown as 'unknownLimit'. Unknown limits stay unknown. normal_working_hours follows Atomic: 9 hours per normal day for white-collar, 7.5 for blue-collar, else NULL; a ratio must not average stored normal_fm_ratio across people. FM department_name (not master_department_name) matches departments.name in the local test dataset. Use this relationship only when live capabilities approve it. Daily Reports overtime_manhour is not the FM system total_fm_hours. For a cross-source comparison over a fixed period, aggregate each fact independently by its direct department key, then join FM department_name on the left to the Daily Reports grouped departments.name on the right. Do not join raw facts or treat missing source values as zero. Multi-period comparisons require matching period grain as well; do not join monthly aggregates by department alone. personnel may join on personnel_id; its current is_active flag is not historical activity.
Devamsızlık: attendance_devamsiz_runs are persisted TCentral processing snapshots; fetched/devamsiz counts are run counts, not unique absent personnel or absence days. Delivery and notification group configuration are available through the persisted delivery, recipient, and assignment relations. There are no persisted person/day absence events, so absence rates, repeated-person absence, and absent-person lists are unsupported. Current recipient assignments require valid_to IS NULL AND valid_from <= CURRENT_TIMESTAMP.
Do not infer missing values or unsupported relationships. Derived analytical calculations may use approved numeric measures with explicit operands and units. For ratios use aggregated numerator divided by aggregated denominator, with NULLIF for zero. If the denominator is ambiguous, clarify rather than invent an official KPI. Do all calculations in PostgreSQL. Return only aggregate or category/time fields; never expose personal identifiers or email addresses.
`.trim();
