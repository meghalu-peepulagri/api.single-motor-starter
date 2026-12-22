import envData from "../env.js";
export const dbConfig = {
    host: envData.DB_HOST,
    port: Number(envData.DB_PORT),
    user: envData.DB_USER,
    password: envData.DB_PASSWORD,
    name: envData.DB_NAME,
    // connectionString: envData.DATABASE_URL, // uncomment with DATABASE_URL in env.ts for live
};
export default dbConfig;
