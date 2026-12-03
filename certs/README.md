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

**This repository is public, so the certificate and its password are public
too.** Anyone can sign an app with this identity until the profile expires
(2027-09-06). Keep that in mind before handing the repository to anyone else.

## The state of this certificate

Apple **revoked this certificate on 2026-12-03** (the OCSP responder of
Apple says `revoked`). The profile is still valid until 2027-09-06, but iOS
refuses to install an app that is signed with a revoked identity. The apps
that are already installed keep working; only new installs fail.

The service that publishes the certificates (`sideloading.net`) lists it as
`❌ Revoked` as well.

## Where the certificates come from now

The signing runs use the certificates of the service
(`https://sideloading.net/api/certificates/...`). The Worker picks the one
whose bundle id no build uses yet - a profile allows exactly one bundle id,
and two apps with the same bundle id replace each other on the phone.

The copy in this folder is the **fallback**: it is only used when the
certificate that was asked for is the one from this folder
(`cert_id` 24 / the certificate `download:19`) and the service cannot be
reached. For every other certificate the run stops instead of signing with a
different identity, because that would give the app another bundle id.
