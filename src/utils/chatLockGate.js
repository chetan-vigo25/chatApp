/**
 * Pure helpers for the chat-lock gate (screens/chats/ChatLockGate). No React,
 * no I/O — unit-tested.
 */
import { privateChatIdFor } from './mediaGallery';

const sid = (v) => (v == null ? '' : String(v?._id || v?.id || v?.userId || v).trim());

/**
 * Every id the ChatScreen route params can name the chat by. Callers pass
 * `{ item }`, `{ chatId, item }`, `{ chatId, user }` or just `{ user }` (a
 * 1:1 not created yet: its id is the `u_<a>_<b>` pair with the viewer).
 */
export const chatLockCandidateIds = (params, myUserId) => {
  const p = params || {};
  const item = p.item && typeof p.item === 'object' ? p.item : {};
  const out = [];
  const add = (v) => {
    const id = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
    if (id && !out.includes(id)) out.push(id);
  };
  add(p.chatId);
  add(p.groupId);
  add(item.chatId);
  add(item.groupId);
  add(item.group && item.group._id);
  // `item._id` is the chat id on chat rows, but a user id on some contact
  // shaped items — a user id never matches a locked chat id, so it is harmless.
  add(item._id);
  const me = sid(myUserId);
  if (me) {
    const peers = [
      p.user && sid(p.user),
      item.peerUser && sid(item.peerUser),
      item.peerUserId && sid(item.peerUserId),
    ].filter(Boolean);
    peers.forEach((peer) => { if (peer !== me) add(privateChatIdFor(me, peer)); });
  }
  return out;
};

/** Header text on the lock screen: the chat's name (rows show it too). */
export const chatLockTitle = (params) => {
  const p = params || {};
  const item = p.item || {};
  const name = item.chatName || item.groupName || (item.group && item.group.name)
    || (item.peerUser && (item.peerUser.userName && item.peerUser.hideContact ? `@${item.peerUser.userName}` : item.peerUser.fullName))
    || (p.user && (p.user.userName && p.user.hideContact ? `@${p.user.userName}` : p.user.fullName));
  return String(name || '').trim() || 'Locked chat';
};

const fmtWait = (secs) => {
  const s = Math.max(0, Math.ceil(Number(secs) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
};

/** One line for a failed verify. Decided on errorCode, never on server text. */
export const lockErrorText = (res) => {
  const r = res || {};
  switch (r.errorCode) {
    case 'WRONG_PASSWORD':
      if (Number.isFinite(r.attemptsLeft)) {
        // 0 left: the server answers the next try with TOO_MANY_ATTEMPTS (5 min).
        return r.attemptsLeft > 0
          ? `Wrong password. ${r.attemptsLeft} ${r.attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`
          : 'Wrong password. No attempts left. Try again in 5 minutes.';
      }
      return 'Wrong password.';
    case 'TOO_MANY_ATTEMPTS':
      return Number.isFinite(r.retryAfterSeconds) && r.retryAfterSeconds > 0
        ? `Too many attempts. Try again in ${fmtWait(r.retryAfterSeconds)}.`
        : 'Too many attempts. Try again later.';
    case 'PASSWORD_CHANGED':
      return 'The password was changed. Enter the new password.';
    case 'INVALID_PASSWORD':
      return 'Enter the chat password.';
    case 'CHAT_NOT_FOUND':
      return "This chat isn't available.";
    // Step 31: lock / change / remove / forgot
    case 'PASSWORD_LENGTH':
    case 'INVALID_NEW_PASSWORD':
      return 'Use 4 to 64 characters.';
    case 'PASSWORD_MISMATCH':
      return "The passwords don't match.";
    case 'SAME_PASSWORD':
      return 'Choose a password different from the current one.';
    case 'ALREADY_LOCKED':
      return 'This chat is already locked.';
    case 'NOT_LOCKED':
      return "This chat isn't locked.";
    case 'WRONG_OTP':
      return Number.isFinite(r.attemptsLeft) && r.attemptsLeft > 0
        ? `Wrong code. ${r.attemptsLeft} ${r.attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`
        : 'Wrong code. Check the SMS and try again.';
    case 'OTP_REQUIRED':
      return 'Enter the code from the SMS.';
    case 'NO_MOBILE':
      return 'No phone number is linked to your account, so a code cannot be sent.';
    case 'NO_ACCOUNT_PASSWORD':
      return 'Your account has no password. Use the SMS code instead.';
    default:
      return r.network ? "Couldn't check the password. Check your connection and try again."
        : (r.action ? `Couldn't ${r.action}. Try again.` : "Couldn't open the chat. Try again.");
  }
};

/**
 * Client-side check of a new chat password + its confirmation (4-64 chars,
 * the server's rule). Returns an errorCode or null.
 */
export const newLockPasswordError = (password, confirm, current) => {
  const pw = typeof password === 'string' ? password : '';
  if (pw.length < 4 || pw.length > 64) return 'PASSWORD_LENGTH';
  if (confirm != null && pw !== confirm) return 'PASSWORD_MISMATCH';
  if (current != null && current !== '' && pw === current) return 'SAME_PASSWORD';
  return null;
};

/** The sentence saying where the reset SMS goes (server sends a masked number). */
export const otpDestinationText = (otpTo) => {
  const v = typeof otpTo === 'string' ? otpTo.trim() : '';
  return v ? `We'll send a code by SMS to ${v}.` : "We'll send a code by SMS to your account's phone number.";
};

export default { chatLockCandidateIds, chatLockTitle, lockErrorText, newLockPasswordError, otpDestinationText };
