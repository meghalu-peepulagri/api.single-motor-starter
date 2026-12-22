import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, SQL, sql, getTableColumns, desc } from "drizzle-orm";
import db from "../../database/configuration.js";
import BadRequestException from "../../exceptions/bad-request-exception.js";

type DbTransaction = Parameters<Parameters<typeof db["transaction"]>[0]>[0];
import { motorSchedules, type MotorSchedule } from "../../database/schemas/motor-schedules.js";
import type { MotorScheduleFilters, ScheduleHistoryFilters } from "../../helpers/motor-schedule-filter-helper.js";
import { getPaginationData } from "../../helpers/pagination-helper.js";
import {
  buildScheduleData,
  dateToYYMMDD,
  expandDateRangeByDays,
  nextDayYYMMDD,
  normalizeMotorSchedulePayload,
  todayAsYYMMDD
} from "../../helpers/motor-schedule-payload-helper.js";
import {
  checkIntraArrayConflicts,
  checkMotorScheduleConflict,
  timeToMinutes,
  validateScheduleTypeRules,
  wallClockMinutes
} from "../../helpers/motor-helper.js";
import { validatedRequest } from "../../validations/validate-request.js";
import {
  CREATE_MOTOR_SCHEDULE_VALIDATION_CRITERIA,
  MOTOR_NOT_FOUND
} from "../../constants/app-constants.js";
import {
  getSingleRecordByMultipleColumnValues,
  saveRecords
} from "./base-db-services.js";
import { motors } from "../../database/schemas/motors.js";
import type { ValidatedMotorSchedule, ValidatedMotorScheduleArray } from "../../validations/schema/motor-schedule-validators.js";
import { starterBoxes } from "../../database/schemas/starter-boxes.js";
import { evaluateScheduleStatus, resolveTerminalStatus } from "../../helpers/schedule-status-evaluator.js";
import type { ScheduleForEvaluation } from "../../types/app-types.js";
import { motorScheduleLogs } from "../../database/schemas/motor-schedule-logs.js";

const ACTIVE_STATUSES = ["RUNNING", "PENDING", "SCHEDULED", "WAITING_NEXT_CYCLE", "STOPPED", "RESTARTED", "PARTIAL", "UNDELIVERED", "MISSED"] as const;

// A schedule in one of these statuses is done with its device slot (device_schedule_id)
// and its app-level slot (schedule_id) — whatever happened, it's over, so a new schedule
// can reuse that slot number. STOPPED is deliberately excluded: a stopped schedule can
// still be restarted into the same slot, so it keeps occupying it.
export const SLOT_FREE_STATUSES = ["DELETED", "FAILED", "COMPLETED", "PARTIAL", "MISSED"] as const;

export async function getNextScheduleIdForMotor(motorId: number): Promise<number> {
  const reusable = await db
    .select({ scheduleId: motorSchedules.schedule_id })
    .from(motorSchedules)
    .where(and(
      eq(motorSchedules.motor_id, motorId),
      sql`(${motorSchedules.status} = 'ARCHIVED' OR ${motorSchedules.schedule_status} IN ('DELETED', 'FAILED'))`,
      sql`NOT EXISTS (
        SELECT 1 FROM motor_schedules ms2
        WHERE ms2.motor_id = ${motorId}
          AND ms2.schedule_id = ${motorSchedules.schedule_id}
          AND ms2.status != 'ARCHIVED'
          AND ms2.schedule_status NOT IN ('DELETED', 'FAILED')
      )`,
    ))
    .orderBy(motorSchedules.schedule_id)
    .limit(1);

  if (reusable.length > 0) {
    return reusable[0].scheduleId;
  }

  // No reusable ID found — fallback to max + 1
  const result = await db
    .select({ maxId: sql<number>`COALESCE(MAX(${motorSchedules.schedule_id}), 0)` })
    .from(motorSchedules)
    .where(eq(motorSchedules.motor_id, motorId));

  return (result[0]?.maxId ?? 0) + 1;
}

export async function findConflictingSchedules(
  motorId: number,
  scheduleStartDate?: number | null,
  scheduleEndDate?: number | null,
  daysOfWeek: number[] = [],
  excludeScheduleIds?: number | number[],
) {
  const excludeIds = excludeScheduleIds === undefined ? [] : Array.isArray(excludeScheduleIds) ? excludeScheduleIds : [excludeScheduleIds];

  const conditions: SQL[] = [
    eq(motorSchedules.motor_id, motorId),
    ne(motorSchedules.status, "ARCHIVED"),
    inArray(motorSchedules.schedule_status, [...ACTIVE_STATUSES]),
  ];

  if (excludeIds.length > 0) {
    conditions.push(notInArray(motorSchedules.id, excludeIds));
  }

  // Build date/day filter: match by date range overlap OR overlapping days
  const dateOrDayConditions: SQL[] = [];

  if (scheduleStartDate && scheduleEndDate) {
    // Date range overlap: existing.start <= new.end AND existing.end >= new.start
    dateOrDayConditions.push(
      sql`${motorSchedules.schedule_start_date} <= ${scheduleEndDate} AND ${motorSchedules.schedule_end_date} >= ${scheduleStartDate}`,
    );
  } else if (scheduleStartDate) {
    // Fallback: single date match (start date only)
    dateOrDayConditions.push(
      sql`${motorSchedules.schedule_start_date} <= ${scheduleStartDate} AND ${motorSchedules.schedule_end_date} >= ${scheduleStartDate}`,
    );
  }

  if (daysOfWeek.length > 0) {
    dateOrDayConditions.push(
      sql`${motorSchedules.days_of_week} && ARRAY[${sql.join(daysOfWeek.map(d => sql`${d}`), sql`,`)}]::int[]`,
    );
  }

  if (dateOrDayConditions.length > 0) {
    conditions.push(
      dateOrDayConditions.length === 1
        ? dateOrDayConditions[0]
        : sql`(${sql.join(dateOrDayConditions, sql` OR `)})`,
    );
  }

  return await db.query.motorSchedules.findMany({
    where: and(...conditions),
    columns: {
      id: true,
      schedule_id: true,
      start_time: true,
      end_time: true,
      schedule_start_date: true,
      schedule_end_date: true,
      days_of_week: true,
    },
  });
}

// =================== FIND BY SCHEDULE_ID (per-motor ID) ===================

/**
 * Find an active schedule by its schedule_id (per-motor auto-increment ID).
 */
