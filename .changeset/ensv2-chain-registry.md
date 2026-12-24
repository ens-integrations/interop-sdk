---
"@wonderland/interop-addresses": patch
---

Resolve onchain chain labels (`on.eth`) through the ENS Universal Resolver instead of reading the ENSv1 registry directly, so label resolution keeps working with ENSv2. A custom `onchainRegistry` domain must now support wildcard resolution (ENSIP-10) and the `interoperable-address` data record (ENSIP-24).
