# File system provider semantics

[Русский](provider-semantics.md) · English

## Shared contract

`FileSystemProvider` gives the UI and Transfer Engine a common lifecycle, list and stat operations, directory creation, deletion, rename, and streaming I/O. Provider-specific semantics remain in `ProviderCapabilities`, which controls command availability. The path is still a discriminated union with a variant for each provider.

Provider implementation and protocol libraries run only in main. Renderer, preload, and shared do not import the AWS SDK, `basic-ftp`, ssh2, SQLite, or the Node.js filesystem API.

## Paths

- **Local.** An absolute system path. Node.js normalizes it for the current platform. Each `LocalProvider` restricts operations to its configured root and rejects paths outside it.
- **SFTP.** A separate remote path string. A server may use POSIX-like syntax, but local `path.resolve` and separators do not apply.
- **FTP.** A separate absolute remote string with a POSIX separator. Reject control characters that could add FTP commands before invoking the protocol library.
- **S3.** A `bucket` and `key` pair. A key uses `/` as a prefix convention and creates no real directory.

Paths from different provider kinds cannot be passed to the same instance or mixed in a rename. The Transfer Engine uses streams for transfers between providers.

## Semantics compared

| Property         | Local                                                          | SFTP                                        | FTP                                    | S3                                                               |
| ---------------- | -------------------------------------------------------------- | ------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------- |
| Real directories | Yes                                                            | Yes                                         | Yes                                    | Prefixes and optional marker objects only                        |
| Permissions      | POSIX mode where the OS supports it                            | Server mode and ACLs                        | Not advertised                         | Separate IAM and ACL model                                       |
| Symlinks         | Shown explicitly. Safe operations never follow them implicitly | Available depending on the server           | Not advertised                         | No                                                               |
| Rename           | Atomic within one file system                                  | Capability depends on server and extensions | Supported without atomicity guarantees | Emulated by copy and delete                                      |
| Server-side copy | Outside base LocalProvider                                     | Usually unavailable                         | No                                     | Possible                                                         |
| Multipart upload | No                                                             | No                                          | No                                     | Possible                                                         |
| Resume           | Must be advertised separately for read and write               | Depends on server and file mode             | Not advertised in v1                   | Depends on multipart and range semantics                         |
| Checksum         | Outside the base contract                                      | Depends on extensions                       | Not advertised                         | Depends on the API. Multipart ETag is not universally a checksum |

FTP v1 supports passive mode and plain FTP only. Prefer MLSD. Fallback to `LIST -a` or `LIST` preserves navigation without treating an unreliable modification date as accurate. See [ADR 0006](../adr/0006-ftp-v1.en.md) for scope and rejected options.

`atomicRename: false` gives the UI no permission to silently use copy and delete. S3Provider implements this composite operation in main. The UI warns about non-atomic behavior beforehand. A failure leaves an explicit partial result without hidden deletion or rollback. The Transfer Engine uses conditional multipart completion for S3 upload and performs no simulated rename. See [S3](s3.en.md) for details and compatible contract extensions.

## Mail.ru Cloud

Mail.ru Cloud uses the separate `mailru` kind over WebDAV. It uses absolute paths within the account, real directories, and the shared queue. It advertises no resume, atomic rename, permissions, checksum, or server-side copy. See [Mail.ru semantics](mailru.en.md) for publication through MOVE and the limits of service verification.

## Lifecycle and errors

Yandex Disk uses the `yandex` kind over REST and OAuth with absolute paths inside `disk:/`. It supports real directories, streams, and asynchronous move and delete with result polling. Resume, atomic rename, POSIX permissions, symlinks, checksum, and server-side copy are outside the advertised capabilities. See [Yandex Disk semantics](yandex.en.md).

Connection states are `disconnected → connecting → connected → disconnecting → disconnected`. A connection error moves the provider to `failed`. Reconnect is an explicit operation.

Public operations return `ProviderError` with a normalized machine code and localization key. `protocolCause` stores provider kind, operation, and native or protocol code. The underlying error remains in `cause` in main. Never serialize raw messages, stacks, system paths, or payload values to the renderer.

## Streams and cancellation

`openRead` and `openWrite` use Web Streams so the shared contract can stay independent of Node.js stream types. Providers process bounded chunks and check `AbortSignal` before and between long steps. Cancellation returns `PROVIDER_CANCELLED`.

LocalProvider uses `lstat` for recursive delete. A directory symlink is removed as a link and its target is not traversed. Intermediate symlinks in the path are rejected so the operation cannot leave the configured root.

Google Drive retains the `google` kind while using a configured rclone `drive` remote and ordinary absolute paths. Ordinary files and folders and the trash are supported. Native documents and shortcuts are hidden and duplicate names are rejected. Offset resume and direct server-side copy are not advertised. See [Google Drive semantics](google.en.md).