export async function findScheduleByScheduleId(scheduleId: number) {
  return await db.query.motorSchedules.findFirst({
    where: and(
      eq(motorSchedules.schedule_id, scheduleId),
      inArray(motorSchedules.schedule_status, [...ACTIVE_STATUSES]),
      ne(motorSchedules.status, "ARCHIVED"),
    ),
    columns: {
      id: true,
      schedule_id: true,
      schedule_status: true,
      acknowledgement: true,
    },
  });
}

// =================== SCHEDULE LOOKUP QUERIES ==================
/**
 * Find an active schedule by its ID (for stop operation).
 */
export async function findActiveScheduleById(scheduleId: number) {
  return await db.query.motorSchedules.findFirst({
    where: and(
      eq(motorSchedules.id, scheduleId),
      inArray(motorSchedules.schedule_status, [...ACTIVE_STATUSES]),
    ),
  });
}

/**
 * Find all active/pending schedules for a motor (for stop-all operation). */
export async function findAllActiveSchedulesForMotor(motorId: number) {
  return await db.query.motorSchedules.findMany({
    where: and(
      eq(motorSchedules.motor_id, motorId),
      inArray(motorSchedules.schedule_status, [...ACTIVE_STATUSES]),
    ),
  });
}

// =================== SCHEDULE STATUS OPERATIONS ===================

/**
 * Batch stop schedules by IDs (mark as STOPPED + manually_stopped).
 */
export async function cancelSchedulesByIds(scheduleIds: number[]) {
  if (scheduleIds.length === 0) return;

  const now = new Date();
  return await db
    .update(motorSchedules)
    .set({
      schedule_status: "STOPPED",
      manually_stopped: true,
      paused_at: now,
      enabled: false,
      updated_at: now,
    })
    .where(inArray(motorSchedules.id, scheduleIds))
    .returning();
}

/**
 * Stop a single schedule (mark as STOPPED + manually_stopped).
 */
export async function stopScheduleById(scheduleId: number) {
  const now = new Date();
  return await db
    .update(motorSchedules)
    .set({
      schedule_status: "STOPPED",
      manually_stopped: true,
      paused_at: now,
      enabled: false,
      updated_at: now,
    })
    .where(eq(motorSchedules.id, scheduleId))
    .returning();
}

/**
 * Restart a schedule (mark as SCHEDULED + clear manually_stopped).
 */
export async function restartScheduleById(scheduleId: number) {
  const now = new Date();
  return await db
    .update(motorSchedules)
    .set({
      schedule_status: "SCHEDULED",
      manually_stopped: false,
      restarted_at: now,
      enabled: true,
      updated_at: now,
    })
    .where(eq(motorSchedules.id, scheduleId))
    .returning();
}

/**
 * Restart multiple schedules by ids (mark as SCHEDULED + clear manually_stopped).
 */
export async function restartSchedulesByIds(scheduleIds: number[]) {
  if (scheduleIds.length === 0) return;

  const now = new Date();
  return await db
    .update(motorSchedules)
    .set({
      schedule_status: "SCHEDULED",
      manually_stopped: false,
      restarted_at: now,
      enabled: true,
      updated_at: now,
    })
    .where(inArray(motorSchedules.id, scheduleIds))
    .returning();
}

// =================== MAX END DATE FOR DATE RANGE FILTER ===================

/**
 * Get the highest schedule_end_date for a given motor and starter.
 */
export async function getMaxEndDate(motorId: number, starterId: number): Promise<number | null> {
  const result = await db
    .select({ maxEndDate: sql<number>`MAX(${motorSchedules.schedule_end_date})` })
    .from(motorSchedules)
    .where(and(
      eq(motorSchedules.motor_id, motorId),
      eq(motorSchedules.starter_id, starterId),
      ne(motorSchedules.status, "ARCHIVED"),
    ));

  return result[0]?.maxEndDate ?? null;
}

// =================== LIST WITH FILTERS ===================

/**
 * Find schedules with filters and pagination.
 */
export async function findSchedulesByFilters(
  filters: MotorScheduleFilters,
  page = 1,
  limit = 10,
) {
  const conditions: SQL[] = [ne(motorSchedules.status, "ARCHIVED")];

  if (filters.starter_id) {
    conditions.push(eq(motorSchedules.starter_id, filters.starter_id));
  }
  if (filters.motor_id) {
    conditions.push(eq(motorSchedules.motor_id, filters.motor_id));
  }
  if (filters.schedule_status) {
    conditions.push(
      eq(
        motorSchedules.schedule_status,
        filters.schedule_status as MotorSchedule["schedule_status"]
      )
    );
  }
  if (filters.type) {
    conditions.push(
      eq(
        motorSchedules.schedule_type,
        filters.type as MotorSchedule["schedule_type"]
      )
    );
  }
  if (filters.schedule_start_date && filters.schedule_end_date) {
    conditions.push(lte(motorSchedules.schedule_start_date, filters.schedule_end_date));
    conditions.push(gte(motorSchedules.schedule_end_date, filters.schedule_start_date));
  } else if (filters.schedule_start_date) {
    conditions.push(lte(motorSchedules.schedule_start_date, filters.schedule_start_date));
    conditions.push(gte(motorSchedules.schedule_end_date, filters.schedule_start_date));
    // For repeat schedules: only return records whose days_of_week includes the queried day
    const queriedDate = String(filters.schedule_start_date).padStart(6, "0");
    const yyyy = 2000 + parseInt(queriedDate.slice(0, 2), 10);
    const mm = parseInt(queriedDate.slice(2, 4), 10) - 1;
    const dd = parseInt(queriedDate.slice(4, 6), 10);
    const dow = new Date(Date.UTC(yyyy, mm, dd)).getUTCDay(); // 0=Sun..6=Sat
    conditions.push(
      sql`(
        ${motorSchedules.repeat} = 0
        OR array_length(${motorSchedules.days_of_week}, 1) IS NULL
        OR array_length(${motorSchedules.days_of_week}, 1) = 0
        OR ${motorSchedules.days_of_week} @> ARRAY[${dow}]::int[]
      )`
    );
  } else if (filters.schedule_end_date) {
    conditions.push(lte(motorSchedules.schedule_start_date, filters.schedule_end_date));
  }
  if (filters.repeat !== undefined) {
    conditions.push(eq(motorSchedules.repeat, filters.repeat));
  }
  if (filters.enabled !== undefined) {
    conditions.push(eq(motorSchedules.enabled, filters.enabled));
  }
  if (filters.day_of_week !== undefined) {
    conditions.push(
      sql`${motorSchedules.days_of_week} @> ARRAY[${filters.day_of_week}]::int[]`
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [countResult, runningCountResult] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(motorSchedules)
      .where(whereClause),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(motorSchedules)
      .where(
        whereClause
          ? and(
            whereClause,
            eq(motorSchedules.schedule_status, "RUNNING")
          )
          : eq(motorSchedules.schedule_status, "RUNNING")
      ),
  ]);

  const total_records = countResult[0]?.count || 0;
  const running_count = runningCountResult[0]?.count || 0;
  const total_pages = Math.ceil(total_records / limit) || 1;
  const offset = (page - 1) * limit;

  const pagination_info = {
    total_records,
    total_pages,
    page_size: limit,
    current_page: page > total_pages ? total_pages : page,
    next_page: page >= total_pages ? null : page + 1,
    prev_page: page <= 1 ? null : page - 1,
  };

  const schedule_summary = {
    total_schedules: total_records,
    running_count,
  };

  if (total_records === 0) {
    return { pagination_info, schedule_summary, records: [] };
  }

  //  FIXED QUERY WITH JOIN
  const rawRecords = await db
    .select({
      ...getTableColumns(motorSchedules),
      starter_device_allocation: starterBoxes.device_allocation,
      starter_pcb_number: starterBoxes.pcb_number,
      starter_mac_address: starterBoxes.mac_address,
      motor_support_type: starterBoxes.motor_support_type,
      payload_version: starterBoxes.payload_version,
      motor_reference: motors.motor_reference,
    })
    .from(motorSchedules)
    .leftJoin(
      starterBoxes,
      eq(motorSchedules.starter_id, starterBoxes.id)
    )
    .leftJoin(
      motors,
      eq(motorSchedules.motor_id, motors.id)
    )
    .where(whereClause)
    .orderBy(asc(motorSchedules.start_date_time))
    .limit(limit)
    .offset(offset);

  //  CLEAN MAPPING (no null-object issue)
  const records = rawRecords.map((record) => ({
    ...record,
    starter_box: record.starter_id
      ? {
        starter_id: record.starter_id,
        device_allocation: record.starter_device_allocation,
        pcb_number: record.starter_pcb_number,
        mac_address: record.starter_mac_address,
      }
      : null,
  }));

  return { pagination_info, schedule_summary, records };
}

