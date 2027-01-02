# Incremental secret prevention

`incremental_secrets.py` checks new Git changes with the official Gitleaks
8.30.1 Linux x64 binary. It uses only Python 3.11 or later and Git. It has no
private repository dependency. The parent repository can run this tool from
its pinned public submodule.

The runner downloads one official release archive when `--scanner` is absent.
It verifies the archive and binary SHA-256 values before execution. The values
and release URL are fixed in the runner. It does not run an installer.
You can supply an existing verified binary with `--scanner /absolute/path`.
The runner checks that binary's hash and version again.

## Scope and event base

| Event                | Checked range                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------- |
| Pull request         | Target tip through the verified synthetic merge, or unique merge base through a direct event-head checkout. |
| Existing branch push | Exact event `before` through exact event `after`.                                                           |
| New branch push      | Explicit reviewed `--base` through exact event `after`.                                                     |
| Manual run           | Explicit reviewed `--base` through the candidate `--head`.                                                  |

Use full, nonzero commit IDs. The candidate must equal the current checkout
HEAD. The base must be an ancestor of the candidate. A synthetic PR merge must
have exactly two parents: the target tip, then the event head. The target tip
must descend from the event base, because GitHub can keep an older event base
after the target branch moves. The checked range starts at the target tip. This
includes changes in the merge result without scanning target-branch history.
The tool rejects shallow history, missing objects, an empty range, ambiguous
merge bases, and unsupported events. It does not substitute `HEAD~1`, a branch
name, or a historic baseline. A normal push cannot override its event base.
A pull request cannot override its event base.

For `workflow_call`, GitHub retains the caller event. Manual deployment callers
must forward the `secret_scan_base` input. A new staging branch push also needs
an explicit reviewed base. An ordinary push obtains the base from its event.

```bash
python3 tools/security-audit/incremental_secrets.py \
  --repo . \
  --event-name "$GITHUB_EVENT_NAME" \
  --event-path "$GITHUB_EVENT_PATH" \
  --head "$GITHUB_SHA" \
  --base "${SECRET_SCAN_BASE:-}"
```

The tool examines added lines in each new commit, including merge-result
changes. A secret added and then removed within the range still fails. A
secret in an unchanged old line does not fail this incremental check. This
also applies when another line in that file changes. Renamed or copied content
can appear as a new addition and require review.

The check does not scan reachable history outside the range. It does not scan
uncommitted files. It does not inspect nested submodule contents. It counts
changed gitlinks and reports their exclusion. The scan omits gitlink patches,
so a repository `diff.submodule` setting cannot change the attribution of
findings. Each repository needs its own
check. A parent gitlink update is not proof that a fork's new contents passed
this check. Keep the separate reviewed fork and submodule pinning gates.

## Failure and privacy

The independent CI job runs for documentation-only changes too. The parent
required-checks job requires its success even when product checks are skipped.
The public job is standalone. Require the public `secret-check` status in the
repository's merge rules. Workflow code alone does not configure those rules.

The job has read-only repository access. Checkout does not persist credentials.
The job runs no package installer, repository build, or submodule install
script. It uses no `pull_request_target` event or secret-bearing token.
The runner never fetches Git objects. Checkout obtains history before the run.

Repository Gitleaks configuration, ignore files, and inline allow comments
cannot suppress findings. The runner uses pinned upstream default rules and
an explicit empty ignore file. Those default rules retain their upstream
built-in exclusions. This is a pattern detector, not proof that no secret
exists. It does not detect all Cashu tokens, seed phrases, or encoded secrets.
Review those data types at their owning security boundary.

There is no blanket fixture or documentation exemption. If a new fixture
matches, inspect it locally and change it to synthetic data assembled at
runtime. If that is not practical, propose an exact, reviewed fixture rule
with a negative test for real credentials. Do not bypass the job or allow an
entire directory. An existing PR can expose matching fixtures introduced
within its range even if those fixtures predate this job.

