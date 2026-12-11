# Mail.ru Cloud acceptance testing

[Русский](mailru.md)

[User guide](../user/mailru.md).

## Manual acceptance with a real account

Use a separate test folder containing data you can delete.

- [ ] Connect with an app password and reconnect after restarting OpenSCP.
- [ ] Create nested and empty folders, an empty file, and a file with Unicode characters, spaces, and `%` in its name.
- [ ] Upload and download a large file and compare the SHA-256 hashes.
- [ ] Check the skip, keep both, and replace conflict options. The original file must remain in place until the user decides and the replacement commits successfully.
- [ ] Rename and move a file, then delete the test tree.
- [ ] Cancel a large transfer, check temporary files, and retry from the beginning.
- [ ] Revoke the test app password, check that OpenSCP asks again, and correct the password.
- [ ] Record the OS, date, account limits, and results in the T31 plan.

The project owner deferred testing with a real account on 2026-10-19. Automated checks use a WebDAV fixture, so the limits of Mail.ru plans still require manual verification.