// =================== PENDING SCHEDULES FOR DEVICE SYNC ===================

/**
 * Returns MAX(schedule_end_date) per starter_id for acknowledged schedules
 * whose end date is >= todayNum. Used to determine whether the device still
 * has active schedules so the next batch is withheld until they expire.
 */
export async function findMaxAckedEndDatePerStarter(todayNum: number): Promise<Map<number, number>> {
  const rows = await db
    .select({
      starter_id: motorSchedules.starter_id,
      max_end_date: sql<number>`MAX(${motorSchedules.schedule_end_date})`,
    })
    .from(motorSchedules)
    .where(and(
      eq(motorSchedules.acknowledgement, 1),
      gte(motorSchedules.schedule_end_date, todayNum),
      ne(motorSchedules.status, "ARCHIVED"),
      notInArray(motorSchedules.schedule_status, [...SLOT_FREE_STATUSES]),
    ))
    .groupBy(motorSchedules.starter_id);

  return new Map(
    rows
      .filter((r): r is { starter_id: number; max_end_date: number } => r.starter_id != null)
      .map(r => [r.starter_id, r.max_end_date]),
  );
}

/**
 * Fetch unacknowledged, active schedules where schedule_start_date >= today.
 * Upper bound (today+2) is applied per-starter in the caller based on the
 * last acknowledged end date, so we only return the floor here.
 */
export async function findPendingSchedulesForSync() {
  const todayNum = dateToYYMMDD(new Date());

  return await db.query.motorSchedules.findMany({
    where: and(
      eq(motorSchedules.acknowledgement, 0),
      eq(motorSchedules.enabled, true),
      ne(motorSchedules.status, "ARCHIVED"),
      inArray(motorSchedules.schedule_status, ["PENDING"]),
      gte(motorSchedules.schedule_start_date, todayNum),
    ),
    columns: {
      id: true,
      starter_id: true,
      motor_id: true,
      schedule_id: true,
      device_schedule_id: true,
      schedule_type: true,
      schedule_start_date: true,
      schedule_end_date: true,
      start_time: true,
      end_time: true,
      runtime_minutes: true,
      cycle_on_minutes: true,
      cycle_off_minutes: true,
      repeat: true,
      days_of_week: true,
      bit_wise_days: true,
      power_loss_recovery: true,
      power_loss_recovery_time: true,
      enabled: true,
    },
    // motor_reference drives the per-motor payload key (m1/m2/...) on multi-motor boxes.
    with: { motor: { columns: { motor_reference: true } } },
    orderBy: (ms, { asc }) => [asc(ms.starter_id), asc(ms.schedule_id)],
  });
}

/**
 * Fetch unacknowledged, PENDING schedules for ONE starter (and optionally one motor)
 * within the today→+2 day window. Used by the heartbeat-driven push path: when a
 * device pings us we already know its id, so we skip the cross-starter join the
 * cron version does.
 */
export async function findPendingSchedulesForStarter(starterId: number, motorId?: number) {
  const todayNum = dateToYYMMDD(new Date());
  const yesterdayDate = new Date();
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterdayNum = dateToYYMMDD(yesterdayDate);

  const baseConditions = [
    eq(motorSchedules.starter_id, starterId),
    eq(motorSchedules.acknowledgement, 0),
    // publish_attempts is NOT filtered here — it's set to 1 on every heartbeat-driven
    // attempt (schedule-sync-helper.ts) BEFORE the publish outcome is known, purely so
    // an admin can see "this one has been tried." Requiring it to stay 0 meant a single
    // unacknowledged attempt (a dropped packet, a brief connectivity blip) permanently
    // excluded the schedule from every future heartbeat, even though the retry log
    // message claims "will retry next heartbeat." acknowledgement=0 alone already
    // correctly scopes "still needs to be (re)sent."
    ne(motorSchedules.status, "ARCHIVED"),
    inArray(motorSchedules.schedule_status, ["PENDING"]),
    // Normal 3-day window OR yesterday's cross-midnight schedules still within execution window
    // (start_date = yesterday but end_date = today → schedule crosses midnight, may still be running)
    or(
      gte(motorSchedules.schedule_start_date, todayNum),
      and(
        eq(motorSchedules.schedule_start_date, yesterdayNum),
        gte(motorSchedules.schedule_end_date, todayNum),
      ),
    ),
  ];
  if (motorId != null) {
    baseConditions.push(eq(motorSchedules.motor_id, motorId));
  }

  return await db.query.motorSchedules.findMany({
    where: and(...baseConditions),
    columns: {
      id: true,
      starter_id: true,
      motor_id: true,
      schedule_id: true,
      device_schedule_id: true,
      schedule_type: true,
      schedule_start_date: true,
      schedule_end_date: true,
      start_time: true,
      end_time: true,
      runtime_minutes: true,
      cycle_on_minutes: true,
      cycle_off_minutes: true,
      repeat: true,
      days_of_week: true,
      bit_wise_days: true,
      power_loss_recovery: true,
      power_loss_recovery_time: true,
      enabled: true,
    },
    // motor_reference drives the per-motor payload key (m1/m2/...) on multi-motor boxes.
    with: { motor: { columns: { motor_reference: true } } },
    orderBy: (ms, { asc }) => [asc(ms.schedule_id)],
  });
}

