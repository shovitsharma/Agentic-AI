# Production call audit — 7 October 2026

Investigated the existing AWS server using read-only SSM commands, call records,
wallet entries, recording-service logs, and storage metadata. No call was placed.
At audit time, no production deployment or wallet correction was performed.

## Call and pricing

Call `6ac61b885d8824ec2093c105`, room
`room-7d9f2cabd3dd48ed83dfc069183ea892`, answered at 10:14:46 UTC.
Recorded duration: 206 seconds (3:26). Voice: Cartesia, premium.

The configured customer rate is ₹6.80/minute. The expected total is
`206 / 60 × 6.80 = ₹23.35` after rounding. This is the application rate,
not an audit of external provider invoices or AWS charges.

The wallet ledger contains six ₹3.40 block debits (₹20.40), then a separate
₹23.35 final debit. Total debited: ₹43.75. Excess: ₹20.40.
The final entry incorrectly reports `tickedPaise: 0`.

Cause: reconciliation passes a string owner ID into a MongoDB aggregation.
Ledger owner IDs are ObjectIds; aggregations do not automatically cast them.
Read-only queries against the production ledger confirmed the original string
filter finds no blocks, while the ObjectId filter finds 2040 paise.

Local fix: cast the owner ID in the block aggregation. For this call's values,
settlement would charge only 295 additional paise after the 2040 already paid.
Deploying this fix does not automatically repair previously overcharged calls.
Any correction must append an appropriate refund entry and update the wallet
together, preserving the ledger history.

## Recording

Egress `EG_DqBufPXqAnE2` completed without an error at 10:18:17 UTC.
The MP4 exists in GCS, size 3,340,248 bytes. The production call-list controller
now returns the recording proxy URL successfully.

The recording path was written during shutdown cleanup after transcript
processing, which can leave an already completed call temporarily without a
playback link. The page loads its rows on date-range changes and can retain that
earlier response. Refreshing retrieves the link now.

Local Python fix: publish the recording path immediately after egress accepts
the recording. Upload still completes after the call ends, so playback may
briefly show the existing processing state. The generic 90-day message is not
evidence this recording expired; retention enforcement was not audited here.

## Speech and silence warning

Production uses LiveKit Agents 1.3.12, Deepgram nova-3 with Telugu recognition,
and a VAD threshold of 0.60. The saved transcript contains speech segments of
about 33 and 46 seconds reduced to short text. This warrants further audio/STT
investigation; it does not establish the cause of missing words by itself.

Warnings occurred during these concurrent calls, but their old log lines omit
the room ID, preventing reliable attribution to an individual call. Warning
speech is intentionally omitted from the saved conversation context.

Installed LiveKit source confirms the user-away state is reset on final
transcripts, not interim transcripts. The old silence detector polls only that
state. Local Python changes reset silence on interim/final words and detected
speech, guard against activity during warning/timeout playback, use monotonic
timers, and include room IDs in warning logs. These protect recognized speech;
they cannot recover speech that STT and VAD both miss.

## Verification and release status

JavaScript syntax check and Python syntax parsing passed. Production evidence
and the corrected ledger lookup were checked read-only. A new live call has not
validated the patches. Changes are local commits only.

The workspace deployment instructions require an explicit deployment request
before releasing changes. Pushing Node main would trigger its automatic
production workflow, so these commits must not be pushed merely for backup.

## Authorized deployment — 7 October 2026

The user subsequently authorized deployment. Node release `d8088da` was pushed
to main and deployed successfully through the existing self-hosted workflow:
[GitHub Actions run](https://github.com/pvcube66/agent-node/actions/runs/37608245568).
The public HTTPS health endpoint returned status ok with MongoDB healthy.
The running billing controller checksum matched the committed release.

Python release `384ecba` was applied as a patch to the two affected server
files after their checksums matched the preceding local commit. The other
unpushed Python commits and local changes were not included in the patch.
Only the Python service was rebuilt and recreated. An active-room check found
zero calls before restart. Previous source files and the previous image remain
available for rollback on the server.

The deployment finished successfully. Python health reported MongoDB and Redis
ok; 45 agents were prewarmed in two ready worker profiles. All seven production
containers were running. No new telephone call was placed to validate audio.
The previous ₹20.40 excess debit has not been refunded by this deployment.
