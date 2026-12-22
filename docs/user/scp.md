# Connect to a server with SCP

[Русский](scp.ru.md) · [Getting started](getting-started.md)

OpenSCP uses classic SCP over SSH to upload and download files. It uses commands
on the server to browse folders, create files and folders, rename items and
delete them. The connection works on servers that provide SSH and SCP even
when the SFTP subsystem is disabled.

## What the server needs

The SSH account must be able to run commands in a POSIX shell and have access
to classic `scp` and compatible `stat` or `ls -ldn` output. File changes also
require the corresponding shell utilities (`mkdir`, `mv`, `rm`, `rmdir`).
On systems that only provide `ls`, modification times may have reduced
precision. If `mv` lacks the `-T` option, replacing existing directories or
links to directories is unavailable. Your account's permissions determine
which files you can read or change.

## Set up the connection

1. Open **Connections → Connection** and choose **SCP** as the connection type.
2. Enter the server address, port and username. The default SSH port is 22.
   Choose a password, private key or SSH agent. To start in a particular folder,
   set **Initial directory** in **Advanced**.
3. Use **Test connection** to check sign-in and access to the initial folder.
   When OpenSCP presents a new server key, verify the fingerprint with the
   server administrator before trusting it.
4. Save the profile and select it from the source picker above either panel.
   Select files or folders and press **F5** to copy them to the other panel.

OpenSCP copies the contents of selected folders and skips symbolic links.
When you retry an interrupted SCP transfer, the file starts from the beginning.