/**
 * Fetch all unacknowledged PENDING schedules for ONE starter (and optionally one motor).
 * No date-window filter — used by the republish endpoint to force-push any stuck PENDING
 * records regardless of how far in the future their start date is.
 */
export async function findPendingSchedulesForRepublish(starterId: number, motorId?: number) {
  const conditions = [
    eq(motorSchedules.starter_id, starterId),
    eq(motorSchedules.acknowledgement, 0),
    ne(motorSchedules.status, "ARCHIVED"),
    inArray(motorSchedules.schedule_status, ["PENDING"]),
  ];
  if (motorId != null) {
    conditions.push(eq(motorSchedules.motor_id, motorId));
  }

  return await db.query.motorSchedules.findMany({
    where: and(...conditions),
    columns: {
      id: true,
      starter_id: true,
      motor_id: true,
      schedule_id: true,
      device_schedule_id: true,
      schedule_type: true,
      schedule_start_date: true,
      schedule_end_date: true,
      start_time: true,
      end_time: true,
      runtime_minutes: true,
      cycle_on_minutes: true,
      cycle_off_minutes: true,
      repeat: true,
      days_of_week: true,
      bit_wise_days: true,
      power_loss_recovery: true,
      power_loss_recovery_time: true,
      enabled: true,
    },
    // motor_reference drives the per-motor payload key (m1/m2/...) on multi-motor boxes.
    with: { motor: { columns: { motor_reference: true } } },
    orderBy: (ms, { asc }) => [asc(ms.schedule_id)],
  });
}

// =================== EXPIRED SCHEDULE CLEANUP ===================

/**
 * Finds all schedules for a starter whose end date has passed and resolves each one to
 * its real outcome (COMPLETED/PARTIAL/MISSED) via the same terminal-status logic the
 * live evaluator uses — rather than blindly marking every one DELETED. DELETED is
 * reserved for an actual user delete; overwriting every past-date schedule with it
 * destroyed the real run outcome and made it permanently unrecoverable (a DELETED row
 * is excluded from all later evaluation).
 * Returns the freed device_schedule_ids so the caller can reuse those slots — any of
 * these resolved statuses (see SLOT_FREE_STATUSES) frees the slot the same as DELETED
 * did before.
 * Called before every publish so the device never holds stale past-date schedules.
 */
export async function findAndDeleteExpiredSchedules(
  starterId: number,
  motorId?: number,
): Promise<number[]> {
  const todayNum = dateToYYMMDD(new Date());

  const conditions: SQL[] = [
    eq(motorSchedules.starter_id, starterId),
    lt(motorSchedules.schedule_end_date, todayNum),
    ne(motorSchedules.status, "ARCHIVED"),
    notInArray(motorSchedules.schedule_status, [...SLOT_FREE_STATUSES]),
  ];
  if (motorId != null) {
    conditions.push(eq(motorSchedules.motor_id, motorId));
  }

  const expired = await db.query.motorSchedules.findMany({
    where: and(...conditions),
    columns: {
      id: true,
      device_schedule_id: true,
      schedule_status: true,
      schedule_type: true,
      start_time: true,
      end_time: true,
      runtime_minutes: true,
      cycle_on_minutes: true,
      cycle_off_minutes: true,
      actual_started_at: true,
      actual_start_time: true,
      actual_run_time: true,
    },
  });

  if (expired.length === 0) return [];

  const now = new Date();
  const resolvedById = new Map<number, MotorSchedule["schedule_status"]>();
  for (const record of expired) {
    const startMinutes = timeToMinutes(record.start_time);
    const endMinutes = timeToMinutes(record.end_time);
    const resolved = resolveTerminalStatus(record as unknown as ScheduleForEvaluation, startMinutes, endMinutes, now);
    resolvedById.set(record.id, resolved.newStatus as MotorSchedule["schedule_status"]);
  }

  const groups = new Map<MotorSchedule["schedule_status"], number[]>();
  for (const [id, status] of resolvedById) {
    const list = groups.get(status) ?? [];
    list.push(id);
    groups.set(status, list);
  }

  await batchUpdateScheduleStatuses(
    [...groups.entries()].map(([status, ids]) => ({ status: status as any, ids, last_stopped_at: now }))
  );

  await db.insert(motorScheduleLogs).values(
    expired.map(record => ({
      schedule_id: record.id,
      event_type: "STATUS_CHANGED" as const,
      actor_type: "system",
      old_status: record.schedule_status,
      new_status: resolvedById.get(record.id)!,
    }))
  );

  return expired
    .map(r => r.device_schedule_id)
    .filter((id): id is number => id != null);
}

// =================== BATCH STATUS UPDATE FOR SYNC ===================

/**
 * Batch update schedule statuses grouped by newStatus.
 * Max 3 queries (RUNNING, COMPLETED, WAITING_NEXT_CYCLE) instead of N individual updates.
 */
