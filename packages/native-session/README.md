# @botlake/native-session

Shared native-session protocol for Botlake adapters and extensions. No runtime activation or database dependency.

`sessionIdentity({ provider, nativeSessionId })` derives a stable three-word attribution name (for example, `calm-brave-otter`) using `unique-names-generator`. `providerSchema` accepts any nonempty provider name; built-in and custom harnesses use the same protocol. Managed native callbacks must use the provider name recorded on their run. The provider/session pair remains authoritative; registration rejects name collisions rather than merging sessions. The generator version is pinned to keep names stable. `observationSchema` describes lifecycle and optional metadata; `registrationSchema` adds optional managed run/invocation correlation.

Activity is the last reported observation, not liveness, process ownership or completion. Missing metadata and unsupported events remain unknown.

## Activity capture v1

Use the existing native observation or registration payload. Send v1 fields only when the readiness probe reports `coreVersion >= 0.19.0`; otherwise send the legacy shape. Both shapes allow up to ten Activity details per observation. The native transcript remains the full record.

Add `capture: { version: 1, id, observedAt, lostObservations? }`. Use a UUID for `id` and reuse it and `observedAt` on retry. `observedAt` is a nonnegative safe integer in Unix milliseconds. Only provider `pi` can report `lostObservations`, a positive safe integer. With the envelope, messages may include a nonempty host `messageId`.

For a tool or message detail, call `captureActivityText()` with the offered string before preview clipping, or with `undefined` when no text was offered. Its `text` result has one of these shapes:

| `kind` | Fields and meaning |
| --- | --- |
| `whole` | `value`, `offeredBytes`, `capturedBytes`. Counts equal the UTF-8 length, including zero for an offered empty string. |
| `split` | `head`, `tail`, `offeredBytes`, `capturedBytes`, `omittedBytes`. The helper keeps up to half of the 1 MiB cap at each end without cutting a Unicode scalar. The omission is offered minus captured bytes. |
| `gap` | No body; `capturedBytes: 0`. Use `reason: "not-offered"` with `offeredBytes: null`, or `reason: "transport"` with the positive offered byte count when a retry leaves out nonempty text. |

The helper replaces lone surrogates with U+FFFD as UTF-8 encoding does. The wire rejects ill-formed text and inconsistent counts. The cap is per text, not a transport size guarantee. `activityCaptureSchema` and `activityTextSchema` validate the new shapes; `ActivityCapture` and `ActivityText` are their types, and `activityCaptureLimit` gives the cap in bytes.

On v1 sends, each tool or message detail requires `text` and an empty `summary`. `truncated` still means the legacy preview would clip at 2,048 UTF-16 code units, as computed by `activityExcerpt()`. Set `sourceTruncated` only if the source explicitly reports clipping; a `split` describes the capture cap, not source clipping. Legacy sends keep their preview and must omit `text`, `messageId` and `sourceTruncated`. Usage details do not carry text or clipping fields.

## Usage

`runUsageSchema` preserves unknown values as null and does not estimate prices or combine reports. `claudeUsage()` and `codexUsage()` map session totals to it, so process output and transcripts yield the same units; unrecognised input returns null.
