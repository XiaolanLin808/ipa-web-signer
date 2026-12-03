# Signing certificate

The certificate and the provisioning profile used to sign the IPAs are kept
here so a signing run does not have to download them first. This identity is
**certificate 24** in the signing workflow and is fixed for every build.

| File | What it is |
| --- | --- |
| `cert.p12` | The signing identity (`iPhone Distribution: Ecolab Inc`, team `3YYH3MTSSU`), valid until 2029-06-28 |
| `cert.mobileprovision` | The provisioning profile `epiddev` for `3YYH3MTSSU.com.apps.epid`, valid until 2027-09-06 |
| `password.txt` | The password of the p12 |

**This repository is public, so the certificate and its password are public
too.** Anyone can sign an app with this identity while Apple accepts it.
Keep that in mind before handing the repository to anyone else.

## The state of this certificate

Apple **revoked this certificate on 2026-12-03** (the OCSP responder of
Apple says `revoked`). The profile is still valid until 2027-09-06, but iOS
refuses to install an app that is signed with a revoked identity. The apps
that are already installed keep working; only new installs fail.

The service that publishes the certificates (`api.sideloading.net`) lists it as
`❌ Revoked` as well, and its certchecker endpoint reports the same state for
this exact p12.

## How the certificate is used

Every signing run receives `cert_id: 24`. The workflow then imports
`certs/cert.p12` and `certs/cert.mobileprovision` from this folder. It does
not download another certificate from the service.

The Worker checks this exact p12 through
`https://api.sideloading.net/api/certchecker/checkCert` and shows the
result in the page. The same file is also published by the service as its
catalogue certificate `19`, but the workflow never substitutes that id for
certificate 24.
