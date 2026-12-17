# Share Link (wa.me-style): Server Spec

We want TalksTry links that work like WhatsApp's `wa.me` links. A user taps a link in any app (WhatsApp, SMS, browser, email):

- if TalksTry is installed, it opens at the right place: a chat, or a chat picker with the message already typed;
- if it is not installed, a web page offers the App Store / Play Store.

Only the server can make an `https://` link open an app. The phone checks the domain's two `.well-known` files and only then hands the link to the app. The app side (catching the link, opening the right screen, prefilling the text) is ours and is listed in §8 for context.

**Status:** not started on either side. The app has no link handling yet beyond the internal `talkstry://` scheme.

---

## 1. Link formats

`<domain>` is to be decided (see §9). Examples use `talkstry.app`.

| Link | What happens in the app |
|---|---|
| `https://talkstry.app/send?text=Hello` | Chat picker opens. The user picks a chat (including "Message yourself"), and the text appears prefilled in the composer. |
| `https://talkstry.app/send?phone=919876543210&text=Hello` | The 1:1 chat with that number opens with the text prefilled. If the number is the user's own, "Message yourself" opens. |
| `https://talkstry.app/send?phone=919876543210` | Same as above, with no text. |
| `https://talkstry.app/u/<token>` | Contact card for that QR token. This is the existing contact QR flow (`CONTACT_QR_SERVER_SPEC.md`). The app already parses this shape. |

Parameter rules:
- `phone`: digits only, country code included, no `+`, spaces or leading zeros (same as `wa.me`). The app normalizes before calling the API, but the server must validate too.
- `text`: URL-encoded UTF-8. The app caps it at 4,096 characters and **never auto-sends**. The user always presses Send.

**The text is never stored on the server.** It lives only in the URL.

---

## 2. iOS: Apple App Site Association

Host at **`https://<domain>/.well-known/apple-app-site-association`**

```json
{
  "applinks": {
    "details": [
      {
        "appIDs": ["NYFN4K3624.com.chat.baatCheet"],
        "components": [
          { "/": "/send",  "comment": "share / message link" },
          { "/": "/send/*" },
          { "/": "/u/*",   "comment": "contact QR link" }
        ]
      }
    ]
  }
}
```

Requirements, all strict (iOS silently ignores the file if any of them fail):
- Served over **HTTPS** with a valid certificate, on the exact domain (and each subdomain used).
- **No redirect.** `/.well-known/...` must answer `200` directly.
- `Content-Type: application/json`. The file name has **no** `.json` extension.
- Under 128 KB, and no auth or cookie wall.
- Apple fetches it through its CDN, so changes can take up to ~24h to reach devices.

Check: `curl -i https://<domain>/.well-known/apple-app-site-association` → `200`, JSON, no `Location` header.

---

## 3. Android: Digital Asset Links

Host at **`https://<domain>/.well-known/assetlinks.json`**

```json
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "com.chat.baatCheet",
      "sha256_cert_fingerprints": [
        "<UPLOAD / RELEASE KEY SHA-256>",
        "<PLAY APP SIGNING KEY SHA-256>"
      ]
    }
  }
]
```

- Both fingerprints come from **Play Console → Test and release → App integrity → App signing**. Play re-signs the app, so without the Play App Signing key the link will not verify for store installs.
- Same rules as iOS: HTTPS, `200`, no redirect, `Content-Type: application/json`.
- Check with Google's tester:
  `https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://<domain>&relation=delegate_permission/common.handle_all_urls`

Where each fingerprint comes from:
- **Play App Signing key** (required, since this is what store installs carry): Play Console → App integrity → App signing → "App signing key certificate" → SHA-256.
- **Upload key**: the Android release is built with EAS, so EAS holds this keystore. `eas credentials -p android` → production → SHA-256. Play Console shows the same value under "Upload key certificate".
- **Dev builds (optional, testing only)**: `keytool -list -v -keystore android/app/debug.keystore -alias androiddebugkey -storepass android -keypass android`. Add it only if links must open locally built debug APKs, and remove it before going live.

The app team will send the final SHA-256 values.

---

## 4. Fallback web page

Any of the §1 URLs opened **without** the app installed (or on desktop) lands on a normal web page. Serve it at the same paths.

Page content:
- TalksTry logo and a one-line explanation ("Open this chat in TalksTry").
- For `/send?text=`: a read-only preview of the message text. **Escape it**, since it is user-controlled input (XSS).
- For `/send?phone=`: do **not** show the recipient's name, photo or registration status. The page is public, and showing them would let anyone check whether a number is on TalksTry.
- Buttons: **Open in TalksTry** (`talkstry://send?...` with the same query string), **App Store**, **Google Play**.
- Mobile-friendly, and works without JavaScript.

`robots`: `noindex`. These pages must not be indexed.

---

## 5. API: resolve a phone number

