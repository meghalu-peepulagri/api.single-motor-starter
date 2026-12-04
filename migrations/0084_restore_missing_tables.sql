-- Some databases record migrations as applied but are missing these objects (unassigning a
-- device failed with: relation "sub_user_permissions" does not exist). Every statement is
-- guarded, so this is a no-op on a database that already has them.

DO $$ BEGIN
	CREATE TYPE "public"."schedule_log_event" AS ENUM('CREATED', 'SENT_TO_DEVICE', 'DEVICE_ACK_CREATE', 'RESENT', 'STOP_SENT', 'DEVICE_ACK_STOP', 'RESTART_SENT', 'DEVICE_ACK_RESTART', 'DELETE_SENT', 'DEVICE_ACK_DELETE', 'STATUS_CHANGED', 'LIVE_DATA_RECEIVED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
	CREATE TYPE "public"."schedule_operation" AS ENUM('CREATE', 'STOP', 'RESTART', 'DELETE');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "sub_user_permissions" (
	"id" serial PRIMARY KEY NOT NULL,
	"sub_user_id" integer NOT NULL,
	"parent_id" integer NOT NULL,
	"permissions" jsonb DEFAULT '[]'::jsonb,
	"starter_id" integer,
	"motor_id" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "sub_user_permissions_sub_user_id_users_id_fk" FOREIGN KEY ("sub_user_id") REFERENCES "public"."users"("id"),
	CONSTRAINT "sub_user_permissions_parent_id_users_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."users"("id"),
	CONSTRAINT "sub_user_permissions_starter_id_starter_boxes_id_fk" FOREIGN KEY ("starter_id") REFERENCES "public"."starter_boxes"("id"),
	CONSTRAINT "sub_user_permissions_motor_id_motors_id_fk" FOREIGN KEY ("motor_id") REFERENCES "public"."motors"("id")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_sub_user_perm" ON "sub_user_permissions" USING btree ("sub_user_id","parent_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "motor_schedule_live_data" (
	"id" serial PRIMARY KEY NOT NULL,
	"schedule_id" integer NOT NULL,
	"motor_id" integer NOT NULL,
	"starter_id" integer,
	"device_start_time" varchar,
	"device_end_time" varchar,
	"device_run_time" integer,
	"device_missed_minutes" integer DEFAULT 0,
	"failure_reason" varchar,
	"failure_code" integer,
	"received_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "motor_schedule_live_data_schedule_id_unique" UNIQUE("schedule_id"),
	CONSTRAINT "motor_schedule_live_data_schedule_id_motor_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."motor_schedules"("id"),
	CONSTRAINT "motor_schedule_live_data_motor_id_motors_id_fk" FOREIGN KEY ("motor_id") REFERENCES "public"."motors"("id"),
	CONSTRAINT "motor_schedule_live_data_starter_id_starter_boxes_id_fk" FOREIGN KEY ("starter_id") REFERENCES "public"."starter_boxes"("id")
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "motor_schedule_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"schedule_id" integer NOT NULL,
	"event_type" "schedule_log_event" NOT NULL,
	"actor_type" varchar,
	"actor_id" integer,
	"old_status" varchar,
	"new_status" varchar,
	"details" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "motor_schedule_logs_schedule_id_motor_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."motor_schedules"("id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "msl_schedule_id_idx" ON "motor_schedule_logs" USING btree ("schedule_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "msl_created_at_idx" ON "motor_schedule_logs" USING btree ("created_at");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "motor_schedule_operations" (
	"id" serial PRIMARY KEY NOT NULL,
	"schedule_id" integer NOT NULL,
	"operation" "schedule_operation" NOT NULL,
	"sent_at" timestamp,
	"ack_at" timestamp,
	"ack_status" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "motor_schedule_operations_schedule_id_motor_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."motor_schedules"("id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mso_schedule_id_idx" ON "motor_schedule_operations" USING btree ("schedule_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mso_schedule_op_idx" ON "motor_schedule_operations" USING btree ("schedule_id","operation");--> statement-breakpoint

ALTER TABLE "benched_starter_parameters" ADD COLUMN IF NOT EXISTS "fault_cleared" boolean DEFAULT false NOT NULL;
