ARG BASE_IMAGE=alpine:3.22.1
FROM ${BASE_IMAGE}

RUN command -v sshd >/dev/null || apk add --no-cache openssh-server openssh-client
RUN adduser -D -s /bin/sh openscp-demo \
    && echo 'openscp-demo:openscp-demo-sftp' | chpasswd

COPY sshd_config /etc/ssh/sshd_config
COPY start.sh /usr/local/bin/demo-sftp-start
COPY health.sh /usr/local/bin/demo-sftp-health
COPY README.txt /demo-files/README.txt
RUN chmod 755 /usr/local/bin/demo-sftp-start /usr/local/bin/demo-sftp-health

EXPOSE 22
ENTRYPOINT ["/usr/local/bin/demo-sftp-start"]