The runner prints counts and constant error messages only. It discards process
diagnostics and never publishes raw scanner reports, source paths, or matched
values. Temporary files use private permissions. Cleanup runs on success,
failure, timeout, interrupt, and SIGTERM. A machine crash or SIGKILL can leave
private temporary files. Do not upload them. CI runners are disposable.

The bounds are 4,096 commits, 50,000 changed entries, 1 GiB of changed blobs
and commit metadata, and 32 MiB per process output/report. Blob sizes count
repeated edits. Each Git command has a 30-second timeout. The scanner has a
300-second timeout and a 330-second process timeout. The CI job has a ten-minute
timeout. Exceeding a bound fails the check; it does not silently skip content.
The Go memory target is a soft limit, not an operating-system memory cap.

| Exit | Meaning                                        |
| ---- | ---------------------------------------------- |
| 0    | The selected range has no detected candidates. |
| 1    | New candidates require local review.           |
| 2    | The selected range was not completely checked. |

## Regression tests

```bash
GITLEAKS_TEST_BINARY=/absolute/path/to/pinned/gitleaks \
  python3 -m unittest discover -s tools/security-audit \
  -p test_incremental_secrets.py -v
```

The real-scanner regression creates a temporary repository. Its token is a
public synthetic value that was never issued. It verifies new documentation
secrets, add-then-delete commits, merge-only additions, unchanged old fixtures,
suppression bypass, binary Git attributes, safe output, and cleanup. It also
verifies attribution after a gitlink summary and a disposition on a squash of
the reviewed blob. The other
tests check base selection, bounds, path framing, binary pinning, and failures.
Without `GITLEAKS_TEST_BINARY`, the real-scanner regression is skipped. Run it
before publication. These tests do not scan the project's history. The passkey
vault regression copies one reviewed blob from that history, so it needs a full
clone.

## Exact historical finding dispositions

The default scan has no dispositions. A workflow can pass one explicit
`--reviewed-findings` repository-relative path. The runner reads the regular
blob from the verified candidate Git tree. Uncommitted files do not apply.
The closed format has `schema_version: 2` and `findings`.
It is limited to 512 rows and 256 KiB.
Each row requires `RuleID`, full `Blob`, `File`, `StartLine`, `EndLine`,
`StartColumn`, `EndColumn`, `rationale` and `review`. `Blob` is the Git blob
ID of `File` in the commit of the finding. The runner takes it from the changed
entries of the verified range. A finding outside those entries refuses the check.
A changed path that is not valid UTF-8 also refuses the check.
`rationale` and `review` contain no matched values.
Duplicate rows, invalid metadata and missing or malformed blobs refuse the check.

Keep all default detector rules enabled. The runner validates completed scan,
redaction, attribution and locations before exact comparison. A row binds the
exact file content, path and location. A merge or squash commit that adds the
same blob at the same path keeps the disposition. Changed content, a moved path
or a changed location needs a new row. Unused valid
historical rows are inert. Output separates all candidates, reviewed findings and
actionable findings. Only zero actionable findings can pass a completed check.
Do not use a directory, pattern, value, moving base or inline suppression instead.
Review each data change like detector code. Add real-scanner negative tests for a
new credential at the same path and an unrelated credential beside a disposition.
A disposition records nonsecret data or a public fixture; it does not accept a
new credential exposure or authorize a risk. Preserve the original failing receipt.

### Release 5 fixture dispositions

PR #126's first secret-check run, `44698399246`, found 284 candidates in
61 commits. The exact failing synthetic merge was
`b571ef39f17d5b89b5ca08b59e2388d90d6ebc2a`, with base
`4fe7f6e6c08fab430f9ed5e050d1821ab8af2ed5` and topic head
`e6a7b349ef39ecfda1d246b7f3c6e64794926c1f`. The local pinned scanner reproduced
the same result. These findings contain 275 unique blob/path/location tuples:

- `bitcaster-client-sdk/test/fixtures/recovery-index-v1.json`: 266 locations
  across two historical blobs. Sixteen locations contain deterministic test
  cryptographic keys. The other 250 contain deterministic keyset identifiers.
  Both commit-matched versions of
  `scripts/generate-recovery-index-v1-vectors.py` reproduce every parsed JSON
  value from fixed public inputs. Serialization differs; this is parsed-value
  equality, not byte-for-byte generator output. These keys are deliberately
  public test vectors and must not be used for live custody.
- `bitCaster-app/src/stores/__tests__/fixtures/release4-wallet-databases.json`:
  nine locations in one historical blob, reported twice in the range. Seven
  contain public keyset identifiers. Two contain fingerprints of public keyset
  metadata. `deriveDurableCustodyKeysetFingerprint` in `durableCustody.ts` derives the
  fingerprint from public identity, unit, curve and denomination/public-key
  entries. The original fixture-generator export was unavailable. The review
  classified these exact fields; it did not reproduce the whole wallet fixture.

The manifest retains the two earlier RFC WebSocket fixture dispositions and
adds these 275 exact tuples. It contains no matched values. The 512-row and
256-KiB bounds accommodate this inventory without changing detector rules,
the scan range, or exact matching. They are resource bounds, not a fixture
directory exemption.

The real-scanner regression runs at both fixture paths. A new adjacent
credential, changed content, or unrelated path remains actionable. Merge and
squash tests preserve only an unchanged reviewed blob. Separate boundary tests
accept the maximum valid row and byte counts and reject one more.

### Release 6 fixture dispositions

