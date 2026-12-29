import AsyncStorage from "@react-native-async-storage/async-storage";
import { apiCall } from '../../../Config/Https';
import { Alert, ToastAndroid, Platform } from "react-native";


function showToast(message) {
    if (Platform.OS === 'android') {
      ToastAndroid.show(message, ToastAndroid.SHORT);
    } else {
      Alert.alert('', message);
    }
  }
// Login function (existing)
/**
 * Request a login OTP.
 *
 * Accepts { mobileCode, number } — the country code and the national number as
 * SEPARATE fields. The pair is what identifies an account (and a reserved VIP
 * number) exactly: the same national digits can belong to different people, and
 * to different VIP numbers, under different country codes. `userName` is still
 * sent as the concatenated form because it is the key the OTP record is stored
 * under and older server builds read it.
 *
 * A plain string is still accepted (an already-joined "+919876543210") so any
 * remaining caller keeps working.
 */
async function generateOtp(payload) {
    const { mobileCode, number } =
        typeof payload === 'string' ? { mobileCode: '', number: payload } : (payload || {});
    const userName = mobileCode ? `${mobileCode}${number}` : `${number}`;
    try {
        // Making API call to generate OTP
        const response = await apiCall("POST", "user/auth/send-otp", {
            userName,
            mobileCode,
            number,
        });
        if (response && response.message && typeof response.message === 'string') {
            if (response.statusCode === 200) {
                // Success is silent — the OTP screen opening is the confirmation.
                return { otpMessage: response.message, otpData: response.data };
            } else {
                // Deleted account: the Login screen shows a full alert with a
                // support link — hand it the code, and don't toast on top.
                if (response.errorCode === 'ACCOUNT_DELETED') {
                    return Promise.reject({ message: response.message, errorCode: response.errorCode });
                }
                showToast(response.message)
                console.error("[OTP:SEND] Unexpected response message:", response.message);
                return Promise.reject(response.message);
            }
        } else {
            return Promise.reject("Invalid JSON response or missing message");
        }
    } catch (error) {
        // Surface the most useful fields so we can tell "never sent" (network)
        // from "server rejected" (has status/message).
        console.error("[OTP:SEND] FAILED", {
            code: error?.code,
            status: error?.response?.status,
            url: error?.url || error?.config?.url,
            message: error?.message || error,
        });
        return Promise.reject(error);
    }
}

 export async function verifyOtpService(payload) {
  // console.log("payload",payload)
   try {
     // silent: a wrong OTP is shown inline on the OTP screen — no toast/alert
     // from here or from the API layer.
     const response = await apiCall("POST", "user/auth/login", payload, { silent: true });
  
     if (response && response.message && typeof response.message === 'string') {
       if (response.statusCode === 200) {
        //  return { otpMessage: response };
        return response;
       } else {
         return Promise.reject(response.message);
       }
     } else {
       return Promise.reject("Invalid response from server");
     }
   } catch (error) {
     console.error("OTP verification error:", error);
     return Promise.reject(error.message || "Error verifying OTP");
   }
 }

/**
 * Resend the login OTP. Takes the same { mobileCode, number } pair as
 * generateOtp so the resend targets the exact same account and OTP record —
 * a country-blind resend could otherwise hit a different country's number.
 */
