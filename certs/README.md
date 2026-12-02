# Signing certificate

The certificate and the provisioning profile used to sign the IPAs are kept
here so a signing run does not have to download them first. The service that
used to serve them (`api.sideloading.net`) is gone, and a run that has to
fetch the certificate is one more thing that can break.

| File | What it is |
| --- | --- |
| `cert.p12` | The signing identity (`iPhone Distribution: Ecolab Inc`, team `3YYH3MTSSU`), valid until 2029-06-28 |
| `cert.mobileprovision` | The provisioning profile `epiddev` for `3YYH3MTSSU.com.apps.epid`, valid until 2027-09-06 |
| `password.txt` | The password of the p12 |

The workflow copies these to `/tmp/cert.p12` and `/tmp/profile.mobileprovision`
and uses them exactly like the files it used to download.

**This repository is public, so the certificate and its password are public
too.** Anyone can sign an app with this identity until the profile expires
(2027-09-06). Keep that in mind before handing the repository to anyone else.
