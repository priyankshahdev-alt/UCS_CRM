# Sevak Library Pay

Android SMS observer for the Sevak Library YouPI gateway (`you-backend`).

The app does **not** collect payments. It watches the library bank account's
credit SMS, parses the amount/reference and forwards the observation to the
YouPI gateway. The gateway matches the exact paise amount of the member's open
checkout and confirms the renewal.

## Configure

1. Install the APK on the phone that holds the library bank SIM
   (`8879035035@okbizaxis`).
2. Open the gateway admin (`https://pay.beingsevak.org/admin`) with
   `ADMIN_API_TOKEN`.
3. **Services → Android SMS Companion App** → copy the pairing QR/enrollment
   secret.
4. In the app: **Settings → Gateway base URL** = `https://pay.beingsevak.org`,
   then **Pair device**.
5. Enable the observer and grant SMS + notification permissions.
6. Set battery usage to **Unrestricted** (Xiaomi/Oppo/Samsung especially).

The base URL is the gateway root, **without** `/api` or `/youpi`.

## Build

```bash
flutter pub get
flutter build apk --release
```

Release signing uses `android/key.properties` when present; otherwise the
release build falls back to the debug key and must not be distributed.

After building, copy the APK to the gateway's admin download folder:

```
you-backend/vendor/youpi-pg/apps/merchant-admin/public/youpi-sms-gateway.apk
you-backend/vendor/youpi-pg/apps/payment-api/public/youpi-sms-gateway.apk
```

## Rebranding notes

- App name: **Sevak Library Pay**
- Android package: `com.beingsevak.sevakpay`
- Default gateway: `https://pay.beingsevak.org`
- Internal method channel: `sevak.pay/bridge`
