import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import fs from "fs";
import { env } from "process";
import * as alertsFaultsSchema from "./schemas/alerts-faults.js";
import * as benchedStarterParametersSchema from "./schemas/benched-starter-parameters.js";
import * as DeviceRunTimeSchema from "./schemas/device-runtime.js";
import * as deviceStatusHistorySchema from "./schemas/device-status-history.js";
import * as deviceTokensSchema from "./schemas/device-tokens.js";
import * as fieldsSchema from "./schemas/fields.js";
import * as gatewaysSchema from "./schemas/gateways.js";
import * as locationsSchema from "./schemas/locations.js";
import * as MotorRunTimeSchema from "./schemas/motor-runtime.js";
import * as motorScheduleLiveDataSchema from "./schemas/motor-schedule-live-data.js";
import * as motorScheduleLogsSchema from "./schemas/motor-schedule-logs.js";
import * as motorScheduleOperationsSchema from "./schemas/motor-schedule-operations.js";
import * as motorSchedulesSchema from "./schemas/motor-schedules.js";
import * as motorStatusHistorySchema from "./schemas/motor-status-history.js";
import * as motorsSchema from "./schemas/motors.js";
import * as otpSchema from "./schemas/otp.js";
import * as powerStatusHistorySchema from "./schemas/power-status-history.js";
import * as starterBoxSchema from "./schemas/starter-boxes.js";
import * as DefaultSettingsLimitsSchema from "./schemas/starter-default-settings-limits.js";
import * as starterDefaultSettingsSchema from "./schemas/starter-default-settings.js";
import * as starterDispatchSchema from "./schemas/starter-dispatch.js";
import * as starterBoxParameters from "./schemas/starter-parameters.js";
import * as starterSettingsLimitsSchema from "./schemas/starter-settings-limits.js";
import * as starterSettingsSchema from "./schemas/starter-settings.js";
import * as subUserPermissionsSchema from "./schemas/sub-user-permissions.js";
import * as userActivityLogsSchema from "./schemas/user-activity-logs.js";
import * as usersSchema from "./schemas/users.js";
import dbConfig from "../config/db-config.js";
const dbClient = new Pool({
    // host: env.DB_HOST,
    // port: Number(env.DB_PORT),
    // user: env.DB_USER,
    // password: env.DB_PASSWORD,
    // database: env.DB_NAME,
    // ssl: {
    //   rejectUnauthorized: true,
    //   ca: fs.readFileSync(`${process.cwd()}/ca.pem`).toString(),
    // },
    //above all comment and below un comment get the love
    connectionString: dbConfig.connectionString,
});
const db = drizzle(dbClient, {
    schema: {
        ...usersSchema,
        ...locationsSchema,
        ...motorsSchema,
        ...fieldsSchema,
        ...gatewaysSchema,
        ...otpSchema,
        ...deviceTokensSchema,
        ...userActivityLogsSchema,
        ...starterBoxSchema,
        ...starterBoxParameters,
        ...motorSchedulesSchema,
        ...motorScheduleOperationsSchema,
        ...motorScheduleLiveDataSchema,
        ...motorScheduleLogsSchema,
        ...DeviceRunTimeSchema,
        ...deviceStatusHistorySchema,
        ...MotorRunTimeSchema,
        ...motorStatusHistorySchema,
        ...powerStatusHistorySchema,
        ...starterDefaultSettingsSchema,
        ...starterSettingsSchema,
        ...starterSettingsLimitsSchema,
        ...alertsFaultsSchema,
        ...DefaultSettingsLimitsSchema,
        ...benchedStarterParametersSchema,
        ...starterDispatchSchema,
        ...subUserPermissionsSchema,
    },
});
export default db;