Needed only for `/send?phone=` links. It follows the same conventions as the contact QR endpoints: authenticated (`Authorization: Bearer <accessToken>`), `POST`, and the standard envelope with a machine-readable `data.code` on errors.

### `POST user/link/resolve`

Request:
```json
{ "phone": "919876543210" }
```

Response `data`, as a **limited card** with nothing more:
```json
{
  "userId": "66e1c0b2f1a2b3c4d5e6f7a8",
  "fullName": "Rahul Sharma",
  "userName": "rahul",
  "profileImage": "https://cdn.../avatar.jpg",
  "hideContact": false,
  "isSelf": false,
  "chatId": "66e1c0b2f1a2b3c4d5e6f7b9",
  "canChat": true
}
```

| Field | Rule |
|---|---|
| `fullName` | When the owner's `hideContact` is true, return `@userName`, the same substitution as QR resolve. |
| `isSelf` | `true` when the number is the caller's own. The app opens "Message yourself" (chat id `u_<me>_<me>`). |
| `chatId` | Existing 1:1 chat between caller and owner, or `null`. When it is null, the app emits the existing `chat:create { userId }`. |
| `canChat` | `false` when the **caller** has blocked the owner. |

**Must NOT be returned:** mobile number (the caller already has it), about, last seen/online, email, status, groups.

Errors:

| HTTP | `data.code` | When |
|---|---|---|
| 404 | `LINK_NOT_FOUND` | Number not registered, **or the owner has blocked the caller**, or the account is deleted/suspended. Use **one** code for all of these so a block cannot be detected. The app shows "This number isn't on TalksTry". |
| 400 | `LINK_INVALID` | `phone` missing or not 8–15 digits. |
| 429 | `RATE_LIMITED` | Limit exceeded (§6). |

Optional (product decision, §9): if a user with `hideContact: true` should not be reachable by number at all, return `404 LINK_NOT_FOUND` for them too.

---

## 6. Abuse protection

This endpoint answers "is this number on TalksTry?", so without limits it is a number-enumeration tool.

- Rate limit per user: e.g. **20 / minute and 200 / day**, plus a per-IP limit. Use a Redis-backed limiter so the limits hold across restarts and instances (the in-memory limiter used for QR resolve has this gap).
- Log bursts of `LINK_NOT_FOUND` per user as a scraping signal.
- Do not log full phone numbers at info level. Mask all but the last 4 digits.
- The fallback web page (§4) must never call this API or reveal anything about the number.

---

## 7. "Share my link": optional, later

For a WhatsApp-style "Share my link" button in the profile:
- If the user's `hideContact` is **false**, the app can build `https://<domain>/send?phone=<my number>` itself. No endpoint is needed.
- If `hideContact` is **true**, a phone link would leak the number. Use the existing QR token link `https://<domain>/u/<token>` (`user/qr/token`) instead. No new endpoint is needed either.

---

## 8. App side (for context, done by the app team)

1. Register the domain: iOS `associatedDomains: applinks:<domain>`, Android `intentFilters` with `autoVerify: true` for `/send` and `/u/`. Needs a new native build.
2. Catch links on cold start and while running. Queue them through splash, login and app-lock unlock.
3. `/send?text=` → chat picker → composer prefill.
4. `/send?phone=` → `user/link/resolve` → open or create the chat, or show "not on TalksTry".
5. `/u/<token>` → existing contact-card flow.

Steps 2–5 are built and tested first with `talkstry://send?...`, which needs no server. Step 1 waits for the domain and §2–§3.

---

## 9. Decisions needed from backend / product

- [ ] **Domain**: `talkstry.app`, `talkstry.com`, or a short one (e.g. `tt.me`-style)? It must be HTTPS, and the `.well-known` paths must be served without redirect.
- [ ] **Android SHA-256 values** for `assetlinks.json`: the Play App Signing key and the EAS upload key (§3).
- [ ] **`hideContact` users**: reachable by phone link (card shows `@userName`), or `404`?
- [ ] Rate-limit values (§6).

---

## 10. Test checklist

- [ ] `curl -i` on both `.well-known` files → `200`, `application/json`, no redirect.
- [ ] Google Digital Asset Links tester reports the statement for `com.chat.baatCheet`.
- [ ] Fallback page renders for `/send?text=<script>alert(1)</script>` with the text **escaped**.
- [ ] Fallback page for `/send?phone=...` shows nothing about the number.
- [ ] `user/link/resolve` with own number → `isSelf: true`.
- [ ] Unregistered number, a number that blocked the caller, and a deleted account → identical `404 LINK_NOT_FOUND`.
- [ ] Caller blocked the owner → `200` with `canChat: false`.
- [ ] `hideContact` owner → `fullName` is `@userName`, no mobile in the response.
- [ ] 21st call within a minute → `429 RATE_LIMITED`.
- [ ] On a real iPhone and Android phone with the app installed, tapping the link in Notes / WhatsApp opens TalksTry, not the browser.
