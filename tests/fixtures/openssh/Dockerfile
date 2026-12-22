FROM alpine:3.22.1
RUN apk add --no-cache openssh-server openssh-client && adduser -D -s /bin/sh fixture && echo 'fixture:fixture-password-only' | chpasswd
COPY openssh/limited-shell.sh /usr/local/bin/limited-shell
COPY openssh/limited-mv.sh /opt/scp-limited-bin/mv
RUN chmod 755 /usr/local/bin/limited-shell /opt/scp-limited-bin/mv && \
    adduser -D -s /usr/local/bin/limited-shell scp-limited && echo 'scp-limited:fixture-password-only' | chpasswd && \
    for tool in sh ls mkdir rm rmdir; do ln -s /bin/busybox /opt/scp-limited-bin/$tool; done && \
    ln -s /usr/bin/scp /opt/scp-limited-bin/scp
COPY openssh/sshd_config /etc/ssh/sshd_config
COPY openssh/start.sh /start.sh
RUN chmod 755 /start.sh
EXPOSE 22
ENTRYPOINT ["/bin/sh", "/start.sh"]
