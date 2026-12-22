import argon2 from "argon2";
import type { Context } from "hono";
// @ts-ignore — date-fns v4 missing index.d.ts for NodeNext ESM resolution
import { isBefore } from "date-fns";
import { INVALID_CREDENTIALS, INVALID_OTP, LOGIN_DONE, LOGIN_VALIDATION_CRITERIA, MOBILE_NUMBER_ALREADY_EXIST, OTP_SENT, SIGNUP_VALIDATION_CRITERIA, USER_CREATED, USER_LOGIN, USER_NOT_EXIST_WITH_PHONE, VERIFY_OTP_VALIDATION_CRITERIA } from "../constants/app-constants.js";
import { CREATED } from "../constants/http-status-codes.js";
import db from "../database/configuration.js";
import { deviceTokens, type DeviceTokensTable } from "../database/schemas/device-tokens.js";
import { type NewOtp } from "../database/schemas/otp.js";
import { users, type NewUser, type UsersTable } from "../database/schemas/users.js";
import NotFoundException from "../exceptions/not-found-exception.js";
import { ParamsValidateException } from "../exceptions/params-validate-exception.js";
import UnauthorizedException from "../exceptions/unauthorized-exception.js";
import UnprocessableEntityException from "../exceptions/unprocessable-entity-exception.js";
import { prepareOTPData } from "../helpers/otp-helper.js";
import { checkInternalPhoneUniqueness } from "../helpers/user-helper.js";
import { ActivityService } from "../services/db/activity-service.js";
import { getSingleRecordByMultipleColumnValues, saveSingleRecord } from "../services/db/base-db-services.js";
import { OtpService } from "../services/db/otp-services.js";
import { genJWTTokensForUser } from "../utils/jwt-utils.js";
import { handleForeignKeyViolationError, handleJsonParseError, parseDatabaseError } from "../utils/on-error.js";
import { sendResponse } from "../utils/send-response.js";
import type { ValidatedSignInEmail, ValidatedSignInPhone, ValidatedSignUpUser, ValidatedVerifyOtp } from "../validations/schema/user-validations.js";
import { validatedRequest } from "../validations/validate-request.js";

import ConflictException from "../exceptions/conflict-exception.js";
import { checkPhoneUniqueness, checkPhoneUniquenessVerify } from "../services/db/user-services.js";
import { SmsService } from "../services/sms/sms-service.js";

const paramsValidateException = new ParamsValidateException();
const otpService = new OtpService();
const smsService = new SmsService();

export class AuthHandlers {
    // TODO : Reduce the code length
    userRegisterHandler = async (c: Context) => {
        try {
            const userPayload = c.get("user_payload");
            const reqBody = await c.req.json();

            paramsValidateException.emptyBodyValidation(reqBody);

            const validUserReq = await validatedRequest<ValidatedSignUpUser>("signup", reqBody, SIGNUP_VALIDATION_CRITERIA);
            const allPhones = checkInternalPhoneUniqueness(validUserReq);

            const isPhoneUnique = await checkPhoneUniqueness(allPhones);
            if (!isPhoneUnique) {
                throw new ConflictException(MOBILE_NUMBER_ALREADY_EXIST);
            }

            const hashedPassword = validUserReq.password ? await argon2.hash(validUserReq.password) : await argon2.hash("i@123456");
            const isAdmin = userPayload?.user_type === "ADMIN" || userPayload?.user_type === "SUPER_ADMIN";
            const user_verified = isAdmin ? true : false;

            const userData: NewUser = {
                ...validUserReq,
                password: hashedPassword,
                user_verified,
                created_by: userPayload ? userPayload.id : null,
                notifications_enabled: ["STATE", "MODE", "ALERTS-FAULTS"],
            };

            let createdUser: any;

            await db.transaction(async (trx) => {
                createdUser = await saveSingleRecord<UsersTable>(users, userData, trx);
                if (!createdUser) return;
                await ActivityService.logActivity({
                    userId: Number(createdUser.id),
                    performedBy: userPayload?.id ?? Number(createdUser.id),
                    action: "REGISTERED",
                    entityType: "AUTH",
                    entityId: Number(createdUser.id),
                }, trx);

            });

            if (!userPayload && createdUser) {
                const phone = createdUser.phone;
                const otpData = prepareOTPData(phone, "REGISTERED");
                await otpService.createOTP(otpData);
                // await smsService.sendSms(phone, otpData.otp, validUserReq.signature_id);
                // for production enable it
            }

            return sendResponse(c, CREATED, USER_CREATED);
        } catch (error: any) {
            console.error("Error at register user :", error);
            handleJsonParseError(error);
            parseDatabaseError(error);
            handleForeignKeyViolationError(error);
            throw error;
        }
    };