export async function batchUpdateScheduleStatuses(
  groups: {
    status: "SCHEDULED" | "RUNNING" | "COMPLETED" | "PARTIAL" | "MISSED" | "FAILED" | "WAITING_NEXT_CYCLE";
    ids: number[];
    last_started_at?: Date;
    last_stopped_at?: Date;
    completed_at?: Date;
  }[],
) {
  const results = [];
  for (const group of groups) {
    if (group.ids.length === 0) continue;

    const setData: {
      schedule_status: MotorSchedule["schedule_status"];
      updated_at: Date;
      last_started_at?: Date;
      last_stopped_at?: Date;
      completed_at?: Date;
      actual_start_time?: string | null;
      actual_end_time?: string | null;
      actual_run_time?: number | null;
    } = {
      schedule_status: group.status,
      updated_at: new Date(),
    };
    if (group.last_started_at) setData.last_started_at = group.last_started_at;
    if (group.last_stopped_at) setData.last_stopped_at = group.last_stopped_at;
    if (group.completed_at) setData.completed_at = group.completed_at;

    // "Started" is the device's first start, not when this sync ran — otherwise a resume
    // after PARTIAL replaces the real start (08:56) with the resume time (16:01).
    const startedAtSql = group.last_started_at
      ? { last_started_at: sql`COALESCE(${motorSchedules.actual_started_at}, ${group.last_started_at.toISOString()}::timestamp)` }
      : {};

    const result = await db
      .update(motorSchedules)
      .set({ ...setData, ...startedAtSql })
      .where(inArray(motorSchedules.id, group.ids))
      .returning({ id: motorSchedules.id });

    results.push(...result);
  }
  return results;
}

// =================== EVALUATABLE SCHEDULES FOR STATUS SYNC ===================

/**
 * Fetch all schedules whose status can be evaluated by the cron sync.
 * Targets: PENDING, SCHEDULED, RUNNING, WAITING_NEXT_CYCLE, PARTIAL (enabled & not archived).
 */
export async function findEvaluatableSchedules() {
  const today = todayAsYYMMDD();
  return await db.query.motorSchedules.findMany({
    where: and(
      eq(motorSchedules.enabled, true),
      ne(motorSchedules.status, "ARCHIVED"),
      inArray(motorSchedules.schedule_status, ["PENDING", "SCHEDULED", "RUNNING", "WAITING_NEXT_CYCLE", "PARTIAL"]),
      or(
        // already active — always evaluate regardless of date
        inArray(motorSchedules.schedule_status, ["RUNNING", "PARTIAL"]),
        // today falls within the schedule's date range
        and(
          lte(motorSchedules.schedule_start_date, today),
          gte(motorSchedules.schedule_end_date, today),
        ),
      ),
    ),
    columns: {
      id: true,
      schedule_type: true,
      schedule_status: true,
      start_time: true,
      end_time: true,
      schedule_start_date: true,
      schedule_end_date: true,
      days_of_week: true,
      bit_wise_days: true,
      repeat: true,
      runtime_minutes: true,
      cycle_on_minutes: true,
      cycle_off_minutes: true,
      last_started_at: true,
      enabled: true,
      actual_start_time: true,
      actual_end_time: true,
      actual_started_at: true,
      actual_ended_at: true,
      actual_run_time: true,
      completed_at: true,
      acknowledgement: true,
      start_date_time: true,
      end_date_time: true,
    },
  });
}

// =================== ACTUAL SCHEDULE FIELDS ===================

export async function updateActualScheduleFields(
  motorId: number,
  starterId: number,
  scheduleId: number,
  actualData: {
    actual_start_time: string | null;
    actual_end_time: string | null;
    actual_started_at?: Date | null;
    actual_ended_at?: Date | null;
    actual_run_time: number | null;
    actual_type: "TIME_BASED" | "CYCLIC" | null;
    missed_minutes?: number | null;
    failure_at?: Date | null;
    failure_reason?: string | null;
    failure_code?: number | null;
    device_schedule_status?: number | null;
  },
  trx: DbTransaction
) {
  const now = new Date();
  // schedule_id is a device slot (1–32) reused across many records — one row per
  // day for repeating schedules. Without a date filter the update would clobber
  // every row sharing this slot. Today's row is the one the device is reporting on.
  const today = todayAsYYMMDD();

  // Recompute actual_run_time from wall-clock window (seconds-inclusive end minute)
  // so device-reported integer-floor doesn't make a fully-run schedule look short.
  let computedRunTime = actualData.actual_run_time;
  // if (actualData.actual_start_time && actualData.actual_end_time) {
  //   computedRunTime = wallClockMinutes(actualData.actual_start_time, actualData.actual_end_time);
  // }

  // The device reports a fresh start (and can reset its run counter) when the motor starts
  // again inside the same window, e.g. after a power cut. Keep the first start and never let
  // the run time go down, so a restart doesn't hide the earlier run. End fields stay the
  // latest report: the evaluator reads actual_ended_at to know whether the motor is off now.
  const startedAt = actualData.actual_started_at ?? null;
  await trx
    .update(motorSchedules)
    .set({
      actual_start_time: sql`COALESCE(${motorSchedules.actual_start_time}, ${actualData.actual_start_time})`,
      actual_end_time: actualData.actual_end_time,
      actual_started_at: sql`COALESCE(${motorSchedules.actual_started_at}, ${startedAt ? startedAt.toISOString() : null}::timestamp)`,
      actual_ended_at: actualData.actual_ended_at ?? null,
      actual_run_time: computedRunTime == null
        ? sql`${motorSchedules.actual_run_time}`
        : sql`GREATEST(COALESCE(${motorSchedules.actual_run_time}, 0), ${computedRunTime})`,
      actual_type: actualData.actual_type,
      missed_minutes: actualData.missed_minutes ?? null,
      failure_at: actualData.failure_at ?? null,
      ...(actualData.failure_reason ? { failure_reason: actualData.failure_reason } : {}),
      ...(actualData.failure_code ? { failure_code: actualData.failure_code } : {}),
      device_schedule_status: actualData.device_schedule_status ?? null,
      updated_at: now,
    })
    .where(
      and(
        eq(motorSchedules.motor_id, motorId),
        eq(motorSchedules.starter_id, starterId),
        eq(motorSchedules.device_schedule_id, scheduleId),
        eq(motorSchedules.schedule_start_date, today),
        sql`${motorSchedules.status} != 'ARCHIVED'`,
        notInArray(motorSchedules.schedule_status, ["COMPLETED", "FAILED", "MISSED"]),
      )
    );
}

