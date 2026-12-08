---
kind: upgrade-guide
description: "Enable enterprise sign-in for a DSH workspace with the optional plugin."
---

# Configure enterprise sign-in

English | [中文](guide.zh.md)

## Change

Web and Desktop start with their normal DSH credentials. Selecting the enterprise login bundle adds enterprise account verification.

## Migration

For a shared instance using the earlier built-in login, install and enable the standalone login bundle in its existing profile before upgrading and restarting.

1. Set `DSH_ENTERPRISE_ORIGINS` in the DSH launch environment and connect your service using the [enterprise login protocol](../../../../packages/host/enterprise-login/README.md).
2. As the profile administrator, add the local tarball on the Plugins page or run `dsh plugin --profile web add ./wxg-prc-cpg-dsh-enterprise-login-1.0.0.tgz`. For Desktop, use its profile plugin manager.
3. Restart the instance and verify enterprise sign-in from the launch URL or Desktop window. Administrative and non-interactive commands in a home with enterprise login enabled for Web require `DSH_ENTERPRISE_ACCESS_TOKEN`. Removing the plugin and restarting restores ordinary DSH sign-in.
