# Large file transfers over SFTP, FTP, and S3

[Русский](large-file-transfer-performance.md) · English

Date: 2026-09-18.

## SFTP changes

The provider gained a queue of unacknowledged requests for one file in a single SSH connection. Upload defaults to up to 64 concurrent blocks and download to up to 32. OpenSCP uses a fixed 64 KiB block size.

**Settings → Transfers** has two numeric fields from 1 to 128 and a **Defaults** button that restores 64 and 32. Settings persist between runs and apply to all SFTP connections when the next file starts. A value of 1 enables sequential requests. Open streams retain the values selected at creation.

The data queue is independent of the limit of eight control requests. Memory is limited by block count. Queue payloads use up to 4 MiB for default uploads and around 2 MiB for downloads, plus stream and SSH buffers. Upload progress updates on acknowledgments. Error handling and cancellation wait for sent requests before closing a handle, and `close` verifies every acknowledgment before publishing the temporary file. Resume continues to verify SHA-256 of the written prefix.

Downloads reorder responses and complete short blocks. Unexpected EOF before the size reported by stat fails the transfer.

In a separate benchmark with 10 ms artificial WRITE acknowledgment delay for 200 MiB, depth 1 took **50.017 s** and depth 64 in the new provider took **3.640 s**. The production implementation was **13.7 times** faster in this benchmark. SHA-256 matched. The comparison `fastPut` run at depth 64 took 2.797 s. Actual operating system timer delay exceeded 10 ms. This benchmark measures acknowledgment waiting in isolation rather than simulating a whole network.

## Comparison with an installed copy of WinSCP

The comparison used one random 200 MiB file, one computer, and local OpenSSH, vsftpd 3.0.5, and MinIO containers. OpenSCP ran production providers through TransferEngine on Node 24.19.0. WinSCP 6.5.6.0 used its installed .NET assembly. Timing excluded connection, test file creation, and SHA-256. It included uploads or downloads, completion, and associated file operations. Both clients' downloads matched SHA-256.

| Protocol | OpenSCP upload         | WinSCP upload          | OpenSCP download       | WinSCP download        |
| -------- | ---------------------- | ---------------------- | ---------------------- | ---------------------- |
| SFTP     | 3.494 s / 57.24 MiB/s  | 2.495 s / 80.15 MiB/s  | 2.734 s / 73.16 MiB/s  | 3.291 s / 60.77 MiB/s  |
| FTP      | 1.140 s / 175.39 MiB/s | 1.628 s / 122.87 MiB/s | 1.234 s / 162.14 MiB/s | 1.651 s / 121.14 MiB/s |
| S3       | 1.486 s / 134.58 MiB/s | 3.223 s / 62.05 MiB/s  | 1.368 s / 146.16 MiB/s | 1.659 s / 120.54 MiB/s |

Each mode ran once on loopback with file caches and local disks. OpenSCP ran first for each protocol. The results confirm large-file transfer and removal of the earlier large throughput gap. They establish neither a client ranking nor speeds on WAN, AWS, or other SFTP servers. SFTP ciphers were not forced to match between clients. FTP used an unencrypted local fixture and S3 used HTTP to local MinIO. HTTPS and FTPS were not tested.

## FTP

`src/main/providers/ftp/ftp-provider.ts` uses `basic-ftp.uploadFrom` and `downloadTo`, `PassThrough`, and backpressure. The write callback reports progress through the local stream without waiting for a separate FTP acknowledgment for each 64 KiB block. The TCP data connection transfers continuously, and completion awaits the server's final response. The SFTP sequential WRITE bottleneck is absent.

WinSCP's `source/core/FtpFileSystem.cpp` delegates transfer to the FileZilla engine, which also streams data. SFTP request concurrency does not apply to FTP. The large-file fixture showed no throughput gap warranting a production FTP change.

The WinSCP test session uses `FtpForcePasvIp2=on` for containerized vsftpd, which returns an internal Docker address in PASV. The existing basic-ftp uses the control connection's address. User settings stay intact.

## S3

`src/main/providers/s3/s3-upload.ts` already uses multipart with an 8 MiB base part, up to two concurrent parts, bounded memory, and waiting for parts before Complete. Increase part size as needed to fit the 10,000-part limit. The current implementation caps each part at 64 MiB. MD5, size checks, conditional publication, and the incomplete multipart journal remain in place.

In the local WinSCP source at `source/core/S3FileSystem.cpp:2505`, regular-file part size starts at 5 MiB and a sequential loop calls `S3_upload_part`. S3 works in multi-megabyte parts and distinct HTTP requests, so the SFTP depth of 64 does not transfer directly. In both clients, S3 downloads stream the GET response. OpenSCP matched or exceeded WinSCP in this fixture. The measurement did not justify changing concurrency from two to 64 or expanding S3 settings.

## Reproducing the benchmark

