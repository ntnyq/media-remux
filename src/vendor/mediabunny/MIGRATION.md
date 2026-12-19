# Mediabunny source migration

The current base is [Mediabunny v1.66.7](https://github.com/Vanilagy/mediabunny/tree/v1.66.7) (commit `58f25e184a75d9a83406c5d2e5c20d385aee325f`, MPL-2.0). The npm release supplies the TypeScript source and generated version. The matching Git tag supplies the shared helpers. The upstream source headers and license are included.

The first migration used 1.62.1 with the existing browser extension’s disk-backed MP4 patch. The current migration compares the upstream changes from 1.66.2 to 1.66.7 with the locally maintained subset. Mediabunny ships as source inside this repository.

## Included subset

Roots: `Input`, `MP4`, `BlobSource`, `EncodedPacketSink`, `EncodedPacket`, `Output`, `Mp4OutputFormat`, `StreamTarget`, `EncodedVideoPacketSource`, and `EncodedAudioPacketSource`, plus output store contracts. Referenced top-level declarations/imports were retained transitively; unused declarations/imports were removed.

Track abstractions, codec descriptions, metadata helpers, packet readers, MP4 boxes, and stream targets remain where required by this graph. Raw sample encoding/decoding, conversion, custom decoder registration, HLS, unrelated container readers/writers, Node filesystem implementations, and the upstream public index are excluded. `InputTrack.canDecode` methods were removed because this package never decodes samples.

The MPEG-TS subset adapts the upstream demuxer's transport and PES parsing, timestamp unwrapping, and AVC/ADTS elementary stream framing for sequential rereads. It retains both PTS and DTS, frames access units across PES packets, and has no seeking index. The package adapter converts AVC to length-prefixed samples, strips ADTS framing, and passes source timing to the existing fragmented MP4 writer.

The TS reader checks payload continuity, skips duplicate transport payloads, and validates PAT/PMT checksums. It rejects program changes and changes to a selected stream's PID or codec. With explicit segment starts and opt-in resets, it permits a counter jump only on a selected PID's first payload in a later segment when that payload begins a PES and the previous PES passes the existing completeness check. The reset does not affect timestamp unwrapping or elementary stream assembly.

PES timing markers carry the segment index of the PES start. The package adapter uses it to identify the first AVC access unit at a declared rendition switch. The package adapter reuses the AVC emulation-prevention byte helper when checking the parameter sets referenced by IDR slices.

The elementary-stream framer bounds its scratch buffer at 32 MiB and caps pending PES timestamp markers. Oversized inputs fail with an unsupported-feature error.

The TS reader exposes private audio signaled through DVB and common registration descriptors. The core can report unsupported selected audio alongside a supported video track.

## Preserved patch behavior

- Range traversal of `moov`, bounded regular sample-table pages/checkpoints. Remuxing skips descriptive metadata and PSSH payloads. Fixed-width headers read only the required prefix.
- Regular MP4 duration lookup uses bounded composition ranges for wide offsets. Extreme offset runs have their own ranges so an isolated outlier does not widen neighboring sample searches.
- Paged TFRA, bounded fragment summaries/anchors, serialized parsing.
- When `tfdt` is missing, the reader recovers the fragment's decode origin from the exact sample referenced by TFRA. Without a usable reference, it scans contiguous fragments from a cached decode-time anchor or from the end of `moov`. In a hybrid MP4, that initial decode clock includes the ordinary sample table's decode duration.
- Range traversal of `moof/trun`, bounded sample/duration caches and auxiliary encryption metadata pages.
- The reader scans `tfhd` defaults and `trun` sample layouts for unsupported tracks as well. The end of the skipped data determines the next `traf`'s implicit base offset. The skipped track's media payload stays unread.
- Output samples/media on disk, external timestamp sorting, incremental `moof/trun` and `mfra/tfra` writing.
- The muxer reads stored descriptors by field so custom stores can return records with inherited or non-enumerable properties.
- Long-GOP handling, extended MDAT sizes, 64-bit offsets.
- Per-sample sync flags when a fragment contains multiple keyframes.

Regression tests cover sparse large-file paging and real media round trips.

## Migration adaptations

- Imports distinguish runtime values from types.
- Enums use equivalent constant objects/type aliases; constructor parameter properties use explicit fields/assignments for `erasableSyntaxOnly`.
- Optional internal fields admit `undefined` under `exactOptionalPropertyTypes`. Unknown WebCodecs color fields use `null`; absent decoder descriptions are omitted.
- Required `Symbol.dispose` initialization precedes class definitions. Packet iterators implement `Symbol.asyncDispose` for current TypeScript contracts.
- Stream backpressure waits for queued writes, including when the writable high-water mark is zero. Stream cancellation aborts/unlocks its writer. After all writes settle, successful finalization checks cancellation before committing the stream.
- Before commit, job cancellation aborts the writer immediately so a pending write can observe cancellation through its sink controller's signal. Cleanup still drains outstanding work and releases the lock.
- Blob source disposal cancels active stream reads as well as idle readers and rejects pending range requests.
- Blob source read failures release the failed reader. Requested ranges propagate I/O failures to the caller, while a failed speculative read leaves missing bytes available for a later request to retry.
- Source close promises include asynchronous muxer work. Cancellation/finalization wait for every source before releasing targets, including when a source fails; cancellation attempts every target cleanup before propagating an error.
- Disk-backed fragment output checks sample durations and composition offsets before writing fragment headers. Core jobs use unsigned 32-bit values for both fields. The compatibility path without preflight timing uses signed composition offsets.
- Fragmented output patches movie and track durations before committing, using integer presentation ends from the written fragments to keep edit lists consistent with quantized samples. GOPs with an explicit decode origin and decode durations can skip timestamp sorting.
- Regular and fragmented MP4 packet readers expose DTS alongside PTS, with both timestamps adjusted to the movie timeline. Positive decode offsets use an empty edit followed by a media edit that includes any lead before the first PTS.
- Fragmented files containing AC-3 use zero `mdhd` duration for all initialization tracks. Safari adds fragment durations to that field.
- Recognized audio and video handlers retain their place in track selection when required headers or sample descriptions are missing. Selecting an incomplete track reports its validation error. A second top-level movie box is rejected during regular or fragmented box traversal.
- Selected tracks with multiple MP4 sample descriptions are rejected: one output track has one configuration. Unsupported edit lists and multiple sample descriptions on discarded tracks do not block extraction.
- Selected tracks reject sample references outside the single supported description. The reader resolves sample descriptions after reading track headers and applies the movie transformation after reading the complete movie header.
- Selected sample descriptions must refer to data in the input file. The reader checks the corresponding data-reference entry by range.
- MP4 edit lists reject empty-only lists, additional entries after the first media edit, and non-unit media rates during preflight. Regular and fragmented input shorten a partially trimmed final video frame. Audio tail edits shorten the final intersecting packet and skip packets wholly beyond the edit, including when later packets in decode order have earlier, retained presentation times. Video prefix trims and fully excluded video samples are rejected. Original media-edit timing is retained separately from adjusted offsets, preserving leading empty edits, AAC pre-roll, and movie-timescale rounding. Zero-duration media edits remain open-ended.
- The audio backing exposes the first playable position so the core can discard wholly trimmed packets. Fragmented output writes a leading edit when the first retained audio packet overlaps the edit start.
- AAC configuration parsing rejects truncated fields and invalid sampling frequencies. It exposes explicit and implicit SBR signaling so the FLV adapter can reject HE-AAC. MP4 AAC tracks require an AudioSpecificConfig before muxer initialization.
- Repeated track fragments for the same track within one moof reject during preflight instead of warning and skipping later samples.
- Movie track IDs must be nonzero and unique among parsed track headers, including tracks that are not exposed for copying.
- Each selected regular or fragmented MP4 sample must fit entirely within one top-level `mdat` payload. Regular MP4 traversal checks top-level extents after `moov` as well. Fragmented input discovers payload ranges on demand from verified box boundaries. The reader keeps up to 128 sparse checkpoints and one current range per track.
- Missing declared payloads reject instead of ending packet iteration silently. Regular MP4 sync samples follow `stss` even when the first sample is dependent or no sync samples exist.
- Top-level box traversal rejects truncated headers, invalid sizes, and extents beyond the input instead of silently dropping later fragments. Terminal size-zero boxes extend to the physical end of the file. Fragment composition offsets are unsigned for `trun` version 0 and signed for version 1.
- Nested movie/fragment traversal also rejects undersized box headers instead of silently ending a container and dropping its remaining samples.
- Buffered sample entry parsers read only their own box payload. Short color, bitrate, and audio configuration fields cannot use the next box's header. MPEG-4 audio descriptions respect each nested `esds` descriptor's length. A malformed description prevents copying its track while other tracks remain available.
- The MP4 demuxer distinguishes unsupported features from explicit container validation failures. The adapter maps these errors to stable media codes while preserving read failures and cancellation.
- Hybrid MP4 inputs continue from ordinary samples into movie fragments for packet/keyframe traversal and timestamp lookup. Missing fragment decode times start after the ordinary sample table's decode duration. Inconsistent size, timing, and chunk sample counts reject during inspection.
- Regular MP4 sample-to-chunk mappings must start at chunk one and reference only existing chunk offsets.
- Regular composition offset runs must cover exactly the declared samples. Sync sample indices must be strictly increasing and refer to existing samples.
- AVC SPS height includes the interlaced frame factor before cropping. The FLV adapter preserves the SPS pixel aspect ratio in output decoder configuration and MP4 `pasp` metadata.
- AVC configuration parsing validates the version, parameter set sizes and NAL types, including optional SPS extensions. SPS and PPS syntax must end at the RBSP stop bit. PPS references must resolve to a declared SPS unless `avc3` allows an in-band SPS. The parsed first SPS supplies dimensions, aspect ratio and color information without changing the serialized record.
- Selected MP4 AVC, HEVC, and AV1 tracks require the matching decoder configuration box before decoder configuration is requested.
- Numeric MP4 nclx/nclc color identifiers survive remuxing and participate in segment compatibility even when WebCodecs has no corresponding string value.
- MP4 tracks retain the exact sample aspect ratio from SPS or `pasp` separately from rounded square-pixel dimensions. A selected track's `pasp` must contain exactly two positive 32-bit spacing values. Decoder display ratios use reduced integer factors. The muxer also writes `pasp` for square pixels so an explicit 1:1 override of the SPS survives repeated remuxes regardless of box order.
- The muxer cancels common aspect-ratio factors before multiplication and rejects values that exceed the `pasp` or video sample entry fields.
- HEVC MP4 retains the original `hvc1` or `hev1` sample entry and `hvcC`. AV1 retains the complete `av1C` record and declares `av01` in the compatible brands. Planned AV1 tracks use a common integer PTS/DTS clock. A keyframe after a gap starts a new fragment with its own `tfdt`, even below the normal minimum fragment duration.
- AC-3 MP4 retains the original `dac3` payload in its `ac-3` sample entry. Its channel layout and sample rate come from `dac3`, which also lets the muxer initialize the track without reading a priming packet.
- Vendor files use independent formatting and are fully typechecked. No `@ts-nocheck` suppression is used.

## 1.66.2 reconciliation

- The MP4 input probe uses the upstream match-position contract with bounded box traversal. AVC and HEVC configuration parsing, AAC program config parsing, packet read-ahead, and output lifecycle build on the upstream release.
- The fragment reader keeps its paged sample tables, bounded caches, and serialized timestamp recovery.
- The disk-backed AAC writer emits roll groups in constant space, using one previous packet of decode pre-roll for samples that have a predecessor. The compatibility path without an index store keeps one TFRA entry per indexed fragment.
- The output target uses iterative chunk writes and retains job-specific backpressure and stream-abort handling. The packet copy path preserves the input sample set, including HEVC leading pictures.

## 1.66.7 reconciliation

- MP4 input without a movie box or initialization input now reports an invalid input. A standalone media segment starting with a movie fragment still reports the missing initialization input as an unsupported feature. The local sample extent checks already cover the upstream file size checks and report missing data during preflight.
- The metadata reader recognizes freeform `----` tags by name. During remux, the reader follows movie-level `meta/ilst` or `udta/meta/ilst` by range, skips artwork and inspects freeform payloads up to 4 KiB for `iTunSMPB`. AAC tracks use its encoder delay when the media edit has no offset. The delay shifts PTS and DTS together, and the core skips fully trimmed packets. Leading empty edits retain their original duration.
- When decode durations are absent, the in-memory and disk-backed muxers infer a continuous decode timeline across open GOPs. Both write the first sample's DTS to `tfdt`. The disk-backed muxer finalizes each duration before releasing the fragment and continues to use explicit source decode timing when available.
- MPEG-TS retains the package's single-program contract and rejects program changes. Upstream selection of the first of multiple programs and initialization from a separate TS input are outside that contract.
- The shared helpers and license are unchanged upstream. The new audio packet duration helper serves other demuxers. Changes to raw sample processing, encoder probes, worker creation, HLS and unrelated formats remain outside this subset.

Modified sources here are authoritative and ship in published artifacts. Verify packet/timestamp parity, paging, cancellation, and stream lifecycle when changing them. Do not replace them with an unpatched npm dependency.
