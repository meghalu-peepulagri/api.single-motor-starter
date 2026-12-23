import { defineConfig } from "drizzle-kit";
import fs from "fs";
// // aiven
export default defineConfig({
    dialect: "postgresql",
    schema: "./dist/src/database/schemas/*",
    out: "./migrations",
    dbCredentials: {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        // DB_SSL=false: plain connection, only for a database on a private network
        ssl: process.env.DB_SSL === "false" ? false : {
            rejectUnauthorized: true,
            ca: fs.readFileSync(`${process.cwd()}/ca.pem`).toString(),
        },
    },
});
// above all dev and below all production based on the comment
// railway
// export default defineConfig({
//   schema: "./dist/src/database/schemas/*",
//   dialect: "postgresql",
//   out: "./migrations",
//   dbCredentials: {
//     url: process.env.DATABASE_URL!,
//   },
// });