    signInWithEmailHandler = async (c: Context) => {
        try {
            const reqBody = await c.req.json();
            paramsValidateException.emptyBodyValidation(reqBody);
            const validUserReq = await validatedRequest<ValidatedSignInEmail>("signin-email", reqBody, LOGIN_VALIDATION_CRITERIA);

            const loginUser = validUserReq.email && await getSingleRecordByMultipleColumnValues<UsersTable>(users, ["email", "status"], ["LOWER", "!="], [validUserReq.email.toLowerCase(), "ARCHIVED"]);
            if (!loginUser || !loginUser.password) throw new UnauthorizedException(INVALID_CREDENTIALS);

            const isPasswordMatched = await argon2.verify(loginUser.password, validUserReq.password);
            if (!isPasswordMatched) throw new UnauthorizedException(INVALID_CREDENTIALS);

            const { access_token, refresh_token } = await genJWTTokensForUser(loginUser.id);
            const { password, ...userWithoutPassword } = loginUser;

            await ActivityService.logActivity({
                performedBy: loginUser.id,
                action: "LOGIN",
                entityType: "AUTH",
                entityId: loginUser.id,
            });
            const response = { user_details: userWithoutPassword, access_token, refresh_token };
            return sendResponse(c, CREATED, LOGIN_DONE, response);
        } catch (error: any) {
            console.error("Error at sign in with email :", error);
            handleJsonParseError(error);
            console.error("Error at sign in with email :", error);
            throw error;
        }
    }

    signInWithPhoneHandler = async (c: Context) => {
        try {
            const reqBody = await c.req.json();
            paramsValidateException.emptyBodyValidation(reqBody);
            const validatedPhone = await validatedRequest<ValidatedSignInPhone>("signin-phone", reqBody, LOGIN_VALIDATION_CRITERIA);

            const loginUser = await checkPhoneUniqueness([validatedPhone.phone])
            if (loginUser === true) throw new NotFoundException(USER_NOT_EXIST_WITH_PHONE);

            const otpData = prepareOTPData(validatedPhone.phone, "SIGN_IN_WITH_OTP");
            await otpService.createOTP(otpData);
            // await smsService.sendSms(validatedPhone.phone, otpData.otp, validatedPhone.signature_id);
            // for production enable it
            return sendResponse(c, CREATED, OTP_SENT);
        } catch (error: any) {
            console.error("Error at sign in with phone :", error);
            handleJsonParseError(error);
            console.error("Error at sign in with phone :", error);
            throw error;
        }
    }


    verifyOtpHandler = async (c: Context) => {
        try {
            const reqBody = await c.req.json();
            paramsValidateException.emptyBodyValidation(reqBody);

            const validReqData = await validatedRequest<ValidatedVerifyOtp>("verify-otp", reqBody, VERIFY_OTP_VALIDATION_CRITERIA);

            const user = await checkPhoneUniquenessVerify(validReqData.phone)
            if (!user) throw new NotFoundException(USER_NOT_EXIST_WITH_PHONE);

            const otpData: NewOtp[] = await otpService.fetchOtp({ phone: validReqData.phone });
            const now = new Date();

            const otpValidationErrors: Record<string, string> = {};
            let otp = otpData[0];

            if (!otp || otp.otp !== validReqData.otp || !otp.expires_at || isBefore(new Date(otp.expires_at), now)) {
                otpValidationErrors.otp = INVALID_OTP;
            }

            if (Object.keys(otpValidationErrors).length > 0) {
                throw new UnprocessableEntityException(VERIFY_OTP_VALIDATION_CRITERIA, otpValidationErrors);
            }

            const validOtp = otp as Required<NewOtp>;
            const updatedUser = await otpService.verifyOtpAndUpdateUser(validOtp.id, user.id);

            const { access_token, refresh_token } = await genJWTTokensForUser(user.id);
            const { password, ...userDetails } = updatedUser;

            await ActivityService.logActivity({
                performedBy: user.id,
                action: "LOGIN",
                entityType: "AUTH",
                entityId: user.id,
            });
            const data = { user_details: userDetails, access_token, refresh_token };

            if (validReqData.fcm_token) {
                const fcmToken = validReqData.fcm_token;
                const existingToken = await getSingleRecordByMultipleColumnValues<DeviceTokensTable>(deviceTokens, ["device_token", "user_id"], ["=", "="], [fcmToken, user.id]);

                if (!existingToken) {
                    const checkOtherDevice = await getSingleRecordByMultipleColumnValues<DeviceTokensTable>(deviceTokens, ["user_id"], ["="], [user.id]);
                    if (!checkOtherDevice || checkOtherDevice.device_token !== fcmToken) {
                        await saveSingleRecord<DeviceTokensTable>(deviceTokens, { device_token: fcmToken, user_id: user.id });
                    }
                }
            }
            return sendResponse(c, 200, USER_LOGIN, data);
        }
        catch (err: any) {
            // Drizzle wraps the SQL in err.message but hides the real Postgres error in err.cause.
            // Log the cause (code + detail) so the actual failure reason is visible.
            const pg = err?.cause ?? err;
            console.error("Error at verify otp", err.message);
            console.error("Error at verify otp — cause:", {
                code: pg?.code,
                message: pg?.message,
                detail: pg?.detail,
                column: pg?.column,
                constraint: pg?.constraint,
                table: pg?.table,
            });
            handleJsonParseError(err);
            throw err;
        }
    };
}