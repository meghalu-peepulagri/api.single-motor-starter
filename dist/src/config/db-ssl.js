import fs from "fs";
/**
 * TLS options for the Postgres connection.
 *
 * Default: verify the server against ca.pem (Aiven).
 * DB_SSL=false: plain connection, only for a database on a private network
 * (for example Railway's *.railway.internal hosts).
 */
export function getDbSsl() {
    if (process.env.DB_SSL === "false")
        return false;
    return {
        rejectUnauthorized: true,
        ca: fs.readFileSync(`${process.cwd()}/ca.pem`).toString(),
    };
}