From the repository root, use Node 24, Docker, and WinSCP in its default installation folder:

```sh
node tests/fixtures/environment.mjs up
node scripts/benchmark-protocol-transfers.mjs 200
node scripts/benchmark-sftp-upload.mjs 200 10
```

For one protocol, run `node scripts/benchmark-protocol-transfers.mjs 200 s3`. To test only OpenSCP without Windows or WinSCP, run `node scripts/benchmark-protocol-transfers.mjs 200 s3 skip-winscp`. Scripts use only test accounts and loopback. They create unique names, clean up their files after successful checks, and write diagnostic logs and JSON results into ignored `test-results`.

## Verification

231 unit tests passed and one existing test was skipped. All 37 SFTP, FTP, and S3 integration checks passed, including 256 MiB transfer, cancellation, and resume. Electron UI checks confirmed settings validation, persistence after restart, and reset to 64/32. Queue tests separately checked out-of-order replies, short reads, acknowledgment and close failures, and cancellation with in-flight requests.

## SFTP and cloud follow-up on 2026-10-19

SFTP acceleration commit `3a56ff9` is part of the current branch. The SFTP provider, read and write queues, and 64/32 settings have stayed the same since. The factory still reads saved values when opening a stream. The revised dialogs save settings on confirmation and retain existing values on cancel.

A repeat of `node scripts/benchmark-sftp-upload.mjs 200 10` on Node 24.19.0:

| Mode                         | Time     | Rate        |
| ---------------------------- | -------- | ----------- |
| Provider, queue depth 1      | 49.602 s | 4.03 MiB/s  |
| Provider, queue depth 64     | 3.812 s  | 52.46 MiB/s |
| ssh2 fastPut, queue depth 64 | 2.919 s  | 68.51 MiB/s |

SHA-256 matched across the three modes. The current provider was 13 times faster than depth 1. This was a local SSH/SFTP benchmark using a 10 ms WRITE acknowledgment delay. It did not measure any particular remote server.

### Google Drive historical direct API benchmark

The Google provider switched to rclone on 2026-11-16. See the [current architecture](google.en.md). The benchmark below concerns the historical implementation. The old HTTP fixture script was removed along with the direct Google API integration.

Resumable upload used 1 MiB blocks, waiting for a response after each request. Assembling each block from 64 KiB reads also copied accumulated bytes on every append through `Buffer.concat`. The updated block size was 8 MiB. Assembly used one buffer of at most 8 MiB and copied each input byte once. A partial acknowledgment retained only the unacknowledged remainder.

The size is a multiple of 256 KiB as required by the [Google Drive protocol](https://developers.google.com/workspace/drive/api/guides/manage-uploads#http---multiple-requests). The documentation recommends a larger block for efficiency. Concurrent overlapping ranges within a resumable session were not introduced. The next request uses the offset acknowledged by the server. The final block, even if exactly 8 MiB, is sent only after checking source and destination on stream close. Progress still counts acknowledged bytes.

The historical reproduction command, available before the rclone switch, was `node scripts/benchmark-google-upload.mjs 64 40`. It used production LocalProvider, TransferEngine, and GoogleProvider, a local API fixture, a separate temporary file, and test authorization. Timing included the shared queue, HTTP requests, and completion. SHA-256 was checked afterwards.

| Implementation     | Requests with data | Time    | Rate        |
| ------------------ | ------------------ | ------- | ----------- |
| 1 MiB block before | 64                 | 3.990 s | 16.04 MiB/s |
| 8 MiB block after  | 8                  | 0.723 s | 88.52 MiB/s |

The file was 64 MiB with an artificial 40 ms block response delay. SHA-256 matched. Each mode ran once over loopback with an in-memory receiver and included fixture overhead. A real Google Drive transfer and a general 5.5× speedup were outside this benchmark. HTTP, TLS, and source buffers remain outside the upload buffer count.

### Yandex Disk and Mail.ru Cloud

Both providers use one HTTP PUT with a streaming body, bounded buffers, and connection reuse. The `request.write` callback tracks local socket writes without waiting for a cloud response per 64 KiB block. The earlier SFTP bottleneck does not apply.

TransferEngine processes jobs and directory files sequentially. Bounded concurrency for independent transfers could overlap metadata requests and file creation for workloads containing many small files. Such a scheduler change would need its own conflict, cancellation, and retry checks. It was outside this follow-up. Larger buffers alone cannot predict a speedup for a large Yandex or Mail.ru file. A live benchmark must account for the network and service limits.

### Verification after the change

The full Vitest suite passed 342 tests with one existing test skipped. Coverage included bounded buffers, partial acknowledgment of large blocks assembled from short reads, cancellation before the last block, resume at the server offset, source changes, destination conflicts, and uncertain publication. Three Electron UI checks passed, including transfer settings and Google Drive. TypeScript, ESLint, and formatting checks passed.