export async function bulkCreateMotorSchedules(
  rawPayload: any | any[],
  userId: number,
) {
  // 1. Normalize and Validate the entire batch
  const normalized = normalizeMotorSchedulePayload(rawPayload);
  const items = await validatedRequest<ValidatedMotorScheduleArray>(
    "create-bulk-motor-schedule",
    normalized,
    CREATE_MOTOR_SCHEDULE_VALIDATION_CRITERIA,
  );

  if (items.length === 0) throw new BadRequestException("Payload cannot be empty");

  // 2. Ensure all schedules belong to the same motor
  const motorId = items[0].motor_id;
  if (!items.every((item) => item.motor_id === motorId)) {
    throw new BadRequestException("All schedules in a bulk request must belong to the same motor");
  }

  // Verify motor exists and is active
  const existedMotor = await getSingleRecordByMultipleColumnValues(
    motors, ["id", "status"], ["=", "!="], [motorId, "ARCHIVED"], ["id"],
  );
  if (!existedMotor) throw new BadRequestException(MOTOR_NOT_FOUND);

  // 3. Normalize dates and apply schedule-specific business rules
  const preparedList = items.map((data) => {
    validateScheduleTypeRules(data);
    const scheduleStartDate = data.schedule_start_date || todayAsYYMMDD();
    const scheduleEndDate = data.schedule_end_date || scheduleStartDate;
    return { ...data, schedule_start_date: scheduleStartDate, schedule_end_date: scheduleEndDate };
  });

  // 3b. Expand schedules that have a date range + specific days_of_week into
  //     individual per-day records. This ensures the device (which only receives
  //     sd/ed without days_of_week) runs only on the selected days.
  const expandedList: typeof preparedList = [];
  for (const item of preparedList) {
    const hasDays = Array.isArray(item.days_of_week) && item.days_of_week.length > 0;
    // An overnight window (end time on/before start time) whose end date is exactly
    // the next day is a SINGLE night, not a multi-day range — its end date is the
    // morning-after, so it must not be split into per-day records.
    const isOvernightSingleNight =
      timeToMinutes(item.end_time) <= timeToMinutes(item.start_time)
      && item.schedule_end_date === nextDayYYMMDD(item.schedule_start_date);
    const hasRange = item.schedule_start_date < item.schedule_end_date! && !isOvernightSingleNight;

    if (hasDays && hasRange) {
      const dates = expandDateRangeByDays(item.schedule_start_date, item.schedule_end_date!, item.days_of_week!);
      if (dates.length === 0) {
        throw new BadRequestException("No matching dates found for the selected days within the given date range");
      }
      for (const date of dates) {
        expandedList.push({ ...item, schedule_start_date: date, schedule_end_date: date, repeat: 0, days_of_week: [], bit_wise_days: 0 });
      }
    } else {
      expandedList.push(item);
    }
  }

  // 4. Multi-layer Conflict Detection
  // Layer A: Check for overlaps within the requested batch itself
  checkIntraArrayConflicts(expandedList);

  // Layer B: Check against existing schedules in the database
  const startDates = expandedList.map((s) => s.schedule_start_date!);
  const endDates = expandedList.map((s) => s.schedule_end_date!);
  const allDays = Array.from(new Set(expandedList.flatMap((s) => s.days_of_week || [])));

  const existingInDb = await findConflictingSchedules(
    motorId,
    Math.min(...startDates),
    Math.max(...endDates),
    allDays,
  );

  for (const schedule of expandedList) {
    checkMotorScheduleConflict(schedule, existingInDb);
  }

  // 4c. Schedule-id slot uniqueness check (mirrors the partial unique index filter).
  // Guards against inserting into a slot that's still active for this motor.
  const incomingSlots = [...new Set(expandedList.map((s) => s.schedule_id))];
  const takenSlots = await db
    .select({ schedule_id: motorSchedules.schedule_id })
    .from(motorSchedules)
    .where(and(
      eq(motorSchedules.motor_id, motorId),
      inArray(motorSchedules.schedule_id, incomingSlots),
      ne(motorSchedules.status, "ARCHIVED"),
      notInArray(motorSchedules.schedule_status, [...SLOT_FREE_STATUSES]),
    ));

  if (takenSlots.length > 0) {
    const ids = takenSlots.map((r) => r.schedule_id).join(", ");
    throw new BadRequestException(
      `Schedule slot(s) [${ids}] are already active for this motor. Stop or complete them before reusing.`,
    );
  }

  // 5. Finalize data and perform Bulk Database Insertion

  const finalPayload = expandedList.map((item) => ({
    ...buildScheduleData(item, item.schedule_start_date!),
    schedule_id: item.schedule_id,
    device_schedule_id: (item as any).device_schedule_id ?? null,
    created_by: userId,
    enabled: item.enabled ?? true,
    schedule_status: item.schedule_status ?? "PENDING",
  }));

  const result = await saveRecords(motorSchedules, finalPayload as any);

  // Update last_device_schedule_id on the motor (its own slot table) so the counter
  // never goes backwards. This ensures subsequent creates start from the correct
  // offset even if ACK never arrives. All items in this batch share one motorId
  // (enforced above), so a single motor-scoped update covers the whole batch.
  const maxDeviceId = Math.max(0, ...finalPayload.map((p: any) => p.device_schedule_id ?? 0).filter(Boolean));
  if (maxDeviceId > 0) {
    await db.update(motors)
      .set({ last_device_schedule_id: sql`GREATEST(last_device_schedule_id, ${maxDeviceId})` })
      .where(eq(motors.id, motorId))
      .catch(() => null);
  }

  return result;
}

// =================== DEVICE SCHEDULE ID ASSIGNMENT ===================

/**
 * Assign device_schedule_id to a batch of schedules for one motor. Each motor has its
 * own independent slot table on the device, so the counter is scoped to motorId, not
 * the starter — a dual-motor box's m1 and m2 slot numbering is assigned separately.
 * Sorted by schedule_id ascending so device slot order is preserved.
 * Uses FOR UPDATE lock so concurrent heartbeats never double-assign.
 * Already-assigned rows (device_schedule_id IS NOT NULL) are skipped.
 * Callers must ensure every record in `records` belongs to `motorId`.
 */
export const MAX_DEVICE_CAPACITY = 15;

