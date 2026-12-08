# Accensa Merkle conformance vectors

Copied unchanged from `accensa/accensa-app` `packages/sdk/merkle-vectors.json` at commit
`0bc5cf51696b7ae5506adfd568946b80ee564fb6` (MIT License, Copyright (c) 2026 Accensa).
They pin the tree algorithm used by Accensa `ReceiptAnchor.verify_receipt`: sorted-pair
SHA-256, odd nodes promoted unchanged, proofs leaf-to-root.

The file is kept byte-for-byte; its `onchain` metadata describes Accensa's own deployment, not Aeacus.
Aeacus uses the vectors only to pin the tree algorithm, which `AeacusReceiptAnchor.computeRoot` shares.
