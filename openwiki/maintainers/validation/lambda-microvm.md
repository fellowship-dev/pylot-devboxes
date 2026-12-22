---
type: guide
title: "Lambda MicroVM validation notes"
---
# Lambda MicroVM validation notes

These substrate observations inform implementation; they are not a repeatable release-acceptance receipt. Application-specific examples and measurements are omitted. Qualify releases with dedicated generic fixtures and independently retained evidence.

- Provider state uses the MicroVM ID and durable metadata; running MicroVM instances cannot be tagged like functions.
- Use a supported arm64 glibc-based image and test the exact runtime and harness versions installed into it.
- A build snapshot captures processes and data present at readiness. Never bake credentials unintentionally.
- Verify default-chain execution-role access with an independently scoped identity test.
- Image operations require the full image ARN.
- Endpoint hosts follow `<uuid>.lambda-microvm.<region>.on.aws`; application host allowlists must accept the intended endpoint.
- Native suspend/resume and restoration into a successor have separate acceptance requirements. Earlier substrate observations do not establish repeated-restore correctness.
