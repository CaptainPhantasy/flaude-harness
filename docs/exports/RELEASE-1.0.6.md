# FLAUDE 1.0.6

Released 2026-12-06. No functional change from 1.0.5.

This release exists to exercise the publish pipeline: it is the first version published by
`npm-publish.yml` through npm trusted publishing (OIDC), with no token and no 2FA prompt. A
successful publish carries a provenance attestation that 1.0.5, published by hand, does not have.

## Install

```sh
npm i -g flaude-harness@1.0.6
```