export async function resendOtpService(payload) {
    const { mobileCode, number } =
        typeof payload === 'string' ? { mobileCode: '', number: payload } : (payload || {});
    const userName = mobileCode ? `${mobileCode}${number}` : `${number}`;
    try {
    const response = await apiCall("POST", "user/auth/resend-otp", {
        userName,
        mobileCode,
        number,
      });
  
      if (response && response.message && typeof response.message === 'string') {
        if (response.statusCode === 200) {
          console.log("new OTP",response.data);
          // return response;
          return { otpMessage: response.message, otpData: response.data };
        } else {
          showToast(response.message)
          return Promise.reject(response.message);
        }
      } else {
        showToast(response.message)
        console.error("Invalid response structure:", response);
        return Promise.reject("Invalid response or missing message");
      }
    } catch (error) {
      console.error("Error resending OTP:", error);
      return Promise.reject(new Error(error.message || "Error resending OTP"));
    }
}
export async function activeSession() {
  
    try {
    const response = await apiCall("POST", "user/auth/sessions", );
  
      if (response && response.message && typeof response.message === 'string') {
        if (response.statusCode === 200) {
          // console.log("Active session data",response.data);
          // console.log("Active session data",response.data);
          return response;
        } else {
          // showToast(response.message)
          return Promise.reject(response.message);
        }
      } else {
        showToast(response.message)
        console.error("Invalid response structure:", response);
        return Promise.reject("Invalid response or missing message");
      }
    } catch (error) {
      console.error("Error auth/sessions:", error);
      return Promise.reject(new Error(error.message || "Error auth/sessions api"));
    }
}
export async function deactiveSession(deviceId) {
  // console.log("selectedDeviceId",deviceId)
    try {
    const response = await apiCall("POST", "user/auth/sessions-terminate", { sessionId: deviceId } );
  
      if (response && response.message && typeof response.message === 'string') {
        if (response.statusCode === 200) {
          console.log("DeActive session data",response.data);
          return response;
          // return { otpMessage: response.message };
        } else {
          showToast(response.message)
          return Promise.reject(response.message);
        }
      } else {
        showToast(response.message)
        console.error("Invalid response structure:", response);
        return Promise.reject("Invalid response or missing message");
      }
    } catch (error) {
      console.error("device sessions-terminate:", error);
      return Promise.reject(new Error(error.message || "Error sessions-terminate api"));
    }
}

export async function emailLoginService(payload) {
    try {
        const response = await apiCall("POST", "user/auth/login", payload);

        if (response && response.message && typeof response.message === 'string') {
            if (response.statusCode === 200) {
                return response;
            } else {
                showToast(response.message);
                return Promise.reject(response.message);
            }
        } else {
            return Promise.reject("Invalid response from server");
        }
    } catch (error) {
        console.error("Email login error:", error);
        return Promise.reject(error.message || "Error during email login");
    }
}

// ── Org two-step verification (in-app OTP over the Talkstry system channel) ──
// The login call returns { data: { requiresTwoStepVerification, challengeToken } }
// instead of tokens; these two endpoints complete / refresh that challenge.
// Errors carry body.errorCode: OTP_INVALID | OTP_EXPIRED | OTP_ATTEMPTS_EXCEEDED |
// CHALLENGE_EXPIRED | RESEND_COOLDOWN | RESEND_LIMIT | NO_REACHABLE_SESSION.
export async function verify2svService(payload) {
    try {
        const response = await apiCall("POST", "user/auth/2sv/verify", payload);
        if (response?.statusCode === 200) return response;
        return Promise.reject(response || { message: "Verification failed" });
    } catch (error) {
        return Promise.reject(error?.response?.data || { message: error.message || "Verification failed" });
    }
}

export async function resend2svService(payload) {
    try {
        const response = await apiCall("POST", "user/auth/2sv/resend", payload);
        if (response?.statusCode === 200) return response;
        return Promise.reject(response || { message: "Could not resend code" });
    } catch (error) {
        return Promise.reject(error?.response?.data || { message: error.message || "Could not resend code" });
    }
}

// ── Step 32: username signup (APP_HANDOFF_2026-12-23 §2) ──────────────────────
// Both resolve the server body; rejections carry { errorCode, statusCode,
// retryAfterSeconds?, network? }. Neither ever logs the password or the
// recovery code (apiCall { silent } logs only status + url).
const signupError = (err) => {
  const body = err && typeof err === 'object' ? err : {};
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const errorCode = body.errorCode || data.errorCode || null;
  const retry = Number(body.retryAfter ?? data.retryAfter ?? body.retryAfterSeconds ?? data.retryAfterSeconds);
  return {
    errorCode: errorCode || (body.statusCode === 429 ? 'RATE_LIMITED' : null),
    statusCode: body.statusCode || null,
    retryAfterSeconds: Number.isFinite(retry) ? retry : null,
    network: !errorCode && !body.statusCode,
  };
};

