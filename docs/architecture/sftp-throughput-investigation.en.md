# SFTP upload throughput investigation

[Русский](sftp-throughput-investigation.md) · English

Date: 2026-09-18.

The user compared an approximately 200 MB file on the same server. WinSCP achieved around 16 Mbit/s, and OpenSCP around 500 kbit/s, a ratio of about 32. The units are as reported. Interpreting them as bits or bytes does not change the ratio.

## Confirmed OpenSCP limitation

`src/main/providers/local/local-provider.ts` reads 64 KiB at a time. `src/main/transfers/transfer-engine.ts:683` awaits `writer.write` before the next block. Inside `openWrite`, `src/main/providers/sftp/sftp-provider.ts:353` waits for every `sftp.write` response. A single upload therefore keeps only one unacknowledged write request in flight.

The SFTP provider's `activeRequests >= 8` limit bounds concurrent calls. The sequential loop uses only one slot. Raising 8 to 64 alone cannot solve the issue. Increasing `highWaterMark` also cannot make SFTP writes concurrent while the `write` callback and its caller wait for each acknowledgment.

With a 64 KiB block, the upper bound for sequential upload is:

`throughput <= 65536 / time to acknowledge one WRITE`.

| Response time | Upper bound | 200 MiB, waiting for responses only |
| ------------- | ----------- | ----------------------------------- |
| 10 ms         | 6.25 MiB/s  | 32 s                                |
| 20 ms         | 3.13 MiB/s  | 64 s                                |
| 50 ms         | 1.25 MiB/s  | 160 s                               |
| 100 ms        | 0.63 MiB/s  | 320 s                               |

These examples are calculated. The user's server latency was not measured. Response time includes the network, server processing, and scheduling.

## How WinSCP works

Observations from the local source copy at `C:/GitHub/winscp-master`:

- `source/core/SessionData.cpp:299` sets `SFTPUploadQueue = 64` by default.
- In `source/core/SftpFileSystem.cpp:1514`, `TSFTPUploadQueue` extends the asynchronous queue.
- In `source/core/SftpFileSystem.cpp:1674`, sending waits for a slot when the queue is full. It can otherwise continue before a block is acknowledged.
- In `source/core/SftpFileSystem.cpp:2243`, block size accounts for throughput, packet limits, and bandwidth limits.

With multiple requests on the same SSH connection, WinSCP can send data while the server acknowledges previous blocks. This requires neither multiple connections nor multiple simultaneous files. See the [official WinSCP documentation](https://winscp.net/eng/docs/faq_slow#network_delaylatency).

The existing library already supports this form of transfer. By default, `ssh2.fastPut` uses 64 concurrent operations with 32 KiB blocks. The request queue does not require replacing the library. See the [ssh2 SFTP API](https://github.com/mscdex/ssh2/blob/v1.17.0/SFTP.md).

## Reproducible benchmark

The investigation added `scripts/benchmark-sftp-upload.mjs`. Run from the repository root with Node 24:

```sh
node scripts/benchmark-sftp-upload.mjs 200 10
node scripts/benchmark-sftp-upload.mjs 200 0
```

The first argument is size in MiB. The second is the server's delay before acknowledging `WRITE`, in milliseconds. OS timer granularity can make actual delays longer. The benchmark simulates time spent waiting for SFTP responses. It does not emulate a full network.

The test server listens for SSH and SFTP only on `127.0.0.1`, generates a separate host key, and verifies its fingerprint. Each mode uses the same random file, connection, AES-128-GCM cipher, 64 KiB block, and in-memory receiver. Compression is disabled. The test server identifier contains OpenSSH so that ssh2 accepts 64 KiB without further fragmentation. The actual server is built into ssh2.

The `provider` mode uses production `LocalProvider`, `SftpConnection`, and `SftpProvider` with the same sequential loop as TransferEngine. `fastPut-1`, `fastPut-8`, and `fastPut-64` vary the concurrency of the library's `fastPut`. Timing includes transfer and file close. Connection, data generation, and later SHA-256 verification are excluded. After each mode, verify the byte count, absence of pending responses, and SHA-256 of the entire received file.

Results isolate the effect of queue depth within the library. They do not measure a real server's speed or run WinSCP itself.

### Measurements

Windows, Node 24.19.0, ssh2 1.17.0, and no native SSH binding. One run per mode using 200 MiB and the same 64 KiB blocks. SHA-256 matched in every case.

| Mode                          | 10 ms requested acknowledgment delay, time and rate | No added delay, time and rate |
| ----------------------------- | --------------------------------------------------- | ----------------------------- |
| Existing OpenSCP providers    | 49.924 s / 4.01 MiB/s                               | 3.711 s / 53.89 MiB/s         |
| `fastPut` with queue depth 1  | 49.894 s / 4.01 MiB/s                               | 3.616 s / 55.31 MiB/s         |
| `fastPut` with queue depth 8  | 6.893 s / 29.01 MiB/s                               | 3.260 s / 61.34 MiB/s         |
| `fastPut` with queue depth 64 | 2.772 s / 72.15 MiB/s                               | 2.623 s / 76.25 MiB/s         |

With delay, the server saw a maximum of 1, 1, 8, and 32 unacknowledged requests, respectively. The configured depth of 64 is a limit. Actual occupancy also depends on the SSH window and processing speed. On this OS, a requested 10 ms timer plus processing produced an average sequential write cycle of around 15.6 ms, so the result differs from the calculated 32 seconds above.

Queue depth 64 made the test **18 times** faster than the existing code with the same library and cipher. Without added delay, the difference was around 1.4×. This confirms the cost of waiting for responses. The effects of other factors on the user's server remain unmeasured.

## Additional observations

- `pnpm-workspace.yaml` disables the optional ssh2 native build and excludes `cpu-features`. This may affect peak throughput without establishing the cause of the slowdown. AES still uses built-in `node:crypto`.
- Progress updates in memory. SQLite is not written after every block.
- TransferEngine runs one operation at a time. With a queue of SFTP requests, this does not explain low throughput for a single large file.
- SFTP reading is also sequential in `openRead`, with the same download constraint. Checking a prefix to resume an upload may slow down for that reason. New uploads need no prefix check.
- For servers that ssh2 does not identify as OpenSSH or dropbear, the default write limit is `34000 - 2048 = 31952` bytes unless other limits are negotiated. The library then divides an application 64 KiB block into three sequential requests. Increasing the application block alone cannot eliminate the waits.

## Direction for the fix

Use a bounded queue of unacknowledged SFTP writes with separate offsets, bounded memory, and backpressure. When the queue has room, send the next block before the previous reply arrives. Control requests must remain independent of the data queue.

File close and publication of temporary `.openscp-part-…` must wait for every response and handle all errors. On cancellation and failure, wait for sent operations before closing a handle. Buffered bytes do not count as acknowledged. Resume must still verify the bytes actually written. Simply calling `fastPut` would bypass these requirements.

This is the original investigation before the fix. The queue later shipped with 64/32 settings. See the [large-file report](large-file-transfer-performance.en.md) for implementation and comparisons across SFTP, FTP, and S3. The SFTP benchmark now compares the current provider at depths 1 and 64 with `fastPut` at depth 64. An exact speedup requires a new measurement on the user's server. Its latency, disks, and negotiated SSH settings were not measured here.
