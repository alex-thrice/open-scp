export const adminInteractiveCredentials = `
ALTER TABLE openscp_admin.connections
  ADD COLUMN user_credentials jsonb,
  DROP CONSTRAINT connections_target_credentials_check,
  ADD CONSTRAINT connections_target_credentials_check CHECK (
    (target IS NULL AND credential_id IS NULL AND user_credentials IS NULL)
    OR (
      target IS NOT NULL
      AND protocol IN ('sftp', 'scp', 'webdav', 's3')
      AND (target ->> 'protocol') IS NOT DISTINCT FROM protocol
      AND (
        (credential_id IS NOT NULL AND user_credentials IS NULL)
        OR (
          credential_id IS NULL
          AND protocol IN ('sftp', 'scp', 'webdav')
          AND (
            user_credentials = '{"mode":"username-password"}'::jsonb
            OR (
              jsonb_typeof(user_credentials) = 'object'
              AND user_credentials ->> 'mode' = 'password'
              AND user_credentials - ARRAY['mode', 'username'] = '{}'::jsonb
              AND jsonb_typeof(user_credentials -> 'username') = 'string'
              AND char_length(user_credentials ->> 'username') BETWEEN 1 AND 320
              AND (user_credentials ->> 'username') !~ '[:[:cntrl:]]'
            )
          ) IS TRUE
        )
      )
    )
  );
`;