The release 6 pull request found two candidates: one line of
`bitCaster-app/server-tests/stopped-host.node-test.mjs` in two blobs (the topic
commit and the merge). The line sends the sample `Sec-WebSocket-Key` of RFC
6455, section 1.3 (`dGhlIHNhbXBsZSBub25jZQ==`, the base64 of "the sample
nonce"). It is public protocol example data, not a credential.

### Release 8 fixture dispositions

The release 8 pull request secret-check run `47832004390` found 12 candidates.
They are six locations in blob `dbe738e7dd4a12d2cba59169cdde13033547f544` of
`bitcaster-client-sdk/test/fixtures/passkey-vault-v1.json`. The scan reports
each location in two commits: `1801b23e` ("Add the passkey vault format") and
the merge `7de7d466`. Commit `452f29bb` removed the fixture and its generator,
`scripts/generate-passkey-vault-v1-vectors.py`. A fixture change cannot clear
these findings, because the check scans each commit in the range.

| Line | Columns | Field              | Public input                                        |
| ---- | ------- | ------------------ | --------------------------------------------------- |
| 9    | 9-93    | `locatorSecretKey` | `bytes(range(32))`, realm `bitcaster-production`    |
| 17   | 9-93    | `locatorSecretKey` | `bytes(range(32))`, realm `bitcaster-staging`       |
| 25   | 9-93    | `locatorSecretKey` | `bytes(range(32))`, realm `bitcaster-local`         |
| 33   | 9-93    | `locatorSecretKey` | `bytes(range(0x80, 0xA0))`, realm `bitcaster-local` |
| 44   | 9-91    | `nostrSecretKey`   | ASCII label `nostr secret key`                      |
| 70   | 9-91    | `nostrSecretKey`   | ASCII label `nostr secret key`                      |

The generator at `1801b23e` derives each value from its public input. It uses
HKDF-SHA256 for a `locatorSecretKey`. The input key material is the fixed test
PRF output, and the salt is `bitcaster/passkey-vault/v1`. The HKDF info is the
length-prefixed realm and the label `locator`. The generator reduces the output
modulo the secp256k1 group order. A `nostrSecretKey` is the SHA-256 hash of the
label. The review recomputed the six values and found them equal. They are
public test vectors, not live keys. The real-scanner regression adds a new
credential beside a reviewed value and on a reviewed line. Both stay actionable.

### Release 9 fixture dispositions

The release 9 pull request secret-check run `49446247416` found 205
candidates. All use the rule `generic-api-key`. They are 104 exact locations:

| File                                                       | Blobs | Locations | Content                                  |
| ---------------------------------------------------------- | ----- | --------- | ---------------------------------------- |
| `bitcaster-client-sdk/test/fixtures/passkey-vault-v2.json` | 1     | 100       | Passkey vault v2 golden test vectors     |
| `bitcaster-client-sdk/src/passkeyVault.ts`                 | 4     | 4         | Public domain-separation label constants |

The fixture blob is `2c8a3c34633fbf6fefe3dd8a7c29e70235284fa9`. Its 100
locations are the fields `encryptionKey` (76), `locatorSecretKey` (9),
`vaultKey` (8), `wrappingKey` (4) and `nostrSecretKey` (3). Commit `b6a5759c`
added the fixture and its generator,
`scripts/generate-passkey-vault-v2-vectors.py`. Commit `b083fa8a` removed both.
The generator derives every value from fixed public constants: byte ranges
such as `bytes(range(32))`, and SHA-256 of ASCII labels such as
`passkey vault key a` and `nostr secret key`. It reads no random source,
environment value or other file. At `b083fa8a^`, its `--check` mode reproduced
the exact fixture blob. The values are public test vectors, not live keys.

The source locations are the constants `PASSKEY_PRF_DOMAIN`
(`bitcaster/passkey/v2`) and `PASSKEY_SNAPSHOT_DOMAIN`
(`bitcaster/passkey/v3`). The scanner matches `KEY` in the constant name. The
values are protocol strings, not credentials. A later change of
`passkeyVault.ts` makes a new blob, and the check reports the constant again.

### Release 10 fixture dispositions

The release 10 pull request secret-check run `50107027821` found six
candidates. All use the rule `generic-api-key`. They are three locations in
blob `5641a7460d15f4eb3a356194ef1ee57e3e7c24d8` of
`bitcaster-daemon/test/init.test.ts`. The scan reports each location in
two commits: `66c86f6a` ("Create or restore a CLI wallet from a BIP-39
recovery phrase (U16)") and the pull request merge.

| Line | Columns | Value                         |
| ---- | ------- | ----------------------------- |
| 45   | 8-96    | `NUT13_V2_KEYSET_ID`          |
| 48   | 6-79    | `secret` of the first output  |
| 52   | 6-79    | `secret` of the second output |

The test checks the wallet secrets that a Cashu wallet derives from the
example phrase of NUT-13. The NUT-13 test vectors (`tests/13-tests.md` of
the NUTs repository) publish this phrase, the keyset ID and both secrets. The
review compared each value with that file and found them equal. They are
public test vectors, not live wallet secrets.

Run `51018316436` found five more candidates with the same rule:

- Commit `979a0bb8` added one line to `bitcaster-daemon/test/init.test.ts`
  (blob `62cfc9485e4a1a07f690be27d98bccf10480f70f`). The three values moved
  to lines 46, 49 and 53. The review compared each line with the reviewed blob
  and found them equal.
- Line 17 of `bitCaster-app/src/lib/__tests__/browserAccountState.test.ts`
  (blob `9018bcc91821adce4ed9cca392128d7830c1d8d3`) is `otherKey`. The
  review derived the public key of the test private key 2 and found it equal.
  It is a public value. The scan reports it in commit `ce2548b2` and in the
  pull request merge.

### Release 11 fixture dispositions

The release 11 pull request secret-check found four candidates. All use the
rule `generic-api-key`. The last one is the merge commit of the pull request,
which the scan reads as whole files.

| File                                                   | Line | Value                                                    |
| ------------------------------------------------------ | ---- | -------------------------------------------------------- |
| `bitcaster-daemon/test/nativeFunderShareStore.test.ts` | 1579 | Keyset ID of a payment plan in a store test              |
| `bitcaster-daemon/test/nativeFunderShareStore.test.ts` | 1600 | The same keyset ID in the counter change                 |
| `bitcaster-daemon/test/support/numericOrderBench.ts`   | 59   | The public curve point 3G, as the coordinator public key |
| `bitcaster-daemon/test/support/numericOrderBench.ts`   | 64   | The same value in the present file                       |

Keyset IDs and public keys are public values. None belongs to a real mint or
to a real user.
