# Scraper Pay

One sideloaded Android app for the UCS field team:

- **GPay Scraper** (main screen) — unlocks the phone, opens Google Pay, reads
  payment history and uploads transactions to the UCS CRM.
- **Sevak Pay** (top-right `Pay` action) — SMS observer for the Sevak Library
  YouPI gateway. It forwards bank credit SMS so library payments auto-confirm.

Built on the existing scraper package so current scraper installs can update
in place (`applicationId` = `com.ucs.scrapper`).

## Permissions

The onboarding flow must grant:

- **Accessibility service** — only while a scrape run is active.
- **Display over other apps** — scraper overlay.
- **SMS** (`RECEIVE_SMS`, `READ_SMS`) — Sevak Pay observer.
- **Notifications** — Android 13+.
- **Camera / photos** — Sevak Pay pairing QR.

Set battery usage to **Unrestricted** so both background services keep running.

## Configuration

- **Scraper:** existing Settings/Setup screens (CRM backend URL + scraper key).
- **Sevak Pay:** top-right **Pay** → Settings (gateway base URL + pairing QR).

Both configurations are independent.

## Build

```bash
flutter pub get
flutter analyze
flutter build apk --release
```

Release signing currently falls back to the debug key in
`android/app/build.gradle.kts`. Create `android/key.properties` and a keystore
before distributing an update.

## Logo

`scripts/generate_logo.ps1` regenerates the Scraper Pay mark:

- `assets/scraper_pay_logo.png` (in-app header)
- `android/app/src/main/res/mipmap-*/ic_launcher.png` (launcher icons)

## Distribution

Sideload / enterprise. SMS + Accessibility in one app is not suitable for a
standard Play Store listing without policy review. Existing Sevak Pay users
install this APK as a new app and re-pair their number.
