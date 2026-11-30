# Android app

The APK is built automatically by GitHub Actions (`.github/workflows/android.yml`) whenever the web app changes. It wraps the same `index.html` in a native shell with [Capacitor](https://capacitorjs.com), so it works fully offline.

Download the latest build from the [Android release](https://github.com/SonnysRage/pitbox-tune-lab/releases/tag/android).

The build is signed with a release key held in the repository secrets `ANDROID_KEYSTORE_B64` and `ANDROID_KEYSTORE_PASS`. Keep a backup of that key: without it, future builds can't install as updates over existing ones.
