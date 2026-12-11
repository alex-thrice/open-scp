# Документация

[English](README.md) · [Обзор и скачивание](../README.ru.md)

## Работа с OpenSCP

- [Начало работы](user/getting-started.ru.md)
- [Установка rclone и выбор SSH-клиента](user/getting-started.ru.md#дополнительные-программы)
- [Файлы, вкладки и горячие клавиши](user/commander.ru.md)
- [Установка, обновления и особенности платформ](user/platforms.ru.md)

## Инструкции подключений

- [SCP поверх SSH](user/scp.ru.md)
- [Облако Mail.ru](user/mailru.ru.md)
- [Яндекс Диск](user/yandex.ru.md)
- [Google Диск через rclone](user/google.ru.md)
- [iCloud Drive через rclone](user/icloud.ru.md) — экспериментально

Инструкции по облачным сервисам предполагают, что аккаунт уже есть. Они описывают вход, выдачу
доступа и настройки приложения. Для Google Диска нужен настроенный remote
во внешнем rclone с собственным OAuth-клиентом. Google и iCloud показываются
отдельно; для каждого аккаунта можно выбрать свой remote.

## Web и Enterprise

OpenSCP Web поддерживает личные подключения и импорт профилей Desktop. Enterprise
добавляет вход через Keycloak, корпоративный каталог, управление сеансами и
опциональный аудит корпоративных файловых операций.

- [Запуск Web и работа с личными подключениями](user/web.ru.md)
- [Admin, права доступа и Docker Compose](user/admin.ru.md)
- [Развёртывание в Kubernetes через Helm](user/helm.ru.md)
- [Метрики Admin, проверки состояния и Grafana](user/admin-monitoring.ru.md)
- [Логи серверных приложений](user/backend-logging.ru.md)
- [Эксплуатация Enterprise, резервное копирование и восстановление](user/enterprise-ops.ru.md)

## Разработка и сопровождение

- [Сборка из исходников и команды разработки](development.ru.md)
- [Архитектура провайдеров](architecture/provider-semantics.md)
- [Архитектурные решения](adr/README.ru.md)
- [Интеграционные тесты](testing/integration.md) и [проверки установленных пакетов](testing/packaging.md)
- Настройка разработчиком: [Google](development/google-oauth.md),
  [Яндекс](development/yandex-oauth.md), [расширенная конфигурация rclone](development/icloud-rclone.md)
- Проверки настоящих аккаунтов: [Mail.ru](testing/mailru.md), [iCloud](testing/icloud.md)
- [Упаковка и выпуск](release/packaging.md)
- [Описания репозиториев Docker Hub](release/docker-hub.md)
- [Размещение документации и подготовка медиа](documentation.md)