/** { available, code, message } — debounce callers (60/min per network). */
export async function usernameAvailableService(userName) {
  try {
    const response = await apiCall("POST", "user/auth/username-available", { userName }, { silent: true });
    const d = response?.data && typeof response.data === 'object' ? response.data : {};
    return { available: d.available === true, code: d.code || null, message: d.message || null };
  } catch (error) {
    return Promise.reject(signupError(error));
  }
}

/** The login response + data.userName + data.recoveryCode. */
export async function signupService({ userName, password, fullName, device }) {
  try {
    const body = { userName, password, device };
    if (fullName) body.fullName = fullName;
    const response = await apiCall("POST", "user/auth/signup", body, { silent: true });
    if (response?.statusCode && response.statusCode !== 200 && response.statusCode !== 201) {
      return Promise.reject(signupError(response));
    }
    return response;
  } catch (error) {
    return Promise.reject(signupError(error));
  }
}

// ── Step 34: account recovery (APP_HANDOFF_2026-12-23 §2) ────────────────────
// Every call resolves the server body's `data` (an object) and rejects with
// signupError(...). Codes, passwords and emails are never logged: apiCall
// { silent } logs only the status + url.
const recoveryPost = async (endpoint, body) => {
  try {
    const response = await apiCall("POST", endpoint, body, { silent: true });
    if (response?.statusCode && response.statusCode !== 200 && response.statusCode !== 201) {
      return Promise.reject(signupError(response));
    }
    return response?.data && typeof response.data === 'object' ? response.data : {};
  } catch (error) {
    return Promise.reject(signupError(error));
  }
};

/** Signed out. → { recoveryCode } = the NEXT code (the used one is dead). All sessions end. */
export const recoverWithCodeService = ({ userName, recoveryCode, newPassword }) =>
  recoveryPost("user/auth/recover", { userName, recoveryCode, newPassword });

/** Signed in. → { recoveryCode }: a new code; the old one stops working. */
export const newRecoveryCodeService = ({ password }) =>
  recoveryPost("user/auth/recovery-code", { password });

/** Signed in. Emails a 6-digit code to `email`. */
export const sendRecoveryEmailCodeService = ({ email }) =>
  recoveryPost("user/auth/recovery-email/send-code", { email });

/** Signed in. The address is now the account's recovery email. */
export const verifyRecoveryEmailService = ({ email, code }) =>
  recoveryPost("user/auth/recovery-email/verify", { email, code });

/** Signed out. Emails a reset code when the address belongs to an account (the answer never says which). */
export const forgotPasswordService = ({ identifier }) =>
  recoveryPost("user/auth/forgot-password", { identifier });

/** The reset token from a verify-reset-otp answer (the field name isn't documented). */
export const pickResetToken = (data) => {
  const d = data && typeof data === 'object' ? data : {};
  const t = d.resetToken || d.token || d.reset_token || (d.data && (d.data.resetToken || d.data.token));
  return typeof t === 'string' && t ? t : null;
};

/** Signed out. → data carrying the reset token (see pickResetToken). */
export const verifyResetOtpService = ({ identifier, otp }) =>
  recoveryPost("user/auth/verify-reset-otp", { identifier, otp });

/** Signed out. The server ignores unknown keys, so the token goes under both names it may read. */
export const resetPasswordService = ({ identifier, resetToken, newPassword }) =>
  recoveryPost("user/auth/reset-password", { identifier, resetToken, token: resetToken, newPassword });

export const authServices = {
    generateOtp,
    verifyOtpService,
    resendOtpService,
    activeSession,
    deactiveSession,
    emailLoginService,
};