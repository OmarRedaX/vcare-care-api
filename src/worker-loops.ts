import { AiBudgetService } from "./app/ai-assist/service/ai-budget.service";
import { AiDraftWorkerService } from "./app/ai-assist/service/ai-draft-worker.service";
import { AiRetentionService } from "./app/ai-assist/service/ai-retention.service";
import { buildAiDraftsLoop, buildAiRetentionLoop } from "./app/ai-assist/worker/ai.loops";
import { AvailabilityRefreshService } from "./app/availability/service/availability-refresh.service";
import { AvailabilitySweepService } from "./app/availability/service/availability-sweep.service";
import { NameIndexBuilder } from "./app/availability/service/name-index.builder";
import { NextAvailableComputer } from "./app/availability/service/next-available.computer";
import { NextAvailableIndex } from "./app/availability/service/next-available.index";
import { SlotInputsLoader } from "./app/availability/service/slot-inputs.loader";
import { buildAvailabilityRefreshLoop, buildAvailabilitySweepLoop } from "./app/availability/worker/availability.loops";
import { BusyIntervalsReader } from "./app/consultations/service/busy-intervals.reader";
import { ConsultationRowsService } from "./app/consultations/service/consultation-rows.service";
import { NoopConsultationChangeListener } from "./app/consultations/service/noop-consultation-change.listener";
import { DoctorDiscoveryReader } from "./app/doctors/service/doctor-discovery.reader";
import { DoctorStatusReader } from "./app/doctors/service/doctor-status.reader";
import { SlotInputsReader } from "./app/schedules/service/slot-inputs.reader";
import { SYSTEM_SYNC_TIMING } from "./app/identity-sync/constants";
import { IdentitySyncService } from "./app/identity-sync/service/identity-sync.service";
import { buildIdentitySyncLoop } from "./app/identity-sync/worker/identity-sync.loop";
import { ConsultationReminderService } from "./app/consultations/service/consultation-reminder.service";
import { SYSTEM_NOTIFICATION_TIMING } from "./app/notifications/constants";
import { NotificationsService } from "./app/notifications/service/notifications.service";
import { OutboxDeliveryService } from "./app/notifications/service/outbox-delivery.service";
import { OutboxPurgeService } from "./app/notifications/service/outbox-purge.service";
import { PatientsService } from "./app/patients/service/patients.service";
import { RecordHistoryService } from "./app/records/service/record-history.service";
import { ReminderScanService } from "./app/notifications/service/reminder-scan.service";
import { buildConsultationRemindersLoop, buildNotificationOutboxLoop, buildNotificationOutboxPurgeLoop } from "./app/notifications/worker/notification.loops";
import { UploadIntentsService } from "./app/upload-intents/service/upload-intents.service";
import { buildUploadIntentPurgeLoop } from "./app/upload-intents/worker/upload-intent-purge.loop";
import { AuditRecorder } from "./lib/audit/audit";
import { buildAuditPartitionLoop } from "./lib/audit/partition-loop";
import { buildAuditRetentionLoop } from "./lib/audit/retention-loop";
import { createEmailPort } from "./lib/email/create-email-port";
import type { WorkerLoop, WorkerLoopDeps } from "./lib/worker/types";

/**
 * Every care-worker loop (ADR 0008). Each module with background work (outbox, reminders, sync retries) adds its loop
 * here, built from the worker's own pool — never the API's.
 */
export function buildWorkerLoops(deps: WorkerLoopDeps): WorkerLoop[] {
    const audit = new AuditRecorder({ logger: deps.logger });
    const identitySync = new IdentitySyncService(deps.db, audit, deps.identity, deps.env, SYSTEM_SYNC_TIMING);
    const uploadIntents = new UploadIntentsService(deps.db, deps.storage, deps.env);
    const consultations = new ConsultationReminderService();
    const outboxDelivery = new OutboxDeliveryService(deps.db, deps.identity, createEmailPort(deps.env, deps.logger), consultations, deps.env, deps.logger, SYSTEM_NOTIFICATION_TIMING);
    const reminderScan = new ReminderScanService(deps.db, consultations, new NotificationsService(), deps.logger, SYSTEM_NOTIFICATION_TIMING);
    const outboxPurge = new OutboxPurgeService(deps.db, deps.env, deps.logger, SYSTEM_NOTIFICATION_TIMING);
    const doctorReader = new DoctorDiscoveryReader(deps.db);
    const index = new NextAvailableIndex(deps.redis, deps.logger, deps.env);
    const computer = new NextAvailableComputer(new SlotInputsLoader(doctorReader, new SlotInputsReader(deps.db), new BusyIntervalsReader(deps.db)), index);
    const clock = { now: () => Date.now() };
    const availabilityRefresh = new AvailabilityRefreshService(doctorReader, computer, index, deps.logger, clock);
    const nameIndexBuilder = new NameIndexBuilder(deps.identity, index, deps.logger, clock);
    const aiBudget = new AiBudgetService(deps.db, deps.env, clock, deps.logger);
    const aiDrafts = new AiDraftWorkerService({
        db: deps.db, env: deps.env, audit, logger: deps.logger, llm: deps.llm, budget: aiBudget,
        // A red flag changes no slot, so the worker needs no cache listener.
        consultations: new ConsultationRowsService(deps.db, deps.logger, new NoopConsultationChangeListener()),
        doctors: new DoctorStatusReader(deps.db), patients: new PatientsService(deps.db, audit), history: new RecordHistoryService(deps.db),
        timing: { now: clock.now, random: () => Math.random() },
    });
    const aiRetention = new AiRetentionService({ db: deps.db, audit, logger: deps.logger, timing: clock });
    const availabilitySweep = new AvailabilitySweepService(deps.db, doctorReader, computer, index, deps.logger, clock, nameIndexBuilder, deps.env.AVAILABILITY_NAME_REFRESH_SECONDS);
    return [
        buildAuditPartitionLoop({
            db: deps.db,
            logger: deps.logger,
            monthsAhead: deps.env.AUDIT_PARTITION_MONTHS_AHEAD,
        }),
        buildAuditRetentionLoop({ db: deps.db, logger: deps.logger, retentionMonths: deps.env.AUDIT_RETENTION_MONTHS }),
        buildIdentitySyncLoop({ service: identitySync, logger: deps.logger, pollSeconds: deps.env.IDENTITY_SYNC_POLL_SECONDS }),
        buildUploadIntentPurgeLoop({ service: uploadIntents, db: deps.db, logger: deps.logger, intervalSeconds: deps.env.UPLOAD_INTENT_PURGE_SECONDS }),
        buildNotificationOutboxLoop({ service: outboxDelivery, pollSeconds: deps.env.OUTBOX_POLL_SECONDS }),
        buildConsultationRemindersLoop({ service: reminderScan, intervalSeconds: deps.env.REMINDER_SCAN_SECONDS }),
        buildNotificationOutboxPurgeLoop({ service: outboxPurge, intervalSeconds: deps.env.OUTBOX_PURGE_SECONDS }),
        buildAiDraftsLoop({ service: aiDrafts }),
        buildAiRetentionLoop({ service: aiRetention }),
        buildAvailabilityRefreshLoop({ service: availabilityRefresh }),
        buildAvailabilitySweepLoop({ service: availabilitySweep, intervalSeconds: deps.env.AVAILABILITY_SWEEP_INTERVAL_SECONDS }),
    ];
}