export async function assignDeviceScheduleIds(
  motorId: number,
  records: { id: number; schedule_id: number }[],
): Promise<void> {
  if (records.length === 0) return;

  const sorted = [...records].sort((a, b) => a.schedule_id - b.schedule_id);

  await db.transaction(async (trx) => {
    // Only assign to rows that don't already have a device_schedule_id.
    const nullRows = await trx
      .select({ id: motorSchedules.id })
      .from(motorSchedules)
      .where(and(
        inArray(motorSchedules.id, sorted.map(r => r.id)),
        isNull(motorSchedules.device_schedule_id),
      ));

    if (nullRows.length === 0) return;
    const toAssign = sorted.filter(r => nullRows.some(n => n.id === r.id));

    // Lock the motor row so concurrent assignments for this motor serialize.
    await trx.select({ id: motors.id }).from(motors).where(eq(motors.id, motorId)).for("update");

    // Slots 1..MAX_DEVICE_CAPACITY currently in use by this motor's schedules that
    // haven't reached a slot-freeing status yet (SLOT_FREE_STATUSES — same exclusion
    // findAndDeleteExpiredSchedules uses to free a slot). Reusing freed slots instead
    // of an ever-increasing counter is what keeps device_schedule_id within the
    // device's real 1-15 slot table.
    const occupiedRows = await trx
      .select({ deviceScheduleId: motorSchedules.device_schedule_id })
      .from(motorSchedules)
      .where(and(
        eq(motorSchedules.motor_id, motorId),
        ne(motorSchedules.status, "ARCHIVED"),
        notInArray(motorSchedules.schedule_status, [...SLOT_FREE_STATUSES]),
        isNotNull(motorSchedules.device_schedule_id),
      ));
    const occupied = new Set(occupiedRows.map(r => r.deviceScheduleId as number));

    let highestAssigned = 0;

    for (const r of toAssign) {
      let slot: number | null = null;
      for (let candidate = 1; candidate <= MAX_DEVICE_CAPACITY; candidate++) {
        if (!occupied.has(candidate)) {
          slot = candidate;
          break;
        }
      }

      if (slot === null) {
        throw new BadRequestException(
          `Motor ${motorId} already has ${MAX_DEVICE_CAPACITY} active schedules — no free device slot for schedule id ${r.schedule_id}. Stop or delete an existing schedule first.`
        );
      }

      occupied.add(slot);
      highestAssigned = Math.max(highestAssigned, slot);

      await trx
        .update(motorSchedules)
        .set({ device_schedule_id: slot })
        .where(and(
          eq(motorSchedules.id, r.id),
          isNull(motorSchedules.device_schedule_id),
        ));
    }

    if (highestAssigned > 0) {
      await trx
        .update(motors)
        .set({ last_device_schedule_id: sql`GREATEST(${motors.last_device_schedule_id}, ${highestAssigned})` })
        .where(eq(motors.id, motorId));
    }
  });
}

/** Recomputes a motor's slot counter from its own live schedules — its slot table is independent of any other motor on the same box. */
export async function syncLastDeviceScheduleId(motorId: number): Promise<void> {
  const maxRow = await db
    .select({ maxId: sql<number>`COALESCE(MAX(${motorSchedules.device_schedule_id}), 0)` })
    .from(motorSchedules)
    .where(and(
      eq(motorSchedules.motor_id, motorId),
      ne(motorSchedules.status, "ARCHIVED"),
      notInArray(motorSchedules.schedule_status, [...SLOT_FREE_STATUSES]),
    ));

  const newMax = maxRow[0]?.maxId ?? 0;
  await db.update(motors)
    .set({ last_device_schedule_id: newMax })
    .where(eq(motors.id, motorId));
}

// =================== PER-DAY BITMASK UPDATE ===================

/**
 * Stop a specific day: clear its bit in bit_wise_days only.
 * days_of_week is NOT touched — the day is still "known" so it can be restarted.
 */
export async function stopDayInSchedule(scheduleId: number, day: number) {
  return await db
    .update(motorSchedules)
    .set({
      bit_wise_days: sql`${motorSchedules.bit_wise_days} & ~(1 << ${day})`,
      updated_at: new Date(),
    })
    .where(eq(motorSchedules.id, scheduleId))
    .returning({ id: motorSchedules.id, bit_wise_days: motorSchedules.bit_wise_days, days_of_week: motorSchedules.days_of_week });
}

/**
 * Restart a specific day: set its bit back in bit_wise_days.
 * Only valid if the day is still in days_of_week.
 */
export async function restartDayInSchedule(scheduleId: number, day: number) {
  return await db
    .update(motorSchedules)
    .set({
      bit_wise_days: sql`${motorSchedules.bit_wise_days} | (1 << ${day})`,
      updated_at: new Date(),
    })
    .where(and(
      eq(motorSchedules.id, scheduleId),
      sql`${motorSchedules.days_of_week} @> ARRAY[${day}]::int[]`,
    ))
    .returning({ id: motorSchedules.id, bit_wise_days: motorSchedules.bit_wise_days, days_of_week: motorSchedules.days_of_week });
}

/**
 * Delete a specific day permanently: remove from days_of_week + recalculate bit_wise_days.
 */
export async function deleteDayFromSchedule(scheduleId: number, day: number) {
  return await db
    .update(motorSchedules)
    .set({
      days_of_week: sql`array_remove(${motorSchedules.days_of_week}, ${day})`,
      bit_wise_days: sql`${motorSchedules.bit_wise_days} & ~(1 << ${day})`,
      updated_at: new Date(),
    })
    .where(eq(motorSchedules.id, scheduleId))
    .returning({ id: motorSchedules.id, bit_wise_days: motorSchedules.bit_wise_days, days_of_week: motorSchedules.days_of_week });
}

// =================== SCHEDULE HISTORY ===================

export async function findScheduleHistoryByMotorAndStarter(
  filters: ScheduleHistoryFilters,
  pageParams: { page: number; pageSize: number; offset: number },
) {
  const conditions = and(
    eq(motorSchedules.motor_id, filters.motor_id),
    eq(motorSchedules.starter_id, filters.starter_id),
    filters.from_date ? gte(motorSchedules.schedule_start_date, filters.from_date) : undefined,
    filters.to_date ? lte(motorSchedules.schedule_end_date, filters.to_date) : undefined,
  );

  const [records, countResult] = await Promise.all([
    db.select({
      id: motorSchedules.id,
      schedule_id: motorSchedules.schedule_id,
      motor_id: motorSchedules.motor_id,
      starter_id: motorSchedules.starter_id,
      schedule_type: motorSchedules.schedule_type,
      schedule_status: motorSchedules.schedule_status,
      start_time: motorSchedules.start_time,
      end_time: motorSchedules.end_time,
      actual_start_time: motorSchedules.actual_start_time,
      actual_end_time: motorSchedules.actual_end_time,
      actual_run_time: motorSchedules.actual_run_time,
      runtime_minutes: motorSchedules.runtime_minutes,
      missed_minutes: motorSchedules.missed_minutes,
      schedule_start_date: motorSchedules.schedule_start_date,
      schedule_end_date: motorSchedules.schedule_end_date,
      repeat: motorSchedules.repeat,
      manually_stopped: motorSchedules.manually_stopped,
      created_at: motorSchedules.created_at,
      acknowledged_at: motorSchedules.acknowledged_at,
      last_started_at: motorSchedules.last_started_at,
      paused_at: motorSchedules.paused_at,
      restarted_at: motorSchedules.restarted_at,
      last_stopped_at: motorSchedules.last_stopped_at,
      failure_at: motorSchedules.failure_at,
      failure_reason: motorSchedules.failure_reason,
      deleted_at: motorSchedules.deleted_at,
      updated_at: motorSchedules.updated_at,
      edited_at: motorSchedules.edited_at,
      completed_at: motorSchedules.completed_at,
    })
      .from(motorSchedules)
      .where(conditions)
      .orderBy(desc(motorSchedules.created_at))
      .limit(pageParams.pageSize)
      .offset(pageParams.offset),

    db.select({ count: sql<number>`COUNT(*)` })
      .from(motorSchedules)
      .where(conditions),
  ]);

  const total = Number(countResult[0]?.count ?? 0);
  const pagination = getPaginationData(pageParams.page, pageParams.pageSize, total);

  return { records, pagination };
}

// =================== ON-READ STATUS EVALUATION ===================

const EVALUATABLE_STATUSES_ON_READ = ["PENDING", "SCHEDULED", "RUNNING", "WAITING_NEXT_CYCLE", "PARTIAL"];

function evaluateTodayScheduleStatus(s: any, now: Date): { id: number; newStatus: string } | null {
  const { actual_start_time, actual_end_time, actual_run_time, start_time, end_time, runtime_minutes, acknowledgement, schedule_status } = s;

  // Terminal statuses — never overwrite
  if (["COMPLETED", "FAILED", "MISSED", "DELETED", "ARCHIVED"].includes(schedule_status)) return null;

  if (!actual_start_time && !actual_end_time) {
    // Device never reported start — check if window has passed
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    const currentMins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const stMins = Math.floor(Number(start_time) / 100) * 60 + (Number(start_time) % 100);
    const etMins = Math.floor(Number(end_time) / 100) * 60 + (Number(end_time) % 100);
    const windowPassed = stMins < etMins ? currentMins >= etMins : (currentMins >= etMins && currentMins < stMins);
    if (!windowPassed) return null;
    // Wrap-around window (e.g., 22:00→01:00): on the schedule_start_date the window
    // hasn't opened yet — any time in the gap (01:01–21:59) is BEFORE tonight's start,
    // not after it. Never resolve MISSED here; the window opens at stMins tonight.
    if (stMins > etMins) return null;
    if (acknowledgement === 0) return { id: s.id, newStatus: "FAILED" };
    return { id: s.id, newStatus: "MISSED" };
  }

  if (actual_start_time && !actual_end_time) {
    // Device reported a start but never an end time. Stay RUNNING only while the
    // scheduled window is still open. Once the window has passed, resolve a
    // terminal status from how long it actually ran — a missing end time must
    // NOT keep the schedule stuck in RUNNING.
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    const currentMins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const stMins = Math.floor(Number(start_time) / 100) * 60 + (Number(start_time) % 100);
    const etMins = Math.floor(Number(end_time) / 100) * 60 + (Number(end_time) % 100);
    const windowPassed = stMins < etMins ? currentMins >= etMins : (currentMins >= etMins && currentMins < stMins);

    // Window still open, or a wrap-around window on its start date (hasn't truly
    // closed) → genuinely running.
    if (!windowPassed || stMins > etMins) return { id: s.id, newStatus: "RUNNING" };

    const planned = runtime_minutes ?? (etMins - stMins);
    const actual = actual_run_time ?? 0;
    if (actual >= planned) return { id: s.id, newStatus: "COMPLETED" };
    return { id: s.id, newStatus: "PARTIAL" };
  }

  if (actual_start_time && actual_end_time) {
    const stMins = Math.floor(Number(start_time) / 100) * 60 + (Number(start_time) % 100);
    const etMins = Math.floor(Number(end_time) / 100) * 60 + (Number(end_time) % 100);
    const planned = runtime_minutes ?? (etMins > stMins ? etMins - stMins : (1440 - stMins) + etMins);
    const actual = actual_run_time ?? 0;
    if (actual >= planned) return { id: s.id, newStatus: "COMPLETED" };
    return { id: s.id, newStatus: "PARTIAL" };
  }

  return null;
}

export async function evaluateAndUpdateSchedulesOnRead(records: any[]): Promise<void> {
  const now = new Date();
  const todayNum = todayAsYYMMDD();
  const toEvaluate = records.filter(r => EVALUATABLE_STATUSES_ON_READ.includes(r.schedule_status));
  if (toEvaluate.length === 0) return;

  const groups = {
    SCHEDULED: [] as number[],
    RUNNING: [] as number[],
    COMPLETED: [] as number[],
    PARTIAL: [] as number[],
    MISSED: [] as number[],
    FAILED: [] as number[],
    WAITING_NEXT_CYCLE: [] as number[],
  };

  for (const s of toEvaluate) {
    const isToday = s.schedule_start_date === todayNum;
    const res = isToday
      ? evaluateTodayScheduleStatus(s, now)
      : evaluateScheduleStatus(s as ScheduleForEvaluation, now);
    if (!res) continue;
    const key = res.newStatus as keyof typeof groups;
    if (groups[key]) groups[key].push(res.id);
    s.schedule_status = res.newStatus;
  }

  if (!Object.values(groups).some(ids => ids.length > 0)) return;

  await batchUpdateScheduleStatuses([
    { status: "SCHEDULED", ids: groups.SCHEDULED },
    { status: "RUNNING", ids: groups.RUNNING, last_started_at: now },
    { status: "COMPLETED", ids: groups.COMPLETED, last_stopped_at: now, completed_at: now },
    { status: "PARTIAL", ids: groups.PARTIAL, last_stopped_at: now },
    { status: "MISSED", ids: groups.MISSED, last_stopped_at: now },
    { status: "FAILED", ids: groups.FAILED },
    { status: "WAITING_NEXT_CYCLE", ids: groups.WAITING_NEXT_CYCLE, last_stopped_at: now },
  ]);
}
